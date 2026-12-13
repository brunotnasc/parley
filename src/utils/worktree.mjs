import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { getRepoRoot } from './config.mjs';
import { getParleyReleasesDir } from './entry.mjs';
import { runCommandSimple } from './exec.mjs';

export const MANAGED_WORKTREE_NAME_RE = /^wt_[a-f0-9]{12}$/;

const GIT_ENV_SCRUB_KEYS = new Set([
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_COMMON_DIR',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_CONFIG',
  'GIT_CONFIG_PARAMETERS',
  'GIT_CONFIG_COUNT',
  'GIT_SUPER_PREFIX',
]);

const UNSAFE_REPO_CONFIG_PATTERNS = Object.freeze([
  /^hook\./i,
  /^includeif\./i,
  /^filter\..*\.(?:smudge|clean|process)$/i,
  /^core\.sshcommand$/i,
  /^core\.askpass$/i,
  /^diff\..*\.textconv$/i,
]);

const COMMIT_OID_RE = /^[a-f0-9]{40}(?:[a-f0-9]{24})?$/i;

/**
 * Clones an environment map and strips inherited Git repository-selection and
 * config-injection variables so Git commands always target the explicit `cwd`.
 */
export function buildScrubbedGitEnv(baseEnv = process.env) {
  const env = {};
  for (const [key, value] of Object.entries(baseEnv ?? {})) {
    if (!GIT_ENV_SCRUB_KEYS.has(key.toUpperCase())) {
      env[key] = value;
    }
  }
  return env;
}

export async function runGitCommand(
  cwd,
  args,
  { timeoutMs = 10_000, signal = null, env = process.env } = {},
) {
  const result = await runCommandSimple('git', args, {
    cwd,
    timeoutMs,
    signal,
    env: buildScrubbedGitEnv(env),
  });
  if (result.timedOut) {
    throw new Error(`Git command timed out after ${timeoutMs}ms: git ${args[0] ?? ''}`.trim());
  }
  if (result.cancelled) {
    const err = new Error(`Git command cancelled: git ${args[0] ?? ''}`.trim());
    err.name = 'AbortError';
    throw err;
  }
  if (result.error) {
    throw new Error(`Failed to execute git: ${result.error.message || String(result.error)}`);
  }
  if (result.outputTruncated?.stdout) {
    throw new Error(`Git command stdout exceeded capture limit: git ${args[0] ?? ''}`.trim());
  }
  return result;
}

export function canonicalizePath(targetPath) {
  return fs.realpathSync.native(targetPath);
}

/**
 * Resolves a path that may not exist yet by canonicalizing its nearest existing
 * ancestor via `fs.realpathSync.native` and re-appending remaining segments.
 */
export function canonicalizeWithNearestAncestor(targetPath) {
  const resolved = path.resolve(targetPath);
  const missingSegments = [];
  let cursor = resolved;
  while (!fs.existsSync(cursor)) {
    const parent = path.dirname(cursor);
    if (parent === cursor) break;
    missingSegments.unshift(path.basename(cursor));
    cursor = parent;
  }
  const base = fs.existsSync(cursor) ? fs.realpathSync.native(cursor) : cursor;
  return missingSegments.length > 0 ? path.join(base, ...missingSegments) : base;
}

export function normalizePathKey(targetPath, platform = process.platform) {
  const normalized = path.normalize(targetPath);
  const root = path.parse(normalized).root;
  const trimmed =
    normalized.length > root.length ? normalized.replace(/[\\/]+$/, '') : normalized;
  const slashes = trimmed.replace(/\\/g, '/');
  return platform === 'win32' ? slashes.toLowerCase() : slashes;
}

/**
 * Compares two existing paths using OS file identity (`dev` + `ino`) when
 * available, avoiding unsafe unconditional lowercasing on case-sensitive NTFS
 * directories while still handling junctions and drive letter casing.
 */
