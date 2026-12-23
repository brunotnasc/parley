/**
 * Provider adapter contract & shared validation helpers.
 *
 * Every provider adapter wraps an external CLI and exposes a uniform interface:
 * - id: string (e.g. "codex", "claude", "agy")
 * - displayName: string
 * - defaultVendor?: string | null (model vendor the CLI is expected to target
 *   under its configured route, e.g. "openai", or null when configured settings
 *   could redirect the CLI; an expectation, never proof of the vendor that
 *   actually served a given job)
 * - capabilities: { ask: boolean, resume: boolean, review: boolean, worktreeEdit: boolean, worktreeResume: boolean }
 * - operations?: per-operation authoritative descriptors keyed by REQUIRED_CAPABILITY_KEYS
 *   with { supported, enforcedReadOnly, identity: { semantics, evidenceEvents, requireConfirmation, comparison, resumable } }
 * - nativeLinks?: { schemes: string[], acceptReadOnly: boolean, generate: boolean, uriTemplate: string | null }
 * - configuredDefaults?: { model: string | null, reasoningEffort: string | null, profile: string | null }
 * - detect(): Promise<ProviderDetectionResult>
 * - buildAskInvocation(opts): InvocationSpec
 * - buildResumeInvocation(opts): InvocationSpec
 * - buildReviewInvocation(opts): InvocationSpec
 * - buildWorktreeEditInvocation(opts): InvocationSpec
 * - buildWorktreeResumeInvocation(opts): InvocationSpec
 * - parseOutput(stdout, stderr, exitCode): ParsedProviderOutput
 * - normalizeSessionId?(sessionId): string (optional deterministic, synchronous
 *   normalization used for in-memory session reservation keys; defaults to
 *   trimmed exact-case identity when omitted)
 * - parseSessionReference?(rawSessionId, context): { sessionId: string, source: 'id' | 'native-uri' }
 *   (optional synchronous pre-reservation reference parser, kept separate from normalizeSessionId)
 * - classifyFailureLine?(line): 'vendor_active_writer' | 'sqlite_busy' | null
 *
 * Optional identity attribution (passive metadata; Parley never routes on it):
 * - InvocationSpec.attribution?: { expectedVendor: string | null, requestedModel?: string | null }
 *   `expectedVendor` must be null whenever invocation or configured provider
 *   options could redirect the CLI to a different vendor (custom command,
 *   custom profiles, provider or endpoint overrides). `requestedModel` is
 *   included only when Parley explicitly passes a model selection.
 *
 * Optional effective route metadata (passive Parley-configured/selected invocation inputs):
 * - InvocationSpec.route?: { model: string | null, reasoningEffort: string | null, profile: string | null }
 */

export const REQUIRED_CAPABILITY_KEYS = Object.freeze([
  'ask',
  'resume',
  'review',
  'worktreeEdit',
  'worktreeResume',
]);

export const WRITABLE_CAPABILITY_KEYS = Object.freeze(['worktreeEdit', 'worktreeResume']);

export const ACTION_TO_CAPABILITY = Object.freeze({
  ask: 'ask',
  resume: 'resume',
  review: 'review',
  edit_worktree: 'worktreeEdit',
  edit_worktree_resume: 'worktreeResume',
});

export const VALID_IDENTITY_SEMANTICS = Object.freeze([
  'creates',
  'continues',
  'branches',
  'ephemeral',
  'none',
]);

export const VALID_IDENTITY_COMPARISONS = Object.freeze(['provider-normalized', 'exact']);

export const FAILURE_CODES = Object.freeze({
  VENDOR_ACTIVE_WRITER: 'vendor_active_writer',
  SQLITE_BUSY: 'sqlite_busy',
  UNKNOWN: 'unknown',
  SESSION_IDENTITY_UNCONFIRMED: 'session_identity_unconfirmed',
  SESSION_IDENTITY_MISMATCH: 'session_identity_mismatch',
});

export const PRE_JOB_ERROR_CODES = Object.freeze({
  PARLEY_SESSION_LOCKED: 'parley_session_locked',
  PARLEY_WORKTREE_LOCKED: 'parley_worktree_locked',
  INVALID_SESSION_REFERENCE: 'invalid_session_reference',
  SESSION_URI_NOT_ALLOWED: 'session_uri_not_allowed',
  SESSION_PROVIDER_CONFLICT: 'session_provider_conflict',
});

