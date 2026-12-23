import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough } from 'node:stream';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { runCli } from '../bin/parley.mjs';
import { JobManager } from '../src/mcp/jobs.mjs';
import { MCP_META_KEYS } from '../src/mcp/protocol.mjs';
import { createParleyServer, createParleyTools, parseJobToolText } from '../src/mcp/server.mjs';
import {
  assertProviderAdapter,
  classifyCommonFailureLine,
  createFailureEvidenceTracker,
  deriveContinuityContract,
  stripOuterAsciiSpaces,
} from '../src/providers/base.mjs';
import { createCodexProvider } from '../src/providers/codex.mjs';
import { ProviderRegistry } from '../src/providers/registry.mjs';
import { DEFAULT_CONFIG } from '../src/utils/config.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const SEMVER_RE =
  /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;

function stripSchemaDescriptions(value) {
  if (Array.isArray(value)) {
    return value.map((item) => stripSchemaDescriptions(item));
  }
  if (value && typeof value === 'object') {
    const out = {};
    for (const key of Object.keys(value).sort()) {
      if (key === 'description') continue;
      out[key] = stripSchemaDescriptions(value[key]);
    }
    return out;
  }
  return value;
}

function createInProcessClient(serverOptions) {
  const input = new PassThrough();
  const output = new PassThrough();
  const pending = new Map();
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
      const waiter = pending.get(msg.id);
      if (waiter) {
        pending.delete(msg.id);
        waiter(msg);
      }
    }
  });

  const instance = createParleyServer({ ...serverOptions, input, output });
  instance.server.start();

  const request = (method, params) => {
    const id = nextId++;
    return new Promise((resolve) => {
      pending.set(id, resolve);
      input.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });
  };

  const notify = (method, params) => {
    input.write(`${JSON.stringify({ jsonrpc: '2.0', method, params })}\n`);
  };

  const close = () => {
    instance.jobManager.cancelAll();
    input.end();
  };

  return { request, notify, close };
}

function createContractStubProvider() {
  return {
    id: 'stub',
    displayName: 'Contract Stub CLI',
    defaultVendor: 'stub-vendor',
    capabilities: { ask: true, resume: true, review: true, worktreeEdit: true, worktreeResume: true },
    async detect() {
      return {
        available: true,
        version: 'stub 1.0.0',
        resolvedCommand: 'stub',
        authStatus: 'authenticated',
        authDetail: 'Stub authenticated.',
        authHint: null,
        error: null,
      };
    },
    buildAskInvocation(opts) {
      return {
        command: 'stub',
        args: ['ask'],
        cwd: opts.cwd,
        stdinText: opts.prompt,
        mode: 'read-only',
        attribution: {
          expectedVendor: 'stub-vendor',
          ...(opts.model ? { requestedModel: opts.model } : {}),
        },
      };
    },
    buildResumeInvocation(opts) {
      return {
        command: 'stub',
        args: ['resume', opts.sessionId],
        cwd: opts.cwd,
        stdinText: opts.prompt,
        mode: 'read-only',
      };
    },
    buildReviewInvocation(opts) {
      return {
        command: 'stub',
        args: ['review'],
        cwd: opts.cwd,
        stdinText: opts.instructions ?? null,
        mode: 'read-only',
      };
    },
    buildWorktreeEditInvocation(opts) {
      return {
        command: 'stub',
        args: ['edit'],
        cwd: opts.cwd,
        stdinText: opts.prompt,
        mode: 'workspace-write',
      };
    },
    buildWorktreeResumeInvocation(opts) {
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
        usage: { input_tokens: 12, output_tokens: 4 },
        warnings: [],
        error: null,
        stats: { turnCompleted: true },
      };
    },
  };
}

