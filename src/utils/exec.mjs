import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const JS_EXTENSIONS = new Set(['.js', '.mjs', '.cjs']);
const WINDOWS_SHIM_EXTENSIONS = new Set(['.cmd', '.bat']);
const WINDOWS_DRIVE_RELATIVE_RE = /^[A-Za-z]:(?![\\/])/;
const WINDOWS_FULLY_QUALIFIED_RE = /^(?:[A-Za-z]:[\\/]|\\\\[^\\/]+[\\/][^\\/]+)/;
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

function getEnvCaseInsensitive(env, name) {
  if (!env) return undefined;
  if (name in env) return env[name];
  const lower = name.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === lower) return v;
  }
  return undefined;
}

/** Uppercases the drive letter of an absolute Windows path without resolving it. */
export function normalizeWindowsDriveLetter(targetPath, platform = process.platform) {
  if (platform !== 'win32' || typeof targetPath !== 'string') return targetPath;
  return targetPath.replace(/^(?:\\\\[?.]\\)?[a-z](?=:[\\/])/, (match) => match.toUpperCase());
}

/**
 * Expands Windows batch variables such as `%dp0%`, `%~dp0`, and `%APPDATA%`.
 */
export function expandBatchVariables(input, dp0, env = process.env) {
  let out = input.replace(/%~dp0/gi, `${dp0}${path.win32.sep}`);
  out = out.replace(/%dp0%/gi, dp0);
  out = out.replace(/%([^%\s]+)%/g, (match, varName) => {
    const val = getEnvCaseInsensitive(env, varName);
    return val !== undefined ? val : match;
  });
  return path.win32.normalize(out);
}

