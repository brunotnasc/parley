import crypto from 'node:crypto';
import {
  FAILURE_CODES,
  FAILURE_CODE_PRIORITY,
  classifyCommonFailureLine,
  createFailureEvidenceTracker,
  hasControlChars,
  resolveOperationDescriptor,
  stripOuterAsciiSpaces,
} from '../providers/base.mjs';
import { PARLEY_DEPTH_ENV } from '../utils/config.mjs';
import { DEFAULT_MAX_OUTPUT_BYTES, spawnProcess } from '../utils/exec.mjs';

const MAX_OBSERVED_SESSION_IDS = 5;

class RingBuffer {
  #limit;
  #items = [];

  constructor(limit = 200) {
    this.#limit = Math.max(1, limit);
  }

  push(item) {
    if (this.#items.length >= this.#limit) {
      this.#items.shift();
    }
    this.#items.push(item);
  }

  toArray(tailCount) {
    if (typeof tailCount === 'number' && tailCount > 0 && tailCount < this.#items.length) {
      return this.#items.slice(this.#items.length - tailCount);
    }
    return [...this.#items];
  }
}

function waitForJobs(jobs, ms, signal = null, { waitForSettlement = false } = {}) {
  if (signal?.aborted) {
    return Promise.resolve({ settled: false, aborted: true });
  }
  const activeJobs = jobs.filter((job) =>
    waitForSettlement ? !job.processSettled : job.finishedAt === null,
  );
  if (activeJobs.length === 0) {
    return Promise.resolve({ settled: true, aborted: false });
  }
  if (ms <= 0) {
    return Promise.resolve({ settled: false, aborted: false });
  }

  let timer = null;
  let onAbort = null;
  const subscriptions = [];
  const cleanup = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (signal && onAbort) {
      signal.removeEventListener('abort', onAbort);
      onAbort = null;
    }
    for (const [job, listener] of subscriptions) {
      job.waiters.delete(listener);
    }
    subscriptions.length = 0;
  };

  return new Promise((resolve) => {
    let resolved = false;
    const finish = (outcome) => {
      if (resolved) return;
      resolved = true;
      cleanup();
      resolve(outcome);
    };

    timer = setTimeout(() => {
      finish({ settled: false, aborted: false });
    }, ms);
    timer.unref();

    if (signal) {
      onAbort = () => {
        finish({ settled: false, aborted: true });
      };
      signal.addEventListener('abort', onAbort, { once: true });
    }

    let remaining = activeJobs.length;
    for (const job of activeJobs) {
      const onDone = () => {
        job.waiters.delete(onDone);
        remaining -= 1;
        if (remaining <= 0) {
          finish({ settled: true, aborted: false });
        }
      };
      job.waiters.add(onDone);
      subscriptions.push([job, onDone]);
    }
  });
}

function nonEmptyStringOrNull(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value.trim() : null;
}

function mergeWarnings(...lists) {
  const seen = new Set();
  const merged = [];
  for (const list of lists) {
    if (!Array.isArray(list)) continue;
    for (const item of list) {
      if (typeof item !== 'string' || item.trim().length === 0) continue;
      if (!seen.has(item)) {
        seen.add(item);
        merged.push(item);
      }
    }
  }
  return merged;
}