describe('Parley public compatibility contracts', () => {
  it('enforces SemVer, lockstep manifest versions, provenance repository metadata, changelog heading, and no JS exports', () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    const plugin = JSON.parse(
      fs.readFileSync(
        path.join(REPO_ROOT, 'hosts', 'antigravity', 'plugins', 'parley', 'plugin.json'),
        'utf8',
      ),
    );
    const changelog = fs.readFileSync(path.join(REPO_ROOT, 'CHANGELOG.md'), 'utf8');

    assert.match(pkg.version, SEMVER_RE, `package.json version must be valid SemVer: ${pkg.version}`);
    assert.doesNotMatch('0.2.0-rc.01', SEMVER_RE, 'Numeric prerelease identifiers must reject leading zeros');
    assert.match('0.2.0-rc.1', SEMVER_RE);
    assert.match('0.2.0-rc.01a', SEMVER_RE);
    assert.equal(
      plugin.version,
      pkg.version,
      'hosts/antigravity/plugins/parley/plugin.json version must match package.json version',
    );
    assert.equal(pkg.publishConfig?.access, 'public');
    assert.equal(pkg.repository?.type, 'git');
    assert.equal(pkg.repository?.url, 'git+https://github.com/brunotnasc/parley.git');
    assert.equal(pkg.homepage, 'https://github.com/brunotnasc/parley#readme');
    assert.equal(pkg.bugs?.url, 'https://github.com/brunotnasc/parley/issues');
    assert.equal(pkg.exports, undefined, 'Parley does not expose a JS library exports contract');
    assert.equal(pkg.bin?.parley, './bin/parley.mjs');
    assert.equal(pkg.bin?.['parley-mcp'], './src/mcp/server.mjs');

    assert.match(changelog, /^## \[Unreleased\]$/m, 'CHANGELOG.md must keep an [Unreleased] heading');
    const escapedVersion = pkg.version.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    assert.match(
      changelog,
      new RegExp(`^## \\[${escapedVersion}\\]`, 'm'),
      `CHANGELOG.md must contain a section heading for current version ${pkg.version}`,
    );
  });

  it('keeps config.example.json strictly in sync with DEFAULT_CONFIG', () => {
    const example = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'config.example.json'), 'utf8'));
    assert.deepStrictEqual(example, DEFAULT_CONFIG);
  });

  it('locks MCP tools/list structural schemas and read-only safety annotations under fixed DEFAULT_CONFIG', () => {
    const registry = new ProviderRegistry({ defaultProvider: DEFAULT_CONFIG.defaultProvider });
    registry.register(createCodexProvider(DEFAULT_CONFIG.providers.codex));
    const jobManager = new JobManager({
      defaultWaitMs: DEFAULT_CONFIG.defaultWaitMs,
      maxWaitMs: DEFAULT_CONFIG.maxWaitMs,
    });
    const tools = createParleyTools({
      config: DEFAULT_CONFIG,
      registry,
      jobManager,
      env: {},
    });

    const normalized = {};
    for (const tool of tools) {
      normalized[tool.name] = {
        readOnlyHint: tool.annotations?.readOnlyHint ?? null,
        inputSchema: stripSchemaDescriptions(tool.inputSchema),
      };
    }

    const sharedProps = {
      async: { type: 'boolean' },
      diagnostics: { type: 'boolean' },
      model: { type: 'string' },
      profile: { type: 'string' },
      provider: { type: 'string' },
      reasoningEffort: { type: 'string' },
      waitMs: { maximum: 300000, minimum: 0, type: 'integer' },
    };

    assert.deepStrictEqual(Object.keys(normalized).sort(), [
      'parley_ask',
      'parley_edit_worktree',
      'parley_job_cancel',
      'parley_job_status',
      'parley_providers',
      'parley_resume',
      'parley_review',
    ]);

    assert.deepStrictEqual(normalized, {
      parley_providers: {
        readOnlyHint: true,
        inputSchema: {
          additionalProperties: false,
          properties: {},
          type: 'object',
        },
      },
      parley_ask: {
        readOnlyHint: true,
        inputSchema: {
          additionalProperties: false,
          properties: {
            ...sharedProps,
            cwd: { minLength: 1, type: 'string' },
            prompt: { minLength: 1, type: 'string' },
          },
          required: ['prompt', 'cwd'],
          type: 'object',
        },
      },
      parley_resume: {
        readOnlyHint: true,
        inputSchema: {
          additionalProperties: false,
          properties: {
            ...sharedProps,
            cwd: { minLength: 1, type: 'string' },
            prompt: { minLength: 1, type: 'string' },
            sessionId: { minLength: 1, type: 'string' },
          },
          required: ['sessionId', 'prompt', 'cwd'],
          type: 'object',
        },
      },
      parley_review: {
        readOnlyHint: true,
        inputSchema: {
          additionalProperties: false,
          properties: {
            ...sharedProps,
            cwd: { minLength: 1, type: 'string' },
            instructions: { minLength: 1, type: 'string' },
            scope: { enum: ['uncommitted', 'base', 'commit', 'custom'], type: 'string' },
            target: { minLength: 1, type: 'string' },
            title: { type: 'string' },
          },
          required: ['cwd'],
          type: 'object',
        },
      },
      parley_edit_worktree: {
        readOnlyHint: false,
        inputSchema: {
          additionalProperties: false,
          properties: {
            ...sharedProps,
            cwd: { minLength: 1, type: 'string' },
            freshWorktree: { type: 'boolean' },
            prompt: { minLength: 1, type: 'string' },
            sessionId: { minLength: 1, type: 'string' },
            worktreePath: { minLength: 1, type: 'string' },
          },
          required: ['prompt', 'cwd'],
          type: 'object',
        },
      },
      parley_job_status: {
        readOnlyHint: true,
        inputSchema: {
          additionalProperties: false,
          properties: {
            diagnostics: { type: 'boolean' },
            jobId: { minLength: 1, type: 'string' },
            jobIds: {
              items: { minLength: 1, type: 'string' },
              maxItems: 16,
              minItems: 1,
              type: 'array',
            },
            waitMs: { maximum: 300000, minimum: 0, type: 'integer' },
          },
          type: 'object',
        },
      },
      parley_job_cancel: {
        readOnlyHint: false,
        inputSchema: {
          additionalProperties: false,
          properties: {
            diagnostics: { type: 'boolean' },
            jobId: { minLength: 1, type: 'string' },
          },
          required: ['jobId'],
          type: 'object',
        },
      },
    });
  });

  it('replays legacy (2025-11-25) and modern (2026-07-28) MCP client requests while tolerating additive fields', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-contract-replay-'));
    try {
      const makeServerOptions = () => {
        const registry = new ProviderRegistry({ defaultProvider: 'stub' });
        registry.register(createContractStubProvider());
        return {
          config: { ...DEFAULT_CONFIG, defaultProvider: 'stub' },
          registry,
          depth: 0,
          checkGitRepo: async () => false,
          env: {},
          spawnFn: () => ({
            child: null,
            resolved: null,
            cancel: () => {},
            promise: Promise.resolve({
              exitCode: 0,
              signal: null,
              cancelled: false,
              stdout: JSON.stringify({ sessionId: 'sess-contract-1', response: 'Contract OK' }),
              stderr: '',
              stdoutTruncated: false,
              stderrTruncated: false,
              elapsedMs: 1,
              exitMs: 1,
              closeMs: 1,
            }),
          }),
        };
      };

      // 1. Legacy 2025-11-25 session replay
      const legacy = createInProcessClient(makeServerOptions());
      try {
        const init = await legacy.request('initialize', {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'legacy-contract-client', version: '0.1.0' },
        });
        assert.equal(init.result.protocolVersion, '2025-11-25');
        assert.equal(typeof init.result.serverInfo?.version, 'string');
        legacy.notify('notifications/initialized', {});

        const providersRes = await legacy.request('tools/call', {
          name: 'parley_providers',
          arguments: {},
        });
        assert.equal(providersRes.result.isError, false);
        const providersPayload = JSON.parse(providersRes.result.content[0].text);
        assert.equal(providersPayload.status, 'ok');
        assert.equal(providersPayload.defaultProvider, 'stub');
        assert.equal(providersPayload.delegationAllowed, true);
        assert.equal(typeof providersPayload.preferredRuntime, 'string');
        assert.equal(Object.prototype.hasOwnProperty.call(providersPayload, 'reportUsage'), false);
        assert.equal(Array.isArray(providersPayload.providers), true);
        assert.equal(providersPayload.providers[0].authStatus, 'authenticated');

        const askRes = await legacy.request('tools/call', {
          name: 'parley_ask',
          arguments: { cwd: tmpDir, prompt: 'Contract replay probe' },
        });
        assert.equal(askRes.result.isError, false);
        const parsedAsk = parseJobToolText(askRes.result.content[0].text);
        assert.equal(parsedAsk.status, 'completed');
        assert.equal(parsedAsk.provider, 'stub');
        assert.equal(parsedAsk.mode, 'read-only');
        assert.equal(parsedAsk.sessionId, 'sess-contract-1');
        assert.equal(parsedAsk.response, 'Contract OK');
        assert.equal(typeof parsedAsk.jobId, 'string');
        assert.deepEqual(parsedAsk.attribution, { expectedVendor: 'stub-vendor' });
        assert.equal(Object.prototype.hasOwnProperty.call(parsedAsk, 'usage'), false);

        const diagRes = await legacy.request('tools/call', {
          name: 'parley_job_status',
          arguments: { jobId: parsedAsk.jobId, waitMs: 0, diagnostics: true },
        });
        assert.equal(diagRes.result.isError, false);
        const parsedDiag = parseJobToolText(diagRes.result.content[0].text);
        assert.equal(Object.prototype.hasOwnProperty.call(parsedDiag, 'usage'), false);
        assert.deepEqual(parsedDiag.attribution, { expectedVendor: 'stub-vendor' });

        // Runtime-enforced XOR contract on parley_job_status (neither and both must fail cleanly)
        const xorNeither = await legacy.request('tools/call', {
          name: 'parley_job_status',
          arguments: {},
        });
        assert.equal(xorNeither.error?.code, -32602);
        const xorBoth = await legacy.request('tools/call', {
          name: 'parley_job_status',
          arguments: { jobId: parsedAsk.jobId, jobIds: [parsedAsk.jobId] },
        });
        assert.equal(xorBoth.error?.code, -32602);

        // Batch status replay: assert the documented wire delimiter literally so formatter and parser cannot drift together.
        const batchRes = await legacy.request('tools/call', {
          name: 'parley_job_status',
          arguments: { jobIds: [parsedAsk.jobId], waitMs: 0 },
        });
        assert.equal(batchRes.result.isError, false);
        const rawBatchText = batchRes.result.content[0].text;
        assert.ok(
          rawBatchText.includes('\n\n<!-- parley:job -->\n'),
          'Batch job wire payload must emit the documented literal <!-- parley:job --> delimiter',
        );
        const batchLines = rawBatchText.split('\n');
        const batchSummary = JSON.parse(batchLines[0]);
        assert.equal(batchSummary.total, 1);
        assert.equal(batchSummary.completed, 1);
        const parsedBatch = parseJobToolText(rawBatchText);
        assert.equal(parsedBatch.total, 1);
        assert.equal(parsedBatch.completed, 1);
        assert.equal(parsedBatch.jobs[0].jobId, parsedAsk.jobId);
        assert.equal(Object.prototype.hasOwnProperty.call(parsedBatch.jobs[0], 'usage'), false);
      } finally {
        legacy.close();
      }

      // 2. Modern 2026-07-28 stateless replay
      const modern = createInProcessClient(makeServerOptions());
      try {
        const meta = {
          [MCP_META_KEYS.PROTOCOL_VERSION]: '2026-07-28',
          [MCP_META_KEYS.CLIENT_INFO]: { name: 'modern-contract-client', version: '0.1.0' },
          [MCP_META_KEYS.CLIENT_CAPABILITIES]: {},
        };
        const discover = await modern.request('server/discover', { _meta: meta });
        assert.ok(discover.result.supportedVersions.includes('2026-07-28'));

        const askRes = await modern.request('tools/call', {
          _meta: meta,
          name: 'parley_ask',
          arguments: { cwd: tmpDir, prompt: 'Modern contract replay probe' },
        });
        assert.equal(askRes.result.isError, false);
        const parsedAsk = parseJobToolText(askRes.result.content[0].text);
        assert.equal(parsedAsk.status, 'completed');
        assert.equal(parsedAsk.response, 'Contract OK');
        assert.deepEqual(parsedAsk.attribution, { expectedVendor: 'stub-vendor' });
        assert.equal(Object.prototype.hasOwnProperty.call(parsedAsk, 'usage'), false);

        // In MCP 2026-07-28, tool input validation errors return result.isError=true rather than JSON-RPC -32602.
        const xorNeither = await modern.request('tools/call', {
          _meta: meta,
          name: 'parley_job_status',
          arguments: {},
        });
        assert.equal(xorNeither.result?.isError, true);
        assert.equal(JSON.parse(xorNeither.result.content[0].text).status, 'error');
        const xorBoth = await modern.request('tools/call', {
          _meta: meta,
          name: 'parley_job_status',
          arguments: { jobId: parsedAsk.jobId, jobIds: [parsedAsk.jobId] },
        });
        assert.equal(xorBoth.result?.isError, true);
        assert.equal(JSON.parse(xorBoth.result.content[0].text).status, 'error');
      } finally {
        modern.close();
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('preserves CLI subcommands, version output, and required parley doctor --json top-level keys', async () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));

    const versionOut = [];
    const versionCode = await runCli(['--version'], {
      log: (line) => versionOut.push(line),
      error: () => {},
    });
    assert.equal(versionCode, 0);
    assert.equal(versionOut[0], pkg.version);

    const helpOut = [];
    const helpCode = await runCli(['--help'], {
      log: (line) => helpOut.push(line),
      error: () => {},
    });
    assert.equal(helpCode, 0);
    const helpText = helpOut.join('\n');
    for (const cmd of ['setup', 'doctor', 'uninstall', 'mcp']) {
      assert.match(helpText, new RegExp(`\\b${cmd}\\b`), `parley --help must document "${cmd}"`);
    }

    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-doctor-contract-'));
    try {
      const homedir = path.join(tmpDir, 'home');
      const pluginsJsonPath = path.join(homedir, '.gemini', 'config', 'plugins.json');
      const cliRes = spawnSync(
        process.execPath,
        [path.join(REPO_ROOT, 'bin', 'parley.mjs'), 'doctor', '--json', '--plugins-json', pluginsJsonPath],
        {
          cwd: REPO_ROOT,
          env: {
            ...process.env,
            HOME: homedir,
            USERPROFILE: homedir,
            PARLEY_CONFIG: '',
            PARLEY_DEPTH: '0',
          },
          encoding: 'utf8',
          timeout: 30_000,
          windowsHide: true,
        },
      );
      assert.equal(cliRes.error, undefined);
      assert.equal(cliRes.status, 1, 'Unregistered doctor CLI must exit with code 1');
      const report = JSON.parse(cliRes.stdout);

      const requiredTopLevelKeys = [
        'ok',
        'verificationScope',
        'node',
        'registration',
        'mcpSmokeTest',
        'delegation',
        'config',
        'defaultProvider',
        'providers',
        'git',
        'antigravityPluginConfigured',
      ];
      for (const key of requiredTopLevelKeys) {
        assert.ok(
          Object.prototype.hasOwnProperty.call(report, key),
          `parley doctor --json stdout must preserve top-level key "${key}"`,
        );
      }
      assert.equal(typeof report.ok, 'boolean');
      assert.equal(report.registration.status, 'uninstalled');
      assert.equal(typeof report.mcpSmokeTest.ok, 'boolean');
      assert.equal(Array.isArray(report.providers), true);
      if (report.config) {
        assert.equal(Object.prototype.hasOwnProperty.call(report.config, 'reportUsage'), false);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

describe('Synthetic multi-provider session, isolation, and capability contracts', () => {
  function createMultiProviderHarness() {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-multi-provider-contract-'));
    const capturedInvocations = [];
    const counters = {
      spawn: 0,
      gitCheck: 0,
      wtCreate: 0,
      wtValidate: 0,
      wtRollback: 0,
      builder: 0,
    };
    const activeProcs = [];
    let throwInCaseFoldingNorm = true;
    let wtSeq = 1;
    let nextSpawnMode = 'hold';
    let holdNextGitCheck = false;
    let onGitCheckBarrier = null;
    let releaseGitCheck = null;
    let holdNextWtValidate = false;
    let onWtValidateBarrier = null;
    let releaseWtValidate = null;
    let holdNextWtCreate = false;
    let onWtCreateBarrier = null;
    let releaseWtCreate = null;

    const makeStreamingProvider = (id, { normalizeSessionId, capabilities } = {}) => {
      const caps = {
        ask: true,
        resume: true,
        review: true,
        worktreeEdit: true,
        worktreeResume: true,
        ...(capabilities ?? {}),
      };
      const adapter = {
        id,
        displayName: `Synthetic ${id}`,
        defaultVendor: `vendor-${id}`,
        capabilities: caps,
        async detect() {
          return {
            available: true,
            version: `${id} 1.0.0`,
            resolvedCommand: id,
            authStatus: 'authenticated',
            authDetail: 'Authenticated.',
            authHint: null,
            error: null,
          };
        },
        parseOutput(stdout, stderr, exitCode) {
          if (stdout === '__PARSE_THROW__') {
            throw new Error('simulated parser failure');
          }
          const data = JSON.parse(stdout);
          return {
            ok: exitCode === 0,
            sessionId: data.sessionId,
            response: data.response,
            warnings: [],
            error: exitCode === 0 ? null : stderr || 'failed',
            stats: { turnCompleted: exitCode === 0 },
          };
        },
        extractEventSummary(line) {
          const parsed = JSON.parse(line);
          if (parsed.type === 'session') {
            return { sessionId: parsed.sessionId, eventType: 'session', isTerminal: false };
          }
          return { eventType: parsed.type ?? 'unknown', isTerminal: false };
        },
      };
      if (normalizeSessionId !== undefined) {
        adapter.normalizeSessionId = normalizeSessionId;
      }
      if (caps.ask) {
        adapter.buildAskInvocation = (opts) => {
          counters.builder += 1;
          capturedInvocations.push({ provider: id, op: 'ask', opts });
          return { command: id, args: ['ask'], cwd: opts.cwd, stdinText: opts.prompt, mode: 'read-only' };
        };
      }
      if (caps.resume) {
        adapter.buildResumeInvocation = (opts) => {
          counters.builder += 1;
          capturedInvocations.push({ provider: id, op: 'resume', opts });
          return {
            command: id,
            args: ['resume', opts.sessionId],
            cwd: opts.cwd,
            stdinText: opts.prompt,
            mode: 'read-only',
          };
        };
      }
      if (caps.review) {
        adapter.buildReviewInvocation = (opts) => {
          counters.builder += 1;
          capturedInvocations.push({ provider: id, op: 'review', opts });
          return {
            command: id,
            args: ['review'],
            cwd: opts.cwd,
            stdinText: opts.instructions ?? null,
            mode: 'read-only',
          };
        };
      }
      if (caps.worktreeEdit) {
        adapter.buildWorktreeEditInvocation = (opts) => {
          counters.builder += 1;
          capturedInvocations.push({ provider: id, op: 'edit', opts });
          return {
            command: id,
            args: ['edit'],
            cwd: opts.cwd,
            stdinText: opts.prompt,
            mode: 'workspace-write',
          };
        };
      }
      if (caps.worktreeResume) {
        adapter.buildWorktreeResumeInvocation = (opts) => {
          counters.builder += 1;
          capturedInvocations.push({ provider: id, op: 'edit-resume', opts });
          return {
            command: id,
            args: ['edit-resume', opts.sessionId],
            cwd: opts.cwd,
            stdinText: opts.prompt,
            mode: 'workspace-write',
          };
        };
      }
      return adapter;
    };

    const codexAdapter = createCodexProvider();
    const registry = new ProviderRegistry({ defaultProvider: 'alpha' });
    registry.register(makeStreamingProvider('alpha'));
    registry.register(makeStreamingProvider('beta'));
    registry.register(makeStreamingProvider('a:b'));
    registry.register(makeStreamingProvider('a'));
    registry.register(codexAdapter);
    registry.register(
      makeStreamingProvider('norm-throw', {
        normalizeSessionId: () => {
          throw new Error('normalizer boom');
        },
      }),
    );
    registry.register(
      makeStreamingProvider('norm-flaky-fold', {
        normalizeSessionId: (sid) => {
          if (throwInCaseFoldingNorm) {
            throw new Error('transient normalizer boom');
          }
          return sid.trim().toLowerCase();
        },
      }),
    );
    registry.register(
      makeStreamingProvider('norm-empty', {
        normalizeSessionId: () => '   ',
      }),
    );
    registry.register(
      makeStreamingProvider('norm-nonstring', {
        normalizeSessionId: () => 42,
      }),
    );
    registry.register(
      makeStreamingProvider('no-ops', {
        capabilities: {
          ask: false,
          resume: false,
          review: false,
          worktreeEdit: false,
          worktreeResume: false,
        },
      }),
    );
    registry.register(
      makeStreamingProvider('wt-edit-only', {
        capabilities: {
          ask: true,
          resume: true,
          review: false,
          worktreeEdit: true,
          worktreeResume: false,
        },
      }),
    );
    registry.register(
      makeStreamingProvider('wt-resume-only', {
        capabilities: {
          ask: true,
          resume: true,
          review: false,
          worktreeEdit: false,
          worktreeResume: true,
        },
      }),
    );

    const sharedWorktreePath = path.resolve(path.join(tmpDir, 'wt_000000000001'));
    const spawnedArgs = [];
    const client = createInProcessClient({
      config: { ...DEFAULT_CONFIG, defaultProvider: 'alpha' },
      registry,
      depth: 0,
      checkGitRepo: async () => {
        counters.gitCheck += 1;
        if (holdNextGitCheck) {
          holdNextGitCheck = false;
          await new Promise((resolve) => {
            releaseGitCheck = resolve;
            onGitCheckBarrier?.();
          });
        }
        return true;
      },
      worktreeOps: {
        createManagedWorktree: async () => {
          counters.wtCreate += 1;
          wtSeq += 1;
          const wtPath = path.resolve(path.join(tmpDir, `wt_${String(wtSeq).padStart(12, '0')}`));
          if (holdNextWtCreate) {
            holdNextWtCreate = false;
            await new Promise((resolve) => {
              releaseWtCreate = resolve;
              onWtCreateBarrier?.();
            });
          }
          return {
            worktreePath: wtPath,
            baseCommit: 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
            warnings: [],
            removePreSpawnWorktree: async () => {
              counters.wtRollback += 1;
              return { removed: true, warning: null };
            },
          };
        },
        assertValidManagedWorktree: async ({ worktreePath }) => {
          counters.wtValidate += 1;
          if (holdNextWtValidate) {
            holdNextWtValidate = false;
            await new Promise((resolve) => {
              releaseWtValidate = resolve;
              onWtValidateBarrier?.();
            });
          }
          return {
            worktreePath: path.resolve(worktreePath),
            headCommit: 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
          };
        },
      },
      spawnFn: ({ command, args, onStdoutLine }) => {
        counters.spawn += 1;
        spawnedArgs.push({ command, args });
        const mode = nextSpawnMode;
        nextSpawnMode = 'hold';
        if (mode === 'spawn-error') {
          return {
            child: null,
            resolved: null,
            cancel: () => {},
            promise: Promise.resolve({
              exitCode: null,
              signal: null,
              cancelled: false,
              spawnFailed: true,
              error: new Error('ENOENT synthetic spawn'),
              stdout: '',
              stderr: '',
            }),
          };
        }
        if (mode === 'parse-throw') {
          return {
            child: null,
            resolved: null,
            cancel: () => {},
            promise: Promise.resolve({
              exitCode: 0,
              signal: null,
              cancelled: false,
              stdout: '__PARSE_THROW__',
              stderr: '',
            }),
          };
        }
        let resolveProc;
        let settled = false;
        const promise = new Promise((resolve) => {
          resolveProc = resolve;
        });
        const ctrl = {
          command,
          args,
          emitSession(sid) {
            if (command === 'codex') {
              onStdoutLine?.(JSON.stringify({ type: 'thread.started', thread_id: sid }));
            } else {
              onStdoutLine?.(JSON.stringify({ type: 'session', sessionId: sid }));
            }
          },
          finish(sid, text = 'ok') {
            if (settled) return;
            settled = true;
            if (command === 'codex') {
              onStdoutLine?.(JSON.stringify({ type: 'thread.started', thread_id: sid }));
              onStdoutLine?.(
                JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text } }),
              );
              onStdoutLine?.(JSON.stringify({ type: 'turn.completed' }));
              resolveProc({ exitCode: 0, signal: null, cancelled: false, stdout: '', stderr: '' });
            } else {
              resolveProc({
                exitCode: 0,
                signal: null,
                cancelled: false,
                stdout: JSON.stringify({ sessionId: sid, response: text }),
                stderr: '',
              });
            }
          },
        };
        activeProcs.push(ctrl);
        return {
          child: null,
          resolved: null,
          cancel: () => {
            if (settled) return;
            settled = true;
            resolveProc({ exitCode: null, signal: 'SIGTERM', cancelled: true, stdout: '', stderr: '' });
          },
          promise,
        };
      },
    });

    return {
      tmpDir,
      sharedWorktreePath,
      client,
      counters,
      activeProcs,
      capturedInvocations,
      spawnedArgs,
      makeStreamingProvider,
      setNextSpawnMode(mode) {
        nextSpawnMode = mode;
      },
      setThrowInCaseFoldingNorm(val) {
        throwInCaseFoldingNorm = val;
      },
      armGitCheckBarrier() {
        holdNextGitCheck = true;
        const entered = new Promise((resolve) => {
          onGitCheckBarrier = resolve;
        });
        return {
          entered,
          release: () => releaseGitCheck?.(),
        };
      },
      armWtValidateBarrier() {
        holdNextWtValidate = true;
        const entered = new Promise((resolve) => {
          onWtValidateBarrier = resolve;
        });
        return {
          entered,
          release: () => releaseWtValidate?.(),
        };
      },
      armWtCreateBarrier() {
        holdNextWtCreate = true;
        const entered = new Promise((resolve) => {
          onWtCreateBarrier = resolve;
        });
        return {
          entered,
          release: () => releaseWtCreate?.(),
        };
      },
      async init() {
        await client.request('initialize', {
          protocolVersion: '2025-11-25',
          capabilities: {},
          clientInfo: { name: 'multi-provider-contract', version: '0.1.0' },
        });
        client.notify('notifications/initialized', {});
      },
      cleanup() {
        client.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      },
    };
  }

  it('rejects unsupported capabilities and invalid normalizers before spawn, git check, worktree allocation, or builder calls', async () => {
    const h = createMultiProviderHarness();
    try {
      assert.throws(
        () =>
          assertProviderAdapter(
            h.makeStreamingProvider('bad-norm-type', { normalizeSessionId: 'not-a-fn' }),
          ),
        /`normalizeSessionId` must be a function/,
      );
      await h.init();

      const unsupportedCalls = [
        { name: 'parley_ask', arguments: { provider: 'no-ops', cwd: h.tmpDir, prompt: 'Hi' } },
        { name: 'parley_resume', arguments: { provider: 'no-ops', cwd: h.tmpDir, sessionId: 's1', prompt: 'Hi' } },
        { name: 'parley_review', arguments: { provider: 'no-ops', cwd: h.tmpDir } },
        { name: 'parley_edit_worktree', arguments: { provider: 'no-ops', cwd: h.tmpDir, prompt: 'Edit' } },
        {
          name: 'parley_edit_worktree',
          arguments: { provider: 'wt-resume-only', cwd: h.tmpDir, prompt: 'Form 1 unsupported' },
        },
        {
          name: 'parley_edit_worktree',
          arguments: {
            provider: 'wt-edit-only',
            cwd: h.tmpDir,
            sessionId: 's1',
            worktreePath: h.sharedWorktreePath,
            prompt: 'Form 2 unsupported',
          },
        },
        {
          name: 'parley_edit_worktree',
          arguments: {
            provider: 'wt-edit-only',
            cwd: h.tmpDir,
            sessionId: 's1',
            freshWorktree: true,
            prompt: 'Form 3 unsupported',
          },
        },
      ];
      for (const call of unsupportedCalls) {
        const res = await h.client.request('tools/call', call);
        assert.equal(res.result.isError, true, `Expected ${call.name} (${call.arguments.provider}) to fail`);
        assert.match(res.result.content[0].text, /does not support/);
      }

      for (const badProvider of ['norm-throw', 'norm-empty', 'norm-nonstring']) {
        const res = await h.client.request('tools/call', {
          name: 'parley_resume',
          arguments: { provider: badProvider, cwd: h.tmpDir, sessionId: 'Sess-1', prompt: 'hi' },
        });
        assert.equal(res.result.isError, true, `Expected ${badProvider} to fail closed`);
      }

      assert.equal(h.counters.spawn, 0);
      assert.equal(h.counters.gitCheck, 0);
      assert.equal(h.counters.wtCreate, 0);
      assert.equal(h.counters.wtValidate, 0);
      assert.equal(h.counters.builder, 0);
    } finally {
      h.cleanup();
    }
  });

  it('enforces case-sensitive defaults, cross-provider isolation, delimiter safety, and Codex UUID case-folding with original casing preserved in CLI args', async () => {
    const h = createMultiProviderHarness();
    try {
      await h.init();

      // Case-sensitive provider: Sess-Case and sess-case run concurrently; duplicate Sess-Case blocked.
      const rUpper = parseJobToolText(
        (
          await h.client.request('tools/call', {
            name: 'parley_resume',
            arguments: { provider: 'alpha', cwd: h.tmpDir, sessionId: 'Sess-Case', prompt: 'Upper', async: true },
          })
        ).result.content[0].text,
      );
      assert.equal(rUpper.status, 'running');
      assert.equal(h.capturedInvocations.at(-1).opts.sessionId, 'Sess-Case');

      const rLower = parseJobToolText(
        (
          await h.client.request('tools/call', {
            name: 'parley_resume',
            arguments: { provider: 'alpha', cwd: h.tmpDir, sessionId: 'sess-case', prompt: 'Lower', async: true },
          })
        ).result.content[0].text,
      );
      assert.equal(rLower.status, 'running');
      assert.equal(h.capturedInvocations.at(-1).opts.sessionId, 'sess-case');

      const rOverlap = await h.client.request('tools/call', {
        name: 'parley_resume',
        arguments: { provider: 'alpha', cwd: h.tmpDir, sessionId: 'Sess-Case', prompt: 'Overlap' },
      });
      assert.equal(rOverlap.result.isError, true);
      assert.match(rOverlap.result.content[0].text, /already has an active turn/);

      // Identical sessionId on a different provider runs concurrently.
      const rBeta = parseJobToolText(
        (
          await h.client.request('tools/call', {
            name: 'parley_resume',
            arguments: { provider: 'beta', cwd: h.tmpDir, sessionId: 'Sess-Case', prompt: 'Beta', async: true },
          })
        ).result.content[0].text,
      );
      assert.equal(rBeta.status, 'running');

      // Delimiter-containing IDs (`a:b` + `c` vs `a` + `b:c`) never collide.
      const delim1 = parseJobToolText(
        (
          await h.client.request('tools/call', {
            name: 'parley_resume',
            arguments: { provider: 'a:b', cwd: h.tmpDir, sessionId: 'c', prompt: 'D1', async: true },
          })
        ).result.content[0].text,
      );
      const delim2 = parseJobToolText(
        (
          await h.client.request('tools/call', {
            name: 'parley_resume',
            arguments: { provider: 'a', cwd: h.tmpDir, sessionId: 'b:c', prompt: 'D2', async: true },
          })
        ).result.content[0].text,
      );
      assert.equal(delim1.status, 'running');
      assert.equal(delim2.status, 'running');

      for (const proc of h.activeProcs.splice(0)) {
        proc.finish('done-id', 'ok');
      }
      await h.client.request('tools/call', {
        name: 'parley_job_status',
        arguments: {
          jobIds: [rUpper.jobId, rLower.jobId, rBeta.jobId, delim1.jobId, delim2.jobId],
          waitMs: 500,
        },
      });

      // Codex adapter: uppercase emitted synthetic UUID blocks lowercase resume, Form 2, and Form 3 before worktree ops.
      const upperUuid = 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE';
      const lowerUuid = upperUuid.toLowerCase();
      const codexAsk = parseJobToolText(
        (
          await h.client.request('tools/call', {
            name: 'parley_ask',
            arguments: { provider: 'codex', cwd: h.tmpDir, prompt: 'Codex ask', async: true },
          })
        ).result.content[0].text,
      );
      h.activeProcs.at(-1).emitSession(upperUuid);

      const codexRoOverlap = await h.client.request('tools/call', {
        name: 'parley_resume',
        arguments: { provider: 'codex', cwd: h.tmpDir, sessionId: lowerUuid, prompt: 'RO overlap' },
      });
      assert.equal(codexRoOverlap.result.isError, true);
      assert.match(codexRoOverlap.result.content[0].text, /already has an active turn/);

      const codexForm2Overlap = await h.client.request('tools/call', {
        name: 'parley_edit_worktree',
        arguments: {
          provider: 'codex',
          cwd: h.tmpDir,
          sessionId: lowerUuid,
          worktreePath: h.sharedWorktreePath,
          prompt: 'Form 2 overlap',
        },
      });
      assert.equal(codexForm2Overlap.result.isError, true);
      assert.match(codexForm2Overlap.result.content[0].text, /already has an active turn/);

      const codexForm3Overlap = await h.client.request('tools/call', {
        name: 'parley_edit_worktree',
        arguments: {
          provider: 'codex',
          cwd: h.tmpDir,
          sessionId: lowerUuid,
          freshWorktree: true,
          prompt: 'Form 3 overlap',
        },
      });
      assert.equal(codexForm3Overlap.result.isError, true);
      assert.match(codexForm3Overlap.result.content[0].text, /already has an active turn/);
      assert.equal(h.counters.wtCreate, 0);
      assert.equal(h.counters.wtValidate, 0);

      h.activeProcs.pop().finish(upperUuid, 'codex-done');
      await h.client.request('tools/call', {
        name: 'parley_job_status',
        arguments: { jobId: codexAsk.jobId, waitMs: 500 },
      });

      // Verify original uppercase UUID reaches Codex CLI args unchanged while still blocking lowercase overlap.
      const codexUpperResume = parseJobToolText(
        (
          await h.client.request('tools/call', {
            name: 'parley_resume',
            arguments: { provider: 'codex', cwd: h.tmpDir, sessionId: upperUuid, prompt: 'Upper resume', async: true },
          })
        ).result.content[0].text,
      );
      assert.equal(codexUpperResume.status, 'running');
      assert.ok(h.spawnedArgs.at(-1).args.includes(upperUuid), 'Original uppercase UUID must reach Codex CLI args');
      const blockedLower = await h.client.request('tools/call', {
        name: 'parley_resume',
        arguments: { provider: 'codex', cwd: h.tmpDir, sessionId: lowerUuid, prompt: 'Lower blocked' },
      });
      assert.equal(blockedLower.result.isError, true);
      assert.match(blockedLower.result.content[0].text, /already has an active turn/);
      h.activeProcs.pop().finish(upperUuid, 'done');
      await h.client.request('tools/call', {
        name: 'parley_job_status',
        arguments: { jobId: codexUpperResume.jobId, waitMs: 500 },
      });
    } finally {
      h.cleanup();
    }
  });

  it('preserves multi-owner emitted reservations across both completion orders and fails closed on throwing normalizer recovery', async () => {
    const h = createMultiProviderHarness();
    try {
      await h.init();

      // Order 1: Job A emits Session-A, Job B emits Session-A, Job A completes FIRST -> Session-A MUST stay locked while Job B runs!
      const jobA = parseJobToolText(
        (
          await h.client.request('tools/call', {
            name: 'parley_ask',
            arguments: { provider: 'alpha', cwd: h.tmpDir, prompt: 'Job A', async: true },
          })
        ).result.content[0].text,
      );
      const procA = h.activeProcs.pop();
      procA.emitSession('Session-Shared');

      const jobB = parseJobToolText(
        (
          await h.client.request('tools/call', {
            name: 'parley_ask',
            arguments: { provider: 'alpha', cwd: h.tmpDir, prompt: 'Job B', async: true },
          })
        ).result.content[0].text,
      );
      const procB = h.activeProcs.pop();
      procB.emitSession('Session-Shared');

      procA.finish('Session-Shared', 'A-done');
      await h.client.request('tools/call', {
        name: 'parley_job_status',
        arguments: { jobId: jobA.jobId, waitMs: 500 },
      });

      const blockedWhileBRuns = await h.client.request('tools/call', {
        name: 'parley_resume',
        arguments: { provider: 'alpha', cwd: h.tmpDir, sessionId: 'Session-Shared', prompt: 'Blocked C' },
      });
      assert.equal(blockedWhileBRuns.result.isError, true);
      assert.match(blockedWhileBRuns.result.content[0].text, /already has an active turn/);

      procB.finish('Session-Shared', 'B-done');
      await h.client.request('tools/call', {
        name: 'parley_job_status',
        arguments: { jobId: jobB.jobId, waitMs: 500 },
      });

      // Order 2: Job D emits, Job E emits, Job E completes FIRST -> Session MUST stay locked while Job D runs!
      const jobD = parseJobToolText(
        (
          await h.client.request('tools/call', {
            name: 'parley_ask',
            arguments: { provider: 'alpha', cwd: h.tmpDir, prompt: 'Job D', async: true },
          })
        ).result.content[0].text,
      );
      const procD = h.activeProcs.pop();
      procD.emitSession('Session-Shared');

      const jobE = parseJobToolText(
        (
          await h.client.request('tools/call', {
            name: 'parley_ask',
            arguments: { provider: 'alpha', cwd: h.tmpDir, prompt: 'Job E', async: true },
          })
        ).result.content[0].text,
      );
      const procE = h.activeProcs.pop();
      procE.emitSession('Session-Shared');

      procE.finish('Session-Shared', 'E-done');
      await h.client.request('tools/call', {
        name: 'parley_job_status',
        arguments: { jobId: jobE.jobId, waitMs: 500 },
      });

      const blockedWhileDRuns = await h.client.request('tools/call', {
        name: 'parley_resume',
        arguments: { provider: 'alpha', cwd: h.tmpDir, sessionId: 'Session-Shared', prompt: 'Blocked F' },
      });
      assert.equal(blockedWhileDRuns.result.isError, true);
      assert.match(blockedWhileDRuns.result.content[0].text, /already has an active turn/);

      procD.finish('Session-Shared', 'D-done');
      await h.client.request('tools/call', {
        name: 'parley_job_status',
        arguments: { jobId: jobD.jobId, waitMs: 500 },
      });

      // Non-identity normalizer failure & recovery (I2):
      // Normalizer throws when emitting `Session-Fold`, then recovers to lowercase (`session-fold`).
      // Concurrent resume on `Session-Fold` MUST stay blocked until the emitting turn completes!
      h.setThrowInCaseFoldingNorm(true);
      const foldJob = parseJobToolText(
        (
          await h.client.request('tools/call', {
            name: 'parley_ask',
            arguments: { provider: 'norm-flaky-fold', cwd: h.tmpDir, prompt: 'Fold emit', async: true },
          })
        ).result.content[0].text,
      );
      const foldProc = h.activeProcs.pop();
      foldProc.emitSession('Session-Fold');

      h.setThrowInCaseFoldingNorm(false);
      const blockedFoldResume = await h.client.request('tools/call', {
        name: 'parley_resume',
        arguments: {
          provider: 'norm-flaky-fold',
          cwd: h.tmpDir,
          sessionId: 'Session-Fold',
          prompt: 'Should fail closed while unresolved turn active',
        },
      });
      assert.equal(blockedFoldResume.result.isError, true);
      assert.match(blockedFoldResume.result.content[0].text, /unresolved session ID/);

      foldProc.finish('Session-Fold', 'fold-done');
      await h.client.request('tools/call', {
        name: 'parley_job_status',
        arguments: { jobId: foldJob.jobId, waitMs: 500 },
      });

      // Once the unresolved turn finishes, resuming succeeds cleanly.
      const allowedFoldResume = parseJobToolText(
        (
          await h.client.request('tools/call', {
            name: 'parley_resume',
            arguments: {
              provider: 'norm-flaky-fold',
              cwd: h.tmpDir,
              sessionId: 'Session-Fold',
              prompt: 'Allowed after release',
              async: true,
            },
          })
        ).result.content[0].text,
      );
      assert.equal(allowedFoldResume.status, 'running');
      h.activeProcs.pop().finish('Session-Fold', 'done');
      await h.client.request('tools/call', {
        name: 'parley_job_status',
        arguments: { jobId: allowedFoldResume.jobId, waitMs: 500 },
      });
    } finally {
      h.cleanup();
    }
  });

  it('enforces cross-provider worktree mutual exclusion and releases locks after cancellation, spawn failure, and parser failure', async () => {
    const h = createMultiProviderHarness();
    try {
      await h.init();

      // Same worktree across different providers remains mutually exclusive.
      const alphaWt = parseJobToolText(
        (
          await h.client.request('tools/call', {
            name: 'parley_edit_worktree',
            arguments: {
              provider: 'alpha',
              cwd: h.tmpDir,
              sessionId: 'wt-sess-alpha',
              worktreePath: h.sharedWorktreePath,
              prompt: 'Alpha edit',
              async: true,
            },
          })
        ).result.content[0].text,
      );
      assert.equal(alphaWt.status, 'running');

      const betaSameWt = await h.client.request('tools/call', {
        name: 'parley_edit_worktree',
        arguments: {
          provider: 'beta',
          cwd: h.tmpDir,
          sessionId: 'wt-sess-beta',
          worktreePath: h.sharedWorktreePath,
          prompt: 'Beta same wt',
        },
      });
      assert.equal(betaSameWt.result.isError, true);
      assert.match(betaSameWt.result.content[0].text, /already has an active edit turn/);

      // Cancel alphaWt and prove BOTH the worktree AND session locks are released for reuse.
      await h.client.request('tools/call', {
        name: 'parley_job_cancel',
        arguments: { jobId: alphaWt.jobId },
      });
      h.activeProcs.pop();

      const betaAfterCancel = parseJobToolText(
        (
          await h.client.request('tools/call', {
            name: 'parley_edit_worktree',
            arguments: {
              provider: 'beta',
              cwd: h.tmpDir,
              sessionId: 'wt-sess-beta',
              worktreePath: h.sharedWorktreePath,
              prompt: 'Beta reuse after cancel',
              async: true,
            },
          })
        ).result.content[0].text,
      );
      assert.equal(betaAfterCancel.status, 'running');
      const alphaSessionReuse = parseJobToolText(
        (
          await h.client.request('tools/call', {
            name: 'parley_resume',
            arguments: {
              provider: 'alpha',
              cwd: h.tmpDir,
              sessionId: 'wt-sess-alpha',
              prompt: 'Alpha session reuse after cancel',
              async: true,
            },
          })
        ).result.content[0].text,
      );
      assert.equal(alphaSessionReuse.status, 'running');

      for (const proc of h.activeProcs.splice(0)) {
        proc.finish('done', 'ok');
      }
      await h.client.request('tools/call', {
        name: 'parley_job_status',
        arguments: { jobIds: [betaAfterCancel.jobId, alphaSessionReuse.jobId], waitMs: 500 },
      });

      // Spawn failure and parser failure surface their real errors and release session reservations.
      h.setNextSpawnMode('spawn-error');
      const spawnFail = await h.client.request('tools/call', {
        name: 'parley_resume',
        arguments: { provider: 'alpha', cwd: h.tmpDir, sessionId: 'sess-recover', prompt: 'Fail spawn' },
      });
      assert.equal(spawnFail.result.isError, true);
      assert.match(spawnFail.result.content[0].text, /ENOENT synthetic spawn/);

      h.setNextSpawnMode('parse-throw');
      const parseFail = await h.client.request('tools/call', {
        name: 'parley_resume',
        arguments: { provider: 'alpha', cwd: h.tmpDir, sessionId: 'sess-recover', prompt: 'Fail parse' },
      });
      assert.equal(parseFail.result.isError, true);
      assert.match(parseFail.result.content[0].text, /simulated parser failure/);

      const afterFailures = parseJobToolText(
        (
          await h.client.request('tools/call', {
            name: 'parley_resume',
            arguments: {
              provider: 'alpha',
              cwd: h.tmpDir,
              sessionId: 'sess-recover',
              prompt: 'Recover cleanly',
              async: true,
            },
          })
        ).result.content[0].text,
      );
      assert.equal(afterFailures.status, 'running');
      h.activeProcs.pop().finish('sess-recover', 'recovered');
      await h.client.request('tools/call', {
        name: 'parley_job_status',
        arguments: { jobId: afterFailures.jobId, waitMs: 500 },
      });
    } finally {
      h.cleanup();
    }
  });

  it('revalidates session ownership after async preparation across resume, Form 2, Form 3, and unresolved normalization races', async () => {
    const h = createMultiProviderHarness();
    try {
      await h.init();

      // 1. parley_resume contested mid-checkGitRepo by an already-running ask emitting the same session ID.
      const ask1 = parseJobToolText(
        (
          await h.client.request('tools/call', {
            name: 'parley_ask',
            arguments: { provider: 'alpha', cwd: h.tmpDir, prompt: 'Ask 1', async: true },
          })
        ).result.content[0].text,
      );
      const ask1Proc = h.activeProcs.pop();
      const spawnsBefore = h.counters.spawn;

      const gitBarrier1 = h.armGitCheckBarrier();
      const resumePending = h.client.request('tools/call', {
        name: 'parley_resume',
        arguments: { provider: 'alpha', cwd: h.tmpDir, sessionId: 'Race-Sess', prompt: 'Mid-prep resume' },
      });
      await gitBarrier1.entered;
      ask1Proc.emitSession('Race-Sess');
      gitBarrier1.release();
      const resumeRes = await resumePending;
      assert.equal(resumeRes.result.isError, true);
      assert.match(resumeRes.result.content[0].text, /already has an active turn/);
      assert.equal(h.counters.spawn, spawnsBefore, 'Contested parley_resume must not spawn');

      // 2. parley_edit_worktree Form 2 contested mid-assertValidManagedWorktree (no spawn, no rollback of existing wt).
      const ask2 = parseJobToolText(
        (
          await h.client.request('tools/call', {
            name: 'parley_ask',
            arguments: { provider: 'alpha', cwd: h.tmpDir, prompt: 'Ask 2', async: true },
          })
        ).result.content[0].text,
      );
      const ask2Proc = h.activeProcs.pop();
      const spawnsBeforeForm2 = h.counters.spawn;

      const wtValBarrier = h.armWtValidateBarrier();
      const form2Pending = h.client.request('tools/call', {
        name: 'parley_edit_worktree',
        arguments: {
          provider: 'alpha',
          cwd: h.tmpDir,
          sessionId: 'Race-Form2',
          worktreePath: h.sharedWorktreePath,
          prompt: 'Mid-prep Form 2',
        },
      });
      await wtValBarrier.entered;
      ask2Proc.emitSession('Race-Form2');
      wtValBarrier.release();
      const form2Res = await form2Pending;
      assert.equal(form2Res.result.isError, true);
      assert.match(form2Res.result.content[0].text, /already has an active turn/);
      assert.equal(h.counters.spawn, spawnsBeforeForm2, 'Contested Form 2 must not spawn');
      assert.equal(h.counters.wtRollback, 0, 'Contested Form 2 must preserve existing worktree');

      // 3. parley_edit_worktree Form 3 contested mid-createManagedWorktree (rolls back newly created wt, zero spawn).
      const ask3 = parseJobToolText(
        (
          await h.client.request('tools/call', {
            name: 'parley_ask',
            arguments: { provider: 'alpha', cwd: h.tmpDir, prompt: 'Ask 3', async: true },
          })
        ).result.content[0].text,
      );
      const ask3Proc = h.activeProcs.pop();
      const spawnsBeforeForm3 = h.counters.spawn;

      const wtCreateBarrier = h.armWtCreateBarrier();
      const form3Pending = h.client.request('tools/call', {
        name: 'parley_edit_worktree',
        arguments: {
          provider: 'alpha',
          cwd: h.tmpDir,
          sessionId: 'Race-Form3',
          freshWorktree: true,
          prompt: 'Mid-prep Form 3',
        },
      });
      await wtCreateBarrier.entered;
      ask3Proc.emitSession('Race-Form3');
      wtCreateBarrier.release();
      const form3Res = await form3Pending;
      assert.equal(form3Res.result.isError, true);
      assert.match(form3Res.result.content[0].text, /already has an active turn/);
      assert.equal(h.counters.spawn, spawnsBeforeForm3, 'Contested Form 3 must not spawn');
      assert.equal(h.counters.wtRollback, 1, 'Contested Form 3 must roll back newly created worktree');

      // 4. parley_resume contested mid-checkGitRepo by an emitted session with a throwing normalizer.
      h.setThrowInCaseFoldingNorm(false);
      const ask4 = parseJobToolText(
        (
          await h.client.request('tools/call', {
            name: 'parley_ask',
            arguments: { provider: 'norm-flaky-fold', cwd: h.tmpDir, prompt: 'Ask 4', async: true },
          })
        ).result.content[0].text,
      );
      const ask4Proc = h.activeProcs.pop();
      const spawnsBeforeUnresolved = h.counters.spawn;

      const gitBarrier4 = h.armGitCheckBarrier();
      const unresolvedPending = h.client.request('tools/call', {
        name: 'parley_resume',
        arguments: {
          provider: 'norm-flaky-fold',
          cwd: h.tmpDir,
          sessionId: 'Race-Unresolved',
          prompt: 'Mid-prep unresolved race',
        },
      });
      await gitBarrier4.entered;
      h.setThrowInCaseFoldingNorm(true);
      ask4Proc.emitSession('Race-Unresolved');
      h.setThrowInCaseFoldingNorm(false);
      gitBarrier4.release();
      const unresolvedRes = await unresolvedPending;
      assert.equal(unresolvedRes.result.isError, true);
      assert.match(unresolvedRes.result.content[0].text, /unresolved session ID/);
      assert.equal(h.counters.spawn, spawnsBeforeUnresolved, 'Unresolved race must not spawn');

      // Finish all running ask jobs cleanly.
      ask1Proc.finish('Race-Sess', 'done-1');
      ask2Proc.finish('Race-Form2', 'done-2');
      ask3Proc.finish('Race-Form3', 'done-3');
      ask4Proc.finish('Race-Unresolved', 'done-4');
      await h.client.request('tools/call', {
        name: 'parley_job_status',
        arguments: { jobIds: [ask1.jobId, ask2.jobId, ask3.jobId, ask4.jobId], waitMs: 500 },
      });
    } finally {
      h.cleanup();
    }
  });
});

