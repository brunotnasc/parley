import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { JobManager } from '../src/mcp/jobs.mjs';
import { ACTION_TO_CAPABILITY, classifyCommonFailureLine } from '../src/providers/base.mjs';

function createMockProvider() {
  return {
    id: 'mock',
    displayName: 'Mock Provider',
    capabilities: { ask: true, resume: true, review: true, worktreeEdit: true, worktreeResume: true },
    async detect() {
      return { available: true, version: 'mock 1.0.0', resolvedCommand: 'mock', error: null };
    },
    extractEventSummary(line) {
      try {
        const evt = JSON.parse(line);
        if (evt.type === 'thread.started') {
          return { sessionId: evt.thread_id, eventType: evt.type };
        }
        return { eventType: evt.type ?? 'event' };
      } catch {
        return null;
      }
    },
    parseOutput(stdout, stderr, exitCode) {
      if (exitCode !== 0) {
        return { ok: false, sessionId: null, response: '', warnings: [], error: stderr || 'failed' };
      }
      const lines = stdout.trim().split('\n').filter(Boolean).map((l) => JSON.parse(l));
      const thread = lines.find((e) => e.type === 'thread.started');
      const msg = lines.find((e) => e.type === 'agent_message');
      return {
        ok: true,
        sessionId: thread?.thread_id ?? null,
        response: msg?.text ?? '',
        usage: { input_tokens: 10, output_tokens: 5 },
        warnings: [],
        error: null,
        stats: { turnCompleted: true },
      };
    },
  };
}

function createFakeSpawner(behavior) {
  return ({ onStdoutLine, onStderrLine }) => {
    let cancelled = false;
    let resolveProc;
    const promise = new Promise((resolve) => {
      resolveProc = resolve;
    });

    const cancel = () => {
      cancelled = true;
      resolveProc({
        exitCode: null,
        signal: 'SIGTERM',
        cancelled: true,
        stdout: '',
        stderr: '',
        error: null,
      });
    };

    behavior({
      emitStdout: (line) => onStdoutLine?.(line),
      emitStderr: (line) => onStderrLine?.(line),
      finish: (result) => {
        if (!cancelled) resolveProc(result);
      },
      isCancelled: () => cancelled,
    });

    return { child: null, resolved: null, cancel, promise };
  };
}

