#!/usr/bin/env node
import fs from 'node:fs';
import os from 'node:os';
import {
  GENERIC_URI_SCHEME_RE,
  PRE_JOB_ERROR_CODES,
  getValidatedDeclarations,
  hasControlChars,
  stripOuterAsciiSpaces,
} from '../providers/base.mjs';
import { createCodexProvider } from '../providers/codex.mjs';
import { ProviderRegistry } from '../providers/registry.mjs';
import {
  evaluateDelegationPolicy,
  loadConfig,
  PARLEY_DEPTH_ENV,
  resolveWorktreeRoot,
} from '../utils/config.mjs';
import { getPackageVersion, isMainModule } from '../utils/entry.mjs';
import { buildEffectiveEnv, getEnvValue, isGitRepository } from '../utils/exec.mjs';
import {
  assertValidManagedWorktree,
  createManagedWorktree,
  normalizePathKey,
} from '../utils/worktree.mjs';
import { JobManager } from './jobs.mjs';
import { McpStdioServer } from './protocol.mjs';

const SERVER_INFO = Object.freeze({
  name: 'parley',
  version: getPackageVersion(),
});

const SERVER_INSTRUCTIONS =
  'Parley bridges external CLI agents with read-only consultation (parley_ask, parley_resume, parley_review), ' +
  'isolated Git-worktree edits (parley_edit_worktree), and hybrid async jobs (parley_job_status, parley_job_cancel).';

export const BATCH_JOB_DELIMITER = '<!-- parley:job -->';
const MAX_SESSION_KEYS_PER_TURN = 32;

class ParleyToolError extends Error {
  constructor(message, { errorCode, errorReason = null } = {}) {
    super(message);
    this.name = 'ParleyToolError';
    this.errorCode = errorCode;
    this.errorReason = errorReason;
  }
}

function formatStructuredToolError(err) {
  return formatJsonToolResult(
    {
      status: 'error',
      errorCode: err.errorCode,
      ...(err.errorReason ? { errorReason: err.errorReason } : {}),
      error: err.message,
    },
    { isError: true },
  );
}

function invalidSessionReference(message) {
  return new ParleyToolError(message, { errorCode: PRE_JOB_ERROR_CODES.INVALID_SESSION_REFERENCE });
}

function assertDirectoryExists(cwd) {
  let stat;
  try {
    stat = fs.statSync(cwd);
  } catch {
    throw new Error(`Working directory does not exist: ${cwd}`);
  }
  if (!stat.isDirectory()) {
    throw new Error(`Working directory path is not a directory: ${cwd}`);
  }
}

export function formatJsonToolResult(payload, { isError = false } = {}) {
  return {
    content: [{ type: 'text', text: JSON.stringify(payload) }],
    isError,
  };
}

function formatSingleJobText(snapshot) {
  if (snapshot?.status === 'completed') {
    const { response, ...header } = snapshot;
    const headerLine = JSON.stringify(header);
    const body = typeof response === 'string' ? response : '';
    return body.length > 0 ? `${headerLine}\n\n${body}` : headerLine;
  }
  return JSON.stringify(snapshot);
}

export function formatJobToolResult(snapshot) {
  const isError = snapshot?.status === 'failed' || snapshot?.status === 'error';
  return {
    content: [{ type: 'text', text: formatSingleJobText(snapshot) }],
    isError,
  };
}

const DELIMITER_COLLISION_RE = /<!-- parley:job(?::(\d+))? -->/g;

export function formatBatchJobToolResult(batch) {
  const { jobs, ...summary } = batch;
  const isError = batch?.status === 'failed' || batch?.status === 'error';
  const renderedBlocks = (jobs ?? []).map((job) => formatSingleJobText(job));
  let hasBaseDelimiter = false;
  const usedNonces = new Set();
  for (const block of renderedBlocks) {
    if (!block.includes('<!-- parley:job')) continue;
    DELIMITER_COLLISION_RE.lastIndex = 0;
    let match;
    while ((match = DELIMITER_COLLISION_RE.exec(block)) !== null) {
      if (match[1] === undefined) {
        hasBaseDelimiter = true;
      } else {
        usedNonces.add(Number(match[1]));
      }
    }
  }
  let delimiter = BATCH_JOB_DELIMITER;
  if (hasBaseDelimiter) {
    let nonce = 1;
    while (usedNonces.has(nonce)) {
      nonce += 1;
    }
    delimiter = `<!-- parley:job:${nonce} -->`;
  }
  const jobBlocks = renderedBlocks.map((block) => `${delimiter}\n${block}`);
  const text = [JSON.stringify(summary), ...jobBlocks].join('\n\n');
  return {
    content: [{ type: 'text', text }],
    isError,
  };
}

