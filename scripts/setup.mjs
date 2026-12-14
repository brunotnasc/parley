#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { getRepoRoot, loadConfig, PARLEY_EXTRA_PATH_ENV } from '../src/utils/config.mjs';
import {
  getPackageVersion,
  getParleyHome,
  getParleyHomeConfigPath,
  getParleyRegistrationPath,
  getParleyReleasesDir,
  isMainModule,
} from '../src/utils/entry.mjs';
import { discoverToolBinDirs } from '../src/utils/exec.mjs';

export const REGISTRATION_SCHEMA_VERSION = 1;

const LOCK_STALE_MS = 30_000;
const LOCK_WAIT_MS = 2_000;
const WINDOWS_RETRYABLE_DELETE_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);
const WINDOWS_DRIVE_RELATIVE_RE = /^[A-Za-z]:(?![\\/])/;
const WINDOWS_FULLY_QUALIFIED_RE = /^(?:[A-Za-z]:[\\/]|(?:\\\\|\/\/)[^\\/]+[\\/][^\\/]+)/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function isFullyQualifiedPath(candidate, platform = process.platform) {
  if (typeof candidate !== 'string') return false;
  if (candidate.length === 0 || CONTROL_CHAR_RE.test(candidate)) return false;
  if (platform === 'win32') {
    if (WINDOWS_DRIVE_RELATIVE_RE.test(candidate)) return false;
    return WINDOWS_FULLY_QUALIFIED_RE.test(candidate);
  }
  return (
    path.posix.isAbsolute(candidate) ||
    (process.platform === 'win32' && WINDOWS_FULLY_QUALIFIED_RE.test(candidate))
  );
}