function createContinuityProvider({ resumeReadOnly = true } = {}) {
  const stub = createContractStubProvider();
  const operation = (semantics, enforcedReadOnly, resumable = true) => ({
    supported: true,
    enforcedReadOnly,
    identity: {
      semantics, comparison: 'exact', requireConfirmation: resumable, resumable,
      evidenceEvents: ['session'],
    },
  });
  const classifyFailureLine = (line) =>
    line.includes('writer already active') ? 'vendor_active_writer' : classifyCommonFailureLine(line);
  return {
    ...stub,
    id: 'authoritative',
    operations: {
      ask: operation('creates', true),
      resume: operation('continues', resumeReadOnly),
      review: operation('ephemeral', true, false),
      worktreeEdit: operation('creates', false),
      worktreeResume: operation('continues', false),
    },
    nativeLinks: { schemes: [], acceptReadOnly: false, generate: false, uriTemplate: null },
    configuredDefaults: { model: 'example-model', profile: null, reasoningEffort: null },
    parseSessionReference: (raw) => ({ sessionId: stripOuterAsciiSpaces(raw), source: 'id' }),
    buildAskInvocation(opts) {
      return { ...stub.buildAskInvocation(opts), route: this.configuredDefaults };
    },
    classifyFailureLine,
    createOutputParser() {
      const tracker = createFailureEvidenceTracker();
      let sessionId = null;
      let failure = null;
      let response = '';
      return {
        pushStderrLine(line) {
          tracker.record('stderr', classifyFailureLine(line), line);
        },
        pushLine(line) {
          const event = JSON.parse(line);
          if (event.type === 'session') {
            sessionId = event.id;
            return { eventType: event.type, identityEvent: true, sessionId };
          }
          if (event.type === 'turn.failed') failure = event.error;
          if (event.type === 'message') response = event.text;
          return { eventType: event.type };
        },
        finalize() {
          return {
            ok: !failure,
            error: failure,
            response,
            sessionId,
            failureCode: tracker.getFailureCode(),
            failureEvidence: tracker.getEvidence(),
          };
        },
      };
    },
  };
}

