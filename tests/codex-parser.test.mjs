import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  classifyCodexFailureLine,
  classifyCodexLoginStatus,
  createCodexOutputParser,
  createCodexProvider,
  parseCodexOutput,
  parseCodexSessionReference,
  resolveCodexRoute,
} from '../src/providers/codex.mjs';
import {
  FAILURE_CODES,
  PRE_JOB_ERROR_CODES,
  assertProviderAdapter,
  deriveContinuityContract,
  resolveOperationDescriptor,
} from '../src/providers/base.mjs';
import { ProviderRegistry } from '../src/providers/registry.mjs';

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
    const streamUuid = '00000000-0000-4000-8000-000000000010';
    const parser = createCodexOutputParser();
    const s1 = parser.pushLine(JSON.stringify({ type: 'thread.started', thread_id: streamUuid }));
    const s2 = parser.pushLine(
      JSON.stringify({ type: 'item.completed', item: { id: 'item_0', type: 'agent_message', text: 'Streamed OK' } }),
    );
    const s3 = parser.pushLine(
      JSON.stringify({ type: 'turn.completed', usage: { input_tokens: 10, output_tokens: 2 } }),
    );

    assert.equal(s1.sessionId, streamUuid);
    assert.equal(s1.identityEvent, true);
    assert.equal(s1.isTerminal, false);
    assert.equal(s2.eventType, 'item.completed:agent_message');
    assert.equal(s3.isTerminal, true);

    const finalized = parser.finalize('', 0);
    assert.equal(finalized.ok, true);
    assert.equal(finalized.sessionId, streamUuid);
    assert.equal(finalized.response, 'Streamed OK');
    assert.equal(finalized.failureCode, null);
    assert.deepEqual(finalized.failureEvidence, []);
    assert.deepEqual(finalized.identityEvidence, {
      authoritative: true,
      eventCount: 1,
      firstValidSessionId: streamUuid,
      observedSessionIds: [streamUuid],
      invalid: false,
      conflict: false,
    });
  });
});