export function isSamePathIdentity(pathA, pathB, platform = process.platform) {
  try {
    const statA = fs.statSync(pathA, { bigint: true });
    const statB = fs.statSync(pathB, { bigint: true });
    if (statA.ino !== 0n && statB.ino !== 0n) {
      return statA.dev === statB.dev && statA.ino === statB.ino;
    }
  } catch {
    // Fall back to canonical lexical comparison when one path does not exist.
  }
  return normalizePathKey(pathA, platform) === normalizePathKey(pathB, platform);
}

function isNestedUnder(parentPath, childPath, platform = process.platform) {
  const parentNorm = normalizePathKey(parentPath, platform);
  const childNorm = normalizePathKey(childPath, platform);
  if (parentNorm === childNorm) return false;

  const parentRoot = normalizePathKey(path.parse(path.normalize(parentPath)).root, platform);
  const childRoot = normalizePathKey(path.parse(path.normalize(childPath)).root, platform);
  if (parentRoot !== childRoot) return false;

  const prefix = parentNorm.endsWith('/') ? parentNorm : `${parentNorm}/`;
  return childNorm.startsWith(prefix);
}

export function isOverlappingOrNested(pathA, pathB, platform = process.platform) {
  return (
    isSamePathIdentity(pathA, pathB, platform) ||
    isNestedUnder(pathA, pathB, platform) ||
    isNestedUnder(pathB, pathA, platform)
  );
}

export function isStrictDirectChild(parentCanonical, childCanonical, namePattern = MANAGED_WORKTREE_NAME_RE) {
  const parentDir = path.dirname(childCanonical);
  if (parentDir === childCanonical) return false;
  if (!isSamePathIdentity(parentDir, parentCanonical)) return false;
  return namePattern.test(path.basename(childCanonical));
}

function stripSingleTrailingNewline(text) {
  return text.replace(/\r?\n$/, '');
}

async function runGitSingleLine(cwd, args, options) {
  const res = await runGitCommand(cwd, args, options);
  if (res.exitCode !== 0) {
    const detail = res.stderr.trim() || `git ${args.join(' ')} exited with code ${res.exitCode}`;
    throw new Error(detail);
  }
  return stripSingleTrailingNewline(res.stdout);
}

/**
 * Inspects a Git checkout using individual single-value `rev-parse` calls
 * (avoiding fragile multi-value newline splitting) and canonicalizes paths.
 */
export async function inspectGitCheckout(dir, { signal = null, env = process.env } = {}) {
  const opts = { timeoutMs: 10_000, signal, env };
  const rawTopLevel = await runGitSingleLine(dir, ['rev-parse', '--show-toplevel'], opts);
  const rawGitDir = await runGitSingleLine(dir, ['rev-parse', '--git-dir'], opts);
  const rawCommonDir = await runGitSingleLine(dir, ['rev-parse', '--git-common-dir'], opts);

  const headRes = await runGitCommand(dir, ['rev-parse', '--verify', 'HEAD^{commit}'], opts);
  if (headRes.exitCode !== 0) {
    throw new Error(
      `Git repository at "${dir}" has no valid HEAD commit (unborn HEAD); create an initial commit before using parley_edit_worktree.`,
    );
  }
  const headCommit = stripSingleTrailingNewline(headRes.stdout).trim();
  if (!COMMIT_OID_RE.test(headCommit)) {
    throw new Error(`Unexpected HEAD commit identifier from git rev-parse: "${headCommit}".`);
  }

  return {
    checkoutRoot: canonicalizePath(rawTopLevel),
    gitDir: canonicalizePath(path.resolve(dir, rawGitDir)),
    commonGitDir: canonicalizePath(path.resolve(dir, rawCommonDir)),
    headCommit,
  };
}

/**
 * Parses `git worktree list --porcelain -z` (NUL-delimited records).
 */
