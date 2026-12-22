import { resolveCommand, runCommandSimple } from '../utils/exec.mjs';

const SAFE_CONFIG_KEY_RE = /^[A-Za-z0-9_.-]+$/;
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const CANONICAL_UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const PROTECTED_POLICY_PREFIXES = Object.freeze([
  'sandbox_mode',
  'sandbox_permissions',
  'sandbox_workspace_write',
  'approval_policy',
  'approvals_reviewer',
  'permissions',
]);

function isProtectedPolicyKey(key) {
  const lower = key.toLowerCase();
  return PROTECTED_POLICY_PREFIXES.some(
    (prefix) => lower === prefix || lower.startsWith(`${prefix}.`),
  );
}

function formatTomlValue(value) {
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new Error(`Invalid numeric config value: ${value}`);
    }
    return String(value);
  }
  if (typeof value === 'string') return JSON.stringify(value);
  if (Array.isArray(value)) {
    return `[${value.map((item) => formatTomlValue(item)).join(', ')}]`;
  }
  throw new Error(`Unsupported Codex config value type: ${typeof value}`);
}

function appendConfigArgs(args, entries) {
  for (const [key, value] of Object.entries(entries)) {
    if (value === undefined || value === null) continue;
    if (!SAFE_CONFIG_KEY_RE.test(key)) {
      throw new Error(`Invalid Codex config key "${key}".`);
    }
    if (isProtectedPolicyKey(key)) {
      throw new Error(`Config key "${key}" is protected and cannot be overridden via extraConfig.`);
    }
    args.push('-c', `${key}=${formatTomlValue(value)}`);
  }
}

function appendModelAndConfigFlags(args, opts, defaults) {
  const model = opts.model ?? defaults.model;
  if (model !== null && model !== undefined && String(model).trim() !== '') {
    args.push('-m', String(model).trim());
  }

  const reasoningEffort = opts.reasoningEffort ?? defaults.reasoningEffort;
  if (
    reasoningEffort !== null &&
    reasoningEffort !== undefined &&
    String(reasoningEffort).trim() !== ''
  ) {
    args.push('-c', `model_reasoning_effort=${formatTomlValue(String(reasoningEffort).trim())}`);
  }

  const mergedExtra = {
    ...(defaults.extraConfig ?? {}),
    ...(opts.extraConfig ?? {}),
  };
  appendConfigArgs(args, mergedExtra);
}

function appendProfileFlag(args, opts, defaults) {
  const profile = opts.profile ?? defaults.profile;
  if (profile !== null && profile !== undefined && String(profile).trim() !== '') {
    args.push('-p', String(profile).trim());
  }
}

function assertNonEmptyString(value, fieldName) {
  if (typeof value !== 'string' || value.trim().length === 0) {
    throw new Error(`\`${fieldName}\` must be a non-empty string.`);
  }
}

function assertSafeSessionId(value) {
  assertNonEmptyString(value, 'sessionId');
  if (CONTROL_CHAR_RE.test(value)) {
    throw new Error('`sessionId` must not contain control characters.');
  }
  const trimmed = value.trim();
  if (trimmed.startsWith('-')) {
    throw new Error('`sessionId` must not start with "-".');
  }
  return trimmed;
}

export const CODEX_DEFAULT_VENDOR = 'openai';

const NOT_LOGGED_IN_LINE_RE = /^not logged in\.?$/i;

function hasEnvVarKey(env, name, platform = process.platform) {
  if (!env || typeof env !== 'object') return false;
  if (platform !== 'win32') {
    return Object.prototype.hasOwnProperty.call(env, name);
  }
  const lower = name.toLowerCase();
  return Object.keys(env).some((k) => k.toLowerCase() === lower);
}

function hasCompleteLineMatch(text, regex) {
  if (typeof text !== 'string' || text.length === 0) return false;
  for (const rawLine of text.split(/\r?\n/)) {
    if (regex.test(rawLine.trim())) return true;
  }
  return false;
}

