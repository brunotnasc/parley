#!/usr/bin/env node
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgs } from 'node:util';
import { getRepoRoot } from '../src/utils/config.mjs';
import {
  getPackageVersion,
  getParleyHome,
  isMainModule,
} from '../src/utils/entry.mjs';
import { buildEffectiveEnv, runCommandSimple } from '../src/utils/exec.mjs';
import {
  inspectRegistrationReceipt,
  normalizePathKey,
  normalizeRegistryOwnerKey,
  readExistingPluginsJson,
  toForwardSlashPath,
} from './setup.mjs';

const EXPECTED_TOOL_NAMES = Object.freeze([
  'parley_providers',
  'parley_ask',
  'parley_resume',
  'parley_review',
  'parley_edit_worktree',
  'parley_job_status',
  'parley_job_cancel',
]);

const RECOGNIZED_AUTH_STATUSES = new Set(['authenticated', 'unauthenticated', 'unknown']);
const ALLOWED_LAUNCHER_ENV_KEYS = new Set(['PARLEY_EXTRA_PATH', 'PARLEY_CONFIG', 'PARLEY_DEPTH']);
const MAX_DOCTOR_STREAM_BYTES = 64 * 1024;

function parseMajorVersion(nodeVersion) {
  const match = String(nodeVersion).match(/^v?(\d+)/);
  return match ? Number.parseInt(match[1], 10) : 0;
}

function hasExactToolSet(toolNames) {
  if (!Array.isArray(toolNames) || toolNames.length !== EXPECTED_TOOL_NAMES.length) {
    return false;
  }
  const actual = new Set(toolNames);
  return EXPECTED_TOOL_NAMES.every((name) => actual.has(name));
}

function canonicalizeSafe(targetPath) {
  try {
    return fs.realpathSync.native(targetPath);
  } catch {
    return path.resolve(targetPath);
  }
}

function isManagedReleasePluginsRoot(entryPath, releasesDir, platform = process.platform) {
  if (typeof entryPath !== 'string' || !entryPath.trim()) return false;
  // Reject any path containing `..` traversal segments lexically first.
  const rawSegments = toForwardSlashPath(entryPath).split('/');
  if (rawSegments.includes('..')) return false;

  const canonicalEntry = canonicalizeSafe(entryPath);
  const canonicalReleases = canonicalizeSafe(releasesDir);
  const normEntry = normalizePathKey(canonicalEntry, platform);
  const normReleases = normalizePathKey(canonicalReleases, platform);
  if (!normEntry.startsWith(`${normReleases}/`)) return false;
  const rel = normEntry.slice(normReleases.length + 1);
  const parts = rel.split('/');
  return parts.length === 2 && parts[0].length > 0 && parts[1] === 'plugins';
}

function isNestedUnder(parentPath, childPath, platform = process.platform) {
  const p = normalizePathKey(parentPath, platform);
  const c = normalizePathKey(childPath, platform);
  return c === p || c.startsWith(`${p}/`);
}

function isNodeBinaryCommand(command, platform = process.platform) {
  if (typeof command !== 'string' || !command.trim()) return false;
  const trimmed = command.trim();
  const base = path.basename(trimmed).toLowerCase();
  if (trimmed === 'node' || (platform === 'win32' && trimmed.toLowerCase() === 'node.exe')) {
    return true;
  }
  if (base !== 'node' && base !== 'node.exe') {
    return false;
  }
  return path.isAbsolute(trimmed);
}

/**
 * Inspects `~/.gemini/config/plugins.json` and `~/.parley/registration.json` to
 * find and validate the registered Parley MCP launcher before executing anything.
 */
