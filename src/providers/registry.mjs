import {
  assertProviderAdapter,
  deriveContinuityContract,
  getValidatedDeclarations,
  normalizeConfiguredDefaults,
} from './base.mjs';

const VALID_AUTH_STATUSES = new Set(['authenticated', 'unauthenticated', 'unknown']);

function nonEmptyStringOrNull(value) {
  return typeof value === 'string' && value.trim().length > 0 ? value : null;
}

function stringOrNull(value) {
  return typeof value === 'string' ? value : null;
}

export class ProviderRegistry {
  #providers = new Map();
  #defaultProviderId = null;

  constructor(options = {}) {
    this.#defaultProviderId = options.defaultProvider ?? null;
  }

  register(adapter) {
    assertProviderAdapter(adapter);
    this.#providers.set(adapter.id, adapter);
    if (!this.#defaultProviderId) {
      this.#defaultProviderId = adapter.id;
    }
    return this;
  }

  get defaultProviderId() {
    return this.#defaultProviderId;
  }

  has(providerId) {
    return this.#providers.has(providerId);
  }

  get(providerId) {
    const resolvedId = providerId ?? this.#defaultProviderId;
    if (!resolvedId) {
      throw new Error('No provider specified and no default provider is registered.');
    }
    const adapter = this.#providers.get(resolvedId);
    if (!adapter) {
      const available = [...this.#providers.keys()];
      const list = available.length > 0 ? available.join(', ') : '(none)';
      throw new Error(`Unknown provider "${resolvedId}". Registered providers: ${list}.`);
    }
    return adapter;
  }

  list() {
    return [...this.#providers.values()];
  }

  async detectAll(options = {}) {
    const adapters = this.list();
    return Promise.all(
      adapters.map(async (adapter) => {
        const validated = getValidatedDeclarations(adapter);
        const declaredMeta = {
          id: adapter.id,
          displayName: adapter.displayName ?? adapter.id,
          defaultVendor: adapter.defaultVendor ?? null,
          isDefault: adapter.id === this.#defaultProviderId,
          capabilities: { ...(validated ? validated.capabilities : adapter.capabilities) },
          continuity: deriveContinuityContract(adapter),
          configuredDefaults: {
            ...(validated
              ? validated.configuredDefaults
              : normalizeConfiguredDefaults(adapter.configuredDefaults)),
          },
        };

        const failClosed = (error) => ({
          available: false,
          version: null,
          resolvedCommand: null,
          authStatus: 'unknown',
          authDetail: null,
          authHint: null,
          error,
          ...declaredMeta,
        });

        try {
          const detection = await adapter.detect(options);
          if (!detection || typeof detection !== 'object' || Array.isArray(detection)) {
            return failClosed(
              `Provider "${adapter.id}" detect() returned an invalid detection payload.`,
            );
          }
          if (typeof detection.available !== 'boolean') {
            return failClosed(
              `Provider "${adapter.id}" detect() returned a non-boolean \`available\` value.`,
            );
          }
          if (
            detection.authStatus !== undefined &&
            !VALID_AUTH_STATUSES.has(detection.authStatus)
          ) {
            return failClosed(
              `Provider "${adapter.id}" detect() returned an invalid \`authStatus\` value.`,
            );
          }

          const runtimeHealth = {
            available: detection.available,
            version: nonEmptyStringOrNull(detection.version),
            resolvedCommand: nonEmptyStringOrNull(detection.resolvedCommand),
            authStatus: detection.authStatus ?? 'unknown',
            authDetail: stringOrNull(detection.authDetail),
            authHint: stringOrNull(detection.authHint),
            error: stringOrNull(detection.error),
          };

          // Authoritative adapter metadata always wins over detect() runtime health.
          return {
            ...runtimeHealth,
            ...declaredMeta,
          };
        } catch (err) {
          return failClosed(err instanceof Error ? err.message : String(err));
        }
      }),
    );
  }
}