/**
 * Classifies `codex login status` output into fixed, sanitized auth metadata.
 * Raw CLI output is intentionally never echoed into returned strings.
 */
export function classifyCodexLoginStatus(
  loginResult,
  { command = 'codex', defaults = {}, env = process.env, platform = process.platform } = {},
) {
  if (
    !loginResult ||
    loginResult.cancelled ||
    loginResult.timedOut ||
    loginResult.error ||
    loginResult.outputTruncated?.stdout ||
    loginResult.outputTruncated?.stderr
  ) {
    return {
      authStatus: 'unknown',
      authDetail: 'Unable to determine Codex CLI login status.',
      authHint: 'Run `codex login status` to verify authentication.',
    };
  }

  if (loginResult.exitCode === 0) {
    return {
      authStatus: 'authenticated',
      authDetail: 'CLI reports an active local login.',
      authHint: null,
    };
  }

  const signedOut =
    hasCompleteLineMatch(loginResult.stdout, NOT_LOGGED_IN_LINE_RE) ||
    hasCompleteLineMatch(loginResult.stderr, NOT_LOGGED_IN_LINE_RE);

  if (signedOut) {
    const hasApiKeyEnv =
      hasEnvVarKey(env, 'CODEX_API_KEY', platform) ||
      hasEnvVarKey(env, 'OPENAI_API_KEY', platform);
    const isStockAuthConfig = !hasRedirectingCodexConfig({}, defaults);

    if (hasApiKeyEnv || !isStockAuthConfig) {
      return {
        authStatus: 'unknown',
        authDetail: 'No saved CLI login; non-stock or API-key authentication may be active.',
        authHint: 'If calls fail with an auth error, run `codex login` or verify your configured credentials.',
      };
    }

    return {
      authStatus: 'unauthenticated',
      authDetail: 'Codex CLI is not signed in.',
      authHint: 'Run `codex login` in your terminal to sign in.',
    };
  }

  return {
    authStatus: 'unknown',
    authDetail: 'Unable to determine Codex CLI login status.',
    authHint: 'Run `codex login status` to verify authentication.',
  };
}

function nonEmptyTrimmed(value) {
  if (value === null || value === undefined) return null;
  const trimmed = String(value).trim();
  return trimmed.length > 0 ? trimmed : null;
}

function isStockCodexCommand(command) {
  if (command === undefined || command === null) return true;
  return nonEmptyTrimmed(command) === 'codex';
}

function hasRedirectingCodexConfig(opts = {}, defaults = {}) {
  if (nonEmptyTrimmed(opts.profile ?? defaults.profile) !== null) {
    return true;
  }
  const mergedExtra = {
    ...(defaults.extraConfig ?? {}),
    ...(opts.extraConfig ?? {}),
  };
  for (const [key, value] of Object.entries(mergedExtra)) {
    if (value === undefined || value === null) continue;
    const lowerKey = key.toLowerCase();
    if (lowerKey === 'model_provider') {
      if (key !== 'model_provider' || value !== CODEX_DEFAULT_VENDOR) {
        return true;
      }
    } else if (
      lowerKey.startsWith('model_providers') ||
      lowerKey.includes('base_url') ||
      lowerKey.includes('endpoint')
    ) {
      return true;
    }
  }
  return false;
}

/**
 * Builds passive identity attribution for a Codex invocation.
 *
 * `expectedVendor` is only the stock-config expectation. It is cleared to `null`
 * whenever explicit invocation or provider settings could redirect Codex to
 * another vendor: a custom provider `command`, a profile, a `model_provider`
 * other than the exact stock ID `openai` (Codex matches provider IDs
 * case-sensitively), or any provider/endpoint override such as `openai_base_url`
 * or `model_providers.*`. Ambient settings in the user's own Codex config files
 * are intentionally not parsed.
 *
 * `requestedModel` is included only when Parley explicitly passes a model
 * selection to Codex: `-m` (call/config model) takes precedence over
 * `extraConfig.model` (exact key, as Codex config keys are case-sensitive), and
 * native review prefers an explicit `extraConfig.review_model`. Models that
 * Codex resolves from its own config files are not parsed and are omitted.
 */