async function createContinuityReplay(t, version, { jobRetentionMs = 60_000 } = {}) {
  const registry = new ProviderRegistry().register(createContinuityProvider()).register(createContractStubProvider());
  const children = [];
  let rollbacks = 0;
  const client = createInProcessClient({
    config: { ...DEFAULT_CONFIG, defaultProvider: 'authoritative', jobRetentionMs },
    depth: 0,
    registry,
    checkGitRepo: async () => true,
    worktreeOps: {
      async createManagedWorktree() {
        return {
          worktreePath: '/workspace/wt_example',
          baseCommit: 'b'.repeat(40),
          removePreSpawnWorktree() {
            rollbacks++;
            return { removed: true };
          },
        };
      },
      async assertValidManagedWorktree({ worktreePath }) {
        return { worktreePath, headCommit: 'a'.repeat(40) };
      },
    },
    spawnFn: ({ onStdoutLine, onStderrLine, collectOutput }) => {
      const proc = Promise.withResolvers();
      const cancellation = Promise.withResolvers();
      const emit = (event) => onStdoutLine(JSON.stringify(event));
      const child = {
        emit,
        session: (id) => emit({ type: 'session', id }),
        stderr: onStderrLine,
        linger: false,
        cancelRequested: cancellation.promise,
        close: (result = {}) => proc.resolve({ exitCode: 0, stdout: '', stderr: '', ...result }),
      };
      children.push(child);
      if (collectOutput) {
        child.close({ stdout: JSON.stringify({ sessionId: 'legacy-id', response: 'legacy result' }) });
      }
      return {
        promise: proc.promise,
        cancel() {
          cancellation.resolve();
          if (!child.linger) child.close({ cancelled: true });
        },
      };
    },
  });
  t.after(client.close);
  const clientInfo = { name: 'continuity-replay', version: '1.0.0' };
  let meta;
  if (version === '2025-11-25') {
    await client.request('initialize', { protocolVersion: version, clientInfo, capabilities: {} });
    client.notify('notifications/initialized', {});
  } else {
    meta = {
      [MCP_META_KEYS.PROTOCOL_VERSION]: version,
      [MCP_META_KEYS.CLIENT_INFO]: clientInfo,
      [MCP_META_KEYS.CLIENT_CAPABILITIES]: {},
    };
  }
  const call = async (name, params) => {
    const { result, error } = await client.request('tools/call', { _meta: meta, name, arguments: params });
    assert.equal(error, undefined);
    const wire = result.content[0].text;
    const data = parseJobToolText(wire);
    assert.equal(result.isError, ['error', 'failed'].includes(data.status));
    return { data, wire };
  };
  const start = async (name, extra = {}) => {
    const params = { cwd: '.', async: true, ...(name === 'parley_review' ? {} : { prompt: 'Sample' }), ...extra };
    return (await call(name, params)).data;
  };
  const status = async (job, diagnostics = false) =>
    (await call('parley_job_status', { jobId: job.jobId, waitMs: 500, diagnostics })).data;
  const cancel = async (job) => (await call('parley_job_cancel', { jobId: job.jobId })).data;
  return {
    start, cancel, status,
    ask: () => start('parley_ask'),
    resume: (sessionId) => start('parley_resume', { sessionId }),
    batch: (jobs, diagnostics = false) => call('parley_job_status', {
      jobIds: jobs.map((job) => job.jobId), diagnostics, waitMs: 0,
    }),
    get child() { return children.at(-1); },
    get rollbacks() { return rollbacks; },
  };
}

