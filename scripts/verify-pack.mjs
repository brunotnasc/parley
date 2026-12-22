#!/usr/bin/env node
/**
 * End-to-end tarball allowlist and packed-install FTUE acceptance test.
 * Designed to run across Linux, macOS, and Windows in CI without vendor credentials.
 */
import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { getRepoRoot } from '../src/utils/config.mjs';
import { isMainModule } from '../src/utils/entry.mjs';
import { resolveCommand } from '../src/utils/exec.mjs';
import {
  assertValidManagedWorktree,
  buildScrubbedGitEnv,
  createManagedWorktree,
} from '../src/utils/worktree.mjs';

const REPO_ROOT = getRepoRoot();
const IS_WIN = process.platform === 'win32';
const SHA512_SRI_RE = /^sha512-[A-Za-z0-9+/]{86}==$/;
const DEFAULT_MAX_COMPRESSED_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_DECOMPRESSED_BYTES = 16 * 1024 * 1024;
const FORBIDDEN_INSTALL_SCRIPTS = Object.freeze(['preinstall', 'install', 'postinstall']);

export const BASELINE_RELEASE = Object.freeze({
  version: '0.1.0',
  name: '@brunotnasc/parley',
  url: 'https://registry.npmjs.org/@brunotnasc/parley/-/parley-0.1.0.tgz',
  integrity:
    'sha512-EK2Dwqyb8/aLH3aJt4Uzo8UP+EXMyD5CgINSnYIs1BWKBi3htd6S4rcVIAX+Gq+aeNmr5wKXqz3xMhaQDtWeGw==',
});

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

export function parseVerifyPackArgs(argv = []) {
  let tarballPath = null;
  let expectedIntegrity = null;
  let baselineTarballPath = null;

  const setOnce = (name, current, value) => {
    if (current !== null) {
      throw new Error(`Duplicate verify-pack argument: "--${name}".`);
    }
    return value;
  };

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--tarball') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error('Flag "--tarball" requires a file path.');
      }
      tarballPath = setOnce('tarball', tarballPath, next);
      i += 1;
    } else if (arg.startsWith('--tarball=')) {
      const value = arg.slice('--tarball='.length);
      if (!value) {
        throw new Error('Flag "--tarball" requires a non-empty file path.');
      }
      tarballPath = setOnce('tarball', tarballPath, value);
    } else if (arg === '--expected-integrity') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error('Flag "--expected-integrity" requires a sha512-... digest.');
      }
      expectedIntegrity = setOnce('expected-integrity', expectedIntegrity, next);
      i += 1;
    } else if (arg.startsWith('--expected-integrity=')) {
      const value = arg.slice('--expected-integrity='.length);
      if (!value) {
        throw new Error('Flag "--expected-integrity" requires a non-empty sha512-... digest.');
      }
      expectedIntegrity = setOnce('expected-integrity', expectedIntegrity, value);
    } else if (arg === '--baseline-tarball') {
      const next = argv[i + 1];
      if (!next || next.startsWith('--')) {
        throw new Error('Flag "--baseline-tarball" requires a file path.');
      }
      baselineTarballPath = setOnce('baseline-tarball', baselineTarballPath, next);
      i += 1;
    } else if (arg.startsWith('--baseline-tarball=')) {
      const value = arg.slice('--baseline-tarball='.length);
      if (!value) {
        throw new Error('Flag "--baseline-tarball" requires a non-empty file path.');
      }
      baselineTarballPath = setOnce('baseline-tarball', baselineTarballPath, value);
    } else {
      throw new Error(`Unknown verify-pack argument: "${arg}".`);
    }
  }

  if (expectedIntegrity !== null && tarballPath === null) {
    throw new Error('Flag "--expected-integrity" requires "--tarball <path>".');
  }

  return {
    tarballPath: tarballPath ? path.resolve(tarballPath) : null,
    expectedIntegrity,
    baselineTarballPath: baselineTarballPath ? path.resolve(baselineTarballPath) : null,
  };
}

export function readBoundedTarballBuffer(
  filePath,
  { maxCompressedBytes = DEFAULT_MAX_COMPRESSED_BYTES } = {},
) {
  const stat = fs.statSync(filePath);
  if (!stat.isFile()) {
    throw new Error(`Tarball path is not a regular file: ${filePath}`);
  }
  if (stat.size === 0 || stat.size > maxCompressedBytes) {
    throw new Error(
      `Tarball compressed size (${stat.size} bytes) is out of allowed bounds (1..${maxCompressedBytes}).`,
    );
  }
  return fs.readFileSync(filePath);
}

export function computeTarballIntegrity(
  filePathOrBuffer,
  { maxCompressedBytes = DEFAULT_MAX_COMPRESSED_BYTES } = {},
) {
  const buf = Buffer.isBuffer(filePathOrBuffer)
    ? filePathOrBuffer
    : readBoundedTarballBuffer(filePathOrBuffer, { maxCompressedBytes });
  const digest = crypto.createHash('sha512').update(buf).digest('base64');
  return `sha512-${digest}`;
}

export function verifyTarballIntegrity(
  filePathOrBuffer,
  expectedIntegrity,
  { maxCompressedBytes = DEFAULT_MAX_COMPRESSED_BYTES } = {},
) {
  if (typeof expectedIntegrity !== 'string' || !SHA512_SRI_RE.test(expectedIntegrity)) {
    throw new Error(
      `Invalid expected integrity format: "${expectedIntegrity}". Expected canonical 64-byte sha512-... SRI.`,
    );
  }
  const b64 = expectedIntegrity.slice('sha512-'.length);
  const decoded = Buffer.from(b64, 'base64');
  if (decoded.length !== 64 || decoded.toString('base64') !== b64) {
    throw new Error(
      `Invalid expected integrity format: "${expectedIntegrity}". Expected canonical 64-byte sha512-... SRI.`,
    );
  }
  const actual = computeTarballIntegrity(filePathOrBuffer, { maxCompressedBytes });
  if (actual !== expectedIntegrity) {
    throw new Error(`Tarball SHA-512 mismatch: expected "${expectedIntegrity}", got "${actual}".`);
  }
  return actual;
}