export function buildCodexAttribution(
  opts = {},
  defaults = {},
  { operation = 'ask', command } = {},
) {
  const flagModel = nonEmptyTrimmed(opts.model ?? defaults.model);
  const mergedExtra = {
    ...(defaults.extraConfig ?? {}),
    ...(opts.extraConfig ?? {}),
  };

  let configModel = null;
  let reviewModel = null;
  for (const [key, value] of Object.entries(mergedExtra)) {
    if (value === undefined || value === null) continue;
    if (key === 'model') {
      configModel = nonEmptyTrimmed(value);
    } else if (key === 'review_model') {
      reviewModel = nonEmptyTrimmed(value);
    }
  }

  const effectiveCommand = opts.command ?? command ?? defaults.command;
  const vendorRedirectable =
    !isStockCodexCommand(effectiveCommand) || hasRedirectingCodexConfig(opts, defaults);

  const requestedModel =
    (operation === 'review' ? reviewModel : null) ?? flagModel ?? configModel;

  return {
    expectedVendor: vendorRedirectable ? null : CODEX_DEFAULT_VENDOR,
    ...(requestedModel ? { requestedModel } : {}),
  };
}

/**
 * Parses a single JSONL line emitted by `codex exec --json`.
 * Returns the parsed event object, or `null` for blank/non-JSON lines.
 */