describe('JobManager', () => {
  it('completes synchronously when process finishes within waitMs', async () => {
    const provider = createMockProvider();
    const stdout = [
      JSON.stringify({ type: 'thread.started', thread_id: 'sess-sync-1' }),
      JSON.stringify({ type: 'agent_message', text: 'Fast reply' }),
    ].join('\n');

    const jobs = new JobManager({
      defaultWaitMs: 500,
      spawnFn: createFakeSpawner(({ emitStdout, finish }) => {
        setTimeout(() => {
          emitStdout(JSON.stringify({ type: 'thread.started', thread_id: 'sess-sync-1' }));
          finish({ exitCode: 0, signal: null, cancelled: false, stdout, stderr: '', error: null });
        }, 15);
      }),
    });

    const res = await jobs.startJob({
      provider,
      action: 'ask',
      invocation: { command: 'mock', args: [], cwd: '/workspace/example', mode: 'read-only' },
    });

    assert.equal(res.status, 'completed');
    assert.equal(res.sessionId, 'sess-sync-1');
    assert.equal(res.response, 'Fast reply');
    assert.equal(res.mode, 'read-only');
  });

  it('falls back to running jobId when waitMs elapses without killing the process, then completes via getStatus long-poll', async () => {
    const provider = createMockProvider();
    let finishSlow;
    const stdout = [
      JSON.stringify({ type: 'thread.started', thread_id: 'sess-slow-1' }),
      JSON.stringify({ type: 'agent_message', text: 'Deep reasoning result' }),
    ].join('\n');

    const jobs = new JobManager({
      defaultWaitMs: 30,
      spawnFn: createFakeSpawner(({ emitStdout, finish }) => {
        emitStdout(JSON.stringify({ type: 'thread.started', thread_id: 'sess-slow-1' }));
        finishSlow = () =>
          finish({ exitCode: 0, signal: null, cancelled: false, stdout, stderr: '', error: null });
      }),
    });

    const initial = await jobs.startJob({
      provider,
      action: 'ask',
      invocation: { command: 'mock', args: [], cwd: '/workspace/example', mode: 'read-only' },
      waitMs: 25,
    });

    assert.equal(initial.status, 'running');
    assert.equal(initial.sessionId, 'sess-slow-1');
    assert.equal(initial.lastEvent, 'thread.started');
    assert.equal(initial.note, undefined);
    assert.equal(initial.timings, undefined);
    assert.equal(initial.stderrTail, undefined);

    setTimeout(() => finishSlow(), 30);
    const completed = await jobs.getStatus(initial.jobId, { waitMs: 500 });
    assert.equal(completed.status, 'completed');
    assert.equal(completed.response, 'Deep reasoning result');
    assert.equal(completed.timings, undefined);
    assert.equal(Object.prototype.hasOwnProperty.call(completed, 'usage'), false);
    assert.equal(completed.warnings, undefined);
  });

  it('supports immediate async fan-out and graceful cancellation', async () => {
    const provider = createMockProvider();
    let cancelObserved = false;

    const jobs = new JobManager({
      spawnFn: createFakeSpawner(({ isCancelled }) => {
        const timer = setInterval(() => {
          if (isCancelled()) {
            cancelObserved = true;
            clearInterval(timer);
          }
        }, 10);
        timer.unref();
      }),
    });

    const started = await jobs.startJob({
      provider,
      action: 'edit_worktree',
      invocation: { command: 'mock', args: [], cwd: '/workspace/example', mode: 'workspace-write' },
      initialSessionId: 'sess-edit-1',
      asyncMode: true,
    });

    assert.equal(started.status, 'running');
    assert.equal(started.sessionId, 'sess-edit-1');
    assert.equal(started.mode, 'workspace-write');

    const cancelled = await jobs.cancel(started.jobId);
    assert.equal(cancelled.status, 'cancelled');
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(cancelObserved, true);
  });

  it('records failed status with stderrTail when provider exits non-zero', async () => {
    const provider = createMockProvider();
    const jobs = new JobManager({
      spawnFn: createFakeSpawner(({ emitStderr, finish }) => {
        emitStderr('rate limit exceeded');
        finish({
          exitCode: 1,
          signal: null,
          cancelled: false,
          stdout: '',
          stderr: 'rate limit exceeded',
          error: null,
        });
      }),
    });

    const failed = await jobs.startJob({
      provider,
      action: 'ask',
      invocation: { command: 'mock', args: [], cwd: '/workspace/example', mode: 'read-only' },
    });

    assert.equal(failed.status, 'failed');
    assert.match(failed.error, /rate limit/);
    assert.equal(failed.stderrTail, undefined);
    assert.equal(failed.timings, undefined);

    const failedDiag = await jobs.getStatus(failed.jobId, { diagnostics: true });
    assert.deepEqual(failedDiag.stderrTail, ['rate limit exceeded']);
    assert.equal(typeof failedDiag.timings.closeMs, 'number');
  });

  it('uses single-pass streaming parser with collectOutput=false, exposes timings, and surfaces stderrTail while running', async () => {
    let observedCollectOutput = null;
    let finishStream;

    const streamingProvider = {
      id: 'stream-mock',
      capabilities: { ask: true, resume: false, review: false, worktreeEdit: false, worktreeResume: false },
      createOutputParser() {
        let sessionId = null;
        let response = '';
        let completed = false;
        return {
          pushLine(line) {
            const evt = JSON.parse(line);
            if (evt.type === 'thread.started') {
              sessionId = evt.thread_id;
              return { sessionId, eventType: evt.type, isTerminal: false };
            }
            if (evt.type === 'agent_message') {
              response = evt.text;
              return { eventType: evt.type, isTerminal: false };
            }
            if (evt.type === 'turn.completed') {
              completed = true;
              return { eventType: evt.type, isTerminal: true };
            }
            return { eventType: evt.type, isTerminal: false };
          },
          finalize(_stderr, exitCode) {
            return {
              ok: exitCode === 0 && completed,
              sessionId,
              response,
              usage: { input_tokens: 1, output_tokens: 1 },
              warnings: [],
              error: null,
              stats: { turnCompleted: completed },
            };
          },
        };
      },
      parseOutput() {
        throw new Error('parseOutput should not be called when createOutputParser is implemented');
      },
    };

    const jobs = new JobManager({
      defaultWaitMs: 30,
      spawnFn: ({ collectOutput, onStdoutLine, onStderrLine }) => {
        observedCollectOutput = collectOutput;
        let resolveProc;
        const promise = new Promise((resolve) => {
          resolveProc = resolve;
        });

        onStdoutLine?.(JSON.stringify({ type: 'thread.started', thread_id: 'sess-live-1' }));
        onStderrLine?.('diagnostic warning while running');

        finishStream = () => {
          onStdoutLine?.(JSON.stringify({ type: 'agent_message', text: 'Streamed final answer' }));
          onStdoutLine?.(JSON.stringify({ type: 'turn.completed' }));
          resolveProc({
            exitCode: 0,
            signal: null,
            cancelled: false,
            stdout: '',
            stderr: '',
            error: null,
            timings: { exitMs: 42, closeMs: 45 },
          });
        };

        return { child: null, resolved: null, cancel: () => {}, promise };
      },
    });

    const running = await jobs.startJob({
      provider: streamingProvider,
      action: 'ask',
      invocation: { command: 'stream-mock', args: [], cwd: '/workspace/example', mode: 'read-only' },
      waitMs: 20,
      diagnostics: true,
    });

    assert.equal(observedCollectOutput, false);
    assert.equal(running.status, 'running');
    assert.deepEqual(running.stderrTail, ['diagnostic warning while running']);
    assert.equal(typeof running.timings.firstEventMs, 'number');
    assert.equal(running.timings.turnCompletedMs, null);

    const compactRunning = await jobs.getStatus(running.jobId);
    assert.equal(compactRunning.timings, undefined);
    assert.equal(compactRunning.stderrTail, undefined);

    setTimeout(() => finishStream(), 15);
    const done = await jobs.getStatus(running.jobId, { waitMs: 500, diagnostics: true });
    assert.equal(done.status, 'completed');
    assert.equal(done.response, 'Streamed final answer');
    assert.equal(typeof done.timings.turnCompletedMs, 'number');
    assert.equal(done.timings.exitMs, 42);
    assert.equal(done.timings.closeMs, 45);
    assert.deepEqual(done.stderrTail, ['diagnostic warning while running']);

    const compactDone = await jobs.getStatus(running.jobId);
    assert.equal(compactDone.timings, undefined);
    assert.equal(Object.prototype.hasOwnProperty.call(compactDone, 'usage'), false);
    assert.equal(compactDone.stats, undefined);
    assert.equal(compactDone.stderrTail, undefined);
  });

  it('fails cleanly when non-streaming stdout overflows maxOutputBytes', async () => {
    const provider = createMockProvider();
    const jobs = new JobManager({
      maxOutputBytes: 64,
      spawnFn: createFakeSpawner(({ finish }) => {
        finish({
          exitCode: 0,
          signal: null,
          cancelled: false,
          stdout: '{"truncated":',
          stderr: '',
          outputTruncated: { stdout: true, stderr: false },
          error: null,
        });
      }),
    });

    const res = await jobs.startJob({
      provider,
      action: 'ask',
      invocation: { command: 'mock', args: [], cwd: '/workspace/example', mode: 'read-only' },
    });

    assert.equal(res.status, 'failed');
    assert.match(res.error, /exceeded the 64-byte capture limit/);
  });

  it('propagates incremented PARLEY_DEPTH on a cloned env without mutating the parent env', async () => {
    const provider = createMockProvider();
    const baseEnv = { EXISTING_FLAG: 'keep', PARLEY_DEPTH: '1' };
    let capturedEnv = null;

    const jobs = new JobManager({
      delegationDepth: 1,
      env: baseEnv,
      spawnFn: ({ env }) => {
        capturedEnv = env;
        return {
          child: null,
          resolved: null,
          cancel: () => {},
          promise: Promise.resolve({
            exitCode: 0,
            signal: null,
            cancelled: false,
            stdout: JSON.stringify({ type: 'agent_message', text: 'ok' }),
            stderr: '',
            error: null,
          }),
        };
      },
    });

    const res = await jobs.startJob({
      provider,
      action: 'ask',
      invocation: { command: 'mock', args: [], cwd: '/workspace/example', mode: 'read-only' },
    });

    assert.equal(res.status, 'completed');
    assert.equal(capturedEnv.EXISTING_FLAG, 'keep');
    assert.equal(capturedEnv.PARLEY_DEPTH, '2');
    assert.notEqual(capturedEnv, baseEnv);
    assert.equal(baseEnv.PARLEY_DEPTH, '1');
  });

  it('marks job failed cleanly when spawnFn returns a rejecting promise', async () => {
    const provider = createMockProvider();
    const jobs = new JobManager({
      defaultWaitMs: 500,
      spawnFn: () => ({
        child: null,
        resolved: null,
        cancel: () => {},
        promise: Promise.reject(new Error('spawn promise crash')),
      }),
    });

    const res = await jobs.startJob({
      provider,
      action: 'ask',
      invocation: { command: 'mock', args: [], cwd: '/workspace/example', mode: 'read-only' },
    });

    assert.equal(res.status, 'failed');
    assert.equal(res.error, 'spawn promise crash');
    assert.equal(res.errorCode, 'unknown');
    assert.equal(Object.hasOwn(res, 'processExecuted'), false);
    const listed = jobs.listJobs();
    assert.equal(listed.length, 1);
    assert.equal(listed[0].status, 'failed');
  });

  it('cleans up waiters from cancelled status polls while the background job stays running', async () => {
    const provider = createMockProvider();
    let finishProc;
    const jobs = new JobManager({
      defaultWaitMs: 500,
      spawnFn: createFakeSpawner(({ finish }) => {
        finishProc = () =>
          finish({
            exitCode: 0,
            signal: null,
            cancelled: false,
            stdout: [
              JSON.stringify({ type: 'thread.started', thread_id: 'sess-poll-1' }),
              JSON.stringify({ type: 'agent_message', text: 'Done after cancelled polls' }),
            ].join('\n'),
            stderr: '',
            error: null,
          });
      }),
    });

    const started = await jobs.startJob({
      provider,
      action: 'ask',
      invocation: { command: 'mock', args: [], cwd: '/workspace/example', mode: 'read-only' },
      asyncMode: true,
    });

    for (let i = 0; i < 50; i += 1) {
      const ac = new AbortController();
      const poll = jobs.getStatus(started.jobId, { waitMs: 5000, signal: ac.signal });
      ac.abort();
      const snap = await poll;
      assert.equal(snap.status, 'running');
    }

    finishProc();
    const completed = await jobs.getStatus(started.jobId, { waitMs: 500 });
    assert.equal(completed.status, 'completed');
    assert.equal(completed.response, 'Done after cancelled polls');
  });

  it('surfaces non-empty warnings on completed jobs even when diagnostics=false', async () => {
    const provider = {
      ...createMockProvider(),
      parseOutput() {
        return {
          ok: true,
          sessionId: 'sess-warn-1',
          response: 'Completed with warning',
          usage: { input_tokens: 4, output_tokens: 2 },
          warnings: ['Deprecated model alias'],
          error: null,
          stats: { turnCompleted: true },
        };
      },
    };
    const jobs = new JobManager({
      defaultWaitMs: 500,
      spawnFn: createFakeSpawner(({ finish }) => {
        finish({ exitCode: 0, signal: null, cancelled: false, stdout: '{}', stderr: '', error: null });
      }),
    });

    const compact = await jobs.startJob({
      provider,
      action: 'ask',
      invocation: { command: 'mock', args: [], cwd: '/workspace/example', mode: 'read-only' },
    });

    assert.equal(compact.status, 'completed');
    assert.deepEqual(compact.warnings, ['Deprecated model alias']);
    assert.equal(Object.prototype.hasOwnProperty.call(compact, 'usage'), false);
    assert.equal(compact.timings, undefined);
  });

  it('omits usage from completed snapshots (both compact and diagnostics) even when a parser emits usage', async () => {
    const finishOk = ({ finish }) => {
      finish({
        exitCode: 0,
        signal: null,
        cancelled: false,
        stdout: JSON.stringify({ type: 'agent_message', text: 'ok' }),
        stderr: '',
        error: null,
      });
    };
    const invocation = { command: 'mock', args: [], cwd: '/workspace/example', mode: 'read-only' };

    const jobs = new JobManager({ spawnFn: createFakeSpawner(finishOk) });
    const done = await jobs.startJob({ provider: createMockProvider(), action: 'ask', invocation });
    assert.equal(done.status, 'completed');
    assert.equal(Object.prototype.hasOwnProperty.call(done, 'usage'), false);
    const diag = await jobs.getStatus(done.jobId, { diagnostics: true });
    assert.equal(Object.prototype.hasOwnProperty.call(diag, 'usage'), false);
    const batch = await jobs.getBatchStatus([done.jobId], { diagnostics: true, waitMs: 0 });
    assert.equal(Object.prototype.hasOwnProperty.call(batch.jobs[0], 'usage'), false);
  });

  it('records expectedVendor and optional requestedModel attribution without confirmed* fields and gates it on non-completed snapshots', async () => {
    const invocation = {
      command: 'mock',
      args: [],
      cwd: '/workspace/example',
      mode: 'read-only',
      attribution: { expectedVendor: 'examplevendor', requestedModel: ' example-model ' },
    };
    let finishLater;
    const jobs = new JobManager({
      defaultWaitMs: 500,
      spawnFn: createFakeSpawner(({ finish }) => {
        finishLater = () =>
          finish({
            exitCode: 0,
            signal: null,
            cancelled: false,
            stdout: JSON.stringify({ type: 'agent_message', text: 'attributed' }),
            stderr: '',
            error: null,
          });
      }),
    });

    const running = await jobs.startJob({
      provider: createMockProvider(),
      action: 'ask',
      invocation,
      asyncMode: true,
    });
    assert.equal(running.attribution, undefined);
    const runningDiag = await jobs.getStatus(running.jobId, { diagnostics: true });
    assert.deepEqual(runningDiag.attribution, {
      expectedVendor: 'examplevendor',
      requestedModel: 'example-model',
    });

    finishLater();
    const done = await jobs.getStatus(running.jobId, { waitMs: 500 });
    assert.equal(done.status, 'completed');
    assert.deepEqual(done.attribution, {
      expectedVendor: 'examplevendor',
      requestedModel: 'example-model',
    });

    const immediateJobs = new JobManager({
      spawnFn: createFakeSpawner(({ finish }) => {
        finish({ exitCode: 0, signal: null, cancelled: false, stdout: '{}', stderr: '', error: null });
      }),
    });

    // Stock route without explicit model omits requestedModel; cleared expectedVendor stays null.
    const stock = await immediateJobs.startJob({
      provider: createMockProvider(),
      action: 'ask',
      invocation: {
        command: 'mock',
        args: [],
        cwd: '/workspace/example',
        mode: 'read-only',
        attribution: { expectedVendor: 'examplevendor', requestedModel: null },
      },
    });
    assert.deepEqual(stock.attribution, { expectedVendor: 'examplevendor' });
    assert.equal(Object.prototype.hasOwnProperty.call(stock.attribution, 'requestedModel'), false);

    const redirected = await immediateJobs.startJob({
      provider: { ...createMockProvider(), defaultVendor: 'examplevendor' },
      action: 'ask',
      invocation: {
        command: 'mock',
        args: [],
        cwd: '/workspace/example',
        mode: 'read-only',
        attribution: { expectedVendor: null },
      },
    });
    assert.deepEqual(redirected.attribution, { expectedVendor: null });

    const unattributed = await immediateJobs.startJob({
      provider: { ...createMockProvider(), defaultVendor: 'examplevendor' },
      action: 'ask',
      invocation: { command: 'mock', args: [], cwd: '/workspace/example', mode: 'read-only' },
    });
    assert.equal(Object.prototype.hasOwnProperty.call(unattributed, 'attribution'), false);
  });

  it('supports getBatchStatus concurrent waiting, order/duplicate preservation, fail-fast errors, and signal cleanup', async () => {
    const provider = createMockProvider();
    const finishers = [];
    const jobs = new JobManager({
      defaultWaitMs: 500,
      spawnFn: createFakeSpawner(({ finish }) => {
        const idx = finishers.length;
        finishers.push(() =>
          finish({
            exitCode: 0,
            signal: null,
            cancelled: false,
            stdout: [
              JSON.stringify({ type: 'thread.started', thread_id: `sess-b-${idx}` }),
              JSON.stringify({ type: 'agent_message', text: `batch-answer-${idx}` }),
            ].join('\n'),
            stderr: '',
            error: null,
          }),
        );
      }),
    });

    const j1 = await jobs.startJob({
      provider,
      action: 'ask',
      invocation: { command: 'mock', args: [], cwd: '/workspace/example', mode: 'read-only' },
      asyncMode: true,
    });
    const j2 = await jobs.startJob({
      provider,
      action: 'ask',
      invocation: { command: 'mock', args: [], cwd: '/workspace/example', mode: 'read-only' },
      asyncMode: true,
    });

    // Rejects invalid/empty jobIds and fails fast before waiting when any ID is unknown
    await assert.rejects(() => jobs.getBatchStatus([]), /non-empty array/);
    await assert.rejects(() => jobs.getBatchStatus(null), /non-empty array/);
    await assert.rejects(() => jobs.getBatchStatus([j1.jobId, 'job_missing'], { waitMs: 5000 }), /Unknown or expired jobId/);

    // Signal abort cleans up waiters cleanly without cancelling background jobs
    const ac = new AbortController();
    const abortedBatchPromise = jobs.getBatchStatus([j1.jobId, j2.jobId], {
      waitMs: 5000,
      signal: ac.signal,
    });
    ac.abort();
    const abortedSnap = await abortedBatchPromise;
    assert.equal(abortedSnap.status, 'running');
    assert.equal(abortedSnap.running, 2);

    // Concurrent wait waits for all running jobs and preserves caller order + duplicate IDs
    setTimeout(() => finishers[1](), 15);
    setTimeout(() => finishers[0](), 30);
    const batchDone = await jobs.getBatchStatus([j2.jobId, j1.jobId, j2.jobId], { waitMs: 500 });
    assert.equal(batchDone.status, 'completed');
    assert.equal(batchDone.total, 3);
    assert.equal(batchDone.completed, 3);
    assert.equal(batchDone.running, 0);
    assert.equal(batchDone.failed, 0);
    assert.equal(batchDone.cancelled, 0);
    assert.deepEqual(
      batchDone.jobs.map((j) => j.response),
      ['batch-answer-1', 'batch-answer-0', 'batch-answer-1'],
    );
  });

  it('runs pre-spawn rollback only on confirmed never-spawned failures (sync throw, async spawnFailed, cancel+spawnFailed, pre-abort, parser throw) and preserves worktree on post-spawn failures', async () => {
    const provider = createMockProvider();
    const inv = { command: 'mock', args: [], cwd: '/workspace/wt_1', mode: 'workspace-write' };
    const wtMeta = { worktreePath: '/workspace/wt_1', baseCommit: 'a'.repeat(40) };

    // 1. Synchronous spawn throw triggers rollback + cleanup and sets worktreeRemoved=true
    let rbCalls = 0;
    let cleanupCalls = 0;
    const syncThrowJobs = new JobManager({
      spawnFn: () => {
        throw new Error('EINVAL sync spawn');
      },
    });
    const syncFailed = await syncThrowJobs.startJob({
      provider,
      action: 'edit_worktree',
      invocation: inv,
      worktree: wtMeta,
      initialWarnings: ['11 Parley-managed worktrees exist'],
      onPreSpawnRollback: async () => {
        rbCalls += 1;
        return { removed: true, warning: null };
      },
      onCleanup: () => {
        cleanupCalls += 1;
      },
    });
    assert.equal(syncFailed.status, 'failed');
    assert.equal(syncFailed.processExecuted, false);
    assert.equal(syncFailed.errorCode, 'unknown');
    assert.equal(syncFailed.worktreePath, '/workspace/wt_1');
    assert.equal(syncFailed.worktreeRemoved, true);
    assert.deepEqual(syncFailed.warnings, ['11 Parley-managed worktrees exist']);
    assert.equal(rbCalls, 1);
    assert.equal(cleanupCalls, 1);

    // 2. Async spawnFailed=true (ENOENT without pid) WITHOUT cancellation triggers rollback and marks failed
    rbCalls = 0;
    cleanupCalls = 0;
    const asyncNoCancelJobs = new JobManager({
      spawnFn: () => ({
        child: null,
        resolved: null,
        cancel: () => {},
        promise: Promise.resolve({
          exitCode: null,
          signal: null,
          cancelled: false,
          spawnFailed: true,
          stdout: '',
          stderr: '',
          error: new Error('spawn ENOENT'),
        }),
      }),
    });
    const asyncFailed = await asyncNoCancelJobs.startJob({
      provider,
      action: 'edit_worktree',
      invocation: inv,
      worktree: wtMeta,
      initialWarnings: ['stale warning'],
      onPreSpawnRollback: async () => {
        rbCalls += 1;
        return { removed: true, warning: null };
      },
      onCleanup: () => {
        cleanupCalls += 1;
      },
    });
    assert.equal(asyncFailed.status, 'failed');
    assert.equal(asyncFailed.processExecuted, false);
    assert.equal(asyncFailed.worktreeRemoved, true);
    assert.deepEqual(asyncFailed.warnings, ['stale warning']);
    assert.equal(rbCalls, 1);
    assert.equal(cleanupCalls, 1);

    // 2b. Async spawnFailed=true (ENOENT without pid) even after cancel() STILL triggers rollback
    rbCalls = 0;
    cleanupCalls = 0;
    let resolveAsyncSpawnErr;
    const asyncCancelRaceJobs = new JobManager({
      spawnFn: () => ({
        child: null,
        resolved: null,
        cancel: () => {
          setTimeout(
            () =>
              resolveAsyncSpawnErr({
                exitCode: null,
                signal: null,
                cancelled: true,
                spawnFailed: true,
                stdout: '',
                stderr: '',
                error: new Error('spawn ENOENT'),
              }),
            15,
          );
        },
        promise: new Promise((r) => {
          resolveAsyncSpawnErr = r;
        }),
      }),
    });
    const raceRunning = await asyncCancelRaceJobs.startJob({
      provider,
      action: 'edit_worktree',
      invocation: inv,
      worktree: wtMeta,
      initialWarnings: ['stale warning'],
      asyncMode: true,
      onPreSpawnRollback: async () => {
        rbCalls += 1;
        return { removed: true, warning: null };
      },
      onCleanup: () => {
        cleanupCalls += 1;
      },
    });
    const raceCancelled = await asyncCancelRaceJobs.cancel(raceRunning.jobId);
    assert.equal(raceCancelled.status, 'cancelled');
    assert.equal(raceCancelled.worktreeRemoved, true);
    assert.deepEqual(raceCancelled.warnings, ['stale warning']);
    assert.equal(rbCalls, 1);
    assert.equal(cleanupCalls, 1);

    // 3. Post-spawn failure (exitCode=1, spawnFailed=false) preserves worktree (zero rollback)
    rbCalls = 0;
    cleanupCalls = 0;
    const postSpawnJobs = new JobManager({
      spawnFn: createFakeSpawner(({ finish }) => {
        finish({
          exitCode: 1,
          signal: null,
          cancelled: false,
          spawnFailed: false,
          stdout: '',
          stderr: 'model error',
          error: null,
        });
      }),
    });
    const postFailed = await postSpawnJobs.startJob({
      provider,
      action: 'edit_worktree',
      invocation: inv,
      worktree: wtMeta,
      initialWarnings: ['threshold warning'],
      onPreSpawnRollback: async () => {
        rbCalls += 1;
        return { removed: true, warning: null };
      },
      onCleanup: () => {
        cleanupCalls += 1;
      },
    });
    assert.equal(postFailed.status, 'failed');
    assert.equal(postFailed.processExecuted, true);
    assert.equal(postFailed.worktreeRemoved, undefined);
    assert.equal(postFailed.worktreePath, '/workspace/wt_1');
    assert.deepEqual(postFailed.warnings, ['threshold warning']);
    assert.equal(rbCalls, 0);
    assert.equal(cleanupCalls, 1);

    // 4. Pre-aborted signal and parser-construction throw run rollback and attach rollback warning to error
    const abortedAc = new AbortController();
    abortedAc.abort();
    await assert.rejects(
      () =>
        postSpawnJobs.startJob({
          provider,
          action: 'edit_worktree',
          invocation: inv,
          worktree: wtMeta,
          signal: abortedAc.signal,
          onPreSpawnRollback: async () => ({ removed: false, warning: 'orphan at /workspace/wt_1' }),
        }),
      /Request cancelled before provider execution.*orphan at \/workspace\/wt_1/,
    );

    const badParserProvider = {
      ...provider,
      createOutputParser() {
        throw new Error('parser init boom');
      },
    };
    await assert.rejects(
      () =>
        postSpawnJobs.startJob({
          provider: badParserProvider,
          action: 'edit_worktree',
          invocation: inv,
          worktree: wtMeta,
          onPreSpawnRollback: async () => ({ removed: false, warning: 'preserved /workspace/wt_1' }),
        }),
      /parser init boom.*preserved \/workspace\/wt_1/,
    );
  });

  it('waits for settlement if cancellation races a pending rollback after the process finishes', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10_000 });
    const child = Promise.withResolvers();
    const rollingBack = Promise.withResolvers();
    const rollback = Promise.withResolvers();
    const jobs = new JobManager({ spawnFn: () => ({ promise: child.promise, cancel() {} }) });
    let cleaned = false;
    const running = await jobs.startJob({
      provider: createMockProvider(),
      action: 'edit_worktree',
      invocation: { command: 'mock', mode: 'workspace-write' },
      worktree: { worktreePath: '/workspace/wt_example' },
      asyncMode: true,
      onPreSpawnRollback() {
        rollingBack.resolve();
        return rollback.promise;
      },
      onCleanup() { cleaned = true; },
    });
    t.mock.timers.tick(15);
    child.resolve({ spawnFailed: true, error: new Error('spawn failure') });
    await rollingBack.promise;
    const cancelling = jobs.cancel(running.jobId);
    await Promise.resolve();
    t.mock.timers.tick(100);
    rollback.resolve({ removed: true });
    const cancelled = await cancelling;
    assert.equal(cleaned, true);
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.elapsedMs, 15);
    assert.equal(cancelled.worktreeRemoved, true);
    assert.equal(cancelled.terminationPending, undefined);
  });

  it('retains pending cancellation until close and grants full retention from settlement', async (t) => {
    t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10_000 });
    const provider = createMockProvider();
    let resolveLingering;
    let cleanupFired = false;
    let resolveCleanup;
    const cleanupDone = new Promise((resolve) => {
      resolveCleanup = resolve;
    });

    const jobs = new JobManager({
      jobRetentionMs: 100,
      spawnFn: ({ command }) => {
        if (command === 'probe') {
          return { promise: Promise.resolve({ exitCode: 0, stdout: '' }) };
        }
        return {
          cancel() {},
          promise: new Promise((resolve) => {
            resolveLingering = resolve;
          }),
        };
      },
    });
    // New jobs trigger the manager's lazy expiry sweep.
    const sweep = () => jobs.startJob({ provider, action: 'ask', invocation: { command: 'probe' } });

    const running = await jobs.startJob({
      provider,
      action: 'edit_worktree',
      invocation: { command: 'mock', args: [], cwd: '/workspace/wt_linger', mode: 'workspace-write' },
      worktree: { worktreePath: '/workspace/wt_linger', baseCommit: 'b'.repeat(40) },
      asyncMode: true,
      onCleanup: () => {
        cleanupFired = true;
        resolveCleanup();
      },
    });

    let cancelResolved = false;
    const cancelPromise = jobs.cancel(running.jobId).then((res) => {
      cancelResolved = true;
      return res;
    });
    t.mock.timers.tick(1_999);
    await Promise.resolve();
    assert.equal(cancelResolved, false, 'cancel() should still wait before 2s grace deadline');

    t.mock.timers.tick(1);
    const cancelled = await cancelPromise;
    assert.equal(cancelled.status, 'cancelled');
    assert.equal(cancelled.elapsedMs, 2_000);
    assert.equal(cancelled.terminationPending, true);
    assert.equal(cancelled.worktreePath, '/workspace/wt_linger');
    t.mock.timers.tick(500);
    await sweep();
    assert.deepEqual(await jobs.getStatus(running.jobId), cancelled);
    assert.deepEqual((await jobs.getBatchStatus([running.jobId])).jobs, [cancelled]);
    assert.equal(cleanupFired, false, 'reservation must stay held while child is still alive');

    // Now the lingering child finally exits.
    resolveLingering({
      exitCode: null,
      signal: 'SIGKILL',
      cancelled: true,
      spawnFailed: false,
      stdout: '',
      stderr: '',
      error: null,
    });
    await cleanupDone;

    assert.equal(cleanupFired, true);
    t.mock.timers.tick(100);
    await sweep();
    const settled = await jobs.getStatus(running.jobId, { diagnostics: true });
    assert.equal(settled.status, 'cancelled');
    assert.equal(settled.terminationPending, undefined);
    assert.equal(settled.elapsedMs, cancelled.elapsedMs);
    assert.equal(settled.timings.exitMs, 2_500);
    assert.equal(settled.timings.closeMs, 2_500);
    t.mock.timers.tick(1);
    await sweep();
    await assert.rejects(jobs.getStatus(running.jobId), /expired jobId/);
    await assert.rejects(jobs.getBatchStatus([running.jobId]), /expired jobId/);
  });
});