export function assertSafePackageManifest(pkg, label) {
  const scripts = pkg?.scripts ?? {};
  for (const hook of FORBIDDEN_INSTALL_SCRIPTS) {
    assert.equal(
      Object.prototype.hasOwnProperty.call(scripts, hook),
      false,
      `[${label}] package.json must not declare "${hook}" lifecycle script`,
    );
  }
  for (const depField of ['dependencies', 'optionalDependencies', 'peerDependencies']) {
    const deps = pkg?.[depField];
    if (deps !== undefined && deps !== null) {
      assert.equal(
        Object.keys(deps).length,
        0,
        `[${label}] package.json must preserve zero runtime dependencies (${depField} must be empty)`,
      );
    }
  }
}

function readTarString(buf, start, end) {
  let stop = start;
  while (stop < end && buf[stop] !== 0) {
    stop += 1;
  }
  return buf.subarray(start, stop).toString('utf8');
}

function parseTarOctal(buf, start, end, fieldName) {
  const raw = readTarString(buf, start, end).trim();
  if (!raw) {
    throw new Error(`Tarball header missing octal field "${fieldName}".`);
  }
  if (!/^[0-7]+$/.test(raw)) {
    throw new Error(`Tarball header has invalid octal field "${fieldName}": "${raw}".`);
  }
  return Number.parseInt(raw, 8);
}

function isAllZeroBlock(block) {
  for (let i = 0; i < block.length; i += 1) {
    if (block[i] !== 0) return false;
  }
  return true;
}

/**
 * Strictly parses an in-memory gzipped POSIX ustar npm tarball with bounded decompression
 * and explicit rejection of malformed headers, truncation, links, unsupported extensions,
 * traversal, duplicate paths, and file/directory collisions.
 */
export function parseTarballBuffer(
  compressed,
  { maxDecompressedBytes = DEFAULT_MAX_DECOMPRESSED_BYTES } = {},
) {
  let tar;
  try {
    tar = zlib.gunzipSync(compressed, { maxOutputLength: maxDecompressedBytes });
  } catch (err) {
    throw new Error(
      `Failed to decompress tarball within ${maxDecompressedBytes}-byte limit: ${err instanceof Error ? err.message : String(err)}`,
    );
  }

  if (tar.length < 1024 || tar.length % 512 !== 0) {
    throw new Error(`Invalid tar archive length (${tar.length} bytes): must be >= 1024 and a multiple of 512.`);
  }

  const files = [];
  const seenEntries = new Set();
  const capturedContents = new Map();
  const captureSet = new Set([
    'package.json',
    'hosts/antigravity/plugins/parley/plugin.json',
  ]);

  let offset = 0;
  let foundTerminator = false;
  while (offset < tar.length) {
    const header = tar.subarray(offset, offset + 512);
    if (isAllZeroBlock(header)) {
      if (offset + 1024 > tar.length) {
        throw new Error('Tarball truncated: missing second 512-byte zero terminator block.');
      }
      for (let rest = offset; rest < tar.length; rest += 512) {
        if (!isAllZeroBlock(tar.subarray(rest, rest + 512))) {
          throw new Error(`Tarball contains unexpected non-zero data after EOF terminator at offset ${rest}.`);
        }
      }
      foundTerminator = true;
      break;
    }

    const expectedChecksum = parseTarOctal(header, 148, 156, 'chksum');
    let computedChecksum = 0;
    for (let i = 0; i < 512; i += 1) {
      computedChecksum += i >= 148 && i < 156 ? 0x20 : header[i];
    }
    if (computedChecksum !== expectedChecksum) {
      throw new Error(
        `Tarball header checksum mismatch at offset ${offset}: header=${expectedChecksum}, computed=${computedChecksum}.`,
      );
    }

    const magic = header.subarray(257, 263).toString('utf8');
    if (magic !== 'ustar\0' && magic !== 'ustar ') {
      throw new Error(`Unsupported tar archive format at offset ${offset}: magic=${JSON.stringify(magic)}.`);
    }

    const typeflag = String.fromCharCode(header[156]);
    if (typeflag !== '0' && typeflag !== '\0' && typeflag !== '5') {
      throw new Error(`Unsupported tar entry typeflag ${JSON.stringify(typeflag)} at offset ${offset}.`);
    }

    const size = parseTarOctal(header, 124, 136, 'size');
    const name = readTarString(header, 0, 100);
    const prefix = readTarString(header, 345, 500);
    const rawPath = prefix ? `${prefix}/${name}` : name;

    if (!rawPath) {
      throw new Error(`Tarball entry at offset ${offset} has an empty path.`);
    }
    if (rawPath.includes('\0') || rawPath.includes('\\')) {
      throw new Error(`Tarball entry contains disallowed path characters: "${rawPath}".`);
    }
    if (rawPath.startsWith('/') || /^[A-Za-z]:/.test(rawPath)) {
      throw new Error(`Tarball entry must not use an absolute or drive-qualified path: "${rawPath}".`);
    }

    const isDir = typeflag === '5';
    const trimmedPath = isDir ? rawPath.replace(/\/+$/, '') : rawPath;
    const segments = trimmedPath.split('/');
    for (const seg of segments) {
      if (seg === '' || seg === '.' || seg === '..') {
        throw new Error(`Tarball entry contains invalid or traversal path segment: "${rawPath}".`);
      }
    }

    const dataStart = offset + 512;
    const paddedSize = Math.ceil(size / 512) * 512;
    if (dataStart + paddedSize > tar.length) {
      throw new Error(`Tarball entry "${rawPath}" is truncated (declared ${size} bytes).`);
    }

    if (isDir) {
      if (size !== 0) {
        throw new Error(`Tarball directory entry "${rawPath}" has non-zero size (${size}).`);
      }
      if (trimmedPath !== 'package' && !trimmedPath.startsWith('package/')) {
        throw new Error(`Tarball directory entry must live under "package/": "${rawPath}".`);
      }
      if (seenEntries.has(trimmedPath)) {
        throw new Error(`Tarball contains duplicate or colliding entry: "${trimmedPath}".`);
      }
      seenEntries.add(trimmedPath);
    } else {
      if (!trimmedPath.startsWith('package/')) {
        throw new Error(`Tarball file entry must live under "package/": "${rawPath}".`);
      }
      if (seenEntries.has(trimmedPath)) {
        throw new Error(`Tarball contains duplicate or colliding entry: "${trimmedPath}".`);
      }
      seenEntries.add(trimmedPath);
      const relPath = trimmedPath.slice('package/'.length);
      files.push(relPath);
      if (captureSet.has(relPath)) {
        capturedContents.set(relPath, Buffer.from(tar.subarray(dataStart, dataStart + size)));
      }
    }

    offset = dataStart + paddedSize;
  }

  if (!foundTerminator) {
    throw new Error('Tarball truncated: reached EOF without zero-block terminator.');
  }
  if (files.length === 0) {
    throw new Error('Tarball contains no file entries.');
  }

  return { files, capturedContents };
}