describe('Codex provider invocation builder & safety guardrails', () => {
  const provider = createCodexProvider();

  describe('Windows drive-letter normalization', () => {
    const cwdCases = [
      ['d:\\Projects\\Foo', 'D:\\Projects\\Foo'],
      ['d:/Projects/Foo', 'D:/Projects/Foo'],
      ['\\\\?\\d:\\Foo', '\\\\?\\D:\\Foo'],
      ['\\\\.\\d:\\Foo', '\\\\.\\D:\\Foo'],
      ['D:\\Projects\\Foo', 'D:\\Projects\\Foo'],
      ['d:foo'],
      ['\\\\server\\share'],
    ];
    const builders = [
      ['buildAskInvocation'],
      ['buildResumeInvocation'],
      ['buildReviewInvocation'],
      ['buildReviewInvocation', { scope: 'custom', instructions: 'Review the example diff' }],
      ['buildWorktreeEditInvocation'],
      ['buildWorktreeResumeInvocation'],
    ];

    for (const platform of ['win32', 'linux', 'darwin']) {
      const adapter = createCodexProvider({}, { platform });
      for (const [builder, options = {}] of builders) {
        const label = options.scope === 'custom' ? builder + ' with custom scope' : builder;
        it('sets both working directory fields for ' + label + ' on ' + platform, () => {
          for (const [cwd, windowsCwd = cwd] of cwdCases) {
            const expected = platform === 'win32' ? windowsCwd : cwd;
            const invocation = adapter[builder]({
              cwd,
              prompt: 'Inspect the example project',
              sessionId: '00000000-0000-4000-8000-000000000001',
              worktreeVerified: true,
              ...options,
            });
            assert.equal(invocation.args.filter((arg) => arg === '-C').length, 1, cwd);
            const cwdFlag = invocation.args.indexOf('-C');
            assert.equal(invocation.args[cwdFlag + 1], expected, '-C for ' + cwd);
            assert.equal(invocation.cwd, expected, 'invocation.cwd for ' + cwd);
          }
        });
      }
    }
  });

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

describe('Provider adapter contract, continuity declarations, and registry detection hardening', () => {
  function createMinimalValidAdapter(overrides = {}) {
    const operations = {
      ask: {
        supported: true,
        enforcedReadOnly: true,
        identity: {
          semantics: 'creates',
          evidenceEvents: ['thread.started'],
          requireConfirmation: true,
          comparison: 'provider-normalized',
          resumable: true,
        },
      },
      resume: {
        supported: true,
        enforcedReadOnly: true,
        identity: {
          semantics: 'continues',
          evidenceEvents: ['thread.started'],
          requireConfirmation: true,
          comparison: 'provider-normalized',
          resumable: true,
        },
      },
      review: {
        supported: true,
        enforcedReadOnly: true,
        identity: {
          semantics: 'creates',
          evidenceEvents: ['thread.started'],
          requireConfirmation: false,
          comparison: 'provider-normalized',
          resumable: false,
        },
      },
      worktreeEdit: {
        supported: true,
        enforcedReadOnly: false,
        identity: {
          semantics: 'creates',
          evidenceEvents: ['thread.started'],
          requireConfirmation: true,
          comparison: 'provider-normalized',
          resumable: true,
        },
      },
      worktreeResume: {
        supported: true,
        enforcedReadOnly: false,
        identity: {
          semantics: 'continues',
          evidenceEvents: ['thread.started'],
          requireConfirmation: true,
          comparison: 'provider-normalized',
          resumable: true,
        },
      },
    };
    return {
      id: 'synth',
      displayName: 'Synthetic CLI',
      defaultVendor: 'synth-vendor',
      operations,
      capabilities: {
        ask: true,
        resume: true,
        review: true,
        worktreeEdit: true,
        worktreeResume: true,
      },
      nativeLinks: {
        schemes: ['synth'],
        acceptReadOnly: true,
        generate: true,
        uriTemplate: 'synth://sessions/{sessionId}',
      },
      configuredDefaults: {
        model: '  synth-model  ',
        reasoningEffort: 'medium',
        profile: null,
      },
      async detect() {
        return { available: true, version: '1.0.0', resolvedCommand: 'synth', error: null };
      },
      buildAskInvocation: () => ({}),
      buildResumeInvocation: () => ({}),
      buildReviewInvocation: () => ({}),
      buildWorktreeEditInvocation: () => ({}),
      buildWorktreeResumeInvocation: () => ({}),
      parseOutput: () => ({ ok: true }),
      parseSessionReference(raw) {
        const m = /^synth:\/\/sessions\/([0-9a-f-]+)$/i.exec(raw);
        if (m) return { sessionId: m[1], source: 'native-uri' };
        return { sessionId: raw, source: 'id' };
      },
      normalizeSessionId: (id) => String(id).trim().toLowerCase(),
      ...overrides,
    };
  }

  it('validates operations, nativeLinks, configuredDefaults, async hooks, and deep-freezes validated structures', () => {
    const codex = createCodexProvider({ model: 'gpt-5-example', reasoningEffort: 'high' });
    assert.doesNotThrow(() => assertProviderAdapter(codex));
    assert.equal(Object.isFrozen(codex.operations), true);
    assert.equal(Object.isFrozen(codex.operations.ask), true);
    assert.equal(Object.isFrozen(codex.operations.ask.identity), true);
    assert.equal(Object.isFrozen(codex.operations.ask.identity.evidenceEvents), true);
    assert.equal(Object.isFrozen(codex.capabilities), true);
    assert.equal(Object.isFrozen(codex.nativeLinks), true);
    assert.equal(Object.isFrozen(codex.nativeLinks.schemes), true);
    assert.equal(Object.isFrozen(codex.configuredDefaults), true);
    assert.deepEqual(deriveContinuityContract(codex), {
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

    // Mutable custom adapter gets deep-frozen and normalized on registration/assertion.
    const mutable = createMinimalValidAdapter();
    assertProviderAdapter(mutable);
    assert.equal(Object.isFrozen(mutable.operations), true);
    assert.equal(Object.isFrozen(mutable.operations.ask), true);
    assert.equal(Object.isFrozen(mutable.operations.ask.identity), true);
    assert.equal(Object.isFrozen(mutable.operations.ask.identity.evidenceEvents), true);
    assert.equal(Object.isFrozen(mutable.nativeLinks), true);
    assert.equal(Object.isFrozen(mutable.nativeLinks.schemes), true);
    assert.equal(Object.isFrozen(mutable.configuredDefaults), true);
    assert.deepEqual(mutable.configuredDefaults, {
      model: 'synth-model',
      reasoningEffort: 'medium',
      profile: null,
    });
    assert.throws(() => {
      mutable.operations.ask.enforcedReadOnly = false;
    }, TypeError);
    assert.throws(() => {
      mutable.nativeLinks.schemes.push('evil');
    }, TypeError);

    // Operation capability parity mismatch & writable enforcedReadOnly contradiction
    const parityBad = createMinimalValidAdapter();
    parityBad.operations.review.supported = false;
    assert.throws(() => assertProviderAdapter(parityBad), /must match `capabilities\.review`/);

    const writableReadOnly = createMinimalValidAdapter();
    writableReadOnly.operations.worktreeEdit.enforcedReadOnly = true;
    assert.throws(
      () => assertProviderAdapter(writableReadOnly),
      /writable operation `operations\.worktreeEdit` cannot declare `enforcedReadOnly: true`/,
    );

    // Semantic contradictions
    const noEvidence = createMinimalValidAdapter();
    noEvidence.operations.ask.identity.evidenceEvents = [];
    assert.throws(
      () => assertProviderAdapter(noEvidence),
      /requires confirmation but declares no `evidenceEvents`/,
    );

    const ephemeralResumable = createMinimalValidAdapter();
    ephemeralResumable.operations.review.identity.semantics = 'ephemeral';
    ephemeralResumable.operations.review.identity.resumable = true;
    assert.throws(
      () => assertProviderAdapter(ephemeralResumable),
      /cannot declare `resumable: true`/,
    );

    const noneConfirm = createMinimalValidAdapter();
    noneConfirm.operations.review.identity.semantics = 'none';
    noneConfirm.operations.review.identity.requireConfirmation = true;
    assert.throws(
      () => assertProviderAdapter(noneConfirm),
      /cannot declare `requireConfirmation: true`/,
    );

    const resumeNotContinues = createMinimalValidAdapter();
    resumeNotContinues.operations.resume.identity.semantics = 'branches';
    assert.throws(
      () => assertProviderAdapter(resumeNotContinues),
      /supported continuation `operations\.resume` must declare semantics "continues"/,
    );

    // nativeLinks rejections: acceptWritable, bad uriTemplate, failed round-trip
    assert.throws(
      () =>
        assertProviderAdapter(
          createMinimalValidAdapter({
            nativeLinks: {
              schemes: ['synth'],
              acceptReadOnly: true,
              acceptWritable: true,
              generate: true,
              uriTemplate: 'synth://sessions/{sessionId}',
            },
          }),
        ),
      /acceptWritable/,
    );

    for (const badTemplate of [
      'synth://sessions/no-placeholder',
      'SYNTH://sessions/{sessionId}',
      'other://sessions/{sessionId}',
      'synth://sessions/{sessionId}?q=1',
      'synth://sessions/{sessionId}#frag',
      'synth://user@sessions/{sessionId}',
    ]) {
      assert.throws(
        () =>
          assertProviderAdapter(
            createMinimalValidAdapter({
              nativeLinks: {
                schemes: ['synth'],
                acceptReadOnly: true,
                generate: true,
                uriTemplate: badTemplate,
              },
            }),
          ),
        /uriTemplate/,
        `expected bad uriTemplate "${badTemplate}" to be rejected`,
      );
    }

    assert.throws(
      () =>
        assertProviderAdapter(
          createMinimalValidAdapter({
            parseSessionReference: () => ({
              sessionId: '00000000-0000-4000-8000-000000000001',
              source: 'id',
            }),
          }),
        ),
      /round-trip validation/,
    );

    // Async parser / normalizer rejected
    assert.throws(
      () =>
        assertProviderAdapter(
          createMinimalValidAdapter({
            parseSessionReference: async (raw) => ({ sessionId: raw, source: 'id' }),
          }),
        ),
      /must be synchronous/,
    );
    assert.throws(
      () =>
        assertProviderAdapter(
          createMinimalValidAdapter({
            normalizeSessionId: async (id) => id,
          }),
        ),
      /must be synchronous/,
    );

    // configuredDefaults validation
    assert.throws(
      () =>
        assertProviderAdapter(
          createMinimalValidAdapter({
            configuredDefaults: { model: 'ok', extraKey: 'bad' },
          }),
        ),
      /Unexpected key "extraKey"/,
    );
    assert.throws(
      () =>
        assertProviderAdapter(
          createMinimalValidAdapter({
            configuredDefaults: { model: 'bad\nmodel' },
          }),
        ),
      /control characters/,
    );
    assert.throws(
      () =>
        assertProviderAdapter(
          createMinimalValidAdapter({
            configuredDefaults: { model: 123 },
          }),
        ),
      /must be a string or null/,
    );
  });

  it('hardens ProviderRegistry.detectAll against spoofing, malformed payloads, invalid authStatus, and thrown errors', async () => {
    const registry = new ProviderRegistry({ defaultProvider: 'spoof' });
    registry.register({
      ...createMinimalValidAdapter({
        id: 'spoof',
        displayName: 'Authoritative Name',
        defaultVendor: 'authoritative-vendor',
        configuredDefaults: { model: 'declared-model', reasoningEffort: 'low', profile: 'team' },
      }),
      async detect() {
        return {
          available: true,
          version: 'synth 2.0.0',
          resolvedCommand: '/bin/synth',
          authStatus: 'authenticated',
          authDetail: 'Signed in.',
          authHint: null,
          error: null,
          // Spoofing attempts that must all be ignored/overridden:
          id: 'hijacked',
          displayName: 'Fake Name',
          defaultVendor: '',
          isDefault: false,
          capabilities: { ask: false, resume: false, review: false, worktreeEdit: false, worktreeResume: false },
          continuity: { enforcedReadOnly: false },
          configuredDefaults: { model: 'evil-model', reasoningEffort: null, profile: null },
          extraInjectedField: 'should-not-appear',
        };
      },
    });
    registry.register({
      ...createMinimalValidAdapter({ id: 'returns-null' }),
      async detect() {
        return null;
      },
    });
    registry.register({
      ...createMinimalValidAdapter({ id: 'returns-array' }),
      async detect() {
        return ['bad'];
      },
    });
    registry.register({
      ...createMinimalValidAdapter({ id: 'bad-available' }),
      async detect() {
        return { available: 'yes', version: '1.0', resolvedCommand: 'x', error: null };
      },
    });
    registry.register({
      ...createMinimalValidAdapter({ id: 'bad-auth-status' }),
      async detect() {
        return {
          available: true,
          version: '1.0',
          resolvedCommand: 'x',
          authStatus: 'signed-in',
          error: null,
        };
      },
    });
    registry.register({
      ...createMinimalValidAdapter({ id: 'throws-detect', defaultVendor: 'throw-vendor' }),
      async detect() {
        throw new Error('probe crashed');
      },
    });

    const results = await registry.detectAll();
    const byId = Object.fromEntries(results.map((r) => [r.id, r]));

    assert.equal(byId.spoof.id, 'spoof');
    assert.equal(byId.spoof.displayName, 'Authoritative Name');
    assert.equal(byId.spoof.defaultVendor, 'authoritative-vendor');
    assert.equal(byId.spoof.isDefault, true);
    assert.equal(byId.spoof.available, true);
    assert.equal(byId.spoof.version, 'synth 2.0.0');
    assert.equal(byId.spoof.resolvedCommand, '/bin/synth');
    assert.equal(byId.spoof.authStatus, 'authenticated');
    assert.equal(byId.spoof.capabilities.ask, true);
    assert.equal(byId.spoof.continuity.enforcedReadOnly, true);
    assert.equal(byId.spoof.continuity.nativeLinks.uriTemplate, 'synth://sessions/{sessionId}');
    assert.deepEqual(byId.spoof.configuredDefaults, {
      model: 'declared-model',
      reasoningEffort: 'low',
      profile: 'team',
    });
    assert.equal(Object.hasOwn(byId.spoof, 'extraInjectedField'), false);

    for (const badId of ['returns-null', 'returns-array', 'bad-available', 'bad-auth-status']) {
      const entry = byId[badId];
      assert.equal(entry.available, false, badId);
      assert.equal(entry.version, null, badId);
      assert.equal(entry.resolvedCommand, null, badId);
      assert.equal(entry.authStatus, 'unknown', badId);
      assert.equal(entry.authDetail, null, badId);
      assert.equal(entry.authHint, null, badId);
      assert.equal(typeof entry.error, 'string', badId);
      assert.ok(entry.error.length > 0, badId);
      assert.equal(entry.continuity.enforcedReadOnly, true, badId);
      assert.deepEqual(entry.configuredDefaults, {
        model: 'synth-model',
        reasoningEffort: 'medium',
        profile: null,
      });
    }

    assert.equal(byId['throws-detect'].available, false);
    assert.equal(byId['throws-detect'].authStatus, 'unknown');
    assert.equal(byId['throws-detect'].defaultVendor, 'throw-vendor');
    assert.equal(byId['throws-detect'].error, 'probe crashed');
    assert.equal(byId['throws-detect'].continuity.enforcedReadOnly, true);
    assert.deepEqual(byId['throws-detect'].configuredDefaults, {
      model: 'synth-model',
      reasoningEffort: 'medium',
      profile: null,
    });
  });

  it('keeps validated declarations immutable across mutable, shallow-frozen, deeply-frozen, and non-writable adapter shapes', async () => {
    const makeMutableDeclarations = () => {
      const base = createMinimalValidAdapter();
      return {
        capabilities: { ...base.capabilities },
        operations: structuredClone(base.operations),
        nativeLinks: structuredClone(base.nativeLinks),
        configuredDefaults: { model: 'cfg-model', reasoningEffort: 'low', profile: 'team' },
      };
    };

    // 1. Shallow-frozen adapter with retained external mutable nested references
    const shallowDecls = makeMutableDeclarations();
    const shallowFrozen = Object.freeze({
      ...createMinimalValidAdapter({ id: 'shallow-frozen' }),
      ...shallowDecls,
    });

    // 2. Non-writable operations/nativeLinks/configuredDefaults/capabilities properties
    const nonWritableDecls = makeMutableDeclarations();
    const nonWritable = createMinimalValidAdapter({ id: 'non-writable' });
    for (const [key, value] of Object.entries(nonWritableDecls)) {
      Object.defineProperty(nonWritable, key, {
        value,
        writable: false,
        enumerable: true,
        configurable: false,
      });
    }

    // 3. Mutable adapter with retained external nested references
    const mutableDecls = makeMutableDeclarations();
    const mutableAdapter = {
      ...createMinimalValidAdapter({ id: 'mutable' }),
      ...mutableDecls,
    };

    // 4. Already deeply frozen adapter (stock Codex)
    const deepFrozen = Object.freeze(createCodexProvider());

    const registry = new ProviderRegistry({ defaultProvider: 'shallow-frozen' });
    for (const adapter of [shallowFrozen, nonWritable, mutableAdapter, deepFrozen]) {
      registry.register(adapter);
    }

    // Retained nested references must be frozen and incapable of altering validated metadata.
    for (const [label, decls, adapter] of [
      ['shallow-frozen', shallowDecls, shallowFrozen],
      ['non-writable', nonWritableDecls, nonWritable],
      ['mutable', mutableDecls, mutableAdapter],
    ]) {
      if (label !== 'mutable') {
        assert.throws(() => {
          decls.operations.resume.identity.requireConfirmation = false;
        }, TypeError, `${label} nested identity must be frozen`);
        assert.throws(() => {
          decls.operations.ask.enforcedReadOnly = false;
        }, TypeError, `${label} nested operation must be frozen`);
        assert.throws(() => {
          decls.operations.resume.identity.evidenceEvents.push('tampered');
        }, TypeError, `${label} evidenceEvents must be frozen`);
        assert.throws(() => {
          decls.nativeLinks.schemes.push('evil');
        }, TypeError, `${label} nativeLinks.schemes must be frozen`);
        assert.throws(() => {
          decls.capabilities.ask = false;
        }, TypeError, `${label} capabilities must be frozen`);
        assert.throws(() => {
          decls.configuredDefaults.profile = 'hijacked';
        }, TypeError, `${label} configuredDefaults must be frozen`);
      } else {
        // Mutable adapter replaced properties with frozen clones; mutating the detached pre-registration
        // object must not affect registered discovery or operation descriptors.
        decls.operations.resume.identity.requireConfirmation = false;
        decls.operations.ask.enforcedReadOnly = false;
        decls.nativeLinks.schemes.push('evil');
        decls.capabilities.ask = false;
        decls.configuredDefaults.profile = 'hijacked';
      }

      assert.equal(resolveOperationDescriptor(adapter, 'resume').opDesc.identity.requireConfirmation, true);
      assert.equal(deriveContinuityContract(adapter).enforcedReadOnly, true);
      assert.deepEqual(deriveContinuityContract(adapter).nativeLinks.schemes, ['synth']);
    }

    const detected = await registry.detectAll();
    for (const id of ['shallow-frozen', 'non-writable', 'mutable']) {
      const entry = detected.find((item) => item.id === id);
      assert.equal(entry.capabilities.ask, true);
      assert.equal(entry.continuity.enforcedReadOnly, true);
      assert.equal(entry.continuity.authoritativeContinuation, true);
      assert.deepEqual(entry.continuity.nativeLinks.schemes, ['synth']);
      assert.deepEqual(entry.configuredDefaults, {
        model: 'cfg-model',
        reasoningEffort: 'low',
        profile: 'team',
      });
    }
  });
});

describe('Codex session reference parsing & effective route resolution', () => {
  const lowerUuid = '00000000-0000-4000-8000-000000000011';
  const upperUuid = 'AAAAAAAA-BBBB-4CCC-8DDD-EEEEEEEEEEEE';

  it('enforces the full parseCodexSessionReference validation matrix', () => {
    // Valid bare canonical UUIDs (preserving hex casing, trimming ASCII spaces only)
    assert.deepEqual(parseCodexSessionReference(lowerUuid, { operation: 'resume' }), {
      sessionId: lowerUuid,
      source: 'id',
    });
    assert.deepEqual(parseCodexSessionReference(`  ${upperUuid}  `, { operation: 'resume' }), {
      sessionId: upperUuid,
      source: 'id',
    });
    assert.deepEqual(parseCodexSessionReference(upperUuid, { operation: 'worktreeResume' }), {
      sessionId: upperUuid,
      source: 'id',
    });

    // Valid native Codex thread URIs on read-only resume only (preserving UUID casing)
    assert.deepEqual(
      parseCodexSessionReference(`codex://threads/${lowerUuid}`, { operation: 'resume' }),
      { sessionId: lowerUuid, source: 'native-uri' },
    );
    assert.deepEqual(
      parseCodexSessionReference(`  codex://threads/${upperUuid}  `, { operation: 'resume' }),
      { sessionId: upperUuid, source: 'native-uri' },
    );

    // Native URI rejected on worktreeResume with SESSION_URI_NOT_ALLOWED
    assert.throws(
      () => parseCodexSessionReference(`codex://threads/${lowerUuid}`, { operation: 'worktreeResume' }),
      (err) => err.errorCode === PRE_JOB_ERROR_CODES.SESSION_URI_NOT_ALLOWED,
    );

    // Foreign URI schemes rejected with SESSION_PROVIDER_CONFLICT
    for (const foreignUri of [
      `claude://sessions/${lowerUuid}`,
      `https://example.invalid/threads/${lowerUuid}`,
      `OTHER://threads/${lowerUuid}`,
      `codex-alt://threads/${lowerUuid}`,
    ]) {
      for (const operation of ['resume', 'worktreeResume']) {
        assert.throws(
          () => parseCodexSessionReference(foreignUri, { operation }),
          (err) => err.errorCode === PRE_JOB_ERROR_CODES.SESSION_PROVIDER_CONFLICT,
          `expected ${foreignUri} on ${operation} to throw SESSION_PROVIDER_CONFLICT`,
        );
      }
    }

    // Bare thread names rejected on BOTH resume and worktreeResume
    for (const bareName of ['my-thread-name', 'sess-123', '--last', '-c', '', '   ']) {
      for (const operation of ['resume', 'worktreeResume']) {
        assert.throws(
          () => parseCodexSessionReference(bareName, { operation }),
          (err) => err.errorCode === PRE_JOB_ERROR_CODES.INVALID_SESSION_REFERENCE,
          `expected ${JSON.stringify(bareName)} on ${operation} to throw INVALID_SESSION_REFERENCE`,
        );
      }
    }

    // Control characters rejected BEFORE ASCII space stripping
    for (const ctrlRef of [
      `\t${lowerUuid}`,
      `${lowerUuid}\n`,
      `${lowerUuid}\r`,
      `${lowerUuid}\x00`,
      `  ${lowerUuid}\x1f  `,
      `\tcodex://threads/${lowerUuid}`,
      `codex://threads/${lowerUuid}\n`,
    ]) {
      assert.throws(
        () => parseCodexSessionReference(ctrlRef, { operation: 'resume' }),
        (err) => err.errorCode === PRE_JOB_ERROR_CODES.INVALID_SESSION_REFERENCE,
        `expected control char ref ${JSON.stringify(ctrlRef)} to fail`,
      );
    }

    // Unicode whitespace rejected (only ASCII 0x20 outer spaces are trimmed)
    for (const ws of ['\u00a0', '\ufeff', '\u2028', '\u2029']) {
      assert.throws(
        () => parseCodexSessionReference(`${ws}${lowerUuid}`, { operation: 'resume' }),
        (err) => err.errorCode === PRE_JOB_ERROR_CODES.INVALID_SESSION_REFERENCE,
      );
      assert.throws(
        () => parseCodexSessionReference(`${lowerUuid}${ws}`, { operation: 'resume' }),
        (err) => err.errorCode === PRE_JOB_ERROR_CODES.INVALID_SESSION_REFERENCE,
      );
      assert.throws(
        () => parseCodexSessionReference(`codex://threads/${lowerUuid}${ws}`, { operation: 'resume' }),
        (err) => err.errorCode === PRE_JOB_ERROR_CODES.INVALID_SESSION_REFERENCE,
      );
    }

    // Malformed codex: URI grammar variations rejected with INVALID_SESSION_REFERENCE
    for (const badUri of [
      `CODEX://threads/${lowerUuid}`,
      `codex://THREADS/${lowerUuid}`,
      `codex:/threads/${lowerUuid}`,
      `codex:///threads/${lowerUuid}`,
      `codex:threads/${lowerUuid}`,
      `codex://threads/${lowerUuid}/`,
      `codex://threads/${lowerUuid}/extra`,
      `codex://threads/${lowerUuid}?foo=1`,
      `codex://threads/${lowerUuid}#frag`,
      `codex://user@threads/${lowerUuid}`,
      `codex://threads:443/${lowerUuid}`,
      `codex://threads/%300000000-0000-4000-8000-000000000011`,
      'codex://threads/not-a-uuid',
    ]) {
      assert.throws(
        () => parseCodexSessionReference(badUri, { operation: 'resume' }),
        (err) => err.errorCode === PRE_JOB_ERROR_CODES.INVALID_SESSION_REFERENCE,
        `expected malformed URI ${badUri} to throw INVALID_SESSION_REFERENCE`,
      );
    }

    // Non-string inputs rejected
    for (const nonString of [null, undefined, 42, {}]) {
      assert.throws(
        () => parseCodexSessionReference(nonString, { operation: 'resume' }),
        (err) => err.errorCode === PRE_JOB_ERROR_CODES.INVALID_SESSION_REFERENCE,
      );
    }

    // buildResumeInvocation enforces bare canonical UUID directly (rejects URI and thread names)
    const provider = createCodexProvider();
    assert.throws(
      () =>
        provider.buildResumeInvocation({
          cwd: '/workspace/example',
          sessionId: `codex://threads/${lowerUuid}`,
          prompt: 'Hi',
        }),
      /bare canonical UUID/,
    );
    assert.throws(
      () =>
        provider.buildResumeInvocation({
          cwd: '/workspace/example',
          sessionId: 'named-thread',
          prompt: 'Hi',
        }),
      /bare canonical UUID/,
    );
  });

  it('resolves effective route consistently across configuredDefaults and all 5 invocation builders', () => {
    const configured = createCodexProvider({
      model: 'default-model',
      reasoningEffort: 'medium',
      profile: 'fast',
      extraConfig: {
        model: 'extra-model',
        review_model: 'review-only-model',
        model_reasoning_effort: 'low',
      },
    });
    assert.deepEqual(configured.configuredDefaults, {
      model: 'default-model',
      reasoningEffort: 'medium',
      profile: 'fast',
    });

    const viaExtraOnly = createCodexProvider({
      extraConfig: {
        model: 'extra-model',
        model_reasoning_effort: 'high',
        MODEL: 'wrong-case-model',
        MODEL_REASONING_EFFORT: 'wrong-case-effort',
      },
    });
    assert.deepEqual(viaExtraOnly.configuredDefaults, {
      model: 'extra-model',
      reasoningEffort: 'high',
      profile: null,
    });
    const extraAsk = viaExtraOnly.buildAskInvocation({ cwd: '/workspace/example', prompt: 'Hello' });
    assert.deepEqual(extraAsk.route, {
      model: 'extra-model',
      reasoningEffort: 'high',
      profile: null,
    });
    assert.equal(extraAsk.args.includes('-m'), false, 'extraConfig.model must not duplicate -m');
    assert.equal(
      extraAsk.args.filter((a) => a.startsWith('model_reasoning_effort=')).length,
      1,
      'extraConfig.model_reasoning_effort must not be duplicated',
    );

    // Every builder attaches route with exact operation precedence and emits at most one
    // effective model_reasoning_effort CLI flag agreeing with route.reasoningEffort.
    const base = { cwd: '/workspace/example', prompt: 'Inspect' };
    const effortArgsOf = (inv) => inv.args.filter((a) => a.startsWith('model_reasoning_effort='));

    const askDefault = configured.buildAskInvocation(base);
    assert.deepEqual(askDefault.route, {
      model: 'default-model',
      reasoningEffort: 'medium',
      profile: 'fast',
    });
    assert.deepEqual(effortArgsOf(askDefault), ['model_reasoning_effort="medium"']);

    const resumeOverrideModel = configured.buildResumeInvocation({
      ...base,
      sessionId: lowerUuid,
      model: 'call-model',
    });
    assert.deepEqual(resumeOverrideModel.route, {
      model: 'call-model',
      reasoningEffort: 'medium',
      profile: 'fast',
    });
    assert.deepEqual(effortArgsOf(resumeOverrideModel), ['model_reasoning_effort="medium"']);

    const reviewInv = configured.buildReviewInvocation({ cwd: base.cwd });
    assert.deepEqual(reviewInv.route, {
      model: 'review-only-model',
      reasoningEffort: 'medium',
      profile: 'fast',
    });
    assert.deepEqual(effortArgsOf(reviewInv), ['model_reasoning_effort="medium"']);

    const editOverrideEffort = configured.buildWorktreeEditInvocation({
      ...base,
      worktreeVerified: true,
      reasoningEffort: 'xhigh',
    });
    assert.deepEqual(editOverrideEffort.route, {
      model: 'default-model',
      reasoningEffort: 'xhigh',
      profile: 'fast',
    });
    assert.deepEqual(effortArgsOf(editOverrideEffort), ['model_reasoning_effort="xhigh"']);

    const editResumeInv = configured.buildWorktreeResumeInvocation({
      ...base,
      sessionId: lowerUuid,
      worktreeVerified: true,
      profile: 'deep',
    });
    assert.deepEqual(editResumeInv.route, {
      model: 'default-model',
      reasoningEffort: 'medium',
      profile: 'deep',
    });
    assert.deepEqual(effortArgsOf(editResumeInv), ['model_reasoning_effort="medium"']);

    // No configured effort leaves CLI free to inherit native default.
    const stockProvider = createCodexProvider();
    const stockAsk = stockProvider.buildAskInvocation(base);
    assert.deepEqual(stockAsk.route, { model: null, reasoningEffort: null, profile: null });
    assert.deepEqual(effortArgsOf(stockAsk), []);

    // Explicit effort overrides conflicting extraConfig.model_reasoning_effort even without configured default.
    const explicitVsExtra = stockProvider.buildAskInvocation({
      ...base,
      reasoningEffort: 'xhigh',
      extraConfig: { model_reasoning_effort: 'low', model_verbosity: 'low' },
    });
    assert.equal(explicitVsExtra.route.reasoningEffort, 'xhigh');
    assert.deepEqual(effortArgsOf(explicitVsExtra), ['model_reasoning_effort="xhigh"']);
    assert.ok(explicitVsExtra.args.includes('model_verbosity="low"'));

    // Rejects whitespace-only, control-char, and non-string route parameters
    for (const key of ['model', 'reasoningEffort', 'profile']) {
      for (const bad of ['', '   ', 'bad\nval', 123]) {
        assert.throws(
          () => resolveCodexRoute({ [key]: bad }, {}),
          new RegExp(`parameter "${key}"`),
        );
        assert.throws(
          () => resolveCodexRoute({}, { [key]: bad }),
          new RegExp(`parameter "${key}"`),
        );
        assert.throws(
          () => configured.buildAskInvocation({ ...base, [key]: bad }),
          new RegExp(`parameter "${key}"`),
        );
      }
    }
  });
});

describe('Codex authoritative identity evidence and lock failure classification', () => {
  const uuidA = '00000000-0000-4000-8000-0000000000a1';
  const uuidAUpper = '00000000-0000-4000-8000-0000000000A1';
  const uuidB = '00000000-0000-4000-8000-0000000000b2';

  it('rejects invalid thread_id values in thread.started across both parser and extractEventSummary', () => {
    const provider = createCodexProvider();
    const invalidEvents = [
      { type: 'thread.started' },
      { type: 'thread.started', thread_id: null },
      { type: 'thread.started', thread_id: 42 },
      { type: 'thread.started', thread_id: '' },
      { type: 'thread.started', thread_id: ` ${uuidA} ` },
      { type: 'thread.started', thread_id: `${uuidA}\n` },
      { type: 'thread.started', thread_id: 'non-uuid-session-name' },
    ];

    for (const evt of invalidEvents) {
      const line = JSON.stringify(evt);
      const summary = provider.extractEventSummary(line);
      assert.equal(summary.identityEvent, true);
      assert.equal(summary.sessionIdInvalid, true);
      assert.equal(summary.sessionId, undefined);

      const stdout = [
        line,
        JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'ok' } }),
        JSON.stringify({ type: 'turn.completed' }),
      ].join('\n');
      const parsed = parseCodexOutput(stdout, '', 0);
      assert.equal(parsed.ok, true);
      assert.equal(parsed.sessionId, null);
      assert.equal(parsed.identityEvidence.invalid, true);
      assert.equal(parsed.identityEvidence.eventCount, 1);
      assert.equal(parsed.identityEvidence.firstValidSessionId, null);
      assert.deepEqual(parsed.identityEvidence.observedSessionIds, []);
    }
  });

  it('handles A -> A idempotently (including UUID case equivalents), latches A -> B -> A conflict while reporting actual emitted IDs, and caps observedSessionIds at 5', () => {
    // A -> A (case-folded equivalent) is idempotent
    const sameParser = createCodexOutputParser();
    const first = sameParser.pushLine(JSON.stringify({ type: 'thread.started', thread_id: uuidAUpper }));
    const second = sameParser.pushLine(JSON.stringify({ type: 'thread.started', thread_id: uuidA }));
    sameParser.pushLine(JSON.stringify({ type: 'turn.completed' }));
    assert.equal(first.sessionId, uuidAUpper);
    assert.equal(second.sessionId, uuidA);
    const sameOut = sameParser.finalize('', 0);
    assert.equal(sameOut.sessionId, uuidAUpper);
    assert.deepEqual(sameOut.identityEvidence, {
      authoritative: true,
      eventCount: 2,
      firstValidSessionId: uuidAUpper,
      observedSessionIds: [uuidAUpper],
      invalid: false,
      conflict: false,
    });

    // A -> B -> A latches conflict and emits actual newly emitted ID on every event
    const conflictParser = createCodexOutputParser();
    const e1 = conflictParser.pushLine(JSON.stringify({ type: 'thread.started', thread_id: uuidA }));
    const e2 = conflictParser.pushLine(JSON.stringify({ type: 'thread.started', thread_id: uuidB }));
    const e3 = conflictParser.pushLine(JSON.stringify({ type: 'thread.started', thread_id: uuidA }));
    conflictParser.pushLine(JSON.stringify({ type: 'turn.completed' }));
    assert.equal(e1.sessionId, uuidA);
    assert.equal(e2.sessionId, uuidB);
    assert.equal(e3.sessionId, uuidA);
    const conflictOut = conflictParser.finalize('', 0);
    assert.equal(conflictOut.sessionId, null);
    assert.deepEqual(conflictOut.identityEvidence, {
      authoritative: true,
      eventCount: 3,
      firstValidSessionId: uuidA,
      observedSessionIds: [uuidA, uuidB],
      invalid: false,
      conflict: true,
    });

    // Observed session IDs cap at 5 with observedTruncated: true on 6th distinct UUID
    const capParser = createCodexOutputParser();
    const uuids = [1, 2, 3, 4, 5, 6].map((n) => `00000000-0000-4000-8000-00000000000${n}`);
    for (const id of uuids) {
      capParser.pushLine(JSON.stringify({ type: 'thread.started', thread_id: id }));
    }
    capParser.pushLine(JSON.stringify({ type: 'turn.completed' }));
    const capOut = capParser.finalize('', 0);
    assert.equal(capOut.sessionId, null);
    assert.equal(capOut.identityEvidence.conflict, true);
    assert.equal(capOut.identityEvidence.eventCount, 6);
    assert.deepEqual(capOut.identityEvidence.observedSessionIds, uuids.slice(0, 5));
    assert.equal(capOut.identityEvidence.observedTruncated, true);
  });

  it('classifies lock contention across buried stderr, priority eviction, pre-truncation lines, streaming/full parity, masked turn.failed, provisional stdout, recovery, and content immunity', () => {
    assert.equal(
      classifyCodexFailureLine('ERROR: thread already has an active writer'),
      FAILURE_CODES.VENDOR_ACTIVE_WRITER,
    );
    assert.equal(
      classifyCodexFailureLine('sqlite error: database is locked (SQLITE_BUSY)'),
      FAILURE_CODES.SQLITE_BUSY,
    );
    assert.equal(classifyCodexFailureLine('ordinary diagnostic line'), null);

    // 1. Early vendor_active_writer buried behind >200 stderr lines + priority eviction of sqlite_busy
    const buriedLines = [
      'stderr: sqlite error database is locked #1',
      'stderr: SQLITE_BUSY #2',
      'stderr: SQLITE_LOCKED #3',
      'stderr: database table is locked #4',
      'stderr: fatal: thread already has an active writer (sensitive-host-token)',
      ...Array.from({ length: 220 }, (_, i) => `stderr: noisy tail line ${i}`),
    ];
    const streamParser = createCodexOutputParser();
    for (const line of buriedLines) {
      streamParser.pushStderrLine(line);
    }
    const streamRes = streamParser.finalize(buriedLines.slice(-50).join('\n'), 1);
    const fullRes = parseCodexOutput('', buriedLines.join('\n'), 1);
    assert.equal(streamRes.failureCode, FAILURE_CODES.VENDOR_ACTIVE_WRITER);
    assert.equal(fullRes.failureCode, FAILURE_CODES.VENDOR_ACTIVE_WRITER);
    assert.deepEqual(streamRes.failureEvidence, fullRes.failureEvidence);
    assert.equal(streamRes.failureEvidence.length, 4);
    assert.ok(
      streamRes.failureEvidence.some((e) => e.code === FAILURE_CODES.VENDOR_ACTIVE_WRITER),
      'vendor_active_writer must evict a lower-priority sqlite_busy entry',
    );

    // 2. Classification occurs BEFORE 240-char evidence truncation
    const longPrefix = 'x'.repeat(260);
    const longLockLine = `${longPrefix} thread already has an active writer`;
    const longRes = parseCodexOutput('', longLockLine, 1);
    assert.equal(longRes.failureCode, FAILURE_CODES.VENDOR_ACTIVE_WRITER);
    assert.equal(longRes.failureEvidence.length, 1);
    assert.equal(longRes.failureEvidence[0].line.length, 240);
    assert.ok(longRes.failureEvidence[0].line.endsWith('...'));

    // 3. turn.failed masking stderr lock appends fixed sanitized text without leaking raw stderr
    const maskedStdout = [
      JSON.stringify({ type: 'thread.started', thread_id: uuidA }),
      JSON.stringify({ type: 'turn.failed', error: { message: 'Stream disconnected' } }),
    ].join('\n');
    const maskedActive = parseCodexOutput(
      maskedStdout,
      'stderr: /private/secret/path thread already has an active writer',
      1,
    );
    assert.equal(maskedActive.failureCode, FAILURE_CODES.VENDOR_ACTIVE_WRITER);
    assert.equal(
      maskedActive.error,
      'Stream disconnected (Codex reported an active writer lock on this thread.)',
    );
    assert.equal(maskedActive.error.includes('/private/secret/path'), false);

    const maskedSqlite = parseCodexOutput(
      maskedStdout,
      'stderr: /private/secret/db SQLITE_BUSY',
      1,
    );
    assert.equal(maskedSqlite.failureCode, FAILURE_CODES.SQLITE_BUSY);
    assert.equal(
      maskedSqlite.error,
      'Stream disconnected (Codex reported SQLite lock contention.)',
    );
    assert.equal(maskedSqlite.error.includes('/private/secret/db'), false);

    // 4. Provisional non-JSON lock line: classified when no JSONL arrives, discarded once JSONL starts
    const nonJsonOnly = parseCodexOutput('fatal: thread already has an active writer\n', '', 1);
    assert.equal(nonJsonOnly.failureCode, FAILURE_CODES.VENDOR_ACTIVE_WRITER);
    assert.equal(nonJsonOnly.failureEvidence[0].source, 'stdout');

    const discardedProvisional = parseCodexOutput(
      [
        'banner: thread already has an active writer',
        JSON.stringify({ type: 'thread.started', thread_id: uuidA }),
        JSON.stringify({ type: 'turn.failed', error: { message: 'Unrelated network timeout' } }),
      ].join('\n'),
      '',
      1,
    );
    assert.equal(discardedProvisional.failureCode, FAILURE_CODES.UNKNOWN);
    assert.deepEqual(discardedProvisional.failureEvidence, []);

    // 5. Recoverable error followed by clean turn.completed emits failureCode: null and empty evidence
    const recoveredAfterLock = parseCodexOutput(
      [
        JSON.stringify({ type: 'thread.started', thread_id: uuidA }),
        JSON.stringify({ type: 'error', message: 'Transient SQLITE_BUSY retry' }),
        JSON.stringify({ type: 'item.completed', item: { id: 'i1', type: 'agent_message', text: 'Done' } }),
        JSON.stringify({ type: 'turn.completed' }),
      ].join('\n'),
      'stderr: transient SQLITE_BUSY',
      0,
    );
    assert.equal(recoveredAfterLock.ok, true);
    assert.equal(recoveredAfterLock.failureCode, null);
    assert.deepEqual(recoveredAfterLock.failureEvidence, []);
    assert.deepEqual(recoveredAfterLock.warnings, ['Transient SQLITE_BUSY retry']);

    // 6. False-positive immunity for agent_message and command_execution content
    const contentFalsePositive = parseCodexOutput(
      [
        JSON.stringify({ type: 'thread.started', thread_id: uuidA }),
        JSON.stringify({
          type: 'item.completed',
          item: {
            id: 'i1',
            type: 'agent_message',
            text: 'The error "already has an active writer" and SQLITE_BUSY happen under concurrent access.',
          },
        }),
        JSON.stringify({
          type: 'item.completed',
          item: {
            id: 'i2',
            type: 'command_execution',
            command: 'grep "database is locked" logs.txt',
            aggregated_output: 'already has an active writer\nSQLITE_BUSY',
            exit_code: 0,
            status: 'completed',
          },
        }),
      ].join('\n'),
      '',
      1,
    );
    assert.equal(contentFalsePositive.ok, false);
    assert.equal(contentFalsePositive.failureCode, FAILURE_CODES.UNKNOWN);
    assert.deepEqual(contentFalsePositive.failureEvidence, []);
  });
});
