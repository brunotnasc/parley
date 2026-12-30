import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BATCH_JOB_DELIMITER, createParleyServer, parseJobToolText } from '../src/mcp/server.mjs';
import { MCP_META_KEYS, validateToolArguments } from '../src/mcp/protocol.mjs';
import { classifyCommonFailureLine, stripOuterAsciiSpaces } from '../src/providers/base.mjs';
import { createCodexProvider } from '../src/providers/codex.mjs';
import { ProviderRegistry } from '../src/providers/registry.mjs';
import { DEFAULT_CONFIG } from '../src/utils/config.mjs';
import { spawnProcess } from '../src/utils/exec.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function createInProcessClient(serverOptions) {
  const input = new PassThrough();
  const output = new PassThrough();
  const pending = new Map();
  const received = [];
  let buffer = '';
  let nextId = 1;

  output.setEncoding('utf8');
  output.on('data', (chunk) => {
    buffer += chunk;
    const lines = buffer.split('\n');
    buffer = lines.pop() ?? '';
    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) continue;
      const msg = JSON.parse(trimmed);
      received.push(msg);
      const waiter = pending.get(msg.id);
      if (waiter) {
        pending.delete(msg.id);
        waiter(msg);
      }
    }
  });

  const instance = createParleyServer({ ...serverOptions, input, output });
  instance.server.start();

  const sendRaw = (payload) => {
    input.write(`${JSON.stringify(payload)}\n`);
  };

  const sendLine = (rawLine) => {
    input.write(`${rawLine}\n`);
  };

  const request = (method, params) => {
    const id = nextId++;
    return new Promise((resolve) => {
      pending.set(id, resolve);
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  };

  const startRequest = (method, params) => {
    const id = nextId++;
    const promise = new Promise((resolve) => {
      pending.set(id, resolve);
    });
    input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    return { id, promise };
  };

  const notify = (method, params) => {
    input.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  };

  const close = () => {
    instance.jobManager.cancelAll();
    input.end();
  };

  return { request, startRequest, sendRaw, sendLine, notify, close, instance, received };
}

function createStubProvider(invocationsLog) {
  return {
    id: 'stub',
    displayName: 'Stub CLI',
    capabilities: { ask: true, resume: true, review: true, worktreeEdit: true, worktreeResume: true },
    async detect() {
      return { available: true, version: 'stub 0.1.0', resolvedCommand: 'stub', error: null };
    },
    buildAskInvocation(opts) {
      invocationsLog.push({ op: 'ask', opts });
      return { command: 'stub', args: ['ask'], cwd: opts.cwd, stdinText: opts.prompt, mode: 'read-only' };
    },
    buildResumeInvocation(opts) {
      invocationsLog.push({ op: 'resume', opts });
      return {
        command: 'stub',
        args: ['resume', opts.sessionId],
        cwd: opts.cwd,
        stdinText: opts.prompt,
        mode: opts.mode,
      };
    },
    buildReviewInvocation(opts) {
      invocationsLog.push({ op: 'review', opts });
      return { command: 'stub', args: ['review'], cwd: opts.cwd, stdinText: opts.instructions ?? null, mode: 'read-only' };
    },
    buildWorktreeEditInvocation(opts) {
      invocationsLog.push({ op: 'edit_worktree', opts });
      return {
        command: 'stub',
        args: ['edit'],
        cwd: opts.cwd,
        stdinText: opts.prompt,
        mode: 'workspace-write',
      };
    },
    buildWorktreeResumeInvocation(opts) {
      invocationsLog.push({ op: 'edit_worktree_resume', opts });
      return {
        command: 'stub',
        args: ['edit-resume', opts.sessionId],
        cwd: opts.cwd,
        stdinText: opts.prompt,
        mode: 'workspace-write',
      };
    },
    parseOutput(stdout) {
      const data = JSON.parse(stdout);
      return {
        ok: true,
        sessionId: data.sessionId,
        response: data.response,
        usage: { input_tokens: 5, output_tokens: 3 },
        warnings: [],
        error: null,
        stats: { turnCompleted: true },
      };
    },
  };
}

describe('Codex MCP working directory normalization', () => {
  const sessionId = '00000000-0000-4000-8000-000000000001';

  function mockCodexTurn(onStdoutLine, emittedSessionId, gate) {
    return {
      cancel: () => gate?.resolve(),
      promise: Promise.resolve().then(async () => {
        onStdoutLine(JSON.stringify({ type: 'thread.started', thread_id: emittedSessionId }));
        await gate?.promise;
        onStdoutLine(JSON.stringify({
          type: 'item.completed',
          item: { type: 'agent_message', text: 'Example response' },
        }));
        onStdoutLine(JSON.stringify({ type: 'turn.completed' }));
        return { exitCode: 0 };
      }),
    };
  }

  function assertSpawn(spawn, { cwd, mode, subcommand, sessionId: resumeSessionId }) {
    assert.equal(spawn.args[0], 'exec');
    assert.equal(spawn.args.filter((arg) => arg === '-s').length, 1);
    assert.equal(spawn.args[spawn.args.indexOf('-s') + 1], mode);
    assert.equal(spawn.args.filter((arg) => arg === '-C').length, 1);
    assert.equal(spawn.args[spawn.args.indexOf('-C') + 1], cwd);
    assert.equal(spawn.cwd, cwd);
    assert.deepEqual(
      spawn.args.filter((arg) => arg === 'resume' || arg === 'review'),
      subcommand ? [subcommand] : [],
    );
    if (subcommand === 'resume') {
      assert.deepEqual(spawn.args.slice(-3), ['--', resumeSessionId, '-']);
    }
  }

  async function createClient(t, provider, {
    worktreeOps,
    startTurn = (onStdoutLine) => mockCodexTurn(onStdoutLine, sessionId),
  } = {}) {
    const registry = new ProviderRegistry({ defaultProvider: 'codex' }).register(provider);
    const spawns = [];
    const client = createInProcessClient({
      config: { ...DEFAULT_CONFIG },
      registry,
      depth: 0,
      checkGitRepo: async () => true,
      worktreeOps,
      spawnFn: ({ args, cwd, onStdoutLine }) => {
        spawns.push({ args, cwd });
        return startTurn(onStdoutLine, spawns.length);
      },
    });
    t.after(client.close);
    await client.request('initialize', {
      protocolVersion: '2025-03-26',
      capabilities: {},
      clientInfo: { name: 'test-client', version: '1.0.0' },
    });
    client.notify('notifications/initialized', {});

    const request = (name, args) => client.request('tools/call', { name, arguments: args });
    const call = async (name, args, expected) => {
      const spawnCount = spawns.length;
      const response = await request(name, args);
      assert.equal(response.result?.isError, false, JSON.stringify(response));
      const result = parseJobToolText(response.result.content[0].text);
      assert.equal(result.status, 'completed');
      assert.equal(spawns.length, spawnCount + 1);
      assertSpawn(spawns[spawnCount], { ...expected, sessionId: args.sessionId });
      return result;
    };
    return { request, call, spawns };
  }

  it('normalizes the spawned worktree cwd and preserves worktree metadata in all three forms', async (t) => {
    const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-codex-cwd-'));
    t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
    const worktreePath = 'd:\\worktrees\\wt_000000000001';
    const freshWorktreePath = 'd:\\worktrees\\wt_000000000002';
    const baseCommit = 'a'.repeat(40);
    const headCommit = 'b'.repeat(40);
    const allocatedPaths = [worktreePath, freshWorktreePath];
    const { call } = await createClient(t, createCodexProvider({}, { platform: 'win32' }), {
      worktreeOps: {
        createManagedWorktree: async () => ({
          worktreePath: allocatedPaths.shift(),
          baseCommit,
          warnings: [],
          removePreSpawnWorktree: async () => ({ removed: true, warning: null }),
        }),
        assertValidManagedWorktree: async ({ worktreePath: requestedPath }) => {
          assert.equal(requestedPath, worktreePath);
          return { worktreePath, headCommit };
        },
      },
    });

    const edit = await call('parley_edit_worktree', {
      cwd,
      prompt: 'Edit the example project',
    }, { cwd: 'D:\\worktrees\\wt_000000000001', mode: 'workspace-write' });
    assert.equal(edit.worktreePath, worktreePath);
    assert.equal(edit.baseCommit, baseCommit);
    assert.equal(edit.sessionId, sessionId);

    const resumed = await call('parley_edit_worktree', {
      cwd,
      sessionId: edit.sessionId,
      worktreePath: edit.worktreePath,
      prompt: 'Continue editing',
    }, { cwd: 'D:\\worktrees\\wt_000000000001', mode: 'workspace-write', subcommand: 'resume' });
    assert.equal(resumed.worktreePath, worktreePath);
    assert.equal(resumed.headCommit, headCommit);

    const fresh = await call('parley_edit_worktree', {
      cwd,
      sessionId: edit.sessionId,
      freshWorktree: true,
      prompt: 'Continue from fresh HEAD',
    }, { cwd: 'D:\\worktrees\\wt_000000000002', mode: 'workspace-write', subcommand: 'resume' });
    assert.equal(fresh.worktreePath, freshWorktreePath);
    assert.equal(fresh.baseCommit, baseCommit);
  });

  it(
    'normalizes a real Windows caller cwd before spawning ask, resume, and review',
    { skip: process.platform !== 'win32' },
    async (t) => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-codex-cwd-'));
      t.after(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
      assert.match(tmpDir, /^[a-z]:[\\/]/i);
      const cwd = tmpDir[0].toLowerCase() + tmpDir.slice(1);
      const expectedCwd = tmpDir[0].toUpperCase() + tmpDir.slice(1);
      const { call } = await createClient(t, createCodexProvider());
      const expected = { cwd: expectedCwd, mode: 'read-only' };

      const ask = await call('parley_ask', { cwd, prompt: 'Inspect the example project' }, expected);
      assert.equal(ask.sessionId, sessionId);
      await call('parley_resume', { cwd, sessionId: ask.sessionId, prompt: 'Continue' }, {
        ...expected,
        subcommand: 'resume',
      });
      await call('parley_review', { cwd }, { ...expected, subcommand: 'review' });
    },
  );

  it(
    'reserves a Windows worktree across drive-letter casing until the active turn completes',
    { skip: process.platform !== 'win32' },
    async (t) => {
      const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-codex-cwd-'));
      t.after(() => fs.rmSync(cwd, { recursive: true, force: true }));
      const lowerPath = 'd:\\worktrees\\wt_000000000001';
      const upperPath = 'D:\\worktrees\\wt_000000000001';
      const otherSessionId = '00000000-0000-4000-8000-000000000002';
      const firstTurn = Promise.withResolvers();
      const { request, call, spawns } = await createClient(t, createCodexProvider(), {
        worktreeOps: {
          createManagedWorktree: async () => ({
            worktreePath: lowerPath,
            baseCommit: 'a'.repeat(40),
            removePreSpawnWorktree: async () => ({ removed: true, warning: null }),
          }),
          assertValidManagedWorktree: async ({ worktreePath }) => ({
            worktreePath,
            headCommit: 'b'.repeat(40),
          }),
        },
        startTurn: (onStdoutLine, spawnCount) => spawnCount === 1
          ? mockCodexTurn(onStdoutLine, sessionId, firstTurn)
          : mockCodexTurn(onStdoutLine, otherSessionId),
      });

      const active = await request('parley_edit_worktree', { cwd, prompt: 'Start editing', async: true });
      assert.equal(active.result?.isError, false, JSON.stringify(active));
      const running = parseJobToolText(active.result.content[0].text);
      assert.equal(running.status, 'running');
      assert.equal(running.worktreePath, lowerPath);
      assert.equal(spawns.length, 1);
      const expected = { cwd: upperPath, mode: 'workspace-write' };
      assertSpawn(spawns[0], expected);

      const continuation = {
        cwd,
        sessionId: otherSessionId,
        worktreePath: upperPath,
        prompt: 'Continue editing',
      };
      const blocked = await request('parley_edit_worktree', continuation);
      assert.equal(blocked.result?.isError, true, JSON.stringify(blocked));
      assert.equal(parseJobToolText(blocked.result.content[0].text).errorCode, 'parley_worktree_locked');
      assert.equal(spawns.length, 1);

      firstTurn.resolve();
      const status = await request('parley_job_status', { jobId: running.jobId, waitMs: 1_000 });
      assert.equal(status.result?.isError, false, JSON.stringify(status));
      assert.equal(parseJobToolText(status.result.content[0].text).status, 'completed');

      const retried = await call('parley_edit_worktree', continuation, { ...expected, subcommand: 'resume' });
      assert.equal(retried.sessionId, otherSessionId);
      assert.equal(retried.worktreePath, upperPath);
    },
  );
});

describe('Parley MCP server (in-process transport)', () => {
  it('handles initialize, tools/list, parley_providers, ask, resume, review, and worktree guardrails', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-mcp-test-'));
    const invocations = [];
    let isGit = true;

    const registry = new ProviderRegistry({ defaultProvider: 'stub' });
    registry.register(createStubProvider(invocations));

    const spawnedEnvs = [];
    let wtSeq = 0;
    const client = createInProcessClient({
      config: { ...DEFAULT_CONFIG },
      registry,
      depth: 0,
      checkGitRepo: async () => isGit,
      worktreeOps: {
        createManagedWorktree: async ({ cwd }) => {
          wtSeq += 1;
          const worktreePath = path.join(cwd, `..`, `wt_${String(wtSeq).padStart(12, '0')}`);
          return {
            worktreePath: path.resolve(worktreePath),
            baseCommit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            warnings: [],
            removePreSpawnWorktree: async () => ({ removed: true, warning: null }),
          };
        },
        assertValidManagedWorktree: async ({ worktreePath }) => ({
          worktreePath: path.resolve(worktreePath),
          headCommit: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
        }),
      },
      spawnFn: ({ args, stdinText, env }) => {
        spawnedEnvs.push(env);
        return {
          child: null,
          resolved: null,
          cancel: () => {},
          promise: Promise.resolve({
            exitCode: 0,
            signal: null,
            cancelled: false,
            stdout: JSON.stringify({
              sessionId:
                args[0] === 'edit'
                  ? 'sess-edit-9'
                  : args[0] === 'edit-resume'
                    ? args[1]
                    : 'sess-ask-1',
              response: `${args[0]}:${stdinText ?? 'native'}`,
            }),
            stderr: '',
            error: null,
          }),
        };
      },
    });

    try {
      const init = await client.request('initialize', {
        protocolVersion: '2025-03-26',
        capabilities: {},
        clientInfo: { name: 'test-client', version: '1.0.0' },
      });
      assert.equal(init.result.serverInfo.name, 'parley');
      assert.equal(init.result.protocolVersion, '2025-03-26');
      client.notify('notifications/initialized', {});

      const listed = await client.request('tools/list', {});
      const names = listed.result.tools.map((t) => t.name).sort();
      assert.deepEqual(names, [
        'parley_ask',
        'parley_edit_worktree',
        'parley_job_cancel',
        'parley_job_status',
        'parley_providers',
        'parley_resume',
        'parley_review',
      ]);

      const providersResp = await client.request('tools/call', {
        name: 'parley_providers',
        arguments: {},
      });
      const providersPayload = JSON.parse(providersResp.result.content[0].text);
      assert.equal(providersPayload.providers[0].id, 'stub');
      assert.equal(providersPayload.providers[0].available, true);
      assert.equal(providersPayload.defaultStatusWaitMs, 30_000);
      assert.equal(providersPayload.delegationDepth, 0);
      assert.equal(providersPayload.maxDelegationDepth, 1);
      assert.equal(providersPayload.delegationAllowed, true);
      assert.equal(providersPayload.preferredRuntime, 'host-native');
      assert.equal(Object.prototype.hasOwnProperty.call(providersPayload, 'reportUsage'), false);
      assert.equal(providersPayload.providers[0].defaultVendor, null);

      // Ask -> read-only session
      const askResp = await client.request('tools/call', {
        name: 'parley_ask',
        arguments: { cwd: tmpDir, prompt: 'Evaluate design A vs B' },
      });
      const askData = parseJobToolText(askResp.result.content[0].text);
      assert.equal(askData.status, 'completed');
      assert.equal(askData.sessionId, 'sess-ask-1');
      assert.equal(askData.response, 'ask:Evaluate design A vs B');
      assert.equal(spawnedEnvs.at(-1).PARLEY_DEPTH, '1');

      // Resume preserves read-only mode
      await client.request('tools/call', {
        name: 'parley_resume',
        arguments: { cwd: tmpDir, sessionId: 'sess-ask-1', prompt: 'Rebuttal' },
      });
      assert.equal(invocations.at(-1).opts.mode, 'read-only');

      // Edit worktree runs in workspace-write with managed worktreePath + baseCommit,
      // supports Form 2 (sessionId + worktreePath) and Form 3 (sessionId + freshWorktree: true),
      // while parley_resume remains strictly read-only.
      const editResp = await client.request('tools/call', {
        name: 'parley_edit_worktree',
        arguments: { cwd: tmpDir, prompt: 'Implement helper' },
      });
      const editData = parseJobToolText(editResp.result.content[0].text);
      assert.equal(editData.mode, 'workspace-write');
      assert.equal(editData.sessionId, 'sess-edit-9');
      assert.ok(editData.worktreePath);
      assert.equal(editData.baseCommit, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');
      assert.equal(invocations.at(-1).opts.cwd, editData.worktreePath);
      assert.equal(invocations.at(-1).opts.worktreeVerified, true);

      // Form 2: resume in existing managed worktree returns headCommit (not overwriting baseCommit)
      const contEditResp = await client.request('tools/call', {
        name: 'parley_edit_worktree',
        arguments: {
          cwd: tmpDir,
          sessionId: 'sess-edit-9',
          worktreePath: editData.worktreePath,
          prompt: 'Apply review feedback',
        },
      });
      const contEditData = parseJobToolText(contEditResp.result.content[0].text);
      assert.equal(contEditData.mode, 'workspace-write');
      assert.equal(contEditData.sessionId, 'sess-edit-9');
      assert.equal(contEditData.worktreePath, editData.worktreePath);
      assert.equal(contEditData.headCommit, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
      assert.equal(contEditData.baseCommit, undefined);

      // Form 3: freshWorktree: true creates a new worktree and resumes sessionId
      const freshEditResp = await client.request('tools/call', {
        name: 'parley_edit_worktree',
        arguments: {
          cwd: tmpDir,
          sessionId: 'sess-edit-9',
          freshWorktree: true,
          prompt: 'Continue from fresh HEAD',
        },
      });
      const freshEditData = parseJobToolText(freshEditResp.result.content[0].text);
      assert.equal(freshEditData.mode, 'workspace-write');
      assert.equal(freshEditData.sessionId, 'sess-edit-9');
      assert.notEqual(freshEditData.worktreePath, editData.worktreePath);
      assert.equal(freshEditData.baseCommit, 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa');

      const resumeEditResp = await client.request('tools/call', {
        name: 'parley_resume',
        arguments: { cwd: tmpDir, sessionId: 'sess-edit-9', prompt: 'Inspect worktree output' },
      });
      const resumeEditData = parseJobToolText(resumeEditResp.result.content[0].text);
      assert.equal(resumeEditData.mode, 'read-only');
      assert.equal(resumeEditData.worktreePath, undefined);
      assert.equal(invocations.at(-1).opts.mode, 'read-only');

      // Read-only resume works in a different directory or non-git directory too
      const otherDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-other-dir-'));
      try {
        isGit = false;
        const otherDirResume = await client.request('tools/call', {
          name: 'parley_resume',
          arguments: { cwd: otherDir, sessionId: 'sess-edit-9', prompt: 'Read-only follow-up' },
        });
        assert.equal(otherDirResume.result.isError, false);
        assert.equal(invocations.at(-1).opts.mode, 'read-only');
        assert.equal(invocations.at(-1).opts.skipGitRepoCheck, true);
      } finally {
        isGit = true;
        fs.rmSync(otherDir, { recursive: true, force: true });
      }

      // Non-git repo blocks review & edit_worktree, but allows read-only ask
      isGit = false;
      const reviewBlocked = await client.request('tools/call', {
        name: 'parley_review',
        arguments: { cwd: tmpDir },
      });
      assert.equal(reviewBlocked.result.isError, true);
      assert.match(reviewBlocked.result.content[0].text, /requires a Git repository/);

      const editBlocked = await client.request('tools/call', {
        name: 'parley_edit_worktree',
        arguments: { cwd: tmpDir, prompt: 'Try outside git' },
      });
      assert.equal(editBlocked.result.isError, true);
      assert.match(editBlocked.result.content[0].text, /requires a Git repository/);

      const askNonGit = await client.request('tools/call', {
        name: 'parley_ask',
        arguments: { cwd: tmpDir, prompt: 'General question' },
      });
      assert.equal(askNonGit.result.isError, false);
      assert.equal(invocations.at(-1).opts.skipGitRepoCheck, true);

      // Schema validation rejects unknown parameters with JSON-RPC INVALID_PARAMS
      const badParams = await client.request('tools/call', {
        name: 'parley_ask',
        arguments: { cwd: tmpDir, prompt: 'Hi', sandbox: 'danger-full-access' },
      });
      assert.equal(badParams.error.code, -32602);
      assert.match(badParams.error.message, /unexpected parameter "sandbox"/);
    } finally {
      client.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports Content-Length framed requests as well as newline-delimited JSON', async () => {
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks = [];
    output.on('data', (c) => chunks.push(c.toString('utf8')));

    const { server } = createParleyServer({ input, output });
    server.start();

    const body = JSON.stringify({ jsonrpc: '2.0', id: 42, method: 'ping' });
    input.end(`Content-Length: ${Buffer.byteLength(body, 'utf8')}\r\n\r\n${body}`);

    await new Promise((r) => setTimeout(r, 25));
    const rawOut = chunks.join('');
    assert.match(rawOut, /^Content-Length: \d+\r\n\r\n/);
    assert.ok(rawOut.includes('"id":42'));
  });

  it('blocks all four spawning tools with zero spawns when PARLEY_DEPTH reaches maxDelegationDepth or fails closed', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-depth-block-'));

    const cases = [
      {
        label: 'depth equals default maxDelegationDepth=1',
        depth: '1',
        maxDelegationDepth: 1,
        expectedDepth: 1,
        reasonPattern: /Recursive Parley delegation blocked/,
      },
      {
        label: 'maxDelegationDepth=0 disables top-level delegation',
        depth: undefined,
        maxDelegationDepth: 0,
        expectedDepth: 0,
        reasonPattern: /maxDelegationDepth=0/,
      },
      {
        label: 'malformed PARLEY_DEPTH fails closed',
        depth: 'not-a-number',
        maxDelegationDepth: 2,
        expectedDepth: null,
        reasonPattern: /fail-closed/i,
      },
      {
        label: 'empty PARLEY_DEPTH fails closed',
        depth: '',
        maxDelegationDepth: 1,
        expectedDepth: null,
        reasonPattern: /fail-closed/i,
      },
    ];

    try {
      for (const testCase of cases) {
        let spawnCount = 0;
        let gitCheckCount = 0;
        const invocations = [];
        const registry = new ProviderRegistry({ defaultProvider: 'stub' });
        registry.register(createStubProvider(invocations));

        const client = createInProcessClient({
          config: { ...DEFAULT_CONFIG, maxDelegationDepth: testCase.maxDelegationDepth },
          registry,
          depth: testCase.depth,
          checkGitRepo: async () => {
            gitCheckCount += 1;
            return true;
          },
          spawnFn: () => {
            spawnCount += 1;
            throw new Error(`spawnFn must not be called (${testCase.label})`);
          },
        });

        try {
          await client.request('initialize', {
            protocolVersion: '2025-11-25',
            capabilities: {},
            clientInfo: { name: 'depth-test', version: '1.0' },
          });
          client.notify('notifications/initialized', {});

          const listed = await client.request('tools/list', {});
          assert.equal(listed.result.tools.length, 7);

          const providersResp = await client.request('tools/call', {
            name: 'parley_providers',
            arguments: {},
          });
          assert.equal(providersResp.result.isError, false);
          const providersPayload = JSON.parse(providersResp.result.content[0].text);
          assert.equal(providersPayload.delegationDepth, testCase.expectedDepth);
          assert.equal(providersPayload.maxDelegationDepth, testCase.maxDelegationDepth);
          assert.equal(providersPayload.delegationAllowed, false);
          assert.match(providersPayload.delegationBlockedReason, testCase.reasonPattern);

          const blockedCalls = [
            { name: 'parley_ask', arguments: { cwd: tmpDir, prompt: 'Nested ask' } },
            {
              name: 'parley_resume',
              arguments: { cwd: tmpDir, sessionId: 'sess-1', prompt: 'Nested resume' },
            },
            { name: 'parley_review', arguments: { cwd: tmpDir } },
            { name: 'parley_edit_worktree', arguments: { cwd: tmpDir, prompt: 'Nested edit' } },
          ];

          for (const call of blockedCalls) {
            const resp = await client.request('tools/call', call);
            assert.equal(resp.result.isError, true, `${call.name} should fail for ${testCase.label}`);
            assert.match(resp.result.content[0].text, testCase.reasonPattern);
          }

          assert.equal(spawnCount, 0, `expected zero spawns for ${testCase.label}`);
          assert.equal(gitCheckCount, 0, `expected zero git checks for ${testCase.label}`);
          assert.equal(invocations.length, 0, `expected zero provider invocations for ${testCase.label}`);
        } finally {
          client.close();
        }
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('supports MCP 2026-07-28 server/discover, stateless direct calls, and era-mixing/version errors', async () => {
    const modernMeta = {
      [MCP_META_KEYS.PROTOCOL_VERSION]: '2026-07-28',
      [MCP_META_KEYS.CLIENT_INFO]: { name: 'modern-client', version: '2.0.0' },
      [MCP_META_KEYS.CLIENT_CAPABILITIES]: {},
    };

    // 1. server/discover path
    const discoverClient = createInProcessClient({});
    try {
      const discovered = await discoverClient.request('server/discover', { _meta: modernMeta });
      assert.equal(discovered.result.resultType, 'complete');
      assert.deepEqual(discovered.result.supportedVersions, ['2026-07-28']);
      assert.deepEqual(discovered.result.capabilities, { tools: { listChanged: false } });
      assert.equal(discovered.result._meta[MCP_META_KEYS.SERVER_INFO].name, 'parley');
      assert.equal(typeof discovered.result.instructions, 'string');
      assert.equal(discovered.result.ttlMs, 0);
      assert.equal(discovered.result.cacheScope, 'private');

      const pingModern = await discoverClient.request('ping', { _meta: modernMeta });
      assert.equal(pingModern.error.code, -32601);

      const initAfterModern = await discoverClient.request('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'mixed', version: '1.0' },
      });
      assert.equal(initAfterModern.error.code, -32022);

      // Malformed non-string protocolVersion in initialize after modern lock still returns clean -32022
      const badInitAfterModern = await discoverClient.request('initialize', {
        protocolVersion: { toString: null },
        capabilities: {},
      });
      assert.equal(badInitAfterModern.error.code, -32022);
      assert.equal(badInitAfterModern.error.data.requested, 'legacy');

      const missingMetaAfterModern = await discoverClient.request('tools/list', {});
      assert.equal(missingMetaAfterModern.error.code, -32602);
    } finally {
      discoverClient.close();
    }

    // 2. Direct stateless tools/list and tools/call skipping server/discover
    const directClient = createInProcessClient({});
    try {
      const listed = await directClient.request('tools/list', { _meta: modernMeta });
      assert.equal(listed.result.resultType, 'complete');
      assert.equal(listed.result.tools.length, 7);
      assert.equal(listed.result.ttlMs, 0);
      assert.equal(listed.result.cacheScope, 'private');

      const called = await directClient.request('tools/call', {
        _meta: modernMeta,
        name: 'parley_providers',
        arguments: {},
      });
      assert.equal(called.result.resultType, 'complete');
      assert.equal(called.result.isError, false);

      // Modern 2026-07-28 tool argument validation failures return isError: true tool results
      const invalidToolArg = await directClient.request('tools/call', {
        _meta: modernMeta,
        name: 'parley_ask',
        arguments: { cwd: '/workspace/example', prompt: 'hi', waitMs: -5 },
      });
      assert.equal(invalidToolArg.error, undefined);
      assert.equal(invalidToolArg.result.resultType, 'complete');
      assert.equal(invalidToolArg.result.isError, true);
      assert.match(invalidToolArg.result.content[0].text, /waitMs/);
      assert.equal(invalidToolArg.result._meta[MCP_META_KEYS.SERVER_INFO].name, 'parley');
      assert.equal(listed.result._meta[MCP_META_KEYS.SERVER_INFO].name, 'parley');
      assert.equal(called.result._meta[MCP_META_KEYS.SERVER_INFO].name, 'parley');

      // Malformed arguments (null / array) return -32602 protocol error before dispatch
      const nullArgs = await directClient.request('tools/call', {
        _meta: modernMeta,
        name: 'parley_providers',
        arguments: null,
      });
      assert.equal(nullArgs.error.code, -32602);

      const arrayArgs = await directClient.request('tools/call', {
        _meta: modernMeta,
        name: 'parley_providers',
        arguments: [],
      });
      assert.equal(arrayArgs.error.code, -32602);

      // Modern subscriptions/listen emits acknowledgment notification and closes cleanly on cancellation
      const subListen = directClient.startRequest('subscriptions/listen', {
        _meta: modernMeta,
        notifications: { toolsListChanged: true },
      });
      await new Promise((r) => setTimeout(r, 15));
      const ack = directClient.received.find(
        (m) => m.method === 'notifications/subscriptions/acknowledged',
      );
      assert.ok(ack);
      assert.equal(ack.params._meta[MCP_META_KEYS.SUBSCRIPTION_ID], subListen.id);
      assert.deepEqual(ack.params.notifications, {});
      directClient.notify('notifications/cancelled', { requestId: subListen.id });
      await new Promise((r) => setTimeout(r, 15));
      assert.equal(directClient.received.some((m) => m.id === subListen.id), false);

      // Missing or malformed subscription filter returns -32602 without opening stream
      const missingFilter = await directClient.request('subscriptions/listen', { _meta: modernMeta });
      assert.equal(missingFilter.error.code, -32602);
      const badFilter = await directClient.request('subscriptions/listen', {
        _meta: modernMeta,
        notifications: { toolsListChanged: 'yes' },
      });
      assert.equal(badFilter.error.code, -32602);

      // Malformed JSON and non-object requests after modern lock omit `id` in error frames
      const parseErr = await new Promise((resolve) => {
        const prevLen = directClient.received.length;
        directClient.sendLine('{not valid json');
        const check = setInterval(() => {
          if (directClient.received.length > prevLen) {
            clearInterval(check);
            resolve(directClient.received.at(-1));
          }
        }, 5);
        check.unref();
      });
      assert.equal(parseErr.error.code, -32700);
      assert.equal(Object.prototype.hasOwnProperty.call(parseErr, 'id'), false);

      const invalidJsonErr = await new Promise((resolve) => {
        const prevLen = directClient.received.length;
        directClient.sendRaw('not-a-request');
        const check = setInterval(() => {
          if (directClient.received.length > prevLen) {
            clearInterval(check);
            resolve(directClient.received.at(-1));
          }
        }, 5);
        check.unref();
      });
      assert.equal(invalidJsonErr.error.code, -32600);
      assert.equal(Object.prototype.hasOwnProperty.call(invalidJsonErr, 'id'), false);

      // Object-valued id with invalid params also omits `id` instead of echoing object id
      const objIdErr = await new Promise((resolve) => {
        const prevLen = directClient.received.length;
        directClient.sendRaw({
          jsonrpc: '2.0',
          id: { bad: 1 },
          method: 'tools/list',
          params: [],
        });
        const check = setInterval(() => {
          if (directClient.received.length > prevLen) {
            clearInterval(check);
            resolve(directClient.received.at(-1));
          }
        }, 5);
        check.unref();
      });
      assert.equal(objIdErr.error.code, -32600);
      assert.equal(Object.prototype.hasOwnProperty.call(objIdErr, 'id'), false);

      // Malformed object without id (e.g. `{}`) returns -32600 with `id` omitted in modern mode
      const emptyObjErr = await new Promise((resolve) => {
        const prevLen = directClient.received.length;
        directClient.sendRaw({});
        const check = setInterval(() => {
          if (directClient.received.length > prevLen) {
            clearInterval(check);
            resolve(directClient.received.at(-1));
          }
        }, 5);
        check.unref();
      });
      assert.equal(emptyObjErr.error.code, -32600);
      assert.equal(Object.prototype.hasOwnProperty.call(emptyObjErr, 'id'), false);

      // Invalid request IDs (null / object) are rejected before dispatch with -32600 and no `id`
      for (const badId of [null, { nested: 1 }]) {
        const badIdResp = await new Promise((resolve) => {
          const prevLen = directClient.received.length;
          directClient.sendRaw({
            jsonrpc: '2.0',
            id: badId,
            method: 'subscriptions/listen',
            params: { _meta: modernMeta },
          });
          const check = setInterval(() => {
            if (directClient.received.length > prevLen) {
              clearInterval(check);
              resolve(directClient.received.at(-1));
            }
          }, 5);
          check.unref();
        });
        assert.equal(badIdResp.error.code, -32600);
        assert.equal(Object.prototype.hasOwnProperty.call(badIdResp, 'id'), false);
      }

      // Unknown tool returns -32602 INVALID_PARAMS
      const unknownTool = await directClient.request('tools/call', {
        _meta: modernMeta,
        name: 'parley_nonexistent',
        arguments: {},
      });
      assert.equal(unknownTool.error.code, -32602);
      assert.match(unknownTool.error.message, /Unknown tool/);

      // Large exact integer ID above MAX_SAFE_INTEGER (e.g. 9007199254740992) is preserved
      const largeIdResp = await new Promise((resolve) => {
        const prevLen = directClient.received.length;
        directClient.sendRaw({
          jsonrpc: '2.0',
          id: 9007199254740992,
          method: 'tools/list',
          params: { _meta: modernMeta },
        });
        const check = setInterval(() => {
          if (directClient.received.length > prevLen) {
            clearInterval(check);
            resolve(directClient.received.at(-1));
          }
        }, 5);
        check.unref();
      });
      assert.equal(largeIdResp.id, 9007199254740992);
      assert.equal(largeIdResp.result.resultType, 'complete');

      // Unsupported modern version returns -32022 with retryable modern-only supported list once locked
      const badVer = await directClient.request('tools/list', {
        _meta: {
          [MCP_META_KEYS.PROTOCOL_VERSION]: '2099-01-01',
          [MCP_META_KEYS.CLIENT_CAPABILITIES]: {},
        },
      });
      assert.equal(badVer.error.code, -32022);
      assert.equal(badVer.error.data.requested, '2099-01-01');
      assert.deepEqual(badVer.error.data.supported, ['2026-07-28']);

      // Missing / null clientCapabilities or missing protocolVersion with modern _meta keys returns -32602
      const missingCaps = await directClient.request('tools/call', {
        _meta: { [MCP_META_KEYS.PROTOCOL_VERSION]: '2026-07-28' },
        name: 'parley_providers',
        arguments: {},
      });
      assert.equal(missingCaps.error.code, -32602);
      assert.match(missingCaps.error.message, /clientCapabilities/);

      const nullCaps = await directClient.request('tools/call', {
        _meta: {
          [MCP_META_KEYS.PROTOCOL_VERSION]: '2026-07-28',
          [MCP_META_KEYS.CLIENT_CAPABILITIES]: null,
        },
        name: 'parley_providers',
        arguments: {},
      });
      assert.equal(nullCaps.error.code, -32602);

      // Fresh server rejects modern _meta missing protocolVersion before initialize (does not fall through to legacy)
      const freshNoVersionClient = createInProcessClient({});
      try {
        const noVerWithCaps = await freshNoVersionClient.request('tools/call', {
          _meta: { [MCP_META_KEYS.CLIENT_CAPABILITIES]: {} },
          name: 'parley_providers',
          arguments: {},
        });
        assert.equal(noVerWithCaps.error.code, -32602);
        assert.match(noVerWithCaps.error.message, /protocolVersion/);
      } finally {
        freshNoVersionClient.close();
      }

      // JSON-RPC batch array rejected in modern mode with -32600 and no `id` property
      const batchResp = await new Promise((resolve) => {
        const prevLen = directClient.received.length;
        directClient.sendRaw([
          { jsonrpc: '2.0', id: 999, method: 'tools/list', params: { _meta: modernMeta } },
        ]);
        const check = setInterval(() => {
          if (directClient.received.length > prevLen) {
            clearInterval(check);
            resolve(directClient.received.at(-1));
          }
        }, 5);
        check.unref();
      });
      assert.equal(batchResp.error.code, -32600);
      assert.equal(Object.prototype.hasOwnProperty.call(batchResp, 'id'), false);
    } finally {
      directClient.close();
    }

    // 2b. Uninitialized tools/call without _meta is rejected with -32602 without calling tool handler
    let handlerCalled = false;
    const uninitClient = createInProcessClient({
      registry: new ProviderRegistry({ defaultProvider: 'stub' }).register({
        ...createStubProvider([]),
        async detect() {
          handlerCalled = true;
          return { available: true, version: 'stub 0.1.0', resolvedCommand: 'stub', error: null };
        },
      }),
    });
    try {
      const uninitCall = await uninitClient.request('tools/call', {
        name: 'parley_providers',
        arguments: {},
      });
      assert.equal(uninitCall.error.code, -32602);
      assert.equal(handlerCalled, false);
    } finally {
      uninitClient.close();
    }

    // 3. Legacy initialize fallback and era-lock guard
    const legacyClient = createInProcessClient({});
    try {
      const fallbackInit = await legacyClient.request('initialize', {
        protocolVersion: '2024-01-01',
        capabilities: {},
        clientInfo: { name: 'old-client', version: '0.1.0' },
      });
      assert.equal(fallbackInit.result.protocolVersion, '2025-11-25');
      assert.equal(fallbackInit.result.resultType, undefined);

      const legacyList = await legacyClient.request('tools/list', {});
      assert.equal(legacyList.result.resultType, undefined);
      assert.equal(legacyList.result.tools.length, 7);

      const legacyPing = await legacyClient.request('ping', {});
      assert.deepEqual(legacyPing.result, {});

      const discoverInLegacy = await legacyClient.request('server/discover', {});
      assert.equal(discoverInLegacy.error.code, -32601);

      const modernInLegacy = await legacyClient.request('tools/list', { _meta: modernMeta });
      assert.equal(modernInLegacy.error.code, -32022);

      // Legacy requests carrying unrelated io.modelcontextprotocol/* metadata (e.g. related-task) still work
      const relatedTaskCall = await legacyClient.request('tools/call', {
        _meta: { 'io.modelcontextprotocol/related-task': { taskId: 'task-1' } },
        name: 'parley_providers',
        arguments: {},
      });
      assert.equal(relatedTaskCall.error, undefined);
      assert.equal(relatedTaskCall.result.isError, false);
    } finally {
      legacyClient.close();
    }
  });

  it('handles notifications/cancelled for synchronous ask and long-polling job_status without killing background jobs', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-cancel-test-'));
    const invocations = [];
    const registry = new ProviderRegistry({ defaultProvider: 'stub' });
    registry.register(createStubProvider(invocations));

    const procs = [];
    const client = createInProcessClient({
      registry,
      depth: 0,
      checkGitRepo: async () => true,
      spawnFn: ({ args }) => {
        let cancelled = false;
        let resolveProc;
        const promise = new Promise((resolve) => {
          resolveProc = resolve;
        });
        const proc = {
          cancelled: () => cancelled,
          finish: (text) => {
            if (!cancelled) {
              resolveProc({
                exitCode: 0,
                signal: null,
                cancelled: false,
                stdout: JSON.stringify({ sessionId: 'sess-bg-1', response: text }),
                stderr: '',
                error: null,
              });
            }
          },
        };
        procs.push(proc);
        return {
          child: null,
          resolved: null,
          cancel: () => {
            cancelled = true;
            resolveProc({
              exitCode: null,
              signal: 'SIGTERM',
              cancelled: true,
              stdout: '',
              stderr: '',
              error: null,
            });
          },
          promise,
          args,
        };
      },
    });

    try {
      await client.request('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'cancel-test', version: '1.0' },
      });
      client.notify('notifications/initialized', {});

      // Case A: Cancelling an in-flight synchronous parley_ask suppresses its reply & cancels the child
      const syncAsk = client.startRequest('tools/call', {
        name: 'parley_ask',
        arguments: { cwd: tmpDir, prompt: 'Long ask to cancel', waitMs: 5000 },
      });
      await new Promise((r) => setTimeout(r, 15));
      client.notify('notifications/cancelled', { requestId: syncAsk.id, reason: 'abort ask' });
      await new Promise((r) => setTimeout(r, 35));

      assert.equal(procs[0].cancelled(), true);
      assert.equal(client.received.some((m) => m.id === syncAsk.id), false);

      // Case B: Cancelling parley_job_status long-poll suppresses its reply WITHOUT killing the background job
      const asyncAsk = await client.request('tools/call', {
        name: 'parley_ask',
        arguments: { cwd: tmpDir, prompt: 'Background ask', async: true },
      });
      const bgJobId = JSON.parse(asyncAsk.result.content[0].text).jobId;

      const statusPoll = client.startRequest('tools/call', {
        name: 'parley_job_status',
        arguments: { jobId: bgJobId, waitMs: 5000 },
      });
      await new Promise((r) => setTimeout(r, 15));
      client.notify('notifications/cancelled', { requestId: statusPoll.id, reason: 'stop polling' });
      await new Promise((r) => setTimeout(r, 25));

      assert.equal(procs[1].cancelled(), false);
      assert.equal(client.received.some((m) => m.id === statusPoll.id), false);

      procs[1].finish('Completed after poll cancelled');
      const finalStatus = await client.request('tools/call', {
        name: 'parley_job_status',
        arguments: { jobId: bgJobId, waitMs: 500 },
      });
      const finalPayload = parseJobToolText(finalStatus.result.content[0].text);
      assert.equal(finalPayload.status, 'completed');
      assert.equal(finalPayload.response, 'Completed after poll cancelled');
    } finally {
      client.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('cancels immediate-return jobs (async and waitMs: 0) and aborts slow preflight checks on notifications/cancelled', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-cancel-edge-'));
    const invocations = [];
    const registry = new ProviderRegistry({ defaultProvider: 'stub' });

    let detectAbortObserved = false;
    let resolveSlowDetect;
    const baseStub = createStubProvider(invocations);
    registry.register({
      ...baseStub,
      detect(options = {}) {
        return new Promise((resolve) => {
          resolveSlowDetect = resolve;
          options.signal?.addEventListener(
            'abort',
            () => {
              detectAbortObserved = true;
              resolve({ available: false, version: null, resolvedCommand: null, error: 'aborted' });
            },
            { once: true },
          );
        });
      },
    });

    let gitAbortObserved = false;
    let spawnCount = 0;
    let cancelledOnSpawn = [];
    let activeClient;
    let activeCancelId = null;

    activeClient = createInProcessClient({
      registry,
      depth: 0,
      checkGitRepo: (_cwd, options = {}) =>
        new Promise((resolve) => {
          if (activeCancelId === 'preflight') {
            options.signal?.addEventListener(
              'abort',
              () => {
                gitAbortObserved = true;
                resolve(false);
              },
              { once: true },
            );
            return;
          }
          resolve(true);
        }),
      spawnFn: () => {
        const idx = spawnCount++;
        cancelledOnSpawn[idx] = false;
        let resolveProc;
        const promise = new Promise((resolve) => {
          resolveProc = resolve;
        });
        if (activeCancelId !== null && typeof activeCancelId === 'number') {
          const reqToCancel = activeCancelId;
          queueMicrotask(() => {
            activeClient.notify('notifications/cancelled', {
              requestId: reqToCancel,
              reason: 'cancel before jobId sent',
            });
          });
        }
        return {
          child: null,
          resolved: null,
          cancel: () => {
            cancelledOnSpawn[idx] = true;
            resolveProc({
              exitCode: null,
              signal: 'SIGTERM',
              cancelled: true,
              stdout: '',
              stderr: '',
              error: null,
            });
          },
          promise,
        };
      },
    });

    try {
      await activeClient.request('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'cancel-edge-test', version: '1.0' },
      });
      activeClient.notify('notifications/initialized', {});

      // 1. Immediate-return async: true cancelled before reply leaves zero uncancelled running jobs
      const asyncReq = activeClient.startRequest('tools/call', {
        name: 'parley_ask',
        arguments: { cwd: tmpDir, prompt: 'Cancel async before reply', async: true },
      });
      activeCancelId = asyncReq.id;
      await new Promise((r) => setTimeout(r, 35));
      assert.equal(cancelledOnSpawn[0], true);
      assert.equal(activeClient.received.some((m) => m.id === asyncReq.id), false);
      assert.equal(activeClient.instance.jobManager.listJobs().every((j) => j.status === 'cancelled'), true);

      // 2. Immediate-return waitMs: 0 cancelled before reply also cancels job
      const zeroWaitReq = activeClient.startRequest('tools/call', {
        name: 'parley_ask',
        arguments: { cwd: tmpDir, prompt: 'Cancel waitMs 0 before reply', waitMs: 0 },
      });
      activeCancelId = zeroWaitReq.id;
      await new Promise((r) => setTimeout(r, 35));
      assert.equal(cancelledOnSpawn[1], true);
      assert.equal(activeClient.received.some((m) => m.id === zeroWaitReq.id), false);
      assert.equal(activeClient.instance.jobManager.listJobs().every((j) => j.status === 'cancelled'), true);

      // 3. Preflight checkGitRepo aborts promptly with zero spawns
      activeCancelId = 'preflight';
      const preflightAsk = activeClient.startRequest('tools/call', {
        name: 'parley_ask',
        arguments: { cwd: tmpDir, prompt: 'Cancel during git check' },
      });
      await new Promise((r) => setTimeout(r, 15));
      activeClient.notify('notifications/cancelled', { requestId: preflightAsk.id });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(gitAbortObserved, true);
      assert.equal(spawnCount, 2);
      assert.equal(activeClient.received.some((m) => m.id === preflightAsk.id), false);

      // 4. Preflight parley_providers detect() aborts promptly on cancellation
      const providersReq = activeClient.startRequest('tools/call', {
        name: 'parley_providers',
        arguments: {},
      });
      await new Promise((r) => setTimeout(r, 15));
      activeClient.notify('notifications/cancelled', { requestId: providersReq.id });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(detectAbortObserved, true);
      assert.equal(activeClient.received.some((m) => m.id === providersReq.id), false);
      if (resolveSlowDetect) {
        resolveSlowDetect({ available: true, version: 'stub 0.1.0', resolvedCommand: 'stub', error: null });
      }
    } finally {
      activeClient.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('cancels a batched async job immediately without waiting for slow sibling requests', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-batch-cancel-'));
    const invocations = [];
    const registry = new ProviderRegistry({ defaultProvider: 'stub' });
    registry.register(createStubProvider(invocations));

    const cancelledByOp = new Map();
    const finishesByOp = new Map();
    const client = createInProcessClient({
      registry,
      depth: 0,
      checkGitRepo: async () => true,
      worktreeOps: {
        createManagedWorktree: async ({ cwd }) => ({
          worktreePath: path.resolve(cwd, '..', 'wt_000000000099'),
          baseCommit: 'cccccccccccccccccccccccccccccccccccccccc',
          warnings: [],
          removePreSpawnWorktree: async () => ({ removed: true, warning: null }),
        }),
        assertValidManagedWorktree: async ({ worktreePath }) => ({
          worktreePath: path.resolve(worktreePath),
          headCommit: 'cccccccccccccccccccccccccccccccccccccccc',
        }),
      },
      spawnFn: ({ args }) => {
        const op = args[0];
        cancelledByOp.set(op, false);
        let resolveProc;
        const promise = new Promise((resolve) => {
          resolveProc = resolve;
        });
        finishesByOp.set(op, () =>
          resolveProc({
            exitCode: 0,
            signal: null,
            cancelled: false,
            stdout: JSON.stringify({ sessionId: `sess-${op}`, response: `done-${op}` }),
            stderr: '',
            error: null,
          }),
        );
        return {
          child: null,
          resolved: null,
          cancel: () => {
            cancelledByOp.set(op, true);
            resolveProc({
              exitCode: null,
              signal: 'SIGTERM',
              cancelled: true,
              stdout: '',
              stderr: '',
              error: null,
            });
          },
          promise,
        };
      },
    });

    try {
      await client.request('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'batch-cancel-test', version: '1.0' },
      });
      client.notify('notifications/initialized', {});

      client.sendRaw([
        {
          jsonrpc: '2.0',
          id: 701,
          method: 'tools/call',
          params: {
            name: 'parley_edit_worktree',
            arguments: { cwd: tmpDir, prompt: 'Edit batch item', async: true },
          },
        },
        {
          jsonrpc: '2.0',
          id: 702,
          method: 'tools/call',
          params: {
            name: 'parley_ask',
            arguments: { cwd: tmpDir, prompt: 'Slow sibling item', waitMs: 5000 },
          },
        },
      ]);

      await new Promise((r) => setTimeout(r, 20));
      assert.equal(cancelledByOp.size, 2);
      // Cancel ONLY item 701 while sibling 702 is still running
      client.notify('notifications/cancelled', { requestId: 701, reason: 'cancel edit' });
      await new Promise((r) => setTimeout(r, 25));

      // Edit job must be cancelled immediately BEFORE sibling 702 finishes!
      assert.equal(cancelledByOp.get('edit'), true);
      assert.equal(cancelledByOp.get('ask'), false);
      assert.equal(client.received.some((m) => Array.isArray(m) || m.id === 701 || m.id === 702), false);

      // Finish sibling 702 and confirm batch reply contains ONLY 702
      finishesByOp.get('ask')();
      await new Promise((r) => setTimeout(r, 25));
      const batchReply = client.received.find((m) => Array.isArray(m));
      assert.ok(Array.isArray(batchReply));
      assert.equal(batchReply.length, 1);
      assert.equal(batchReply[0].id, 702);
    } finally {
      client.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces schema budget, raw Markdown payloads, diagnostics opt-in, defaultStatusWaitMs, and batch jobIds polling', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-compact-batch-'));
    const invocations = [];
    const registry = new ProviderRegistry({ defaultProvider: 'stub' });
    registry.register({
      ...createStubProvider(invocations),
      parseOutput(stdout, stderr, exitCode) {
        if (exitCode !== 0) {
          return { ok: false, sessionId: null, response: '', warnings: [], error: stderr || 'failed' };
        }
        const data = JSON.parse(stdout);
        return {
          ok: true,
          sessionId: data.sessionId ?? null,
          response: data.response ?? '',
          usage: { input_tokens: 12, output_tokens: 8 },
          warnings: data.warnings ?? [],
          error: null,
          stats: { turnCompleted: true },
        };
      },
    });

    const jobsCtrl = [];
    const client = createInProcessClient({
      config: { ...DEFAULT_CONFIG, defaultWaitMs: 30, defaultStatusWaitMs: 300 },
      registry,
      depth: 0,
      checkGitRepo: async () => true,
      spawnFn: ({ stdinText }) => {
        const idx = jobsCtrl.length;
        let cancelled = false;
        let resolveProc;
        const promise = new Promise((resolve) => {
          resolveProc = resolve;
        });
        jobsCtrl.push({
          prompt: stdinText,
          cancelled: () => cancelled,
          finishOk: (response, extra = {}) => {
            if (!cancelled) {
              resolveProc({
                exitCode: 0,
                signal: null,
                cancelled: false,
                stdout: JSON.stringify({
                  sessionId: `sess-s3-${idx}`,
                  response,
                  ...extra,
                }),
                stderr: '',
                error: null,
              });
            }
          },
          finishFail: (stderrMsg) => {
            if (!cancelled) {
              resolveProc({
                exitCode: 1,
                signal: null,
                cancelled: false,
                stdout: '',
                stderr: stderrMsg,
                error: null,
              });
            }
          },
        });
        return {
          child: null,
          resolved: null,
          cancel: () => {
            cancelled = true;
            resolveProc({
              exitCode: null,
              signal: 'SIGTERM',
              cancelled: true,
              stdout: '',
              stderr: '',
              error: null,
            });
          },
          promise,
        };
      },
    });

    try {
      await client.request('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'compact-batch-legacy', version: '1.0.0' },
      });
      client.notify('notifications/initialized', {});

      // 1. tools/list compact schema budget
      const listed = await client.request('tools/list', {});
      assert.equal(JSON.stringify(listed.result.tools).length, 3944);
      assert.ok(
        JSON.stringify(listed.result.tools).length <= 4250,
        `expected tools/list <= 4250 chars, got ${JSON.stringify(listed.result.tools).length}`,
      );

      // 2. Completed payload wire format: single-line JSON header (without `response`) + \n\n + raw Markdown
      const mdBody = [
        '## Analysis',
        '',
        'Quoted "strings" and `code` must remain unescaped.',
        '',
        '---',
        '',
        '```js',
        'const x = "ok";',
        '```',
      ].join('\n');
      const mdAskPromise = client.request('tools/call', {
        name: 'parley_ask',
        arguments: { cwd: tmpDir, prompt: 'Rich markdown' },
      });
      setTimeout(() => jobsCtrl[0].finishOk(mdBody), 5);
      const mdAskResp = await mdAskPromise;
      const mdRawText = mdAskResp.result.content[0].text;
      const firstSep = mdRawText.indexOf('\n\n');
      assert.ok(firstSep > 0);
      const headerJson = JSON.parse(mdRawText.slice(0, firstSep));
      assert.equal(Object.prototype.hasOwnProperty.call(headerJson, 'response'), false);
      assert.equal(Object.prototype.hasOwnProperty.call(headerJson, 'usage'), false);
      assert.equal(headerJson.timings, undefined);
      assert.equal(headerJson.stats, undefined);
      assert.equal(mdRawText.slice(firstSep + 2), mdBody);
      const parsedMd = parseJobToolText(mdRawText);
      assert.equal(parsedMd.response, mdBody);

      // Empty string completed response round-trips cleanly
      const emptyAskPromise = client.request('tools/call', {
        name: 'parley_ask',
        arguments: { cwd: tmpDir, prompt: 'Empty response' },
      });
      setTimeout(() => jobsCtrl[1].finishOk(''), 5);
      const emptyAskResp = await emptyAskPromise;
      const parsedEmpty = parseJobToolText(emptyAskResp.result.content[0].text);
      assert.equal(parsedEmpty.status, 'completed');
      assert.equal(parsedEmpty.response, '');

      // diagnostics: true adds timings/stats without emitting usage
      const diagResp = await client.request('tools/call', {
        name: 'parley_job_status',
        arguments: { jobId: parsedMd.jobId, diagnostics: true },
      });
      const diagParsed = parseJobToolText(diagResp.result.content[0].text);
      assert.equal(diagParsed.response, mdBody);
      assert.equal(Object.prototype.hasOwnProperty.call(diagParsed, 'usage'), false);
      assert.equal(typeof diagParsed.timings.closeMs, 'number');
      assert.deepEqual(diagParsed.stats, { turnCompleted: true });

      // 3. parley_job_status defaultStatusWaitMs wait vs explicit waitMs: 0
      const asyncSingle = await client.request('tools/call', {
        name: 'parley_ask',
        arguments: { cwd: tmpDir, prompt: 'Default status wait', async: true },
      });
      const singleJobId = parseJobToolText(asyncSingle.result.content[0].text).jobId;

      const immediateCheck = await client.request('tools/call', {
        name: 'parley_job_status',
        arguments: { jobId: singleJobId, waitMs: 0 },
      });
      assert.equal(parseJobToolText(immediateCheck.result.content[0].text).status, 'running');

      const defaultWaitPoll = client.request('tools/call', {
        name: 'parley_job_status',
        arguments: { jobId: singleJobId },
      });
      setTimeout(() => jobsCtrl[2].finishOk('Completed within defaultStatusWaitMs'), 20);
      const waitedDone = await defaultWaitPoll;
      const waitedParsed = parseJobToolText(waitedDone.result.content[0].text);
      assert.equal(waitedParsed.status, 'completed');
      assert.equal(waitedParsed.response, 'Completed within defaultStatusWaitMs');

      // 4. Batch jobIds polling with collision-proof delimiters & multi-line Markdown
      const b1 = await client.request('tools/call', {
        name: 'parley_ask',
        arguments: { cwd: tmpDir, prompt: 'Batch 1', async: true },
      });
      const b2 = await client.request('tools/call', {
        name: 'parley_ask',
        arguments: { cwd: tmpDir, prompt: 'Batch 2', async: true },
      });
      const id1 = parseJobToolText(b1.result.content[0].text).jobId;
      const id2 = parseJobToolText(b2.result.content[0].text).jobId;

      const spoofedBody = [
        'Line before delimiter.',
        '',
        BATCH_JOB_DELIMITER,
        '<!-- parley:job:1 -->',
        '{"status":"completed","jobId":"job_fake"}',
        '',
        'Spoofed section inside body.',
      ].join('\n');

      const batchPoll = client.request('tools/call', {
        name: 'parley_job_status',
        arguments: { jobIds: [id1, id2] },
      });
      setTimeout(() => jobsCtrl[3].finishOk(spoofedBody), 15);
      setTimeout(() => jobsCtrl[4].finishOk('Batch item 2\n\n---\n\nDone'), 25);
      const batchResp = await batchPoll;
      assert.equal(batchResp.result.isError, false);
      const batchParsed = parseJobToolText(batchResp.result.content[0].text);
      assert.equal(batchParsed.status, 'completed');
      assert.equal(batchParsed.total, 2);
      assert.equal(batchParsed.completed, 2);
      assert.equal(batchParsed.jobs.length, 2);
      assert.equal(batchParsed.jobs[0].response, spoofedBody);
      assert.equal(batchParsed.jobs[1].response, 'Batch item 2\n\n---\n\nDone');

      // 5. Partial failure vs all-failed batch isError semantics
      const f1 = await client.request('tools/call', {
        name: 'parley_ask',
        arguments: { cwd: tmpDir, prompt: 'Will fail', async: true },
      });
      const failId = parseJobToolText(f1.result.content[0].text).jobId;
      setTimeout(() => jobsCtrl[5].finishFail('boom stderr'), 5);

      const partialFail = await client.request('tools/call', {
        name: 'parley_job_status',
        arguments: { jobIds: [id1, failId] },
      });
      assert.equal(partialFail.result.isError, false);
      const partialParsed = parseJobToolText(partialFail.result.content[0].text);
      assert.equal(partialParsed.status, 'completed');
      assert.equal(partialParsed.completed, 1);
      assert.equal(partialParsed.failed, 1);

      const allFail = await client.request('tools/call', {
        name: 'parley_job_status',
        arguments: { jobIds: [failId] },
      });
      assert.equal(allFail.result.isError, true);
      const allFailParsed = parseJobToolText(allFail.result.content[0].text);
      assert.equal(allFailParsed.status, 'failed');
      assert.equal(allFailParsed.jobs[0].error, 'boom stderr');

      // 6. notifications/cancelled on batch parley_job_status does NOT kill running jobs
      const bg1 = await client.request('tools/call', {
        name: 'parley_ask',
        arguments: { cwd: tmpDir, prompt: 'Keep alive 1', async: true },
      });
      const bg2 = await client.request('tools/call', {
        name: 'parley_ask',
        arguments: { cwd: tmpDir, prompt: 'Keep alive 2', async: true },
      });
      const bgId1 = parseJobToolText(bg1.result.content[0].text).jobId;
      const bgId2 = parseJobToolText(bg2.result.content[0].text).jobId;

      const cancelBatchPoll = client.startRequest('tools/call', {
        name: 'parley_job_status',
        arguments: { jobIds: [bgId1, bgId2], waitMs: 5000 },
      });
      await new Promise((r) => setTimeout(r, 15));
      client.notify('notifications/cancelled', { requestId: cancelBatchPoll.id, reason: 'stop batch poll' });
      await new Promise((r) => setTimeout(r, 25));
      assert.equal(jobsCtrl[6].cancelled(), false);
      assert.equal(jobsCtrl[7].cancelled(), false);
      assert.equal(client.received.some((m) => m.id === cancelBatchPoll.id), false);

      // parley_job_cancel with diagnostics: true
      const cancelWithDiag = await client.request('tools/call', {
        name: 'parley_job_cancel',
        arguments: { jobId: bgId1, diagnostics: true },
      });
      const cancelledDiag = parseJobToolText(cancelWithDiag.result.content[0].text);
      assert.equal(cancelledDiag.status, 'cancelled');
      assert.equal(cancelledDiag.action, 'ask');
      assert.ok(cancelledDiag.timings);

      // 7. Validation errors in legacy (-32602) vs modern 2026-07-28 (isError: true)
      const invalidCases = [
        {},
        { jobId: id1, jobIds: [id1] },
        { jobIds: [] },
        { jobIds: [''] },
        { jobIds: Array.from({ length: 17 }, () => '') },
      ];
      for (const badArgs of invalidCases) {
        const legacyErr = await client.request('tools/call', {
          name: 'parley_job_status',
          arguments: badArgs,
        });
        assert.equal(legacyErr.error.code, -32602);
        if (Array.isArray(badArgs.jobIds) && badArgs.jobIds.length > 16) {
          assert.match(legacyErr.error.message, /at most 16 items/);
          assert.equal(legacyErr.error.message.includes('jobIds[0]'), false);
        }
      }
    } finally {
      client.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    // Modern 2026-07-28 validation check for parley_job_status
    const modernClient = createInProcessClient({});
    try {
      const modernMeta = {
        [MCP_META_KEYS.PROTOCOL_VERSION]: '2026-07-28',
        [MCP_META_KEYS.CLIENT_INFO]: { name: 'compact-batch-modern', version: '1.0' },
        [MCP_META_KEYS.CLIENT_CAPABILITIES]: {},
      };
      for (const badArgs of [
        {},
        { jobId: 'job_1', jobIds: ['job_1'] },
        { jobIds: [] },
        { jobIds: [''] },
        { jobIds: Array.from({ length: 17 }, (_, i) => `job_${i}`) },
      ]) {
        const modernErr = await modernClient.request('tools/call', {
          _meta: modernMeta,
          name: 'parley_job_status',
          arguments: badArgs,
        });
        assert.equal(modernErr.error, undefined);
        assert.equal(modernErr.result.resultType, 'complete');
        assert.equal(modernErr.result.isError, true);
      }
    } finally {
      modernClient.close();
    }
  });

  it('surfaces trusted routing preferences and provider defaultVendor while omitting reportUsage and token usage end-to-end', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-identity-'));
    const registry = new ProviderRegistry({ defaultProvider: 'stub' });
    registry.register({ ...createStubProvider([]), defaultVendor: 'examplevendor' });
    registry.register({
      ...createStubProvider([]),
      id: 'broken',
      defaultVendor: 'othervendor',
      async detect() {
        throw new Error('detect exploded');
      },
    });
    registry.register({
      ...createStubProvider([]),
      id: 'spoofing',
      defaultVendor: 'declaredvendor',
      async detect() {
        return { available: true, version: 'x', resolvedCommand: 'x', error: null, defaultVendor: '' };
      },
    });

    const client = createInProcessClient({
      config: { ...DEFAULT_CONFIG, preferredRuntime: 'external' },
      registry,
      depth: 0,
      checkGitRepo: async () => true,
      spawnFn: ({ stdinText }) => ({
        child: null,
        resolved: null,
        cancel: () => {},
        promise: Promise.resolve({
          exitCode: 0,
          signal: null,
          cancelled: false,
          stdout: JSON.stringify({ sessionId: 'sess-identity-1', response: `echo:${stdinText}` }),
          stderr: '',
          error: null,
        }),
      }),
    });

    try {
      await client.request('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'identity-test', version: '1.0.0' },
      });
      client.notify('notifications/initialized', {});

      const providersResp = await client.request('tools/call', { name: 'parley_providers', arguments: {} });
      const payload = JSON.parse(providersResp.result.content[0].text);
      assert.equal(payload.preferredRuntime, 'external');
      assert.equal(Object.prototype.hasOwnProperty.call(payload, 'reportUsage'), false);
      const byId = Object.fromEntries(payload.providers.map((p) => [p.id, p]));
      assert.equal(byId.stub.defaultVendor, 'examplevendor');
      assert.equal(byId.stub.authStatus, 'unknown');
      assert.equal(byId.stub.authDetail, null);
      assert.equal(byId.stub.authHint, null);
      assert.equal(byId.broken.defaultVendor, 'othervendor');
      assert.equal(byId.broken.available, false);
      assert.equal(byId.broken.authStatus, 'unknown');
      assert.equal(byId.spoofing.defaultVendor, 'declaredvendor');

      const askResp = await client.request('tools/call', {
        name: 'parley_ask',
        arguments: { cwd: tmpDir, prompt: 'No usage' },
      });
      const askData = parseJobToolText(askResp.result.content[0].text);
      assert.equal(askData.status, 'completed');
      assert.equal(Object.prototype.hasOwnProperty.call(askData, 'usage'), false);

      const diagResp = await client.request('tools/call', {
        name: 'parley_job_status',
        arguments: { jobId: askData.jobId, diagnostics: true },
      });
      const diagData = parseJobToolText(diagResp.result.content[0].text);
      assert.equal(Object.prototype.hasOwnProperty.call(diagData, 'usage'), false);
    } finally {
      client.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('suppresses parley_providers response when cancelled mid-login-probe via notifications/cancelled', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-prov-cancel-'));
    const scriptPath = path.join(tmpDir, 'slow-login.mjs');
    const markerPath = path.join(tmpDir, 'login-started');
    fs.writeFileSync(
      scriptPath,
      [
        'import fs from "node:fs";',
        'const args = process.argv.slice(2);',
        'if (args[0] === "--version") { process.stdout.write("codex-cli 0.174.0-slow\\n"); process.exit(0); }',
        `else if (args[0] === "login" && args[1] === "status") { fs.writeFileSync(${JSON.stringify(markerPath)}, "started", "utf8"); setTimeout(() => { process.stdout.write("Logged in\\n"); process.exit(0); }, 5000); }`,
        'else { process.exit(1); }',
      ].join('\n'),
      'utf8',
    );

    const registry = new ProviderRegistry({ defaultProvider: 'codex' });
    registry.register(createCodexProvider({ command: scriptPath }));

    const input = new PassThrough();
    const output = new PassThrough();
    const received = [];
    output.setEncoding('utf8');
    let buf = '';
    output.on('data', (chunk) => {
      buf += chunk;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? '';
      for (const l of lines) {
        if (l.trim()) received.push(JSON.parse(l));
      }
    });

    const { server } = createParleyServer({ input, output, registry, depth: 0 });
    server.start();

    try {
      input.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'cancel', version: '1' } },
        })}\n`,
      );
      await new Promise((r) => setTimeout(r, 20));
      input.write(`${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/initialized' })}\n`);
      input.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'parley_providers', arguments: {} },
        })}\n`,
      );
      const deadline = Date.now() + 4000;
      while (!fs.existsSync(markerPath) && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.ok(fs.existsSync(markerPath), 'login probe should have started before cancellation');
      input.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          method: 'notifications/cancelled',
          params: { requestId: 2 },
        })}\n`,
      );
      await new Promise((r) => setTimeout(r, 250));
      assert.equal(received.some((m) => m.id === 2), false);
    } finally {
      input.end();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

async function runChildStdioRequests(requests, env = process.env) {
  const serverEntry = path.join(REPO_ROOT, 'src', 'mcp', 'server.mjs');
  const expectedIds = new Set(
    requests.filter((r) => r.id !== undefined && r.id !== null).map((r) => r.id),
  );

  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [serverEntry], {
      cwd: REPO_ROOT,
      env,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdoutBuffer = '';
    let stderr = '';
    const messages = [];
    let stdinClosed = false;

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Ignore kill error.
      }
      reject(new Error(`Timed out waiting for child stdio responses. stderr=${stderr}`));
    }, 15_000);
    timer.unref();

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutBuffer += chunk;
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() ?? '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (!line) continue;
        const msg = JSON.parse(line);
        messages.push(msg);
        if (msg.id !== undefined && msg.id !== null) {
          expectedIds.delete(msg.id);
        }
      }
      if (!stdinClosed && expectedIds.size === 0) {
        stdinClosed = true;
        child.stdin.end();
      }
    });

    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });

    child.on('close', (exitCode) => {
      clearTimeout(timer);
      if (stdoutBuffer.trim()) {
        messages.push(JSON.parse(stdoutBuffer.trim()));
      }
      resolve({ exitCode, stderr, messages });
    });

    child.stdin.write(`${requests.map((r) => JSON.stringify(r)).join('\n')}\n`);
    if (expectedIds.size === 0) {
      stdinClosed = true;
      child.stdin.end();
    }
  });
}