export function readTarballEntries(
  filePath,
  {
    maxCompressedBytes = DEFAULT_MAX_COMPRESSED_BYTES,
    maxDecompressedBytes = DEFAULT_MAX_DECOMPRESSED_BYTES,
  } = {},
) {
  const compressed = readBoundedTarballBuffer(filePath, { maxCompressedBytes });
  return parseTarballBuffer(compressed, { maxDecompressedBytes });
}

export function assertCleanTarballEntries(files, label) {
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
    assert.ok(file !== 'scripts/release.mjs', `[${label}] Tarball must exclude scripts/release.mjs`);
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
      `[OK] Tarball allowlist verified (${liveFiles.length} files; mcp_config.json, .env.local, *.local.*, *.log, scripts/release.mjs excluded)`,
    );
    return liveFiles;
  } finally {
    fs.rmSync(auditDir, { recursive: true, force: true });
  }
}

export function verifyExternalTarball(
  tarballPath,
  expectedIntegrity,
  expectedLiveFiles,
  { repoRoot = REPO_ROOT } = {},
) {
  assert.ok(fs.existsSync(tarballPath), `External tarball not found: ${tarballPath}`);
  const compressedBuffer = readBoundedTarballBuffer(tarballPath);
  if (expectedIntegrity !== null && expectedIntegrity !== undefined) {
    verifyTarballIntegrity(compressedBuffer, expectedIntegrity);
  }
  const { files, capturedContents } = parseTarballBuffer(compressedBuffer);
  assertCleanTarballEntries(files, 'external-tarball');
  assert.deepEqual(
    [...files].sort(),
    [...expectedLiveFiles].sort(),
    'External tarball entries must match live npm pack allowlist exactly',
  );

  const checkoutPkg = JSON.parse(fs.readFileSync(path.join(repoRoot, 'package.json'), 'utf8'));
  const checkoutPlugin = JSON.parse(
    fs.readFileSync(
      path.join(repoRoot, 'hosts', 'antigravity', 'plugins', 'parley', 'plugin.json'),
      'utf8',
    ),
  );
  const archivedPkg = JSON.parse(capturedContents.get('package.json').toString('utf8'));
  const archivedPlugin = JSON.parse(
    capturedContents.get('hosts/antigravity/plugins/parley/plugin.json').toString('utf8',),
  );

  assertSafePackageManifest(archivedPkg, 'external-tarball');
  assert.equal(
    archivedPkg.name,
    checkoutPkg.name,
    `Archived package.json name "${archivedPkg.name}" must match checkout "${checkoutPkg.name}"`,
  );
  assert.equal(
    archivedPkg.version,
    checkoutPkg.version,
    `Archived package.json version "${archivedPkg.version}" must match checkout "${checkoutPkg.version}"`,
  );
  assert.equal(
    archivedPlugin.version,
    checkoutPlugin.version,
    `Archived plugin.json version "${archivedPlugin.version}" must match checkout "${checkoutPlugin.version}"`,
  );
  assert.equal(
    archivedPlugin.version,
    archivedPkg.version,
    'Archived plugin.json version must match archived package.json version',
  );
  console.log(
    `[OK] External tarball verified (${files.length} files, ${archivedPkg.name}@${archivedPkg.version}` +
      (expectedIntegrity ? ', SHA-512 matched' : '') +
      ')',
  );
}

async function readBoundedResponseBuffer(res, maxBytes) {
  if (!res.body || typeof res.body.getReader !== 'function') {
    const err = new Error('Baseline download response does not expose a readable stream.');
    err.permanent = true;
    throw err;
  }
  const chunks = [];
  let total = 0;
  const reader = res.body.getReader();
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      const buf = Buffer.from(value);
      total += buf.length;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        const sizeErr = new Error(
          `Baseline download exceeded maximum allowed size (${maxBytes} bytes).`,
        );
        sizeErr.permanent = true;
        throw sizeErr;
      }
      chunks.push(buf);
    }
  } finally {
    reader.releaseLock?.();
  }
  if (total === 0) {
    throw new Error('Baseline download returned an empty body.');
  }
  return Buffer.concat(chunks, total);
}

function defaultSleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Acquires the pinned published baseline tarball (locally via `--baseline-tarball` or from
 * the npm registry with bounded retries and streaming size limits), verifies its canonical
 * SHA-512 integrity, archive safety, and package identity/version on the exact bounded buffer,
 * and writes that verified buffer to `destPath` when provided.
 */