function isFile(filePath) {
  try {
    return fs.statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isDirectory(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function isExecutablePosixFile(filePath) {
  if (!isFile(filePath)) return false;
  try {
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function normalizeDirCompareKey(dirPath, platform = process.platform) {
  const pathImpl = platform === 'win32' ? path.win32 : path.posix;
  const normalized = pathImpl.normalize(dirPath);
  const root = pathImpl.parse(normalized).root;
  const trimmed =
    normalized.length > root.length ? normalized.replace(/[\\/]+$/, '') : normalized;
  const slashes = trimmed.replace(/\\/g, '/');
  return platform === 'win32' ? slashes.toLowerCase() : slashes;
}

export function getEnvValue(env, name, platform = process.platform) {
  if (!env || typeof env !== 'object') return undefined;
  if (platform !== 'win32') {
    return Object.prototype.hasOwnProperty.call(env, name) ? env[name] : undefined;
  }
  return getEnvCaseInsensitive(env, name);
}

function realpathOrResolveSafe(targetPath) {
  try {
    return fs.realpathSync(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function findEnclosingProjectRoot(startDir, homedir, platform = process.platform) {
  if (!startDir) return null;
  const homeKey = homedir ? normalizeDirCompareKey(realpathOrResolveSafe(homedir), platform) : null;
  let cursor = realpathOrResolveSafe(startDir);
  while (true) {
    const cursorKey = normalizeDirCompareKey(cursor, platform);
    if (homeKey && cursorKey === homeKey) return null;
    if (fs.existsSync(path.join(cursor, '.git')) || fs.existsSync(path.join(cursor, 'package.json'))) {
      return cursor;
    }
    const parent = path.dirname(cursor);
    if (parent === cursor) return null;
    cursor = parent;
  }
}

function isAbsoluteDirForPlatform(candidate, platform = process.platform) {
  if (typeof candidate !== 'string' || candidate.trim().length === 0) return false;
  const trimmed = candidate.trim();
  if (/[\x00-\x1f\x7f]/.test(trimmed)) return false;
  if (platform === 'win32') {
    if (WINDOWS_DRIVE_RELATIVE_RE.test(trimmed)) return false;
    return WINDOWS_FULLY_QUALIFIED_RE.test(trimmed);
  }
  return path.posix.isAbsolute(trimmed);
}

/**
 * Checks whether a directory entry is a durable, safe fallback bin directory
 * suitable for `PARLEY_EXTRA_PATH` (rejecting relative entries, Windows paths without
 * drive/UNC, `node_modules/.bin`, ephemeral `_npx` caches, OS temp directories, and
 * enclosing repository directories even when setup runs from a subdirectory, while
 * preserving `$HOME` user tool dirs like `~/.local/bin` or `~/.nvm/...`).
 */
export function isSafeExtraPathDir(
  dirPath,
  {
    cwd = process.cwd(),
    homedir = os.homedir(),
    tmpdir = os.tmpdir(),
    platform = process.platform,
    requireExisting = true,
  } = {},
) {
  if (!isAbsoluteDirForPlatform(dirPath, platform)) return false;
  const trimmed = dirPath.trim();
  if (requireExisting && !isDirectory(trimmed)) return false;

  const canonicalCandidate = requireExisting ? realpathOrResolveSafe(trimmed) : trimmed;
  const key = normalizeDirCompareKey(canonicalCandidate, platform);
  const segments = key.split('/').filter(Boolean);
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i].toLowerCase();
    if (seg === '_npx') return false;
    if (seg === 'node_modules' && segments[i + 1]?.toLowerCase() === '.bin') return false;
  }

  if (tmpdir) {
    const tmpKey = normalizeDirCompareKey(realpathOrResolveSafe(tmpdir), platform);
    if (key === tmpKey || key.startsWith(`${tmpKey}/`)) {
      return false;
    }
  }

  if (cwd) {
    const projectRoot = findEnclosingProjectRoot(cwd, homedir, platform);
    if (projectRoot) {
      const projectKey = normalizeDirCompareKey(projectRoot, platform);
      if (key === projectKey || key.startsWith(`${projectKey}/`)) {
        return false;
      }
    }
  }

  return true;
}

/**
 * Builds one effective process environment: merges Windows `Path`/`PATH` variants
 * into a single canonical key and appends verified `PARLEY_EXTRA_PATH` directories
 * strictly AFTER inherited `PATH` (never shadowing system binaries).
 */
export function buildEffectiveEnv(
  baseEnv = process.env,
  { platform = process.platform, extraPath, filterExtraDirs = true } = {},
) {
  const delimiter = platform === 'win32' ? ';' : ':';
  const result = {};
  let pathKeyName = platform === 'win32' ? 'Path' : 'PATH';
  const existingPathEntries = [];

  for (const [k, v] of Object.entries(baseEnv ?? {})) {
    if (v === undefined) continue;
    const isPathKey = platform === 'win32' ? k.toLowerCase() === 'path' : k === 'PATH';
    if (isPathKey) {
      if (platform === 'win32') pathKeyName = k;
      for (const entry of String(v).split(delimiter)) {
        const cleaned = entry.trim().replace(/^"(.*)"$/, '$1');
        if (cleaned) existingPathEntries.push(cleaned);
      }
    } else {
      result[k] = v;
    }
  }

  const rawExtra =
    extraPath !== undefined
      ? extraPath
      : getEnvCaseInsensitive(baseEnv, 'PARLEY_EXTRA_PATH');
  const seen = new Set(existingPathEntries.map((d) => normalizeDirCompareKey(d, platform)));
  const finalEntries = [...existingPathEntries];

  if (typeof rawExtra === 'string' && rawExtra.trim().length > 0) {
    for (const part of rawExtra.split(delimiter)) {
      const cleaned = part.trim().replace(/^"(.*)"$/, '$1');
      if (!cleaned) continue;
      if (
        filterExtraDirs &&
        !isSafeExtraPathDir(cleaned, {
          platform,
          requireExisting: false,
          cwd: null,
          homedir: null,
          tmpdir: null,
        })
      ) {
        continue;
      }
      const key = normalizeDirCompareKey(cleaned, platform);
      if (!seen.has(key)) {
        seen.add(key);
        finalEntries.push(cleaned);
      }
    }
  }

  if (finalEntries.length > 0) {
    result[pathKeyName] = finalEntries.join(delimiter);
  }
  return result;
}

/**
 * Searches absolute PATH entries on POSIX for an executable file matching `command`.
 * Relative command paths are resolved against `cwd` when supplied (never against an
 * unrelated process working directory); relative PATH entries are skipped during preflight.
 */
export function findPosixExecutable(command, env = process.env, cwd = null) {
  if (!command || typeof command !== 'string') return null;
  if (command.includes('/')) {
    if (path.posix.isAbsolute(command)) {
      return isExecutablePosixFile(command) ? path.resolve(command) : null;
    }
    if (!cwd) return null;
    const candidate = path.resolve(cwd, command);
    return isExecutablePosixFile(candidate) ? candidate : null;
  }
  const pathEnv = env?.PATH || '';
  for (const rawDir of pathEnv.split(':')) {
    const dir = rawDir.trim();
    if (!dir || !path.posix.isAbsolute(dir)) continue;
    const candidate = path.join(dir, command);
    if (isExecutablePosixFile(candidate)) {
      return path.resolve(candidate);
    }
  }
  return null;
}

/**
 * Discovers verified, durable, absolute bin directories for external tools (such as
 * `codex` and `git`) suitable for persisting in `PARLEY_EXTRA_PATH`.
 */
export function discoverToolBinDirs(
  commands = ['codex', 'git'],
  {
    env = process.env,
    platform = process.platform,
    cwd = process.cwd(),
    homedir = os.homedir(),
    tmpdir = os.tmpdir(),
    nodeExecPath = process.execPath,
  } = {},
) {
  const dirs = [];
  const seen = new Set();
  const tryAddDir = (candidateDir) => {
    if (
      !isSafeExtraPathDir(candidateDir, {
        cwd,
        homedir,
        tmpdir,
        platform,
        requireExisting: true,
      })
    ) {
      return;
    }
    const key = normalizeDirCompareKey(candidateDir, platform);
    if (!seen.has(key)) {
      seen.add(key);
      dirs.push(candidateDir);
    }
  };

  // Include Node's own directory when durable (helps child npm shims locate `node`).
  if (nodeExecPath) {
    tryAddDir(path.dirname(nodeExecPath));
  }

  for (const cmd of commands) {
    if (!cmd || typeof cmd !== 'string') continue;
    try {
      const resolved = resolveCommand(cmd, { env, platform, nodeExecPath });
      if (platform === 'win32') {
        // Validate both the outer callable shim/exe and any unwrapped target.
        if (resolved.resolvedPath && isFile(resolved.resolvedPath)) {
          const outerDir = path.dirname(resolved.resolvedPath);
          if (!resolved.unwrappedTarget || isFile(resolved.unwrappedTarget)) {
            tryAddDir(outerDir);
          }
        }
      } else if (resolved.resolvedPath && isExecutablePosixFile(resolved.resolvedPath)) {
        tryAddDir(path.dirname(resolved.resolvedPath));
      }
    } catch {
      // Skip unresolved or invalid shims; doctor/runtime will surface actionable errors.
    }
  }

  return dirs;
}

/**
 * Searches PATH + PATHEXT on Windows to locate a command on disk.
 */
export function findWindowsExecutable(command, env = process.env) {
  const pathextRaw = getEnvCaseInsensitive(env, 'PATHEXT') || '.COM;.EXE;.BAT;.CMD';
  const extensions = pathextRaw
    .split(';')
    .map((ext) => ext.trim())
    .filter(Boolean)
    .map((ext) => (ext.startsWith('.') ? ext.toLowerCase() : `.${ext.toLowerCase()}`));

  const hasSeparator = command.includes('\\') || command.includes('/') || /^[a-zA-Z]:/.test(command);
  const cmdExt = path.extname(command).toLowerCase();

  const probeCandidate = (basePath) => {
    if (cmdExt && isFile(basePath)) return path.resolve(basePath);
    if (!cmdExt) {
      // On Windows, always prefer PATHEXT-matched executables/shims (.exe, .cmd, .bat)
      // so extensionless POSIX shims (such as npm's `%APPDATA%\npm\codex`) are never chosen.
      for (const ext of extensions) {
        const candidate = `${basePath}${ext}`;
        if (isFile(candidate)) return path.resolve(candidate);
      }
    }
    return null;
  };

  if (hasSeparator) {
    return probeCandidate(command);
  }

  const pathEnv = getEnvCaseInsensitive(env, 'PATH') || '';
  const dirs = pathEnv
    .split(';')
    .map((dir) => dir.trim().replace(/^"(.*)"$/, '$1'))
    .filter(Boolean);

  for (const dir of dirs) {
    const found = probeCandidate(path.join(dir, command));
    if (found) return found;
  }

  return null;
}

/**
 * Unwraps Windows `.cmd`/`.bat` shims (including chained forwarders and npm Node.js shims)
 * into a direct `{ executable, prefixArgs }` target that runs safely with `shell: false`.
 */
export function unwrapWindowsCmdShim(shimPath, env = process.env, options = {}) {
  const maxDepth = options.maxDepth ?? 6;
  const nodeExecPath = options.nodeExecPath ?? process.execPath;
  const visited = options._visited ?? new Set();

  const normalizedShim = path.resolve(shimPath);
  if (visited.has(normalizedShim.toLowerCase())) {
    throw new Error(`Circular Windows .cmd shim detected at ${normalizedShim}`);
  }
  if (visited.size >= maxDepth) {
    throw new Error(`Exceeded max Windows .cmd shim depth (${maxDepth}) at ${normalizedShim}`);
  }
  visited.add(normalizedShim.toLowerCase());

  const content = fs.readFileSync(normalizedShim, 'utf8');
  const dp0 = path.dirname(normalizedShim);

  // 1. Standard npm JS shim: `"%_prog%" "%dp0%\node_modules\...\bin.js" %*`
  const jsMatches = [...content.matchAll(/"([^"]+\.(?:js|mjs|cjs))"/gi)];
  for (const match of jsMatches) {
    const candidate = expandBatchVariables(match[1], dp0, env);
    if (isFile(candidate)) {
      const siblingNode = path.join(dp0, 'node.exe');
      const executable = isFile(siblingNode) ? siblingNode : nodeExecPath;
      return {
        executable,
        prefixArgs: [candidate],
        resolvedPath: normalizedShim,
        unwrappedTarget: candidate,
      };
    }
  }

  // 2. Forwarding `.cmd`/`.bat` shim: `"%APPDATA%\npm\codex.cmd" %*`
  const lines = content.split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line) continue;
    if (/^(@?echo|rem\b|::|goto\b|:|set\b|setlocal\b|endlocal\b|exit\b|if\b)/i.test(line)) {
      continue;
    }

    const cmdMatch = line.match(/^(?:call\s+)?(?:"([^"]+\.(?:cmd|bat))"|([^\s"]+\.(?:cmd|bat)))/i);
    if (cmdMatch) {
      const rawTarget = cmdMatch[1] ?? cmdMatch[2];
      const target = expandBatchVariables(rawTarget, dp0, env);
      if (isFile(target)) {
        return unwrapWindowsCmdShim(target, env, { maxDepth, nodeExecPath, _visited: visited });
      }
    }

    // 3. Direct native `.exe` wrapper shim: `"%dp0%\tool.exe" %*`
    const exeMatch = line.match(/^(?:call\s+)?(?:"([^"]+\.exe)"|([^\s"]+\.exe))/i);
    if (exeMatch) {
      const rawTarget = exeMatch[1] ?? exeMatch[2];
      const target = expandBatchVariables(rawTarget, dp0, env);
      if (isFile(target)) {
        return {
          executable: target,
          prefixArgs: [],
          resolvedPath: normalizedShim,
          unwrappedTarget: target,
        };
      }
    }
  }

  throw new Error(
    `Cannot safely unwrap Windows shim "${normalizedShim}" without invoking cmd.exe. ` +
      `Configure the underlying .exe or .js entrypoint directly in ~/.parley/config.json (or local/config.json).`,
  );
}