export function parseWorktreeListZ(stdout) {
  const tokens = String(stdout ?? '').split('\0');
  const entries = [];
  let current = null;

  for (const token of tokens) {
    if (token === '') {
      if (current) {
        entries.push(current);
        current = null;
      }
      continue;
    }
    if (token.startsWith('worktree ')) {
      if (current) entries.push(current);
      current = {
        worktreePath: token.slice('worktree '.length),
        head: null,
        branch: null,
        detached: false,
        bare: false,
        prunable: false,
      };
    } else if (current) {
      if (token.startsWith('HEAD ')) {
        current.head = token.slice(5);
      } else if (token.startsWith('branch ')) {
        current.branch = token.slice(7);
      } else if (token === 'detached') {
        current.detached = true;
      } else if (token === 'bare') {
        current.bare = true;
      } else if (token === 'prunable' || token.startsWith('prunable ')) {
        current.prunable = true;
      }
    }
  }
  if (current) entries.push(current);

  return entries.map((entry, idx) => {
    let canonical = null;
    try {
      canonical = canonicalizePath(entry.worktreePath);
    } catch {
      canonical = null;
    }
    return {
      ...entry,
      canonicalPath: canonical,
      isPrimary: idx === 0,
    };
  });
}

export async function listGitWorktrees(dir, { signal = null, env = process.env } = {}) {
  const res = await runGitCommand(dir, ['worktree', 'list', '--porcelain', '-z'], {
    timeoutMs: 10_000,
    signal,
    env,
  });
  if (res.exitCode !== 0) {
    throw new Error(res.stderr.trim() || `git worktree list exited with code ${res.exitCode}`);
  }
  return parseWorktreeListZ(res.stdout);
}

/**
 * Parses `git config --list --includes --show-scope -z`.
 * Each record consists of `<scope>\0<key>\n<value>\0` (or `<scope>\0<key>\0`).
 */
export function parseScopedGitConfigZ(stdout) {
  const tokens = String(stdout ?? '').split('\0');
  const entries = [];
  for (let i = 0; i + 1 < tokens.length; i += 2) {
    const scope = tokens[i];
    const kv = tokens[i + 1];
    if (!scope) continue;
    const nlIdx = kv.indexOf('\n');
    const key = nlIdx === -1 ? kv : kv.slice(0, nlIdx);
    const value = nlIdx === -1 ? '' : kv.slice(nlIdx + 1);
    entries.push({ scope, key, value });
  }
  return entries;
}

export function findUnsafeRepoGitConfigEntries(entries) {
  const unsafe = [];
  for (const entry of entries) {
    if (entry.scope !== 'local' && entry.scope !== 'worktree') continue;
    const lowerKey = entry.key.toLowerCase();
    if (lowerKey === 'core.fsmonitor') {
      const lowerVal = entry.value.trim().toLowerCase();
      if (lowerVal !== 'false' && lowerVal !== '0' && lowerVal !== '') {
        unsafe.push(entry);
      }
      continue;
    }
    if (UNSAFE_REPO_CONFIG_PATTERNS.some((re) => re.test(entry.key))) {
      unsafe.push(entry);
    }
  }
  return unsafe;
}

/**
 * Audits effective repo-local and worktree-scoped Git config (including `[include]`
 * and `[includeIf]` targets) and fails closed if any executable hook, checkout
 * filter, fsmonitor, or external helper is defined by the inspected repository.
 */
export async function assertSafeRepoGitConfig(checkoutRoot, { signal = null, env = process.env } = {}) {
  const res = await runGitCommand(
    checkoutRoot,
    ['config', '--list', '--includes', '--show-scope', '-z'],
    { timeoutMs: 10_000, signal, env },
  );
  if (res.exitCode !== 0) {
    throw new Error(
      `Failed to audit repository Git configuration before checkout: ${res.stderr.trim() || `exit code ${res.exitCode}`}`,
    );
  }
  const entries = parseScopedGitConfigZ(res.stdout);
  const unsafe = findUnsafeRepoGitConfigEntries(entries);
  if (unsafe.length > 0) {
    const keys = [...new Set(unsafe.map((u) => `${u.scope}:${u.key}`))].join(', ');
    throw new Error(
      `Refusing to run git worktree add on repository with untrusted local/worktree executable Git config: ${keys}.`,
    );
  }
}