// Every emitted ID participates in exclusion. Only authoritative events can verify a turn.
function createIdentityObserver(job, provider, onSessionId, onIdentityInvalid) {
  const isDeclared = job.opDesc !== null;
  const notifySessionId = (sid) => {
    if (!sid || typeof onSessionId !== 'function') return;
    try {
      onSessionId(sid);
    } catch {
      // Never break stream parsing if reservation attachment throws.
    }
  };
  const markInvalid = () => {
    if (!isDeclared) return;
    job.identityInvalid = true;
    job.identityConflictReason ??= 'invalid_event';
    try {
      onIdentityInvalid?.();
    } catch {
      // Keep draining even if the reservation hook fails.
    }
  };

  function computeIdentityKey(rawId) {
    if (
      typeof rawId !== 'string' ||
      !rawId.length ||
      rawId !== stripOuterAsciiSpaces(rawId) ||
      hasControlChars(rawId)
    ) {
      return { ok: false, error: 'invalid' };
    }
    if (job.identitySpec?.comparison === 'exact') return { ok: true, key: rawId };
    try {
      const normalized = typeof provider.normalizeSessionId === 'function'
        ? provider.normalizeSessionId(rawId)
        : rawId;
      if (typeof normalized === 'string' && normalized.trim()) {
        return { ok: true, key: normalized.trim() };
      }
    } catch {
      // A failed normalizer cannot provide a comparison key.
    }
    return { ok: false, error: 'normalizer_failed' };
  }

  const requestedKeyResult = isDeclared && job.requestedSessionId !== null
    ? computeIdentityKey(job.requestedSessionId)
    : null;
  if (requestedKeyResult && !requestedKeyResult.ok) markInvalid();
  let firstValidKey = null;

  function recordObservedIdentity(rawId, { authoritative = true } = {}) {
    if (!authoritative) return false;
    job.authoritativeEventCount += 1;
    const res = computeIdentityKey(rawId);
    if (!res.ok) {
      markInvalid();
      return false;
    }
    if (!job.observedKeys.has(res.key)) {
      if (job.observedKeys.size < MAX_OBSERVED_SESSION_IDS) {
        job.observedKeys.add(res.key);
        job.observedSessionIds.push(rawId);
      } else {
        job.observedTruncated = true;
      }
    }
    // Compare even after the reporting cap. A return to the first ID cannot undo a flip.
    if (job.firstValidObservedSessionId === null) {
      job.firstValidObservedSessionId = rawId;
      firstValidKey = res.key;
    } else if (res.key !== firstValidKey) {
      job.identityConflictReason = 'contradiction';
    }
    if (job.isContinuation && requestedKeyResult?.ok && res.key !== requestedKeyResult.key) {
      job.identityConflictReason ??= 'mismatch';
    }
    return true;
  }

  function observeEmission(rawId, options) {
    recordObservedIdentity(rawId, options);
    notifySessionId(rawId);
  }

  return {
    markInvalid,
    observeSummary(summary) {
      if (isDeclared && summary.sessionIdInvalid === true) {
        job.authoritativeEventCount += 1;
        markInvalid();
      }
      if (!summary.sessionId) return;
      if (!isDeclared) {
        job.legacySessionId ||= summary.sessionId;
        notifySessionId(summary.sessionId);
        return;
      }
      observeEmission(summary.sessionId, {
        authoritative:
          summary.identityEvent === true ||
          Boolean(job.identitySpec?.evidenceEvents?.includes(summary.eventType)),
      });
    },
    observeFinal(parsed) {
      if (!isDeclared) {
        if (parsed.sessionId) {
          job.legacySessionId = parsed.sessionId;
          notifySessionId(parsed.sessionId);
        }
        return;
      }
      const evidence = parsed.identityEvidence;
      const hasEvidence = evidence !== null && typeof evidence === 'object';
      if (hasEvidence) {
        const authoritative = evidence.authoritative === true;
        if (Array.isArray(evidence.observedSessionIds)) {
          for (const id of evidence.observedSessionIds) {
            observeEmission(id, { authoritative });
          }
        }
        if (evidence.observedTruncated === true) job.observedTruncated = true;
        if (evidence.invalid === true) markInvalid();
        if (evidence.conflict === true) job.identityConflictReason = 'contradiction';
      }
      if (parsed.sessionId != null && !job.observedSessionIds.includes(parsed.sessionId)) {
        observeEmission(parsed.sessionId, {
          authoritative: hasEvidence ? evidence.authoritative === true : job.authoritativeEventCount > 0,
        });
      }
    },
  };
}

function snapshotSessionId(job) {
  if (job.opDesc === null) return job.legacySessionId;
  if (job.status === 'completed') return job.verifiedSessionId;
  if (job.isContinuation) return job.requestedSessionId;
  if (
    job.status === 'running' &&
    job.isDeclaredCreate &&
    !job.identityInvalid &&
    job.identityConflictReason === null
  ) {
    return job.firstValidObservedSessionId;
  }
  return null;
}