export async function acquireBaselineTarball({
  baselineTarballPath = null,
  destPath = null,
  baseline = BASELINE_RELEASE,
  fetchImpl = fetch,
  sleepImpl = defaultSleep,
  maxAttempts = 3,
  baseDelayMs = 500,
  timeoutMs = 30_000,
  maxCompressedBytes = DEFAULT_MAX_COMPRESSED_BYTES,
  maxDecompressedBytes = DEFAULT_MAX_DECOMPRESSED_BYTES,
} = {}) {
  let compressedBuffer;

  if (baselineTarballPath) {
    compressedBuffer = readBoundedTarballBuffer(baselineTarballPath, { maxCompressedBytes });
  } else {
    let lastError = null;
    for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
      try {
        const res = await fetchImpl(baseline.url, {
          signal: AbortSignal.timeout(timeoutMs),
          headers: { Accept: 'application/octet-stream' },
        });
        if (!res.ok) {
          await res.body?.cancel?.().catch(() => {});
          const retryable = res.status === 429 || res.status >= 500;
          const httpErr = new Error(
            `Baseline tarball fetch ${baseline.url} returned HTTP ${res.status}.`,
          );
          httpErr.permanent = !retryable;
          throw httpErr;
        }
        compressedBuffer = await readBoundedResponseBuffer(res, maxCompressedBytes);
        lastError = null;
        break;
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
        if (lastError.permanent === true || attempt >= maxAttempts) {
          throw lastError;
        }
        await sleepImpl(baseDelayMs * 2 ** (attempt - 1));
      }
    }
    if (lastError) {
      throw lastError;
    }
  }

  // Verify canonical SHA-512 integrity and archive safety BEFORE decompression or disk write.
  verifyTarballIntegrity(compressedBuffer, baseline.integrity, { maxCompressedBytes });
  const { capturedContents } = parseTarballBuffer(compressedBuffer, { maxDecompressedBytes });
  const pkgBuf = capturedContents.get('package.json');
  const pluginBuf = capturedContents.get('hosts/antigravity/plugins/parley/plugin.json');
  assert.ok(pkgBuf, 'Baseline tarball is missing package.json');
  assert.ok(pluginBuf, 'Baseline tarball is missing hosts/antigravity/plugins/parley/plugin.json');

  const archivedPkg = JSON.parse(pkgBuf.toString('utf8'));
  const archivedPlugin = JSON.parse(pluginBuf.toString('utf8'));
  assertSafePackageManifest(archivedPkg, `baseline-${baseline.version}`);
  assert.equal(
    archivedPkg.name,
    baseline.name,
    `Baseline tarball package name "${archivedPkg.name}" != "${baseline.name}"`,
  );
  assert.equal(
    archivedPkg.version,
    baseline.version,
    `Baseline tarball package version "${archivedPkg.version}" != "${baseline.version}"`,
  );
  assert.equal(
    archivedPlugin.version,
    baseline.version,
    `Baseline tarball plugin version "${archivedPlugin.version}" != "${baseline.version}"`,
  );

  if (destPath) {
    fs.mkdirSync(path.dirname(destPath), { recursive: true });
    fs.writeFileSync(destPath, compressedBuffer);
  }

  return {
    tarballPath: destPath,
    version: archivedPkg.version,
    integrity: baseline.integrity,
    buffer: compressedBuffer,
  };
}

function createSyntheticCodexCli(durableBin, isolatedNode) {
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
}

function installTarballToPrefix(tarballPath, prefixDir, npmCache, label) {
  fs.mkdirSync(prefixDir, { recursive: true });
  const installRes = runNpm([
    'install',
    '--prefix',
    prefixDir,
    '--ignore-scripts',
    '--offline',
    '--no-audit',
    '--no-fund',
    '--cache',
    npmCache,
    tarballPath,
  ]);
  assert.equal(installRes.status, 0, `npm install (${label}) failed: ${installRes.stderr}`);
  const binPath = path.join(prefixDir, 'node_modules', '.bin', IS_WIN ? 'parley.cmd' : 'parley');
  assert.ok(fs.existsSync(binPath), `Expected parley bin (${label}) at ${binPath}`);
  return binPath;
}

function normalizePathForCompare(p) {
  const normalized = path.resolve(p).replace(/\\/g, '/').replace(/\/+$/, '');
  return IS_WIN ? normalized.toLowerCase() : normalized;
}