describe('Deterministic continuity contracts', () => {
  it('requires enforced read-only execution on both companion operations', () => {
    const adapter = assertProviderAdapter(createContinuityProvider({ resumeReadOnly: false }));
    assert.equal(adapter.operations.ask.enforcedReadOnly, true);
    assert.equal(deriveContinuityContract(adapter).enforcedReadOnly, false);
    assert.equal(deriveContinuityContract(createContinuityProvider()).enforcedReadOnly, true);
  });

  for (const version of ['2025-11-25', '2026-07-28']) {
    describe(version, () => {
      it('replays verified, missing, mismatched and legacy identities through tools/call', async (t) => {
        const h = await createContinuityReplay(t, version);
        for (const [operation, name, requested, emitted, code] of [
          ['ask', 'parley_ask', null, 'A', null],
          ['ask', 'parley_ask', null, null, 'session_identity_unconfirmed'],
          ['ask', 'parley_ask', null, ['A', 'B', 'A'], 'session_identity_mismatch'],
          ['resume', 'parley_resume', 'A', 'A', null],
          ['resume', 'parley_resume', 'A', null, 'session_identity_unconfirmed'],
          ['resume', 'parley_resume', 'A', 'B', 'session_identity_mismatch'],
          ['review', 'parley_review', null, 'R', null],
        ]) {
          const running = await h.start(name, requested ? { sessionId: requested } : {});
          assert.equal(running.status, 'running');
          if (emitted) {
            for (const id of [emitted].flat()) h.child.session(id);
          }
          h.child.emit({ type: 'message', text: 'synthetic response' });
          h.child.close();
          const job = await h.status(running);
          if (code) {
            assert.equal(job.status, 'failed');
            assert.equal(job.errorCode, code);
            assert.equal(job.processExecuted, true);
            assert.equal(job.sessionId, requested ?? undefined);
            assert.equal(job.continuity.requestedSessionId, requested);
            assert.equal(job.continuity.confirmed, false);
            assert.equal(job.continuity.operation, operation);
            assert.equal(job.continuity.reason, Array.isArray(emitted) ? 'contradiction' : emitted ? 'mismatch' : 'unconfirmed');
            assert.equal(job.response, undefined);
          } else {
            assert.equal(job.status, 'completed');
            assert.equal(job.response, 'synthetic response');
            assert.equal(job.sessionId, emitted);
            assert.deepEqual(job.continuity, { operation, confirmed: true, resumable: operation !== 'review' });
          }
        }
        const legacy = await h.start('parley_resume', { provider: 'stub', sessionId: 'original', async: false });
        assert.equal(legacy.status, 'completed');
        assert.equal(legacy.sessionId, 'legacy-id');
        assert.equal(legacy.response, 'legacy result');
        assert.equal(Object.hasOwn(legacy, 'continuity'), false);
      });

      it('retains A -> B -> A and late C reservations across cancellation and retention expiry until close', async (t) => {
        t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: 10_000 });
        const h = await createContinuityReplay(t, version, { jobRetentionMs: 100 });
        const running = await h.start('parley_edit_worktree', { sessionId: 'A', freshWorktree: true });
        const child = h.child;
        child.linger = true;
        for (const id of ['A', 'B', 'A']) child.session(id);
        const pending = h.cancel(running);
        await child.cancelRequested;
        t.mock.timers.tick(2_000);
        const cancelled = await pending;
        assert.equal(cancelled.terminationPending, true);
        assert.equal(cancelled.sessionId, 'A');
        assert.equal(cancelled.worktreePath, '/workspace/wt_example');
        assert.equal(cancelled.continuity, undefined);
        t.mock.timers.tick(500);
        await h.cancel(await h.ask()); // Trigger pruning while the cancelled child is alive.
        assert.deepEqual(await h.status(running), cancelled);
        assert.deepEqual((await h.batch([running])).data.jobs, [cancelled]);
        child.session('C');
        for (const id of ['A', 'B', 'C']) {
          assert.equal((await h.resume(id)).errorCode, 'parley_session_locked');
        }
        const edit = () => h.start('parley_edit_worktree', { sessionId: 'D', worktreePath: running.worktreePath });
        assert.equal((await edit()).errorCode, 'parley_worktree_locked');
        child.close({ cancelled: true });
        await new Promise((resolve) => setImmediate(resolve));
        const settled = await h.status(running, true);
        assert.equal(settled.terminationPending, undefined);
        assert.equal(settled.elapsedMs, cancelled.elapsedMs);
        assert.equal(settled.timings.closeMs, 2_500);
        for (const id of ['A', 'B', 'C']) {
          const retry = await h.resume(id);
          assert.equal(retry.status, 'running');
          await h.cancel(retry);
        }
        const retry = await edit();
        assert.equal(retry.status, 'running');
        await h.cancel(retry);
        assert.equal(h.rollbacks, 0);
      });

      it('round-trips a mixed batch with writer contention, conflicting identity and literal delimiters', async (t) => {
        const h = await createContinuityReplay(t, version);
        const completed = await h.ask();
        const body = 'first\n\n<!-- parley:job -->\nsecond';
        h.child.session('new');
        h.child.emit({ type: 'message', text: body });
        h.child.close();
        const success = await h.status(completed);
        assert.equal(success.route.model, 'example-model');
        assert.deepEqual(success.attribution, { expectedVendor: 'stub-vendor' });

        const writer = await h.start('parley_edit_worktree', { sessionId: 'A', freshWorktree: true });
        h.child.session('A');
        h.child.stderr('writer already active');
        for (let i = 0; i < 100; i++) h.child.stderr('noise ' + i);
        h.child.emit({ type: 'turn.failed', error: 'generic turn failure' });
        h.child.session('B');
        h.child.close({ exitCode: 1 });
        const primary = await h.status(writer);
        assert.equal(primary.status, 'failed');
        assert.equal(primary.errorCode, 'vendor_active_writer');
        assert.equal(primary.error, 'generic turn failure');
        assert.equal(primary.sessionId, 'A');
        assert.equal(primary.processExecuted, true);
        assert.equal(primary.worktreePath, '/workspace/wt_example');
        assert.equal(primary.baseCommit, 'b'.repeat(40));
        assert.equal(primary.worktreeRemoved, undefined);
        assert.equal(primary.continuity, undefined);
        assert.equal(primary.errorEvidence, undefined);
        assert.match(primary.warnings[0], /conflicting or invalid/);
        assert.equal(h.rollbacks, 0);
        const diagnostic = await h.status(writer, true);
        assert.equal(diagnostic.continuity.reason, 'contradiction');
        assert.deepEqual(diagnostic.continuity.observedSessionIds, ['A', 'B']);
        assert.deepEqual(diagnostic.errorEvidence, [
          { source: 'stderr', code: 'vendor_active_writer', line: 'writer already active' },
        ]);
        assert.equal(diagnostic.stderrTail.length, 20);
        assert.ok(diagnostic.stderrTail.every((line) => line.startsWith('noise ')));

        const mismatch = await h.resume('A');
        h.child.session('B');
        h.child.close();
        const failed = await h.status(mismatch);
        assert.equal(failed.errorCode, 'session_identity_mismatch');
        assert.equal(failed.continuity.reason, 'mismatch');
        const cancelJob = await h.ask();
        h.child.session('provisional');
        const cancelled = await h.cancel(cancelJob);
        assert.equal(cancelled.status, 'cancelled');
        assert.equal(cancelled.sessionId, undefined);
        const jobs = [completed, writer, mismatch, cancelJob];
        const { data, wire } = await h.batch(jobs);
        assert.ok(wire.includes('\n\n<!-- parley:job:1 -->\n'));
        assert.deepEqual(data, {
          status: 'completed', total: 4, completed: 1, running: 0, failed: 2, cancelled: 1,
          jobs: [success, primary, failed, cancelled],
        });
        assert.equal(data.jobs[0].response, body);
        const detailed = await h.batch(jobs, true);
        assert.deepEqual(detailed.data.jobs[1], diagnostic);
        assert.equal((await h.batch([writer, mismatch, cancelJob])).data.status, 'failed');
      });
    });
  }
});