async function startIdentityTurn({
  action = 'ask',
  initialSessionId = null,
  comparison = 'provider-normalized',
  normalizeSessionId = (id) => id.toLowerCase(),
  streaming = true,
  parsed = {},
  parserOverrides = {},
  providerOverrides = {},
  ...options
} = {}) {
  const operation = (semantics, enforcedReadOnly, required = true) => ({
    supported: true,
    enforcedReadOnly,
    identity: {
      semantics,
      comparison,
      requireConfirmation: required,
      evidenceEvents: ['session'],
      resumable: required,
    },
  });
  const finalize = () => ({ ok: true, response: 'reply', ...parsed });
  const provider = {
    ...createMockProvider(),
    operations: {
      ask: operation('creates', true),
      resume: operation('continues', true),
      review: operation('ephemeral', true, false),
      worktreeEdit: operation('creates', false),
      worktreeResume: operation('continues', false),
    },
    nativeLinks: { schemes: [], acceptReadOnly: false, generate: false, uriTemplate: null },
    configuredDefaults: { model: null, reasoningEffort: null, profile: null },
    parseSessionReference: (sessionId) => ({ sessionId, source: 'id' }),
    normalizeSessionId,
    classifyFailureLine: classifyCommonFailureLine,
    createOutputParser: streaming
      ? () => ({ pushLine: JSON.parse, finalize, ...parserOverrides })
      : undefined,
    parseOutput: finalize,
    ...providerOverrides,
  };
  const observed = [];
  const child = Promise.withResolvers();
  let callbacks;
  let invalid = 0;
  let cleaned = 0;
  const jobs = new JobManager({
    spawnFn: (args) => {
      callbacks = args;
      return { promise: child.promise, cancel: () => child.resolve({ cancelled: true }) };
    },
  });
  const { jobId } = await jobs.startJob({
    provider,
    action,
    initialSessionId,
    asyncMode: true,
    invocation: {
      command: 'mock',
      mode: action.startsWith('edit_') ? 'workspace-write' : 'read-only',
      route: { model: 'sample', profile: 'example', ignored: true },
      attribution: { expectedVendor: 'sample' },
    },
    onSessionId: (id) => observed.push(id),
    onIdentityInvalid: () => { invalid += 1; },
    onCleanup: () => { cleaned += 1; },
    ...options,
  });
  return {
    jobs,
    jobId,
    observed,
    get invalid() { return invalid; },
    get cleaned() { return cleaned; },
    emit: (sessionId, extra = {}) =>
      callbacks.onStdoutLine(JSON.stringify({ eventType: 'session', sessionId, ...extra })),
    stderr: callbacks.onStderrLine,
    status: (diagnostics = false) => jobs.getStatus(jobId, { diagnostics }),
    cancel: () => jobs.cancel(jobId),
    finish(result = {}) {
      child.resolve({ exitCode: 0, stdout: '', stderr: '', ...result });
      return jobs.getStatus(jobId, { waitMs: 500 });
    },
  };
}