export function inspectRegistration({
  pluginsJsonPath,
  parleyHome,
  repoRoot,
  homedir = path.dirname(parleyHome),
  platform = process.platform,
}) {
  const releasesDir = path.join(parleyHome, 'releases');
  const receiptPath = path.join(parleyHome, 'registration.json');
  const pluginsJsonKey = normalizeRegistryOwnerKey(path.resolve(pluginsJsonPath), platform);
  const defaultPluginsJsonKey = normalizeRegistryOwnerKey(
    path.join(path.resolve(homedir), '.gemini', 'config', 'plugins.json'),
    platform,
  );
  const isDefaultRegistry = pluginsJsonKey === defaultPluginsJsonKey;

  let pluginsSnap;
  try {
    pluginsSnap = readExistingPluginsJson(pluginsJsonPath);
  } catch (err) {
    return {
      ok: false,
      status: 'malformed',
      mode: null,
      pluginsRoot: null,
      mcpConfigPath: null,
      launcher: null,
      expectedVersion: null,
      error: err instanceof Error ? err.message : String(err),
    };
  }

  const receiptInfo = inspectRegistrationReceipt(receiptPath, { platform });
  const receipt = receiptInfo.receipt;
  const receiptKey = receipt?.pluginsRoot
    ? normalizePathKey(receipt.pluginsRoot, platform)
    : null;
  const repoPluginsKey = normalizePathKey(
    path.join(repoRoot, 'hosts', 'antigravity', 'plugins'),
    platform,
  );

  const entries = Array.isArray(pluginsSnap.data.entries) ? pluginsSnap.data.entries : [];
  const matches = [];

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object' || typeof entry.path !== 'string') continue;
    const entryKey = normalizePathKey(entry.path, platform);
    const isReceipt = receiptKey !== null && entryKey === receiptKey;
    const isManaged = isManagedReleasePluginsRoot(entry.path, releasesDir, platform);
    const isRepo = entryKey === repoPluginsKey;
    const manifestPath = path.join(entry.path, 'parley', 'plugin.json');
    let hasParleyManifest = false;
    if (fs.existsSync(manifestPath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
        hasParleyManifest = parsed?.name === 'parley';
      } catch {
        hasParleyManifest = false;
      }
    }

    if (isReceipt || isManaged || isRepo || hasParleyManifest) {
      matches.push({ entry, isReceipt, isManaged, isRepo, hasParleyManifest });
    }
  }

  // Only let receipt schema/corrupt/read errors block diagnostics for the default registry
  // or a selected registry that actually references a Parley registration.
  if (
    (receiptInfo.status === 'unsupported-schema' ||
      receiptInfo.status === 'read-error' ||
      receiptInfo.status === 'corrupt') &&
    (isDefaultRegistry || matches.length > 0)
  ) {
    return {
      ok: false,
      status:
        receiptInfo.status === 'unsupported-schema' ? 'unsupported-receipt-schema' : 'malformed',
      mode: null,
      pluginsRoot: null,
      mcpConfigPath: null,
      launcher: null,
      expectedVersion: null,
      error:
        receiptInfo.status === 'corrupt'
          ? `Malformed Parley registration receipt at ${receiptPath}: ${receiptInfo.error}`
          : receiptInfo.error,
    };
  }

  if (matches.length === 0) {
    return {
      ok: false,
      status: 'uninstalled',
      mode: null,
      pluginsRoot: null,
      mcpConfigPath: null,
      launcher: null,
      expectedVersion: null,
      error: 'Parley is not registered in plugins.json. Run `parley setup` (or `npx @brunotnasc/parley setup`).',
    };
  }

  if (matches.length > 1) {
    const listed = matches.map((m) => m.entry.path).join(', ');
    return {
      ok: false,
      status: 'duplicate',
      mode: null,
      pluginsRoot: null,
      mcpConfigPath: null,
      launcher: null,
      expectedVersion: null,
      error: `Multiple Parley plugin registrations found in plugins.json (${listed}). Remove duplicates to avoid conflicting per-server reservations.`,
    };
  }

  const match = matches[0];
  const entry = match.entry;
  if (entry.disabled === true || entry.enabled === false) {
    return {
      ok: false,
      status: 'excluded',
      mode: null,
      pluginsRoot: entry.path,
      mcpConfigPath: null,
      launcher: null,
      expectedVersion: null,
      error: `Parley registration at ${entry.path} is disabled/excluded in plugins.json.`,
    };
  }
  if (Array.isArray(entry.exclude) && entry.exclude.includes('parley')) {
    return {
      ok: false,
      status: 'excluded',
      mode: null,
      pluginsRoot: entry.path,
      mcpConfigPath: null,
      launcher: null,
      expectedVersion: null,
      error: `Parley is excluded by entry.exclude in plugins.json (${entry.path}).`,
    };
  }

  const pluginsRoot = path.resolve(entry.path);
  const pluginDir = path.join(pluginsRoot, 'parley');
  const manifestPath = path.join(pluginDir, 'plugin.json');
  const mcpConfigPath = path.join(pluginDir, 'mcp_config.json');

  if (!fs.existsSync(manifestPath)) {
    return {
      ok: false,
      status: 'stale',
      mode: null,
      pluginsRoot,
      mcpConfigPath,
      launcher: null,
      expectedVersion: null,
      error: `Registered Parley plugin manifest is missing: ${manifestPath}. Re-run \`parley setup\`.`,
    };
  }

  let manifest;
  try {
    manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  } catch (err) {
    return {
      ok: false,
      status: 'malformed',
      mode: null,
      pluginsRoot,
      mcpConfigPath,
      launcher: null,
      expectedVersion: null,
      error: `Malformed plugin manifest at ${manifestPath}: ${err.message}`,
    };
  }

  // Verify this entry belongs to a managed release or an explicitly linked Parley install.
  let installRoot;
  let mode;
  if (match.isManaged) {
    installRoot = path.dirname(pluginsRoot);
    mode = 'staged';
  } else if (match.isRepo || match.isReceipt) {
    const normalizedForward = toForwardSlashPath(pluginsRoot).replace(/\/+$/, '');
    if (/\/hosts\/antigravity\/plugins$/i.test(normalizedForward)) {
      installRoot = path.resolve(pluginsRoot, '..', '..', '..');
      mode = 'link';
    } else if (match.isReceipt) {
      installRoot = path.dirname(pluginsRoot);
      mode = receipt?.mode ?? 'staged';
    } else {
      return {
        ok: false,
        status: 'untrusted',
        mode: null,
        pluginsRoot,
        mcpConfigPath,
        launcher: null,
        expectedVersion: null,
        error: `Registered Parley path is neither a managed release nor a verified linked checkout: ${pluginsRoot}`,
      };
    }
  } else {
    return {
      ok: false,
      status: 'ambiguous',
      mode: null,
      pluginsRoot,
      mcpConfigPath,
      launcher: null,
      expectedVersion: null,
      error: `Found Parley inside an unmanaged plugins directory (${pluginsRoot}); doctor refuses to execute an unverified launcher.`,
    };
  }

  if (!fs.existsSync(mcpConfigPath)) {
    return {
      ok: false,
      status: 'stale',
      mode,
      pluginsRoot,
      mcpConfigPath,
      launcher: null,
      expectedVersion: null,
      error: `Registered Parley launcher config is missing: ${mcpConfigPath}. Re-run \`parley setup\`.`,
    };
  }

  let mcpConfig;
  try {
    mcpConfig = JSON.parse(fs.readFileSync(mcpConfigPath, 'utf8'));
  } catch (err) {
    return {
      ok: false,
      status: 'malformed',
      mode,
      pluginsRoot,
      mcpConfigPath,
      launcher: null,
      expectedVersion: null,
      error: `Failed to parse ${mcpConfigPath}: ${err.message}`,
    };
  }

  const serverSpec = mcpConfig?.mcpServers?.parley;
  if (!serverSpec || typeof serverSpec !== 'object' || Array.isArray(serverSpec)) {
    return {
      ok: false,
      status: 'malformed',
      mode,
      pluginsRoot,
      mcpConfigPath,
      launcher: null,
      expectedVersion: null,
      error: `Missing mcpServers.parley entry in ${mcpConfigPath}.`,
    };
  }

  const command = serverSpec.command;
  if (!isNodeBinaryCommand(command, platform)) {
    return {
      ok: false,
      status: 'malformed',
      mode,
      pluginsRoot,
      mcpConfigPath,
      launcher: null,
      expectedVersion: null,
      error: `Unsupported launcher command in ${mcpConfigPath}: expected "node" or an absolute Node binary path.`,
    };
  }
  if (path.isAbsolute(command) && !fs.existsSync(command)) {
    return {
      ok: false,
      status: 'stale-node',
      mode,
      pluginsRoot,
      mcpConfigPath,
      launcher: null,
      expectedVersion: null,
      error: `Pinned Node executable in ${mcpConfigPath} no longer exists: ${command}. Re-run \`parley setup\` to repair.`,
    };
  }

  const args = serverSpec.args;
  if (!Array.isArray(args) || args.length !== 1 || typeof args[0] !== 'string' || !args[0].trim()) {
    return {
      ok: false,
      status: 'malformed',
      mode,
      pluginsRoot,
      mcpConfigPath,
      launcher: null,
      expectedVersion: null,
      error: `Launcher args in ${mcpConfigPath} must be a 1-element array pointing to src/mcp/server.mjs.`,
    };
  }

  const resolvedServerArg = canonicalizeSafe(args[0]);
  const canonicalInstallRoot = canonicalizeSafe(installRoot);
  const expectedServerPath = canonicalizeSafe(path.resolve(canonicalInstallRoot, 'src', 'mcp', 'server.mjs'));
  if (
    normalizePathKey(resolvedServerArg, platform) !== normalizePathKey(expectedServerPath, platform) ||
    !isNestedUnder(canonicalInstallRoot, resolvedServerArg, platform)
  ) {
    return {
      ok: false,
      status: 'stale',
      mode,
      pluginsRoot,
      mcpConfigPath,
      launcher: null,
      expectedVersion: null,
      error: `Launcher server path (${args[0]}) does not match the registered installation (${expectedServerPath}). Re-run \`parley setup\`.`,
    };
  }
  if (mode === 'staged' && !isNestedUnder(canonicalizeSafe(releasesDir), canonicalInstallRoot, platform)) {
    return {
      ok: false,
      status: 'untrusted',
      mode,
      pluginsRoot,
      mcpConfigPath,
      launcher: null,
      expectedVersion: null,
      error: `Staged release path escapes managed releases root (${releasesDir}). Re-run \`parley setup\`.`,
    };
  }
  if (!fs.existsSync(resolvedServerArg)) {
    return {
      ok: false,
      status: 'stale',
      mode,
      pluginsRoot,
      mcpConfigPath,
      launcher: null,
      expectedVersion: null,
      error: `Registered server entrypoint does not exist: ${resolvedServerArg}. Re-run \`parley setup\`.`,
    };
  }

  const launcherEnv = {};
  if (serverSpec.env !== undefined) {
    if (!serverSpec.env || typeof serverSpec.env !== 'object' || Array.isArray(serverSpec.env)) {
      return {
        ok: false,
        status: 'malformed',
        mode,
        pluginsRoot,
        mcpConfigPath,
        launcher: null,
        expectedVersion: null,
        error: `Launcher env in ${mcpConfigPath} must be a JSON object.`,
      };
    }
    for (const [k, v] of Object.entries(serverSpec.env)) {
      if (!ALLOWED_LAUNCHER_ENV_KEYS.has(k) || typeof v !== 'string') {
        return {
          ok: false,
          status: 'malformed',
          mode,
          pluginsRoot,
          mcpConfigPath,
          launcher: null,
          expectedVersion: null,
          error: `Unsupported launcher env entry "${k}" in ${mcpConfigPath}.`,
        };
      }
      launcherEnv[k] = v;
    }
  }

  const expectedVersion =
    typeof manifest?.version === 'string' && manifest.version.trim()
      ? manifest.version.trim()
      : getPackageVersion(installRoot);

  return {
    ok: true,
    status: 'registered',
    mode,
    pluginsRoot,
    installRoot,
    mcpConfigPath,
    launcher: {
      command,
      args: [resolvedServerArg],
      env: launcherEnv,
      envKeys: Object.keys(launcherEnv),
    },
    expectedVersion,
    error: null,
  };
}

