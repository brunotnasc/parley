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