export function getEmptyHooksDir(worktreeRoot) {
  const resolvedRoot = path.resolve(worktreeRoot);
  const parent = path.dirname(resolvedRoot);
  if (parent === resolvedRoot) {
    throw new Error(`Invalid worktreeRoot "${worktreeRoot}": cannot be a filesystem root.`);
  }
  return path.join(parent, 'empty-hooks');
}

function assertProtectedPlacement({
  candidateRoot,
  emptyHooksDir,
  protectedRoots,
}) {
  for (const { label, target } of protectedRoots) {
    if (!target) continue;
    if (isOverlappingOrNested(candidateRoot, target)) {
      throw new Error(
        `Managed worktreeRoot "${candidateRoot}" must not overlap or reside inside ${label} ("${target}").`,
      );
    }
    if (emptyHooksDir && isOverlappingOrNested(emptyHooksDir, target)) {
      throw new Error(
        `Managed empty-hooks directory "${emptyHooksDir}" must not overlap or reside inside ${label} ("${target}").`,
      );
    }
  }
  if (emptyHooksDir && isOverlappingOrNested(candidateRoot, emptyHooksDir)) {
    throw new Error(
      `Managed worktreeRoot "${candidateRoot}" must not overlap empty-hooks directory "${emptyHooksDir}".`,
    );
  }
}

function buildProtectedRoots({
  callerCheckoutRoot,
  primaryCheckoutRoot,
  callerCommonGitDir,
  callerGitDir,
  installRoot,
  homedir = os.homedir(),
  worktrees = [],
  candidateRoot = null,
}) {
  let canonicalInstallRoot = null;
  try {
    canonicalInstallRoot = canonicalizePath(installRoot);
  } catch {
    canonicalInstallRoot = path.resolve(installRoot);
  }
  const parleyReleasesRoot = canonicalizeWithNearestAncestor(getParleyReleasesDir({ homedir }));
  const roots = [
    { label: 'caller checkout root', target: callerCheckoutRoot },
    { label: 'primary repository checkout', target: primaryCheckoutRoot },
    { label: 'common Git directory', target: callerCommonGitDir },
    { label: 'checkout Git directory', target: callerGitDir },
    { label: 'Parley installation root', target: canonicalInstallRoot },
    { label: 'Parley managed releases directory', target: parleyReleasesRoot },
  ];
  for (const entry of worktrees) {
    if (!entry.canonicalPath) continue;
    // Allow existing sibling Parley-managed worktrees directly under candidateRoot,
    // while still protecting every user-owned linked checkout of this repository.
    if (candidateRoot && isStrictDirectChild(candidateRoot, entry.canonicalPath)) {
      continue;
    }
    roots.push({ label: 'registered Git checkout', target: entry.canonicalPath });
  }
  return roots;
}

function getHardenedGitFlags(emptyHooksDir) {
  return [
    '-c',
    `core.hooksPath=${emptyHooksDir}`,
    '-c',
    'core.fsmonitor=false',
    '-c',
    'submodule.recurse=false',
    '-c',
    'protocol.file.allow=never',
  ];
}

/**
 * Unified strict postcondition predicate verifying that `worktreePath` is an
 * eligible, live, detached, non-primary, Parley-managed linked worktree of `cwd`'s
 * repository, distinct from both `cwd`'s checkout root and the primary checkout.
 */