function isPathInsideDir(targetPath, dirPath) {
  const rel = path.relative(path.resolve(dirPath), path.resolve(targetPath));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

export function buildIsolatedFixtureGitEnv(baseEnv = process.env, fakeHome = os.tmpdir()) {
  const scrubbed = buildScrubbedGitEnv(baseEnv);
  fs.mkdirSync(fakeHome, { recursive: true });
  const emptyGlobalConfig = path.join(fakeHome, '.parley-empty-gitconfig');
  if (!fs.existsSync(emptyGlobalConfig)) {
    fs.writeFileSync(emptyGlobalConfig, '', 'utf8');
  }
  return {
    ...scrubbed,
    HOME: fakeHome,
    USERPROFILE: fakeHome,
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_CONFIG_GLOBAL: emptyGlobalConfig,
    GIT_TERMINAL_PROMPT: '0',
  };
}

export function runIsolatedGitSync(cwd, args, { env = process.env, fakeHome = os.tmpdir() } = {}) {
  const res = spawnSync('git', args, {
    cwd,
    env: buildIsolatedFixtureGitEnv(env, fakeHome),
    encoding: 'utf8',
    shell: false,
    windowsHide: true,
  });
  if (res.error) throw res.error;
  assert.equal(res.status, 0, `git ${args.join(' ')} failed: ${res.stderr}`);
  return res.stdout.trim();
}

export function initIsolatedFixtureRepo(repoDir, { env = process.env, fakeHome = os.tmpdir() } = {}) {
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# upgrade test repo\n', 'utf8');
  runIsolatedGitSync(repoDir, ['init', '-b', 'master'], { env, fakeHome });
  runIsolatedGitSync(repoDir, ['config', 'user.name', 'Upgrade Test'], { env, fakeHome });
  runIsolatedGitSync(repoDir, ['config', 'user.email', 'upgrade-test@example.com'], { env, fakeHome });
  runIsolatedGitSync(repoDir, ['config', 'commit.gpgsign', 'false'], { env, fakeHome });
  runIsolatedGitSync(repoDir, ['config', 'tag.gpgsign', 'false'], { env, fakeHome });
  runIsolatedGitSync(repoDir, ['config', 'core.hooksPath', path.join(repoDir, '.no-hooks')], {
    env,
    fakeHome,
  });
  runIsolatedGitSync(repoDir, ['add', 'README.md'], { env, fakeHome });
  runIsolatedGitSync(repoDir, ['commit', '-m', 'Initial test commit'], { env, fakeHome });
}

const STAGED_RUNTIME_FILES = Object.freeze([
  'package.json',
  'src/mcp/server.mjs',
  'src/mcp/jobs.mjs',
  'src/mcp/protocol.mjs',
  'src/providers/base.mjs',
  'src/providers/codex.mjs',
]);

function sha256File(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function captureInstalledRuntimeHashes(prefixDir) {
  const pkgRoot = path.join(prefixDir, 'node_modules', '@brunotnasc', 'parley');
  const hashes = {};
  for (const rel of STAGED_RUNTIME_FILES) {
    hashes[rel] = sha256File(path.join(pkgRoot, ...rel.split('/')));
  }
  hashes['plugin/plugin.json'] = sha256File(
    path.join(pkgRoot, 'hosts', 'antigravity', 'plugins', 'parley', 'plugin.json'),
  );
  hashes['plugin/skills/parley/SKILL.md'] = sha256File(
    path.join(pkgRoot, 'hosts', 'antigravity', 'plugins', 'parley', 'skills', 'parley', 'SKILL.md'),
  );
  return hashes;
}

function assertStagedRuntimeHashes(releaseDir, pluginsRoot, expectedHashes, label) {
  for (const rel of STAGED_RUNTIME_FILES) {
    assert.equal(
      sha256File(path.join(releaseDir, ...rel.split('/'))),
      expectedHashes[rel],
      `[${label}] staged runtime file "${rel}" hash mismatch`,
    );
  }
  assert.equal(
    sha256File(path.join(pluginsRoot, 'parley', 'plugin.json')),
    expectedHashes['plugin/plugin.json'],
    `[${label}] staged plugin.json hash mismatch`,
  );
  assert.equal(
    sha256File(path.join(pluginsRoot, 'parley', 'skills', 'parley', 'SKILL.md')),
    expectedHashes['plugin/skills/parley/SKILL.md'],
    `[${label}] staged parley SKILL.md hash mismatch`,
  );
}

function escapeRegExp(str) {
  return str.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

async function assertRegisteredLauncherAsk(mcpConfigPath, strippedGuiEnv, workCwd, probeText) {
  const registeredMcp = JSON.parse(fs.readFileSync(mcpConfigPath, 'utf8'));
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
          arguments: { cwd: workCwd, prompt: probeText },
        },
      },
    ],
  );
  assert.equal(askRes.exitCode, 0, askRes.stderr);
  const askMsg = askRes.messages.find((m) => m.id === 2);
  assert.equal(askMsg.result.isError, false);
  const askText = askMsg.result.content[0].text;
  const expectedLiteral = `ECHO:${probeText}|DEPTH:1`;
  assert.ok(askText.includes(expectedLiteral), `Expected "${expectedLiteral}" in ask output`);
  const askHeader = JSON.parse(askText.slice(0, askText.indexOf('\n\n')));
  assert.deepEqual(askHeader.attribution, { expectedVendor: 'openai' });
  assert.equal(Object.prototype.hasOwnProperty.call(askHeader, 'usage'), false);
}