describe('JobManager authoritative session evidence', () => {
  it('maps writable actions and distinguishes resumable creation from optional review', async () => {
    assert.equal(ACTION_TO_CAPABILITY.edit_worktree, 'worktreeEdit');
    assert.equal(ACTION_TO_CAPABILITY.edit_worktree_resume, 'worktreeResume');
    for (const [action, operation, resumable] of [
      ['ask', 'ask', true],
      ['review', 'review', false],
      ['edit_worktree', 'worktreeEdit', true],
    ]) {
      const turn = await startIdentityTurn({ action });
      turn.emit('A', { identityEvent: false });
      const completed = await turn.finish();
      assert.equal(completed.status, 'completed');
      assert.equal(completed.sessionId, 'A');
      assert.deepEqual(completed.continuity, { operation, confirmed: true, resumable });
      assert.deepEqual(completed.route, { model: 'sample', profile: 'example', reasoningEffort: null });
      assert.deepEqual(completed.attribution, { expectedVendor: 'sample' });
      assert.equal(completed.response, 'reply');
    }
  });

  it('keeps the request while running and verifies the first raw ID using the declared comparison', async () => {
    const opts = { action: 'resume', initialSessionId: 'a', parsed: { sessionId: 'a' } };
    const normalized = await startIdentityTurn(opts);
    normalized.emit('A');
    normalized.emit('a');
    assert.equal((await normalized.status()).sessionId, 'a');
    const verified = await normalized.finish();
    assert.equal(verified.sessionId, 'A');
    assert.deepEqual(verified.continuity, { operation: 'resume', confirmed: true, resumable: true });

    const exact = await startIdentityTurn({ ...opts, comparison: 'exact', parsed: { sessionId: 'A' } });
    exact.emit('A');
    assert.equal((await exact.status()).sessionId, 'a');
    const failed = await exact.finish();
    assert.equal(failed.sessionId, 'a');
    assert.equal(failed.errorCode, 'session_identity_mismatch');
    assert.deepEqual(failed.continuity, {
      operation: 'resume', requestedSessionId: 'a', confirmed: false,
      observedSessionIds: ['A'], reason: 'mismatch',
    });
  });

  it('withdraws provisional creation IDs after A -> B -> A even when finalize returns A', async () => {
    const turn = await startIdentityTurn({ parsed: { sessionId: 'A' } });
    turn.emit('A');
    assert.equal((await turn.status()).sessionId, 'A');
    turn.emit('B');
    turn.emit('A');
    assert.equal(Object.hasOwn(await turn.status(), 'sessionId'), false);
    const failed = await turn.finish();
    assert.equal(failed.status, 'failed');
    assert.equal(Object.hasOwn(failed, 'sessionId'), false);
    assert.equal(failed.errorCode, 'session_identity_mismatch');
    assert.deepEqual(failed.continuity, {
      operation: 'ask', requestedSessionId: null, confirmed: false,
      observedSessionIds: ['A', 'B'], reason: 'contradiction',
    });
    assert.deepEqual(turn.observed, ['A', 'B', 'A']);
    const cancelled = await startIdentityTurn();
    cancelled.emit('A');
    const result = await cancelled.cancel();
    assert.equal(result.status, 'cancelled');
    assert.equal(Object.hasOwn(result, 'sessionId'), false);
    assert.equal(result.continuity, undefined);
  });

  it('reserves every emission while limiting reports to five distinct normalized keys', async () => {
    const turn = await startIdentityTurn({ action: 'resume', initialSessionId: 'A' });
    const ids = ['B', 'b', 'A', 'C', 'D', 'E', 'F', 'G', 'A'];
    for (const id of ids) turn.emit(id);
    const result = await turn.finish();
    assert.equal(result.sessionId, 'A');
    assert.equal(result.continuity.reason, 'contradiction');
    assert.deepEqual(result.continuity.observedSessionIds, ['B', 'A', 'C', 'D', 'E']);
    assert.equal(result.continuity.observedTruncated, true);
    assert.deepEqual(turn.observed, ids);
  });

  it('accepts final authoritative evidence and catches non-streaming contradictions and flags', async () => {
    for (const [identityEvidence, sessionId, reason] of [
      [{ observedSessionIds: ['A', 'B', 'A'], authoritative: true }, 'A', 'contradiction'],
      [{ observedSessionIds: ['A'], authoritative: true }, 'B', 'contradiction'],
      [{ observedSessionIds: ['A'], authoritative: true, conflict: true, observedTruncated: true }, null, 'contradiction'],
      [{ observedSessionIds: ['A'], authoritative: false }, 'A', 'unconfirmed'],
      [{ invalid: true }, null, 'invalid_event'],
      [{ authoritative: true }, ' A ', 'invalid_event'],
      [{ authoritative: true }, 'A', null],
    ]) {
      const turn = await startIdentityTurn({ streaming: false, parsed: { identityEvidence, sessionId } });
      const result = await turn.finish();
      assert.equal(result.status, reason ? 'failed' : 'completed');
      assert.equal(result.continuity.reason, reason ?? undefined);
      assert.equal(result.continuity.confirmed, !reason);
      assert.equal(result.continuity.observedTruncated, identityEvidence.observedTruncated);
      if (identityEvidence.observedSessionIds?.length === 3) assert.deepEqual(turn.observed, ['A', 'B', 'A']);
      if (reason === 'invalid_event') assert.equal(turn.invalid, 1);
    }
  });

  it('does not promote bare scalars or unrelated events to authoritative confirmation', async () => {
    for (const streaming of [true, false]) {
      const turn = await startIdentityTurn({ streaming, parsed: { sessionId: 'A' } });
      if (streaming) turn.emit('X', { identityEvent: false, eventType: 'trace' });
      assert.equal((await turn.status()).sessionId, undefined);
      const result = await turn.finish();
      assert.equal(result.errorCode, 'session_identity_unconfirmed');
      assert.deepEqual(result.continuity.observedSessionIds, []);
      assert.deepEqual(turn.observed, streaming ? ['X', 'A'] : ['A']);
    }
  });

  it('rejects malformed raw IDs and failed requested or emitted normalizers irreversibly', async () => {
    for (const [id, normalizeSessionId] of [
      [' A'], ['A '], ['A\n'], [123], ['X', () => '  '], ['X', () => 42],
      ['X', (value) => { if (value === 'A') throw new Error('bad key'); return value; }],
    ]) {
      const turn = await startIdentityTurn({ action: 'resume', initialSessionId: 'A', normalizeSessionId });
      turn.emit(id);
      const result = await turn.finish();
      assert.equal(result.errorCode, 'session_identity_mismatch');
      assert.equal(result.continuity.reason, 'invalid_event');
      assert.ok(turn.invalid > 0);
    }
  });

  it('completes optional review with no resumable ID on absent or unreliable evidence', async () => {
    for (const reason of [null, 'contradiction', 'invalid_event']) {
      const turn = await startIdentityTurn({ action: 'review' });
      if (reason) turn.emit('A');
      if (reason === 'contradiction') turn.emit('B');
      if (reason === 'invalid_event') turn.emit(null, { sessionIdInvalid: true });
      const result = await turn.finish();
      assert.equal(result.status, 'completed');
      assert.equal(result.sessionId, null);
      assert.deepEqual(result.continuity, {
        operation: 'review', confirmed: false, resumable: false, ...(reason ? { reason } : {}),
      });
      if (reason) assert.match(result.warnings[0], /not resumable/);
      else assert.equal(result.warnings, undefined);
    }
  });

  it('preserves a fresh worktree on executed continuation failures', async () => {
    for (const reason of ['unconfirmed', 'mismatch']) {
      let rollbacks = 0;
      const turn = await startIdentityTurn({
        action: 'edit_worktree_resume',
        initialSessionId: 'A',
        worktree: { worktreePath: '/workspace/wt_fresh', baseCommit: 'b'.repeat(40) },
        onPreSpawnRollback: () => { rollbacks += 1; },
      });
      if (reason === 'mismatch') turn.emit('B');
      const result = await turn.finish();
      assert.equal(result.errorCode, 'session_identity_' + reason);
      assert.equal(result.continuity.operation, 'worktreeResume');
      assert.equal(result.continuity.reason, reason);
      assert.equal(result.sessionId, 'A');
      assert.equal(result.processExecuted, true);
      assert.match(result.error, /already executed.*side effects.*worktree was preserved/);
      assert.equal(result.worktreePath, '/workspace/wt_fresh');
      assert.equal(result.worktreeRemoved, undefined);
      assert.equal(rollbacks, 0);
    }
  });

  it('keeps provider failure primary and exposes secondary conflict, route and evidence in diagnostics', async () => {
    const evidence = { source: 'stdout', code: 'vendor_active_writer', line: 'writer busy' };
    const turn = await startIdentityTurn({
      action: 'resume', initialSessionId: 'A', initialWarnings: ['seed'],
      parsed: {
        ok: false, error: 'turn failed', failureCode: 'sqlite_busy',
        failureEvidence: [evidence], warnings: ['parser'],
      },
    });
    turn.stderr('database is locked');
    turn.emit('B');
    const result = await turn.finish();
    assert.equal(result.status, 'failed');
    assert.equal(result.sessionId, 'A');
    assert.equal(result.error, 'turn failed');
    assert.equal(result.errorCode, 'vendor_active_writer');
    assert.deepEqual(result.warnings, [
      'seed', 'parser', 'Provider also emitted conflicting or invalid session identity evidence before failing.',
    ]);
    for (const key of ['route', 'errorEvidence', 'stderrTail', 'continuity']) assert.ok(!(key in result));
    const diagnostic = await turn.status(true);
    assert.equal(diagnostic.continuity.reason, 'mismatch');
    assert.deepEqual(diagnostic.errorEvidence[1], evidence);
    assert.deepEqual(diagnostic.stderrTail, ['database is locked']);
    assert.equal(diagnostic.route.model, 'sample');
  });

  it('classifies non-streaming stderr even when the signature is outside the diagnostic tail', async () => {
    for (const failureCode of [undefined, 'unknown', 'vendor_active_writer']) {
      const turn = await startIdentityTurn({
        streaming: false, providerOverrides: { classifyFailureLine: undefined },
        parsed: { ok: false, error: 'provider failure', failureCode },
      });
      turn.stderr('  SQLITE_BUSY_SNAPSHOT  ');
      for (let i = 0; i < 100; i++) turn.stderr('irrelevant');
      const failed = await turn.finish();
      assert.equal(failed.errorCode, failureCode === 'vendor_active_writer' ? failureCode : 'sqlite_busy');
      assert.equal(failed.continuity, undefined);
      const diagnostic = await turn.status(true);
      assert.deepEqual(diagnostic.errorEvidence, [
        { source: 'stderr', code: 'sqlite_busy', line: 'SQLITE_BUSY_SNAPSHOT' },
      ]);
      assert.ok(!diagnostic.stderrTail.includes('SQLITE_BUSY_SNAPSHOT'));
    }
  });

  for (const hook of ['pushLine', 'pushStderrLine', 'extractEventSummary']) {
    it('contains ' + hook + ' exceptions and drains the child before cleanup', async () => {
      let calls = 0;
      const callback = (line) => {
        calls += 1;
        if (calls === 1) throw new Error('stream failure');
        return JSON.parse(line);
      };
      const turn = await startIdentityTurn({
        streaming: hook !== 'extractEventSummary',
        parserOverrides: { [hook]: callback },
        providerOverrides: { [hook]: callback },
      });
      if (hook === 'pushStderrLine') {
        turn.stderr('bad line');
        turn.stderr('{}');
      } else {
        turn.emit('A');
      }
      turn.emit('B');
      assert.equal(calls, 2);
      assert.equal(turn.invalid, hook === 'pushStderrLine' ? 0 : 1);
      assert.equal(turn.cleaned, 0);
      assert.deepEqual(turn.observed, ['B']);
      assert.equal((await turn.status()).status, 'running');
      const result = await turn.finish();
      assert.equal(result.status, 'failed');
      assert.equal(result.error, 'stream failure');
      assert.equal(result.errorCode, 'unknown');
      assert.equal(turn.cleaned, 1);
    });
  }

  it('exposes effective route on completed snapshots and under diagnostics=true across running, failed, and cancelled states', async () => {
    const expectedRoute = { model: 'sample', reasoningEffort: null, profile: 'example' };

    // 1. Running -> Completed
    const okTurn = await startIdentityTurn();
    assert.equal((await okTurn.jobs.getStatus(okTurn.jobId)).route, undefined);
    assert.equal((await okTurn.jobs.getStatus(okTurn.jobId, { diagnostics: false })).route, undefined);
    assert.deepEqual(
      (await okTurn.jobs.getStatus(okTurn.jobId, { diagnostics: true })).route,
      expectedRoute,
    );

    okTurn.emit('A');
    const completed = await okTurn.finish();
    assert.equal(completed.status, 'completed');
    assert.deepEqual(completed.route, expectedRoute);
    assert.deepEqual(
      (await okTurn.jobs.getStatus(okTurn.jobId, { diagnostics: false })).route,
      expectedRoute,
    );
    assert.deepEqual(
      (await okTurn.jobs.getStatus(okTurn.jobId, { diagnostics: true })).route,
      expectedRoute,
    );

    // 2. Failed
    const failTurn = await startIdentityTurn({
      parsed: { ok: false, error: 'boom' },
    });
    const failed = await failTurn.finish({ exitCode: 1 });
    assert.equal(failed.status, 'failed');
    assert.equal(failed.route, undefined);
    assert.equal((await failTurn.jobs.getStatus(failTurn.jobId)).route, undefined);
    assert.equal(
      (await failTurn.jobs.getStatus(failTurn.jobId, { diagnostics: false })).route,
      undefined,
    );
    assert.deepEqual(
      (await failTurn.jobs.getStatus(failTurn.jobId, { diagnostics: true })).route,
      expectedRoute,
    );

    // 3. Cancelled
    const cancelTurn = await startIdentityTurn();
    const cancelledCompact = await cancelTurn.cancel();
    assert.equal(cancelledCompact.status, 'cancelled');
    assert.equal(cancelledCompact.route, undefined);
    assert.equal((await cancelTurn.jobs.getStatus(cancelTurn.jobId)).route, undefined);
    assert.equal(
      (await cancelTurn.jobs.getStatus(cancelTurn.jobId, { diagnostics: false })).route,
      undefined,
    );
    assert.deepEqual(
      (await cancelTurn.jobs.getStatus(cancelTurn.jobId, { diagnostics: true })).route,
      expectedRoute,
    );
  });
});