export async function assertValidManagedWorktree({
  cwd,
  worktreePath,
  worktreeRoot,
  installRoot = getRepoRoot(),
  homedir = os.homedir(),
  signal = null,
  env = process.env,
}) {
  if (typeof worktreePath !== 'string' || worktreePath.trim().length === 0) {
    throw new Error('`worktreePath` must be a non-empty string.');
  }

  let wtStat;
  try {
    wtStat = fs.statSync(worktreePath);
  } catch {
    throw new Error(`Managed worktree path does not exist: ${worktreePath}`);
  }
  if (!wtStat.isDirectory()) {
    throw new Error(`Managed worktree path is not a directory: ${worktreePath}`);
  }

  let rootStat;
  try {
    rootStat = fs.statSync(worktreeRoot);
  } catch {
    throw new Error(`Managed worktreeRoot does not exist: ${worktreeRoot}`);
  }
  if (!rootStat.isDirectory()) {
    throw new Error(`Managed worktreeRoot is not a directory: ${worktreeRoot}`);
  }

  const canonicalWt = canonicalizePath(worktreePath);
  const canonicalRoot = canonicalizePath(worktreeRoot);
  const emptyHooksDir = canonicalizeWithNearestAncestor(getEmptyHooksDir(canonicalRoot));

  const callerInfo = await inspectGitCheckout(cwd, { signal, env });
  const worktrees = await listGitWorktrees(cwd, { signal, env });
  const primaryEntry = worktrees.find((w) => w.isPrimary) ?? null;
  const primaryCheckoutRoot = primaryEntry?.canonicalPath ?? null;

  assertProtectedPlacement({
    candidateRoot: canonicalRoot,
    emptyHooksDir,
    protectedRoots: buildProtectedRoots({
      callerCheckoutRoot: callerInfo.checkoutRoot,
      primaryCheckoutRoot,
      callerCommonGitDir: callerInfo.commonGitDir,
      callerGitDir: callerInfo.gitDir,
      installRoot,
      homedir,
      worktrees,
      candidateRoot: canonicalRoot,
    }),
  });

  if (!isStrictDirectChild(canonicalRoot, canonicalWt)) {
    throw new Error(
      `Worktree path "${canonicalWt}" is not a direct Parley-managed worktree under "${canonicalRoot}".`,
    );
  }

  if (isSamePathIdentity(canonicalWt, callerInfo.checkoutRoot)) {
    throw new Error(
      `Refusing to target caller's own active checkout root "${canonicalWt}" for writable worktree continuation.`,
    );
  }
  if (primaryCheckoutRoot && isSamePathIdentity(canonicalWt, primaryCheckoutRoot)) {
    throw new Error(
      `Refusing to target primary repository checkout "${canonicalWt}" for writable worktree continuation.`,
    );
  }

  const wtInfo = await inspectGitCheckout(canonicalWt, { signal, env });
  if (!isSamePathIdentity(wtInfo.checkoutRoot, canonicalWt)) {
    throw new Error(
      `Worktree path "${canonicalWt}" must be the exact checkout root, not a subdirectory.`,
    );
  }
  if (isSamePathIdentity(wtInfo.gitDir, wtInfo.commonGitDir)) {
    throw new Error(`Worktree path "${canonicalWt}" is not a linked Git worktree.`);
  }
  if (!isSamePathIdentity(wtInfo.commonGitDir, callerInfo.commonGitDir)) {
    throw new Error(
      `Worktree path "${canonicalWt}" does not belong to the same Git repository as "${cwd}".`,
    );
  }

  const expectedAdminParent = path.join(callerInfo.commonGitDir, 'worktrees');
  if (!fs.existsSync(expectedAdminParent) || !isNestedUnder(expectedAdminParent, wtInfo.gitDir)) {
    throw new Error(
      `Worktree Git directory "${wtInfo.gitDir}" is not linked inside "${expectedAdminParent}".`,
    );
  }

  // Verify the administrative directory's `gitdir` back-pointer identifies this exact worktree's `.git` file.
  const backPointerFile = path.join(wtInfo.gitDir, 'gitdir');
  let rawBackPointer;
  try {
    rawBackPointer = fs.readFileSync(backPointerFile, 'utf8').trim();
  } catch {
    throw new Error(
      `Worktree Git directory "${wtInfo.gitDir}" is missing a readable gitdir back-pointer.`,
    );
  }
  const resolvedBackPointer = path.resolve(wtInfo.gitDir, rawBackPointer);
  const expectedDotGitFile = path.join(canonicalWt, '.git');
  if (
    !fs.existsSync(resolvedBackPointer) ||
    !fs.existsSync(expectedDotGitFile) ||
    !isSamePathIdentity(resolvedBackPointer, expectedDotGitFile)
  ) {
    throw new Error(
      `Worktree Git directory "${wtInfo.gitDir}" back-pointer ("${resolvedBackPointer}") does not match "${expectedDotGitFile}".`,
    );
  }

  const matching = worktrees.filter(
    (entry) => entry.canonicalPath && isSamePathIdentity(entry.canonicalPath, canonicalWt),
  );
  if (matching.length !== 1) {
    throw new Error(
      `Worktree path "${canonicalWt}" is not uniquely registered in Git worktree list (found ${matching.length} entries).`,
    );
  }
  const reg = matching[0];
  if (reg.isPrimary) {
    throw new Error(`Refusing to target primary worktree "${canonicalWt}".`);
  }
  if (reg.bare) {
    throw new Error(`Refusing to target bare worktree "${canonicalWt}".`);
  }
  if (reg.prunable) {
    throw new Error(`Worktree "${canonicalWt}" is marked prunable and cannot be resumed.`);
  }
  if (!reg.detached) {
    throw new Error(
      `Worktree "${canonicalWt}" is attached to a branch ("${reg.branch ?? 'unknown'}"); Parley only resumes detached managed worktrees.`,
    );
  }

  return {
    worktreePath: canonicalWt,
    headCommit: wtInfo.headCommit,
  };
}

