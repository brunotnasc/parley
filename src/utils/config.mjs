import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(MODULE_DIR, '..', '..');

export const PARLEY_DEPTH_ENV = 'PARLEY_DEPTH';
export const PARLEY_EXTRA_PATH_ENV = 'PARLEY_EXTRA_PATH';
export const MAX_ALLOWED_DELEGATION_DEPTH = 16;
export const VALID_PREFERRED_RUNTIMES = Object.freeze(['host-native', 'external']);

export const DEFAULT_CONFIG = Object.freeze({
  defaultProvider: 'codex',
  defaultWaitMs: 45_000,
  defaultStatusWaitMs: 30_000,
  maxWaitMs: 300_000,
  jobRetentionMs: 1_800_000,
  maxBufferedLines: 200,
  maxDelegationDepth: 1,
  preferredRuntime: 'host-native',
  reportUsage: true,
  worktreeRoot: null,
  worktreeWarnThreshold: 10,
  providers: Object.freeze({
    codex: Object.freeze({
      command: 'codex',
      model: null,
      reasoningEffort: null,
      profile: null,
      extraConfig: Object.freeze({}),
    }),
  }),
});

const WINDOWS_DRIVE_RELATIVE_RE = /^[A-Za-z]:(?![\\/])/;
const WINDOWS_FULLY_QUALIFIED_RE = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;

function readEnvCaseAware(env, name, platform = process.platform) {
  if (!env || typeof env !== 'object') return undefined;
  if (platform !== 'win32') {
    return Object.prototype.hasOwnProperty.call(env, name) ? env[name] : undefined;
  }
  if (Object.prototype.hasOwnProperty.call(env, name)) return env[name];
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

function isAbsoluteForPlatform(candidate, platform) {
  if (typeof candidate !== 'string' || candidate.trim().length === 0) return false;
  const trimmed = candidate.trim();
  if (CONTROL_CHAR_RE.test(trimmed)) return false;
  if (platform === 'win32') {
    if (WINDOWS_DRIVE_RELATIVE_RE.test(trimmed)) return false;
    return WINDOWS_FULLY_QUALIFIED_RE.test(trimmed);
  }
  return path.posix.isAbsolute(trimmed);
}

/**
 * Resolves the default user-local managed worktree directory outside both
 * inspected workspaces and the Parley installation repository.
 * Rejects relative XDG_STATE_HOME / LOCALAPPDATA values so cwd cannot influence placement.
 */
export function resolveDefaultWorktreeRoot({
  platform = process.platform,
  env = process.env,
  homedir = os.homedir(),
} = {}) {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  if (platform === 'win32') {
    const raw = readEnvCaseAware(env, 'LOCALAPPDATA', 'win32')?.trim();
    const base = isAbsoluteForPlatform(raw, 'win32')
      ? raw
      : pathImpl.join(homedir, 'AppData', 'Local');
    return pathImpl.join(base, 'parley', 'worktrees');
  }
  const raw = readEnvCaseAware(env, 'XDG_STATE_HOME', 'posix')?.trim();
  const base = isAbsoluteForPlatform(raw, 'posix')
    ? raw
    : pathImpl.join(homedir, '.local', 'state');
  return pathImpl.join(base, 'parley', 'worktrees');
}

export function resolveWorktreeRoot(config, options = {}) {
  return config?.worktreeRoot ?? resolveDefaultWorktreeRoot(options);
}

export function getRepoRoot() {
  return REPO_ROOT;
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function deepMerge(base, override) {
  const result = { ...base };
  for (const [key, value] of Object.entries(override)) {
    if (value === undefined) continue;
    if (isPlainObject(value) && isPlainObject(result[key])) {
      result[key] = deepMerge(result[key], value);
    } else {
      result[key] = value;
    }
  }
  return result;
}

function clampPositiveInt(value, fallback, min, max) {
  const candidate = typeof value === 'number' && Number.isFinite(value) ? value : fallback;
  const rounded = Math.floor(candidate);
  if (rounded < min) return min;
  if (rounded > max) return max;
  return rounded;
}

function validateMaxDelegationDepth(value) {
  if (
    typeof value !== 'number' ||
    !Number.isSafeInteger(value) ||
    value < 0 ||
    value > MAX_ALLOWED_DELEGATION_DEPTH
  ) {
    throw new Error(
      `Parley config \`maxDelegationDepth\` must be an integer between 0 and ${MAX_ALLOWED_DELEGATION_DEPTH}.`,
    );
  }
  return value;
}

/**
 * Validates the host-skill routing tie-breaker. Parley's MCP server never routes
 * on this value; it only surfaces it (via `parley_providers`) so host skills can
 * read a trusted preference without consulting the target workspace.
 */
function validatePreferredRuntime(value) {
  if (typeof value !== 'string' || !VALID_PREFERRED_RUNTIMES.includes(value)) {
    throw new Error(
      `Parley config \`preferredRuntime\` must be one of: ${VALID_PREFERRED_RUNTIMES.join(', ')}.`,
    );
  }
  return value;
}

function validateReportUsage(value) {
  if (typeof value !== 'boolean') {
    throw new Error('Parley config `reportUsage` must be a boolean.');
  }
  return value;
}

function validateWorktreeRoot(value, anchorRoot = REPO_ROOT) {
  if (value === null || value === undefined) return null;
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error('Parley config `worktreeRoot` must be a non-empty string or null.');
  }
  if (CONTROL_CHAR_RE.test(value)) {
    throw new Error('Parley config `worktreeRoot` must not contain control characters.');
  }
  const trimmed = value.trim();
  if (WINDOWS_DRIVE_RELATIVE_RE.test(trimmed)) {
    throw new Error(
      'Parley config `worktreeRoot` must be an absolute path or a path relative to the Parley config/installation root; ' +
        'drive-relative paths such as "C:worktrees" are not allowed.',
    );
  }
  return path.resolve(anchorRoot, trimmed);
}

function validateWorktreeWarnThreshold(value) {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) {
    throw new Error(
      'Parley config `worktreeWarnThreshold` must be a non-negative integer (0 disables warnings).',
    );
  }
  return value;
}