export function parseCodexJsonLine(line) {
  const trimmed = typeof line === 'string' ? line.trim() : '';
  if (!trimmed || !trimmed.startsWith('{')) return null;
  try {
    const parsed = JSON.parse(trimmed);
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}

/**
 * Creates a single-pass incremental parser for `codex exec --json` JSONL output.
 * Calling `pushLine(line)` parses each line once, updates state, and returns a
 * compact event summary for live job telemetry.
 */
export function createCodexOutputParser(options = {}) {
  const maxNonJsonTail = options.maxNonJsonTail ?? 20;
  let sessionId = null;
  let turnCompleted = false;
  let commandCount = 0;
  let nonJsonLineCount = 0;
  const messages = [];
  const warningSet = new Set();
  const recoverableErrors = [];
  const turnFailedErrors = [];
  const nonJsonTail = [];

  return {
    pushLine(rawLine) {
      const line = typeof rawLine === 'string' ? rawLine.trim() : '';
      if (!line) return null;

      const event = parseCodexJsonLine(line);
      if (!event) {
        nonJsonLineCount += 1;
        if (nonJsonTail.length >= maxNonJsonTail) {
          nonJsonTail.shift();
        }
        nonJsonTail.push(line);
        return null;
      }

      switch (event.type) {
        case 'thread.started':
          if (typeof event.thread_id === 'string' && event.thread_id.length > 0) {
            sessionId = event.thread_id;
            return { sessionId, eventType: event.type, isTerminal: false };
          }
          return { eventType: event.type, isTerminal: false };

        case 'item.completed': {
          const item = event.item;
          if (!item || typeof item !== 'object') {
            return { eventType: event.type, isTerminal: false };
          }
          if (item.type === 'agent_message' && typeof item.text === 'string') {
            messages.push(item.text);
          } else if (item.type === 'error' && typeof item.message === 'string') {
            warningSet.add(item.message);
          } else if (item.type === 'command_execution') {
            commandCount += 1;
          }
          return {
            eventType: item.type ? `${event.type}:${item.type}` : event.type,
            isTerminal: false,
          };
        }

        case 'turn.completed':
          turnCompleted = true;
          return { eventType: event.type, isTerminal: true };

        case 'turn.failed': {
          const msg =
            event.error?.message ??
            (typeof event.message === 'string' ? event.message : 'Codex turn failed.');
          turnFailedErrors.push(msg);
          return { eventType: event.type, isTerminal: true };
        }

        case 'error':
          if (typeof event.message === 'string' && event.message.length > 0) {
            recoverableErrors.push(event.message);
          }
          return { eventType: event.type, isTerminal: false };

        default:
          return { eventType: event.type ?? 'unknown', isTerminal: false };
      }
    },

    finalize(stderr = '', exitCode = 0) {
      const response = messages.join('\n\n').trim();
      const uniqueTurnFailed = [...new Set(turnFailedErrors)];
      const uniqueRecoverable = [...new Set(recoverableErrors)];
      const stderrTrimmed = String(stderr ?? '').trim();

      // Require a clean zero exit, an explicit turn.completed event, and no turn.failed event.
      // Recoverable top-level `error` events emitted before a clean turn.completed are preserved as warnings.
      const ok = exitCode === 0 && turnCompleted && uniqueTurnFailed.length === 0;

      const warnings = [...warningSet];
      if (ok && uniqueRecoverable.length > 0) {
        for (const msg of uniqueRecoverable) {
          if (!warningSet.has(msg)) {
            warnings.push(msg);
          }
        }
      }

      let error = null;
      if (!ok) {
        const failureMessages = [...new Set([...uniqueTurnFailed, ...uniqueRecoverable])];
        if (failureMessages.length > 0) {
          error = failureMessages.join(' | ');
        } else if (stderrTrimmed.length > 0) {
          error = stderrTrimmed;
        } else if (nonJsonTail.length > 0) {
          error = nonJsonTail.join('\n');
        } else if (exitCode === 0 && !turnCompleted) {
          error = 'Codex exited before emitting turn.completed (truncated stream).';
        } else {
          error = `Codex exited with code ${exitCode ?? 'unknown'} without a completed response.`;
        }
      }

      return {
        ok,
        sessionId,
        response,
        messages,
        warnings,
        error,
        stats: {
          commandCount,
          turnCompleted,
          nonJsonLineCount,
        },
      };
    },
  };
}

/**
 * Parses full stdout/stderr from `codex exec --json`, `codex exec resume --json`,
 * or `codex exec review --json`.
 */
export function parseCodexOutput(stdout = '', stderr = '', exitCode = 0) {
  const parser = createCodexOutputParser();
  const lines = String(stdout).split(/\r?\n/);
  for (const line of lines) {
    parser.pushLine(line);
  }
  return parser.finalize(stderr, exitCode);
}

/**
 * Creates the OpenAI Codex CLI provider adapter.
 */
export function createCodexProvider(providerConfig = {}) {
  const command = providerConfig.command ?? 'codex';
  const defaults = {
    command,
    model: providerConfig.model ?? null,
    reasoningEffort: providerConfig.reasoningEffort ?? null,
    profile: providerConfig.profile ?? null,
    extraConfig: providerConfig.extraConfig ?? {},
  };
  const configuredDefaultVendor = buildCodexAttribution({}, defaults).expectedVendor;

  return {
    id: 'codex',
    displayName: 'OpenAI Codex CLI',
    defaultVendor: configuredDefaultVendor,
    capabilities: Object.freeze({
      ask: true,
      resume: true,
      review: true,
      worktreeEdit: true,
      worktreeResume: true,
    }),

    async detect(options = {}) {
      const env = options.env ?? process.env;
      let resolved;
      try {
        resolved = resolveCommand(command, { env });
      } catch (err) {
        return {
          available: false,
          version: null,
          resolvedCommand: null,
          authStatus: 'unknown',
          authDetail: null,
          authHint: null,
          error: err instanceof Error ? err.message : String(err),
        };
      }

      const resolvedDisplay =
        resolved.unwrappedTarget ?? resolved.resolvedPath ?? resolved.executable;

      const result = await runCommandSimple(command, ['--version'], {
        timeoutMs: 10_000,
        signal: options.signal,
        env,
      });
      if (result.error || result.exitCode !== 0) {
        return {
          available: false,
          version: null,
          resolvedCommand: resolvedDisplay,
          authStatus: 'unknown',
          authDetail: null,
          authHint: null,
          error:
            result.error?.message ??
            (result.stderr.trim() || `Exited with code ${result.exitCode}`),
        };
      }

      const versionLine = result.stdout.trim().split(/\r?\n/)[0] || null;

      let auth = {
        authStatus: 'unknown',
        authDetail: 'Unable to determine Codex CLI login status.',
        authHint: 'Run `codex login status` to verify authentication.',
      };
      if (!options.signal?.aborted) {
        try {
          const loginResult = await runCommandSimple(command, ['login', 'status'], {
            timeoutMs: 5_000,
            signal: options.signal,
            env,
          });
          auth = classifyCodexLoginStatus(loginResult, { command, defaults, env });
        } catch {
          // Keep auth probe failures isolated so a valid --version stays available: true.
        }
      }

      return {
        available: true,
        version: versionLine,
        resolvedCommand: resolvedDisplay,
        authStatus: auth.authStatus,
        authDetail: auth.authDetail,
        authHint: auth.authHint,
        error: null,
      };
    },

    buildAskInvocation(opts) {
      assertNonEmptyString(opts?.prompt, 'prompt');
      assertNonEmptyString(opts?.cwd, 'cwd');

      const args = [
        'exec',
        '-s',
        'read-only',
        '-C',
        opts.cwd,
        '--json',
        '-c',
        'approval_policy="never"',
      ];
      if (opts.skipGitRepoCheck === true) {
        args.push('--skip-git-repo-check');
      }
      appendProfileFlag(args, opts, defaults);
      appendModelAndConfigFlags(args, opts, defaults);
      args.push('-');

      return {
        command,
        args,
        cwd: opts.cwd,
        stdinText: opts.prompt,
        mode: 'read-only',
        requiresGitRepo: false,
        attribution: buildCodexAttribution(opts, defaults),
      };
    },

    buildResumeInvocation(opts) {
      const sessionId = assertSafeSessionId(opts?.sessionId);
      assertNonEmptyString(opts?.prompt, 'prompt');
      assertNonEmptyString(opts?.cwd, 'cwd');

      if (opts?.mode !== undefined && opts.mode !== 'read-only') {
        throw new Error(
          'Codex parley_resume only supports read-only mode ("-s read-only"); use parley_edit_worktree for writable continuation.',
        );
      }

      const args = ['exec', '-s', 'read-only', '-C', opts.cwd];
      appendProfileFlag(args, opts, defaults);
      args.push('resume', '--json', '-c', 'approval_policy="never"');
      if (opts.skipGitRepoCheck === true) {
        args.push('--skip-git-repo-check');
      }
      appendModelAndConfigFlags(args, opts, defaults);
      args.push('--', sessionId, '-');

      return {
        command,
        args,
        cwd: opts.cwd,
        stdinText: opts.prompt,
        mode: 'read-only',
        requiresGitRepo: false,
        attribution: buildCodexAttribution(opts, defaults),
      };
    },

    buildReviewInvocation(opts) {
      assertNonEmptyString(opts?.cwd, 'cwd');

      const hasInstructions =
        typeof opts.instructions === 'string' && opts.instructions.trim().length > 0;
      const scope = opts.scope ?? (hasInstructions ? 'custom' : 'uncommitted');

      const validScopes = new Set(['uncommitted', 'base', 'commit', 'custom']);
      if (!validScopes.has(scope)) {
        throw new Error(
          `Invalid review scope "${scope}". Expected one of: uncommitted, base, commit, custom.`,
        );
      }

      if (scope !== 'custom' && hasInstructions) {
        throw new Error(
          `Codex CLI does not allow combining scope "${scope}" with custom review instructions. ` +
            `Omit \`instructions\` to use native git scope flags, or set \`scope: "custom"\` and describe the desired diff/focus in \`instructions\`.`,
        );
      }

      const args = ['exec', '-s', 'read-only', '-C', opts.cwd];
      appendProfileFlag(args, opts, defaults);
      args.push('review');

      let stdinText = null;
      if (scope === 'uncommitted') {
        args.push('--uncommitted');
      } else if (scope === 'base') {
        assertNonEmptyString(opts.target, 'target');
        args.push('--base', opts.target.trim());
      } else if (scope === 'commit') {
        assertNonEmptyString(opts.target, 'target');
        args.push('--commit', opts.target.trim());
        if (typeof opts.title === 'string' && opts.title.trim().length > 0) {
          args.push('--title', opts.title.trim());
        }
      } else if (scope === 'custom') {
        assertNonEmptyString(opts.instructions, 'instructions');
        stdinText = opts.instructions;
      }

      args.push('--json', '-c', 'approval_policy="never"');
      appendModelAndConfigFlags(args, opts, defaults);
      if (scope === 'custom') {
        args.push('-');
      }

      return {
        command,
        args,
        cwd: opts.cwd,
        stdinText,
        mode: 'read-only',
        requiresGitRepo: true,
        attribution: buildCodexAttribution(opts, defaults, { operation: 'review' }),
      };
    },

    buildWorktreeEditInvocation(opts) {
      assertNonEmptyString(opts?.prompt, 'prompt');
      assertNonEmptyString(opts?.cwd, 'cwd');
      if (opts?.worktreeVerified !== true) {
        throw new Error(
          'Codex buildWorktreeEditInvocation requires a verified isolated worktree (`worktreeVerified: true`).',
        );
      }

      const args = [
        'exec',
        '-s',
        'workspace-write',
        '-C',
        opts.cwd,
        '--json',
        '-c',
        'approval_policy="never"',
        '-c',
        'sandbox_workspace_write.writable_roots=[]',
        '-c',
        'sandbox_workspace_write.exclude_tmpdir_env_var=true',
        '-c',
        'sandbox_workspace_write.exclude_slash_tmp=true',
      ];
      appendProfileFlag(args, opts, defaults);
      appendModelAndConfigFlags(args, opts, defaults);
      args.push('-');

      return {
        command,
        args,
        cwd: opts.cwd,
        stdinText: opts.prompt,
        mode: 'workspace-write',
        requiresGitRepo: true,
        attribution: buildCodexAttribution(opts, defaults),
      };
    },

    buildWorktreeResumeInvocation(opts) {
      const sessionId = assertSafeSessionId(opts?.sessionId);
      if (!CANONICAL_UUID_RE.test(sessionId)) {
        throw new Error(
          'Codex writable worktree continuation requires the canonical UUID `sessionId` emitted by Codex.',
        );
      }
      assertNonEmptyString(opts?.prompt, 'prompt');
      assertNonEmptyString(opts?.cwd, 'cwd');
      if (opts?.worktreeVerified !== true) {
        throw new Error(
          'Codex buildWorktreeResumeInvocation requires a verified isolated worktree (`worktreeVerified: true`).',
        );
      }

      const args = ['exec', '-s', 'workspace-write', '-C', opts.cwd];
      appendProfileFlag(args, opts, defaults);
      args.push(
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
      );
      appendModelAndConfigFlags(args, opts, defaults);
      args.push('--', sessionId, '-');

      return {
        command,
        args,
        cwd: opts.cwd,
        stdinText: opts.prompt,
        mode: 'workspace-write',
        requiresGitRepo: true,
        attribution: buildCodexAttribution(opts, defaults),
      };
    },

    createOutputParser: createCodexOutputParser,

    normalizeSessionId(sessionId) {
      const trimmed = String(sessionId).trim();
      return CANONICAL_UUID_RE.test(trimmed) ? trimmed.toLowerCase() : trimmed;
    },

    extractEventSummary(line) {
      const event = parseCodexJsonLine(line);
      if (!event) return null;
      if (event.type === 'thread.started' && typeof event.thread_id === 'string') {
        return { sessionId: event.thread_id, eventType: event.type, isTerminal: false };
      }
      if (event.type === 'item.completed' && event.item?.type) {
        return { eventType: `${event.type}:${event.item.type}`, isTerminal: false };
      }
      return {
        eventType: event.type ?? 'unknown',
        isTerminal: event.type === 'turn.completed' || event.type === 'turn.failed',
      };
    },

    parseOutput: parseCodexOutput,
  };
}