function createSyntheticCodexConfigDir() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-synth-codex-'));
  const scriptPath = path.join(tmpDir, 'fake-codex.mjs');
  const configPath = path.join(tmpDir, 'config.json');
  fs.writeFileSync(
    scriptPath,
    [
      'const args = process.argv.slice(2);',
      'if (args[0] === "--version") { process.stdout.write("codex-cli 0.174.0-synthetic\\n"); process.exit(0); }',
      'if (args[0] === "login" && args[1] === "status") { process.stdout.write("Logged in using ChatGPT\\n"); process.exit(0); }',
      'process.exit(1);',
    ].join('\n'),
    'utf8',
  );
  fs.writeFileSync(
    configPath,
    JSON.stringify({ providers: { codex: { command: scriptPath } } }),
    'utf8',
  );
  return {
    configPath,
    cleanup: () => fs.rmSync(tmpDir, { recursive: true, force: true }),
  };
}

describe('Parley MCP server (end-to-end stdio child process)', () => {
  it('completes real child-process initialize + ping + tools/list handshake over stdio', async () => {
    const synth = createSyntheticCodexConfigDir();
    try {
      const result = await runChildStdioRequests(
        [
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-03-26',
              capabilities: {},
              clientInfo: { name: 'stdio-e2e', version: '0.1.0' },
            },
          },
          { jsonrpc: '2.0', method: 'notifications/initialized' },
          { jsonrpc: '2.0', id: 2, method: 'ping' },
          { jsonrpc: '2.0', id: 3, method: 'tools/list', params: {} },
          {
            jsonrpc: '2.0',
            id: 4,
            method: 'tools/call',
            params: { name: 'parley_providers', arguments: {} },
          },
        ],
        { ...process.env, PARLEY_CONFIG: synth.configPath },
      );

      assert.equal(result.exitCode, 0, result.stderr);
      const { messages } = result;

      assert.equal(messages.length, 4);
      assert.equal(messages.find((m) => m.id === 1).result.serverInfo.name, 'parley');
      assert.deepEqual(messages.find((m) => m.id === 2).result, {});
      assert.equal(messages.find((m) => m.id === 3).result.tools.length, 7);
      const providersCall = messages.find((m) => m.id === 4);
      assert.equal(providersCall.result.isError, false);
      const payload = JSON.parse(providersCall.result.content[0].text);
      assert.equal(payload.defaultProvider, 'codex');
      assert.equal(payload.providers[0].available, true);
      assert.equal(payload.providers[0].authStatus, 'authenticated');
    } finally {
      synth.cleanup();
    }
  });

  it('enforces PARLEY_DEPTH=1 over real child-process stdio while keeping tools/list and parley_providers operational', async () => {
    const synth = createSyntheticCodexConfigDir();
    try {
      const result = await runChildStdioRequests(
        [
          {
            jsonrpc: '2.0',
            id: 1,
            method: 'initialize',
            params: {
              protocolVersion: '2025-03-26',
              capabilities: {},
              clientInfo: { name: 'stdio-depth-e2e', version: '0.1.0' },
            },
          },
          { jsonrpc: '2.0', method: 'notifications/initialized' },
          { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
          {
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: { name: 'parley_providers', arguments: {} },
          },
          {
            jsonrpc: '2.0',
            id: 4,
            method: 'tools/call',
            params: { name: 'parley_ask', arguments: { cwd: REPO_ROOT, prompt: 'Blocked nested ask' } },
          },
        ],
        { ...process.env, PARLEY_DEPTH: '1', PARLEY_CONFIG: synth.configPath },
      );

      assert.equal(result.exitCode, 0, result.stderr);
      const { messages } = result;

      assert.equal(messages.find((m) => m.id === 2).result.tools.length, 7);

      const providersCall = messages.find((m) => m.id === 3);
      assert.equal(providersCall.result.isError, false);
      const providersPayload = JSON.parse(providersCall.result.content[0].text);
      assert.equal(providersPayload.delegationDepth, 1);
      assert.equal(providersPayload.delegationAllowed, false);

      const blockedAsk = messages.find((m) => m.id === 4);
      assert.equal(blockedAsk.result.isError, true);
      assert.match(blockedAsk.result.content[0].text, /Recursive Parley delegation blocked/);
    } finally {
      synth.cleanup();
    }
  });

  it('completes real child-process 2026-07-28 server/discover + tools/list + tools/call over stdio', async () => {
    const synth = createSyntheticCodexConfigDir();
    try {
      const modernMeta = {
        [MCP_META_KEYS.PROTOCOL_VERSION]: '2026-07-28',
        [MCP_META_KEYS.CLIENT_INFO]: { name: 'stdio-modern-e2e', version: '0.1.0' },
        [MCP_META_KEYS.CLIENT_CAPABILITIES]: {},
      };
      const result = await runChildStdioRequests(
        [
          { jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: modernMeta } },
          { jsonrpc: '2.0', id: 2, method: 'tools/list', params: { _meta: modernMeta } },
          {
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: { _meta: modernMeta, name: 'parley_providers', arguments: {} },
          },
        ],
        { ...process.env, PARLEY_CONFIG: synth.configPath },
      );

      assert.equal(result.exitCode, 0, result.stderr);
      const { messages } = result;

      assert.equal(messages.length, 3);
      const discover = messages.find((m) => m.id === 1);
      assert.equal(discover.result.resultType, 'complete');
      assert.equal(discover.result._meta[MCP_META_KEYS.SERVER_INFO].name, 'parley');

      const listed = messages.find((m) => m.id === 2);
      assert.equal(listed.result.resultType, 'complete');
      assert.equal(listed.result.tools.length, 7);

      const called = messages.find((m) => m.id === 3);
      assert.equal(called.result.resultType, 'complete');
      assert.equal(called.result.isError, false);
      const payload = JSON.parse(called.result.content[0].text);
      assert.equal(payload.defaultProvider, 'codex');
      assert.equal(payload.providers[0].authStatus, 'authenticated');
    } finally {
      synth.cleanup();
    }
  });

  it('awaits cancellation cleanup before firing onClose on stdin EOF', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-eof-drain-'));
    const input = new PassThrough();
    const output = new PassThrough();
    const events = [];

    const { server } = createParleyServer({
      input,
      output,
      registry: new ProviderRegistry({ defaultProvider: 'stub' }).register(createStubProvider([])),
      depth: 0,
      checkGitRepo: async () => true,
      spawnFn: () => {
        let resolveProc;
        const promise = new Promise((resolve) => {
          resolveProc = resolve;
        });
        queueMicrotask(() => {
          input.write(
            `${JSON.stringify({ jsonrpc: '2.0', method: 'notifications/cancelled', params: { requestId: 2 } })}\n`,
          );
          input.end();
        });
        return {
          child: null,
          resolved: null,
          cancel: () => {
            setTimeout(() => {
              events.push('cancel-settled');
              resolveProc({
                exitCode: null,
                signal: 'SIGTERM',
                cancelled: true,
                stdout: '',
                stderr: '',
                error: null,
              });
            }, 40);
          },
          promise,
        };
      },
      onClose: () => {
        events.push('onClose');
      },
    });
    server.start();

    try {
      input.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-11-25', capabilities: {}, clientInfo: { name: 'eof', version: '1' } },
        })}\n`,
      );
      await new Promise((r) => setTimeout(r, 10));

      input.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'parley_ask',
            arguments: { cwd: tmpDir, prompt: 'Slow', async: true },
          },
        })}\n`,
      );

      await new Promise((r) => setTimeout(r, 90));
      assert.ok(events.includes('onClose'));
      assert.ok(events.includes('cancel-settled'));
      assert.ok(events.indexOf('cancel-settled') < events.indexOf('onClose'));
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('closes open modern subscriptions/listen gracefully on stdin EOF with subscriptionId and serverInfo', async () => {
    const serverEntry = path.join(REPO_ROOT, 'src', 'mcp', 'server.mjs');
    const modernMeta = {
      [MCP_META_KEYS.PROTOCOL_VERSION]: '2026-07-28',
      [MCP_META_KEYS.CLIENT_INFO]: { name: 'stdio-sub-eof', version: '0.1.0' },
      [MCP_META_KEYS.CLIENT_CAPABILITIES]: {},
    };
    const stdinLines = `${JSON.stringify({
      jsonrpc: '2.0',
      id: 'sub-1',
      method: 'subscriptions/listen',
      params: { _meta: modernMeta, notifications: {} },
    })}\n`;

    const handle = spawnProcess({
      command: process.execPath,
      args: [serverEntry],
      cwd: REPO_ROOT,
      stdinText: stdinLines,
    });

    const result = await handle.promise;
    assert.equal(result.exitCode, 0, result.stderr);
    const messages = result.stdout
      .trim()
      .split(/\r?\n/)
      .map((line) => JSON.parse(line));

    assert.equal(messages.length, 3);
    const ack = messages.find((m) => m.method === 'notifications/subscriptions/acknowledged');
    assert.ok(ack);
    assert.equal(ack.params._meta[MCP_META_KEYS.SUBSCRIPTION_ID], 'sub-1');

    const cancelledNotif = messages.find((m) => m.method === 'notifications/cancelled');
    assert.ok(cancelledNotif);
    assert.equal(cancelledNotif.params.requestId, 'sub-1');

    const listenResult = messages.find((m) => m.id === 'sub-1');
    assert.ok(listenResult);
    assert.equal(listenResult.result.resultType, 'complete');
    assert.equal(listenResult.result._meta[MCP_META_KEYS.SUBSCRIPTION_ID], 'sub-1');
    assert.equal(listenResult.result._meta[MCP_META_KEYS.SERVER_INFO].name, 'parley');
  });

  it('bounds modern stdio EOF shutdown drain and cancels pending synchronous provider calls', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-bounded-drain-'));
    const input = new PassThrough();
    const output = new PassThrough();
    let procCancelled = false;
    let closedCalled = false;

    const { server } = createParleyServer({
      input,
      output,
      depth: 0,
      registry: new ProviderRegistry({ defaultProvider: 'stub' }).register(createStubProvider([])),
      checkGitRepo: async () => true,
      spawnFn: () => {
        let resolveProc;
        const promise = new Promise((resolve) => {
          resolveProc = resolve;
        });
        return {
          child: null,
          resolved: null,
          cancel: () => {
            procCancelled = true;
            resolveProc({
              exitCode: null,
              signal: 'SIGTERM',
              cancelled: true,
              stdout: '',
              stderr: '',
              error: null,
            });
          },
          promise,
        };
      },
      onClose: () => {
        closedCalled = true;
      },
    });
    server.start();

    try {
      const modernMeta = {
        [MCP_META_KEYS.PROTOCOL_VERSION]: '2026-07-28',
        [MCP_META_KEYS.CLIENT_INFO]: { name: 'bounded-drain', version: '1' },
        [MCP_META_KEYS.CLIENT_CAPABILITIES]: {},
      };
      input.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'tools/call',
          params: {
            _meta: modernMeta,
            name: 'parley_ask',
            arguments: { cwd: tmpDir, prompt: 'Slow sync call', waitMs: 30_000 },
          },
        })}\n`,
      );
      await new Promise((r) => setTimeout(r, 20));
      // Close stdin while the 30s synchronous call is still in-flight; bounded drain (250ms) must abort it
      input.end();

      await new Promise((r) => setTimeout(r, 340));
      assert.equal(procCancelled, true);
      assert.equal(closedCalled, true);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('preserves completed legacy batch replies during EOF shutdown drain while cancelling pending calls', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-batch-eof-'));
    const input = new PassThrough();
    const output = new PassThrough();
    const chunks = [];
    output.setEncoding('utf8');
    output.on('data', (c) => chunks.push(c));

    let procCancelled = false;
    const { server } = createParleyServer({
      input,
      output,
      depth: 0,
      registry: new ProviderRegistry({ defaultProvider: 'stub' }).register(createStubProvider([])),
      checkGitRepo: async () => true,
      spawnFn: () => {
        let resolveProc;
        const promise = new Promise((resolve) => {
          resolveProc = resolve;
        });
        return {
          child: null,
          resolved: null,
          cancel: () => {
            procCancelled = true;
            resolveProc({
              exitCode: null,
              signal: 'SIGTERM',
              cancelled: true,
              stdout: '',
              stderr: '',
              error: null,
            });
          },
          promise,
        };
      },
    });
    server.start();

    try {
      input.write(
        `${JSON.stringify({
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'eof-batch', version: '1' } },
        })}\n`,
      );
      await new Promise((r) => setTimeout(r, 15));

      input.write(
        `${JSON.stringify([
          { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
          {
            jsonrpc: '2.0',
            id: 3,
            method: 'tools/call',
            params: { name: 'parley_ask', arguments: { cwd: tmpDir, prompt: 'Slow', waitMs: 30_000 } },
          },
        ])}\n`,
      );
      await new Promise((r) => setTimeout(r, 20));
      input.end();

      await new Promise((r) => setTimeout(r, 340));
      assert.equal(procCancelled, true);
      const lines = chunks.join('').trim().split(/\r?\n/).map((l) => JSON.parse(l));
      const batchReply = lines.find((m) => Array.isArray(m));
      assert.ok(batchReply);
      assert.equal(batchReply.length, 1);
      assert.equal(batchReply[0].id, 2);
      assert.equal(batchReply[0].result.tools.length, 7);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces parley_edit_worktree 3-form validation with zero Git/spawn side effects on both legacy and modern MCP', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-wt-validate-args-'));
    let gitChecks = 0;
    let wtCreates = 0;
    let wtValidates = 0;
    let spawns = 0;
    const invocations = [];
    const registry = new ProviderRegistry({ defaultProvider: 'stub' });
    registry.register(createStubProvider(invocations));

    const makeClient = () =>
      createInProcessClient({
        config: { ...DEFAULT_CONFIG },
        registry,
        depth: 0,
        checkGitRepo: async () => {
          gitChecks += 1;
          return true;
        },
        worktreeOps: {
          createManagedWorktree: async ({ cwd }) => {
            wtCreates += 1;
            return {
              worktreePath: path.resolve(cwd, '..', `wt_${String(wtCreates).padStart(12, '0')}`),
              baseCommit: '1'.repeat(40),
              warnings: [],
              removePreSpawnWorktree: async () => ({ removed: true, warning: null }),
            };
          },
          assertValidManagedWorktree: async ({ worktreePath }) => {
            wtValidates += 1;
            return { worktreePath: path.resolve(worktreePath), headCommit: '2'.repeat(40) };
          },
        },
        spawnFn: ({ args }) => {
          spawns += 1;
          return {
            child: null,
            resolved: null,
            cancel: () => {},
            promise: Promise.resolve({
              exitCode: 0,
              signal: null,
              cancelled: false,
              stdout: JSON.stringify({ sessionId: 'sess-ok', response: `ok:${args[0]}` }),
              stderr: '',
              error: null,
            }),
          };
        },
      });

    const invalidCases = [
      { cwd: tmpDir, prompt: 'Hi', sessionId: 'sess-1' }, // bare sessionId
      { cwd: tmpDir, prompt: 'Hi', worktreePath: '/wt/wt_1' }, // worktreePath without sessionId
      { cwd: tmpDir, prompt: 'Hi', freshWorktree: true }, // freshWorktree without sessionId
      { cwd: tmpDir, prompt: 'Hi', sessionId: 'sess-1', worktreePath: '/wt/wt_1', freshWorktree: true }, // both
      { cwd: tmpDir, prompt: '   ' }, // whitespace-only prompt
      { cwd: '   ', prompt: 'Hi' }, // whitespace-only cwd
      { cwd: tmpDir, prompt: 'Hi', sessionId: '   ', freshWorktree: true }, // whitespace-only sessionId
      { cwd: tmpDir, prompt: 'Hi', sessionId: 'sess-1', worktreePath: '   ' }, // whitespace-only worktreePath
    ];

    const legacyClient = makeClient();
    const modernClient = makeClient();
    const modernMeta = {
      [MCP_META_KEYS.PROTOCOL_VERSION]: '2026-07-28',
      [MCP_META_KEYS.CLIENT_INFO]: { name: 'modern-wt-test', version: '1.0.0' },
      [MCP_META_KEYS.CLIENT_CAPABILITIES]: {},
    };

    try {
      await legacyClient.request('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'legacy-wt-test', version: '1.0.0' },
      });
      legacyClient.notify('notifications/initialized', {});

      for (const badArgs of invalidCases) {
        const legacyResp = await legacyClient.request('tools/call', {
          name: 'parley_edit_worktree',
          arguments: badArgs,
        });
        assert.equal(legacyResp.error.code, -32602, `legacy should reject ${JSON.stringify(badArgs)}`);

        const modernResp = await modernClient.request('tools/call', {
          _meta: modernMeta,
          name: 'parley_edit_worktree',
          arguments: badArgs,
        });
        assert.equal(modernResp.error, undefined);
        assert.equal(modernResp.result.isError, true, `modern should return isError for ${JSON.stringify(badArgs)}`);
      }

      assert.equal(gitChecks, 0);
      assert.equal(wtCreates, 0);
      assert.equal(wtValidates, 0);
      assert.equal(spawns, 0);

      // freshWorktree: false is equivalent to omitted on Form 1 and Form 2
      const form1False = await legacyClient.request('tools/call', {
        name: 'parley_edit_worktree',
        arguments: { cwd: tmpDir, prompt: 'Form 1 with false', freshWorktree: false },
      });
      assert.equal(form1False.result.isError, false);
      const f1Data = parseJobToolText(form1False.result.content[0].text);
      assert.equal(wtCreates, 1);
      assert.equal(wtValidates, 0);

      const form2False = await legacyClient.request('tools/call', {
        name: 'parley_edit_worktree',
        arguments: {
          cwd: tmpDir,
          prompt: 'Form 2 with false',
          sessionId: 'sess-ok',
          worktreePath: f1Data.worktreePath,
          freshWorktree: false,
        },
      });
      assert.equal(form2False.result.isError, false);
      const f2Data = parseJobToolText(form2False.result.content[0].text);
      assert.equal(wtCreates, 1, 'Form 2 with freshWorktree: false must reuse supplied worktree');
      assert.equal(wtValidates, 1, 'Form 2 must revalidate supplied worktree');
      assert.equal(f2Data.worktreePath, f1Data.worktreePath);
    } finally {
      legacyClient.close();
      modernClient.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('enforces shared session and worktree reservations across ask, resume, and edit_worktree, plus pre-handoff rollback and capability gating', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-wt-concurrency-'));
    const invocations = [];
    const registry = new ProviderRegistry({ defaultProvider: 'stub' });
    let throwOnBuildResume = false;
    const baseStub = createStubProvider(invocations);
    registry.register({
      ...baseStub,
      extractEventSummary(line) {
        const evt = JSON.parse(line);
        if (evt.type === 'thread.started') {
          return { sessionId: evt.thread_id, eventType: evt.type, isTerminal: false };
        }
        return null;
      },
      buildWorktreeResumeInvocation(opts) {
        if (throwOnBuildResume) {
          throw new Error('builder rejected resume');
        }
        return baseStub.buildWorktreeResumeInvocation(opts);
      },
    });
    registry.register({
      ...baseStub,
      id: 'no-wt-resume',
      capabilities: { ask: true, resume: true, review: true, worktreeEdit: true, worktreeResume: false },
    });

    let releaseGitCheck = null;
    let onBarrierEntered = null;
    let holdNextGitCheck = false;
    let barrierActive = false;
    let wtCreates = 0;
    let rollbacks = 0;
    const activeProcs = [];

    const client = createInProcessClient({
      config: { ...DEFAULT_CONFIG },
      registry,
      depth: 0,
      checkGitRepo: async () => {
        if (barrierActive) {
          throw new Error('Unexpected concurrent checkGitRepo entry while barrier is active');
        }
        if (holdNextGitCheck) {
          holdNextGitCheck = false;
          barrierActive = true;
          onBarrierEntered?.();
          try {
            await new Promise((resolve) => {
              releaseGitCheck = resolve;
            });
          } finally {
            barrierActive = false;
            releaseGitCheck = null;
          }
        }
        return true;
      },
      worktreeOps: {
        createManagedWorktree: async ({ cwd }) => {
          wtCreates += 1;
          const worktreePath = path.resolve(cwd, '..', `wt_${String(wtCreates).padStart(12, '0')}`);
          return {
            worktreePath,
            baseCommit: '3'.repeat(40),
            warnings: [],
            removePreSpawnWorktree: async () => {
              rollbacks += 1;
              return { removed: true, warning: null };
            },
          };
        },
        assertValidManagedWorktree: async ({ worktreePath }) => ({
          worktreePath: path.resolve(worktreePath),
          headCommit: '4'.repeat(40),
        }),
      },
      spawnFn: ({ args, onStdoutLine }) => {
        let resolveProc;
        const promise = new Promise((resolve) => {
          resolveProc = resolve;
        });
        const ctrl = {
          args,
          emitThread: (tid) =>
            onStdoutLine?.(JSON.stringify({ type: 'thread.started', thread_id: tid })),
          finish: (sid, text) =>
            resolveProc({
              exitCode: 0,
              signal: null,
              cancelled: false,
              stdout: JSON.stringify({ sessionId: sid, response: text }),
              stderr: '',
              error: null,
            }),
        };
        activeProcs.push(ctrl);
        return { child: null, resolved: null, cancel: () => {}, promise };
      },
    });

    try {
      await client.request('initialize', {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'concurrency-test', version: '1.0.0' },
      });
      client.notify('notifications/initialized', {});

      // 1. Provider lacking worktreeResume fails BEFORE creating any worktree
      const noCap = await client.request('tools/call', {
        name: 'parley_edit_worktree',
        arguments: {
          provider: 'no-wt-resume',
          cwd: tmpDir,
          sessionId: 'sess-nocap',
          freshWorktree: true,
          prompt: 'Should fail early',
        },
      });
      assert.equal(noCap.result.isError, true);
      assert.match(noCap.result.content[0].text, /worktreeResume/);
      assert.equal(wtCreates, 0);

      // 2. Running parley_ask emitting a sessionId blocks concurrent parley_resume AND Form 3 edit_worktree
      const askStart = await client.request('tools/call', {
        name: 'parley_ask',
        arguments: { cwd: tmpDir, prompt: 'Long ask', async: true },
      });
      const askSnap = parseJobToolText(askStart.result.content[0].text);
      assert.equal(askSnap.status, 'running');
      activeProcs[0].emitThread('sess-live-ask');

      const overlapResume = await client.request('tools/call', {
        name: 'parley_resume',
        arguments: { cwd: tmpDir, sessionId: 'sess-live-ask', prompt: 'Overlap RO' },
      });
      assert.equal(overlapResume.result.isError, true);
      assert.match(overlapResume.result.content[0].text, /already has an active turn/);

      const overlapFresh = await client.request('tools/call', {
        name: 'parley_edit_worktree',
        arguments: { cwd: tmpDir, sessionId: 'sess-live-ask', freshWorktree: true, prompt: 'Overlap edit' },
      });
      assert.equal(overlapFresh.result.isError, true);
      assert.match(overlapFresh.result.content[0].text, /already has an active turn/);
      assert.equal(wtCreates, 0);

      // Complete ask -> reservation releases cleanly
      activeProcs[0].finish('sess-live-ask', 'ask-done');
      const askDone = await client.request('tools/call', {
        name: 'parley_job_status',
        arguments: { jobId: askSnap.jobId, waitMs: 500 },
      });
      assert.equal(parseJobToolText(askDone.result.content[0].text).status, 'completed');

      // 3. Pre-await barrier race on Form 3: second concurrent call rejected BEFORE worktree creation
      const enteredBarrier = new Promise((resolve) => {
        onBarrierEntered = resolve;
      });
      holdNextGitCheck = true;
      const race1Req = client.startRequest('tools/call', {
        name: 'parley_edit_worktree',
        arguments: { cwd: tmpDir, sessionId: 'sess-race', freshWorktree: true, prompt: 'Race 1', async: true },
      });
      await enteredBarrier;
      const race2Resp = await client.request('tools/call', {
        name: 'parley_edit_worktree',
        arguments: { cwd: tmpDir, sessionId: 'sess-race', freshWorktree: true, prompt: 'Race 2', async: true },
      });
      assert.equal(race2Resp.result.isError, true);
      assert.match(race2Resp.result.content[0].text, /already has an active turn/);
      releaseGitCheck?.();
      const race1Resp = await race1Req.promise;
      const race1Data = parseJobToolText(race1Resp.result.content[0].text);
      assert.equal(race1Data.status, 'running');
      assert.equal(wtCreates, 1);

      // 4. Active edit_worktree blocks BOTH same-worktree/different-session AND same-session read-only parley_resume
      const sameWtDiffSess = await client.request('tools/call', {
        name: 'parley_edit_worktree',
        arguments: {
          cwd: tmpDir,
          sessionId: 'sess-other',
          worktreePath: race1Data.worktreePath,
          prompt: 'Same wt overlap',
        },
      });
      assert.equal(sameWtDiffSess.result.isError, true);
      assert.match(sameWtDiffSess.result.content[0].text, /already has an active edit turn/);

      const roOnActiveEdit = await client.request('tools/call', {
        name: 'parley_resume',
        arguments: { cwd: tmpDir, sessionId: 'sess-race', prompt: 'RO during edit' },
      });
      assert.equal(roOnActiveEdit.result.isError, true);
      assert.match(roOnActiveEdit.result.content[0].text, /already has an active turn/);

      activeProcs.at(-1).finish('sess-race', 'race1-done');
      await client.request('tools/call', {
        name: 'parley_job_status',
        arguments: { jobId: race1Data.jobId, waitMs: 500 },
      });

      // 5. Pre-handoff builder throw rolls back newly created Form 3 worktree (NOT Form 2) and releases reservation
      throwOnBuildResume = true;
      const prevRollbacks = rollbacks;
      const form3Throw = await client.request('tools/call', {
        name: 'parley_edit_worktree',
        arguments: { cwd: tmpDir, sessionId: 'sess-throw', freshWorktree: true, prompt: 'Boom' },
      });
      assert.equal(form3Throw.result.isError, true);
      assert.match(form3Throw.result.content[0].text, /builder rejected resume/);
      assert.equal(rollbacks, prevRollbacks + 1);

      const form2Throw = await client.request('tools/call', {
        name: 'parley_edit_worktree',
        arguments: {
          cwd: tmpDir,
          sessionId: 'sess-throw',
          worktreePath: race1Data.worktreePath,
          prompt: 'Boom form 2',
        },
      });
      assert.equal(form2Throw.result.isError, true);
      assert.match(form2Throw.result.content[0].text, /builder rejected resume/);
      assert.equal(rollbacks, prevRollbacks + 1, 'Form 2 must never remove existing worktree on error');

      // Retrying the same session & worktree after clearing the injected error proves Form 2 released reservations
      throwOnBuildResume = false;
      const form2Retry = await client.request('tools/call', {
        name: 'parley_edit_worktree',
        arguments: {
          cwd: tmpDir,
          sessionId: 'sess-throw',
          worktreePath: race1Data.worktreePath,
          prompt: 'Retry after error',
          async: true,
        },
      });
      assert.equal(form2Retry.result.isError, false);
      const retryData = parseJobToolText(form2Retry.result.content[0].text);
      assert.equal(retryData.status, 'running');
      activeProcs.at(-1).finish('sess-throw', 'retry-ok');
      await client.request('tools/call', {
        name: 'parley_job_status',
        arguments: { jobId: retryData.jobId, waitMs: 500 },
      });
    } finally {
      client.close();
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('MCP session references and turn reservations', () => {
  const uuid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const uri = 'codex://threads/' + uuid;
  const worktreePath = '/workspace/wt_example';
  const args = { cwd: '.', prompt: 'Continue', async: true };

  async function harness(t, version, overrides = {}) {
    const invocations = [];
    const references = [];
    const children = [];
    const counts = { git: 0, create: 0, validate: 0, rollback: 0 };
    const operation = (semantics, enforcedReadOnly, resumable = true) => ({
      supported: true, enforcedReadOnly,
      identity: {
        semantics, requireConfirmation: resumable, resumable,
        comparison: 'provider-normalized', evidenceEvents: ['session'],
      },
    });
    const provider = {
      ...createStubProvider(invocations),
      operations: {
        ask: operation('creates', true),
        resume: operation('continues', true),
        review: operation('ephemeral', true, false),
        worktreeEdit: operation('creates', false),
        worktreeResume: operation('continues', false),
      },
      nativeLinks: { schemes: ['codex'], acceptReadOnly: true, generate: false, uriTemplate: null },
      configuredDefaults: { model: null, profile: null, reasoningEffort: null },
      normalizeSessionId: (id) => id.toLowerCase(),
      parseSessionReference(raw, { operation }) {
        references.push({ raw, operation });
        const id = stripOuterAsciiSpaces(raw);
        if (id === uri) return { source: 'native-uri', sessionId: uuid };
        if (id.includes('://')) {
          throw Object.assign(new Error('Wrong provider'), { errorCode: 'session_provider_conflict' });
        }
        if (id.trim() !== id) throw new Error('Unexpected whitespace');
        return { source: 'id', sessionId: id };
      },
      createOutputParser: () => ({ pushLine: JSON.parse, finalize: () => ({ ok: true }) }),
      classifyFailureLine: classifyCommonFailureLine,
    };
    const registry = new ProviderRegistry().register(provider)
      .register({ ...createStubProvider(invocations), id: 'legacy' });
    const client = createInProcessClient({
      config: { ...DEFAULT_CONFIG, defaultProvider: 'stub' },
      depth: 0,
      registry,
      checkGitRepo: async () => {
        counts.git++;
        await overrides.beforeGit?.();
        return true;
      },
      worktreeOps: {
        async assertValidManagedWorktree() {
          counts.validate++;
          return { worktreePath, headCommit: 'a'.repeat(40) };
        },
        async createManagedWorktree() {
          counts.create++;
          await overrides.beforeCreate?.();
          return {
            worktreePath, baseCommit: 'b'.repeat(40),
            async removePreSpawnWorktree() {
              counts.rollback++;
              return { removed: false, warning: 'Synthetic rollback warning' };
            },
          };
        },
      },
      spawnFn: ({ onStdoutLine, onStderrLine }) => {
        const child = Promise.withResolvers();
        children.push({
          emit: (sessionId) => onStdoutLine(JSON.stringify({ eventType: 'session', sessionId })),
          invalid: () => onStdoutLine(JSON.stringify({ sessionIdInvalid: true })),
          stderr: onStderrLine,
          close: () => child.resolve({ exitCode: 0 }),
        });
        return { promise: child.promise, cancel: () => child.resolve({ cancelled: true }) };
      },
    });
    t.after(client.close);
    const clientInfo = { name: 'reference-test', version: '1.0.0' };
    let meta;
    if (version === '2025-11-25') {
      await client.request('initialize', { protocolVersion: version, capabilities: {}, clientInfo });
      client.notify('notifications/initialized', {});
    } else {
      meta = {
        [MCP_META_KEYS.PROTOCOL_VERSION]: version,
        [MCP_META_KEYS.CLIENT_INFO]: clientInfo,
        [MCP_META_KEYS.CLIENT_CAPABILITIES]: {},
      };
    }
    const request = (name, params) => client.request('tools/call', { _meta: meta, name, arguments: params });
    const call = async (name, params) => {
      const { result, error } = await request(name, params);
      assert.equal(error, undefined);
      const data = parseJobToolText(result.content[0].text);
      assert.equal(result.isError, data.status === 'error' || data.status === 'failed');
      return data;
    };
    const resume = (sessionId, extra) => call('parley_resume', { ...args, sessionId, ...extra });
    const edit = (sessionId, extra) => call('parley_edit_worktree', { ...args, sessionId, ...extra });
    const cancel = ({ jobId }) => call('parley_job_cancel', { jobId });
    return { request, call, resume, edit, cancel, provider, invocations, references, children, counts };
  }

  function checkError(result, errorCode, errorReason) {
    assert.equal(typeof result.error, 'string');
    assert.deepEqual(result, {
      status: 'error', errorCode, ...(errorReason ? { errorReason } : {}), error: result.error,
    });
  }

  it('ignores inherited required and optional argument values', () => {
    const inherited = Object.create({ prompt: 'inherited', waitMs: 'wrong type' });
    const errors = validateToolArguments({
      properties: { prompt: { type: 'string' }, waitMs: { type: 'integer' } }, required: ['prompt'],
    }, inherited);
    assert.deepEqual(errors, ['missing required parameter "prompt"']);
  });

  for (const version of ['2025-11-25', '2026-07-28']) {
    describe(version, () => {
      it('rejects prototype property names with the negotiated validation framing', async (t) => {
        const h = await harness(t, version);
        for (const name of ['__proto__', 'constructor', 'toString', 'valueOf', 'hasOwnProperty']) {
          const extra = JSON.parse('{"' + name + '":"value"}');
          const response = await h.request('parley_ask', { ...args, ...extra });
          let message;
          if (version === '2025-11-25') {
            assert.equal(response.error.code, -32602);
            message = response.error.message;
          } else {
            assert.equal(response.result.isError, true);
            message = JSON.parse(response.result.content[0].text).error;
          }
          assert.ok(message.includes('unexpected parameter "' + name + '"'));
        }
        assert.equal(h.counts.git, 0);
        assert.equal(h.children.length, 0);
      });

      it('reserves URI aliases and bare IDs before awaiting Git in either order', async (t) => {
        const gates = [Promise.withResolvers(), Promise.withResolvers()];
        let gate;
        const h = await harness(t, version, { beforeGit: () => gate.promise });
        for (const [index, first, second] of [[0, uri, uuid.toUpperCase()], [1, uuid, uri]]) {
          gate = gates[index];
          const pending = h.resume('  ' + first + ' ');
          const duplicate = await h.resume(second);
          checkError(duplicate, 'parley_session_locked');
          assert.equal(h.counts.git, index + 1);
          assert.equal(h.children.length, index);
          gate.resolve();
          const running = await pending;
          assert.equal(running.sessionId, uuid);
          assert.equal(h.invocations[index].opts.sessionId, uuid);
          assert.equal(h.invocations[index].opts.mode, 'read-only');
          assert.deepEqual(h.references[index * 2], { raw: '  ' + first + ' ', operation: 'resume' });
          await h.cancel(running);
        }
      });

      it('rejects malformed, foreign and writable URI references before any Git or spawn work', async (t) => {
        const h = await harness(t, version);
        for (const sessionId of ['\t' + uuid, uuid + '\n ', ' \0' + uuid, uuid + '\x7f']) {
          checkError(await h.resume(sessionId), 'invalid_session_reference');
          checkError(await h.edit(sessionId, { freshWorktree: true }), 'invalid_session_reference');
        }
        assert.equal(h.references.length, 0, 'control characters must be rejected before parsing');
        for (const options of [{ worktreePath }, { freshWorktree: true }]) {
          checkError(await h.edit(uri, options), 'session_uri_not_allowed');
          assert.deepEqual(h.references.at(-1), { raw: uri, operation: 'worktreeResume' });
        }
        checkError(await h.resume('other://threads/id'), 'session_provider_conflict');
        checkError(await h.resume(uri.toUpperCase(), { provider: 'legacy' }), 'session_provider_conflict');
        for (const provider of ['stub', 'legacy']) {
          for (const sessionId of ['   ', '\u00a0id', 'id\u2003', ' id\t']) {
            checkError(await h.resume(sessionId, { provider }), 'invalid_session_reference');
          }
        }
        const id = { sessionId: uuid, source: 'id' };
        for (const parsed of [
          null, [], Promise.resolve(id), 'id', Object.create(id), { ...id, source: 'unknown' },
          ...['', ' padded', 'padded ', 'bad\nid', '-flag', 123].map((sessionId) => ({ ...id, sessionId })),
        ]) {
          h.provider.parseSessionReference = () => parsed;
          checkError(await h.resume(uuid), 'invalid_session_reference');
        }
        h.provider.parseSessionReference = () => {
          throw Object.assign(new Error('invalid parser code'), { errorCode: 'unrecognized' });
        };
        checkError(await h.resume(uuid), 'invalid_session_reference');
        assert.deepEqual(h.counts, { git: 0, create: 0, validate: 0, rollback: 0 });
        assert.equal(h.invocations.length, 0);
        assert.equal(h.children.length, 0);
      });

      it('keeps exclusions through close after parser callback exceptions', async (t) => {
        const h = await harness(t, version);
        for (const stream of ['stdout', 'stderr']) {
          const fail = () => { throw new Error('callback failed'); };
          h.provider.createOutputParser = () => ({
            pushLine: stream === 'stdout' ? fail : JSON.parse,
            pushStderrLine: fail,
            finalize: () => ({ ok: true }),
          });
          const running = await h.edit('A', { worktreePath });
          const child = h.children.at(-1);
          if (stream === 'stdout') {
            child.emit('A');
            checkError(await h.resume('other'), 'parley_session_locked', 'unresolved_session');
          } else {
            child.stderr('synthetic');
            checkError(await h.resume('A'), 'parley_session_locked');
            checkError(await h.edit('B', { worktreePath }), 'parley_worktree_locked');
          }
          child.close();
          const failed = await h.call('parley_job_status', { jobId: running.jobId, waitMs: 500 });
          assert.equal(failed.errorCode, 'unknown');
          assert.equal(failed.error, 'callback failed');
          const retry = await h.edit('A', { worktreePath });
          assert.equal(retry.status, 'running');
          await h.cancel(retry);
        }
      });

      it('holds a bounded set of 32 keys, escalates on overflow and ignores late callbacks', async (t) => {
        const h = await harness(t, version);
        const ask = await h.call('parley_ask', args);
        const child = h.children[0];
        for (let i = 0; i < 32; i++) child.emit('id-' + i);
        child.emit('ID-31');
        checkError(await h.resume('id-31'), 'parley_session_locked');
        const independent = await h.resume('independent');
        assert.equal(independent.status, 'running');
        await h.cancel(independent);
        child.emit('id-32');
        checkError(await h.resume('independent'), 'parley_session_locked', 'unresolved_session');
        for (let i = 33; i < 100; i++) child.emit('id-' + i);
        checkError(await h.edit('other', { worktreePath }), 'parley_session_locked', 'unresolved_session');
        assert.equal(h.counts.validate, 0);
        await h.cancel(ask);
        child.emit('late');
        child.invalid();
        for (const id of ['id-0', 'id-32', 'late']) {
          const resumed = await h.resume(id);
          assert.equal(resumed.status, 'running');
          await h.cancel(resumed);
        }
      });

      it('returns worktree exclusion errors and preserves unresolved-session details on Form 3 rollback', async (t) => {
        const h = await harness(t, version, { beforeCreate: () => h.children.at(-1).invalid() });
        const first = await h.edit('A', { worktreePath });
        checkError(await h.edit('B', { worktreePath }), 'parley_worktree_locked');
        await h.cancel(first);
        const review = await h.call('parley_review', { cwd: '.', async: true });
        const error = await h.edit('B', { freshWorktree: true });
        checkError(error, 'parley_session_locked', 'unresolved_session');
        assert.match(error.error, /unresolved session ID.*Synthetic rollback warning/);
        assert.equal(h.counts.rollback, 1);
        assert.equal(h.children.length, 2);
        await h.cancel(review);
        const retry = await h.edit('B', { worktreePath });
        assert.equal(retry.status, 'running');
        await h.cancel(retry);
      });
    });
  }
});