/**
 * Resolves a command into a `shell: false`-safe `{ executable, prefixArgs }` invocation.
 */
export function resolveCommand(command, options = {}) {
  const platform = options.platform ?? process.platform;
  const env = buildEffectiveEnv(options.env ?? process.env, { platform });
  const nodeExecPath = options.nodeExecPath ?? process.execPath;

  if (!command || typeof command !== 'string') {
    throw new Error('Command must be a non-empty string.');
  }

  const ext = path.extname(command).toLowerCase();
  if (JS_EXTENSIONS.has(ext) && isFile(command)) {
    const resolved = path.resolve(command);
    return {
      executable: nodeExecPath,
      prefixArgs: [resolved],
      resolvedPath: resolved,
      unwrappedTarget: resolved,
    };
  }

  if (platform !== 'win32') {
    const located = findPosixExecutable(command, env, options.cwd ?? null);
    if (located) {
      return {
        executable: located,
        prefixArgs: [],
        resolvedPath: located,
        unwrappedTarget: null,
      };
    }
    return {
      executable: command,
      prefixArgs: [],
      resolvedPath: null,
      unwrappedTarget: null,
    };
  }

  const located = findWindowsExecutable(command, env);
  if (!located) {
    return {
      executable: command,
      prefixArgs: [],
      resolvedPath: null,
      unwrappedTarget: null,
    };
  }

  const locatedExt = path.extname(located).toLowerCase();
  if (JS_EXTENSIONS.has(locatedExt)) {
    return {
      executable: nodeExecPath,
      prefixArgs: [located],
      resolvedPath: located,
      unwrappedTarget: located,
    };
  }

  if (WINDOWS_SHIM_EXTENSIONS.has(locatedExt)) {
    return unwrapWindowsCmdShim(located, env, { nodeExecPath });
  }

  return {
    executable: located,
    prefixArgs: [],
    resolvedPath: located,
    unwrappedTarget: null,
  };
}