async function runStdioSession({ command, args, cwd, env }, requests, timeoutMs = 25_000) {
  const expectedIds = new Set(
    requests.filter((r) => r.id !== undefined && r.id !== null).map((r) => r.id),
  );

  return new Promise((resolve) => {
    const child = spawn(command, args, {
      cwd,
      env,
      shell: false,
      stdio: ['pipe', 'pipe', 'pipe'],
      windowsHide: true,
    });

    let stdoutBuffer = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let stderrSnippet = '';
    let stderrTruncated = false;
    const responses = [];
    let stdinClosed = false;
    let settled = false;

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(outcome);
    };

    const timer = setTimeout(() => {
      try {
        child.kill();
      } catch {
        // Ignore kill error.
      }
      finish({ ok: false, error: 'Timed out waiting for MCP stdio smoke test.', responses });
    }, timeoutMs);
    timer.unref();

    const pushStdoutFrame = (rawLine) => {
      const line = rawLine.trim();
      if (!line) return true;
      let parsed;
      try {
        parsed = JSON.parse(line);
      } catch (err) {
        try {
          child.kill();
        } catch {
          // Ignore kill error.
        }
        finish({
          ok: false,
          error: `Invalid JSON on MCP stdout: ${err instanceof Error ? err.message : String(err)}`,
          responses,
        });
        return false;
      }
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || parsed.jsonrpc !== '2.0') {
        try {
          child.kill();
        } catch {
          // Ignore kill error.
        }
        finish({
          ok: false,
          error: 'Non-JSON-RPC frame emitted on MCP stdout.',
          responses,
        });
        return false;
      }
      responses.push(parsed);
      if (parsed.id !== undefined && parsed.id !== null) {
        expectedIds.delete(parsed.id);
      }
      return true;
    };

    child.stdout.setEncoding('utf8');
    child.stdout.on('data', (chunk) => {
      stdoutBytes += Buffer.byteLength(chunk, 'utf8');
      if (stdoutBytes > MAX_DOCTOR_STREAM_BYTES) {
        try {
          child.kill();
        } catch {
          // Ignore.
        }
        finish({ ok: false, error: 'MCP stdout exceeded doctor capture limit.', responses });
        return;
      }
      stdoutBuffer += chunk;
      const lines = stdoutBuffer.split(/\r?\n/);
      stdoutBuffer = lines.pop() ?? '';
      for (const rawLine of lines) {
        if (!pushStdoutFrame(rawLine)) return;
      }
      if (!stdinClosed && expectedIds.size === 0) {
        stdinClosed = true;
        child.stdin.end();
      }
    });

    child.stderr.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      stderrBytes += buf.length;
      if (stderrSnippet.length < 1024) {
        stderrSnippet += buf.toString('utf8').slice(0, 1024 - stderrSnippet.length);
      }
      if (stderrBytes > MAX_DOCTOR_STREAM_BYTES) {
        stderrTruncated = true;
      }
    });

    child.stdin.on('error', () => {
      // Ignore EPIPE when child exits early; close/exit handler surfaces the failure.
    });

    child.on('error', (err) => {
      finish({ ok: false, error: err.message, responses });
    });

    child.on('close', (exitCode) => {
      if (stdoutBuffer.trim() && !pushStdoutFrame(stdoutBuffer)) {
        return;
      }
      if (exitCode !== 0) {
        const sanitizedStderr = stderrSnippet
          .replace(/[\r\n]+/g, ' ')
          .trim()
          .slice(0, 300);
        const detail = sanitizedStderr ? `: ${sanitizedStderr}` : '';
        finish({
          ok: false,
          error: `MCP server exited with code ${exitCode}${detail}${stderrTruncated ? ' (stderr truncated)' : ''}`,
          responses,
        });
        return;
      }
      finish({ ok: true, error: null, responses });
    });

    child.stdin.write(`${requests.map((r) => JSON.stringify(r)).join('\n')}\n`);
    if (expectedIds.size === 0) {
      stdinClosed = true;
      child.stdin.end();
    }
  });
}