async function verifyPackedInstallLifecycle({ tarballPath }) {
  assert.ok(fs.existsSync(tarballPath), `Tarball not found: ${tarballPath}`);
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-pack-e2e-'));
  try {
    const prefix1 = path.join(workDir, 'prefix-1');
    const prefix2 = path.join(workDir, 'prefix-2');
    const fakeHome = path.join(workDir, 'home');
    const durableBin = path.join(fakeHome, '.local', 'bin');
    const nodeOnlyBin = path.join(workDir, 'node-only-bin');
    const scratchTmp = path.join(workDir, 'scratch-tmp');
    const workCwd = path.join(workDir, 'workspace');
    for (const d of [prefix1, prefix2, fakeHome, durableBin, scratchTmp, workCwd]) {
      fs.mkdirSync(d, { recursive: true });
    }
    const isolatedNode = createNodeOnlyBinDir(nodeOnlyBin);
    createSyntheticCodexCli(durableBin, isolatedNode);

    // 1. Install tarball into prefix-1 and run staged `parley setup` from fakeHome.
    const npmCache = path.join(workDir, 'npm-cache');
    const bin1 = installTarballToPrefix(tarballPath, prefix1, npmCache, 'ftue-prefix-1');

    // Verify packed package.json and Antigravity plugin.json match checkout and each other.
    const checkoutPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    const installedPkgRoot = path.join(prefix1, 'node_modules', '@brunotnasc', 'parley');
    const packedPkg = JSON.parse(fs.readFileSync(path.join(installedPkgRoot, 'package.json'), 'utf8'));
    const packedPlugin = JSON.parse(
      fs.readFileSync(
        path.join(installedPkgRoot, 'hosts', 'antigravity', 'plugins', 'parley', 'plugin.json'),
        'utf8',
      ),
    );
    assertSafePackageManifest(checkoutPkg, 'checkout');
    assertSafePackageManifest(packedPkg, 'installed');
    assert.equal(
      packedPkg.name,
      checkoutPkg.name,
      'Packed package.json name must match checkout package.json name',
    );
    assert.equal(
      packedPkg.version,
      checkoutPkg.version,
      'Packed package.json version must match checkout package.json version',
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

    // 2. Delete prefix-1 completely to prove durability after the installing package disappears.
    fs.rmSync(prefix1, { recursive: true, force: true });
    assert.equal(fs.existsSync(prefix1), false);

    // 3. Install tarball into prefix-2 and run doctor with durableBin STRIPPED from inherited PATH.
    const bin2 = installTarballToPrefix(tarballPath, prefix2, npmCache, 'ftue-prefix-2');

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
    assert.equal(reportOk.mcpSmokeTest.ok, true);
    assert.equal(reportOk.mcpSmokeTest.mode, 'registered');
    assert.equal(reportOk.mcpSmokeTest.serverVersion, checkoutPkg.version);
    assert.equal(reportOk.defaultProvider.authStatus, 'authenticated');
    assert.equal(reportOk.providers[0].version, 'codex-cli 0.174.0-pack');
    console.log('[OK] Staged release survived prefix-1 deletion and passed doctor under stripped GUI PATH');

    // 4. Execute one synthetic parley_ask through the registered launcher, checking stdin + PARLEY_DEPTH=1.
    await assertRegisteredLauncherAsk(
      reportOk.registration.mcpConfigPath,
      strippedGuiEnv,
      workCwd,
      'Pack probe "quotes" & $var',
    );
    console.log('[OK] Registered launcher executed synthetic parley_ask with stdin & PARLEY_DEPTH=1');

    // 5. Verify failure modes: signed-out and stale Node path.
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

    // 6. Uninstall twice (idempotency), confirm config.json survives and doctor fails as uninstalled.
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

/**
 * Verifies the full cross-version upgrade and rollback lifecycle against the pinned published
 * baseline (`0.1.0`): baseline setup -> prefix deletion -> upgrade to candidate -> doctor ->
 * rollback to 0.1.0 -> re-upgrade to candidate -> launcher ask -> idempotent uninstall,
 * preserving `~/.parley/config.json`, unrelated `plugins.json` entries, and a real detached
 * managed Git worktree throughout every transition.
 */
async function verifyCrossVersionUpgradeLifecycle({
  candidateTarballPath,
  baselineTarballPath = null,
}) {
  const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-upgrade-e2e-'));
  try {
    const fakeHome = path.join(workDir, 'home');
    const durableBin = path.join(fakeHome, '.local', 'bin');
    const nodeOnlyBin = path.join(workDir, 'node-only-bin');
    const scratchTmp = path.join(workDir, 'scratch-tmp');
    const sampleRepo = path.join(workDir, 'sample-repo');
    const unrelatedPluginDir = path.join(fakeHome, 'custom-plugins', 'other-plugin');
    const worktreeRoot = path.join(fakeHome, '.parley', 'worktrees');
    const npmCache = path.join(workDir, 'npm-cache');
    for (const d of [
      fakeHome,
      durableBin,
      scratchTmp,
      sampleRepo,
      unrelatedPluginDir,
      npmCache,
    ]) {
      fs.mkdirSync(d, { recursive: true });
    }

    const isolatedNode = createNodeOnlyBinDir(nodeOnlyBin);
    createSyntheticCodexCli(durableBin, isolatedNode);

    // Acquire and verify the pinned 0.1.0 baseline tarball.
    const verifiedBaselinePath = path.join(workDir, `parley-${BASELINE_RELEASE.version}.tgz`);
    await acquireBaselineTarball({
      baselineTarballPath,
      destPath: verifiedBaselinePath,
    });

    const checkoutPkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
    const candidateVersion = checkoutPkg.version;

    // Seed durable user state: unrelated plugins.json entry with extra fields, ~/.parley/config.json,
    // and a real detached managed Git worktree.
    const pluginsJsonPath = path.join(fakeHome, '.gemini', 'config', 'plugins.json');
    const unrelatedPluginEntry = {
      path: unrelatedPluginDir,
      enabled: true,
      customMeta: { owner: 'third-party', priority: 7 },
    };
    fs.mkdirSync(path.dirname(pluginsJsonPath), { recursive: true });
    fs.writeFileSync(
      pluginsJsonPath,
      `${JSON.stringify({ entries: [unrelatedPluginEntry] }, null, 2)}\n`,
      'utf8',
    );

    const userCfgPath = path.join(fakeHome, '.parley', 'config.json');
    const expectedUserConfig = { defaultWaitMs: 30000, worktreeRoot };
    fs.mkdirSync(path.dirname(userCfgPath), { recursive: true });
    fs.writeFileSync(userCfgPath, `${JSON.stringify(expectedUserConfig, null, 2)}\n`, 'utf8');

    // Create a real isolated temporary Git repository and detached Parley-managed worktree.
    initIsolatedFixtureRepo(sampleRepo, { fakeHome });
    const isolatedGitEnv = buildIsolatedFixtureGitEnv(process.env, fakeHome);
    const managedWt = await createManagedWorktree({
      cwd: sampleRepo,
      worktreeRoot,
      homedir: fakeHome,
      env: isolatedGitEnv,
    });
    const sentinelFilePath = path.join(managedWt.worktreePath, 'UNCOMMITTED_SENTINEL.txt');
    const sentinelContent = 'must survive upgrade, rollback, and uninstall\n';
    fs.writeFileSync(sentinelFilePath, sentinelContent, 'utf8');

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

    const regPath = path.join(fakeHome, '.parley', 'registration.json');
    const assertState = (expectedVersion, expectedRuntimeHashes, label) => {
      const reg = JSON.parse(fs.readFileSync(regPath, 'utf8'));
      assert.equal(reg.schemaVersion, 1, `[${label}] registration.json must keep schemaVersion: 1`);
      assert.equal(reg.mode, 'staged', `[${label}] expected staged registration`);
      assert.equal(reg.version, expectedVersion, `[${label}] registration version mismatch`);
      assert.match(
        reg.releaseId,
        new RegExp(`^${escapeRegExp(expectedVersion)}-[0-9a-f]{12}$`),
        `[${label}] registration releaseId must match "<version>-<12hex>"`,
      );

      const releaseDir = path.join(fakeHome, '.parley', 'releases', reg.releaseId);
      const expectedPluginsRoot = path.join(releaseDir, 'plugins');
      const expectedMcpConfigPath = path.join(expectedPluginsRoot, 'parley', 'mcp_config.json');
      assert.ok(fs.existsSync(releaseDir), `[${label}] staged release dir missing: ${releaseDir}`);
      assert.equal(
        normalizePathForCompare(reg.pluginsRoot),
        normalizePathForCompare(expectedPluginsRoot),
        `[${label}] pluginsRoot must equal ${expectedPluginsRoot}`,
      );
      assert.equal(
        normalizePathForCompare(reg.mcpConfigPath),
        normalizePathForCompare(expectedMcpConfigPath),
        `[${label}] mcpConfigPath must equal ${expectedMcpConfigPath}`,
      );

      assertStagedRuntimeHashes(releaseDir, reg.pluginsRoot, expectedRuntimeHashes, label);

      const mcpCfg = JSON.parse(fs.readFileSync(reg.mcpConfigPath, 'utf8'));
      const serverEntry = mcpCfg.mcpServers?.parley?.args?.[0];
      assert.equal(
        normalizePathForCompare(serverEntry),
        normalizePathForCompare(path.join(releaseDir, 'src', 'mcp', 'server.mjs')),
        `[${label}] registered MCP launcher must target exact staged server.mjs`,
      );

      const pluginsJson = JSON.parse(fs.readFileSync(pluginsJsonPath, 'utf8'));
      const preservedUnrelated = pluginsJson.entries.find(
        (e) => normalizePathForCompare(e.path) === normalizePathForCompare(unrelatedPluginDir),
      );
      assert.deepEqual(
        preservedUnrelated,
        unrelatedPluginEntry,
        `[${label}] unrelated plugins.json entry and its extra metadata must be preserved verbatim`,
      );
      assert.ok(
        pluginsJson.entries.some(
          (e) => normalizePathForCompare(e.path) === normalizePathForCompare(reg.pluginsRoot),
        ),
        `[${label}] plugins.json must point to active staged pluginsRoot`,
      );

      assert.deepEqual(
        JSON.parse(fs.readFileSync(userCfgPath, 'utf8')),
        expectedUserConfig,
        `[${label}] ~/.parley/config.json must be preserved verbatim`,
      );
      assert.equal(
        fs.readFileSync(sentinelFilePath, 'utf8'),
        sentinelContent,
        `[${label}] managed worktree uncommitted sentinel file must be preserved`,
      );
      return { reg, releaseDir };
    };

    const assertDoctorMatchesState = (report, state, expectedVersion, label) => {
      assert.equal(report.ok, true, `[${label}] doctor must pass`);
      assert.equal(report.registration.mode, 'staged', `[${label}] doctor must report staged mode`);
      assert.equal(
        normalizePathForCompare(report.registration.mcpConfigPath),
        normalizePathForCompare(state.reg.mcpConfigPath),
        `[${label}] doctor mcpConfigPath must match active receipt`,
      );
      assert.equal(
        normalizePathForCompare(report.registration.pluginsRoot),
        normalizePathForCompare(state.reg.pluginsRoot),
        `[${label}] doctor pluginsRoot must match active receipt`,
      );
      assert.equal(report.mcpSmokeTest.ok, true, `[${label}] doctor mcpSmokeTest must pass`);
      assert.equal(report.mcpSmokeTest.mode, 'registered', `[${label}] doctor must verify registered launcher`);
      assert.equal(report.mcpSmokeTest.serverVersion, expectedVersion, `[${label}] doctor serverVersion mismatch`);
    };

    const assertUninstalledState = async (label) => {
      assert.equal(fs.existsSync(path.join(fakeHome, '.parley', 'releases')), false, `[${label}] releases dir must be removed`);
      assert.equal(fs.existsSync(regPath), false, `[${label}] registration.json must be removed`);

      const finalPlugins = JSON.parse(fs.readFileSync(pluginsJsonPath, 'utf8'));
      assert.deepEqual(
        finalPlugins.entries,
        [unrelatedPluginEntry],
        `[${label}] uninstall must remove Parley while preserving unrelated plugins.json entries verbatim`,
      );
      assert.deepEqual(JSON.parse(fs.readFileSync(userCfgPath, 'utf8')), expectedUserConfig);
      assert.equal(fs.readFileSync(sentinelFilePath, 'utf8'), sentinelContent);

      const validatedWt = await assertValidManagedWorktree({
        cwd: sampleRepo,
        worktreePath: managedWt.worktreePath,
        worktreeRoot,
        homedir: fakeHome,
        env: isolatedGitEnv,
      });
      assert.equal(
        normalizePathForCompare(validatedWt.worktreePath),
        normalizePathForCompare(managedWt.worktreePath),
      );
      assert.equal(
        validatedWt.headCommit,
        managedWt.baseCommit,
        `[${label}] managed worktree HEAD commit must remain unchanged`,
      );
    };

    // 1. Install pinned 0.1.0 baseline, capture runtime hashes, run setup, verify state, then delete its prefix.
    const baselinePrefix = path.join(workDir, 'prefix-baseline');
    const baselineBin = installTarballToPrefix(
      verifiedBaselinePath,
      baselinePrefix,
      npmCache,
      'upgrade-baseline',
    );
    const baselineRuntimeHashes = captureInstalledRuntimeHashes(baselinePrefix);
    const baseSetup = runResolved(baselineBin, ['setup'], { cwd: fakeHome, env: setupEnv });
    assert.equal(baseSetup.status, 0, `baseline setup failed: ${baseSetup.stdout}\n${baseSetup.stderr}`);
    const baselineState = assertState(
      BASELINE_RELEASE.version,
      baselineRuntimeHashes,
      'baseline-0.1.0',
    );
    fs.rmSync(baselinePrefix, { recursive: true, force: true });
    assert.equal(fs.existsSync(baselinePrefix), false);

    // 2. Upgrade to candidate, capture runtime hashes, delete installing prefix, verify staged runtime + doctor.
    const candPrefix1 = path.join(workDir, 'prefix-cand-1');
    const candBin1 = installTarballToPrefix(
      candidateTarballPath,
      candPrefix1,
      npmCache,
      'upgrade-cand-1',
    );
    const candidateRuntimeHashes = captureInstalledRuntimeHashes(candPrefix1);
    const upSetup = runResolved(candBin1, ['setup'], { cwd: fakeHome, env: setupEnv });
    assert.equal(upSetup.status, 0, `candidate upgrade setup failed: ${upSetup.stdout}\n${upSetup.stderr}`);
    const candState = assertState(candidateVersion, candidateRuntimeHashes, 'upgrade-candidate');
    const payloadChanged =
      candidateVersion !== BASELINE_RELEASE.version ||
      JSON.stringify(candidateRuntimeHashes) !== JSON.stringify(baselineRuntimeHashes);
    if (payloadChanged) {
      assert.notEqual(
        candState.reg.releaseId,
        baselineState.reg.releaseId,
        'Candidate upgrade must switch to a distinct staged releaseId',
      );
    }
    fs.rmSync(candPrefix1, { recursive: true, force: true });
    assert.equal(fs.existsSync(candPrefix1), false);

    const candPrefix2 = path.join(workDir, 'prefix-cand-2');
    const candBin2 = installTarballToPrefix(
      candidateTarballPath,
      candPrefix2,
      npmCache,
      'upgrade-cand-2',
    );
    const upDoc = runResolved(candBin2, ['doctor', '--json'], { cwd: fakeHome, env: strippedGuiEnv });
    assert.equal(upDoc.status, 0, `post-upgrade doctor failed: ${upDoc.stdout}\n${upDoc.stderr}`);
    assertDoctorMatchesState(JSON.parse(upDoc.stdout), candState, candidateVersion, 'post-upgrade');

    // 3. Roll back to pinned 0.1.0, verify runtime payload switches back and doctor passes under stripped GUI PATH.
    const rollbackPrefix = path.join(workDir, 'prefix-rollback');
    const rollbackBin = installTarballToPrefix(
      verifiedBaselinePath,
      rollbackPrefix,
      npmCache,
      'upgrade-rollback',
    );
    const rbSetup = runResolved(rollbackBin, ['setup'], { cwd: fakeHome, env: setupEnv });
    assert.equal(rbSetup.status, 0, `rollback setup failed: ${rbSetup.stdout}\n${rbSetup.stderr}`);
    const rbState = assertState(
      BASELINE_RELEASE.version,
      baselineRuntimeHashes,
      'rollback-0.1.0',
    );
    assert.equal(rbState.reg.releaseId, baselineState.reg.releaseId);

    const rbDoc = runResolved(rollbackBin, ['doctor', '--json'], { cwd: fakeHome, env: strippedGuiEnv });
    assert.equal(rbDoc.status, 0, `rollback doctor failed: ${rbDoc.stdout}\n${rbDoc.stderr}`);
    assertDoctorMatchesState(JSON.parse(rbDoc.stdout), rbState, BASELINE_RELEASE.version, 'rollback');
    fs.rmSync(rollbackPrefix, { recursive: true, force: true });

    // 4. Re-upgrade to candidate, verify runtime payload, doctor, and registered launcher parley_ask.
    const reUpSetup = runResolved(candBin2, ['setup'], { cwd: fakeHome, env: setupEnv });
    assert.equal(reUpSetup.status, 0, `re-upgrade setup failed: ${reUpSetup.stdout}\n${reUpSetup.stderr}`);
    const reUpState = assertState(candidateVersion, candidateRuntimeHashes, 're-upgrade-candidate');
    assert.equal(reUpState.reg.releaseId, candState.reg.releaseId);

    const reUpDoc = runResolved(candBin2, ['doctor', '--json'], { cwd: fakeHome, env: strippedGuiEnv });
    assert.equal(reUpDoc.status, 0, `re-upgrade doctor failed: ${reUpDoc.stdout}\n${reUpDoc.stderr}`);
    assertDoctorMatchesState(JSON.parse(reUpDoc.stdout), reUpState, candidateVersion, 're-upgrade');

    await assertRegisteredLauncherAsk(
      reUpState.reg.mcpConfigPath,
      strippedGuiEnv,
      sampleRepo,
      'Cross-version probe "quotes" & $var',
    );

    // 5. Uninstall via candidate twice, asserting full cleanup and user-state preservation after EACH call.
    const un1 = runResolved(candBin2, ['uninstall'], { cwd: fakeHome, env: strippedGuiEnv });
    assert.equal(un1.status, 0, `candidate uninstall 1 failed: ${un1.stderr}`);
    await assertUninstalledState('uninstall-1');

    const un2 = runResolved(candBin2, ['uninstall'], { cwd: fakeHome, env: strippedGuiEnv });
    assert.equal(un2.status, 0, `candidate uninstall 2 failed: ${un2.stderr}`);
    await assertUninstalledState('uninstall-2');

    const finalDoc = runResolved(candBin2, ['doctor', '--json'], { cwd: fakeHome, env: strippedGuiEnv });
    assert.equal(finalDoc.status, 1);
    assert.equal(JSON.parse(finalDoc.stdout).registration.status, 'uninstalled');
    console.log(
      `[OK] Cross-version upgrade lifecycle verified (${BASELINE_RELEASE.version} -> ${candidateVersion} -> rollback -> re-upgrade -> uninstall; config, plugins.json, and managed Git worktree preserved)`,
    );
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

if (isMainModule(import.meta.url)) {
  const { tarballPath, expectedIntegrity, baselineTarballPath } = parseVerifyPackArgs(
    process.argv.slice(2),
  );
  const liveFiles = verifyTarballAllowlist();
  let candidateTarballPath = tarballPath;
  let tempPackDir = null;
  try {
    if (!candidateTarballPath) {
      tempPackDir = fs.mkdtempSync(path.join(os.tmpdir(), 'parley-pack-candidate-'));
      const packRes = runNpm([
        'pack',
        '--ignore-scripts',
        '--pack-destination',
        tempPackDir,
        '--json',
      ]);
      assert.equal(packRes.status, 0, `npm pack failed: ${packRes.stderr}`);
      const tarballName = parsePackEntry(packRes.stdout).filename;
      candidateTarballPath = path.join(tempPackDir, tarballName);
      assert.ok(fs.existsSync(candidateTarballPath), `Tarball not found: ${candidateTarballPath}`);
    }
    // Always run the exact same bounded archive + manifest inspection before installing.
    verifyExternalTarball(candidateTarballPath, expectedIntegrity, liveFiles);

    await verifyPackedInstallLifecycle({ tarballPath: candidateTarballPath });
    await verifyCrossVersionUpgradeLifecycle({
      candidateTarballPath,
      baselineTarballPath,
    });
  } finally {
    if (tempPackDir) {
      fs.rmSync(tempPackDir, { recursive: true, force: true });
    }
  }
}