function attachLineReader(stream, onLine, collectState) {
  let remainder = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk) => {
    if (collectState && !collectState.truncated) {
      const chunkBytes = Buffer.byteLength(chunk, 'utf8');
      const remainingBytes = collectState.maxBytes - collectState.bytes;
      if (chunkBytes <= remainingBytes) {
        collectState.chunks.push(chunk);
        collectState.bytes += chunkBytes;
      } else {
        if (remainingBytes > 0) {
          const slice = Buffer.from(chunk, 'utf8').subarray(0, remainingBytes).toString('utf8');
          collectState.chunks.push(slice);
          collectState.bytes += Buffer.byteLength(slice, 'utf8');
        }
        collectState.truncated = true;
      }
    }
    if (!onLine) return;
    remainder += chunk;
    const parts = remainder.split('\n');
    remainder = parts.pop() ?? '';
    for (const part of parts) {
      onLine(part.endsWith('\r') ? part.slice(0, -1) : part);
    }
  });
  stream.on('end', () => {
    if (onLine && remainder.length > 0) {
      onLine(remainder.endsWith('\r') ? remainder.slice(0, -1) : remainder);
      remainder = '';
    }
  });
}

function terminateProcessTree(child) {
  if (!child || child.exitCode !== null || child.signalCode !== null) return;

  if (process.platform === 'win32' && typeof child.pid === 'number') {
    // Run `taskkill /T` before killing the parent so Windows can enumerate and terminate
    // grandchild processes (e.g., native binaries spawned by a Node CLI wrapper).
    const killer = spawn('taskkill', ['/PID', String(child.pid), '/T', '/F'], {
      shell: false,
      windowsHide: true,
      stdio: 'ignore',
    });
    const fallbackKill = () => {
      clearTimeout(fallbackTimer);
      if (child.exitCode === null && child.signalCode === null) {
        try {
          child.kill('SIGKILL');
        } catch {
          // Ignore errors when child already exited.
        }
      }
    };
    const fallbackTimer = setTimeout(fallbackKill, 1_500);
    fallbackTimer.unref();
    child.once('exit', () => clearTimeout(fallbackTimer));
    killer.on('error', fallbackKill);
    killer.on('close', fallbackKill);
    return;
  }

  try {
    child.kill('SIGTERM');
  } catch {
    // Ignore errors when child already exited.
  }

  const timer = setTimeout(() => {
    if (child.exitCode === null && child.signalCode === null) {
      try {
        child.kill('SIGKILL');
      } catch {
        // Ignore.
      }
    }
  }, 1_500);
  timer.unref();
}