function isProcessAlive(pid) {
  if (!Number.isSafeInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function parseLockOwnerPid(raw) {
  const trimmed = typeof raw === 'string' ? raw.trim() : '';
  if (!trimmed) return null;
  if (trimmed.startsWith('{')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (Number.isSafeInteger(parsed?.pid) && parsed.pid > 0) {
        return parsed.pid;
      }
      return null;
    } catch {
      return null;
    }
  }
  const firstLine = trimmed.split(/\r?\n/)[0]?.trim() ?? '';
  if (/^\d+$/.test(firstLine)) {
    const pid = Number.parseInt(firstLine, 10);
    return Number.isSafeInteger(pid) && pid > 0 ? pid : null;
  }
  return null;
}

export function toForwardSlashPath(filePath) {
  return String(filePath).replace(/\\/g, '/');
}

export function normalizePathKey(filePath, platform = process.platform) {
  const normalized = toForwardSlashPath(filePath).replace(/\/+$/, '');
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

/**
 * Normalizes a plugins.json registry owner path for ownership equality checks.
 * Preserves literal backslashes on POSIX (where `\` is a valid filename character).
 */
export function normalizeRegistryOwnerKey(filePath, platform = process.platform) {
  const str = String(filePath);
  if (platform === 'win32') {
    return toForwardSlashPath(str).replace(/\/+$/, '').toLowerCase();
  }
  return str.replace(/\/+$/, '');
}

function parseNodeMajor(versionString) {
  const match = String(versionString).match(/^v?(\d+)/);
  return match ? Number.parseInt(match[1], 10) : 0;
}

function sleepSync(ms) {
  const arr = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(arr, 0, 0, ms);
}

function resolveTargetFileForUpdate(filePath) {
  try {
    if (fs.lstatSync(filePath).isSymbolicLink()) {
      return fs.realpathSync(filePath);
    }
  } catch {
    // Missing or dangling target: fall through to path.resolve(filePath).
  }
  return path.resolve(filePath);
}

export function writeFileAtomic(filePath, content) {
  const target = resolveTargetFileForUpdate(filePath);
  const dir = path.dirname(target);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = path.join(
    dir,
    `.${path.basename(target)}.tmp-${process.pid}-${crypto.randomUUID()}`,
  );
  try {
    fs.writeFileSync(tmpPath, content, 'utf8');
    fs.renameSync(tmpPath, target);
  } catch (err) {
    try {
      fs.rmSync(tmpPath, { force: true });
    } catch {
      // Ignore temp cleanup errors.
    }
    throw err;
  }
}

function writeJsonAtomic(filePath, data) {
  writeFileAtomic(filePath, `${JSON.stringify(data, null, 2)}\n`);
}

function sha256Buffer(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

function isLockReclaimable(lockPath, staleMs) {
  try {
    const stat = fs.statSync(lockPath);
    const existingRaw = fs.readFileSync(lockPath, 'utf8');
    const ownerPid = parseLockOwnerPid(existingRaw);
    if (ownerPid !== null) {
      return !isProcessAlive(ownerPid);
    }
    return Date.now() - stat.mtimeMs > staleMs;
  } catch {
    return false;
  }
}

function tryAcquireLockFile(lockPath, lockContent) {
  const fd = fs.openSync(lockPath, 'wx');
  try {
    fs.writeFileSync(fd, lockContent, 'utf8');
    return fd;
  } catch (err) {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore.
    }
    try {
      fs.rmSync(lockPath, { force: true });
    } catch {
      // Ignore.
    }
    throw err;
  }
}

function withFileLock(targetPath, fn, { waitMs = LOCK_WAIT_MS, staleMs = LOCK_STALE_MS } = {}) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const lockPath = `${targetPath}.parley.lock`;
  const reclaimPath = `${lockPath}.reclaim`;
  const deadline = Date.now() + waitMs;
  const lockToken = crypto.randomUUID();
  const lockContent = `${JSON.stringify({ pid: process.pid, token: lockToken, createdAt: Date.now() })}\n`;
  let fd = null;

  while (fd === null) {
    try {
      fd = tryAcquireLockFile(lockPath, lockContent);
    } catch (err) {
      if (err?.code !== 'EEXIST') throw err;
      if (isLockReclaimable(lockPath, staleMs)) {
        // Serialize stale-lock reclamation through an exclusive sidecar lock and re-verify
        // liveness inside it so concurrent reclaimers can never delete a live replacement lock.
        let reclaimFd = null;
        try {
          reclaimFd = fs.openSync(reclaimPath, 'wx');
        } catch (reclaimErr) {
          if (reclaimErr?.code !== 'EEXIST') throw reclaimErr;
        }
        if (reclaimFd !== null) {
          try {
            if (isLockReclaimable(lockPath, staleMs)) {
              fs.rmSync(lockPath, { force: true });
              try {
                fd = tryAcquireLockFile(lockPath, lockContent);
              } catch (acquireErr) {
                if (acquireErr?.code !== 'EEXIST') throw acquireErr;
              }
            }
          } finally {
            try {
              fs.closeSync(reclaimFd);
            } catch {
              // Ignore.
            }
            try {
              fs.rmSync(reclaimPath, { force: true });
            } catch {
              // Ignore.
            }
          }
          if (fd !== null) break;
        }
      }
      if (Date.now() >= deadline) {
        throw new Error(
          `Timed out waiting for Parley lock on ${targetPath} (${lockPath}; reclamation sidecar: ${reclaimPath}). ` +
            `Another Parley setup/uninstall may be running. If you confirm no Parley installer is active, remove ${lockPath} (and ${reclaimPath} if present) manually and retry.`,
        );
      }
      sleepSync(25);
    }
  }

  try {
    return fn();
  } finally {
    try {
      fs.closeSync(fd);
    } catch {
      // Ignore.
    }
    try {
      if (fs.readFileSync(lockPath, 'utf8') === lockContent) {
        fs.rmSync(lockPath, { force: true });
      }
    } catch {
      // Lock already removed or replaced by another owner; never unlink someone else's lock.
    }
  }
}

export function readExistingPluginsJson(pluginsJsonPath) {
  if (!fs.existsSync(pluginsJsonPath)) {
    return { exists: false, rawHash: null, data: {} };
  }
  const rawBuffer = fs.readFileSync(pluginsJsonPath);
  const rawHash = sha256Buffer(rawBuffer);
  const raw = rawBuffer.toString('utf8').trim();
  if (!raw) {
    return { exists: true, rawHash, data: {} };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    throw new Error(`Failed to parse existing ${pluginsJsonPath}: ${err.message}`);
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Expected ${pluginsJsonPath} to contain a JSON object.`);
  }
  if (
    Object.prototype.hasOwnProperty.call(parsed, 'entries') &&
    parsed.entries !== undefined &&
    !Array.isArray(parsed.entries)
  ) {
    throw new Error(`Expected ${pluginsJsonPath} "entries" field to be an array.`);
  }
  return { exists: true, rawHash, data: parsed };
}

function assertNoInterveningEdit(pluginsJsonPath, expectedHash) {
  const existsNow = fs.existsSync(pluginsJsonPath);
  if (expectedHash === null) {
    if (existsNow) {
      throw new Error(
        `${pluginsJsonPath} was created concurrently during setup; aborting without overwriting.`,
      );
    }
    return;
  }
  if (!existsNow) {
    throw new Error(
      `${pluginsJsonPath} was removed concurrently during setup; aborting without overwriting.`,
    );
  }
  const currentHash = sha256Buffer(fs.readFileSync(pluginsJsonPath));
  if (currentHash !== expectedHash) {
    throw new Error(
      `${pluginsJsonPath} was modified concurrently during setup; re-run setup to avoid losing changes.`,
    );
  }
}

export function inspectRegistrationReceipt(receiptPath, { platform = process.platform } = {}) {
  let raw;
  try {
    raw = fs.readFileSync(receiptPath, 'utf8');
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return {
        status: 'missing',
        receipt: null,
        schemaVersion: null,
        legacyUnversioned: false,
        error: null,
      };
    }
    return {
      status: 'read-error',
      receipt: null,
      schemaVersion: null,
      legacyUnversioned: false,
      error: `Failed to read Parley registration receipt at ${receiptPath}: ${
        err instanceof Error ? err.message : String(err)
      }`,
    };
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch (err) {
    // Malformed receipt is reported explicitly so setup fails closed and uninstall preserves releases.
    return {
      status: 'corrupt',
      receipt: null,
      schemaVersion: null,
      legacyUnversioned: false,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return {
      status: 'corrupt',
      receipt: null,
      schemaVersion: null,
      legacyUnversioned: false,
      error: `Registration receipt at ${receiptPath} must be a JSON object.`,
    };
  }
  const legacyUnversioned = parsed.schemaVersion === undefined;
  if (!legacyUnversioned && parsed.schemaVersion !== REGISTRATION_SCHEMA_VERSION) {
    return {
      status: 'unsupported-schema',
      receipt: null,
      schemaVersion: parsed.schemaVersion,
      legacyUnversioned: false,
      error: `Unsupported Parley registration receipt schemaVersion (${JSON.stringify(parsed.schemaVersion)}) at ${receiptPath}; this Parley CLI supports schemaVersion ${REGISTRATION_SCHEMA_VERSION}. Upgrade Parley before running setup or uninstall.`,
    };
  }
  if (
    typeof parsed.pluginsJsonPath !== 'string' ||
    !isFullyQualifiedPath(parsed.pluginsJsonPath, platform)
  ) {
    return {
      status: 'corrupt',
      receipt: null,
      schemaVersion: REGISTRATION_SCHEMA_VERSION,
      legacyUnversioned,
      error: `Registration receipt at ${receiptPath} is missing a valid absolute pluginsJsonPath ownership record.`,
    };
  }
  return {
    status: 'ok',
    receipt: legacyUnversioned
      ? { ...parsed, schemaVersion: REGISTRATION_SCHEMA_VERSION }
      : parsed,
    schemaVersion: REGISTRATION_SCHEMA_VERSION,
    legacyUnversioned,
    error: null,
  };
}

export function readRegistrationReceipt(receiptPath, options) {
  const inspected = inspectRegistrationReceipt(receiptPath, options);
  return inspected.status === 'ok' ? inspected.receipt : null;
}

function isSymlinkOrJunction(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

function isManagedReleasePluginsRoot(entryPath, releasesDir, platform = process.platform) {
  if (typeof entryPath !== 'string' || !entryPath.trim()) return false;
  const normEntry = normalizePathKey(entryPath, platform);
  const normReleases = normalizePathKey(releasesDir, platform);
  if (!normEntry.startsWith(`${normReleases}/`)) return false;
  const rel = normEntry.slice(normReleases.length + 1);
  // Expect exactly `<releaseId>/plugins`
  const parts = rel.split('/');
  return parts.length === 2 && parts[0].length > 0 && parts[1] === 'plugins';
}

/**
 * Verifies whether an existing `plugins.json` entry is a dedicated legacy Parley
 * repository checkout (`.../hosts/antigravity/plugins` containing ONLY `parley/`
 * with a valid Parley manifest and Parley MCP launcher).
 */
function inspectLegacyParleyCheckout(entryPath) {
  if (typeof entryPath !== 'string' || !entryPath.trim()) return null;
  const resolvedRoot = path.resolve(entryPath);
  if (!fs.existsSync(resolvedRoot)) return null;

  let dirEntries;
  try {
    dirEntries = fs.readdirSync(resolvedRoot, { withFileTypes: true });
  } catch {
    return null;
  }

  const pluginDir = path.join(resolvedRoot, 'parley');
  const manifestPath = path.join(pluginDir, 'plugin.json');
  if (!fs.existsSync(manifestPath)) return null;

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch {
    return null;
  }
  if (manifest?.name !== 'parley') return null;

  const nonParleyEntries = dirEntries.filter(
    (d) => d.name !== 'parley' && !d.name.startsWith('.'),
  );
  if (nonParleyEntries.length > 0) {
    return { kind: 'shared-ambiguous', pluginsRoot: resolvedRoot };
  }

  // Check expected legacy repo layout: <repoRoot>/hosts/antigravity/plugins
  const normalizedForward = toForwardSlashPath(resolvedRoot).replace(/\/+$/, '');
  const looksLikeLegacyRepoPath = /\/hosts\/antigravity\/plugins$/i.test(normalizedForward);
  const repoRoot = path.resolve(resolvedRoot, '..', '..', '..');
  const serverExists = fs.existsSync(path.join(repoRoot, 'src', 'mcp', 'server.mjs'));

  let launcherMatchesParley = false;
  const mcpConfigPath = path.join(pluginDir, 'mcp_config.json');
  if (fs.existsSync(mcpConfigPath)) {
    try {
      const mcp = JSON.parse(fs.readFileSync(mcpConfigPath, 'utf8'));
      const arg0 = mcp?.mcpServers?.parley?.args?.[0];
      if (typeof arg0 === 'string' && /src[\\/]mcp[\\/]server\.mjs$/i.test(arg0)) {
        launcherMatchesParley = true;
      }
    } catch {
      launcherMatchesParley = false;
    }
  }

  if (looksLikeLegacyRepoPath && serverExists && (launcherMatchesParley || !fs.existsSync(mcpConfigPath))) {
    return {
      kind: 'verified-legacy-repo',
      pluginsRoot: resolvedRoot,
      repoRoot,
      legacyLocalConfigPath: path.join(repoRoot, 'local', 'config.json'),
    };
  }

  return { kind: 'shared-ambiguous', pluginsRoot: resolvedRoot };
}

function collectFilesRecursive(baseDir, relPrefix, outList) {
  if (!fs.existsSync(baseDir)) return;
  const entries = fs.readdirSync(baseDir, { withFileTypes: true });
  for (const entry of entries) {
    if (entry.name === 'mcp_config.json') continue; // Never copy generated configs.
    const fullPath = path.join(baseDir, entry.name);
    const relPath = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      collectFilesRecursive(fullPath, relPath, outList);
    } else if (entry.isFile()) {
      outList.push({ relPath, fullPath });
    }
  }
}

/**
 * Collects the deterministic payload file list for an immutable staged release.
 */
function collectStagedPayloadFiles(repoRoot) {
  const files = [];
  const addFileIfExists = (srcRel, destRel = srcRel) => {
    const fullPath = path.join(repoRoot, srcRel);
    if (fs.existsSync(fullPath) && fs.statSync(fullPath).isFile()) {
      files.push({ relPath: toForwardSlashPath(destRel), fullPath });
    }
  };

  addFileIfExists('package.json', 'package.json');
  collectFilesRecursive(path.join(repoRoot, 'src'), 'src', files);

  const pluginSrcDir = path.join(repoRoot, 'hosts', 'antigravity', 'plugins', 'parley');
  collectFilesRecursive(pluginSrcDir, 'plugins/parley', files);

  // Include referenced documentation so staged skills have no broken links.
  addFileIfExists('docs/council-protocol.md', 'docs/council-protocol.md');
  addFileIfExists('docs/security.md', 'docs/security.md');
  addFileIfExists('README.md', 'README.md');

  files.sort((a, b) => (a.relPath < b.relPath ? -1 : a.relPath > b.relPath ? 1 : 0));
  return files;
}

/**
 * Computes a non-circular release content + launcher hash using a `<RELEASE_ROOT>`
 * placeholder for the server entrypoint path.
 */
export function computeReleaseHash(payloadFiles, launcherSpec) {
  const hash = crypto.createHash('sha256');
  for (const file of payloadFiles) {
    hash.update(`FILE:${file.relPath}\0`);
    hash.update(fs.readFileSync(file.fullPath));
    hash.update('\0');
  }
  hash.update(`LAUNCHER:${JSON.stringify(launcherSpec)}\0`);
  return hash.digest('hex').slice(0, 12);
}

function verifyExistingRelease(releaseDir, expectedMcpConfig, expectedPayloadFiles) {
  try {
    const mcpPath = path.join(releaseDir, 'plugins', 'parley', 'mcp_config.json');
    const actualMcp = JSON.parse(fs.readFileSync(mcpPath, 'utf8'));
    if (JSON.stringify(actualMcp) !== JSON.stringify(expectedMcpConfig)) {
      return false;
    }
    for (const file of expectedPayloadFiles) {
      const stagedPath = path.join(releaseDir, ...file.relPath.split('/'));
      if (!fs.existsSync(stagedPath)) return false;
      const expectedBuf = fs.readFileSync(file.fullPath);
      const actualBuf = fs.readFileSync(stagedPath);
      if (!expectedBuf.equals(actualBuf)) return false;
    }
    return true;
  } catch {
    return false;
  }
}

function removeDirWithRetries(targetPath) {
  if (!fs.existsSync(targetPath)) return { removed: true, error: null };
  let lastErr = null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    try {
      fs.rmSync(targetPath, { recursive: true, force: true });
      return { removed: true, error: null };
    } catch (err) {
      lastErr = err;
      if (!WINDOWS_RETRYABLE_DELETE_CODES.has(err?.code)) {
        break;
      }
      sleepSync(100 * (attempt + 1));
    }
  }
  return { removed: false, error: lastErr };
}

function migrateLegacyConfigFile(legacyConfigPath, legacyRepoRoot, homeConfigPath, dryRun, log) {
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(legacyConfigPath, 'utf8'));
  } catch (err) {
    throw new Error(
      `Cannot migrate legacy config at ${legacyConfigPath}: failed to parse JSON (${err.message}).`,
    );
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Cannot migrate legacy config at ${legacyConfigPath}: expected a JSON object.`);
  }

  const migrated = { ...parsed };
  if (typeof migrated.worktreeRoot === 'string' && migrated.worktreeRoot.trim().length > 0) {
    const trimmed = migrated.worktreeRoot.trim();
    if (!WINDOWS_DRIVE_RELATIVE_RE.test(trimmed) && !path.isAbsolute(trimmed)) {
      migrated.worktreeRoot = path.resolve(legacyRepoRoot, trimmed);
    }
  }

  if (dryRun) {
    log(`[DryRun] Would migrate ${legacyConfigPath} -> ${homeConfigPath}:`);
    log(JSON.stringify(migrated, null, 2));
  } else {
    writeJsonAtomic(homeConfigPath, migrated);
    log(`[OK] Migrated legacy config ${legacyConfigPath} -> ${homeConfigPath}`);
  }
  return migrated;
}