export const FAILURE_CODE_PRIORITY = Object.freeze({
  vendor_active_writer: 2,
  sqlite_busy: 1,
  unknown: 0,
});

export const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
export const GENERIC_URI_SCHEME_RE = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//;
export const LOWERCASE_URI_SCHEME_RE = /^[a-z][a-z0-9+.-]*$/;

const SQLITE_BUSY_RE =
  /\bdatabase (?:is|table is) locked\b|\bSQLITE_(?:BUSY|LOCKED|BUSY_SNAPSHOT|BUSY_RECOVERY)\b/i;
const URI_TEMPLATE_RE =
  /^[a-z][a-z0-9+.-]*:\/\/[^/?#@\s{}]+(?:\/[^/?#@\s{}]+)*\/\{sessionId\}(?:\/[^/?#@\s{}]+)*$/;
const CONFIGURED_DEFAULT_KEYS = Object.freeze(['model', 'reasoningEffort', 'profile']);
const ROUND_TRIP_SAMPLE_UUID = '00000000-0000-4000-8000-000000000001';
const VALIDATED_DECLARATIONS = new WeakMap();

export function getValidatedDeclarations(adapter) {
  if (!adapter || typeof adapter !== 'object') return null;
  return VALIDATED_DECLARATIONS.get(adapter) ?? null;
}

function deepFreezeInPlace(value, seen = new WeakSet()) {
  if (value === null || typeof value !== 'object' || seen.has(value)) return value;
  seen.add(value);
  for (const prop of Object.values(value)) {
    deepFreezeInPlace(prop, seen);
  }
  return Object.freeze(value);
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasExactOwnKeys(obj, expectedKeys) {
  const actual = Object.keys(obj);
  if (actual.length !== expectedKeys.length) return false;
  for (const key of expectedKeys) {
    if (!Object.hasOwn(obj, key)) return false;
  }
  return true;
}

function isAsyncFunction(fn) {
  return typeof fn === 'function' && fn.constructor?.name === 'AsyncFunction';
}

export function hasControlChars(raw) {
  return typeof raw === 'string' && CONTROL_CHAR_RE.test(raw);
}

export function stripOuterAsciiSpaces(raw) {
  if (typeof raw !== 'string') {
    throw new TypeError('Expected a string value.');
  }
  return raw.replace(/^ +| +$/g, '');
}

/**
 * Classifies provider-agnostic SQLite lock contention lines.
 */
export function classifyCommonFailureLine(line) {
  if (typeof line !== 'string' || line.length === 0) return null;
  return SQLITE_BUSY_RE.test(line) ? FAILURE_CODES.SQLITE_BUSY : null;
}

/**
 * Bounded, priority-aware failure evidence collector used during streaming and
 * full-output parsing so early lock signatures survive noisy output tails.
 */
export function createFailureEvidenceTracker({ maxItems = 4, maxChars = 240 } = {}) {
  const itemLimit = Math.max(1, Math.floor(maxItems));
  const charLimit = Math.max(4, Math.floor(maxChars));
  const entries = [];
  const seen = new Set();
  let topCode = null;
  let topPriority = 0;

  return {
    record(source, code, rawLine) {
      if (
        typeof code !== 'string' ||
        code === FAILURE_CODES.UNKNOWN ||
        !Object.hasOwn(FAILURE_CODE_PRIORITY, code)
      ) {
        return false;
      }
      const priority = FAILURE_CODE_PRIORITY[code];
      if (priority <= 0) return false;

      const normalizedSource = source === 'stdout' ? 'stdout' : 'stderr';
      const cleaned =
        typeof rawLine === 'string'
          ? rawLine.replace(/[\r\n]+/g, ' ').replace(/^ +| +$/g, '')
          : '';
      if (!cleaned) return false;

      const line =
        cleaned.length > charLimit ? `${cleaned.slice(0, charLimit - 3)}...` : cleaned;

      if (priority > topPriority) {
        topPriority = priority;
        topCode = code;
      }

      const dedupeKey = JSON.stringify([normalizedSource, code, line]);
      if (seen.has(dedupeKey)) return false;

      const entry = { source: normalizedSource, code, line };
      if (entries.length < itemLimit) {
        entries.push(entry);
        seen.add(dedupeKey);
        return true;
      }

      let lowestIdx = -1;
      let lowestPriority = priority;
      for (let i = 0; i < entries.length; i += 1) {
        const entryPriority = FAILURE_CODE_PRIORITY[entries[i].code] ?? 0;
        if (entryPriority < lowestPriority) {
          lowestPriority = entryPriority;
          lowestIdx = i;
        }
      }
      if (lowestIdx === -1) return false;

      const evicted = entries[lowestIdx];
      seen.delete(JSON.stringify([evicted.source, evicted.code, evicted.line]));
      entries[lowestIdx] = entry;
      seen.add(dedupeKey);
      return true;
    },

    getFailureCode() {
      return topCode;
    },

    getEvidence() {
      return entries.map((entry) => ({ ...entry }));
    },
  };
}

/**
 * Derives the legacy boolean `capabilities` object from a validated `operations` map.
 */
export function deriveCapabilitiesFromOperations(operations) {
  if (!isPlainObject(operations) || !hasExactOwnKeys(operations, REQUIRED_CAPABILITY_KEYS)) {
    throw new Error(
      `Provider \`operations\` must be a plain object with exact keys: ${REQUIRED_CAPABILITY_KEYS.join(', ')}.`,
    );
  }
  const caps = {};
  for (const key of REQUIRED_CAPABILITY_KEYS) {
    const op = operations[key];
    if (!isPlainObject(op) || typeof op.supported !== 'boolean') {
      throw new Error(`Provider \`operations.${key}.supported\` must be a boolean.`);
    }
    caps[key] = Boolean(op.supported);
  }
  return Object.freeze(caps);
}

/**
 * Validates and normalizes optional Parley-configured provider defaults.
 */
export function normalizeConfiguredDefaults(defaults) {
  if (defaults === undefined || defaults === null) {
    return Object.freeze({ model: null, reasoningEffort: null, profile: null });
  }
  if (!isPlainObject(defaults)) {
    throw new Error('Provider `configuredDefaults` must be a plain object when provided.');
  }
  for (const key of Object.keys(defaults)) {
    if (!CONFIGURED_DEFAULT_KEYS.includes(key)) {
      throw new Error(`Unexpected key "${key}" in provider \`configuredDefaults\`.`);
    }
  }
  const out = { model: null, reasoningEffort: null, profile: null };
  for (const key of CONFIGURED_DEFAULT_KEYS) {
    const raw = defaults[key];
    if (raw === undefined || raw === null) {
      out[key] = null;
      continue;
    }
    if (typeof raw !== 'string') {
      throw new Error(`Provider \`configuredDefaults.${key}\` must be a string or null.`);
    }
    if (hasControlChars(raw)) {
      throw new Error(
        `Provider \`configuredDefaults.${key}\` must not contain control characters.`,
      );
    }
    const trimmed = raw.trim();
    out[key] = trimmed.length > 0 ? trimmed : null;
  }
  return Object.freeze(out);
}

/**
 * Projects a provider adapter's validated authoritative declarations into a compact
 * serializable `continuity` object for `parley_providers`.
 * Undeclared adapters conservatively report all guarantees as false.
 */
export function deriveContinuityContract(adapter) {
  const validated = getValidatedDeclarations(adapter);
  const ops = validated ? validated.operations : adapter?.operations;
  const links = validated ? validated.nativeLinks : adapter?.nativeLinks;

  if (!ops) {
    return {
      enforcedReadOnly: false,
      resumableById: false,
      authoritativeCreation: false,
      authoritativeContinuation: false,
      nativeLinks: {
        schemes: [],
        acceptReadOnly: false,
        generate: false,
        uriTemplate: null,
      },
    };
  }

  const generate = Boolean(links?.generate);

  return {
    enforcedReadOnly: Boolean(
      ops.ask.supported &&
        ops.ask.enforcedReadOnly &&
        ops.resume.supported &&
        ops.resume.enforcedReadOnly,
    ),
    resumableById: Boolean(
      ops.resume.supported &&
        ops.resume.identity.semantics === 'continues' &&
        ops.resume.identity.resumable,
    ),
    authoritativeCreation: Boolean(
      ops.ask.supported &&
        ops.ask.identity.semantics === 'creates' &&
        ops.ask.identity.resumable &&
        ops.ask.identity.requireConfirmation &&
        ops.ask.identity.evidenceEvents.length > 0,
    ),
    authoritativeContinuation: Boolean(
      ops.resume.supported &&
        ops.resume.identity.semantics === 'continues' &&
        ops.resume.identity.resumable &&
        ops.resume.identity.requireConfirmation &&
        ops.resume.identity.evidenceEvents.length > 0,
    ),
    nativeLinks: links
      ? {
          schemes: [...links.schemes],
          acceptReadOnly: Boolean(links.acceptReadOnly),
          generate,
          uriTemplate: generate ? links.uriTemplate : null,
        }
      : {
          schemes: [],
          acceptReadOnly: false,
          generate: false,
          uriTemplate: null,
        },
  };
}

/**
 * Maps a job action name or capability key to its canonical capability key and
 * optional operation descriptor.
 */
export function resolveOperationDescriptor(adapter, actionOrCapKey) {
  const capKey = Object.hasOwn(ACTION_TO_CAPABILITY, actionOrCapKey)
    ? ACTION_TO_CAPABILITY[actionOrCapKey]
    : actionOrCapKey;
  const validated = getValidatedDeclarations(adapter);
  const ops = validated ? validated.operations : adapter?.operations;
  const opDesc = ops && Object.hasOwn(ops, capKey) ? ops[capKey] : null;
  return { capKey, opDesc };
}

function validateAndFreezeOperations(adapter) {
  const providerId = adapter.id;
  const operations = adapter.operations;
  if (!isPlainObject(operations) || !hasExactOwnKeys(operations, REQUIRED_CAPABILITY_KEYS)) {
    throw new Error(
      `Provider "${providerId}" \`operations\` must be a plain object with exact keys: ${REQUIRED_CAPABILITY_KEYS.join(', ')}.`,
    );
  }

  const frozenOps = {};
  for (const key of REQUIRED_CAPABILITY_KEYS) {
    const op = operations[key];
    if (!isPlainObject(op)) {
      throw new Error(`Provider "${providerId}" \`operations.${key}\` must be a plain object.`);
    }
    if (typeof op.supported !== 'boolean') {
      throw new Error(
        `Provider "${providerId}" \`operations.${key}.supported\` must be a boolean.`,
      );
    }
    if (op.supported !== adapter.capabilities[key]) {
      throw new Error(
        `Provider "${providerId}" \`operations.${key}.supported\` must match \`capabilities.${key}\`.`,
      );
    }
    if (typeof op.enforcedReadOnly !== 'boolean') {
      throw new Error(
        `Provider "${providerId}" \`operations.${key}.enforcedReadOnly\` must be a boolean.`,
      );
    }
    if (WRITABLE_CAPABILITY_KEYS.includes(key) && op.enforcedReadOnly === true) {
      throw new Error(
        `Provider "${providerId}" writable operation \`operations.${key}\` cannot declare \`enforcedReadOnly: true\`.`,
      );
    }
    const idSpec = op.identity;
    if (!isPlainObject(idSpec)) {
      throw new Error(
        `Provider "${providerId}" \`operations.${key}.identity\` must be a plain object.`,
      );
    }
    if (typeof idSpec.semantics !== 'string' || !VALID_IDENTITY_SEMANTICS.includes(idSpec.semantics)) {
      throw new Error(
        `Provider "${providerId}" \`operations.${key}.identity.semantics\` must be one of: ${VALID_IDENTITY_SEMANTICS.join(', ')}.`,
      );
    }
    if (!Array.isArray(idSpec.evidenceEvents)) {
      throw new Error(
        `Provider "${providerId}" \`operations.${key}.identity.evidenceEvents\` must be an array of strings.`,
      );
    }
    const seenEvents = new Set();
    const frozenEvents = [];
    for (const evt of idSpec.evidenceEvents) {
      if (typeof evt !== 'string' || evt.length === 0 || evt !== evt.trim() || hasControlChars(evt)) {
        throw new Error(
          `Provider "${providerId}" \`operations.${key}.identity.evidenceEvents\` entries must be non-empty trimmed strings without control characters.`,
        );
      }
      if (seenEvents.has(evt)) {
        throw new Error(
          `Provider "${providerId}" \`operations.${key}.identity.evidenceEvents\` contains duplicate event "${evt}".`,
        );
      }
      seenEvents.add(evt);
      frozenEvents.push(evt);
    }
    if (typeof idSpec.requireConfirmation !== 'boolean') {
      throw new Error(
        `Provider "${providerId}" \`operations.${key}.identity.requireConfirmation\` must be a boolean.`,
      );
    }
    if (
      typeof idSpec.comparison !== 'string' ||
      !VALID_IDENTITY_COMPARISONS.includes(idSpec.comparison)
    ) {
      throw new Error(
        `Provider "${providerId}" \`operations.${key}.identity.comparison\` must be one of: ${VALID_IDENTITY_COMPARISONS.join(', ')}.`,
      );
    }
    if (typeof idSpec.resumable !== 'boolean') {
      throw new Error(
        `Provider "${providerId}" \`operations.${key}.identity.resumable\` must be a boolean.`,
      );
    }
    if (op.supported && idSpec.requireConfirmation && frozenEvents.length === 0) {
      throw new Error(
        `Provider "${providerId}" \`operations.${key}\` requires confirmation but declares no \`evidenceEvents\`.`,
      );
    }
    if ((idSpec.semantics === 'none' || idSpec.semantics === 'ephemeral') && idSpec.resumable) {
      throw new Error(
        `Provider "${providerId}" \`operations.${key}\` with semantics "${idSpec.semantics}" cannot declare \`resumable: true\`.`,
      );
    }
    if (idSpec.semantics === 'none' && idSpec.requireConfirmation) {
      throw new Error(
        `Provider "${providerId}" \`operations.${key}\` with semantics "none" cannot declare \`requireConfirmation: true\`.`,
      );
    }
    if (
      (key === 'resume' || key === 'worktreeResume') &&
      op.supported &&
      idSpec.semantics !== 'continues'
    ) {
      throw new Error(
        `Provider "${providerId}" supported continuation \`operations.${key}\` must declare semantics "continues".`,
      );
    }

    const frozenIdentity = Object.freeze({
      semantics: idSpec.semantics,
      evidenceEvents: Object.freeze(frozenEvents),
      requireConfirmation: idSpec.requireConfirmation,
      comparison: idSpec.comparison,
      resumable: idSpec.resumable,
    });
    frozenOps[key] = Object.freeze({
      supported: op.supported,
      enforcedReadOnly: op.enforcedReadOnly,
      identity: frozenIdentity,
    });
  }

  Object.freeze(frozenOps);
  if (!Object.isFrozen(adapter)) {
    const desc = Object.getOwnPropertyDescriptor(adapter, 'operations');
    if (desc?.writable) {
      adapter.operations = frozenOps;
      return frozenOps;
    }
  }
  deepFreezeInPlace(operations);
  return frozenOps;
}

function validateAndFreezeNativeLinks(adapter) {
  const providerId = adapter.id;
  const links = adapter.nativeLinks;
  if (!isPlainObject(links)) {
    throw new Error(`Provider "${providerId}" \`nativeLinks\` must be a plain object.`);
  }
  if (!Array.isArray(links.schemes)) {
    throw new Error(`Provider "${providerId}" \`nativeLinks.schemes\` must be an array of strings.`);
  }
  const seenSchemes = new Set();
  const frozenSchemes = [];
  for (const scheme of links.schemes) {
    if (typeof scheme !== 'string' || !LOWERCASE_URI_SCHEME_RE.test(scheme)) {
      throw new Error(
        `Provider "${providerId}" \`nativeLinks.schemes\` entries must match ${LOWERCASE_URI_SCHEME_RE}.`,
      );
    }
    if (seenSchemes.has(scheme)) {
      throw new Error(
        `Provider "${providerId}" \`nativeLinks.schemes\` contains duplicate scheme "${scheme}".`,
      );
    }
    seenSchemes.add(scheme);
    frozenSchemes.push(scheme);
  }
  if (typeof links.acceptReadOnly !== 'boolean') {
    throw new Error(`Provider "${providerId}" \`nativeLinks.acceptReadOnly\` must be a boolean.`);
  }
  if (links.acceptWritable !== undefined && links.acceptWritable !== false) {
    throw new Error(
      `Provider "${providerId}" \`nativeLinks.acceptWritable\` cannot be enabled; writable calls must reject native URIs.`,
    );
  }
  if (typeof links.generate !== 'boolean') {
    throw new Error(`Provider "${providerId}" \`nativeLinks.generate\` must be a boolean.`);
  }
  if ((links.acceptReadOnly || links.generate) && frozenSchemes.length === 0) {
    throw new Error(
      `Provider "${providerId}" \`nativeLinks.schemes\` must be non-empty when \`acceptReadOnly\` or \`generate\` is true.`,
    );
  }
  if (links.acceptReadOnly) {
    if (typeof adapter.parseSessionReference !== 'function') {
      throw new Error(
        `Provider "${providerId}" declares \`nativeLinks.acceptReadOnly: true\` without \`parseSessionReference()\`.`,
      );
    }
    if (adapter.capabilities.resume !== true) {
      throw new Error(
        `Provider "${providerId}" declares \`nativeLinks.acceptReadOnly: true\` without supporting \`resume\`.`,
      );
    }
  }

  let uriTemplate = null;
  if (links.generate) {
    if (typeof links.uriTemplate !== 'string' || !URI_TEMPLATE_RE.test(links.uriTemplate)) {
      throw new Error(
        `Provider "${providerId}" \`nativeLinks.uriTemplate\` must be a valid static URI template containing a single {sessionId} path segment.`,
      );
    }
    const schemeEnd = links.uriTemplate.indexOf('://');
    const templateScheme = links.uriTemplate.slice(0, schemeEnd);
    if (!seenSchemes.has(templateScheme)) {
      throw new Error(
        `Provider "${providerId}" \`nativeLinks.uriTemplate\` scheme "${templateScheme}" must be declared in \`nativeLinks.schemes\`.`,
      );
    }
    uriTemplate = links.uriTemplate;
    if (links.acceptReadOnly) {
      const sampleUri = uriTemplate.replace('{sessionId}', ROUND_TRIP_SAMPLE_UUID);
      const parsed = adapter.parseSessionReference(sampleUri, { operation: 'resume' });
      if (
        !isPlainObject(parsed) ||
        parsed.sessionId !== ROUND_TRIP_SAMPLE_UUID ||
        parsed.source !== 'native-uri'
      ) {
        throw new Error(
          `Provider "${providerId}" \`nativeLinks.uriTemplate\` failed round-trip validation with \`parseSessionReference()\`.`,
        );
      }
    }
  } else if (links.uriTemplate !== null && links.uriTemplate !== undefined) {
    throw new Error(
      `Provider "${providerId}" \`nativeLinks.uriTemplate\` must be null or omitted when \`generate\` is false.`,
    );
  }

  const frozenLinks = Object.freeze({
    schemes: Object.freeze(frozenSchemes),
    acceptReadOnly: links.acceptReadOnly,
    generate: links.generate,
    uriTemplate,
  });
  if (!Object.isFrozen(adapter)) {
    const desc = Object.getOwnPropertyDescriptor(adapter, 'nativeLinks');
    if (desc?.writable) {
      adapter.nativeLinks = frozenLinks;
      return frozenLinks;
    }
  }
  deepFreezeInPlace(links);
  return frozenLinks;
}

export function assertProviderAdapter(adapter) {
  if (!adapter || typeof adapter !== 'object') {
    throw new Error('Provider adapter must be an object.');
  }
  if (!adapter.id || typeof adapter.id !== 'string') {
    throw new Error('Provider adapter requires a non-empty string `id`.');
  }
  if (
    adapter.defaultVendor !== undefined &&
    adapter.defaultVendor !== null &&
    (typeof adapter.defaultVendor !== 'string' || adapter.defaultVendor.trim().length === 0)
  ) {
    throw new Error(
      `Provider "${adapter.id}" \`defaultVendor\` must be a non-empty string or null when provided.`,
    );
  }
  if (!adapter.capabilities || typeof adapter.capabilities !== 'object') {
    throw new Error(`Provider "${adapter.id}" requires a \`capabilities\` object.`);
  }
  for (const key of REQUIRED_CAPABILITY_KEYS) {
    if (typeof adapter.capabilities[key] !== 'boolean') {
      throw new Error(`Provider "${adapter.id}" capability \`${key}\` must be a boolean.`);
    }
  }
  if (adapter.normalizeSessionId !== undefined) {
    if (typeof adapter.normalizeSessionId !== 'function') {
      throw new Error(
        `Provider "${adapter.id}" \`normalizeSessionId\` must be a function when provided.`,
      );
    }
    if (isAsyncFunction(adapter.normalizeSessionId)) {
      throw new Error(
        `Provider "${adapter.id}" \`normalizeSessionId\` must be synchronous (not an async function).`,
      );
    }
  }
  if (adapter.parseSessionReference !== undefined) {
    if (typeof adapter.parseSessionReference !== 'function') {
      throw new Error(
        `Provider "${adapter.id}" \`parseSessionReference\` must be a function when provided.`,
      );
    }
    if (isAsyncFunction(adapter.parseSessionReference)) {
      throw new Error(
        `Provider "${adapter.id}" \`parseSessionReference\` must be synchronous (not an async function).`,
      );
    }
  }
  if (
    adapter.classifyFailureLine !== undefined &&
    typeof adapter.classifyFailureLine !== 'function'
  ) {
    throw new Error(
      `Provider "${adapter.id}" \`classifyFailureLine\` must be a function when provided.`,
    );
  }
  for (const method of ['detect', 'parseOutput']) {
    if (typeof adapter[method] !== 'function') {
      throw new Error(`Provider "${adapter.id}" must implement \`${method}()\`.`);
    }
  }
  if (adapter.capabilities.ask && typeof adapter.buildAskInvocation !== 'function') {
    throw new Error(`Provider "${adapter.id}" advertises \`ask\` without \`buildAskInvocation()\`.`);
  }
  if (adapter.capabilities.resume && typeof adapter.buildResumeInvocation !== 'function') {
    throw new Error(
      `Provider "${adapter.id}" advertises \`resume\` without \`buildResumeInvocation()\`.`,
    );
  }
  if (adapter.capabilities.review && typeof adapter.buildReviewInvocation !== 'function') {
    throw new Error(
      `Provider "${adapter.id}" advertises \`review\` without \`buildReviewInvocation()\`.`,
    );
  }
  if (
    adapter.capabilities.worktreeEdit &&
    typeof adapter.buildWorktreeEditInvocation !== 'function'
  ) {
    throw new Error(
      `Provider "${adapter.id}" advertises \`worktreeEdit\` without \`buildWorktreeEditInvocation()\`.`,
    );
  }
  if (
    adapter.capabilities.worktreeResume &&
    typeof adapter.buildWorktreeResumeInvocation !== 'function'
  ) {
    throw new Error(
      `Provider "${adapter.id}" advertises \`worktreeResume\` without \`buildWorktreeResumeInvocation()\`.`,
    );
  }

  const frozenCapabilities = Object.freeze({
    ask: adapter.capabilities.ask,
    resume: adapter.capabilities.resume,
    review: adapter.capabilities.review,
    worktreeEdit: adapter.capabilities.worktreeEdit,
    worktreeResume: adapter.capabilities.worktreeResume,
  });
  if (!Object.isFrozen(adapter)) {
    const capDesc = Object.getOwnPropertyDescriptor(adapter, 'capabilities');
    if (capDesc?.writable) {
      adapter.capabilities = frozenCapabilities;
    } else {
      deepFreezeInPlace(adapter.capabilities);
    }
  } else {
    deepFreezeInPlace(adapter.capabilities);
  }

  let validatedOperations = null;
  if (adapter.operations !== undefined) {
    validatedOperations = validateAndFreezeOperations(adapter);
  }
  let validatedNativeLinks = null;
  if (adapter.nativeLinks !== undefined) {
    validatedNativeLinks = validateAndFreezeNativeLinks(adapter);
  }
  const validatedConfiguredDefaults = normalizeConfiguredDefaults(adapter.configuredDefaults);
  if (adapter.configuredDefaults !== undefined) {
    if (!Object.isFrozen(adapter)) {
      const desc = Object.getOwnPropertyDescriptor(adapter, 'configuredDefaults');
      if (desc?.writable) {
        adapter.configuredDefaults = validatedConfiguredDefaults;
      } else {
        deepFreezeInPlace(adapter.configuredDefaults);
      }
    } else {
      deepFreezeInPlace(adapter.configuredDefaults);
    }
  }

  VALIDATED_DECLARATIONS.set(
    adapter,
    Object.freeze({
      capabilities: frozenCapabilities,
      operations: validatedOperations,
      nativeLinks: validatedNativeLinks,
      configuredDefaults: validatedConfiguredDefaults,
    }),
  );

  return adapter;
}