function failedContinuity(job, reason) {
  return {
    operation: job.capKey,
    requestedSessionId: job.requestedSessionId,
    confirmed: false,
    observedSessionIds: [...job.observedSessionIds],
    ...(job.observedTruncated ? { observedTruncated: true } : {}),
    reason,
  };
}

function finishParsedJob(job, parsed, exitCode, seedWarnings) {
  const tracker = job.stderrEvidenceTracker;
  if (Array.isArray(parsed.failureEvidence)) {
    for (const entry of parsed.failureEvidence) {
      tracker.record(entry?.source, entry?.code, entry?.line);
    }
  }
  job.warnings = mergeWarnings(seedWarnings, parsed.warnings);
  const hasConflictOrInvalid = job.identityInvalid || job.identityConflictReason !== null;
  if (!parsed.ok) {
    job.status = 'failed';
    job.errorCode = tracker.getFailureCode() ?? FAILURE_CODES.UNKNOWN;
    // A parser can supply a higher-priority classification even without a sample line.
    if (
      typeof parsed.failureCode === 'string' &&
      Object.hasOwn(FAILURE_CODE_PRIORITY, parsed.failureCode) &&
      FAILURE_CODE_PRIORITY[parsed.failureCode] > FAILURE_CODE_PRIORITY[job.errorCode]
    ) {
      job.errorCode = parsed.failureCode;
    }
    job.error = parsed.error || `Provider "${job.providerId}" exited with code ${exitCode}.`;
    job.errorEvidence = tracker.getEvidence();
    if (job.opDesc !== null && hasConflictOrInvalid) {
      job.continuity = failedContinuity(job, job.identityConflictReason);
      job.warnings = mergeWarnings(job.warnings, [
        'Provider also emitted conflicting or invalid session identity evidence before failing.',
      ]);
    }
    return;
  }

  if (job.opDesc !== null) {
    const hasConfirmedEvent =
      job.authoritativeEventCount > 0 &&
      job.firstValidObservedSessionId !== null &&
      !hasConflictOrInvalid;
    if (job.identitySpec.requireConfirmation && !hasConfirmedEvent) {
      job.status = 'failed';
      job.errorCode = hasConflictOrInvalid
        ? FAILURE_CODES.SESSION_IDENTITY_MISMATCH
        : FAILURE_CODES.SESSION_IDENTITY_UNCONFIRMED;
      job.continuity = failedContinuity(job, job.identityConflictReason ?? 'unconfirmed');
      const problem = hasConflictOrInvalid
        ? 'Provider emitted conflicting or invalid session identity evidence.'
        : 'Provider did not confirm the session identity.';
      job.error = `${problem} The provider process already executed and may have produced side effects. Any allocated worktree was preserved.`;
      return;
    }
    if (hasConfirmedEvent) {
      job.verifiedSessionId = job.firstValidObservedSessionId;
      job.continuity = {
        operation: job.capKey,
        confirmed: true,
        resumable: Boolean(job.identitySpec.resumable),
      };
    } else {
      job.continuity = {
        operation: job.capKey,
        confirmed: false,
        resumable: false,
        ...(hasConflictOrInvalid ? { reason: job.identityConflictReason ?? 'invalid_event' } : {}),
      };
      if (hasConflictOrInvalid) {
        job.warnings = mergeWarnings(job.warnings, [
          'Optional session identity evidence was contradictory or invalid; result is not resumable.',
        ]);
      }
    }
  }
  job.status = 'completed';
  job.result = {
    response: parsed.response ?? '',
    warnings: job.warnings,
    stats: parsed.stats ?? null,
  };
}

function normalizeWorktreeMeta(worktree) {
  if (!worktree || typeof worktree !== 'object') return null;
  const worktreePath = nonEmptyStringOrNull(worktree.worktreePath);
  if (!worktreePath) return null;
  return {
    worktreePath,
    baseCommit: nonEmptyStringOrNull(worktree.baseCommit),
    headCommit: nonEmptyStringOrNull(worktree.headCommit),
  };
}

/**
 * Normalizes optional invocation attribution into the job's passive identity record.
 * `expectedVendor` stays null whenever cleared for potential redirect; `requestedModel`
 * is emitted only when explicitly provided.
 */