describe('Integrated Codex continuity contracts (real adapter + registry + server + jobs)', () => {
  for (const version of ['2025-11-25', '2026-07-28']) {
    it(`enforces Codex continuity, URI exclusion, route reporting, and UUID validation (${version})`, async (t) => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-codex-int-'));
      const spawned = [];
      let gitChecks = 0;
      let wtCreates = 0;
      let wtValidates = 0;

      const codex = createCodexProvider({
        model: 'cfg-model',
        reasoningEffort: 'medium',
        profile: 'cfg-profile',
      });
      const registry = new ProviderRegistry({ defaultProvider: 'codex' });
      registry.register({
        ...codex,
        async detect() {
          return {
            available: true,
            version: 'codex-cli 0.177.4-synthetic',
            resolvedCommand: 'codex',
            authStatus: 'authenticated',
            authDetail: 'Authenticated.',
            authHint: null,
            error: null,
          };
        },
      });

      const client = createInProcessClient({
        config: { ...DEFAULT_CONFIG, defaultProvider: 'codex' },
        registry,
        depth: 0,
        checkGitRepo: async () => {
          gitChecks += 1;
          return true;
        },
        worktreeOps: {
          createManagedWorktree: async () => {
            wtCreates += 1;
            return {
              worktreePath: path.join(tmpDir, 'wt_000000000001'),
              baseCommit: 'a'.repeat(40),
              warnings: [],
              removePreSpawnWorktree: async () => ({ removed: true, warning: null }),
            };
          },
          assertValidManagedWorktree: async ({ worktreePath }) => {
            wtValidates += 1;
            return {
              worktreePath: path.resolve(worktreePath),
              headCommit: 'b'.repeat(40),
            };
          },
        },
        spawnFn: ({ args, onStdoutLine, onStderrLine }) => {
          let resolveProc;
          const promise = new Promise((resolve) => {
            resolveProc = resolve;
          });
          const ctrl = {
            args,
            emitLine: (line) => onStdoutLine?.(line),
            emitStderr: (line) => onStderrLine?.(line),
            close: (exitCode = 0) =>
              resolveProc({ exitCode, signal: null, cancelled: false, spawnFailed: false, stdout: '', stderr: '' }),
          };
          spawned.push(ctrl);
          return {
            child: null,
            resolved: null,
            cancel: () => resolveProc({ exitCode: null, signal: 'SIGTERM', cancelled: true, stdout: '', stderr: '' }),
            promise,
          };
        },
      });

      t.after(() => {
        client.close();
        fs.rmSync(tmpDir, { recursive: true, force: true });
      });

      const clientInfo = { name: 'codex-int-test', version: '1.0.0' };
      let meta;
      if (version === '2025-11-25') {
        await client.request('initialize', { protocolVersion: version, clientInfo, capabilities: {} });
        client.notify('notifications/initialized', {});
      } else {
        meta = {
          [MCP_META_KEYS.PROTOCOL_VERSION]: version,
          [MCP_META_KEYS.CLIENT_INFO]: clientInfo,
          [MCP_META_KEYS.CLIENT_CAPABILITIES]: {},
        };
      }
      const call = async (name, args) => {
        const resp = await client.request('tools/call', { _meta: meta, name, arguments: args });
        assert.equal(resp.error, undefined);
        const data = JSON.parse(resp.result.content[0].text.split('\n\n')[0]);
        return { data, raw: resp.result.content[0].text, isError: resp.result.isError };
      };

      // 1. parley_providers exposes authoritative Codex continuity & configuredDefaults
      const providersRes = await call('parley_providers', {});
      assert.equal(providersRes.isError, false);
      const codexInfo = providersRes.data.providers[0];
      assert.deepEqual(codexInfo.continuity, {
        enforcedReadOnly: true,
        resumableById: true,
        authoritativeCreation: true,
        authoritativeContinuation: true,
        nativeLinks: {
          schemes: ['codex'],
          acceptReadOnly: true,
          generate: true,
          uriTemplate: 'codex://threads/{sessionId}',
        },
      });
      assert.deepEqual(codexInfo.configuredDefaults, {
        model: 'cfg-model',
        reasoningEffort: 'medium',
        profile: 'cfg-profile',
      });

      // 2. Reject bare thread name, writable URI, and whitespace-only overrides before Git/worktree/spawn
      const uuidLower = '00000000-0000-4000-8000-0000000000aa';
      const uuidUpper = uuidLower.toUpperCase();
      const nameErr = await call('parley_resume', {
        provider: 'codex',
        cwd: tmpDir,
        sessionId: 'my-thread-alias',
        prompt: 'No names',
      });
      assert.equal(nameErr.isError, true);
      assert.equal(nameErr.data.status, 'error');
      assert.equal(nameErr.data.errorCode, 'invalid_session_reference');

      const writableUriErr = await call('parley_edit_worktree', {
        provider: 'codex',
        cwd: tmpDir,
        sessionId: `codex://threads/${uuidLower}`,
        freshWorktree: true,
        prompt: 'No URI on write',
      });
      assert.equal(writableUriErr.isError, true);
      assert.equal(writableUriErr.data.status, 'error');
      assert.equal(writableUriErr.data.errorCode, 'session_uri_not_allowed');

      for (const badOverride of [{ model: '   ' }, { reasoningEffort: '' }, { profile: '  ' }]) {
        const res = await call('parley_ask', {
          provider: 'codex',
          cwd: tmpDir,
          prompt: 'Bad override',
          ...badOverride,
        });
        assert.equal(res.isError, true);
        assert.equal(res.data.status, 'error');
      }
      assert.equal(wtCreates, 0);
      assert.equal(wtValidates, 0);
      assert.equal(spawned.length, 0);

      // 3. Read-only URI resume extracts bare UUID and blocks concurrent bare-UUID writable call
      const uriResume = await call('parley_resume', {
        provider: 'codex',
        cwd: tmpDir,
        sessionId: `codex://threads/${uuidLower}`,
        prompt: 'URI follow-up',
        async: true,
      });
      assert.equal(uriResume.isError, false);
      assert.equal(uriResume.data.status, 'running');
      assert.equal(uriResume.data.sessionId, uuidLower);
      assert.ok(spawned.at(-1).args.includes(uuidLower));
      assert.ok(!spawned.at(-1).args.some((arg) => arg.startsWith('codex://')));

      const beforeWt = wtCreates;
      const blockedWrite = await call('parley_edit_worktree', {
        provider: 'codex',
        cwd: tmpDir,
        sessionId: uuidUpper,
        freshWorktree: true,
        prompt: 'Should collide with URI resume',
      });
      assert.equal(blockedWrite.isError, true);
      assert.equal(blockedWrite.data.status, 'error');
      assert.equal(blockedWrite.data.errorCode, 'parley_session_locked');
      assert.equal(wtCreates, beforeWt);

      spawned.at(-1).emitLine(JSON.stringify({ type: 'thread.started', thread_id: uuidLower }));
      spawned.at(-1).emitLine(
        JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'URI OK' } }),
      );
      spawned.at(-1).emitLine(JSON.stringify({ type: 'turn.completed' }));
      spawned.at(-1).close(0);
      const uriDone = await call('parley_job_status', { jobId: uriResume.data.jobId, waitMs: 500 });
      assert.equal(uriDone.data.status, 'completed');
      assert.deepEqual(uriDone.data.continuity, {
        operation: 'resume',
        confirmed: true,
        resumable: true,
      });
      assert.deepEqual(uriDone.data.route, {
        model: 'cfg-model',
        reasoningEffort: 'medium',
        profile: 'cfg-profile',
      });

      // 4. Reverse direction: bare UUID resume blocks URI resume; non-UUID Codex output fails invalid_event
      const askBadOutput = await call('parley_ask', {
        provider: 'codex',
        cwd: tmpDir,
        prompt: 'Emit non-UUID',
        async: true,
      });
      spawned.at(-1).emitLine(JSON.stringify({ type: 'thread.started', thread_id: 'not-a-uuid' }));
      spawned.at(-1).emitLine(
        JSON.stringify({ type: 'item.completed', item: { type: 'agent_message', text: 'Bad ID' } }),
      );
      spawned.at(-1).emitLine(JSON.stringify({ type: 'turn.completed' }));
      spawned.at(-1).close(0);
      const badDone = await call('parley_job_status', { jobId: askBadOutput.data.jobId, waitMs: 500 });
      assert.equal(badDone.isError, true);
      assert.equal(badDone.data.status, 'failed');
      assert.equal(badDone.data.errorCode, 'session_identity_mismatch');
      assert.equal(badDone.data.continuity.reason, 'invalid_event');
      assert.equal(badDone.data.processExecuted, true);
      assert.ok(gitChecks > 0);
    });
  }
});