function parseSingleJobBlock(text) {
  const sepIdx = text.indexOf('\n\n');
  if (sepIdx === -1) {
    const parsed = JSON.parse(text);
    if (
      parsed &&
      typeof parsed === 'object' &&
      !Array.isArray(parsed) &&
      parsed.status === 'completed' &&
      !Object.prototype.hasOwnProperty.call(parsed, 'response')
    ) {
      return { ...parsed, response: '' };
    }
    return parsed;
  }
  const header = JSON.parse(text.slice(0, sepIdx));
  const body = text.slice(sepIdx + 2);
  return { ...header, response: body };
}

export function parseJobToolText(text) {
  if (typeof text !== 'string' || text.length === 0) {
    throw new Error('Tool text must be a non-empty string.');
  }
  const firstNewline = text.indexOf('\n');
  const firstLine = firstNewline === -1 ? text : text.slice(0, firstNewline);
  const header = JSON.parse(firstLine);

  const isBatchHeader =
    header !== null &&
    typeof header === 'object' &&
    !Array.isArray(header) &&
    typeof header.total === 'number' &&
    typeof header.completed === 'number' &&
    typeof header.running === 'number' &&
    typeof header.failed === 'number' &&
    typeof header.cancelled === 'number';

  if (isBatchHeader) {
    if (firstNewline === -1 || header.total === 0) {
      return { ...header, jobs: [] };
    }
    const rest = text.slice(firstNewline);
    if (!rest.startsWith('\n\n')) {
      throw new Error('Malformed batch job payload: missing blank line after summary header.');
    }
    const delimEnd = rest.indexOf('\n', 2);
    if (delimEnd === -1) {
      throw new Error('Malformed batch job payload: missing job delimiter line.');
    }
    const delimiter = rest.slice(2, delimEnd);
    if (!/^<!-- parley:job(?::\d+)? -->$/.test(delimiter)) {
      throw new Error(`Malformed batch job delimiter: ${delimiter}`);
    }
    const marker = `\n\n${delimiter}\n`;
    const parts = rest.split(marker).slice(1);
    return {
      ...header,
      jobs: parts.map((block) => parseSingleJobBlock(block)),
    };
  }

  return parseSingleJobBlock(text);
}

export function createDefaultRegistry(config) {
  const registry = new ProviderRegistry({ defaultProvider: config.defaultProvider });
  registry.register(createCodexProvider(config.providers?.codex ?? {}));
  return registry;
}