function normalizeInvocationAttribution(attribution) {
  if (!attribution || typeof attribution !== 'object') return null;
  const expectedVendor = nonEmptyStringOrNull(attribution.expectedVendor);
  const requestedModel = nonEmptyStringOrNull(attribution.requestedModel);
  return {
    expectedVendor,
    ...(requestedModel ? { requestedModel } : {}),
  };
}

/**
 * Manages provider CLI executions with a hybrid sync-wait + async-fallback lifecycle.
 *
 * - `async: false` (default): waits up to `waitMs` (default 45s). If complete, returns final
 *   result immediately; if still running, returns `{ status: "running", jobId }` without killing
 *   the process.
 * - `async: true`: immediately returns `{ status: "running", jobId }` for parallel fan-out.
 */
export class JobManager {
  #jobs = new Map();
  #defaultWaitMs;
  #maxWaitMs;
  #jobRetentionMs;
  #maxBufferedLines;
  #maxOutputBytes;
  #delegationDepth;
  #baseEnv;
  #spawnFn;

  constructor(options = {}) {
    this.#defaultWaitMs = options.defaultWaitMs ?? 45_000;
    this.#maxWaitMs = options.maxWaitMs ?? 300_000;
    this.#jobRetentionMs = options.jobRetentionMs ?? 1_800_000;
    this.#maxBufferedLines = options.maxBufferedLines ?? 200;
    this.#maxOutputBytes = options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES;
    this.#delegationDepth =
      typeof options.delegationDepth === 'number' &&
      Number.isSafeInteger(options.delegationDepth) &&
      options.delegationDepth >= 0
        ? options.delegationDepth
        : 0;
    this.#baseEnv = options.env ?? null;
    this.#spawnFn = options.spawnFn ?? spawnProcess;
  }

  #clampWaitMs(waitMs, fallback) {
    if (waitMs === undefined || waitMs === null) return fallback;
    const numeric = Number(waitMs);
    if (!Number.isFinite(numeric) || numeric < 0) return fallback;
    return Math.min(Math.floor(numeric), this.#maxWaitMs);
  }