/**
 * Strictly parses a raw PARLEY_DEPTH value.
 * Only an absent (`undefined`) value defaults to 0; empty, negative, fractional,
 * or malformed values fail closed.
 */
export function parseDelegationDepth(rawDepth) {
  if (rawDepth === undefined) {
    return { ok: true, depth: 0, error: null };
  }

  if (typeof rawDepth === 'number') {
    if (Number.isSafeInteger(rawDepth) && rawDepth >= 0) {
      return { ok: true, depth: rawDepth, error: null };
    }
    return {
      ok: false,
      depth: null,
      error: `Invalid ${PARLEY_DEPTH_ENV} value "${rawDepth}": must be a non-negative safe integer.`,
    };
  }

  if (typeof rawDepth === 'string') {
    if (!/^\d+$/.test(rawDepth)) {
      return {
        ok: false,
        depth: null,
        error: `Invalid ${PARLEY_DEPTH_ENV} environment value ${JSON.stringify(rawDepth)}: must be a non-negative integer.`,
      };
    }
    const parsed = Number(rawDepth);
    if (!Number.isSafeInteger(parsed) || parsed < 0) {
      return {
        ok: false,
        depth: null,
        error: `Invalid ${PARLEY_DEPTH_ENV} environment value ${JSON.stringify(rawDepth)}: exceeds safe integer range.`,
      };
    }
    return { ok: true, depth: parsed, error: null };
  }

  return {
    ok: false,
    depth: null,
    error: `Invalid ${PARLEY_DEPTH_ENV} value type "${typeof rawDepth}": must be a non-negative integer.`,
  };
}

/**
 * Evaluates whether the current Parley server instance is permitted to spawn
 * external provider jobs based on `PARLEY_DEPTH` and `maxDelegationDepth`.
 */
export function evaluateDelegationPolicy({
  rawDepth,
  maxDelegationDepth = DEFAULT_CONFIG.maxDelegationDepth,
} = {}) {
  if (
    typeof maxDelegationDepth !== 'number' ||
    !Number.isSafeInteger(maxDelegationDepth) ||
    maxDelegationDepth < 0 ||
    maxDelegationDepth > MAX_ALLOWED_DELEGATION_DEPTH
  ) {
    return {
      allowed: false,
      depth: null,
      maxDelegationDepth: null,
      nextDepth: null,
      reason: `Invalid maxDelegationDepth configuration (${JSON.stringify(maxDelegationDepth)}): must be an integer between 0 and ${MAX_ALLOWED_DELEGATION_DEPTH}.`,
    };
  }

  const parsed = parseDelegationDepth(rawDepth);
  if (!parsed.ok) {
    return {
      allowed: false,
      depth: null,
      maxDelegationDepth,
      nextDepth: null,
      reason: `Delegation blocked (fail-closed): ${parsed.error}`,
    };
  }

  if (parsed.depth >= maxDelegationDepth) {
    const reason =
      maxDelegationDepth === 0
        ? 'Parley delegation is disabled by configuration (maxDelegationDepth=0).'
        : `Recursive Parley delegation blocked: current ${PARLEY_DEPTH_ENV}=${parsed.depth} reached maxDelegationDepth=${maxDelegationDepth}.`;
    return {
      allowed: false,
      depth: parsed.depth,
      maxDelegationDepth,
      nextDepth: null,
      reason,
    };
  }

  return {
    allowed: true,
    depth: parsed.depth,
    maxDelegationDepth,
    nextDepth: parsed.depth + 1,
    reason: null,
  };
}

/**
 * Loads default Parley config merged with an optional user config file.
 *
 * Resolution precedence:
 * 1. Explicit `options.configPath` (when provided).
 * 2. `PARLEY_CONFIG` env var (`""` explicitly loads no file; drive-relative Windows
 *    paths throw; relative paths resolve against `REPO_ROOT`; missing non-empty target throws).
 * 3. `~/.parley/config.json` (durable user config), falling back to `<installRoot>/local/config.json`
 *    ONLY when `~/.parley/config.json` does not exist (`ENOENT`). Malformed or unreadable
 *    home config fails visibly.
 *
 * Trust boundary: the config path is anchored to the user's Parley home or installation
 * (or an explicit `PARLEY_CONFIG`), never to `process.cwd()` or a tool call's `cwd`.
 */