async function scopedRemoveWorktree({
  callerCheckoutRoot,
  targetPath,
  reservedStat,
  canonicalRoot,
  emptyHooksDir,
  requireRegistered = false,
  env = process.env,
}) {
  // Always use an independent cleanup signal/timeout (never an already-aborted request signal)
  // and NEVER run repo-wide `git worktree prune`.
  try {
    let curLstat;
    try {
      curLstat = fs.lstatSync(targetPath, { bigint: true });
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return { removed: true, warning: null };
      }
      throw err;
    }

    if (curLstat.isSymbolicLink()) {
      return {
        removed: false,
        warning: `Refused rollback because reserved path was replaced by a symlink/junction: ${targetPath}`,
      };
    }
    if (
      reservedStat &&
      reservedStat.ino !== 0n &&
      curLstat.ino !== 0n &&
      (curLstat.dev !== reservedStat.dev || curLstat.ino !== reservedStat.ino)
    ) {
      return {
        removed: false,
        warning: `Refused rollback because reserved directory identity changed at: ${targetPath}`,
      };
    }

    const canonicalTarget = canonicalizePath(targetPath);
    if (!isStrictDirectChild(canonicalRoot, canonicalTarget)) {
      return {
        removed: false,
        warning: `Preserved unexpected path outside managed root during rollback: ${targetPath}`,
      };
    }

    let registeredEntries;
    try {
      const wts = await listGitWorktrees(callerCheckoutRoot, { env });
      registeredEntries = wts.filter(
        (e) => e.canonicalPath && isSamePathIdentity(e.canonicalPath, canonicalTarget),
      );
    } catch (lookupErr) {
      return {
        removed: false,
        warning: `Could not verify Git worktree registration during rollback for ${canonicalTarget}; preserved for manual inspection (${lookupErr instanceof Error ? lookupErr.message : String(lookupErr)}).`,
      };
    }

    if (registeredEntries.length > 1) {
      return {
        removed: false,
        warning: `Ambiguous Git worktree registration for ${canonicalTarget}; preserved for manual inspection.`,
      };
    }

    if (registeredEntries.length === 1) {
      const reg = registeredEntries[0];
      if (reg.isPrimary) {
        return {
          removed: false,
          warning: `Refused rollback on primary checkout ${canonicalTarget}.`,
        };
      }
      const rmRes = await runGitCommand(
        callerCheckoutRoot,
        [...getHardenedGitFlags(emptyHooksDir), 'worktree', 'remove', '--force', canonicalTarget],
        { timeoutMs: 30_000, env },
      );
      if (rmRes.exitCode === 0 && !fs.existsSync(canonicalTarget)) {
        return { removed: true, warning: null };
      }
      return {
        removed: false,
        warning: `Could not cleanly remove pre-spawn worktree ${canonicalTarget}: ${rmRes.stderr.trim() || `exit code ${rmRes.exitCode}`}`,
      };
    }

    if (requireRegistered) {
      return {
        removed: false,
        warning: `Refused rollback because reserved directory identity changed or is no longer a registered Git worktree at: ${canonicalTarget}`,
      };
    }

    fs.rmSync(canonicalTarget, { recursive: true, force: true });
    return { removed: !fs.existsSync(canonicalTarget), warning: null };
  } catch (err) {
    return {
      removed: false,
      warning: `Pre-spawn worktree rollback failed for ${targetPath}: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

function reserveUniqueWorktreeDir(canonicalRoot) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const name = `wt_${crypto.randomBytes(6).toString('hex')}`;
    const candidate = path.join(canonicalRoot, name);
    try {
      fs.mkdirSync(candidate, { mode: 0o700 });
      const reservedStat = fs.lstatSync(candidate, { bigint: true });
      return { reservedPath: candidate, reservedStat };
    } catch (err) {
      if (err?.code === 'EEXIST') continue;
      throw err;
    }
  }
  throw new Error(`Failed to allocate a unique managed worktree directory under "${canonicalRoot}".`);
}

/**
 * Provisions a new detached linked Git worktree under Parley's managed `worktreeRoot`
 * pinned to the exact `baseCommit` OID, after auditing repo Git config and checking
 * protected-location placement both before and after directory creation.
 */
export async function createManagedWorktree({
  cwd,
  worktreeRoot,
  warnThreshold = 10,
  installRoot = getRepoRoot(),
  homedir = os.homedir(),
  signal = null,
  env = process.env,
}) {
  const callerInfo = await inspectGitCheckout(cwd, { signal, env });
  const worktrees = await listGitWorktrees(cwd, { signal, env });
  const primaryEntry = worktrees.find((w) => w.isPrimary) ?? null;
  const primaryCheckoutRoot = primaryEntry?.canonicalPath ?? null;

  // 1. Pre-mkdir placement check (catches protected locations before creating any directory).
  const preRoot = canonicalizeWithNearestAncestor(worktreeRoot);
  const rawEmptyHooksDir = getEmptyHooksDir(preRoot);
  const preEmptyHooksDir = canonicalizeWithNearestAncestor(rawEmptyHooksDir);
  assertProtectedPlacement({
    candidateRoot: preRoot,
    emptyHooksDir: preEmptyHooksDir,
    protectedRoots: buildProtectedRoots({
      callerCheckoutRoot: callerInfo.checkoutRoot,
      primaryCheckoutRoot,
      callerCommonGitDir: callerInfo.commonGitDir,
      callerGitDir: callerInfo.gitDir,
      installRoot,
      homedir,
      worktrees,
      candidateRoot: preRoot,
    }),
  });

  // 2. Create directories and re-verify canonical placement after mkdir.
  fs.mkdirSync(worktreeRoot, { recursive: true, mode: 0o700 });
  fs.mkdirSync(rawEmptyHooksDir, { recursive: true, mode: 0o700 });

  const canonicalRoot = canonicalizePath(worktreeRoot);
  const canonicalEmptyHooksDir = canonicalizePath(rawEmptyHooksDir);
  assertProtectedPlacement({
    candidateRoot: canonicalRoot,
    emptyHooksDir: canonicalEmptyHooksDir,
    protectedRoots: buildProtectedRoots({
      callerCheckoutRoot: callerInfo.checkoutRoot,
      primaryCheckoutRoot,
      callerCommonGitDir: callerInfo.commonGitDir,
      callerGitDir: callerInfo.gitDir,
      installRoot,
      homedir,
      worktrees,
      candidateRoot: canonicalRoot,
    }),
  });

  const hooksEntries = fs.readdirSync(canonicalEmptyHooksDir);
  if (hooksEntries.length > 0) {
    throw new Error(
      `Parley empty-hooks directory "${canonicalEmptyHooksDir}" is not empty; refusing to invoke git.`,
    );
  }

  // 3. Audit untrusted repo-local and worktree-scoped Git config (hooks, includes, filters).
  await assertSafeRepoGitConfig(callerInfo.checkoutRoot, { signal, env });

  // 4. Atomically reserve a unique empty target directory under canonicalRoot.
  const { reservedPath, reservedStat } = reserveUniqueWorktreeDir(canonicalRoot);

  // 5. Create detached linked worktree at the exact resolved baseCommit OID.
  try {
    const addRes = await runGitCommand(
      callerInfo.checkoutRoot,
      [
        ...getHardenedGitFlags(canonicalEmptyHooksDir),
        'worktree',
        'add',
        '--detach',
        reservedPath,
        callerInfo.headCommit,
      ],
      { timeoutMs: 60_000, signal, env },
    );
    if (addRes.exitCode !== 0) {
      throw new Error(
        `git worktree add failed: ${addRes.stderr.trim() || `exit code ${addRes.exitCode}`}`,
      );
    }

    const verified = await assertValidManagedWorktree({
      cwd,
      worktreePath: reservedPath,
      worktreeRoot: canonicalRoot,
      installRoot,
      homedir,
      signal,
      env,
    });
    if (verified.headCommit !== callerInfo.headCommit) {
      throw new Error(
        `Managed worktree HEAD mismatch: expected ${callerInfo.headCommit}, got ${verified.headCommit}.`,
      );
    }

    const warnings = [];
    if (typeof warnThreshold === 'number' && warnThreshold > 0) {
      try {
        const count = fs
          .readdirSync(canonicalRoot)
          .filter((name) => MANAGED_WORKTREE_NAME_RE.test(name)).length;
        if (count > warnThreshold) {
          warnings.push(
            `${count} Parley-managed worktrees exist under "${canonicalRoot}" (threshold: ${warnThreshold}). Run \`git worktree remove <path>\` to reclaim disk space; see README.md#worktree-lifecycle--manual-cleanup.`,
          );
        }
      } catch (countErr) {
        warnings.push(
          `Could not check managed worktree count under "${canonicalRoot}": ${countErr instanceof Error ? countErr.message : String(countErr)}`,
        );
      }
    }

    let rollbackPromise = null;
    const removePreSpawnWorktree = () => {
      if (!rollbackPromise) {
        rollbackPromise = scopedRemoveWorktree({
          callerCheckoutRoot: callerInfo.checkoutRoot,
          targetPath: verified.worktreePath,
          reservedStat,
          canonicalRoot,
          emptyHooksDir: canonicalEmptyHooksDir,
          requireRegistered: true,
          env,
        });
      }
      return rollbackPromise;
    };

    return {
      worktreePath: verified.worktreePath,
      baseCommit: callerInfo.headCommit,
      warnings,
      removePreSpawnWorktree,
    };
  } catch (err) {
    const rb = await scopedRemoveWorktree({
      callerCheckoutRoot: callerInfo.checkoutRoot,
      targetPath: reservedPath,
      reservedStat,
      canonicalRoot,
      emptyHooksDir: canonicalEmptyHooksDir,
      env,
    });
    if (!rb.removed && rb.warning) {
      const baseMsg = err instanceof Error ? err.message : String(err);
      const combined = new Error(`${baseMsg} (${rb.warning})`);
      if (err instanceof Error && err.name) combined.name = err.name;
      throw combined;
    }
    throw err;
  }
}
