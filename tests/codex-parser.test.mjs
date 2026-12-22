import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  classifyCodexLoginStatus,
  createCodexOutputParser,
  createCodexProvider,
  parseCodexOutput,
} from '../src/providers/codex.mjs';
import { assertProviderAdapter } from '../src/providers/base.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const FIXTURES_DIR = path.join(__dirname, 'fixtures');

function readFixture(name) {
  return fs.readFileSync(path.join(FIXTURES_DIR, name), 'utf8');
}

describe('Codex JSONL parser', () => {
  it('parses exec success stream, extracts thread_id, captures non-fatal config warning items, and ignores upstream usage', () => {
    const raw = readFixture('codex-exec-success.jsonl');
    const parsed = parseCodexOutput(raw, '', 0);

    assert.equal(parsed.ok, true);
    assert.equal(parsed.sessionId, '00000000-0000-4000-8000-000000000001');
    assert.equal(parsed.response, 'PARLEY_PROBE_OK');
    assert.deepEqual(parsed.messages, ['PARLEY_PROBE_OK']);
    assert.equal(parsed.warnings.length, 1);
    assert.match(parsed.warnings[0], /unrecognized configuration setting/);
    assert.equal(Object.prototype.hasOwnProperty.call(parsed, 'usage'), false);
    assert.equal(parsed.error, null);
  });

  it('aggregates multiple agent_message items across a resume turn', () => {
    const raw = readFixture('codex-resume-success.jsonl');
    const parsed = parseCodexOutput(raw, '', 0);

    assert.equal(parsed.ok, true);
    assert.equal(parsed.sessionId, '00000000-0000-4000-8000-000000000001');
    assert.equal(
      parsed.response,
      'First half of follow-up analysis.\n\nFinal recommendation after follow-up.',
    );
    assert.equal(parsed.messages.length, 2);
    assert.equal(Object.prototype.hasOwnProperty.call(parsed, 'usage'), false);
  });

  it('parses review stream with command_execution items and ignores upstream usage cleanly', () => {
    const raw = readFixture('codex-review-success.jsonl');
    const parsed = parseCodexOutput(raw, '', 0);

    assert.equal(parsed.ok, true);
    assert.equal(parsed.sessionId, '00000000-0000-4000-8000-000000000002');
    assert.match(parsed.response, /Handle empty input gracefully/);
    assert.equal(parsed.stats.commandCount, 1);
    assert.equal(Object.prototype.hasOwnProperty.call(parsed, 'usage'), false);
  });

  it('surfaces turn.failed and top-level error events cleanly as failures', () => {
    const raw = readFixture('codex-turn-failed.jsonl');
    const parsed = parseCodexOutput(raw, '', 1);

    assert.equal(parsed.ok, false);
    assert.equal(parsed.sessionId, '00000000-0000-4000-8000-000000000003');
    assert.match(parsed.error, /Authentication expired/);
  });

  it('handles non-JSON stdout gracefully when CLI exits with stderr failure', () => {
    const parsed = parseCodexOutput('not valid json\n', 'fatal: unexpected flag', 2);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.stats.nonJsonLineCount, 1);
    assert.match(parsed.error, /unexpected flag/);
  });

  it('rejects a truncated message-only stream that exited 0 without turn.completed', () => {
    const truncated = [
      JSON.stringify({ type: 'thread.started', thread_id: '00000000-0000-4000-8000-000000000004' }),
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'Partial' } }),
    ].join('\n');

    const parsed = parseCodexOutput(truncated, '', 0);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.stats.turnCompleted, false);
    assert.match(parsed.error, /turn\.completed/);
  });

  it('accepts a clean turn.completed stream after a recoverable top-level error event and records it as a warning', () => {
    const recovered = [
      JSON.stringify({ type: 'thread.started', thread_id: '00000000-0000-4000-8000-000000000005' }),
      JSON.stringify({ type: 'turn.started' }),
      JSON.stringify({ type: 'error', message: 'Transient stream disconnect; reconnecting...' }),
      JSON.stringify({ type: 'item.completed', item: { id: 'item_1', type: 'agent_message', text: 'Recovered answer' } }),
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 50, output_tokens: 10 } }),
    ].join('\n');

    const parsed = parseCodexOutput(recovered, '', 0);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.response, 'Recovered answer');
    assert.equal(parsed.error, null);
    assert.deepEqual(parsed.warnings, ['Transient stream disconnect; reconnecting...']);
  });

  it('streams lines incrementally via createCodexOutputParser and marks terminal events', () => {
    const parser = createCodexOutputParser();
    const s1 = parser.pushLine(JSON.stringify({ type: 'thread.started', thread_id: 'sess-stream-1' }));
    const s2 = parser.pushLine(
      JSON.stringify({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'Streamed OK' } }),
    );
    const s3 = parser.pushLine(
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 2 } }),
    );

    assert.equal(s1.sessionId, 'sess-stream-1');
    assert.equal(s1.isTerminal, false);
    assert.equal(s2.eventType, 'item.completed:agent_message');
    assert.equal(s3.isTerminal, true);

    const finalized = parser.finalize('', 0);
    assert.equal(finalized.ok, true);
    assert.equal(finalized.sessionId, 'sess-stream-1');
    assert.equal(finalized.response, 'Streamed OK');
  });
});

