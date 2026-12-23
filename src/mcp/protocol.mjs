export const JSONRPC_VERSION = '2.0';

export const JSONRPC_ERRORS = Object.freeze({
  PARSE_ERROR: -32700,
  INVALID_REQUEST: -32600,
  METHOD_NOT_FOUND: -32601,
  INVALID_PARAMS: -32602,
  INTERNAL_ERROR: -32603,
  UNSUPPORTED_PROTOCOL_VERSION: -32022,
});

export const MODERN_PROTOCOL_VERSIONS = Object.freeze(['2026-07-28']);

export const LEGACY_PROTOCOL_VERSIONS = Object.freeze([
  '2025-11-25',
  '2025-06-18',
  '2025-03-26',
  '2024-11-05',
]);

export const SUPPORTED_PROTOCOL_VERSIONS = Object.freeze([
  ...MODERN_PROTOCOL_VERSIONS,
  ...LEGACY_PROTOCOL_VERSIONS,
]);

export const DEFAULT_PROTOCOL_VERSION = '2025-11-25';

export const MCP_META_KEYS = Object.freeze({
  PROTOCOL_VERSION: 'io.modelcontextprotocol/protocolVersion',
  SERVER_INFO: 'io.modelcontextprotocol/serverInfo',
  CLIENT_INFO: 'io.modelcontextprotocol/clientInfo',
  CLIENT_CAPABILITIES: 'io.modelcontextprotocol/clientCapabilities',
  LOG_LEVEL: 'io.modelcontextprotocol/logLevel',
  SUBSCRIPTION_ID: 'io.modelcontextprotocol/subscriptionId',
});

const MODERN_REQUEST_META_KEYS = new Set([
  MCP_META_KEYS.PROTOCOL_VERSION,
  MCP_META_KEYS.CLIENT_CAPABILITIES,
  MCP_META_KEYS.CLIENT_INFO,
  MCP_META_KEYS.LOG_LEVEL,
]);

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function createSuccessResponse(id, result) {
  return {
    jsonrpc: JSONRPC_VERSION,
    id,
    result,
  };
}

export function createErrorResponse(id, code, message, data, { omitId = false } = {}) {
  const error = { code, message };
  if (data !== undefined) {
    error.data = data;
  }
  const response = {
    jsonrpc: JSONRPC_VERSION,
    error,
  };
  if (!omitId) {
    response.id = id ?? null;
  }
  return response;
}

function matchesSchemaType(val, schemaType) {
  const types = Array.isArray(schemaType) ? schemaType : [schemaType];
  const matches = types.some((t) => {
    if (t === 'null') return val === null;
    if (t === 'array') return Array.isArray(val);
    if (t === 'integer') return typeof val === 'number' && Number.isInteger(val);
    if (t === 'number') return typeof val === 'number' && Number.isFinite(val);
    if (t === 'object') return val !== null && typeof val === 'object' && !Array.isArray(val);
    return typeof val === t;
  });
  return { matches, types };
}

function validateScalarConstraints(label, val, schema, errors) {
  if (schema.type) {
    const { matches, types } = matchesSchemaType(val, schema.type);
    if (!matches) {
      errors.push(`${label} must be of type ${types.join(' | ')}`);
      return false;
    }
  }
  if (Array.isArray(schema.enum) && !schema.enum.includes(val)) {
    errors.push(
      `${label} must be one of: ${schema.enum.map((v) => JSON.stringify(v)).join(', ')}`,
    );
  }
  if (typeof val === 'string' && typeof schema.minLength === 'number' && val.length < schema.minLength) {
    errors.push(`${label} must be at least ${schema.minLength} characters`);
  }
  if (typeof val === 'number') {
    if (typeof schema.minimum === 'number' && val < schema.minimum) {
      errors.push(`${label} must be >= ${schema.minimum}`);
    }
    if (typeof schema.maximum === 'number' && val > schema.maximum) {
      errors.push(`${label} must be <= ${schema.maximum}`);
    }
  }
  return true;
}

/**
 * Validates MCP tool arguments against a JSON Schema subset (object, required,
 * additionalProperties, types, enum, min/max, minLength, array minItems/maxItems/items).
 */