async function runMcpSmokeTest(launcherTarget, expectedVersion) {
  const modernMeta = {
    'io.modelcontextprotocol/protocolVersion': '2026-07-28',
    'io.modelcontextprotocol/clientInfo': { name: 'parley-doctor', version: expectedVersion },
    'io.modelcontextprotocol/clientCapabilities': {},
  };

  // Run expensive provider discovery once on the modern era.
  const modernRun = await runStdioSession(launcherTarget, [
    { jsonrpc: '2.0', id: 1, method: 'server/discover', params: { _meta: modernMeta } },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: { _meta: modernMeta } },
    {
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: { _meta: modernMeta, name: 'parley_providers', arguments: {} },
    },
  ]);

  if (!modernRun.ok) {
    return {
      ok: false,
      error: modernRun.error,
      tools: [],
      protocolVersions: [],
      serverVersion: null,
      providersPayload: null,
    };
  }

  const discoverResp = modernRun.responses.find((r) => r.id === 1);
  const modernListResp = modernRun.responses.find((r) => r.id === 2);
  const modernCallResp = modernRun.responses.find((r) => r.id === 3);
  const modernServerInfo = discoverResp?.result?._meta?.['io.modelcontextprotocol/serverInfo'];
  const modernTools = modernListResp?.result?.tools?.map((t) => t.name) ?? [];

  let providersPayload = null;
  let providersDecodeError = null;
  if (
    modernCallResp?.result?.resultType === 'complete' &&
    modernCallResp?.result?.isError === false &&
    typeof modernCallResp?.result?.content?.[0]?.text === 'string'
  ) {
    try {
      providersPayload = JSON.parse(modernCallResp.result.content[0].text);
    } catch (err) {
      providersDecodeError = `Failed to decode parley_providers JSON: ${err.message}`;
    }
  } else {
    providersDecodeError = 'parley_providers call failed or returned invalid MCP envelope.';
  }

  const versionMatches = !expectedVersion || modernServerInfo?.version === expectedVersion;
  const modernOk =
    discoverResp?.result?.resultType === 'complete' &&
    modernServerInfo?.name === 'parley' &&
    versionMatches &&
    modernListResp?.result?.resultType === 'complete' &&
    hasExactToolSet(modernTools) &&
    providersPayload !== null &&
    providersDecodeError === null;

  // Verify legacy 2025-11-25 handshake and exact 7-tool discovery without repeating provider probes.
  const legacyRun = await runStdioSession(launcherTarget, [
    {
      jsonrpc: '2.0',
      id: 1,
      method: 'initialize',
      params: {
        protocolVersion: '2025-11-25',
        capabilities: {},
        clientInfo: { name: 'parley-doctor', version: expectedVersion },
      },
    },
    { jsonrpc: '2.0', method: 'notifications/initialized' },
    { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} },
  ]);

  if (!legacyRun.ok) {
    return {
      ok: false,
      error: legacyRun.error,
      tools: modernTools,
      protocolVersions: [],
      serverVersion: modernServerInfo?.version ?? null,
      providersPayload,
    };
  }

  const initResp = legacyRun.responses.find((r) => r.id === 1);
  const legacyListResp = legacyRun.responses.find((r) => r.id === 2);
  const legacyTools = legacyListResp?.result?.tools?.map((t) => t.name) ?? [];
  const legacyOk =
    initResp?.result?.serverInfo?.name === 'parley' &&
    initResp?.result?.protocolVersion === '2025-11-25' &&
    hasExactToolSet(legacyTools);

  const ok = modernOk && legacyOk;
  let error = null;
  if (!ok) {
    if (!versionMatches) {
      error = `Launcher server version mismatch: expected ${expectedVersion}, got ${modernServerInfo?.version ?? 'unknown'}.`;
    } else if (providersDecodeError) {
      error = providersDecodeError;
    } else {
      error = 'Dual-era MCP discovery/handshake or exact 7-tool check returned unexpected response.';
    }
  }

  return {
    ok,
    protocolVersion: initResp?.result?.protocolVersion ?? null,
    protocolVersions: ok ? ['2026-07-28', '2025-11-25'] : [],
    serverVersion: modernServerInfo?.version ?? null,
    tools: modernTools.length > 0 ? modernTools : legacyTools,
    providersPayload,
    error,
  };
}