/**
 * Spawns a child process safely with `shell: false`, optional UTF-8 stdin piping,
 * line-by-line streaming callbacks, and graceful process-tree cancellation.
 */
export const DEFAULT_MAX_OUTPUT_BYTES = 4 * 1024 * 1024;

export function spawnProcess({
  command,
  args = [],
  cwd,
  env = process.env,
  stdinText,
  signal,
  collectOutput = true,
  maxOutputBytes = DEFAULT_MAX_OUTPUT_BYTES,
  onStdoutLine,
  onStderrLine,
}) {
  const effectiveEnv = buildEffectiveEnv(env);
  const resolved = resolveCommand(command, { env: effectiveEnv, cwd });
  const finalArgs = [...resolved.prefixArgs, ...args];
  const startedAt = Date.now();
  const effectiveMaxBytes =
    typeof maxOutputBytes === 'number' && Number.isFinite(maxOutputBytes) && maxOutputBytes > 0
      ? Math.floor(maxOutputBytes)
      : DEFAULT_MAX_OUTPUT_BYTES;

  const child = spawn(resolved.executable, finalArgs, {
    cwd,
    env: effectiveEnv,
    shell: false,
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });

  const stdoutState = collectOutput
    ? { chunks: [], bytes: 0, maxBytes: effectiveMaxBytes, truncated: false }
    : null;
  const stderrState = collectOutput
    ? { chunks: [], bytes: 0, maxBytes: effectiveMaxBytes, truncated: false }
    : null;
  let cancelled = false;
  let exitMs = null;

  attachLineReader(child.stdout, onStdoutLine, stdoutState);
  attachLineReader(child.stderr, onStderrLine, stderrState);

  // Prevent unhandled EPIPE if the child closes stdin or exits before reading.
  child.stdin.on('error', () => {});
  if (stdinText !== undefined && stdinText !== null) {
    child.stdin.end(String(stdinText), 'utf8');
  } else {
    child.stdin.end();
  }

  const cancel = () => {
    if (cancelled) return;
    cancelled = true;
    terminateProcessTree(child);
  };

  if (signal) {
    if (signal.aborted) {
      cancel();
    } else {
      signal.addEventListener('abort', cancel, { once: true });
    }
  }

  const promise = new Promise((resolve) => {
    let settled = false;
    let postSpawnError = null;
    const finish = (payload) => {
      if (settled) return;
      settled = true;
      if (signal) {
        signal.removeEventListener('abort', cancel);
      }
      resolve(payload);
    };

    child.on('exit', () => {
      if (exitMs === null) {
        exitMs = Math.max(0, Date.now() - startedAt);
      }
    });

    child.on('error', (error) => {
      if (child.pid === undefined) {
        const closeMs = Math.max(0, Date.now() - startedAt);
        finish({
          exitCode: null,
          signal: null,
          cancelled,
          spawnFailed: true,
          stdout: stdoutState ? stdoutState.chunks.join('') : '',
          stderr: stderrState ? stderrState.chunks.join('') : '',
          outputTruncated: {
            stdout: Boolean(stdoutState?.truncated),
            stderr: Boolean(stderrState?.truncated),
          },
          error,
          resolved,
          timings: { exitMs, closeMs },
        });
        return;
      }
      if (!postSpawnError) {
        postSpawnError = error;
      }
    });

    child.on('close', (exitCode, termSignal) => {
      const closeMs = Math.max(0, Date.now() - startedAt);
      finish({
        exitCode,
        signal: termSignal,
        cancelled,
        spawnFailed: false,
        stdout: stdoutState ? stdoutState.chunks.join('') : '',
        stderr: stderrState ? stderrState.chunks.join('') : '',
        outputTruncated: {
          stdout: Boolean(stdoutState?.truncated),
          stderr: Boolean(stderrState?.truncated),
        },
        error: postSpawnError,
        resolved,
        timings: { exitMs: exitMs ?? closeMs, closeMs },
      });
    });
  });

  return { child, resolved, cancel, promise };
}

