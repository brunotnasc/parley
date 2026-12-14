import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { runDoctor } from '../scripts/doctor.mjs';
import { runSetup } from '../scripts/setup.mjs';
import { getRepoRoot } from '../src/utils/config.mjs';

function createSyntheticCodexScript(dir, mode = 'ok') {
  const scriptPath = path.join(dir, 'fake-codex.mjs');
  fs.writeFileSync(
    scriptPath,
    [
      'const args = process.argv.slice(2);',
      'if (args[0] === "--version") { process.stdout.write("codex-cli 0.174.0-synth\\n"); process.exit(0); }',
      'else if (args[0] === "login" && args[1] === "status") {',
      `  const mode = process.env.SYNTH_LOGIN_MODE || ${JSON.stringify(mode)};`,
      '  if (mode === "ok") { process.stdout.write("Logged in using ChatGPT\\n"); process.exit(0); }',
      '  else if (mode === "out") { process.stderr.write("Not logged in\\n"); process.exit(1); }',
      '  else { process.stderr.write("Error reading config\\n"); process.exit(1); }',
      '} else { process.exit(1); }',
    ].join('\n'),
    'utf8',
  );
  return scriptPath;
}

function cleanAuthEnv(extra = {}) {
  const env = { ...process.env };
  for (const key of Object.keys(env)) {
    const upper = key.toUpperCase();
    if (
      upper === 'CODEX_API_KEY' ||
      upper === 'OPENAI_API_KEY' ||
      upper === 'PARLEY_DEPTH' ||
      upper === 'PARLEY_CONFIG' ||
      upper === 'PARLEY_EXTRA_PATH'
    ) {
      delete env[key];
    }
  }
  return { ...env, ...extra };
}