  #pruneExpiredJobs() {
    const cutoff = Date.now() - this.#jobRetentionMs;
    for (const [id, job] of this.#jobs.entries()) {
      if (
        job.processSettled === true &&
        job.status !== 'running' &&
        job.settledAt !== null &&
        job.settledAt < cutoff
      ) {
        this.#jobs.delete(id);
      }
    }
  }

  #formatSnapshot(job, options = {}) {
    const { diagnostics = false, ...extra } = options;
    const now = job.finishedAt ?? Date.now();
    const elapsedMs = Math.max(0, now - job.startedAt);
    const lastEvent = job.events.toArray(1)[0]?.type ?? null;
    const diagFields = diagnostics ? { action: job.action, elapsedMs, timings: { ...job.timings } } : {};
    const attributionField = job.attribution ? { attribution: { ...job.attribution } } : {};
    const routeField = job.route ? { route: { ...job.route } } : {};
    const sessionId = snapshotSessionId(job);
    const worktreeFields = job.worktree
      ? {
          worktreePath: job.worktree.worktreePath,
          ...(job.worktree.baseCommit ? { baseCommit: job.worktree.baseCommit } : {}),
          ...(job.worktree.headCommit ? { headCommit: job.worktree.headCommit } : {}),
          ...(job.worktreeRemoved ? { worktreeRemoved: true } : {}),
        }
      : {};

    if (job.status === 'completed') {
      return {
        status: 'completed',
        jobId: job.jobId,
        provider: job.providerId,
        mode: job.mode,
        sessionId,
        ...(job.continuity ? { continuity: { ...job.continuity } } : {}),
        ...routeField,
        ...worktreeFields,
        ...attributionField,
        ...diagFields,
        ...(job.result.warnings?.length > 0 || diagnostics
          ? { warnings: job.result.warnings ?? [] }
          : {}),
        ...(diagnostics
          ? {
              stats: job.result.stats,
              stderrTail: job.stderrTail.toArray(20),
            }
          : {}),
        ...extra,
        response: job.result.response,
      };
    }

    if (job.status === 'failed') {
      const showContinuity =
        diagnostics ||
        job.errorCode === FAILURE_CODES.SESSION_IDENTITY_MISMATCH ||
        job.errorCode === FAILURE_CODES.SESSION_IDENTITY_UNCONFIRMED;
      return {
        status: 'failed',
        jobId: job.jobId,
        provider: job.providerId,
        mode: job.mode,
        ...(sessionId ? { sessionId } : {}),
        ...worktreeFields,
        error: job.error,
        errorCode: job.errorCode ?? FAILURE_CODES.UNKNOWN,
        ...(typeof job.processExecuted === 'boolean' ? { processExecuted: job.processExecuted } : {}),
        ...(showContinuity && job.continuity
          ? { continuity: { ...job.continuity, observedSessionIds: [...job.continuity.observedSessionIds] } }
          : {}),
        ...(job.warnings.length > 0 || diagnostics ? { warnings: job.warnings } : {}),
        ...(diagnostics ? attributionField : {}),
        ...diagFields,
        ...(diagnostics
          ? {
              ...routeField,
              ...(job.errorEvidence.length
                ? { errorEvidence: job.errorEvidence.map((entry) => ({ ...entry })) }
                : {}),
              stderrTail: job.stderrTail.toArray(20),
            }
          : {}),
        ...extra,
      };
    }

    if (job.status === 'cancelled') {
      return {
        status: 'cancelled',
        jobId: job.jobId,
        provider: job.providerId,
        mode: job.mode,
        ...(sessionId ? { sessionId } : {}),
        ...worktreeFields,
        elapsedMs,
        ...(!job.processSettled ? { terminationPending: true } : {}),
        ...(job.warnings.length > 0 || diagnostics ? { warnings: job.warnings } : {}),
        ...(diagnostics
          ? { ...attributionField, ...routeField, action: job.action, timings: { ...job.timings } }
          : {}),
        ...extra,
      };
    }

    return {
      status: 'running',
      jobId: job.jobId,
      provider: job.providerId,
      mode: job.mode,
      ...(sessionId ? { sessionId } : {}),
      ...worktreeFields,
      elapsedMs,
      ...(lastEvent ? { lastEvent } : {}),
      ...(job.warnings.length > 0 ? { warnings: job.warnings } : {}),
      ...(diagnostics
        ? {
            ...attributionField,
            ...routeField,
            action: job.action,
            timings: { ...job.timings },
            recentEvents: job.events.toArray(10),
            stderrTail: job.stderrTail.toArray(10),
          }
        : {}),
      ...extra,
    };
  }

  async startJob({
    provider,
    action,
    invocation,
    initialSessionId = null,
    worktree = null,
    initialWarnings = [],
    onSessionId = null,
    onIdentityInvalid = null,
    onPreSpawnRollback = null,
    onCleanup = null,
    asyncMode = false,
    waitMs,
    diagnostics = false,
    env,
    signal = null,
  }) {
    let cleanedUp = false;
    const runCleanupOnce = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      try {
        onCleanup?.();
      } catch {
        // Never allow cleanup hooks to mask job errors or block waiter notifications.
      }
    };

    let rolledBack = false;
    const runRollbackOnce = async () => {
      if (rolledBack || typeof onPreSpawnRollback !== 'function') return null;
      rolledBack = true;
      try {
        return await onPreSpawnRollback();
      } catch (rbErr) {
        return {
          removed: false,
          warning: `Pre-spawn worktree rollback failed: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`,
        };
      }
    };

    const attachRollbackWarningToError = (err, rb) => {
      if (rb && !rb.removed && rb.warning) {
        const baseMsg = err instanceof Error ? err.message : String(err);
        const combined = new Error(`${baseMsg} (${rb.warning})`);
        if (err instanceof Error && err.name) combined.name = err.name;
        if (err?.errorCode) combined.errorCode = err.errorCode;
        if (err?.errorReason) combined.errorReason = err.errorReason;
        return combined;
      }
      return err;
    };

    if (signal?.aborted) {
      const rb = await runRollbackOnce();
      runCleanupOnce();
      const err = new Error('Request cancelled before provider execution.');
      err.name = 'AbortError';
      throw attachRollbackWarningToError(err, rb);
    }
    this.#pruneExpiredJobs();

    const jobId = `job_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const startedAt = Date.now();
    const useStreamingParser = typeof provider.createOutputParser === 'function';
    let streamParser = null;
    if (useStreamingParser) {
      try {
        streamParser = provider.createOutputParser();
      } catch (parserErr) {
        const rb = await runRollbackOnce();
        runCleanupOnce();
        throw attachRollbackWarningToError(parserErr, rb);
      }
    }

    const seedWarnings = mergeWarnings(initialWarnings);
    const { capKey, opDesc } = resolveOperationDescriptor(provider, action);
    const isDeclared = opDesc !== null;
    const identitySpec = opDesc?.identity ?? null;
    const isContinuation = identitySpec?.semantics === 'continues' || initialSessionId !== null;
    const isDeclaredCreate = isDeclared && identitySpec.semantics === 'creates';
    const job = {
      jobId,
      providerId: provider.id,
      action,
      mode: invocation.mode ?? 'read-only',
      status: 'running',
      startedAt,
      finishedAt: null,
      settledAt: null,
      processSettled: false,
      processExecuted: null,
      capKey,
      opDesc,
      identitySpec,
      isContinuation,
      isDeclaredCreate,
      requestedSessionId: initialSessionId,
      legacySessionId: initialSessionId,
      firstValidObservedSessionId: null,
      observedSessionIds: [],
      observedKeys: new Set(),
      observedTruncated: false,
      authoritativeEventCount: 0,
      identityInvalid: false,
      identityConflictReason: null,
      verifiedSessionId: null,
      continuity: null,
      worktree: normalizeWorktreeMeta(worktree),
      worktreeRemoved: false,
      attribution: normalizeInvocationAttribution(invocation.attribution),
      route: invocation.route
        ? {
            model: invocation.route.model ?? null,
            reasoningEffort: invocation.route.reasoningEffort ?? null,
            profile: invocation.route.profile ?? null,
          }
        : null,
      timings: {
        firstEventMs: null,
        turnCompletedMs: null,
        exitMs: null,
        closeMs: null,
      },
      events: new RingBuffer(this.#maxBufferedLines),
      stderrTail: new RingBuffer(this.#maxBufferedLines),
      stderrEvidenceTracker: createFailureEvidenceTracker(),
      streamCallbackError: null,
      warnings: [...seedWarnings],
      result: null,
      error: null,
      errorCode: null,
      errorEvidence: [],
      handle: null,
      donePromise: null,
      waiters: new Set(),
    };

    const identity = createIdentityObserver(job, provider, onSessionId, onIdentityInvalid);

    const childEnv = {
      ...(this.#baseEnv ?? process.env),
      ...(invocation.env ?? {}),
      ...(env ?? {}),
      [PARLEY_DEPTH_ENV]: String(this.#delegationDepth + 1),
    };

    let handle;
    try {
      handle = this.#spawnFn({
        command: invocation.command,
        args: invocation.args,
        cwd: invocation.cwd,
        env: childEnv,
        stdinText: invocation.stdinText,
        collectOutput: !useStreamingParser,
        maxOutputBytes: this.#maxOutputBytes,
        onStdoutLine: (line) => {
          try {
            const summary = streamParser
              ? streamParser.pushLine(line)
              : typeof provider.extractEventSummary === 'function'
                ? provider.extractEventSummary(line)
                : null;
            if (!summary) return;
            const eventOffsetMs = Math.max(0, Date.now() - startedAt);
            if (job.timings.firstEventMs === null) {
              job.timings.firstEventMs = eventOffsetMs;
            }
            if (summary.isTerminal && job.timings.turnCompletedMs === null) {
              job.timings.turnCompletedMs = eventOffsetMs;
            }
            identity.observeSummary(summary);
            job.events.push({ at: eventOffsetMs, type: summary.eventType });
          } catch (err) {
            job.streamCallbackError ??= err instanceof Error ? err : new Error(String(err));
            identity.markInvalid();
          }
        },
        onStderrLine: (line) => {
          const trimmed = line.trim();
          if (trimmed) job.stderrTail.push(trimmed);
          try {
            if (typeof streamParser?.pushStderrLine === 'function') {
              streamParser.pushStderrLine(line);
            } else {
              const code = typeof provider.classifyFailureLine === 'function'
                ? provider.classifyFailureLine(line)
                : classifyCommonFailureLine(line);
              if (code) job.stderrEvidenceTracker.record('stderr', code, line);
            }
          } catch (err) {
            job.streamCallbackError ??= err instanceof Error ? err : new Error(String(err));
          }
        },
      });
    } catch (spawnErr) {
      const rb = await runRollbackOnce();
      if (rb) {
        job.worktreeRemoved = Boolean(rb.removed);
        if (rb.warning) {
          job.warnings = mergeWarnings(job.warnings, [rb.warning]);
        }
      }
      runCleanupOnce();
      job.status = 'failed';
      job.finishedAt = Date.now();
      job.settledAt = job.finishedAt;
      job.processSettled = true;
      job.processExecuted = false;
      job.errorCode = FAILURE_CODES.UNKNOWN;
      job.error = spawnErr instanceof Error ? spawnErr.message : String(spawnErr);
      job.donePromise = Promise.resolve();
      this.#jobs.set(jobId, job);
      return this.#formatSnapshot(job, { diagnostics });
    }

    job.handle = handle;
    job.donePromise = handle.promise
      .then(async (procResult) => {
        if (job.finishedAt === null) job.finishedAt = Date.now();
        const closeOffsetMs = Math.max(0, Date.now() - startedAt);
        job.timings.exitMs = procResult.timings?.exitMs ?? closeOffsetMs;
        job.timings.closeMs = procResult.timings?.closeMs ?? closeOffsetMs;

        job.processExecuted = procResult.spawnFailed !== true;
        if (procResult.spawnFailed === true) {
          const rb = await runRollbackOnce();
          if (rb) {
            job.worktreeRemoved = Boolean(rb.removed);
            if (rb.warning) {
              job.warnings = mergeWarnings(job.warnings, [rb.warning]);
            }
          }
        }

        if (job.status === 'cancelled' || procResult.cancelled) {
          job.status = 'cancelled';
          return;
        }

        const executionError = procResult.error || job.streamCallbackError;
        if (executionError) {
          job.status = 'failed';
          job.errorCode = FAILURE_CODES.UNKNOWN;
          job.error = executionError.message || String(executionError);
          return;
        }

        if (!streamParser && procResult.outputTruncated?.stdout) {
          job.status = 'failed';
          job.errorCode = FAILURE_CODES.UNKNOWN;
          job.error = `Provider "${provider.id}" stdout exceeded the ${this.#maxOutputBytes}-byte capture limit.`;
          return;
        }

        let parsed;
        try {
          if (streamParser) {
            const boundedStderr = job.stderrTail.toArray(50).join('\n');
            parsed = streamParser.finalize(boundedStderr, procResult.exitCode);
          } else {
            parsed = provider.parseOutput(procResult.stdout, procResult.stderr, procResult.exitCode);
          }
        } catch (parseErr) {
          job.status = 'failed';
          job.errorCode = FAILURE_CODES.UNKNOWN;
          job.error = `Failed to parse ${provider.id} output: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`;
          return;
        }

        identity.observeFinal(parsed);
        finishParsedJob(job, parsed, procResult.exitCode, seedWarnings);
      })
      .catch((procErr) => {
        if (job.finishedAt === null) job.finishedAt = Date.now();
        const closeOffsetMs = Math.max(0, Date.now() - startedAt);
        if (job.timings.exitMs === null) {
          job.timings.exitMs = closeOffsetMs;
        }
        if (job.timings.closeMs === null) {
          job.timings.closeMs = closeOffsetMs;
        }
        if (job.status === 'cancelled') {
          return;
        }
        job.status = 'failed';
        job.errorCode = FAILURE_CODES.UNKNOWN;
        job.error = procErr instanceof Error ? procErr.message : String(procErr);
      })
      .finally(() => {
        job.processSettled = true;
        job.settledAt = Date.now();
        runCleanupOnce();
        for (const listener of [...job.waiters]) {
          listener();
        }
        job.waiters.clear();
      });

    this.#jobs.set(jobId, job);

    if (asyncMode) {
      if (signal?.aborted) {
        if (job.status === 'running') {
          await this.cancel(jobId, { diagnostics });
        }
        return this.#formatSnapshot(job, { diagnostics });
      }
      return this.#formatSnapshot(job, { diagnostics });
    }

    const effectiveWaitMs = this.#clampWaitMs(waitMs, this.#defaultWaitMs);
    const outcome = await waitForJobs([job], effectiveWaitMs, signal);
    if (outcome.aborted || signal?.aborted) {
      if (job.status === 'running') {
        await this.cancel(jobId, { diagnostics });
      }
      return this.#formatSnapshot(job, { diagnostics });
    }
    return this.#formatSnapshot(job, { diagnostics });
  }

  async getStatus(jobId, options = {}) {
    const job = this.#jobs.get(jobId);
    if (!job) {
      throw new Error(`Unknown or expired jobId "${jobId}".`);
    }

    const diagnostics = Boolean(options.diagnostics);
    if (job.status === 'running') {
      const pollWaitMs = this.#clampWaitMs(options.waitMs, 0);
      if (pollWaitMs > 0) {
        await waitForJobs([job], pollWaitMs, options.signal ?? null);
      }
    }

    return this.#formatSnapshot(job, { diagnostics });
  }

  async getBatchStatus(jobIds, options = {}) {
    if (!Array.isArray(jobIds) || jobIds.length === 0) {
      throw new Error('jobIds must be a non-empty array of job IDs.');
    }
    const resolvedJobs = [];
    const seenRunning = new Set();
    for (const id of jobIds) {
      const job = this.#jobs.get(id);
      if (!job) {
        throw new Error(`Unknown or expired jobId "${id}".`);
      }
      resolvedJobs.push(job);
      if (job.status === 'running' && job.finishedAt === null) {
        seenRunning.add(job);
      }
    }

    const diagnostics = Boolean(options.diagnostics);
    if (seenRunning.size > 0) {
      const pollWaitMs = this.#clampWaitMs(options.waitMs, 0);
      if (pollWaitMs > 0) {
        await waitForJobs([...seenRunning], pollWaitMs, options.signal ?? null);
      }
    }

    const snapshots = resolvedJobs.map((job) => this.#formatSnapshot(job, { diagnostics }));
    let completed = 0;
    let running = 0;
    let failed = 0;
    let cancelled = 0;
    for (const snap of snapshots) {
      if (snap.status === 'completed') completed += 1;
      else if (snap.status === 'running') running += 1;
      else if (snap.status === 'failed') failed += 1;
      else if (snap.status === 'cancelled') cancelled += 1;
    }

    const status =
      running > 0
        ? 'running'
        : failed > 0 && completed === 0
          ? 'failed'
          : completed > 0
            ? 'completed'
            : 'cancelled';

    return {
      status,
      total: snapshots.length,
      completed,
      running,
      failed,
      cancelled,
      jobs: snapshots,
    };
  }

  async cancel(jobId, options = {}) {
    const job = this.#jobs.get(jobId);
    if (!job) {
      throw new Error(`Unknown or expired jobId "${jobId}".`);
    }

    const diagnostics = Boolean(options.diagnostics);
    if (job.status !== 'running') {
      return this.#formatSnapshot(job, { diagnostics, alreadyFinished: true });
    }

    job.status = 'cancelled';
    if (job.handle && typeof job.handle.cancel === 'function') {
      job.handle.cancel();
    }
    await waitForJobs([job], 2_000, null, { waitForSettlement: true });
    if (job.finishedAt === null) {
      job.finishedAt = Date.now();
    }
    return this.#formatSnapshot(job, { diagnostics });
  }

  cancelAll() {
    for (const job of this.#jobs.values()) {
      if (job.status === 'running') {
        job.status = 'cancelled';
        try {
          job.handle?.cancel();
        } catch {
          // Ignore shutdown cancellation errors.
        }
      }
    }
  }

  listJobs(options = {}) {
    const diagnostics = Boolean(options.diagnostics);
    return [...this.#jobs.values()].map((job) => this.#formatSnapshot(job, { diagnostics }));
  }
}