export function validateToolArguments(schema, args) {
  if (!schema || typeof schema !== 'object') return [];
  const value = args === undefined ? {} : args;
  const errors = [];

  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return ['arguments must be a JSON object'];
  }

  const properties = schema.properties ?? {};
  const required = Array.isArray(schema.required) ? schema.required : [];

  for (const reqKey of required) {
    if (!Object.hasOwn(value, reqKey) || value[reqKey] === undefined || value[reqKey] === null) {
      errors.push(`missing required parameter "${reqKey}"`);
    }
  }

  if (schema.additionalProperties === false) {
    for (const key of Object.keys(value)) {
      if (!Object.hasOwn(properties, key)) {
        errors.push(`unexpected parameter "${key}"`);
      }
    }
  }

  for (const [key, propSchema] of Object.entries(properties)) {
    if (!Object.hasOwn(value, key) || value[key] === undefined) continue;
    const val = value[key];

    if (!validateScalarConstraints(`parameter "${key}"`, val, propSchema, errors)) {
      continue;
    }

    if (Array.isArray(val)) {
      let lengthValid = true;
      if (typeof propSchema.minItems === 'number' && val.length < propSchema.minItems) {
        errors.push(`parameter "${key}" must have at least ${propSchema.minItems} items`);
        lengthValid = false;
      }
      if (typeof propSchema.maxItems === 'number' && val.length > propSchema.maxItems) {
        errors.push(`parameter "${key}" must have at most ${propSchema.maxItems} items`);
        lengthValid = false;
      }
      if (lengthValid && propSchema.items && typeof propSchema.items === 'object') {
        for (let idx = 0; idx < val.length; idx += 1) {
          validateScalarConstraints(`parameter "${key}[${idx}]"`, val[idx], propSchema.items, errors);
        }
      }
    }
  }

  return errors;
}

/**
 * Pure Node.js stdio JSON-RPC 2.0 / MCP protocol server.
 * Supports standard MCP newline-delimited JSON framing and auto-detects
 * Content-Length framing if a client uses LSP-style headers.
 */
export class McpStdioServer {
  #input;
  #output;
  #serverInfo;
  #instructions;
  #cacheTtlMs;
  #cacheScope;
  #tools = new Map();
  #activeRequests = new Map();
  #subscriptionClosers = new Set();
  #connectionEra = null;
  #shutdownDrainMs;
  #shutdownTimer = null;
  #onLog;
  #onClose;
  #buffer = Buffer.alloc(0);
  #useContentLength = false;
  #started = false;
  #inputEnded = false;
  #inFlight = 0;
  #closed = false;

  constructor({
    input = process.stdin,
    output = process.stdout,
    serverInfo = { name: 'parley', version: '0.1.0' },
    instructions = null,
    cacheTtlMs = 0,
    cacheScope = 'private',
    shutdownDrainMs = 250,
    tools = [],
    onLog = () => {},
    onClose = () => {},
  } = {}) {
    this.#input = input;
    this.#output = output;
    this.#serverInfo = serverInfo;
    this.#instructions = instructions;
    this.#cacheTtlMs = cacheTtlMs;
    this.#cacheScope = cacheScope;
    this.#shutdownDrainMs = shutdownDrainMs;
    this.#onLog = onLog;
    this.#onClose = onClose;

    for (const tool of tools) {
      this.registerTool(tool);
    }
  }

  registerTool(tool) {
    if (!tool?.name || typeof tool.handler !== 'function') {
      throw new Error('MCP tool definition requires `name` and `handler`.');
    }
    this.#tools.set(tool.name, tool);
    return this;
  }

  start() {
    if (this.#started) return this;
    this.#started = true;

    this.#input.on('data', (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
      this.#buffer = Buffer.concat([this.#buffer, buf]);
      this.#drainBuffer();
    });

