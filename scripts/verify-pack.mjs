#!/usr/bin/env node
/**
 * End-to-end tarball allowlist and packed-install FTUE acceptance test.
 * Designed to run across Linux, macOS, and Windows in CI without vendor credentials.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getRepoRoot } from '../src/utils/config.mjs';
import { resolveCommand } from '../src/utils/exec.mjs';

const REPO_ROOT = getRepoRoot();
const IS_WIN = process.platform === 'win32';

function resolveNpmInvocation(env = process.env) {
  if (!IS_WIN) {
    return resolveCommand('npm', { env });
  }
  const candidates = [];
  if (process.env.npm_execpath && /\.(?:[cm]?js)$/i.test(process.env.npm_execpath)) {
    candidates.push(process.env.npm_execpath);
  }
  candidates.push(path.join(path.dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  const pathVal = env.PATH ?? env.Path ?? '';
  for (const dir of pathVal.split(path.delimiter).filter(Boolean)) {
    candidates.push(path.join(dir, 'node_modules', 'npm', 'bin', 'npm-cli.js'));
  }
  for (const candidate of candidates) {
    if (fs.existsSync(candidate)) {
      return { executable: process.execPath, prefixArgs: [candidate] };
    }
  }
  return resolveCommand('npm', { env });
}

function runNpm(args, { cwd = REPO_ROOT, env = process.env, timeoutMs = 60_000 } = {}) {
  const resolved = resolveNpmInvocation(env);
  const res = spawnSync(resolved.executable, [...resolved.prefixArgs, ...args], {
    cwd,
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
  });
  if (res.error) {
    throw new Error(`Failed to execute npm: ${res.error.message}`);
  }
  return res;
}

function runResolved(command, args, { cwd = REPO_ROOT, env = process.env, timeoutMs = 60_000 } = {}) {
  const resolved = resolveCommand(command, { env });
  const finalArgs = [...resolved.prefixArgs, ...args];
  const res = spawnSync(resolved.executable, finalArgs, {
    cwd,
    env,
    encoding: 'utf8',
    timeout: timeoutMs,
    windowsHide: true,
  });
  if (res.error) {
    throw new Error(`Failed to execute ${command}: ${res.error.message}`);
  }
  return res;
}

function runStdioMcpCall(command, args, env, requests) {
  return new Promise((resolve, reject) => {
    const child = spawn(command, args, {
      cwd: REPO_ROOT,
      env,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });
    const expectedIds = new Set(
      requests.filter((r) => r.id !== undefined && r.id !== null).map((r) => r.id),
    );
    let buf = '';
    let stderr = '';
    const messages = [];
    let closedStdin = false;

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Ignore.
      }
      reject(new Error(`Timed out waiting for MCP response. stderr=${stderr}`));
    }, 20_000);
    timer.unref();

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      buf += chunk;
      const lines = buf.split(/\r?\n/);
      buf = lines.pop() ?? '';
      for (const l of lines) {
        if (!l.trim()) continue;
        const msg = JSON.parse(l);
        messages.push(msg);
        if (msg.id !== undefined && msg.id !== null) expectedIds.delete(msg.id);
      }
      if (!closedStdin && expectedIds.size === 0) {
        closedStdin = true;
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
      if (buf.trim()) messages.push(JSON.parse(buf.trim()));
      resolve({ exitCode, stderr, messages });
    });

    child.stdin.write(`${requests.map((r) => JSON.stringify(r)).join('\n')}\n`);
  });
}

function createCleanBaseEnv(extra = {}) {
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

function setPathKey(env, newPathValue) {
  const out = { ...env };
  let replaced = false;
  for (const key of Object.keys(out)) {
    if (IS_WIN ? key.toLowerCase() === 'path' : key === 'PATH') {
      if (!replaced) {
        out[key] = newPathValue;
        replaced = true;
      } else {
        delete out[key];
      }
    }
  }
  if (!replaced) {
    out[IS_WIN ? 'Path' : 'PATH'] = newPathValue;
  }
  return out;
}

function createNodeOnlyBinDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  const target = path.join(dir, IS_WIN ? 'node.exe' : 'node');
  if (IS_WIN) {
    try {
      fs.linkSync(process.execPath, target);
    } catch {
      fs.copyFileSync(process.execPath, target);
    }
  } else {
    fs.symlinkSync(process.execPath, target);
  }
  return target;
}

function copyRepoForPackAudit(destDir) {
  const skipTop = new Set(['.git', 'node_modules', 'local', 'logs', 'transcripts']);
  fs.cpSync(REPO_ROOT, destDir, {
    recursive: true,
    filter: (src) => {
      const rel = path.relative(REPO_ROOT, src);
      if (!rel) return true;
      const firstSeg = rel.split(/[\\/]/)[0];
      return !skipTop.has(firstSeg);
    },
  });
}

function assertCleanTarballEntries(files, label) {
  const required = [
    'package.json',
    'bin/parley.mjs',
    'src/mcp/server.mjs',
    'src/council/rubrics/default.md',
    'src/council/rubrics/architecture.md',
    'src/council/rubrics/debugging.md',
    'src/council/rubrics/review.md',
    'src/utils/worktree.mjs',
    'src/utils/entry.mjs',
    'scripts/setup.mjs',
    'scripts/doctor.mjs',
    'hosts/antigravity/plugins/parley/plugin.json',
    'hosts/antigravity/plugins/parley/README.md',
    'hosts/antigravity/plugins/parley/assets/logo.svg',
    'hosts/antigravity/plugins/parley/mcp_config.example.json',
    'hosts/antigravity/plugins/parley/skills/parley/SKILL.md',
    'hosts/antigravity/plugins/parley/skills/council/SKILL.md',
    'config.example.json',
    'docs/architecture.md',
    'docs/compatibility.md',
    'docs/council-protocol.md',
    'docs/security.md',
    'CHANGELOG.md',
    'README.md',
    'CONTRIBUTING.md',
    'SECURITY.md',
    'LICENSE',
  ];
  for (const req of required) {
    assert.ok(files.includes(req), `[${label}] Expected tarball to include ${req}`);
  }

  for (const file of files) {
    assert.ok(!file.startsWith('tests/'), `[${label}] Tarball must exclude tests/: ${file}`);
    assert.ok(!file.startsWith('local/'), `[${label}] Tarball must exclude local/: ${file}`);
    assert.ok(file !== 'PLAN.md', `[${label}] Tarball must exclude PLAN.md`);
    assert.ok(file !== 'AGENTS.md', `[${label}] Tarball must exclude AGENTS.md`);
    assert.ok(file !== 'scripts/verify-pack.mjs', `[${label}] Tarball must exclude scripts/verify-pack.mjs`);
    assert.ok(!/(^|\/)mcp_config\.json$/.test(file), `[${label}] Tarball must exclude mcp_config.json: ${file}`);
    assert.ok(!/(^|\/)\.env(\.|$)/.test(file), `[${label}] Tarball must exclude .env* files: ${file}`);
    assert.ok(!/\.local\.[^/]+$/.test(file), `[${label}] Tarball must exclude *.local.* files: ${file}`);
    assert.ok(!/\.log$/.test(file), `[${label}] Tarball must exclude *.log files: ${file}`);
  }
}

function parsePackEntry(stdout) {
  const parsed = JSON.parse(stdout);
  if (Array.isArray(parsed)) {
    return parsed[0];
  }
  if (parsed && typeof parsed === 'object') {
    const entries = Object.values(parsed);
    if (entries.length > 0 && entries[0] && typeof entries[0] === 'object') {
      return entries[0];
    }
  }
  throw new Error('Unexpected `npm pack --json` output format.');
}

function verifyTarballAllowlist() {
  // 1. Audit the live checkout read-only (never writes into REPO_ROOT).
  const liveDry = runNpm(['pack', '--dry-run', '--ignore-scripts', '--json'], { cwd: REPO_ROOT });
  assert.equal(liveDry.status, 0, `npm pack --dry-run (live) failed: ${liveDry.stderr}`);
  const liveFiles = parsePackEntry(liveDry.stdout).files.map((f) => f.path.replace(/\\/g, '/'));
  assertCleanTarballEntries(liveFiles, 'live');

  // 2. Seed synthetic gitignored/private files inside a disposable copy and verify exclusion.
  const auditDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-pack-audit-'));
  try {
    copyRepoForPackAudit(auditDir);
    fs.writeFileSync(
      path.join(auditDir, 'hosts', 'antigravity', 'plugins', 'parley', 'mcp_config.json'),
      '{"mcpServers":{"parley":{"command":"node","args":["/dummy"]}}}\n',
      'utf8',
    );
    fs.writeFileSync(path.join(auditDir, 'src', '.env.local'), 'SECRET=do-not-pack\n', 'utf8');
    fs.writeFileSync(path.join(auditDir, 'docs', 'notes.local.md'), '# private local note\n', 'utf8');
    fs.writeFileSync(path.join(auditDir, 'src', 'debug.log'), 'trace\n', 'utf8');

    const copyDry = runNpm(['pack', '--dry-run', '--ignore-scripts', '--json'], { cwd: auditDir });
    assert.equal(copyDry.status, 0, `npm pack --dry-run (seeded copy) failed: ${copyDry.stderr}`);
    const copyFiles = parsePackEntry(copyDry.stdout).files.map((f) => f.path.replace(/\\/g, '/'));
    assertCleanTarballEntries(copyFiles, 'seeded-copy');
    assert.deepEqual(
      [...copyFiles].sort(),
      [...liveFiles].sort(),
      'Seeded gitignored/private files must not change the packed file list',
    );
    console.log(
      `[OK] Tarball allowlist verified (${liveFiles.length} files; mcp_config.json, .env.local, *.local.*, *.log excluded)`,
    );
  } finally {
    fs.rmSync(auditDir, { recursive: true, force: true });
  }
}

async function verifyPackedInstallLifecycle() {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-pack-e2e-'));
  try {
    const packDir = path.join(workDir, 'tarball');
    const prefix1 = path.join(workDir, 'prefix-1');
    const prefix2 = path.join(workDir, 'prefix-2');
    const fakeHome = path.join(workDir, 'home');
    const durableBin = path.join(fakeHome, '.local', 'bin');
    const nodeOnlyBin = path.join(workDir, 'node-only-bin');
    const scratchTmp = path.join(workDir, 'scratch-tmp');
    const workCwd = path.join(workDir, 'workspace');
    for (const d of [packDir, prefix1, prefix2, fakeHome, durableBin, scratchTmp, workCwd]) {
      fs.mkdirSync(d, { recursive: true });
    }
    const isolatedNode = createNodeOnlyBinDir(nodeOnlyBin);

    // 1. Pack the real npm tarball.
    const packRes = runNpm([
      'pack',
      '--ignore-scripts',
      '--pack-destination',
      packDir,
      '--json',
    ]);
    assert.equal(packRes.status, 0, `npm pack failed: ${packRes.stderr}`);
    const tarballName = parsePackEntry(packRes.stdout).filename;
    const tarballPath = path.join(packDir, tarballName);
    assert.ok(fs.existsSync(tarballPath), `Tarball not found: ${tarballPath}`);

    // 2. Create a synthetic `codex` CLI inside durableBin (~/.local/bin, outside scratchTmp).
    const codexScriptBody = [
      'const args = process.argv.slice(2);',
      'if (args[0] === "--version") { process.stdout.write("codex-cli 0.174.0-pack\\n"); process.exit(0); }',
      'else if (args[0] === "login" && args[1] === "status") {',
      '  const mode = process.env.SYNTH_LOGIN_MODE || "ok";',
      '  if (mode === "ok") { process.stdout.write("Logged in using ChatGPT\\n"); process.exit(0); }',
      '  process.stderr.write("Not logged in\\n"); process.exit(1);',
      '} else if (args[0] === "exec") {',
      '  let stdin = "";',
      '  process.stdin.setEncoding("utf8");',
      '  process.stdin.on("data", (c) => { stdin += c; });',
      '  process.stdin.on("end", () => {',
      '    process.stdout.write(JSON.stringify({ type: "thread.started", thread_id: "00000000-0000-4000-8000-000000000099" }) + "\\n");',
      '    process.stdout.write(JSON.stringify({ type: "item.completed", item: { id: "i1", type: "agent_message", text: "ECHO:" + stdin + "|DEPTH:" + (process.env.PARLEY_DEPTH ?? "unset") } }) + "\\n");',
      '    process.stdout.write(JSON.stringify({ type: "turn.completed", usage: { input_tokens: 10, output_tokens: 5 } }) + "\\n");',
      '    process.exit(0);',
      '  });',
      '} else { process.exit(2); }',
    ].join('\n');

    if (IS_WIN) {
      const codexImpl = path.join(durableBin, 'codex-impl.mjs');
      fs.writeFileSync(codexImpl, `${codexScriptBody}\n`, 'utf8');
      fs.writeFileSync(
        path.join(durableBin, 'codex.cmd'),
        `@ECHO off\r\n"${isolatedNode}" "%~dp0codex-impl.mjs" %*\r\n`,
        'utf8',
      );
    } else {
      const posixBin = path.join(durableBin, 'codex');
      fs.writeFileSync(posixBin, `#!/usr/bin/env node\n${codexScriptBody}\n`, 'utf8');
      fs.chmodSync(posixBin, 0o755);
    }

    // 3. Install tarball into prefix-1 and run staged `parley setup` from fakeHome.
    const npmCache = path.join(workDir, 'npm-cache');
    const install1 = runNpm([
      'install',
      '--prefix',
      prefix1,
      '--no-audit',
      '--no-fund',
      '--cache',
      npmCache,
      tarballPath,
    ]);
    assert.equal(install1.status, 0, `npm install prefix-1 failed: ${install1.stderr}`);

    const bin1 = path.join(prefix1, 'node_modules', '.bin', IS_WIN ? 'parley.cmd' : 'parley');
    assert.ok(fs.existsSync(bin1), `Expected parley bin at ${bin1}`);

    // Verify packed package.json and Antigravity plugin.json versions match identically.
    const installedPkgRoot = path.join(prefix1, 'node_modules', '@brunotnasc', 'parley');
    const packedPkg = JSON.parse(fs.readFileSync(path.join(installedPkgRoot, 'package.json'), 'utf8'));
    const packedPlugin = JSON.parse(
      fs.readFileSync(
        path.join(installedPkgRoot, 'hosts', 'antigravity', 'plugins', 'parley', 'plugin.json'),
        'utf8',
      ),
    );
    assert.equal(
      packedPlugin.version,
      packedPkg.version,
      'Packed plugin.json version must match packed package.json version',
    );

    const setupEnv = setPathKey(
      createCleanBaseEnv({
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        TMPDIR: scratchTmp,
        TEMP: scratchTmp,
        TMP: scratchTmp,
      }),
      `${durableBin}${path.delimiter}${nodeOnlyBin}`,
    );

    const setup1 = runResolved(bin1, ['setup'], { cwd: fakeHome, env: setupEnv });
    assert.equal(setup1.status, 0, `parley setup failed: ${setup1.stdout}\n${setup1.stderr}`);

    // Verify idempotency: running setup a second time succeeds cleanly.
    const setup2 = runResolved(bin1, ['setup'], { cwd: fakeHome, env: setupEnv });
    assert.equal(setup2.status, 0, `second parley setup failed: ${setup2.stderr}`);

    // Create a user config file that must survive uninstall.
    const userCfgPath = path.join(fakeHome, '.parley', 'config.json');
    fs.writeFileSync(userCfgPath, JSON.stringify({ defaultWaitMs: 30000 }, null, 2), 'utf8');

    // 4. Delete prefix-1 completely to prove durability after the installing package disappears.
    fs.rmSync(prefix1, { recursive: true, force: true });
    assert.equal(fs.existsSync(prefix1), false);

    // 5. Install tarball into prefix-2 and run doctor with durableBin STRIPPED from inherited PATH.
    const install2 = runNpm([
      'install',
      '--prefix',
      prefix2,
      '--no-audit',
      '--no-fund',
      '--cache',
      npmCache,
      tarballPath,
    ]);
    assert.equal(install2.status, 0, `npm install prefix-2 failed: ${install2.stderr}`);
    const bin2 = path.join(prefix2, 'node_modules', '.bin', IS_WIN ? 'parley.cmd' : 'parley');

    const strippedGuiEnv = setPathKey(
      createCleanBaseEnv({
        HOME: fakeHome,
        USERPROFILE: fakeHome,
        TMPDIR: scratchTmp,
        TEMP: scratchTmp,
        TMP: scratchTmp,
      }),
      nodeOnlyBin,
    );

    const doctorOk = runResolved(bin2, ['doctor', '--json'], { cwd: fakeHome, env: strippedGuiEnv });
    assert.equal(doctorOk.status, 0, `parley doctor failed: ${doctorOk.stdout}\n${doctorOk.stderr}`);
    const reportOk = JSON.parse(doctorOk.stdout);
    assert.equal(reportOk.ok, true);
    assert.equal(reportOk.registration.mode, 'staged');
    assert.equal(reportOk.defaultProvider.authStatus, 'authenticated');
    assert.equal(reportOk.providers[0].version, 'codex-cli 0.174.0-pack');
    console.log('[OK] Staged release survived prefix-1 deletion and passed doctor under stripped GUI PATH');

    // 6. Execute one synthetic parley_ask through the registered launcher, checking stdin + PARLEY_DEPTH=1.
    const registeredMcp = JSON.parse(fs.readFileSync(reportOk.registration.mcpConfigPath, 'utf8'));
    const launcher = registeredMcp.mcpServers.parley;
    const askRes = await runStdioMcpCall(
      launcher.command,
      launcher.args,
      { ...strippedGuiEnv, ...(launcher.env ?? {}) },
      [
        {
          jsonrpc: '2.0',
          id: 1,
          method: 'initialize',
          params: {
            protocolVersion: '2025-11-25',
            capabilities: {},
            clientInfo: { name: 'pack-e2e', version: '0.1.0' },
          },
        },
        { jsonrpc: '2.0', method: 'notifications/initialized' },
        {
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: {
            name: 'parley_ask',
            arguments: { cwd: workCwd, prompt: 'Pack probe "quotes" & $var' },
          },
        },
      ],
    );
    assert.equal(askRes.exitCode, 0, askRes.stderr);
    const askMsg = askRes.messages.find((m) => m.id === 2);
    assert.equal(askMsg.result.isError, false);
    const askText = askMsg.result.content[0].text;
    assert.match(askText, /ECHO:Pack probe "quotes" & \$var\|DEPTH:1/);
    const askHeader = JSON.parse(askText.slice(0, askText.indexOf('\n\n')));
    assert.deepEqual(askHeader.attribution, { expectedVendor: 'openai' });
    assert.equal(Object.prototype.hasOwnProperty.call(askHeader, 'usage'), false);
    console.log('[OK] Registered launcher executed synthetic parley_ask with stdin & PARLEY_DEPTH=1');

    // 7. Verify failure modes: signed-out and stale Node path.
    const signedOutDoc = runResolved(bin2, ['doctor', '--json'], {
      cwd: fakeHome,
      env: { ...strippedGuiEnv, SYNTH_LOGIN_MODE: 'out' },
    });
    assert.equal(signedOutDoc.status, 1);
    assert.equal(JSON.parse(signedOutDoc.stdout).defaultProvider.authStatus, 'unauthenticated');

    const origMcpText = fs.readFileSync(reportOk.registration.mcpConfigPath, 'utf8');
    const staleMcp = JSON.parse(origMcpText);
    staleMcp.mcpServers.parley.command = path.join(workDir, 'missing-node', IS_WIN ? 'node.exe' : 'node');
    fs.writeFileSync(reportOk.registration.mcpConfigPath, JSON.stringify(staleMcp, null, 2), 'utf8');
    const staleDoc = runResolved(bin2, ['doctor', '--json'], { cwd: fakeHome, env: strippedGuiEnv });
    assert.equal(staleDoc.status, 1);
    assert.equal(JSON.parse(staleDoc.stdout).registration.status, 'stale-node');
    fs.writeFileSync(reportOk.registration.mcpConfigPath, origMcpText, 'utf8');

    // 8. Uninstall twice (idempotency), confirm config.json survives and doctor fails as uninstalled.
    const un1 = runResolved(bin2, ['uninstall'], { cwd: fakeHome, env: strippedGuiEnv });
    assert.equal(un1.status, 0, un1.stderr);
    const un2 = runResolved(bin2, ['uninstall'], { cwd: fakeHome, env: strippedGuiEnv });
    assert.equal(un2.status, 0, un2.stderr);
    assert.equal(fs.existsSync(userCfgPath), true, 'User ~/.parley/config.json must survive uninstall');
    assert.equal(fs.existsSync(path.join(fakeHome, '.parley', 'releases')), false);

    const postUninstallDoc = runResolved(bin2, ['doctor', '--json'], {
      cwd: fakeHome,
      env: strippedGuiEnv,
    });
    assert.equal(postUninstallDoc.status, 1);
    assert.equal(JSON.parse(postUninstallDoc.stdout).registration.status, 'uninstalled');
    console.log('[OK] Failure modes and idempotent Option B uninstall verified');
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

verifyTarballAllowlist();
await verifyPackedInstallLifecycle();