describe('Codex provider invocation builder & safety guardrails', () => {
  const provider = createCodexProvider();

  it('hardcodes read-only sandbox and pipes prompt via stdin for ask', () => {
    const inv = provider.buildAskInvocation({
      cwd: '/workspace/example',
      prompt: 'Inspect architecture trade-offs',
    });

    assert.equal(inv.mode, 'read-only');
    assert.equal(inv.stdinText, 'Inspect architecture trade-offs');
    assert.deepEqual(inv.args, [
      'exec',
      '-s',
      'read-only',
      '-C',
      '/workspace/example',
      '--json',
      '-c',
      'approval_policy="never"',
      '-',
    ]);
    assert.ok(!inv.args.includes('Inspect architecture trade-offs'));
  });

  it('inherits ~/.codex/config.toml when no overrides are given, and applies per-call overrides over config defaults', () => {
    const configured = createCodexProvider({
      model: 'default-model',
      reasoningEffort: 'medium',
      profile: 'fast',
    });

    const withDefaults = configured.buildAskInvocation({
      cwd: '/workspace/example',
      prompt: 'Hello',
    });
    assert.ok(withDefaults.args.includes('-p'));
    assert.ok(withDefaults.args.includes('fast'));
    assert.ok(withDefaults.args.includes('-m'));
    assert.ok(withDefaults.args.includes('default-model'));
    assert.ok(withDefaults.args.includes('model_reasoning_effort="medium"'));

    const withOverrides = configured.buildAskInvocation({
      cwd: '/workspace/example',
      prompt: 'Hello',
      model: 'override-model',
      reasoningEffort: 'high',
    });
    assert.ok(withOverrides.args.includes('override-model'));
    assert.ok(!withOverrides.args.includes('default-model'));
    assert.ok(withOverrides.args.includes('model_reasoning_effort="high"'));
  });

  it('blocks protected policy namespaces via extraConfig across all invocation builders (both direct and configured defaults)', () => {
    const blockedKeys = [
      { sandbox_mode: 'danger-full-access' },
      { sandbox_permissions: ['disk-full-write-access'] },
      { 'sandbox_workspace_write.writable_roots': ['/outside'] },
      { 'SANDBOX_WORKSPACE_WRITE.network_access': true },
      { approval_policy: 'never' },
      { 'approval_policy.reject.sandbox_approval': true },
      { approvals_reviewer: 'auto_review' },
      { 'permissions.disk': 'full' },
    ];
    const base = { cwd: '/workspace/example', prompt: 'Try to escalate' };
    const calls = [
      (p, extra) => p.buildAskInvocation({ ...base, ...extra }),
      (p, extra) =>
        p.buildResumeInvocation({
          ...base,
          sessionId: '00000000-0000-4000-8000-000000000001',
          ...extra,
        }),
      (p, extra) => p.buildReviewInvocation({ cwd: base.cwd, ...extra }),
      (p, extra) => p.buildWorktreeEditInvocation({ ...base, worktreeVerified: true, ...extra }),
      (p, extra) =>
        p.buildWorktreeResumeInvocation({
          ...base,
          sessionId: '00000000-0000-4000-8000-000000000001',
          worktreeVerified: true,
          ...extra,
        }),
    ];

    for (const extraConfig of blockedKeys) {
      const configured = createCodexProvider({ extraConfig });
      for (const invoke of calls) {
        assert.throws(() => invoke(provider, { extraConfig }), /is protected and cannot be overridden/);
        assert.throws(() => invoke(configured, {}), /is protected and cannot be overridden/);
      }
    }
  });

  it('builds resume invocation with hardcoded read-only mode, "--" separator, and rejects flag injection or mode escalation', () => {
    const inv = provider.buildResumeInvocation({
      cwd: '/workspace/example',
      sessionId: '00000000-0000-4000-8000-000000000001',
      prompt: 'Respond to critique',
    });

    assert.equal(inv.mode, 'read-only');
    assert.equal(inv.stdinText, 'Respond to critique');
    assert.deepEqual(inv.args, [
      'exec',
      '-s',
      'read-only',
      '-C',
      '/workspace/example',
      'resume',
      '--json',
      '-c',
      'approval_policy="never"',
      '--',
      '00000000-0000-4000-8000-000000000001',
      '-',
    ]);

    assert.throws(
      () =>
        provider.buildResumeInvocation({
          cwd: '/workspace/example',
          sessionId: '00000000-0000-4000-8000-000000000001',
          prompt: 'Try writable resume',
          mode: 'workspace-write',
        }),
      /only supports read-only mode/,
    );

    assert.throws(
      () =>
        provider.buildResumeInvocation({
          cwd: '/workspace/example',
          sessionId: '00000000-0000-4000-8000-000000000001',
          prompt: 'Try sandbox override',
          extraConfig: { sandbox_mode: 'workspace-write' },
        }),
      /is protected and cannot be overridden/,
    );

    for (const badId of [
      '--last',
      '--worktree',
      '--dangerously-bypass-approvals-and-sandbox',
      '-c',
      'sess-1\n--last',
      'sess-1\x00',
    ]) {
      assert.throws(
        () =>
          provider.buildResumeInvocation({
            cwd: '/workspace/example',
            sessionId: badId,
            prompt: 'Try injection',
          }),
        /sessionId/,
      );
    }
  });

  it('builds native review scopes and rejects combining native scopes with custom instructions', () => {
    const uncommitted = provider.buildReviewInvocation({ cwd: '/workspace/example' });
    assert.deepEqual(uncommitted.args, [
      'exec',
      '-s',
      'read-only',
      '-C',
      '/workspace/example',
      'review',
      '--uncommitted',
      '--json',
      '-c',
      'approval_policy="never"',
    ]);
    assert.equal(uncommitted.stdinText, null);

    const base = provider.buildReviewInvocation({
      cwd: '/workspace/example',
      scope: 'base',
      target: 'main',
    });
    assert.ok(base.args.includes('--base'));
    assert.ok(base.args.includes('main'));

    const custom = provider.buildReviewInvocation({
      cwd: '/workspace/example',
      scope: 'custom',
      instructions: 'Focus on concurrency bugs',
    });
    assert.equal(custom.args.at(-1), '-');
    assert.equal(custom.stdinText, 'Focus on concurrency bugs');

    assert.throws(
      () =>
        provider.buildReviewInvocation({
          cwd: '/workspace/example',
          scope: 'uncommitted',
          instructions: 'Focus on security',
        }),
      /does not allow combining scope/,
    );
  });

  it('hardcodes workspace-write with verified managed cwd and no --worktree for edit_worktree', () => {
    assert.throws(
      () =>
        provider.buildWorktreeEditInvocation({
          cwd: '/workspace/primary-checkout',
          prompt: 'Try unverified cwd',
        }),
      /requires a verified isolated worktree/,
    );

    const inv = provider.buildWorktreeEditInvocation({
      cwd: '/workspace/worktrees/wt_000000000001',
      prompt: 'Refactor parser helper',
      worktreeVerified: true,
    });

    assert.equal(inv.mode, 'workspace-write');
    assert.equal(inv.requiresGitRepo, true);
    assert.equal(inv.cwd, '/workspace/worktrees/wt_000000000001');
    assert.equal(inv.stdinText, 'Refactor parser helper');
    assert.deepEqual(inv.args, [
      'exec',
      '-s',
      'workspace-write',
      '-C',
      '/workspace/worktrees/wt_000000000001',
      '--json',
      '-c',
      'approval_policy="never"',
      '-c',
      'sandbox_workspace_write.writable_roots=[]',
      '-c',
      'sandbox_workspace_write.exclude_tmpdir_env_var=true',
      '-c',
      'sandbox_workspace_write.exclude_slash_tmp=true',
      '-',
    ]);
    assert.ok(!inv.args.includes('--worktree'));
    assert.ok(!inv.args.includes('--dangerously-bypass-approvals-and-sandbox'));
  });

  it('builds worktree resume invocation with workspace-write, approval_policy=never, "--" separator, no --worktree, and requires verified worktree', () => {
    assert.throws(
      () =>
        provider.buildWorktreeResumeInvocation({
          cwd: '/workspace/primary-checkout',
          sessionId: '00000000-0000-4000-8000-000000000001',
          prompt: 'Try unverified cwd',
        }),
      /requires a verified isolated worktree/,
    );

    const inv = provider.buildWorktreeResumeInvocation({
      cwd: '/workspace/worktree-a',
      sessionId: '00000000-0000-4000-8000-000000000001',
      prompt: 'Fix lint error in helper',
      worktreeVerified: true,
      profile: 'fast',
      model: 'example-model',
      reasoningEffort: 'medium',
    });

    assert.equal(inv.mode, 'workspace-write');
    assert.equal(inv.requiresGitRepo, true);
    assert.equal(inv.cwd, '/workspace/worktree-a');
    assert.equal(inv.stdinText, 'Fix lint error in helper');
    assert.ok(!inv.args.includes('--worktree'));
    assert.deepEqual(inv.args, [
      'exec',
      '-s',
      'workspace-write',
      '-C',
      '/workspace/worktree-a',
      '-p',
      'fast',
      'resume',
      '--json',
      '-c',
      'approval_policy="never"',
      '-c',
      'sandbox_workspace_write.writable_roots=[]',
      '-c',
      'sandbox_workspace_write.exclude_tmpdir_env_var=true',
      '-c',
      'sandbox_workspace_write.exclude_slash_tmp=true',
      '-m',
      'example-model',
      '-c',
      'model_reasoning_effort="medium"',
      '--',
      '00000000-0000-4000-8000-000000000001',
      '-',
    ]);

    for (const badId of ['--last', '-c', 'id\r\n', 'my-thread-alias']) {
      assert.throws(
        () =>
          provider.buildWorktreeResumeInvocation({
            cwd: '/workspace/worktree-a',
            sessionId: badId,
            prompt: 'Fix lint',
            worktreeVerified: true,
          }),
        /sessionId|UUID/,
      );
    }
  });
});