function evaluateProvidersPayload(payload) {
  if (!payload || typeof payload !== 'object') {
    return {
      delegation: { ok: false, allowed: false, depth: null, maxDelegationDepth: null, reason: 'No parley_providers payload available.' },
      defaultProviderCheck: { ok: false, status: 'fail', id: null, authStatus: null, error: 'No parley_providers payload available.', hint: null },
      providers: [],
      configSummary: null,
    };
  }

  const delegation = {
    ok: payload.delegationAllowed === true,
    allowed: payload.delegationAllowed === true,
    depth: payload.delegationDepth ?? null,
    maxDelegationDepth: payload.maxDelegationDepth ?? null,
    reason: payload.delegationBlockedReason ?? null,
  };

  const providers = Array.isArray(payload.providers) ? payload.providers : [];
  const defaultId = payload.defaultProvider ?? null;
  const def = providers.find((p) => p && p.id === defaultId) ?? null;

  let defaultProviderCheck;
  if (!def) {
    defaultProviderCheck = {
      ok: false,
      status: 'fail',
      id: defaultId,
      authStatus: null,
      error: `Configured defaultProvider "${defaultId ?? '(none)'}" is not registered.`,
      hint: null,
    };
  } else if (!def.available) {
    defaultProviderCheck = {
      ok: false,
      status: 'fail',
      id: def.id,
      authStatus: def.authStatus ?? null,
      error: def.error || `Default provider "${def.id}" is unavailable.`,
      hint: null,
    };
  } else if (!RECOGNIZED_AUTH_STATUSES.has(def.authStatus)) {
    defaultProviderCheck = {
      ok: false,
      status: 'fail',
      id: def.id,
      authStatus: def.authStatus ?? null,
      error: `Default provider "${def.id}" returned missing or unrecognized authStatus (${JSON.stringify(def.authStatus)}). Re-run \`parley setup\` to refresh your staged server.`,
      hint: null,
    };
  } else if (def.authStatus === 'unauthenticated') {
    defaultProviderCheck = {
      ok: false,
      status: 'fail',
      id: def.id,
      authStatus: 'unauthenticated',
      error: def.authDetail || `Default provider "${def.id}" is not signed in.`,
      hint: def.authHint || null,
    };
  } else if (def.authStatus === 'unknown') {
    defaultProviderCheck = {
      ok: true,
      status: 'warn',
      id: def.id,
      authStatus: 'unknown',
      error: null,
      hint: def.authHint || def.authDetail || null,
    };
  } else {
    defaultProviderCheck = {
      ok: true,
      status: 'ok',
      id: def.id,
      authStatus: 'authenticated',
      error: null,
      hint: null,
    };
  }

  return {
    delegation,
    defaultProviderCheck,
    providers,
    configSummary: {
      defaultProvider: defaultId,
      defaultWaitMs: payload.defaultWaitMs ?? null,
      defaultStatusWaitMs: payload.defaultStatusWaitMs ?? null,
      preferredRuntime: payload.preferredRuntime ?? null,
    },
  };
}

