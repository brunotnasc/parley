import { assertProviderAdapter } from './base.mjs';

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
        try {
          const detection = await adapter.detect(options);
          return {
            id: adapter.id,
            displayName: adapter.displayName ?? adapter.id,
            isDefault: adapter.id === this.#defaultProviderId,
            capabilities: { ...adapter.capabilities },
            authStatus: 'unknown',
            authDetail: null,
            authHint: null,
            ...detection,
            // Declared (validated) adapter metadata wins over anything detect() returns.
            defaultVendor: adapter.defaultVendor ?? null,
          };
        } catch (err) {
          return {
            id: adapter.id,
            displayName: adapter.displayName ?? adapter.id,
            defaultVendor: adapter.defaultVendor ?? null,
            isDefault: adapter.id === this.#defaultProviderId,
            capabilities: { ...adapter.capabilities },
            available: false,
            version: null,
            resolvedCommand: null,
            authStatus: 'unknown',
            authDetail: null,
            authHint: null,
            error: err instanceof Error ? err.message : String(err),
          };
        }
      }),
    );
  }
}