describe('Codex provider identity attribution', () => {
  it('declares openai as defaultVendor on stock config and omits confirmed identity and usage fields from JSONL output', () => {
    const provider = createCodexProvider();
    assert.equal(provider.defaultVendor, 'openai');

    for (const fixture of ['codex-exec-success.jsonl', 'codex-resume-success.jsonl', 'codex-review-success.jsonl']) {
      const parsed = parseCodexOutput(readFixture(fixture), '', 0);
      assert.equal(Object.prototype.hasOwnProperty.call(parsed, 'confirmedVendor'), false, fixture);
      assert.equal(Object.prototype.hasOwnProperty.call(parsed, 'confirmedModel'), false, fixture);
      assert.equal(Object.prototype.hasOwnProperty.call(parsed, 'usage'), false, fixture);
    }
  });

  it('attaches expectedVendor and optional requestedModel attribution to every invocation builder', () => {
    const provider = createCodexProvider();
    const base = { cwd: '/workspace/example', prompt: 'Hello' };
    const builders = [
      (opts) => provider.buildAskInvocation({ ...base, ...opts }),
      (opts) =>
        provider.buildResumeInvocation({
          ...base,
          sessionId: '00000000-0000-4000-8000-000000000001',
          ...opts,
        }),
      (opts) => provider.buildReviewInvocation({ cwd: base.cwd, ...opts }),
      (opts) => provider.buildWorktreeEditInvocation({ ...base, worktreeVerified: true, ...opts }),
      (opts) =>
        provider.buildWorktreeResumeInvocation({
          ...base,
          sessionId: '00000000-0000-4000-8000-000000000001',
          worktreeVerified: true,
          ...opts,
        }),
    ];

    for (const build of builders) {
      assert.deepEqual(build({}).attribution, { expectedVendor: 'openai' });
      assert.equal(Object.prototype.hasOwnProperty.call(build({}).attribution, 'requestedModel'), false);
      assert.deepEqual(build({ model: ' example-model ' }).attribution, {
        expectedVendor: 'openai',
        requestedModel: 'example-model',
      });
    }
  });

  it('clears defaultVendor and expectedVendor when a custom command, profile, non-stock model_provider, or endpoint override could redirect the vendor', () => {
    const provider = createCodexProvider();
    const base = { cwd: '/workspace/example', prompt: 'Hello' };
    const expectedFor = (extraConfig) =>
      provider.buildAskInvocation({ ...base, extraConfig }).attribution.expectedVendor;

    assert.equal(provider.buildAskInvocation({ ...base, profile: 'custom' }).attribution.expectedVendor, null);
    assert.equal(expectedFor({ model_provider: 'example-gateway' }), null);
    // Codex provider IDs are case-sensitive: only the exact stock ID keeps the expectation.
    assert.equal(expectedFor({ model_provider: 'OpenAI' }), null);
    assert.equal(expectedFor({ MODEL_PROVIDER: 'openai' }), null);
    assert.equal(expectedFor({ model_provider: 'openai' }), 'openai');
    assert.equal(expectedFor({ openai_base_url: 'https://gateway.example.invalid/v1' }), null);
    assert.equal(expectedFor({ 'model_providers.openai.base_url': 'https://gateway.example.invalid' }), null);
    assert.equal(expectedFor({ model_verbosity: 'low' }), 'openai');

    const customCommand = createCodexProvider({ command: '/opt/proxy/codex-wrapper' });
    assert.equal(customCommand.defaultVendor, null);
    assert.deepEqual(customCommand.buildAskInvocation(base).attribution, { expectedVendor: null });

    const configuredProfile = createCodexProvider({ profile: 'team' });
    assert.equal(configuredProfile.defaultVendor, null);
    assert.equal(configuredProfile.buildAskInvocation(base).attribution.expectedVendor, null);

    const configuredGateway = createCodexProvider({ extraConfig: { model_provider: 'example-gateway' } });
    assert.equal(configuredGateway.defaultVendor, null);
    assert.equal(configuredGateway.buildAskInvocation(base).attribution.expectedVendor, null);

    const configuredModel = createCodexProvider({ model: 'config-model' });
    assert.equal(configuredModel.defaultVendor, 'openai');
    assert.deepEqual(configuredModel.buildAskInvocation(base).attribution, {
      expectedVendor: 'openai',
      requestedModel: 'config-model',
    });
  });

  it('derives requestedModel from extraConfig.model with the same precedence as the invocation', () => {
    const base = { cwd: '/workspace/example', prompt: 'Hello' };
    const viaExtra = createCodexProvider({ extraConfig: { model: 'extra-model' } });
    const inv = viaExtra.buildAskInvocation(base);
    assert.ok(inv.args.includes('model="extra-model"'));
    assert.equal(inv.attribution.requestedModel, 'extra-model');

    // `-m` takes precedence over `-c model=...` in Codex, so a conflicting flag value wins.
    assert.equal(viaExtra.buildAskInvocation({ ...base, model: 'extra-model' }).attribution.requestedModel, 'extra-model');
    assert.equal(viaExtra.buildAskInvocation({ ...base, model: 'flag-model' }).attribution.requestedModel, 'flag-model');

    // Only the exact lowercase `model` key is a model selection.
    const wrongCase = createCodexProvider({ extraConfig: { MODEL: 'ignored-model' } });
    assert.equal(Object.prototype.hasOwnProperty.call(wrongCase.buildAskInvocation(base).attribution, 'requestedModel'), false);

    // Native review prefers an explicit review_model over the general model selection.
    const reviewer = createCodexProvider({ model: 'general-model', extraConfig: { review_model: 'review-model' } });
    assert.equal(reviewer.buildReviewInvocation({ cwd: base.cwd }).attribution.requestedModel, 'review-model');
    assert.equal(reviewer.buildAskInvocation(base).attribution.requestedModel, 'general-model');
  });

  it('validates optional adapter defaultVendor and worktreeResume in the provider contract', () => {
    const provider = createCodexProvider();
    assert.doesNotThrow(() => assertProviderAdapter(provider));
    assert.doesNotThrow(() => assertProviderAdapter({ ...provider, defaultVendor: null }));
    assert.doesNotThrow(() => assertProviderAdapter({ ...provider, defaultVendor: undefined }));
    for (const bad of ['', '   ', 42, {}]) {
      assert.throws(() => assertProviderAdapter({ ...provider, defaultVendor: bad }), /defaultVendor/);
    }
    assert.throws(
      () =>
        assertProviderAdapter({
          ...provider,
          capabilities: { ...provider.capabilities, worktreeResume: undefined },
        }),
      /worktreeResume/,
    );
    assert.throws(
      () =>
        assertProviderAdapter({
          ...provider,
          capabilities: { ...provider.capabilities, worktreeResume: true },
          buildWorktreeResumeInvocation: undefined,
        }),
      /buildWorktreeResumeInvocation/,
    );
  });
});