export function loadConfig(options = {}) {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const homedir = options.homedir ?? os.homedir();
  const parleyHome = path.join(homedir, '.parley');
  const homeConfigPath = path.join(parleyHome, 'config.json');
  const repoLocalConfigPath = path.join(REPO_ROOT, 'local', 'config.json');

  const envConfigPath = readEnvCaseAware(env, 'PARLEY_CONFIG', platform);
  const hasExplicitOption = options.configPath !== undefined && options.configPath !== null;
  if (!hasExplicitOption && envConfigPath !== undefined && WINDOWS_DRIVE_RELATIVE_RE.test(envConfigPath)) {
    throw new Error(
      'PARLEY_CONFIG must be an absolute path or a path relative to the Parley installation; ' +
        'drive-relative paths such as "C:config.json" are not allowed.',
    );
  }

  let candidatePath = null;
  let requireExists = false;
  let worktreeAnchor = REPO_ROOT;

  if (hasExplicitOption) {
    candidatePath = options.configPath || null;
  } else if (envConfigPath !== undefined) {
    if (envConfigPath === '') {
      candidatePath = null;
    } else {
      candidatePath = path.resolve(REPO_ROOT, envConfigPath);
      requireExists = true;
    }
  } else {
    // Prefer ~/.parley/config.json; fall back to <installRoot>/local/config.json only on ENOENT.
    let homeExists = false;
    try {
      fs.lstatSync(homeConfigPath);
      homeExists = true;
    } catch (err) {
      if (err?.code !== 'ENOENT') {
        throw new Error(`Failed to access Parley config at ${homeConfigPath}: ${err.message}`);
      }
    }
    if (homeExists) {
      candidatePath = homeConfigPath;
      // Once selected (including a dangling symlink), require it to be readable so policy never silently resets.
      requireExists = true;
      worktreeAnchor = parleyHome;
    } else {
      candidatePath = repoLocalConfigPath;
      worktreeAnchor = REPO_ROOT;
    }
  }

  let userOverrides = {};
  let loadedFrom = null;

  if (candidatePath) {
    let raw;
    try {
      raw = fs.readFileSync(candidatePath, 'utf8');
    } catch (err) {
      if (err?.code === 'ENOENT' && !requireExists) {
        raw = null;
      } else if (err?.code === 'ENOENT' && requireExists) {
        throw new Error(`Parley config file specified by PARLEY_CONFIG does not exist: ${candidatePath}`);
      } else {
        throw new Error(`Failed to read Parley config at ${candidatePath}: ${err.message}`);
      }
    }
    if (raw !== null) {
      let parsed;
      try {
        parsed = JSON.parse(raw);
      } catch (err) {
        throw new Error(`Failed to parse Parley config at ${candidatePath}: ${err.message}`);
      }
      if (!isPlainObject(parsed)) {
        throw new Error(`Parley config at ${candidatePath} must be a JSON object.`);
      }
      userOverrides = parsed;
      loadedFrom = candidatePath;
    }
  }

  const merged = deepMerge(DEFAULT_CONFIG, userOverrides);
  const maxWaitMs = clampPositiveInt(merged.maxWaitMs, DEFAULT_CONFIG.maxWaitMs, 1_000, 3_600_000);
  const defaultWaitMs = clampPositiveInt(
    merged.defaultWaitMs,
    DEFAULT_CONFIG.defaultWaitMs,
    0,
    maxWaitMs,
  );
  const defaultStatusWaitMs = clampPositiveInt(
    merged.defaultStatusWaitMs,
    DEFAULT_CONFIG.defaultStatusWaitMs,
    0,
    maxWaitMs,
  );
  const jobRetentionMs = clampPositiveInt(
    merged.jobRetentionMs,
    DEFAULT_CONFIG.jobRetentionMs,
    10_000,
    86_400_000,
  );
  const maxBufferedLines = clampPositiveInt(
    merged.maxBufferedLines,
    DEFAULT_CONFIG.maxBufferedLines,
    10,
    5_000,
  );
  const maxDelegationDepth = validateMaxDelegationDepth(merged.maxDelegationDepth);
  const preferredRuntime = validatePreferredRuntime(merged.preferredRuntime);
  const reportUsage = validateReportUsage(merged.reportUsage);
  const worktreeRoot = validateWorktreeRoot(merged.worktreeRoot, worktreeAnchor);
  const worktreeWarnThreshold = validateWorktreeWarnThreshold(merged.worktreeWarnThreshold);

  return {
    ...merged,
    defaultWaitMs,
    defaultStatusWaitMs,
    maxWaitMs,
    jobRetentionMs,
    maxBufferedLines,
    maxDelegationDepth,
    preferredRuntime,
    reportUsage,
    worktreeRoot,
    worktreeWarnThreshold,
    meta: {
      repoRoot: REPO_ROOT,
      parleyHome,
      configPath: loadedFrom,
    },
  };
}