export function parseDoctorArgs(argv = process.argv.slice(2)) {
  const { values } = parseArgs({
    args: argv,
    options: {
      json: { type: 'boolean', default: false },
      'plugins-json': { type: 'string' },
      help: { type: 'boolean', short: 'h', default: false },
    },
    strict: true,
    allowPositionals: false,
  });

  return {
    json: values.json,
    pluginsJsonPath: values['plugins-json'] ?? null,
    help: values.help,
  };
}

export function printDoctorHelp(log = console.log) {
  log(
    [
      'Parley Doctor (Cross-Platform Diagnostics)',
      '',
      'Usage: parley doctor [options]  (or: node scripts/doctor.mjs [options])',
      '',
      'Options:',
      '  --json                Output machine-readable JSON report',
      '  --plugins-json <path> Override plugins.json path (default: ~/.gemini/config/plugins.json)',
      '  -h, --help            Show this help message',
    ].join('\n'),
  );
}

export async function runDoctor(options = {}) {
  const jsonOutput = Boolean(options.jsonOutput);
  const repoRoot = path.resolve(options.repoRoot ?? getRepoRoot());
  const homedir = path.resolve(options.homedir ?? os.homedir());
  const parleyHome = path.resolve(options.parleyHome ?? getParleyHome({ homedir }));
  const pluginsJsonPath = path.resolve(
    options.pluginsJsonPath ?? path.join(homedir, '.gemini', 'config', 'plugins.json'),
  );
  const baseEnv = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const log = options.log ?? console.log;

  const nodeMajor = parseMajorVersion(process.version);
  const nodeCheck = {
    ok: nodeMajor >= 24,
    version: process.version,
    required: '>=24.0.0',
  };

  const registration = inspectRegistration({
    pluginsJsonPath,
    parleyHome,
    repoRoot,
    homedir,
    platform,
  });

  let launcherTarget = null;
  let launcherEnvForGit = buildEffectiveEnv(baseEnv, { platform });
  let expectedVersion = getPackageVersion(repoRoot);
  let smokeMode = 'none';

  if (registration.ok && registration.launcher) {
    smokeMode = 'registered';
    expectedVersion = registration.expectedVersion ?? expectedVersion;
    // Pass launcher env directly to spawn WITHOUT pre-merging PARLEY_EXTRA_PATH into parent PATH,
    // so `--use-node-from-path` verifies Node is actually reachable on Antigravity's inherited PATH.
    // Inside the child server, Parley itself applies PARLEY_EXTRA_PATH for Codex and Git.
    const rawLauncherEnv = { ...baseEnv, ...registration.launcher.env };
    launcherEnvForGit = buildEffectiveEnv(rawLauncherEnv, { platform });
    launcherTarget = {
      command: registration.launcher.command,
      args: registration.launcher.args,
      cwd: registration.installRoot ?? repoRoot,
      env: rawLauncherEnv,
    };
  } else if (registration.status === 'uninstalled') {
    // Only a genuinely absent installation runs a local diagnostic fallback;
    // registration.ok remains false so overall FTUE readiness still fails.
    smokeMode = 'local-fallback';
    const localServer = path.join(repoRoot, 'src', 'mcp', 'server.mjs');
    launcherTarget = {
      command: process.execPath,
      args: [localServer],
      cwd: repoRoot,
      env: launcherEnvForGit,
    };
  }

  let mcpCheck;
  if (launcherTarget) {
    mcpCheck = await runMcpSmokeTest(launcherTarget, expectedVersion);
  } else {
    mcpCheck = {
      ok: false,
      protocolVersion: null,
      protocolVersions: [],
      serverVersion: null,
      tools: [],
      providersPayload: null,
      error: `Skipped MCP smoke test because registered launcher is invalid (${registration.status}).`,
    };
  }

  const evalRes = evaluateProvidersPayload(mcpCheck.providersPayload);

  const gitResult = await runCommandSimple('git', ['--version'], {
    timeoutMs: 5_000,
    env: launcherEnvForGit,
  });
  const gitCheck = {
    ok: gitResult.exitCode === 0,
    requiredForAsk: false,
    version: gitResult.exitCode === 0 ? gitResult.stdout.trim() || null : null,
    warning:
      gitResult.exitCode === 0
        ? null
        : 'Git not found in launcher PATH; parley_review and parley_edit_worktree require Git (parley_ask works without it).',
  };

  const overallOk =
    nodeCheck.ok &&
    registration.ok &&
    mcpCheck.ok &&
    evalRes.delegation.ok &&
    evalRes.defaultProviderCheck.ok;

  const report = {
    ok: overallOk,
    verificationScope: 'doctor-launch-environment',
    node: nodeCheck,
    registration: {
      ok: registration.ok,
      status: registration.status,
      mode: registration.mode,
      pluginsRoot: registration.pluginsRoot,
      mcpConfigPath: registration.mcpConfigPath,
      launcherEnvKeys: registration.launcher?.envKeys ?? [],
      error: registration.error,
    },
    mcpSmokeTest: {
      ok: mcpCheck.ok,
      mode: smokeMode,
      serverVersion: mcpCheck.serverVersion,
      protocolVersion: mcpCheck.protocolVersion,
      protocolVersions: mcpCheck.protocolVersions,
      tools: mcpCheck.tools,
      error: mcpCheck.error,
    },
    delegation: evalRes.delegation,
    config: evalRes.configSummary,
    defaultProvider: evalRes.defaultProviderCheck,
    providers: evalRes.providers,
    git: gitCheck,
    antigravityPluginConfigured: registration.ok,
  };

  if (jsonOutput) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    const icon = (pass) => (pass ? '[OK]' : '[FAIL]');
    log('Parley Doctor');
    log('=============');
    log(`${icon(nodeCheck.ok)} Node.js: ${nodeCheck.version} (requires ${nodeCheck.required})`);
    log(
      `${icon(registration.ok)} Antigravity registration: ${
        registration.ok
          ? `${registration.mode} (${registration.pluginsRoot})`
          : `${registration.status} — ${registration.error}`
      }`,
    );
    log(
      `${icon(mcpCheck.ok)} MCP stdio smoke test (${smokeMode}): ${
        mcpCheck.ok
          ? `${mcpCheck.tools.length} tools, v${mcpCheck.serverVersion} (${mcpCheck.protocolVersions.join(', ')})`
          : mcpCheck.error
      }`,
    );
    if (mcpCheck.providersPayload) {
      log(
        `${icon(evalRes.delegation.ok)} Delegation policy: ${
          evalRes.delegation.ok
            ? `allowed (depth=${evalRes.delegation.depth}/${evalRes.delegation.maxDelegationDepth})`
            : `blocked — ${evalRes.delegation.reason}`
        }`,
      );
      if (evalRes.configSummary) {
        log(
          `[INFO] Config: defaultProvider=${evalRes.configSummary.defaultProvider}, preferredRuntime=${evalRes.configSummary.preferredRuntime}, defaultWaitMs=${evalRes.configSummary.defaultWaitMs}ms`,
        );
      }
      for (const p of evalRes.providers) {
        const isDef = p.id === evalRes.defaultProviderCheck.id;
        let badge = '[OK]';
        let detail = p.available ? `${p.version} (auth: ${p.authStatus})` : `unavailable (${p.error})`;
        if (!p.available || (isDef && !evalRes.defaultProviderCheck.ok)) {
          badge = '[FAIL]';
          if (p.authStatus === 'unauthenticated' && p.authHint) {
            detail = `${p.version} — signed out (${p.authHint})`;
          }
        } else if (p.authStatus === 'unknown') {
          badge = '[WARN]';
          if (p.authHint) {
            detail = `${p.version} (auth: unknown — ${p.authHint})`;
          }
        }
        log(`${badge} Provider "${p.id}": ${detail}`);
      }
    }
    log(
      `${gitCheck.ok ? '[OK]' : '[WARN]'} Git: ${gitCheck.ok ? gitCheck.version : gitCheck.warning}`,
    );
    log('[INFO] Scope: verified under doctor launch environment (GUI host PATH/env may differ unless configured via PARLEY_EXTRA_PATH).');
  }

  return report;
}

if (isMainModule(import.meta.url)) {
  try {
    const parsed = parseDoctorArgs(process.argv.slice(2));
    if (parsed.help) {
      printDoctorHelp();
      process.exit(0);
    }
    runDoctor({
      jsonOutput: parsed.json,
      pluginsJsonPath: parsed.pluginsJsonPath ?? undefined,
    })
      .then((report) => {
        process.exitCode = report.ok ? 0 : 1;
      })
      .catch((err) => {
        console.error(`Parley doctor failed: ${err instanceof Error ? err.message : String(err)}`);
        process.exitCode = 1;
      });
  } catch (err) {
    console.error(`Parley doctor failed: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
  }
}
