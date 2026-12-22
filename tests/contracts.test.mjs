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
import { assertProviderAdapter } from '../src/providers/base.mjs';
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