export function createParleyTools({
  config,
  registry,
  jobManager,
  checkGitRepo = isGitRepository,
  worktreeOps = { createManagedWorktree, assertValidManagedWorktree },
  delegationPolicy,
  env = process.env,
  homedir = os.homedir(),
}) {
  const effectiveEnv = buildEffectiveEnv(env);
  const policy =
    delegationPolicy ??
    evaluateDelegationPolicy({
      rawDepth: getEnvValue(effectiveEnv, PARLEY_DEPTH_ENV),
      maxDelegationDepth: config.maxDelegationDepth,
    });

  const assertDelegationAllowed = () => {
    if (!policy.allowed) {
      throw new Error(policy.reason);
    }
  };

  // Token-owned in-memory single-server reservations prevent overlapping turns on the same
  // session (including read-only parley_resume vs writable parley_edit_worktree) or worktree.
  // Session keys track sets of active owner tokens so overlapping emitted sessions remain locked
  // until every owning turn settles regardless of completion order.
  const activeWorktrees = new Map();
  const activeSessions = new Map();
  const unresolvedSessionOwners = new Map();

  function resolveTurnSessionReference(provider, rawSessionId, operation) {
    if (typeof rawSessionId !== 'string') {
      throw invalidSessionReference('`sessionId` must be a non-empty string.');
    }
    if (hasControlChars(rawSessionId)) {
      throw invalidSessionReference('`sessionId` must not contain control characters.');
    }
    if (typeof provider.parseSessionReference === 'function') {
      let parsed;
      try {
        parsed = provider.parseSessionReference(rawSessionId, { operation });
      } catch (err) {
        throw new ParleyToolError(err?.message || String(err), {
          errorCode: Object.values(PRE_JOB_ERROR_CODES).includes(err?.errorCode)
            ? err.errorCode
            : PRE_JOB_ERROR_CODES.INVALID_SESSION_REFERENCE,
          errorReason: err?.errorReason,
        });
      }
      if (
        !parsed ||
        typeof parsed !== 'object' ||
        ![Object.prototype, null].includes(Object.getPrototypeOf(parsed)) ||
        typeof parsed.sessionId !== 'string' ||
        !parsed.sessionId.length ||
        hasControlChars(parsed.sessionId) ||
        parsed.sessionId.startsWith('-') ||
        parsed.sessionId !== stripOuterAsciiSpaces(parsed.sessionId) ||
        (parsed.source !== 'id' && parsed.source !== 'native-uri')
      ) {
        throw invalidSessionReference(`Provider "${provider.id}" returned an invalid session reference.`);
      }
      if (operation === 'worktreeResume' && parsed.source === 'native-uri') {
        throw new ParleyToolError('Writable continuation requires a bare session ID.', {
          errorCode: PRE_JOB_ERROR_CODES.SESSION_URI_NOT_ALLOWED,
        });
      }
      return parsed.sessionId;
    }

    const stripped = stripOuterAsciiSpaces(rawSessionId);
    if (!stripped.length || stripped !== stripped.trim()) {
      throw invalidSessionReference('`sessionId` must be non-empty with only ASCII spaces as padding.');
    }
    const scheme = GENERIC_URI_SCHEME_RE.exec(stripped)?.[1].toLowerCase();
    if (
      scheme &&
      registry.list().some((adapter) => {
        const links = getValidatedDeclarations(adapter)?.nativeLinks ?? adapter.nativeLinks;
        return links?.schemes.includes(scheme);
      })
    ) {
      throw new ParleyToolError(`Session URI scheme "${scheme}" conflicts with provider "${provider.id}".`, {
        errorCode: PRE_JOB_ERROR_CODES.SESSION_PROVIDER_CONFLICT,
      });
    }
    return stripped;
  }

  const normalizeSessionKey = (provider, sessionId) => {
    const raw = String(sessionId).trim();
    if (!raw) {
      throw new Error(
        `Session ID for provider "${provider?.id ?? 'unknown'}" must be a non-empty string.`,
      );
    }
    let normalized = raw;
    if (typeof provider?.normalizeSessionId === 'function') {
      const candidate = provider.normalizeSessionId(raw);
      if (typeof candidate !== 'string' || candidate.trim().length === 0) {
        throw new Error(
          `Provider "${provider.id}" normalizeSessionId() must return a non-empty string.`,
        );
      }
      normalized = candidate.trim();
    }
    return JSON.stringify([provider.id, normalized]);
  };

  const hasOtherOwner = (ownerSet, owner) => {
    if (!ownerSet || ownerSet.size === 0) return false;
    for (const token of ownerSet) {
      if (token !== owner) return true;
    }
    return false;
  };

  const addOwner = (map, key, owner) => {
    let set = map.get(key);
    if (!set) {
      set = new Set();
      map.set(key, set);
    }
    set.add(owner);
  };

  const removeOwner = (map, key, owner) => {
    const set = map.get(key);
    if (!set) return;
    set.delete(owner);
    if (set.size === 0) {
      map.delete(key);
    }
  };

  const createTurnReservation = () => {
    let released = false;
    const owner = Symbol('parley-turn');
    const ownedSessionKeys = new Set();
    const ownedUnresolvedProviders = new Set();
    const ownedWorktreeKeys = new Set();

    const markUnresolvedProvider = (provider) => {
      if (released) return;
      addOwner(unresolvedSessionOwners, provider.id, owner);
      ownedUnresolvedProviders.add(provider.id);
    };

    const assertExclusiveSession = (provider, sessionId) => {
      if (hasOtherOwner(unresolvedSessionOwners.get(provider.id), owner)) {
        throw new ParleyToolError(
          `Provider "${provider.id}" has an active turn with an unresolved session ID; wait for it to finish before continuing a session.`,
          { errorCode: PRE_JOB_ERROR_CODES.PARLEY_SESSION_LOCKED, errorReason: 'unresolved_session' },
        );
      }
      let key;
      try {
        key = normalizeSessionKey(provider, sessionId);
      } catch (err) {
        throw invalidSessionReference(err?.message || String(err));
      }
      if (hasOtherOwner(activeSessions.get(key), owner)) {
        throw new ParleyToolError(
          `Session "${sessionId}" on provider "${provider.id}" already has an active turn in progress.`,
          { errorCode: PRE_JOB_ERROR_CODES.PARLEY_SESSION_LOCKED },
        );
      }
      return key;
    };

    return {
      markUnresolvedProvider,
      assertExclusiveSession,
      reserveSession(provider, sessionId) {
        const key = assertExclusiveSession(provider, sessionId);
        addOwner(activeSessions, key, owner);
        ownedSessionKeys.add(key);
      },
      attachEmittedSession(provider, sessionId) {
        if (released) return;
        if (typeof sessionId !== 'string' || sessionId.trim().length === 0) return;
        let key;
        try {
          key = normalizeSessionKey(provider, sessionId);
        } catch {
          // Normalization failed on an already-running child's emitted session ID.
          // Fail closed conservatively: record both the raw trimmed key AND a provider-level
          // unresolved owner token so no continuation on this provider can bypass exclusion
          // if the normalizer later recovers with a different canonical form.
          key = JSON.stringify([provider.id, sessionId.trim()]);
          markUnresolvedProvider(provider);
        }
        if (!ownedSessionKeys.has(key) && ownedSessionKeys.size >= MAX_SESSION_KEYS_PER_TURN) {
          markUnresolvedProvider(provider);
          return;
        }
        addOwner(activeSessions, key, owner);
        ownedSessionKeys.add(key);
      },
      reserveWorktree(canonicalWorktreePath) {
        const key = normalizePathKey(canonicalWorktreePath);
        const existing = activeWorktrees.get(key);
        if (existing !== undefined && existing !== owner) {
          throw new ParleyToolError(
            `Managed worktree "${canonicalWorktreePath}" already has an active edit turn in progress.`,
            { errorCode: PRE_JOB_ERROR_CODES.PARLEY_WORKTREE_LOCKED },
          );
        }
        activeWorktrees.set(key, owner);
        ownedWorktreeKeys.add(key);
      },
      releaseAll() {
        released = true;
        for (const key of ownedSessionKeys) {
          removeOwner(activeSessions, key, owner);
        }
        ownedSessionKeys.clear();
        for (const providerId of ownedUnresolvedProviders) {
          removeOwner(unresolvedSessionOwners, providerId, owner);
        }
        ownedUnresolvedProviders.clear();
        for (const key of ownedWorktreeKeys) {
          if (activeWorktrees.get(key) === owner) {
            activeWorktrees.delete(key);
          }
        }
        ownedWorktreeKeys.clear();
      },
    };
  };

  const sharedProviderProps = {
    provider: { type: 'string' },
    model: { type: 'string' },
    reasoningEffort: { type: 'string', description: 'low|medium|high|xhigh' },
    profile: { type: 'string' },
    waitMs: {
      type: 'integer',
      minimum: 0,
      maximum: config.maxWaitMs,
    },
    async: { type: 'boolean' },
    diagnostics: { type: 'boolean' },
  };

  return [
    {
      name: 'parley_providers',
      description: 'List CLI providers, availability, versions, and capabilities.',
      annotations: { readOnlyHint: true, idempotentHint: true },
      inputSchema: {
        type: 'object',
        properties: {},
        additionalProperties: false,
      },
      async handler(_args, ctx) {
        const providers = await registry.detectAll({ signal: ctx?.signal, env: effectiveEnv });
        return formatJsonToolResult({
          status: 'ok',
          defaultProvider: registry.defaultProviderId,
          defaultWaitMs: config.defaultWaitMs,
          defaultStatusWaitMs: config.defaultStatusWaitMs,
          delegationDepth: policy.depth,
          maxDelegationDepth: policy.maxDelegationDepth,
          delegationAllowed: policy.allowed,
          ...(policy.allowed ? {} : { delegationBlockedReason: policy.reason }),
          preferredRuntime: config.preferredRuntime ?? 'host-native',
          providers,
        });
      },
    },

    {
      name: 'parley_ask',
      description: 'Consult an external CLI agent in read-only mode.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        required: ['prompt', 'cwd'],
        properties: {
          prompt: { type: 'string', minLength: 1 },
          cwd: { type: 'string', minLength: 1 },
          ...sharedProviderProps,
        },
        additionalProperties: false,
      },
      async handler(args, ctx) {
        assertDelegationAllowed();
        assertDirectoryExists(args.cwd);
        const provider = registry.get(args.provider);
        if (!provider.capabilities.ask) {
          throw new Error(`Provider "${provider.id}" does not support parley_ask.`);
        }
        const reservation = createTurnReservation();
        let handedOff = false;
        try {
          const inGitRepo = await checkGitRepo(args.cwd, { signal: ctx?.signal, env: effectiveEnv });
          if (ctx?.signal?.aborted) {
            throw new Error('Request cancelled before provider execution.');
          }
          const invocation = provider.buildAskInvocation({
            ...args,
            skipGitRepoCheck: !inGitRepo,
          });
          handedOff = true;
          const snapshot = await jobManager.startJob({
            provider,
            action: 'ask',
            invocation,
            onSessionId: (sid) => reservation.attachEmittedSession(provider, sid),
            onIdentityInvalid: () => reservation.markUnresolvedProvider(provider),
            onCleanup: () => reservation.releaseAll(),
            asyncMode: Boolean(args.async),
            waitMs: args.waitMs,
            diagnostics: Boolean(args.diagnostics),
            signal: ctx?.signal,
          });
          if (snapshot.status === 'running') {
            if (ctx?.signal?.aborted) {
              await jobManager.cancel(snapshot.jobId, { diagnostics: Boolean(args.diagnostics) });
            } else {
              ctx?.onResponseSuppressed?.(() =>
                jobManager.cancel(snapshot.jobId, { diagnostics: Boolean(args.diagnostics) }),
              );
            }
          }
          return formatJobToolResult(snapshot);
        } catch (err) {
          if (!handedOff) {
            reservation.releaseAll();
          }
          if (err instanceof ParleyToolError || err?.errorCode) return formatStructuredToolError(err);
          throw err;
        }
      },
    },

    {
      name: 'parley_resume',
      description: 'Continue sessionId read-only (use parley_edit_worktree for edits).',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        required: ['sessionId', 'prompt', 'cwd'],
        properties: {
          sessionId: { type: 'string', minLength: 1 },
          prompt: { type: 'string', minLength: 1 },
          cwd: { type: 'string', minLength: 1 },
          ...sharedProviderProps,
        },
        additionalProperties: false,
      },
      async handler(args, ctx) {
        assertDelegationAllowed();
        assertDirectoryExists(args.cwd);
        const provider = registry.get(args.provider);
        if (!provider.capabilities.resume) {
          throw new Error(`Provider "${provider.id}" does not support parley_resume.`);
        }
        const reservation = createTurnReservation();
        let handedOff = false;
        try {
          // Resolve aliases and reserve synchronously before the first await.
          const sessionId = resolveTurnSessionReference(provider, args.sessionId, 'resume');
          reservation.reserveSession(provider, sessionId);
          const inGitRepo = await checkGitRepo(args.cwd, { signal: ctx?.signal, env: effectiveEnv });
          if (ctx?.signal?.aborted) {
            throw new Error('Request cancelled before provider execution.');
          }
          const invocation = provider.buildResumeInvocation({
            ...args,
            sessionId,
            mode: 'read-only',
            skipGitRepoCheck: !inGitRepo,
          });
          reservation.assertExclusiveSession(provider, sessionId);
          handedOff = true;
          const snapshot = await jobManager.startJob({
            provider,
            action: 'resume',
            invocation,
            initialSessionId: sessionId,
            onSessionId: (sid) => reservation.attachEmittedSession(provider, sid),
            onIdentityInvalid: () => reservation.markUnresolvedProvider(provider),
            onCleanup: () => reservation.releaseAll(),
            asyncMode: Boolean(args.async),
            waitMs: args.waitMs,
            diagnostics: Boolean(args.diagnostics),
            signal: ctx?.signal,
          });
          if (snapshot.status === 'running') {
            if (ctx?.signal?.aborted) {
              await jobManager.cancel(snapshot.jobId, { diagnostics: Boolean(args.diagnostics) });
            } else {
              ctx?.onResponseSuppressed?.(() =>
                jobManager.cancel(snapshot.jobId, { diagnostics: Boolean(args.diagnostics) }),
              );
            }
          }
          return formatJobToolResult(snapshot);
        } catch (err) {
          if (!handedOff) {
            reservation.releaseAll();
          }
          if (err instanceof ParleyToolError || err?.errorCode) return formatStructuredToolError(err);
          throw err;
        }
      },
    },

    {
      name: 'parley_review',
      description: 'Run native read-only code review in a Git repo.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        required: ['cwd'],
        properties: {
          cwd: { type: 'string', minLength: 1 },
          scope: {
            type: 'string',
            enum: ['uncommitted', 'base', 'commit', 'custom'],
          },
          target: { type: 'string', minLength: 1, description: 'Branch/SHA.' },
          title: { type: 'string' },
          instructions: {
            type: 'string',
            minLength: 1,
            description: 'Custom prompt (scope="custom").',
          },
          ...sharedProviderProps,
        },
        additionalProperties: false,
      },
      async handler(args, ctx) {
        assertDelegationAllowed();
        assertDirectoryExists(args.cwd);
        const provider = registry.get(args.provider);
        if (!provider.capabilities.review) {
          throw new Error(`Provider "${provider.id}" does not support parley_review.`);
        }
        const reservation = createTurnReservation();
        let handedOff = false;
        try {
          const inGitRepo = await checkGitRepo(args.cwd, { signal: ctx?.signal, env: effectiveEnv });
          if (ctx?.signal?.aborted) {
            throw new Error('Request cancelled before provider execution.');
          }
          if (!inGitRepo) {
            throw new Error(`parley_review requires a Git repository. Not a Git repo: ${args.cwd}`);
          }
          const invocation = provider.buildReviewInvocation(args);
          handedOff = true;
          const snapshot = await jobManager.startJob({
            provider,
            action: 'review',
            invocation,
            onSessionId: (sid) => reservation.attachEmittedSession(provider, sid),
            onIdentityInvalid: () => reservation.markUnresolvedProvider(provider),
            onCleanup: () => reservation.releaseAll(),
            asyncMode: Boolean(args.async),
            waitMs: args.waitMs,
            diagnostics: Boolean(args.diagnostics),
            signal: ctx?.signal,
          });
          if (snapshot.status === 'running') {
            if (ctx?.signal?.aborted) {
              await jobManager.cancel(snapshot.jobId, { diagnostics: Boolean(args.diagnostics) });
            } else {
              ctx?.onResponseSuppressed?.(() =>
                jobManager.cancel(snapshot.jobId, { diagnostics: Boolean(args.diagnostics) }),
              );
            }
          }
          return formatJobToolResult(snapshot);
        } catch (err) {
          if (!handedOff) {
            reservation.releaseAll();
          }
          if (err instanceof ParleyToolError || err?.errorCode) return formatStructuredToolError(err);
          throw err;
        }
      },
    },

    {
      name: 'parley_edit_worktree',
      description: 'Create or continue isolated Git-worktree edits (explicit user request only).',
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: {
        type: 'object',
        required: ['prompt', 'cwd'],
        properties: {
          prompt: { type: 'string', minLength: 1 },
          cwd: { type: 'string', minLength: 1 },
          sessionId: { type: 'string', minLength: 1, description: 'Resume thread.' },
          worktreePath: { type: 'string', minLength: 1, description: 'Existing worktree.' },
          freshWorktree: { type: 'boolean', description: 'New HEAD worktree.' },
          ...sharedProviderProps,
        },
        additionalProperties: false,
      },
      validateArgs(args) {
        if (!args || typeof args !== 'object' || Array.isArray(args)) {
          return [];
        }
        const errors = [];
        for (const key of ['prompt', 'cwd', 'sessionId', 'worktreePath']) {
          if (typeof args[key] === 'string' && args[key].trim().length === 0) {
            errors.push(`parameter "${key}" must not be whitespace-only`);
          }
        }
        const hasSession = args.sessionId !== undefined && args.sessionId !== null;
        const hasPath = args.worktreePath !== undefined && args.worktreePath !== null;
        const isFresh = args.freshWorktree === true;
        if (!hasSession && (hasPath || isFresh)) {
          errors.push('"worktreePath" and "freshWorktree": true require "sessionId"');
        } else if (hasSession && !hasPath && !isFresh) {
          errors.push(
            'continuing with "sessionId" requires either "worktreePath" or "freshWorktree": true',
          );
        } else if (hasPath && isFresh) {
          errors.push('provide either "worktreePath" or "freshWorktree": true, not both');
        }
        return errors;
      },
      async handler(args, ctx) {
        assertDelegationAllowed();
        assertDirectoryExists(args.cwd);
        const provider = registry.get(args.provider);

        const hasSession = args.sessionId !== undefined && args.sessionId !== null;
        const hasPath = args.worktreePath !== undefined && args.worktreePath !== null;
        const isFresh = args.freshWorktree === true;

        if (!hasSession) {
          if (!provider.capabilities.worktreeEdit) {
            throw new Error(`Provider "${provider.id}" does not support parley_edit_worktree.`);
          }
        } else if (!provider.capabilities.worktreeResume) {
          throw new Error(
            `Provider "${provider.id}" does not support writable worktree continuation (worktreeResume).`,
          );
        }

        const reservation = createTurnReservation();
        let created = null;
        let handedOff = false;
        try {
          const sessionId = hasSession
            ? resolveTurnSessionReference(provider, args.sessionId, 'worktreeResume')
            : null;
          if (sessionId) reservation.reserveSession(provider, sessionId);
          const inGitRepo = await checkGitRepo(args.cwd, { signal: ctx?.signal, env: effectiveEnv });
          if (ctx?.signal?.aborted) {
            throw new Error('Request cancelled before provider execution.');
          }
          if (!inGitRepo) {
            throw new Error(
              `parley_edit_worktree requires a Git repository for worktree isolation. Not a Git repo: ${args.cwd}`,
            );
          }

          const worktreeRoot = resolveWorktreeRoot(config, { env: effectiveEnv, homedir });
          let invocation;
          let action;
          let worktreeMeta;
          let initialWarnings = [];
          let onPreSpawnRollback = null;

          if (!hasSession) {
            // Form 1: Create new detached managed worktree + new session
            created = await worktreeOps.createManagedWorktree({
              cwd: args.cwd,
              worktreeRoot,
              warnThreshold: config.worktreeWarnThreshold,
              homedir,
              signal: ctx?.signal,
              env: effectiveEnv,
            });
            reservation.reserveWorktree(created.worktreePath);
            invocation = provider.buildWorktreeEditInvocation({
              ...args,
              cwd: created.worktreePath,
              worktreeVerified: true,
            });
            action = 'edit_worktree';
            worktreeMeta = {
              worktreePath: created.worktreePath,
              baseCommit: created.baseCommit,
            };
            initialWarnings = created.warnings ?? [];
            onPreSpawnRollback = created.removePreSpawnWorktree;
          } else if (hasPath) {
            // Form 2: Resume sessionId in existing validated managed worktree (never auto-removed)
            const validated = await worktreeOps.assertValidManagedWorktree({
              cwd: args.cwd,
              worktreePath: args.worktreePath.trim(),
              worktreeRoot,
              homedir,
              signal: ctx?.signal,
              env: effectiveEnv,
            });
            reservation.reserveWorktree(validated.worktreePath);
            invocation = provider.buildWorktreeResumeInvocation({
              ...args,
              cwd: validated.worktreePath,
              sessionId,
              worktreeVerified: true,
            });
            action = 'edit_worktree_resume';
            worktreeMeta = {
              worktreePath: validated.worktreePath,
              headCommit: validated.headCommit,
            };
          } else if (isFresh) {
            // Form 3: Resume sessionId in a freshly allocated detached worktree at current HEAD
            created = await worktreeOps.createManagedWorktree({
              cwd: args.cwd,
              worktreeRoot,
              warnThreshold: config.worktreeWarnThreshold,
              homedir,
              signal: ctx?.signal,
              env: effectiveEnv,
            });
            reservation.reserveWorktree(created.worktreePath);
            invocation = provider.buildWorktreeResumeInvocation({
              ...args,
              cwd: created.worktreePath,
              sessionId,
              worktreeVerified: true,
            });
            action = 'edit_worktree_resume';
            worktreeMeta = {
              worktreePath: created.worktreePath,
              baseCommit: created.baseCommit,
            };
            initialWarnings = created.warnings ?? [];
            onPreSpawnRollback = created.removePreSpawnWorktree;
          }

          if (sessionId) {
            reservation.assertExclusiveSession(provider, sessionId);
          }
          handedOff = true;
          const snapshot = await jobManager.startJob({
            provider,
            action,
            invocation,
            initialSessionId: sessionId,
            worktree: worktreeMeta,
            initialWarnings,
            onSessionId: (sid) => reservation.attachEmittedSession(provider, sid),
            onIdentityInvalid: () => reservation.markUnresolvedProvider(provider),
            onPreSpawnRollback,
            onCleanup: () => reservation.releaseAll(),
            asyncMode: Boolean(args.async),
            waitMs: args.waitMs,
            diagnostics: Boolean(args.diagnostics),
            signal: ctx?.signal,
          });
          if (snapshot.status === 'running') {
            if (ctx?.signal?.aborted) {
              await jobManager.cancel(snapshot.jobId, { diagnostics: Boolean(args.diagnostics) });
            } else {
              ctx?.onResponseSuppressed?.(() =>
                jobManager.cancel(snapshot.jobId, { diagnostics: Boolean(args.diagnostics) }),
              );
            }
          }
          return formatJobToolResult(snapshot);
        } catch (err) {
          if (!handedOff) {
            let rollbackWarning = null;
            if (created && typeof created.removePreSpawnWorktree === 'function') {
              try {
                const rb = await created.removePreSpawnWorktree();
                if (!rb?.removed && rb?.warning) {
                  rollbackWarning = rb.warning;
                }
              } catch (rbErr) {
                rollbackWarning = `Pre-spawn worktree rollback failed: ${rbErr instanceof Error ? rbErr.message : String(rbErr)}`;
              }
            }
            reservation.releaseAll();
            if (rollbackWarning) {
              const baseMsg = err instanceof Error ? err.message : String(err);
              const message = `${baseMsg} (${rollbackWarning})`;
              if (err instanceof ParleyToolError || err?.errorCode) {
                return formatStructuredToolError(new ParleyToolError(message, err));
              }
              const combined = new Error(message);
              if (err instanceof Error && err.name) combined.name = err.name;
              throw combined;
            }
          }
          if (err instanceof ParleyToolError || err?.errorCode) return formatStructuredToolError(err);
          throw err;
        }
      },
    },

    {
      name: 'parley_job_status',
      description: 'Wait on or check status of jobId or batch jobIds.',
      annotations: { readOnlyHint: true },
      inputSchema: {
        type: 'object',
        properties: {
          jobId: { type: 'string', minLength: 1 },
          jobIds: {
            type: 'array',
            minItems: 1,
            maxItems: 16,
            items: { type: 'string', minLength: 1 },
            description: 'Batch IDs (XOR jobId).',
          },
          waitMs: {
            type: 'integer',
            minimum: 0,
            maximum: config.maxWaitMs,
          },
          diagnostics: {
            type: 'boolean',
          },
        },
        additionalProperties: false,
      },
      // Keep inputSchema flat (no top-level oneOf/anyOf) for LLM host compatibility; enforce XOR here.
      validateArgs(args) {
        const hasJobId = args?.jobId !== undefined;
        const hasJobIds = args?.jobIds !== undefined;
        if (hasJobId === hasJobIds) {
          return ['provide exactly one of "jobId" or "jobIds"'];
        }
        return [];
      },
      async handler(args, ctx) {
        const waitMs = args.waitMs ?? config.defaultStatusWaitMs;
        const diagnostics = Boolean(args.diagnostics);
        if (args.jobIds !== undefined) {
          const batch = await jobManager.getBatchStatus(args.jobIds, {
            waitMs,
            diagnostics,
            signal: ctx?.signal,
          });
          return formatBatchJobToolResult(batch);
        }
        const snapshot = await jobManager.getStatus(args.jobId, {
          waitMs,
          diagnostics,
          signal: ctx?.signal,
        });
        return formatJobToolResult(snapshot);
      },
    },

    {
      name: 'parley_job_cancel',
      description: 'Terminate a running job and its child process tree.',
      annotations: { readOnlyHint: false, destructiveHint: false },
      inputSchema: {
        type: 'object',
        required: ['jobId'],
        properties: {
          jobId: { type: 'string', minLength: 1 },
          diagnostics: { type: 'boolean' },
        },
        additionalProperties: false,
      },
      async handler(args) {
        const snapshot = await jobManager.cancel(args.jobId, {
          diagnostics: Boolean(args.diagnostics),
        });
        return formatJobToolResult(snapshot);
      },
    },
  ];
}