export function parseSetupArgs(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      'dry-run': { type: 'boolean', default: false },
      uninstall: { type: 'boolean', default: false },
      link: { type: 'boolean', default: false },
      'migrate-config': { type: 'boolean', default: false },
      'use-node-from-path': { type: 'boolean', default: false },
      'plugins-json': { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
    strict: true,
    allowPositionals: false,
  });

  return {
    dryRun: values['dry-run'],
    uninstall: values.uninstall,
    link: values.link,
    migrateConfig: values['migrate-config'],
    useNodeFromPath: values['use-node-from-path'],
    pluginsJsonPath: values['plugins-json'] ?? null,
    help: values.help,
  };
}

export function printHelp(log = console.log) {
  log(
    [
      'Parley Setup (Cross-Platform)',
      '',
      'Usage: parley setup [options]  (or: node scripts/setup.mjs [options])',
      '',
      'Options:',
      '  --link                Register this checkout in place (zero-copy dev mode) instead of staging into ~/.parley/releases/',
      '  --migrate-config      Copy legacy <repo>/local/config.json to ~/.parley/config.json (resolving relative worktreeRoot)',
      '  --dry-run             Preview changes without writing or deleting files',
      '  --uninstall           Unregister Parley from Antigravity plugins.json and delete managed releases',
      '  --use-node-from-path  Write "node" instead of the resolved Node binary path in mcp_config.json',
      '  --plugins-json <path> Override target plugins.json path (default: ~/.gemini/config/plugins.json)',
      '  -h, --help            Show this help message',
    ].join('\n'),
  );
}