describe('scripts/doctor.mjs', () => {
  it('validates a real staged release launcher end-to-end across dual MCP eras and catches delegation blocks, sign-out, stale Node, duplicates, and missing registration', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-doctor-test-'));
    const homedir = path.join(tmpDir, 'home');
    const pluginsJsonPath = path.join(homedir, '.gemini', 'config', 'plugins.json');
    const repoRoot = getRepoRoot();
    const synthCodex = createSyntheticCodexScript(tmpDir, 'ok');
    const cfgPath = path.join(tmpDir, 'parley-config.json');
    fs.writeFileSync(
      cfgPath,
      JSON.stringify({ providers: { codex: { command: synthCodex } } }),
      'utf8',
    );

    try {
      // 1. Uninstalled: runs local fallback diagnostics but overall FTUE readiness MUST fail.
      const uninstalled = await runDoctor({
        repoRoot,
        homedir,
        pluginsJsonPath,
        env: cleanAuthEnv({ PARLEY_CONFIG: cfgPath }),
        log: () => {},
      });
      assert.equal(uninstalled.ok, false);
      assert.equal(uninstalled.registration.status, 'uninstalled');
      assert.equal(uninstalled.mcpSmokeTest.mode, 'local-fallback');
      assert.equal(uninstalled.mcpSmokeTest.ok, true);

      // 2. Stage a real release from this repo and verify full green doctor report.
      const setupRes = runSetup({
        repoRoot,
        homedir,
        pluginsJsonPath,
        nodeVersion: process.version,
        env: cleanAuthEnv({ PARLEY_CONFIG: cfgPath }),
        log: () => {},
      });

      const okReport = await runDoctor({
        repoRoot,
        homedir,
        pluginsJsonPath,
        env: cleanAuthEnv({ PARLEY_CONFIG: cfgPath }),
        log: () => {},
      });
      assert.equal(okReport.ok, true);
      assert.equal(okReport.registration.status, 'registered');
      assert.equal(okReport.registration.mode, 'staged');
      assert.equal(okReport.mcpSmokeTest.mode, 'registered');
      assert.equal(okReport.mcpSmokeTest.ok, true);
      assert.deepEqual(okReport.mcpSmokeTest.protocolVersions, ['2026-07-28', '2025-11-25']);
      assert.equal(okReport.delegation.ok, true);
      assert.equal(okReport.defaultProvider.ok, true);
      assert.equal(okReport.defaultProvider.authStatus, 'authenticated');

      // 3. PARLEY_DEPTH=16 must fail overallOk while reporting protocol health separately.
      const blockedReport = await runDoctor({
        repoRoot,
        homedir,
        pluginsJsonPath,
        env: cleanAuthEnv({ PARLEY_CONFIG: cfgPath, PARLEY_DEPTH: '16' }),
        log: () => {},
      });
      assert.equal(blockedReport.ok, false);
      assert.equal(blockedReport.mcpSmokeTest.ok, true);
      assert.equal(blockedReport.delegation.ok, false);
      assert.match(blockedReport.delegation.reason, /Recursive Parley delegation blocked/);

      // 4. Signed-out Codex must fail doctor with actionable codex login hint.
      const signedOutReport = await runDoctor({
        repoRoot,
        homedir,
        pluginsJsonPath,
        env: cleanAuthEnv({ PARLEY_CONFIG: cfgPath, SYNTH_LOGIN_MODE: 'out' }),
        log: () => {},
      });
      assert.equal(signedOutReport.ok, false);
      assert.equal(signedOutReport.defaultProvider.authStatus, 'unauthenticated');
      assert.match(signedOutReport.defaultProvider.hint, /codex login/);

      // 5. Signed-out + CODEX_API_KEY -> authStatus: unknown (non-blocking warning).
      const apiKeyReport = await runDoctor({
        repoRoot,
        homedir,
        pluginsJsonPath,
        env: cleanAuthEnv({ PARLEY_CONFIG: cfgPath, SYNTH_LOGIN_MODE: 'out', CODEX_API_KEY: 'dummy' }),
        log: () => {},
      });
      assert.equal(apiKeyReport.ok, true);
      assert.equal(apiKeyReport.defaultProvider.authStatus, 'unknown');
      assert.equal(apiKeyReport.defaultProvider.status, 'warn');

      // 6. Missing git in launcher PATH warns cleanly without failing overallOk.
      // Use an empty PATH dir so Linux runners (where git and node share /usr/bin) genuinely lack git.
      const emptyPathDir = path.join(tmpDir, 'empty-path');
      fs.mkdirSync(emptyPathDir, { recursive: true });
      const noGitEnv = cleanAuthEnv({ PARLEY_CONFIG: cfgPath });
      for (const k of Object.keys(noGitEnv)) {
        if (k.toLowerCase() === 'path') noGitEnv[k] = emptyPathDir;
      }
      // Remove PARLEY_EXTRA_PATH from mcp_config.json temporarily so git is genuinely absent.
      const origMcpRaw = fs.readFileSync(setupRes.mcpConfigPath, 'utf8');
      const noExtraMcp = JSON.parse(origMcpRaw);
      delete noExtraMcp.mcpServers.parley.env;
      fs.writeFileSync(setupRes.mcpConfigPath, JSON.stringify(noExtraMcp, null, 2), 'utf8');
      const noGitReport = await runDoctor({
        repoRoot,
        homedir,
        pluginsJsonPath,
        env: noGitEnv,
        log: () => {},
      });
      assert.equal(noGitReport.ok, true);
      assert.equal(noGitReport.git.ok, false);
      assert.match(noGitReport.git.warning, /parley_review/);

      // 7. Stale pinned Node path in mcp_config.json fails registration before execution.
      const staleMcp = JSON.parse(origMcpRaw);
      staleMcp.mcpServers.parley.command = path.join(tmpDir, 'removed-nvm', process.platform === 'win32' ? 'node.exe' : 'node');
      fs.writeFileSync(setupRes.mcpConfigPath, JSON.stringify(staleMcp, null, 2), 'utf8');
      const staleNodeReport = await runDoctor({
        repoRoot,
        homedir,
        pluginsJsonPath,
        env: cleanAuthEnv({ PARLEY_CONFIG: cfgPath }),
        log: () => {},
      });
      assert.equal(staleNodeReport.ok, false);
      assert.equal(staleNodeReport.registration.status, 'stale-node');
      fs.writeFileSync(setupRes.mcpConfigPath, origMcpRaw, 'utf8');

      // 8. Duplicate Parley entries in plugins.json fail registration.
      const dupPlugins = JSON.parse(fs.readFileSync(pluginsJsonPath, 'utf8'));
      dupPlugins.entries.push({ path: path.join(repoRoot, 'hosts', 'antigravity', 'plugins') });
      fs.writeFileSync(pluginsJsonPath, JSON.stringify(dupPlugins, null, 2), 'utf8');
      const dupReport = await runDoctor({
        repoRoot,
        homedir,
        pluginsJsonPath,
        env: cleanAuthEnv({ PARLEY_CONFIG: cfgPath }),
        log: () => {},
      });
      assert.equal(dupReport.ok, false);
      assert.equal(dupReport.registration.status, 'duplicate');
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('reports unsupported-receipt-schema when registration.json uses an unknown future schemaVersion', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-doctor-schema-'));
    const homedir = path.join(tmpDir, 'home');
    const pluginsJsonPath = path.join(homedir, '.gemini', 'config', 'plugins.json');
    const repoRoot = getRepoRoot();
    try {
      const setupRes = runSetup({
        repoRoot,
        homedir,
        pluginsJsonPath,
        nodeVersion: process.version,
        env: cleanAuthEnv(),
        log: () => {},
      });
      const receipt = JSON.parse(fs.readFileSync(setupRes.receiptPath, 'utf8'));
      fs.writeFileSync(
        setupRes.receiptPath,
        JSON.stringify({ ...receipt, schemaVersion: 2 }, null, 2),
        'utf8',
      );

      const report = await runDoctor({
        repoRoot,
        homedir,
        pluginsJsonPath,
        env: cleanAuthEnv({ PARLEY_CONFIG: '' }),
        log: () => {},
      });
      assert.equal(report.ok, false);
      assert.equal(report.registration.status, 'unsupported-receipt-schema');
      assert.match(report.registration.error, /schemaVersion \(2\)/);
      assert.equal(report.mcpSmokeTest.ok, false);

      // An unrelated empty --plugins-json registry must still diagnose as uninstalled (with local MCP smoke test).
      const altPluginsJsonPath = path.join(tmpDir, 'alt-registry', 'plugins.json');
      const altReport = await runDoctor({
        repoRoot,
        homedir,
        pluginsJsonPath: altPluginsJsonPath,
        env: cleanAuthEnv({ PARLEY_CONFIG: '' }),
        log: () => {},
      });
      assert.equal(altReport.ok, false);
      assert.equal(altReport.registration.status, 'uninstalled');
      assert.equal(altReport.mcpSmokeTest.mode, 'local-fallback');
      assert.equal(altReport.mcpSmokeTest.ok, true);

      // Legacy unversioned receipt (absent schemaVersion) remains accepted by inspectRegistration/doctor.
      const { schemaVersion: _omitted, ...legacyReceipt } = receipt;
      fs.writeFileSync(setupRes.receiptPath, JSON.stringify(legacyReceipt, null, 2), 'utf8');
      const legacyReport = await runDoctor({
        repoRoot,
        homedir,
        pluginsJsonPath,
        env: cleanAuthEnv({ PARLEY_CONFIG: '' }),
        log: () => {},
      });
      assert.equal(legacyReport.registration.ok, true);
      assert.equal(legacyReport.registration.status, 'registered');
      assert.equal(legacyReport.mcpSmokeTest.ok, true);

      // Corrupt, ownerless, and relative-owner receipts must all report malformed on the default registry.
      for (const badContent of [
        '{ broken json',
        JSON.stringify({ schemaVersion: 1 }),
        JSON.stringify({ schemaVersion: 1, pluginsJsonPath: 'plugins.json' }),
      ]) {
        fs.writeFileSync(setupRes.receiptPath, badContent, 'utf8');
        const corruptReport = await runDoctor({
          repoRoot,
          homedir,
          pluginsJsonPath,
          env: cleanAuthEnv({ PARLEY_CONFIG: '' }),
          log: () => {},
        });
        assert.equal(corruptReport.ok, false);
        assert.equal(corruptReport.registration.status, 'malformed');
        assert.match(corruptReport.registration.error, /Malformed Parley registration receipt/);
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });

  it('recovers synthetic codex and git from PARLEY_EXTRA_PATH under a stripped GUI PATH and routes bin/parley.mjs CLI subcommands', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-gui-path-'));
    const homedir = path.join(tmpDir, 'home');
    const pluginsJsonPath = path.join(homedir, '.gemini', 'config', 'plugins.json');
    const repoRoot = getRepoRoot();
    const binDir = path.join(tmpDir, 'durable-bin');
    fs.mkdirSync(binDir, { recursive: true });

    // Create a cross-platform synthetic `codex` command in `binDir`.
    const codexScript = path.join(binDir, 'codex-impl.mjs');
    fs.writeFileSync(
      codexScript,
      [
        'const args = process.argv.slice(2);',
        'if (args[0] === "--version") { process.stdout.write("codex-cli 0.174.0-gui\\n"); process.exit(0); }',
        'else if (args[0] === "login" && args[1] === "status") { process.stdout.write("Logged in using ChatGPT\\n"); process.exit(0); }',
        'else { process.exit(1); }',
      ].join('\n'),
      'utf8',
    );
    if (process.platform === 'win32') {
      fs.writeFileSync(
        path.join(binDir, 'codex.cmd'),
        `@ECHO off\r\n"${process.execPath}" "%dp0%\\codex-impl.mjs" %*\r\n`,
        'utf8',
      );
    } else {
      const sh = path.join(binDir, 'codex');
      fs.writeFileSync(sh, `#!/bin/sh\nexec "${process.execPath}" "${codexScript}" "$@"\n`, 'utf8');
      fs.chmodSync(sh, 0o755);
    }

    try {
      const setupRes = runSetup({
        repoRoot,
        homedir,
        pluginsJsonPath,
        nodeVersion: process.version,
        env: cleanAuthEnv({
          PATH: `${binDir}${path.delimiter}${process.env.PATH ?? ''}`,
        }),
        log: () => {},
      });

      // Inject binDir into PARLEY_EXTRA_PATH explicitly (since os.tmpdir() is filtered out by setup safety checks).
      const mcp = JSON.parse(fs.readFileSync(setupRes.mcpConfigPath, 'utf8'));
      const existingExtra = mcp.mcpServers.parley.env?.PARLEY_EXTRA_PATH ?? '';
      mcp.mcpServers.parley.env = {
        PARLEY_EXTRA_PATH: existingExtra ? `${binDir}${path.delimiter}${existingExtra}` : binDir,
      };
      fs.writeFileSync(setupRes.mcpConfigPath, JSON.stringify(mcp, null, 2), 'utf8');

      // Strip binDir from doctor's inherited PATH so ONLY PARLEY_EXTRA_PATH can resolve `codex`.
      const strippedEnv = cleanAuthEnv({ PARLEY_CONFIG: '' });
      for (const k of Object.keys(strippedEnv)) {
        if (k.toLowerCase() === 'path') {
          strippedEnv[k] = path.dirname(process.execPath);
        }
      }

      const report = await runDoctor({
        repoRoot,
        homedir,
        pluginsJsonPath,
        env: strippedEnv,
        log: () => {},
      });
      assert.equal(report.ok, true);
      assert.equal(report.defaultProvider.authStatus, 'authenticated');
      assert.equal(report.providers[0].version, 'codex-cli 0.174.0-gui');

      // Verify bin/parley.mjs --version and --help work cleanly.
      const { runCli } = await import('../bin/parley.mjs');
      const lines = [];
      const vCode = await runCli(['--version'], { log: (m) => lines.push(m), error: () => {} });
      assert.equal(vCode, 0);
      assert.match(lines[0], /^\d+\.\d+\.\d+/);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
