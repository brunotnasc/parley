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
 *
 * Optional identity attribution (passive metadata; Parley never routes on it):
 * - InvocationSpec.attribution?: { expectedVendor: string | null, requestedModel?: string | null }
 *   `expectedVendor` must be null whenever invocation or configured provider
 *   options could redirect the CLI to a different vendor (custom command,
 *   custom profiles, provider or endpoint overrides). `requestedModel` is
 *   included only when Parley explicitly passes a model selection.
 */

export const REQUIRED_CAPABILITY_KEYS = Object.freeze([
  'ask',
  'resume',
  'review',
  'worktreeEdit',
  'worktreeResume',
]);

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
  if (
    adapter.normalizeSessionId !== undefined &&
    typeof adapter.normalizeSessionId !== 'function'
  ) {
    throw new Error(`Provider "${adapter.id}" \`normalizeSessionId\` must be a function when provided.`);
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
  return adapter;
}