    this.#input.on('end', () => {
      if (this.#buffer.length > 0) {
        const trailing = this.#buffer.toString('utf8').trim();
        this.#buffer = Buffer.alloc(0);
        if (trailing) {
          this.#handleRawPayload(trailing);
        }
      }
      this.#inputEnded = true;
      for (const closeSub of this.#subscriptionClosers) {
        closeSub(true);
      }
      this.#subscriptionClosers.clear();
      if (this.#inFlight > 0 && !this.#closed && this.#shutdownTimer === null) {
        this.#shutdownTimer = setTimeout(() => {
          this.#shutdownTimer = null;
          for (const active of this.#activeRequests.values()) {
            if (!active.isResolved()) {
              active.controller.abort('Stdio shutdown drain timeout');
            }
          }
        }, Math.max(0, this.#shutdownDrainMs));
        this.#shutdownTimer.unref();
      }
      this.#maybeFinalizeClose();
    });

    this.#input.on('error', (err) => {
      this.#onLog(`stdin error: ${err.message}`);
    });

    this.#output.on('error', (err) => {
      this.#closed = true;
      this.#onLog(`stdout error: ${err.message}`);
    });

    return this;
  }

  #maybeFinalizeClose() {
    if (this.#closed) return;
    if (this.#inputEnded && this.#inFlight === 0) {
      if (this.#shutdownTimer) {
        clearTimeout(this.#shutdownTimer);
        this.#shutdownTimer = null;
      }
      this.#closed = true;
      this.#onClose();
    }
  }

  #drainBuffer() {
    while (this.#buffer.length > 0) {
      // Skip leading CR/LF whitespace between messages.
      let trimStart = 0;
      while (
        trimStart < this.#buffer.length &&
        (this.#buffer[trimStart] === 0x0d || this.#buffer[trimStart] === 0x0a)
      ) {
        trimStart += 1;
      }
      if (trimStart > 0) {
        this.#buffer = this.#buffer.subarray(trimStart);
      }
      if (this.#buffer.length === 0) return;

      // Detect LSP-style Content-Length framing if present.
      const prefix = this.#buffer.subarray(0, Math.min(this.#buffer.length, 32)).toString('ascii');
      if (/^content-length\s*:/i.test(prefix)) {
        const headerEnd = this.#buffer.indexOf('\r\n\r\n');
        const altHeaderEnd = headerEnd === -1 ? this.#buffer.indexOf('\n\n') : -1;
        const delimiterLen = headerEnd !== -1 ? 4 : altHeaderEnd !== -1 ? 2 : 0;
        const splitIdx = headerEnd !== -1 ? headerEnd : altHeaderEnd;
        if (splitIdx === -1) return; // Wait for full header block.

        const headerText = this.#buffer.subarray(0, splitIdx).toString('ascii');
        const lenMatch = headerText.match(/content-length\s*:\s*(\d+)/i);
        if (!lenMatch) {
          this.#buffer = this.#buffer.subarray(splitIdx + delimiterLen);
          this.#send(
            createErrorResponse(null, JSONRPC_ERRORS.PARSE_ERROR, 'Invalid Content-Length header', undefined, {
              omitId: this.#connectionEra === 'modern',
            }),
          );
          continue;
        }
        const bodyLen = Number.parseInt(lenMatch[1], 10);
        const totalLen = splitIdx + delimiterLen + bodyLen;
        if (this.#buffer.length < totalLen) return; // Wait for full body.

        this.#useContentLength = true;
        const body = this.#buffer.subarray(splitIdx + delimiterLen, totalLen).toString('utf8');
        this.#buffer = this.#buffer.subarray(totalLen);
        this.#handleRawPayload(body);
        continue;
      }

      // Standard MCP stdio newline-delimited JSON framing.
      const newlineIdx = this.#buffer.indexOf(0x0a);
      if (newlineIdx === -1) return; // Wait for complete line.

      const line = this.#buffer.subarray(0, newlineIdx).toString('utf8').replace(/\r$/, '').trim();
      this.#buffer = this.#buffer.subarray(newlineIdx + 1);
      if (line.length > 0) {
        this.#handleRawPayload(line);
      }
    }
  }

  #send(message) {
    if (this.#closed) return;
    const json = JSON.stringify(message);
    if (this.#useContentLength) {
      const byteLength = Buffer.byteLength(json, 'utf8');
      this.#output.write(`Content-Length: ${byteLength}\r\n\r\n${json}`, 'utf8');
    } else {
      this.#output.write(`${json}\n`, 'utf8');
    }
  }

  #handleRawPayload(payload) {
    let message;
    try {
      message = JSON.parse(payload);
    } catch (err) {
      this.#send(
        createErrorResponse(null, JSONRPC_ERRORS.PARSE_ERROR, `Invalid JSON: ${err.message}`, undefined, {
          omitId: this.#connectionEra === 'modern',
        }),
      );
      return;
    }

    if (Array.isArray(message)) {
      const hasModernMetaInBatch = message.some(
        (item) =>
          isPlainObject(item) &&
          isPlainObject(item.params) &&
          isPlainObject(item.params._meta) &&
          Object.keys(item.params._meta).some((k) => MODERN_REQUEST_META_KEYS.has(k)),
      );
      if (this.#connectionEra === 'modern' || message.length === 0 || hasModernMetaInBatch) {
        const omitId = this.#connectionEra === 'modern' || hasModernMetaInBatch;
        this.#send(
          createErrorResponse(
            null,
            JSONRPC_ERRORS.INVALID_REQUEST,
            'JSON-RPC batching is not supported',
            undefined,
            { omitId },
          ),
        );
        return;
      }

      this.#inFlight += 1;
      Promise.all(message.map((item) => this.#executeEnvelope(item)))
        .then(async (envelopes) => {
          const nonNull = [];
          const suppressedPromises = [];
          for (const { response, reqKey, controller, disarm, runSuppressed } of envelopes) {
            disarm();
            if (reqKey && this.#activeRequests.get(reqKey)?.controller === controller) {
              this.#activeRequests.delete(reqKey);
            }
            if (controller?.signal.aborted || response === null) {
              suppressedPromises.push(runSuppressed());
            } else {
              nonNull.push(response);
            }
          }
          if (nonNull.length > 0) {
            this.#send(nonNull);
          }
          if (suppressedPromises.length > 0) {
            await Promise.allSettled(suppressedPromises);
          }
        })
        .finally(() => {
          this.#inFlight -= 1;
          this.#maybeFinalizeClose();
        });
      return;
    }

    this.#inFlight += 1;
    this.#executeEnvelope(message)
      .then(async ({ response, reqKey, controller, disarm, runSuppressed }) => {
        disarm();
        if (reqKey && this.#activeRequests.get(reqKey)?.controller === controller) {
          this.#activeRequests.delete(reqKey);
        }
        if (controller?.signal.aborted || response === null) {
          await runSuppressed();
          return;
        }
        this.#send(response);
      })
      .finally(() => {
        this.#inFlight -= 1;
        this.#maybeFinalizeClose();
      });
  }

  #getRequestKey(id) {
    if (typeof id === 'string' || typeof id === 'number') {
      return `${typeof id}:${id}`;
    }
    return null;
  }

  async #executeEnvelope(message) {
    const noop = () => {};
    const noopAsync = async () => {};
    const bare = (response) => ({
      response,
      reqKey: null,
      controller: null,
      disarm: noop,
      runSuppressed: noopAsync,
    });

    if (!isPlainObject(message)) {
      return bare(
        createErrorResponse(null, JSONRPC_ERRORS.INVALID_REQUEST, 'Request must be an object', undefined, {
          omitId: this.#connectionEra === 'modern',
        }),
      );
    }

    const hasId = Object.prototype.hasOwnProperty.call(message, 'id') && message.id !== undefined;
    const id = hasId ? message.id : null;
    const rawMeta =
      isPlainObject(message.params) && isPlainObject(message.params._meta) ? message.params._meta : null;
    const looksModern =
      this.#connectionEra === 'modern' ||
      Boolean(rawMeta && Object.keys(rawMeta).some((k) => MODERN_REQUEST_META_KEYS.has(k)));
    const isValidRequestId =
      typeof id === 'string' || (typeof id === 'number' && Number.isInteger(id));

    if (
      message.jsonrpc !== JSONRPC_VERSION ||
      typeof message.method !== 'string' ||
      message.method.length === 0
    ) {
      const validEchoId = hasId && isValidRequestId;
      return bare(
        createErrorResponse(
          validEchoId ? id : null,
          JSONRPC_ERRORS.INVALID_REQUEST,
          'Invalid JSON-RPC 2.0 message',
          undefined,
          { omitId: !validEchoId && looksModern },
        ),
      );
    }

    const { method, params } = message;

    // Notifications (no id) do not receive responses.
    if (!hasId) {
      if (method === 'notifications/cancelled' && isPlainObject(params)) {
        const reqKey = this.#getRequestKey(params.requestId);
        if (reqKey) {
          const active = this.#activeRequests.get(reqKey);
          if (active) {
            active.controller.abort(params.reason ?? 'Cancelled by client');
          }
        }
      }
      return bare(null);
    }

    if (!isValidRequestId) {
      return bare(
        createErrorResponse(
          null,
          JSONRPC_ERRORS.INVALID_REQUEST,
          'MCP request id must be a string or integer',
          undefined,
          { omitId: looksModern },
        ),
      );
    }

    if (params !== undefined && !isPlainObject(params)) {
      return bare(
        createErrorResponse(
          id,
          JSONRPC_ERRORS.INVALID_PARAMS,
          'Request params must be a JSON object',
        ),
      );
    }

    // Resolve and lock protocol era synchronously before any `await` so pipelined requests observe it.
    const meta = rawMeta;
    const hasMetaVersion = Boolean(
      meta && Object.prototype.hasOwnProperty.call(meta, MCP_META_KEYS.PROTOCOL_VERSION),
    );
    const hasModernMetaKeys = Boolean(
      meta && Object.keys(meta).some((k) => MODERN_REQUEST_META_KEYS.has(k)),
    );

    let isModern = false;
    if (hasModernMetaKeys) {
      if (!hasMetaVersion) {
        return bare(
          createErrorResponse(
            id,
            JSONRPC_ERRORS.INVALID_PARAMS,
            `_meta["${MCP_META_KEYS.PROTOCOL_VERSION}"] is required on 2026-07-28 requests`,
          ),
        );
      }
      const requestedVersion = meta[MCP_META_KEYS.PROTOCOL_VERSION];
      if (typeof requestedVersion !== 'string' || requestedVersion.trim().length === 0) {
        return bare(
          createErrorResponse(
            id,
            JSONRPC_ERRORS.INVALID_PARAMS,
            `_meta["${MCP_META_KEYS.PROTOCOL_VERSION}"] must be a non-empty string`,
          ),
        );
      }
      if (this.#connectionEra === 'legacy') {
        return bare(
          createErrorResponse(
            id,
            JSONRPC_ERRORS.UNSUPPORTED_PROTOCOL_VERSION,
            'Unsupported protocol version: connection initialized in legacy mode',
            { supported: [...LEGACY_PROTOCOL_VERSIONS], requested: requestedVersion },
          ),
        );
      }
      if (!MODERN_PROTOCOL_VERSIONS.includes(requestedVersion)) {
        return bare(
          createErrorResponse(
            id,
            JSONRPC_ERRORS.UNSUPPORTED_PROTOCOL_VERSION,
            `Unsupported protocol version: ${requestedVersion}`,
            { supported: [...MODERN_PROTOCOL_VERSIONS], requested: requestedVersion },
          ),
        );
      }
      if (method === 'initialize') {
        return bare(
          createErrorResponse(
            id,
            JSONRPC_ERRORS.UNSUPPORTED_PROTOCOL_VERSION,
            'Unsupported protocol version: initialize handshake is not used in 2026-07-28',
            { supported: [...MODERN_PROTOCOL_VERSIONS], requested: requestedVersion },
          ),
        );
      }
      if (!isPlainObject(meta[MCP_META_KEYS.CLIENT_CAPABILITIES])) {
        return bare(
          createErrorResponse(
            id,
            JSONRPC_ERRORS.INVALID_PARAMS,
            `_meta["${MCP_META_KEYS.CLIENT_CAPABILITIES}"] must be a JSON object`,
          ),
        );
      }
      if (
        Object.prototype.hasOwnProperty.call(meta, MCP_META_KEYS.CLIENT_INFO) &&
        !isPlainObject(meta[MCP_META_KEYS.CLIENT_INFO])
      ) {
        return bare(
          createErrorResponse(
            id,
            JSONRPC_ERRORS.INVALID_PARAMS,
            `_meta["${MCP_META_KEYS.CLIENT_INFO}"] must be a JSON object`,
          ),
        );
      }
      this.#connectionEra = 'modern';
      isModern = true;
    } else if (method === 'initialize') {
      if (this.#connectionEra === 'modern') {
        const requestedLegacy =
          typeof params?.protocolVersion === 'string' ? params.protocolVersion : 'legacy';
        return bare(
          createErrorResponse(
            id,
            JSONRPC_ERRORS.UNSUPPORTED_PROTOCOL_VERSION,
            'Unsupported protocol version: connection is serving 2026-07-28; initialize handshake is not accepted',
            {
              supported: [...MODERN_PROTOCOL_VERSIONS],
              requested: requestedLegacy,
            },
          ),
        );
      }
      this.#connectionEra = 'legacy';
      isModern = false;
    } else if (method === 'server/discover') {
      if (this.#connectionEra === 'legacy') {
        return bare(
          createErrorResponse(
            id,
            JSONRPC_ERRORS.METHOD_NOT_FOUND,
            'Method not found: server/discover',
          ),
        );
      }
      return bare(
        createErrorResponse(
          id,
          JSONRPC_ERRORS.INVALID_PARAMS,
          `server/discover requires params._meta["${MCP_META_KEYS.PROTOCOL_VERSION}"]`,
        ),
      );
    } else if (this.#connectionEra === 'modern') {
      return bare(
        createErrorResponse(
          id,
          JSONRPC_ERRORS.INVALID_PARAMS,
          `Modern 2026-07-28 requests require params._meta["${MCP_META_KEYS.PROTOCOL_VERSION}"]`,
        ),
      );
    } else if (this.#connectionEra === null && method !== 'ping') {
      return bare(
        createErrorResponse(
          id,
          JSONRPC_ERRORS.INVALID_PARAMS,
          `Connection not initialized: send "initialize" or include 2026-07-28 params._meta["${MCP_META_KEYS.PROTOCOL_VERSION}"]`,
        ),
      );
    }

    const controller = new AbortController();
    const onSuppressed = [];
    let armed = true;
    let resolved = false;
    let suppressedPromise = null;
    const runSuppressed = () => {
      if (!suppressedPromise) {
        suppressedPromise =
          onSuppressed.length === 0
            ? Promise.resolve()
            : Promise.allSettled(
                onSuppressed.map((fn) => Promise.resolve().then(() => fn())),
              );
      }
      return suppressedPromise;
    };
    const onAbort = () => {
      if (armed) {
        void runSuppressed();
      }
    };
    controller.signal.addEventListener('abort', onAbort, { once: true });
    const disarm = () => {
      armed = false;
      controller.signal.removeEventListener('abort', onAbort);
    };

    const reqKey = this.#getRequestKey(id);
    if (reqKey) {
      this.#activeRequests.set(reqKey, { controller, isResolved: () => resolved });
    }

    const finish = (response) => {
      resolved = true;
      return { response, reqKey, controller, disarm, runSuppressed };
    };

    try {
      switch (method) {
        case 'server/discover': {
          const result = {
            resultType: 'complete',
            supportedVersions: [...MODERN_PROTOCOL_VERSIONS],
            capabilities: {
              tools: { listChanged: false },
            },
            _meta: {
              [MCP_META_KEYS.SERVER_INFO]: this.#serverInfo,
            },
            ttlMs: this.#cacheTtlMs,
            cacheScope: this.#cacheScope,
          };
          if (this.#instructions) {
            result.instructions = this.#instructions;
          }
          return finish(createSuccessResponse(id, result));
        }

        case 'initialize': {
          const requestedVersion = params?.protocolVersion;
          const negotiatedVersion = LEGACY_PROTOCOL_VERSIONS.includes(requestedVersion)
            ? requestedVersion
            : DEFAULT_PROTOCOL_VERSION;
          const result = {
            protocolVersion: negotiatedVersion,
            capabilities: {
              tools: { listChanged: false },
            },
            serverInfo: this.#serverInfo,
          };
          if (this.#instructions) {
            result.instructions = this.#instructions;
          }
          return finish(createSuccessResponse(id, result));
        }

        case 'ping':
          if (isModern) {
            return finish(
              createErrorResponse(id, JSONRPC_ERRORS.METHOD_NOT_FOUND, 'Method not found: ping'),
            );
          }
          return finish(createSuccessResponse(id, {}));

        case 'subscriptions/listen': {
          if (!isModern) {
            return finish(
              createErrorResponse(
                id,
                JSONRPC_ERRORS.METHOD_NOT_FOUND,
                'Method not found: subscriptions/listen',
              ),
            );
          }
          if (!isPlainObject(params?.notifications)) {
            return finish(
              createErrorResponse(
                id,
                JSONRPC_ERRORS.INVALID_PARAMS,
                'subscriptions/listen requires a `notifications` object',
              ),
            );
          }
          const notifFilter = params.notifications;
          for (const boolKey of [
            'toolsListChanged',
            'promptsListChanged',
            'resourcesListChanged',
          ]) {
            if (
              notifFilter[boolKey] !== undefined &&
              typeof notifFilter[boolKey] !== 'boolean'
            ) {
              return finish(
                createErrorResponse(
                  id,
                  JSONRPC_ERRORS.INVALID_PARAMS,
                  `subscriptions/listen \`notifications.${boolKey}\` must be a boolean`,
                ),
              );
            }
          }
          if (
            notifFilter.resourceSubscriptions !== undefined &&
            (!Array.isArray(notifFilter.resourceSubscriptions) ||
              !notifFilter.resourceSubscriptions.every((uri) => typeof uri === 'string'))
          ) {
            return finish(
              createErrorResponse(
                id,
                JSONRPC_ERRORS.INVALID_PARAMS,
                'subscriptions/listen `notifications.resourceSubscriptions` must be an array of strings',
              ),
            );
          }

          this.#send({
            jsonrpc: JSONRPC_VERSION,
            method: 'notifications/subscriptions/acknowledged',
            params: {
              _meta: {
                [MCP_META_KEYS.SUBSCRIPTION_ID]: id,
              },
              notifications: {},
            },
          });

          let terminatedByEof = false;
          if (!this.#inputEnded && !controller.signal.aborted) {
            await new Promise((resolve) => {
              let settled = false;
              const done = (fromEof = false) => {
                if (settled) return;
                settled = true;
                terminatedByEof = fromEof === true;
                this.#subscriptionClosers.delete(done);
                controller.signal.removeEventListener('abort', done);
                resolve();
              };
              this.#subscriptionClosers.add(done);
              controller.signal.addEventListener('abort', () => done(false), { once: true });
            });
          } else if (this.#inputEnded && !controller.signal.aborted) {
            terminatedByEof = true;
          }

          if (controller.signal.aborted) {
            return finish(null);
          }

          if (terminatedByEof) {
            this.#send({
              jsonrpc: JSONRPC_VERSION,
              method: 'notifications/cancelled',
              params: {
                requestId: id,
                reason: 'Server shutting down',
              },
            });
          }

          return finish(
            createSuccessResponse(id, {
              resultType: 'complete',
              _meta: {
                [MCP_META_KEYS.SUBSCRIPTION_ID]: id,
                [MCP_META_KEYS.SERVER_INFO]: this.#serverInfo,
              },
            }),
          );
        }

        case 'tools/list': {
          const tools = [...this.#tools.values()].map((tool) => {
            const descriptor = {
              name: tool.name,
              description: tool.description,
              inputSchema: tool.inputSchema ?? { type: 'object', properties: {} },
            };
            if (tool.annotations) {
              descriptor.annotations = tool.annotations;
            }
            return descriptor;
          });
          if (isModern) {
            return finish(
              createSuccessResponse(id, {
                resultType: 'complete',
                tools,
                _meta: {
                  [MCP_META_KEYS.SERVER_INFO]: this.#serverInfo,
                },
                ttlMs: this.#cacheTtlMs,
                cacheScope: this.#cacheScope,
              }),
            );
          }
          return finish(createSuccessResponse(id, { tools }));
        }

        case 'tools/call': {
          const toolName = params?.name;
          const hasArgs =
            params !== undefined &&
            Object.prototype.hasOwnProperty.call(params, 'arguments') &&
            params.arguments !== undefined;
          if (hasArgs && !isPlainObject(params.arguments)) {
            return finish(
              createErrorResponse(
                id,
                JSONRPC_ERRORS.INVALID_PARAMS,
                'tools/call `arguments` must be a JSON object',
              ),
            );
          }
          const toolArgs = hasArgs ? params.arguments : {};
          if (!toolName || typeof toolName !== 'string') {
            return finish(
              createErrorResponse(
                id,
                JSONRPC_ERRORS.INVALID_PARAMS,
                'tools/call requires a string `name` parameter',
              ),
            );
          }

          const tool = this.#tools.get(toolName);
          if (!tool) {
            return finish(
              createErrorResponse(id, JSONRPC_ERRORS.INVALID_PARAMS, `Unknown tool: ${toolName}`),
            );
          }

          const validationErrors = [
            ...validateToolArguments(tool.inputSchema, toolArgs),
            ...(typeof tool.validateArgs === 'function' ? tool.validateArgs(toolArgs) : []),
          ];
          if (validationErrors.length > 0) {
            const msg = `Invalid arguments for "${toolName}": ${validationErrors.join('; ')}`;
            if (isModern) {
              return finish(
                createSuccessResponse(id, {
                  resultType: 'complete',
                  content: [
                    {
                      type: 'text',
                      text: JSON.stringify({ status: 'error', error: msg }),
                    },
                  ],
                  isError: true,
                  _meta: {
                    [MCP_META_KEYS.SERVER_INFO]: this.#serverInfo,
                  },
                }),
              );
            }
            return finish(createErrorResponse(id, JSONRPC_ERRORS.INVALID_PARAMS, msg));
          }

          try {
            const handlerOutput = await tool.handler(toolArgs, {
              signal: controller.signal,
              requestId: id,
              isModern,
              onResponseSuppressed: (fn) => {
                if (typeof fn === 'function') {
                  onSuppressed.push(fn);
                }
              },
            });
            if (controller.signal.aborted) {
              return finish(null);
            }
            const toolResult =
              handlerOutput &&
              typeof handlerOutput === 'object' &&
              Array.isArray(handlerOutput.content)
                ? handlerOutput
                : {
                    content: [
                      {
                        type: 'text',
                        text:
                          typeof handlerOutput === 'string'
                            ? handlerOutput
                            : JSON.stringify(handlerOutput),
                      },
                    ],
                    isError: false,
                  };
            if (isModern) {
              return finish(
                createSuccessResponse(id, {
                  resultType: 'complete',
                  ...toolResult,
                  _meta: {
                    ...(isPlainObject(toolResult._meta) ? toolResult._meta : {}),
                    [MCP_META_KEYS.SERVER_INFO]: this.#serverInfo,
                  },
                }),
              );
            }
            return finish(createSuccessResponse(id, toolResult));
          } catch (toolErr) {
            if (controller.signal.aborted) {
              return finish(null);
            }
            const errMessage = toolErr instanceof Error ? toolErr.message : String(toolErr);
            const errorResult = {
              content: [
                {
                  type: 'text',
                  text: JSON.stringify({ status: 'error', error: errMessage }),
                },
              ],
              isError: true,
            };
            if (isModern) {
              return finish(
                createSuccessResponse(id, {
                  resultType: 'complete',
                  ...errorResult,
                  _meta: {
                    [MCP_META_KEYS.SERVER_INFO]: this.#serverInfo,
                  },
                }),
              );
            }
            return finish(createSuccessResponse(id, errorResult));
          }
        }

        default:
          return finish(
            createErrorResponse(id, JSONRPC_ERRORS.METHOD_NOT_FOUND, `Method not found: ${method}`),
          );
      }
    } catch (err) {
      if (controller.signal.aborted) {
        return finish(null);
      }
      const errMessage = err instanceof Error ? err.message : String(err);
      this.#onLog(`Internal error handling ${method}: ${errMessage}`);
      return finish(createErrorResponse(id, JSONRPC_ERRORS.INTERNAL_ERROR, errMessage));
    }
  }
}