/**
 * Stages an immutable Parley release under `~/.parley/releases/<version>-<hash>/`
 * (or links the repo in-place with `link: true`) and atomically registers it in
 * `~/.gemini/config/plugins.json`.
 */
export function runSetup(options = {}) {
  const repoRoot = path.resolve(options.repoRoot ?? getRepoRoot());
  const homedir = path.resolve(options.homedir ?? os.homedir());
  const parleyHome = path.resolve(options.parleyHome ?? getParleyHome({ homedir }));
  const releasesDir = path.join(parleyHome, 'releases');
  const receiptPath = path.join(parleyHome, 'registration.json');
  const homeConfigPath = path.join(parleyHome, 'config.json');
  const platform = options.platform ?? process.platform;
  const rawPluginsJsonPath = path.resolve(
    options.pluginsJsonPath ?? path.join(homedir, '.gemini', 'config', 'plugins.json'),
  );
  // Preserve symlinked dotfiles registries by locking/reading/writing the resolved target file.
  const pluginsJsonPath = resolveTargetFileForUpdate(rawPluginsJsonPath);
  const defaultPluginsJsonPath = resolveTargetFileForUpdate(
    path.join(homedir, '.gemini', 'config', 'plugins.json'),
  );
  const pluginsJsonKey = normalizeRegistryOwnerKey(pluginsJsonPath, platform);
  const defaultPluginsJsonKey = normalizeRegistryOwnerKey(defaultPluginsJsonPath, platform);
  const dryRun = Boolean(options.dryRun);
  const uninstall = Boolean(options.uninstall);
  const linkMode = Boolean(options.link);
  const migrateConfig = Boolean(options.migrateConfig);
  const useNodeFromPath = Boolean(options.useNodeFromPath);
  const nodeVersion = options.nodeVersion ?? process.version;
  const nodeExecPath = options.nodeExecPath ?? process.execPath;
  const env = options.env ?? process.env;
  const cwd = options.cwd ?? process.cwd();
  const log = options.log ?? console.log;
  const writeJson = options._writeJsonAtomic ?? writeJsonAtomic;
  const lockOpts = {
    ...(options._lockWaitMs !== undefined ? { waitMs: options._lockWaitMs } : {}),
    ...(options._lockStaleMs !== undefined ? { staleMs: options._lockStaleMs } : {}),
  };

  const execute = () => {
    // 1. Validate existing plugins.json and registration receipt BEFORE any writes or deletions.
    const pluginsSnap = readExistingPluginsJson(pluginsJsonPath);
    const existing = pluginsSnap.data;
    const existingEntries = Array.isArray(existing.entries) ? [...existing.entries] : [];
    const receiptInfo = inspectRegistrationReceipt(receiptPath, { platform });
    if (receiptInfo.status === 'unsupported-schema' || receiptInfo.status === 'read-error') {
      throw new Error(receiptInfo.error);
    }
    const receipt = receiptInfo.receipt;
    const receiptPluginsKey =
      receiptInfo.status === 'ok'
        ? normalizeRegistryOwnerKey(resolveTargetFileForUpdate(receipt.pluginsJsonPath), platform)
        : null;
    const receiptMalformed = receiptInfo.status === 'corrupt';

    const repoPluginsRoot = path.join(repoRoot, 'hosts', 'antigravity', 'plugins');
    const repoMcpConfigPath = path.join(repoPluginsRoot, 'parley', 'mcp_config.json');
    const repoPluginsKey = normalizePathKey(repoPluginsRoot, platform);
    const receiptKey = receipt?.pluginsRoot
      ? normalizePathKey(receipt.pluginsRoot, platform)
      : null;

    if (uninstall) {
      let removedEntry = false;
      let removedRepoEntry = false;
      const filtered = existingEntries.filter((entry) => {
        if (!entry || typeof entry !== 'object' || typeof entry.path !== 'string') {
          return true;
        }
        const entryKey = normalizePathKey(entry.path, platform);
        const isReceiptMatch = receiptKey !== null && entryKey === receiptKey;
        const isManagedMatch = isManagedReleasePluginsRoot(entry.path, releasesDir, platform);
        const isRepoMatch = entryKey === repoPluginsKey;
        if (isReceiptMatch || isManagedMatch || isRepoMatch) {
          removedEntry = true;
          if (isRepoMatch) {
            removedRepoEntry = true;
          }
          return false;
        }
        return true;
      });

      if (pluginsSnap.exists) {
        const updated = { ...existing, entries: filtered };
        if (dryRun) {
          log(`[DryRun] Would update ${pluginsJsonPath}:`);
          log(JSON.stringify(updated, null, 2));
        } else {
          assertNoInterveningEdit(pluginsJsonPath, pluginsSnap.rawHash);
          writeJson(pluginsJsonPath, updated);
          log(
            removedEntry
              ? `[OK] Removed Parley entry from ${pluginsJsonPath}`
              : `[INFO] No managed Parley entry found in ${pluginsJsonPath}`,
          );
        }
      } else {
        log(`[INFO] ${pluginsJsonPath} does not exist; nothing to unregister.`);
      }

      // Scope Option B release and linked-launcher cleanup strictly to the owning registry.
      // Never treat a malformed or ownerless receipt as absent.
      const receiptMatchesRegistry =
        receiptInfo.status === 'ok'
          ? receiptPluginsKey === pluginsJsonKey
          : receiptInfo.status === 'missing'
            ? pluginsJsonKey === defaultPluginsJsonKey
            : false;

      let deletedReceipt = false;
      if (receiptMatchesRegistry && fs.existsSync(receiptPath)) {
        deletedReceipt = true;
        if (dryRun) {
          log(`[DryRun] Would delete ${receiptPath}`);
        } else {
          fs.rmSync(receiptPath, { force: true });
        }
      }

      let deletedMcpConfig = false;
      if (
        fs.existsSync(repoMcpConfigPath) &&
        receiptMatchesRegistry &&
        (removedRepoEntry || linkMode)
      ) {
        deletedMcpConfig = true;
        if (dryRun) {
          log(`[DryRun] Would delete ${repoMcpConfigPath}`);
        } else {
          fs.rmSync(repoMcpConfigPath, { force: true });
          log(`[OK] Deleted generated ${repoMcpConfigPath}`);
        }
      }

      // Option B: Delete verified managed ~/.parley/releases/ directories by default ONLY when
      // uninstalling the registry that owns those releases (never breaking another registry).
      let deletedReleases = false;
      const leftoverPaths = [];
      if (receiptMalformed) {
        log(
          `[WARN] Registration receipt at ${receiptPath} is malformed (${receiptInfo.error}); preserving ${receiptPath} and managed releases until inspected manually.`,
        );
        if (fs.existsSync(receiptPath)) {
          leftoverPaths.push(receiptPath);
        }
        if (!linkMode && fs.existsSync(releasesDir)) {
          leftoverPaths.push(releasesDir);
        }
      } else if (!linkMode && receiptMatchesRegistry && fs.existsSync(releasesDir)) {
        if (isSymlinkOrJunction(parleyHome) || isSymlinkOrJunction(releasesDir)) {
          log(
            `[WARN] Refusing to delete ${releasesDir} because it (or ${parleyHome}) is a symlink or junction.`,
          );
          leftoverPaths.push(releasesDir);
        } else if (dryRun) {
          deletedReleases = true;
          log(`[DryRun] Would delete managed releases directory ${releasesDir}`);
        } else {
          const rmRes = removeDirWithRetries(releasesDir);
          if (rmRes.removed) {
            deletedReleases = true;
            log(`[OK] Deleted managed Parley releases at ${releasesDir}`);
          } else {
            leftoverPaths.push(releasesDir);
            log(
              `[WARN] Could not completely delete ${releasesDir} (${rmRes.error?.code ?? rmRes.error?.message}). Close Antigravity and re-run uninstall or remove it manually.`,
            );
          }
        }
      }

      if (fs.existsSync(homeConfigPath)) {
        log(`[INFO] Preserved user configuration at ${homeConfigPath}`);
      }

      return {
        action: 'uninstall',
        dryRun,
        removedEntry,
        deletedReceipt,
        deletedMcpConfig,
        deletedReleases,
        leftoverPaths,
        mcpConfigPath: repoMcpConfigPath,
        pluginsJsonPath,
        receiptPath,
        releasesDir,
      };
    }

    // --- INSTALL / STAGE / LINK ---
    // Enforce single owning registry per Parley home before mutating any files.
    if (receiptMalformed) {
      throw new Error(
        `Parley registration receipt at ${receiptPath} is malformed (${receiptInfo.error}). Inspect or remove it manually before running setup.`,
      );
    }
    if (receiptInfo.status === 'ok' && receiptPluginsKey !== pluginsJsonKey) {
      throw new Error(
        `Parley home ${parleyHome} is already registered to ${receipt.pluginsJsonPath} (recorded in ${receiptPath}). ` +
          `Uninstall that registration first (\`parley uninstall --plugins-json "${receipt.pluginsJsonPath}"\`) before registering ${pluginsJsonPath}.`,
      );
    }

    const major = parseNodeMajor(nodeVersion);
    if (major < 24) {
      throw new Error(`Parley requires Node.js >= 24.0.0, found ${nodeVersion}.`);
    }

    const serverScript = path.join(repoRoot, 'src', 'mcp', 'server.mjs');
    const pluginManifest = path.join(repoPluginsRoot, 'parley', 'plugin.json');
    if (!fs.existsSync(serverScript)) {
      throw new Error(`Cannot locate Parley MCP server entrypoint at: ${serverScript}`);
    }
    if (!fs.existsSync(pluginManifest)) {
      throw new Error(`Cannot locate Antigravity plugin manifest at: ${pluginManifest}`);
    }

    // Classify existing entries in plugins.json BEFORE touching disk.
    const ownedIndexes = [];
    const verifiedLegacyClones = [];
    const ambiguousEntries = [];

    for (let i = 0; i < existingEntries.length; i += 1) {
      const entry = existingEntries[i];
      if (!entry || typeof entry !== 'object' || typeof entry.path !== 'string') continue;
      const entryKey = normalizePathKey(entry.path, platform);

      if (
        (receiptKey !== null && entryKey === receiptKey) ||
        isManagedReleasePluginsRoot(entry.path, releasesDir, platform) ||
        (linkMode && entryKey === repoPluginsKey)
      ) {
        ownedIndexes.push(i);
        // If this owned entry was a `--link` repo checkout, still inspect it for legacy local/config.json.
        const inspectedOwned = inspectLegacyParleyCheckout(entry.path);
        if (inspectedOwned?.kind === 'verified-legacy-repo') {
          verifiedLegacyClones.push(inspectedOwned);
        }
        continue;
      }

      const inspected = inspectLegacyParleyCheckout(entry.path);
      if (inspected?.kind === 'verified-legacy-repo') {
        ownedIndexes.push(i);
        verifiedLegacyClones.push(inspected);
      } else if (inspected?.kind === 'shared-ambiguous') {
        ambiguousEntries.push(inspected);
      }
    }

    if (ambiguousEntries.length > 0) {
      const pathsList = ambiguousEntries.map((a) => a.pluginsRoot).join(', ');
      throw new Error(
        `Found existing Parley plugin inside a shared or non-managed plugins directory (${pathsList}). ` +
          `Remove that Parley directory manually first to avoid duplicate live Parley MCP servers.`,
      );
    }

    // Guard against silent policy reset when switching to a staged release from ANY
    // registered legacy clone OR from the current source checkout carrying local/config.json.
    let migratedConfig = false;
    if (!linkMode && !fs.existsSync(homeConfigPath)) {
      const legacyConfigCandidates = [];
      const seenLegacyConfigKeys = new Set();
      const addLegacyCandidate = (legacyRepoRoot, legacyConfigPath) => {
        if (!fs.existsSync(legacyConfigPath)) return;
        const key = normalizePathKey(path.resolve(legacyConfigPath), platform);
        if (!seenLegacyConfigKeys.has(key)) {
          seenLegacyConfigKeys.add(key);
          legacyConfigCandidates.push({ repoRoot: legacyRepoRoot, legacyLocalConfigPath: legacyConfigPath });
        }
      };
      for (const legacy of verifiedLegacyClones) {
        addLegacyCandidate(legacy.repoRoot, legacy.legacyLocalConfigPath);
      }
      addLegacyCandidate(repoRoot, path.join(repoRoot, 'local', 'config.json'));

      for (const candidate of legacyConfigCandidates) {
        if (!migrateConfig) {
          throw new Error(
            `Legacy Parley checkout has local policy/config at ${candidate.legacyLocalConfigPath}, ` +
              `but ${homeConfigPath} does not exist. Switching to a staged release would silently drop that policy. ` +
              `Re-run with --migrate-config to migrate it safely to ${homeConfigPath} (or copy/remove it manually).`,
          );
        }
        migrateLegacyConfigFile(
          candidate.legacyLocalConfigPath,
          candidate.repoRoot,
          homeConfigPath,
          dryRun,
          log,
        );
        migratedConfig = true;
        break;
      }
    }

    // Discover durable fallback tool bin directories for GUI hosts.
    let configuredCodexCommand = 'codex';
    try {
      const currentCfg = loadConfig({ env, homedir });
      configuredCodexCommand = currentCfg?.providers?.codex?.command ?? 'codex';
    } catch {
      // If config is broken, let doctor report it; still proceed with default command discovery.
    }
    const extraPathDirs = discoverToolBinDirs([configuredCodexCommand, 'git'], {
      env,
      platform,
      cwd,
      homedir,
      nodeExecPath,
    });
    const pathDelimiter = platform === 'win32' ? ';' : ':';
    const launcherEnv =
      extraPathDirs.length > 0
        ? { [PARLEY_EXTRA_PATH_ENV]: extraPathDirs.join(pathDelimiter) }
        : undefined;

    const commandValue = useNodeFromPath ? 'node' : toForwardSlashPath(nodeExecPath);
    const version = getPackageVersion(repoRoot);

    let targetPluginsRoot;
    let targetMcpConfigPath;
    let mcpConfig;
    let releaseId = null;
    let releaseDir = null;

    if (linkMode) {
      targetPluginsRoot = repoPluginsRoot;
      targetMcpConfigPath = repoMcpConfigPath;
      mcpConfig = {
        mcpServers: {
          parley: {
            command: commandValue,
            args: [toForwardSlashPath(serverScript)],
            ...(launcherEnv ? { env: launcherEnv } : {}),
          },
        },
      };

      if (dryRun) {
        log(`[DryRun] Would write ${targetMcpConfigPath}:`);
        log(JSON.stringify(mcpConfig, null, 2));
      } else {
        writeJsonAtomic(targetMcpConfigPath, mcpConfig);
        log(`[OK] Generated linked ${targetMcpConfigPath}`);
      }
    } else {
      const payloadFiles = collectStagedPayloadFiles(repoRoot);
      const normalizedLauncherSpec = {
        command: commandValue,
        args: ['<RELEASE_ROOT>/src/mcp/server.mjs'],
        ...(launcherEnv ? { env: launcherEnv } : {}),
      };
      const hash12 = computeReleaseHash(payloadFiles, normalizedLauncherSpec);
      releaseId = `${version}-${hash12}`;
      releaseDir = path.join(releasesDir, releaseId);
      targetPluginsRoot = path.join(releaseDir, 'plugins');
      targetMcpConfigPath = path.join(targetPluginsRoot, 'parley', 'mcp_config.json');

      mcpConfig = {
        mcpServers: {
          parley: {
            command: commandValue,
            args: [toForwardSlashPath(path.join(releaseDir, 'src', 'mcp', 'server.mjs'))],
            ...(launcherEnv ? { env: launcherEnv } : {}),
          },
        },
      };

      if (dryRun) {
        log(`[DryRun] Would stage immutable release ${releaseId} into ${releaseDir}`);
        log(`[DryRun] Would write ${targetMcpConfigPath}:`);
        log(JSON.stringify(mcpConfig, null, 2));
      } else {
        fs.mkdirSync(releasesDir, { recursive: true });
        if (
          fs.existsSync(releaseDir) &&
          verifyExistingRelease(releaseDir, mcpConfig, payloadFiles)
        ) {
          log(`[OK] Verified existing immutable release ${releaseId}`);
        } else {
          const stagingDir = path.join(
            releasesDir,
            `.staging-${process.pid}-${crypto.randomUUID()}`,
          );
          try {
            fs.mkdirSync(stagingDir, { recursive: true });
            for (const file of payloadFiles) {
              const destPath = path.join(stagingDir, ...file.relPath.split('/'));
              fs.mkdirSync(path.dirname(destPath), { recursive: true });
              fs.copyFileSync(file.fullPath, destPath);
            }
            const stagedMcpPath = path.join(stagingDir, 'plugins', 'parley', 'mcp_config.json');
            writeJsonAtomic(stagedMcpPath, mcpConfig);

            // Validate staged release before publishing.
            if (!verifyExistingRelease(stagingDir, mcpConfig, payloadFiles)) {
              throw new Error(`Staged release verification failed for ${releaseId}.`);
            }

            if (fs.existsSync(releaseDir)) {
              const backupDir = `${releaseDir}.replaced-${process.pid}-${crypto.randomUUID()}`;
              fs.renameSync(releaseDir, backupDir);
              try {
                fs.renameSync(stagingDir, releaseDir);
              } catch (swapErr) {
                fs.renameSync(backupDir, releaseDir);
                throw swapErr;
              }
              removeDirWithRetries(backupDir);
            } else {
              fs.renameSync(stagingDir, releaseDir);
            }
            log(`[OK] Staged immutable release ${releaseId} at ${releaseDir}`);
          } catch (err) {
            removeDirWithRetries(stagingDir);
            throw err;
          }
        }
      }
    }

    const pluginsRootNormalized = toForwardSlashPath(targetPluginsRoot);
    const targetKey = normalizePathKey(pluginsRootNormalized, platform);

    const ownedIndexSet = new Set(ownedIndexes);
    const alreadyRegisteredExact =
      ownedIndexes.length === 1 &&
      normalizePathKey(existingEntries[ownedIndexes[0]].path, platform) === targetKey;

    let finalEntries;
    if (alreadyRegisteredExact) {
      finalEntries = existingEntries;
    } else if (ownedIndexes.length > 0) {
      // Preserve existing entry-level settings (e.g., disabled/enabled/exclude/filters) on upgrade.
      const primaryOwnedIdx = ownedIndexes[0];
      const preservedEntry = { ...existingEntries[primaryOwnedIdx], path: pluginsRootNormalized };
      finalEntries = [];
      for (let i = 0; i < existingEntries.length; i += 1) {
        if (i === primaryOwnedIdx) {
          finalEntries.push(preservedEntry);
        } else if (!ownedIndexSet.has(i)) {
          finalEntries.push(existingEntries[i]);
        }
      }
    } else {
      finalEntries = [...existingEntries, { path: pluginsRootNormalized }];
    }

    const updatedPlugins = {
      ...existing,
      entries: finalEntries,
    };

    const receiptData = {
      schemaVersion: REGISTRATION_SCHEMA_VERSION,
      version,
      mode: linkMode ? 'link' : 'staged',
      releaseId,
      pluginsRoot: pluginsRootNormalized,
      pluginsJsonPath:
        platform === 'win32' ? toForwardSlashPath(pluginsJsonPath) : String(pluginsJsonPath),
      mcpConfigPath: toForwardSlashPath(targetMcpConfigPath),
      updatedAt: new Date().toISOString(),
    };

    if (dryRun) {
      log(`[DryRun] Would write receipt ${receiptPath}`);
      log(`[DryRun] Would write ${pluginsJsonPath}:`);
      log(JSON.stringify(updatedPlugins, null, 2));
    } else {
      assertNoInterveningEdit(pluginsJsonPath, pluginsSnap.rawHash);
      // Persist ownership receipt BEFORE making the plugins.json entry live so an
      // interruption between writes cannot leave an active registration unowned.
      writeJson(receiptPath, receiptData);
      writeJson(pluginsJsonPath, updatedPlugins);
      if (alreadyRegisteredExact) {
        log(`[OK] Parley plugin path already registered in ${pluginsJsonPath}`);
      } else {
        log(`[OK] Registered ${pluginsRootNormalized} in ${pluginsJsonPath}`);
      }
    }

    log('');
    log('Setup complete. Next steps:');
    log('  1. Run: parley doctor  (or: npx @brunotnasc/parley doctor)');
    log('  2. Open Antigravity Customizations -> Installed and confirm Parley is enabled (reload Antigravity after upgrades).');

    return {
      action: 'install',
      mode: linkMode ? 'link' : 'staged',
      dryRun,
      alreadyRegistered: alreadyRegisteredExact,
      migratedConfig,
      releaseId,
      releaseDir,
      mcpConfigPath: targetMcpConfigPath,
      pluginsJsonPath,
      receiptPath,
      mcpConfig,
      pluginsConfig: updatedPlugins,
    };
  };

  if (dryRun) {
    return execute();
  }
  // Serialize ownership checks and receipt mutations at the shared Parley home first,
  // then acquire the target registry lock in a consistent global order.
  const receiptLockPath = resolveTargetFileForUpdate(receiptPath);
  const receiptLockKey = normalizeRegistryOwnerKey(receiptLockPath, platform);
  if (receiptLockKey === pluginsJsonKey) {
    return withFileLock(pluginsJsonPath, execute, lockOpts);
  }
  return withFileLock(
    receiptLockPath,
    () => withFileLock(pluginsJsonPath, execute, lockOpts),
    lockOpts,
  );
}

if (isMainModule(import.meta.url)) {
  try {
    const parsed = parseSetupArgs(process.argv.slice(2));
    if (parsed.help) {
      printHelp();
      process.exit(0);
    }
    runSetup({
      dryRun: parsed.dryRun,
      uninstall: parsed.uninstall,
      link: parsed.link,
      migrateConfig: parsed.migrateConfig,
      useNodeFromPath: parsed.useNodeFromPath,
      pluginsJsonPath: parsed.pluginsJsonPath ?? undefined,
    });
  } catch (err) {
    console.error(`Parley setup failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