describe('Codex provider authentication detection', () => {
  it('classifies login status strictly with fixed sanitized strings and never echoes raw CLI output', () => {
    const ok = classifyCodexLoginStatus(
      { exitCode: 0, stdout: 'Logged in using ChatGPT secret-note\n', stderr: '' },
      { env: {} },
    );
    assert.equal(ok.authStatus, 'authenticated');
    assert.equal(ok.authHint, null);
    assert.ok(!ok.authDetail.includes('secret-note'));

    const signedOutStdout = classifyCodexLoginStatus(
      { exitCode: 1, stdout: 'Not logged in\n', stderr: 'WARNING: sensitive-path' },
      { env: {} },
    );
    assert.equal(signedOutStdout.authStatus, 'unauthenticated');
    assert.match(signedOutStdout.authHint, /codex login/);
    assert.ok(!signedOutStdout.authDetail.includes('sensitive-path'));

    const signedOutStderr = classifyCodexLoginStatus(
      { exitCode: 1, stdout: '', stderr: 'WARNING: ignore\nNot logged in\n' },
      { env: {} },
    );
    assert.equal(signedOutStderr.authStatus, 'unauthenticated');

    const withCodexApiKey = classifyCodexLoginStatus(
      { exitCode: 1, stdout: 'Not logged in\n', stderr: '' },
      { env: { CODEX_API_KEY: 'dummy-key-presence-only' } },
    );
    assert.equal(withCodexApiKey.authStatus, 'unknown');
    assert.ok(!withCodexApiKey.authDetail.includes('dummy-key'));

    const withOpenAiApiKey = classifyCodexLoginStatus(
      { exitCode: 1, stdout: 'Not logged in\n', stderr: '' },
      { env: { OPENAI_API_KEY: 'dummy-key-presence-only' } },
    );
    assert.equal(withOpenAiApiKey.authStatus, 'unknown');

    const withCustomProfile = classifyCodexLoginStatus(
      { exitCode: 1, stdout: 'Not logged in\n', stderr: '' },
      { defaults: { profile: 'custom' }, env: {} },
    );
    assert.equal(withCustomProfile.authStatus, 'unknown');

    const withCustomProvider = classifyCodexLoginStatus(
      { exitCode: 1, stdout: 'Not logged in\n', stderr: '' },
      { defaults: { extraConfig: { model_provider: 'local-ollama' } }, env: {} },
    );
    assert.equal(withCustomProvider.authStatus, 'unknown');

    for (const bad of [
      { exitCode: 1, stdout: 'Error reading config', stderr: 'Access is denied' },
      { exitCode: null, cancelled: true, stdout: 'Not logged in\n', stderr: '' },
      { exitCode: null, timedOut: true, stdout: 'Not logged in\n', stderr: '' },
      { exitCode: 1, error: new Error('ENOENT'), stdout: 'Not logged in\n', stderr: '' },
      { exitCode: 1, outputTruncated: { stdout: true, stderr: false }, stdout: 'Not logged in\n', stderr: '' },
      { exitCode: 1, outputTruncated: { stdout: false, stderr: true }, stdout: '', stderr: 'Not logged in\n' },
    ]) {
      const classified = classifyCodexLoginStatus(bad, { env: {} });
      assert.equal(classified.authStatus, 'unknown');
      assert.ok(!classified.authDetail.includes('Access is denied'));
    }
  });

  it('probes synthetic codex CLI for version + authStatus without downgrading available on login errors and respects AbortSignal', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-codex-detect-'));
    const scriptPath = path.join(tmpDir, 'fake-codex.mjs');
    fs.writeFileSync(
      scriptPath,
      [
        'import fs from "node:fs";',
        'const args = process.argv.slice(2);',
        'if (args[0] === "--version") {',
        '  process.stdout.write("codex-cli 0.174.0-synthetic\\n");',
        '  process.exit(0);',
        '} else if (args[0] === "login" && args[1] === "status") {',
        '  if (process.env.FAKE_LOGIN_MARKER) { fs.writeFileSync(process.env.FAKE_LOGIN_MARKER, "started", "utf8"); }',
        '  const mode = process.env.FAKE_LOGIN_MODE || "ok";',
        '  if (mode === "ok") { process.stdout.write("Logged in using ChatGPT\\n"); process.exit(0); }',
        '  else if (mode === "out") { process.stderr.write("Not logged in\\n"); process.exit(1); }',
        '  else if (mode === "err") { process.stderr.write("Error loading config: Access denied\\n"); process.exit(1); }',
        '  else if (mode === "slow") { setTimeout(() => { process.stdout.write("Logged in\\n"); process.exit(0); }, 5000); }',
        '  else { process.exit(2); }',
        '} else {',
        '  process.exit(2);',
        '}',
      ].join('\n'),
      'utf8',
    );

    const waitForFile = async (filePath, timeoutMs = 4000) => {
      const deadline = Date.now() + timeoutMs;
      while (Date.now() < deadline) {
        if (fs.existsSync(filePath)) return;
        await new Promise((r) => setTimeout(r, 15));
      }
      throw new Error(`Timed out waiting for marker file ${filePath}`);
    };

    const cleanEnv = (extra = {}) => {
      const env = { ...process.env };
      for (const key of Object.keys(env)) {
        const upper = key.toUpperCase();
        if (upper === 'CODEX_API_KEY' || upper === 'OPENAI_API_KEY') {
          delete env[key];
        }
      }
      return { ...env, ...extra };
    };

    try {
      const provider = createCodexProvider({ command: scriptPath });

      const authed = await provider.detect({ env: cleanEnv({ FAKE_LOGIN_MODE: 'ok' }) });
      assert.equal(authed.available, true);
      assert.equal(authed.version, 'codex-cli 0.174.0-synthetic');
      assert.equal(authed.authStatus, 'authenticated');
      assert.equal(authed.authHint, null);

      const signedOut = await provider.detect({
        env: cleanEnv({ FAKE_LOGIN_MODE: 'out' }),
      });
      assert.equal(signedOut.available, true);
      assert.equal(signedOut.authStatus, 'unauthenticated');
      assert.match(signedOut.authHint, /codex login/);

      const apiKeyEnv = await provider.detect({
        env: cleanEnv({ FAKE_LOGIN_MODE: 'out', CODEX_API_KEY: 'dummy' }),
      });
      assert.equal(apiKeyEnv.available, true);
      assert.equal(apiKeyEnv.authStatus, 'unknown');

      const configErr = await provider.detect({
        env: cleanEnv({ FAKE_LOGIN_MODE: 'err' }),
      });
      assert.equal(configErr.available, true);
      assert.equal(configErr.authStatus, 'unknown');

      // Synchronize on login probe start before aborting so --version is never cancelled instead.
      const markerPath = path.join(tmpDir, 'login-started');
      const controller = new AbortController();
      const abortStartedAt = Date.now();
      const detectPromise = provider.detect({
        signal: controller.signal,
        env: cleanEnv({ FAKE_LOGIN_MODE: 'slow', FAKE_LOGIN_MARKER: markerPath }),
      });
      await waitForFile(markerPath);
      controller.abort();
      const aborted = await detectPromise;
      assert.equal(aborted.available, true);
      assert.equal(aborted.authStatus, 'unknown');
      assert.ok(Date.now() - abortStartedAt < 4500, 'detect should settle before login timeout');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('normalizes canonical UUID session IDs case-insensitively while preserving non-UUID casing', () => {
    const provider = createCodexProvider();
    assert.equal(
      provider.normalizeSessionId('  AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE  '),
      'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    );
    assert.equal(provider.normalizeSessionId('  CustomSession-ABC  '), 'CustomSession-ABC');
    assert.equal(
      provider.normalizeSessionId('aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee'),
      'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
    );
  });
});