/**
 * Convenience wrapper for short-lived commands (CLI version checks, Git checks).
 */
export async function runCommandSimple(command, args = [], options = {}) {
  const timeoutMs = options.timeoutMs ?? 10_000;
  const externalSignal = options.signal ?? null;
  const controller = new AbortController();
  let timedOut = false;

  const onExternalAbort = () => {
    controller.abort(externalSignal?.reason);
  };
  if (externalSignal) {
    if (externalSignal.aborted) {
      return {
        exitCode: null,
        signal: null,
        cancelled: true,
        timedOut: false,
        stdout: '',
        stderr: '',
        error: null,
        resolved: null,
      };
    }
    externalSignal.addEventListener('abort', onExternalAbort, { once: true });
  }

  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  timer.unref();

  try {
    const handle = spawnProcess({
      command,
      args,
      cwd: options.cwd,
      env: options.env,
      stdinText: options.stdinText,
      signal: controller.signal,
    });
    const result = await handle.promise;
    return { ...result, timedOut };
  } catch (error) {
    return {
      exitCode: null,
      signal: null,
      cancelled: timedOut || Boolean(externalSignal?.aborted),
      timedOut,
      stdout: '',
      stderr: '',
      error,
      resolved: null,
    };
  } finally {
    clearTimeout(timer);
    if (externalSignal) {
      externalSignal.removeEventListener('abort', onExternalAbort);
    }
  }
}

/**
 * Checks whether `cwd` resides inside a Git working tree using a scrubbed Git env
 * and the caller's effective PATH (including `PARLEY_EXTRA_PATH`).
 */
export async function isGitRepository(cwd, options = {}) {
  if (!cwd || options.signal?.aborted || !fs.existsSync(cwd)) return false;
  const effectiveEnv = buildEffectiveEnv(options.env ?? process.env);
  const scrubbedEnv = {};
  for (const [k, v] of Object.entries(effectiveEnv)) {
    if (!GIT_ENV_SCRUB_KEYS.has(k.toUpperCase())) {
      scrubbedEnv[k] = v;
    }
  }
  const result = await runCommandSimple('git', ['rev-parse', '--is-inside-work-tree'], {
    cwd,
    timeoutMs: 5_000,
    signal: options.signal,
    env: scrubbedEnv,
  });
  return result.exitCode === 0 && result.stdout.trim() === 'true';
}