export function createParleyServer(options = {}) {
  const effectiveEnv = buildEffectiveEnv(options.env ?? process.env);
  const homedir = options.homedir ?? os.homedir();
  const config = options.config ?? loadConfig({ env: effectiveEnv, homedir });
  const rawDepth = Object.prototype.hasOwnProperty.call(options, 'depth')
    ? options.depth
    : getEnvValue(effectiveEnv, PARLEY_DEPTH_ENV);
  const delegationPolicy = evaluateDelegationPolicy({
    rawDepth,
    maxDelegationDepth: config.maxDelegationDepth,
  });

  const registry = options.registry ?? createDefaultRegistry(config);
  const jobManager =
    options.jobManager ??
    new JobManager({
      defaultWaitMs: config.defaultWaitMs,
      maxWaitMs: config.maxWaitMs,
      jobRetentionMs: config.jobRetentionMs,
      maxBufferedLines: config.maxBufferedLines,
      delegationDepth: delegationPolicy.depth ?? 0,
      env: effectiveEnv,
      spawnFn: options.spawnFn,
    });

  const tools = createParleyTools({
    config,
    registry,
    jobManager,
    checkGitRepo: options.checkGitRepo ?? isGitRepository,
    worktreeOps: options.worktreeOps ?? { createManagedWorktree, assertValidManagedWorktree },
    delegationPolicy,
    env: effectiveEnv,
    homedir,
  });

  const server = new McpStdioServer({
    input: options.input ?? process.stdin,
    output: options.output ?? process.stdout,
    serverInfo: SERVER_INFO,
    instructions: SERVER_INSTRUCTIONS,
    tools,
    onLog: options.onLog ?? ((msg) => process.stderr.write(`[parley] ${msg}\n`)),
    onClose: options.onClose ?? (() => jobManager.cancelAll()),
  });

  return { server, config, registry, jobManager, tools, delegationPolicy };
}

export function runMcpServer(options = {}) {
  const instance = createParleyServer(options);
  instance.server.start();

  const shutdown = () => {
    instance.jobManager.cancelAll();
  };

  process.on('SIGINT', () => {
    shutdown();
    process.exit(0);
  });
  process.on('SIGTERM', () => {
    shutdown();
    process.exit(0);
  });

  return instance;
}

if (isMainModule(import.meta.url)) {
  runMcpServer();
}
