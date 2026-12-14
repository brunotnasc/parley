import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  DEFAULT_CONFIG,
  evaluateDelegationPolicy,
  getRepoRoot,
  loadConfig,
  parseDelegationDepth,
  resolveDefaultWorktreeRoot,
  resolveWorktreeRoot,
} from '../src/utils/config.mjs';

describe('loadConfig', () => {
  it('returns default config when local config file does not exist', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-cfg-missing-'));
    try {
      const cfg = loadConfig({ configPath: path.join(tmpDir, 'does-not-exist.json') });
      assert.equal(cfg.defaultProvider, DEFAULT_CONFIG.defaultProvider);
      assert.equal(cfg.defaultWaitMs, 45_000);
      assert.equal(cfg.defaultStatusWaitMs, 30_000);
      assert.equal(cfg.maxDelegationDepth, 1);
      assert.equal(cfg.preferredRuntime, 'host-native');
      assert.equal(Object.prototype.hasOwnProperty.call(cfg, 'reportUsage'), false);
      assert.equal(cfg.worktreeRoot, null);
      assert.equal(cfg.worktreeWarnThreshold, 10);
      assert.equal(cfg.providers.codex.model, null);
      assert.equal(cfg.meta.configPath, null);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('deep-merges local override JSON and clamps out-of-range wait windows', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-cfg-override-'));
    try {
      const cfgPath = path.join(tmpDir, 'config.json');
      fs.writeFileSync(
        cfgPath,
        JSON.stringify({
          defaultWaitMs: 999_999,
          defaultStatusWaitMs: 999_999,
          maxWaitMs: 120_000,
          providers: {
            codex: {
              model: 'o3',
              reasoningEffort: 'high',
            },
          },
        }),
        'utf8',
      );

      const cfg = loadConfig({ configPath: cfgPath });
      assert.equal(cfg.maxWaitMs, 120_000);
      assert.equal(cfg.defaultWaitMs, 120_000);
      assert.equal(cfg.defaultStatusWaitMs, 120_000);
      assert.equal(cfg.providers.codex.command, 'codex');
      assert.equal(cfg.providers.codex.model, 'o3');
      assert.equal(cfg.providers.codex.reasoningEffort, 'high');
      assert.equal(cfg.meta.configPath, cfgPath);

      const zeroStatusPath = path.join(tmpDir, 'zero-status-wait.json');
      fs.writeFileSync(zeroStatusPath, JSON.stringify({ defaultStatusWaitMs: 0 }), 'utf8');
      assert.equal(loadConfig({ configPath: zeroStatusPath }).defaultStatusWaitMs, 0);

      const fallbackClampPath = path.join(tmpDir, 'fallback-clamp.json');
      fs.writeFileSync(
        fallbackClampPath,
        JSON.stringify({ maxWaitMs: 1_000, defaultWaitMs: null, defaultStatusWaitMs: null }),
        'utf8',
      );
      const clampedFallback = loadConfig({ configPath: fallbackClampPath });
      assert.equal(clampedFallback.maxWaitMs, 1_000);
      assert.equal(clampedFallback.defaultWaitMs, 1_000);
      assert.equal(clampedFallback.defaultStatusWaitMs, 1_000);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('throws a clear error on malformed JSON config', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-cfg-bad-'));
    try {
      const cfgPath = path.join(tmpDir, 'bad.json');
      fs.writeFileSync(cfgPath, '{ invalid json', 'utf8');
      assert.throws(() => loadConfig({ configPath: cfgPath }), /Failed to parse Parley config/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('validates maxDelegationDepth strictly (accepts 0..16, rejects invalid values)', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-cfg-depth-'));
    try {
      const zeroPath = path.join(tmpDir, 'zero.json');
      fs.writeFileSync(zeroPath, JSON.stringify({ maxDelegationDepth: 0 }), 'utf8');
      assert.equal(loadConfig({ configPath: zeroPath }).maxDelegationDepth, 0);

      const twoPath = path.join(tmpDir, 'two.json');
      fs.writeFileSync(twoPath, JSON.stringify({ maxDelegationDepth: 2 }), 'utf8');
      assert.equal(loadConfig({ configPath: twoPath }).maxDelegationDepth, 2);

      for (const badValue of [-1, 1.5, '1', null, 99]) {
        const badPath = path.join(tmpDir, 'bad-depth.json');
        fs.writeFileSync(badPath, JSON.stringify({ maxDelegationDepth: badValue }), 'utf8');
        assert.throws(
          () => loadConfig({ configPath: badPath }),
          /maxDelegationDepth.*integer between 0 and 16/,
        );
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('validates preferredRuntime strictly and silently ignores legacy reportUsage keys', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-cfg-routing-'));
    try {
      const okPath = path.join(tmpDir, 'ok.json');
      fs.writeFileSync(okPath, JSON.stringify({ preferredRuntime: 'external', reportUsage: false }), 'utf8');
      const ok = loadConfig({ configPath: okPath });
      assert.equal(ok.preferredRuntime, 'external');
      assert.equal(Object.prototype.hasOwnProperty.call(ok, 'reportUsage'), false);

      for (const badRuntime of ['local', 'cli', 'HOST-NATIVE', '', null, 123]) {
        const badPath = path.join(tmpDir, 'bad-runtime.json');
        fs.writeFileSync(badPath, JSON.stringify({ preferredRuntime: badRuntime }), 'utf8');
        assert.throws(
          () => loadConfig({ configPath: badPath }),
          /preferredRuntime.*host-native, external/,
          `expected preferredRuntime=${JSON.stringify(badRuntime)} to be rejected`,
        );
      }

      for (const legacyUsage of [true, false, 'false', 0, null]) {
        const legacyPath = path.join(tmpDir, 'legacy-usage.json');
        fs.writeFileSync(legacyPath, JSON.stringify({ reportUsage: legacyUsage }), 'utf8');
        const loaded = loadConfig({ configPath: legacyPath });
        assert.equal(Object.prototype.hasOwnProperty.call(loaded, 'reportUsage'), false);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('validates worktreeRoot and worktreeWarnThreshold strictly and resolves platform defaults', () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-cfg-wt-'));
    try {
      const customRoot = path.join(tmpDir, 'custom-worktrees');
      const okPath = path.join(tmpDir, 'ok.json');
      fs.writeFileSync(
        okPath,
        JSON.stringify({ worktreeRoot: customRoot, worktreeWarnThreshold: 0 }),
        'utf8',
      );
      const ok = loadConfig({ configPath: okPath });
      assert.equal(ok.worktreeRoot, path.resolve(customRoot));
      assert.equal(ok.worktreeWarnThreshold, 0);
      assert.equal(resolveWorktreeRoot(ok), path.resolve(customRoot));

      // Relative worktreeRoot resolves against Parley install root, not process.cwd()
      const relPath = path.join(tmpDir, 'rel.json');
      fs.writeFileSync(relPath, JSON.stringify({ worktreeRoot: 'local/wt-custom' }), 'utf8');
      const rel = loadConfig({ configPath: relPath });
      assert.equal(rel.worktreeRoot, path.resolve(getRepoRoot(), 'local/wt-custom'));

      for (const badRoot of ['', '   ', 'C:worktrees', 'd:rel\\wt', 'bad\npath', 42, true]) {
        const badPath = path.join(tmpDir, 'bad-root.json');
        fs.writeFileSync(badPath, JSON.stringify({ worktreeRoot: badRoot }), 'utf8');
        assert.throws(() => loadConfig({ configPath: badPath }), /worktreeRoot/);
      }

      for (const badThresh of [-1, 1.5, '10', null, false]) {
        const badPath = path.join(tmpDir, 'bad-thresh.json');
        fs.writeFileSync(badPath, JSON.stringify({ worktreeWarnThreshold: badThresh }), 'utf8');
        assert.throws(() => loadConfig({ configPath: badPath }), /worktreeWarnThreshold/);
      }

      assert.equal(
        resolveDefaultWorktreeRoot({
          platform: 'win32',
          env: { LOCALAPPDATA: 'C:\\Users\\example\\AppData\\Local' },
          homedir: 'C:\\Users\\example',
        }),
        path.win32.join('C:\\Users\\example\\AppData\\Local', 'parley', 'worktrees'),
      );
      assert.equal(
        resolveDefaultWorktreeRoot({
          platform: 'linux',
          env: { XDG_STATE_HOME: '/home/example/.state' },
          homedir: '/home/example',
        }),
        path.posix.join('/home/example/.state', 'parley', 'worktrees'),
      );
      // Relative XDG_STATE_HOME / LOCALAPPDATA must be rejected in favor of homedir defaults.
      assert.equal(
        resolveDefaultWorktreeRoot({
          platform: 'linux',
          env: { XDG_STATE_HOME: 'relative/state' },
          homedir: '/home/example',
        }),
        path.posix.join('/home/example', '.local', 'state', 'parley', 'worktrees'),
      );
      assert.equal(
        resolveDefaultWorktreeRoot({
          platform: 'win32',
          env: { LOCALAPPDATA: 'relative\\appdata' },
          homedir: 'C:\\Users\\example',
        }),
        path.win32.join('C:\\Users\\example', 'AppData', 'Local', 'parley', 'worktrees'),
      );
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('never reads local/config.json from the current working directory (target workspace isolation)', () => {
    const workspaceDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-cfg-workspace-'));
    const originalCwd = process.cwd();
    const originalEnv = process.env.PARLEY_CONFIG;
    try {
      fs.mkdirSync(path.join(workspaceDir, 'local'));
      fs.writeFileSync(
        path.join(workspaceDir, 'local', 'config.json'),
        JSON.stringify({ preferredRuntime: 'not-a-runtime' }),
        'utf8',
      );
      delete process.env.PARLEY_CONFIG;
      process.chdir(workspaceDir);

      const cfg = loadConfig();
      const installConfigPath = path.join(getRepoRoot(), 'local', 'config.json');
      assert.ok(
        cfg.meta.configPath === null || cfg.meta.configPath === installConfigPath,
        `expected install-anchored config path, got ${cfg.meta.configPath}`,
      );

      // A relative PARLEY_CONFIG resolves against the install root, not the workspace cwd.
      process.env.PARLEY_CONFIG = 'config.example.json';
      const relativeCfg = loadConfig();
      assert.equal(relativeCfg.meta.configPath, path.join(getRepoRoot(), 'config.example.json'));

      // A non-empty PARLEY_CONFIG pointing to a missing file fails visibly instead of silently resetting policy.
      process.env.PARLEY_CONFIG = path.join('local', 'does-not-exist-policy.json');
      assert.throws(() => loadConfig(), /does not exist/);

      // Windows drive-relative forms resolve against a per-drive cwd and are rejected outright.
      for (const driveRelative of ['C:config.json', 'd:local\\config.json']) {
        process.env.PARLEY_CONFIG = driveRelative;
        assert.throws(() => loadConfig(), /drive-relative/);
      }

      // An explicit configPath option takes precedence and is not affected by a bad env value.
      const explicitPath = path.join(workspaceDir, 'explicit.json');
      fs.writeFileSync(explicitPath, JSON.stringify({ preferredRuntime: 'external' }), 'utf8');
      process.env.PARLEY_CONFIG = 'C:config.json';
      assert.equal(loadConfig({ configPath: explicitPath }).preferredRuntime, 'external');

      // An empty override keeps its historical meaning: load no config file.
      process.env.PARLEY_CONFIG = '';
      assert.equal(loadConfig().meta.configPath, null);
    } finally {
      process.chdir(originalCwd);
      if (originalEnv === undefined) {
        delete process.env.PARLEY_CONFIG;
      } else {
        process.env.PARLEY_CONFIG = originalEnv;
      }
      fs.rmSync(workspaceDir, { recursive: true, force: true });
    }
  });

  it('prefers ~/.parley/config.json over install fallback, anchors relative worktreeRoot to ~/.parley, and fails visibly on malformed home config', () => {
    const fakeHome = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-cfg-home-'));
    const parleyHome = path.join(fakeHome, '.parley');
    const homeCfgPath = path.join(parleyHome, 'config.json');
    try {
      // Missing ~/.parley/config.json falls back cleanly without throwing.
      const cleanEnv = { ...process.env };
      delete cleanEnv.PARLEY_CONFIG;
      const fallbackCfg = loadConfig({ homedir: fakeHome, env: cleanEnv });
      assert.equal(fallbackCfg.meta.parleyHome, parleyHome);

      // Present ~/.parley/config.json takes precedence and anchors relative worktreeRoot to ~/.parley.
      fs.mkdirSync(parleyHome, { recursive: true });
      fs.writeFileSync(
        homeCfgPath,
        JSON.stringify({ maxDelegationDepth: 0, worktreeRoot: 'worktrees' }),
        'utf8',
      );
      const loaded = loadConfig({ homedir: fakeHome, env: cleanEnv });
      assert.equal(loaded.meta.configPath, homeCfgPath);
      assert.equal(loaded.maxDelegationDepth, 0);
      assert.equal(loaded.worktreeRoot, path.resolve(parleyHome, 'worktrees'));

      // Malformed ~/.parley/config.json fails visibly (never silently falls back).
      fs.writeFileSync(homeCfgPath, '{ broken home json', 'utf8');
      assert.throws(() => loadConfig({ homedir: fakeHome, env: cleanEnv }), /Failed to parse Parley config/);

      // Windows case-insensitive PARLEY_CONFIG env lookup must still be honored.
      fs.writeFileSync(homeCfgPath, JSON.stringify({ maxDelegationDepth: 2 }), 'utf8');
      const lowerWinCfg = loadConfig({
        homedir: fakeHome,
        platform: 'win32',
        env: { parley_config: homeCfgPath },
      });
      assert.equal(lowerWinCfg.maxDelegationDepth, 2);
      assert.equal(lowerWinCfg.meta.configPath, homeCfgPath);
    } finally {
      fs.rmSync(fakeHome, { recursive: true, force: true });
    }
  });
});

describe('delegation depth parsing & policy', () => {
  it('defaults only undefined PARLEY_DEPTH to 0 and fails closed on empty or malformed values', () => {
    assert.deepEqual(parseDelegationDepth(undefined), { ok: true, depth: 0, error: null });
    assert.deepEqual(parseDelegationDepth('0'), { ok: true, depth: 0, error: null });
    assert.deepEqual(parseDelegationDepth('2'), { ok: true, depth: 2, error: null });
    assert.deepEqual(parseDelegationDepth(3), { ok: true, depth: 3, error: null });

    for (const invalid of ['', ' ', '-1', '+1', '1.5', ' 1 ', 'abc', '99999999999999999999', null]) {
      const parsed = parseDelegationDepth(invalid);
      assert.equal(parsed.ok, false, `expected ${JSON.stringify(invalid)} to fail closed`);
      assert.equal(parsed.depth, null);
    }
  });

  it('evaluates delegation allowance accurately across depth limits and fail-closed inputs', () => {
    const allowed = evaluateDelegationPolicy({ rawDepth: undefined, maxDelegationDepth: 1 });
    assert.equal(allowed.allowed, true);
    assert.equal(allowed.depth, 0);
    assert.equal(allowed.nextDepth, 1);

    const blocked = evaluateDelegationPolicy({ rawDepth: '1', maxDelegationDepth: 1 });
    assert.equal(blocked.allowed, false);
    assert.equal(blocked.depth, 1);
    assert.match(blocked.reason, /Recursive Parley delegation blocked/);

    const disabled = evaluateDelegationPolicy({ rawDepth: undefined, maxDelegationDepth: 0 });
    assert.equal(disabled.allowed, false);
    assert.match(disabled.reason, /maxDelegationDepth=0/);

    const malformed = evaluateDelegationPolicy({ rawDepth: 'nope', maxDelegationDepth: 2 });
    assert.equal(malformed.allowed, false);
    assert.equal(malformed.depth, null);
    assert.match(malformed.reason, /fail-closed/i);
  });
});
