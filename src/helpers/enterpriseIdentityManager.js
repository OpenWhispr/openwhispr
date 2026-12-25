const crypto = require("crypto");
const fs = require("fs");
const {
  CONFIG_REFRESH_MS,
  ENTERPRISE_TRANSCRIPTION_SCOPE,
  resolveManagedEnterpriseScope,
  validateManagedEnterpriseEnvelope,
  managedScopesForConfig,
} = require("./enterpriseManagedConfig.mjs");
const { AuthContextError } = require("./cloudApiRequest");
const { CLIENT_CAPABILITIES } = require("./policyRequestHeaders");

const CONFIG_CACHE_VERSION = 1;
const CREDENTIAL_REFRESH_WINDOW_MS = 60 * 1000;
const AZURE_SCOPE = "https://cognitiveservices.azure.com/.default";

function normalizeId(value) {
  return typeof value === "string" && value.trim() ? value.trim() : null;
}

function normalizeAuthHeaders(value, token) {
  const headers = {};
  if (value && typeof value === "object") {
    if (typeof value.Authorization === "string" && value.Authorization) {
      headers.Authorization = value.Authorization;
    }
    if (typeof value.Cookie === "string" && value.Cookie) headers.Cookie = value.Cookie;
  }
  if (!headers.Authorization && !headers.Cookie && token) {
    headers.Authorization = `Bearer ${token}`;
  }
  return headers;
}

function readCache(cachePath) {
  if (!fs.existsSync(cachePath)) return { version: CONFIG_CACHE_VERSION, entries: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(cachePath, "utf8"));
    return parsed?.version === CONFIG_CACHE_VERSION && Array.isArray(parsed.entries)
      ? parsed
      : { version: CONFIG_CACHE_VERSION, entries: [] };
  } catch {
    return { version: CONFIG_CACHE_VERSION, entries: [] };
  }
}

function credentialPrefix(cacheKey) {
  return cacheKey.split("\n", 2).join("\n");
}

function scopeKey(accountId, workspaceId) {
  return `${accountId}\n${workspaceId}`;
}

// Cache, config, relay and credential keys all start with the identity's cache
// key: API origin, credential hash, account, workspace.
function keyScope(key) {
  return typeof key === "string" ? key.split("\n", 4).slice(2).join("\n") : null;
}

function writeCache(cachePath, identity, config) {
  const envelope = readCache(cachePath);
  // A rotated or replaced credential never matches its old entries again.
  const prefix = credentialPrefix(identity.cacheKey);
  const entries = envelope.entries.filter((entry) => {
    if (typeof entry?.key !== "string" || entry.key === identity.cacheKey) return false;
    return (
      !entry.key.startsWith(`${identity.apiOrigin}\n`) || credentialPrefix(entry.key) === prefix
    );
  });
  entries.push({ key: identity.cacheKey, workspaceId: identity.workspaceId, config });
  fs.writeFileSync(cachePath, JSON.stringify({ version: CONFIG_CACHE_VERSION, entries }), {
    mode: 0o600,
  });
}

function cachedConfig(cachePath, identity) {
  const entry = readCache(cachePath).entries.find(
    (candidate) => candidate?.key === identity.cacheKey
  );
  return validateManagedEnterpriseEnvelope(entry?.config, identity.workspaceId);
}

function removeCachedEntries(cachePath, remove) {
  const envelope = readCache(cachePath);
  const entries = envelope.entries.filter((entry) => !remove(entry));
  if (entries.length === envelope.entries.length) return;
  try {
    fs.writeFileSync(cachePath, JSON.stringify({ version: CONFIG_CACHE_VERSION, entries }), {
      mode: 0o600,
    });
  } catch {
    // A read-only cache must never prevent fail-closed in-memory eviction.
  }
}

function isTransientConfigError(error) {
  return (
    error?.name === "AbortError" ||
    (!Number.isFinite(error?.status) && error?.code !== "MANAGED_CONFIG_INVALID") ||
    error?.status >= 500
  );
}

function isAuthorizationError(error) {
  return (
    [401, 403, 404].includes(error?.status) ||
    [
      "AUTH_EXPIRED",
      "ENTERPRISE_REQUIRED",
      "SSO_REQUIRED",
      "DIRECTORY_ASSIGNMENT_REQUIRED",
      "PROVIDER_NOT_ALLOWED",
      "PROVIDER_NOT_CONFIGURED",
      "POLICY_UNRESOLVABLE",
    ].includes(error?.code)
  );
}

function anthropicVersion(config) {
  return config.providers.find(
    (record) => record.provider === "anthropic" && record.mode !== "disabled"
  )?.version;
}

function requiresEnforcedManagedAccess(config) {
  return Boolean(
    config?.providers?.some(
      (record) =>
        record.mode !== "disabled" &&
        (record.mode === "managed_required" || !record.allowManualSetup)
    )
  );
}

// Enforcement the evicted config carried, so callers keep failing closed per
// scope and audio operation; an Enterprise-plan downgrade clears it.
function recordPriorEnforcement(error, prior) {
  const downgraded = error?.code === "ENTERPRISE_REQUIRED";
  const summary = managedScopesForConfig(prior);
  error.enforcementRequired = downgraded ? false : requiresEnforcedManagedAccess(prior);
  error.enforcedScopes = downgraded ? [] : summary.enforced;
  error.enforcedAudioOperations = downgraded ? [] : summary.enforcedAudioOperations;
}

function responseError(
  code,
  error,
  identity = null,
  enforcementRequired,
  enforcedScopes,
  enforcedAudioOperations
) {
  return {
    success: false,
    status: "error",
    accountId: identity?.accountId ?? null,
    workspaceId: identity?.workspaceId ?? null,
    authGeneration: identity?.authGeneration ?? null,
    code,
    error,
    ...(typeof enforcementRequired === "boolean" ? { enforcementRequired } : {}),
    ...(Array.isArray(enforcedScopes) ? { enforcedScopes } : {}),
    ...(Array.isArray(enforcedAudioOperations) ? { enforcedAudioOperations } : {}),
  };
}

function createEnterpriseIdentityManager({
  cachePath,
  getApiUrl,
  getAppVersion,
  proxyFetch,
  enterpriseFetch,
  tokenStore,
  logger,
  broadcast,
  createAwsWebIdentityProvider = (init) =>
    require("@aws-sdk/credential-providers").fromWebToken(init),
  now = Date.now,
  requestTimeoutMs = 10_000,
}) {
  const configs = new Map();
  const configRequests = new Map();
  const cloudCredentials = new Map();
  const cloudCredentialRequests = new Map();
  const relayControllers = new Map();
  // Keyed by account and workspace, so clearing one window's identity leaves
  // every other identity's requests running.
  const sessionControllers = new Map();
  let credentialEpoch = 0;

  function sessionSignalFor(scope) {
    let controller = sessionControllers.get(scope);
    if (!controller) {
      controller = new AbortController();
      sessionControllers.set(scope, controller);
    }
    return controller.signal;
  }

  function abortRelay(identity) {
    const scope = scopeKey(identity.accountId, identity.workspaceId);
    relayControllers.get(scope)?.abort();
    relayControllers.delete(scope);
  }

  function clearCloudCredentials(identity) {
    credentialEpoch += 1;
    const prefix = `${identity.cacheKey}\n`;
    for (const key of cloudCredentials.keys()) {
      if (key.startsWith(prefix)) cloudCredentials.delete(key);
    }
    for (const key of cloudCredentialRequests.keys()) {
      if (key.startsWith(prefix)) cloudCredentialRequests.delete(key);
    }
  }

  function evictIdentity(
    identity,
    code,
    enforcementRequired = false,
    enforcedScopes = [],
    enforcedAudioOperations = []
  ) {
    configs.delete(identity.cacheKey);
    configRequests.delete(identity.cacheKey);
    abortRelay(identity);
    clearCloudCredentials(identity);
    removeCachedEntries(cachePath, (entry) => entry?.key === identity.cacheKey);
    broadcast?.({
      accountId: identity.accountId,
      workspaceId: identity.workspaceId,
      authGeneration: identity.authGeneration,
      config: null,
      code,
      enforcementRequired,
      enforcedScopes,
      enforcedAudioOperations,
    });
  }

  function captureIdentity(request = {}) {
    const tokenState = tokenStore.getState();
    if (
      !Number.isSafeInteger(request.expectedAuthGeneration) ||
      request.expectedAuthGeneration < 0 ||
      request.expectedAuthGeneration !== tokenState.generation
    ) {
      throw new AuthContextError("Authentication changed before managed enterprise request");
    }
    const accountId = normalizeId(request.accountId);
    const workspaceId = normalizeId(request.workspaceId);
    if (!accountId || !workspaceId) {
      throw new AuthContextError(
        "An active workspace is required for managed enterprise AI",
        "MANAGED_WORKSPACE_REQUIRED"
      );
    }
    const apiUrl = getApiUrl()?.replace(/\/+$/, "");
    if (!apiUrl) throw new Error("OpenWhispr API URL not configured");
    const authHeaders = normalizeAuthHeaders(request.authHeaders, tokenState.token);
    if (!Object.keys(authHeaders).length) {
      throw new AuthContextError("Not authenticated", "AUTH_CONTEXT_UNVALIDATED");
    }
    const credentialHash = crypto
      .createHash("sha256")
      .update(
        JSON.stringify(Object.entries(authHeaders).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)))
      )
      .digest("hex");
    const apiOrigin = new URL(apiUrl).origin;
    const cacheKey = `${apiOrigin}\n${credentialHash}\n${accountId}\n${workspaceId}`;
    return {
      accountId,
      workspaceId,
      sessionSignal: sessionSignalFor(scopeKey(accountId, workspaceId)),
      apiUrl,
      apiOrigin,
      authHeaders,
      authGeneration: tokenState.generation,
      token: tokenState.token ?? null,
      cacheKey,
    };
  }

  function assertIdentityCurrent(identity) {
    identity.sessionSignal.throwIfAborted();
    const current = tokenStore.getState();
    if (
      current.generation !== identity.authGeneration ||
      (identity.token ? current.token !== identity.token : Boolean(current.token))
    ) {
      throw new AuthContextError("Authentication changed during managed enterprise request");
    }
  }

  function requestHeaders(identity, json = false) {
    return {
      ...identity.authHeaders,
      "x-openwhispr-version": getAppVersion(),
      // The server serves gateway and realtime records only to builds that advertise the audio client.
      "x-openwhispr-capabilities": CLIENT_CAPABILITIES,
      ...(json ? { "Content-Type": "application/json" } : {}),
    };
  }

  // The deadline covers the body as well as the headers: a server that sends
  // headers and then stalls would otherwise hang the shared config and
  // credential requests that every later caller joins.
  async function fetchWithTimeout(url, init, read, network, certificateBundles, identity) {
    const controller = new AbortController();
    const aborted = new Promise((_, reject) => {
      controller.signal.addEventListener("abort", () => reject(controller.signal.reason), {
        once: true,
      });
    });
    const timeout = setTimeout(() => controller.abort(), requestTimeoutMs);
    try {
      return await Promise.race([
        (network && enterpriseFetch
          ? enterpriseFetch(
              url,
              { ...init, signal: controller.signal },
              network,
              certificateBundles,
              { accountId: identity.accountId, workspaceId: identity.workspaceId }
            )
          : proxyFetch(url, { ...init, signal: controller.signal })
        ).then(read),
        aborted,
      ]);
    } finally {
      clearTimeout(timeout);
    }
  }

  async function readError(response, fallback) {
    try {
      const body = await response.json();
      return { message: body?.error || fallback, code: body?.code };
    } catch {
      return { message: fallback };
    }
  }

  async function fetchConfig(identity) {
    const url = `${identity.apiUrl}/api/workspaces/${encodeURIComponent(
      identity.workspaceId
    )}/enterprise-providers`;
    let responseError;
    const body = await fetchWithTimeout(
      url,
      { method: "GET", headers: requestHeaders(identity) },
      async (response) => {
        assertIdentityCurrent(identity);
        if (!response.ok) {
          responseError = Object.assign(
            new Error(`Managed enterprise API error: ${response.status}`),
            {
              code: response.status === 401 ? "AUTH_EXPIRED" : "MANAGED_CONFIG_FAILED",
              status: response.status,
            }
          );
          const detail = await readError(response, responseError.message);
          responseError.message = detail.message;
          responseError.code = detail.code || responseError.code;
          throw responseError;
        }
        try {
          return await response.json();
        } catch (cause) {
          const error = new Error("Managed enterprise configuration response is malformed", {
            cause,
          });
          error.code = "MANAGED_CONFIG_INVALID";
          throw error;
        }
      }
    ).catch((error) => {
      // A stalled error body must not turn a known authorization failure into a timeout.
      throw responseError || error;
    });
    assertIdentityCurrent(identity);
    const config = validateManagedEnterpriseEnvelope(body?.data, identity.workspaceId);
    if (!config) {
      const error = new Error("Managed enterprise configuration is malformed");
      error.code = "MANAGED_CONFIG_INVALID";
      throw error;
    }
    const previous = configs.get(identity.cacheKey)?.config;
    if (previous && previous.generation !== config.generation) clearCloudCredentials(identity);
    // Only disabling or removing Anthropic stops open relay streams; adding a
    // model or updating defaults lets already-accepted streams finish. Check
    // unconditionally so streams preserved across a routine token rotation stop too.
    if (anthropicVersion(config) == null) abortRelay(identity);
    configs.set(identity.cacheKey, { config, refreshedAt: now() });
    try {
      writeCache(cachePath, identity, config);
    } catch (error) {
      logger?.warn?.("Managed enterprise configuration cache write failed", {
        error: error?.message,
      });
    }
    broadcast?.({
      accountId: identity.accountId,
      workspaceId: identity.workspaceId,
      authGeneration: identity.authGeneration,
      config,
      code: null,
    });
    return { config, status: "network" };
  }

  async function resolveConfig(identity, forceRefresh = false) {
    const current = configs.get(identity.cacheKey);
    if (!forceRefresh && current && now() - current.refreshedAt < CONFIG_REFRESH_MS) {
      return { config: current.config, status: "current" };
    }
    if (configRequests.has(identity.cacheKey)) {
      return configRequests.get(identity.cacheKey);
    }
    const pending = fetchConfig(identity)
      .catch((error) => {
        assertIdentityCurrent(identity);
        if (isAuthorizationError(error) || error?.code === "MANAGED_CONFIG_INVALID") {
          const prior = configs.get(identity.cacheKey)?.config || cachedConfig(cachePath, identity);
          recordPriorEnforcement(error, prior);
          evictIdentity(
            identity,
            error.code || "MANAGED_CONFIG_FAILED",
            error.enforcementRequired,
            error.enforcedScopes,
            error.enforcedAudioOperations
          );
          throw error;
        }
        if (!isTransientConfigError(error)) throw error;
        const memory = configs.get(identity.cacheKey)?.config;
        const disk = memory || cachedConfig(cachePath, identity);
        if (disk) {
          configs.set(identity.cacheKey, { config: disk, refreshedAt: 0 });
          return { config: disk, status: "cached" };
        }
        throw error;
      })
      .finally(() => {
        if (configRequests.get(identity.cacheKey) === pending) {
          configRequests.delete(identity.cacheKey);
        }
      });
    configRequests.set(identity.cacheKey, pending);
    return pending;
  }

  async function getConfig(request) {
    let identity;
    try {
      identity = captureIdentity(request);
      const resolved = await resolveConfig(identity, Boolean(request.forceRefresh));
      return {
        success: true,
        status: resolved.status,
        accountId: identity.accountId,
        workspaceId: identity.workspaceId,
        authGeneration: identity.authGeneration,
        config: resolved.config,
      };
    } catch (error) {
      return responseError(
        error.code || "MANAGED_CONFIG_FAILED",
        error.message,
        identity,
        error.enforcementRequired,
        error.enforcedScopes,
        error.enforcedAudioOperations
      );
    }
  }

  async function fetchAssertion(identity, provider, inferenceScope) {
    const url = `${identity.apiUrl}/api/workspaces/${encodeURIComponent(
      identity.workspaceId
    )}/enterprise-providers/${provider}/assertion`;
    let responseError;
    const body = await fetchWithTimeout(
      url,
      {
        method: "POST",
        headers: requestHeaders(identity, true),
        body: JSON.stringify(inferenceScope ? { inferenceScope } : {}),
      },
      async (response) => {
        assertIdentityCurrent(identity);
        if (!response.ok) {
          responseError = Object.assign(
            new Error(`Managed identity API error: ${response.status}`),
            {
              code: response.status === 401 ? "AUTH_EXPIRED" : "IDENTITY_EXCHANGE_FAILED",
              status: response.status,
            }
          );
          const detail = await readError(response, responseError.message);
          responseError.message = detail.message;
          responseError.code = detail.code || responseError.code;
          throw responseError;
        }
        return response.json();
      }
    ).catch((cause) => {
      const error = responseError || cause;
      if (isAuthorizationError(error)) {
        const prior = configs.get(identity.cacheKey)?.config || cachedConfig(cachePath, identity);
        recordPriorEnforcement(error, prior);
        evictIdentity(
          identity,
          error.code,
          error.enforcementRequired,
          error.enforcedScopes,
          error.enforcedAudioOperations
        );
      }
      throw error;
    });
    if (typeof body?.data?.assertion !== "string") {
      throw Object.assign(new Error("Managed identity assertion is malformed"), {
        code: "IDENTITY_EXCHANGE_FAILED",
      });
    }
    return body.data.assertion;
  }

  function credentialKey(identity, generation, provider, version) {
    return `${identity.cacheKey}\n${generation}\n${provider}\n${version}`;
  }

  function usableCredential(entry) {
    return entry && entry.expiresAt - now() > CREDENTIAL_REFRESH_WINDOW_MS;
  }

  async function dedupeCredential(key, create) {
    const cached = cloudCredentials.get(key);
    if (usableCredential(cached)) return cached.value;
    if (cloudCredentialRequests.has(key)) return cloudCredentialRequests.get(key);
    const epoch = credentialEpoch;
    const pending = create()
      .then((entry) => {
        if (epoch !== credentialEpoch) {
          throw Object.assign(
            new Error("Managed enterprise configuration changed. Retry the request."),
            { code: "MANAGED_CONFIG_CHANGED" }
          );
        }
        cloudCredentials.set(key, entry);
        return entry.value;
      })
      .finally(() => {
        if (cloudCredentialRequests.get(key) === pending) cloudCredentialRequests.delete(key);
      });
    cloudCredentialRequests.set(key, pending);
    return pending;
  }

  // The relay refused the Anthropic record as stale, removed or no longer
  // allowed. Removed/disallowed records stop open streams immediately, while a
  // version bump (e.g., an admin adding a model) refetches without cutting
  // already-accepted streams. The envelope is never emptied here: other
  // providers stay authorized, and a confirmed access loss evicts with prior
  // enforcement intact.
  function refreshChangedConfig(identity, { abortOpenStreams = true } = {}) {
    if (abortOpenStreams) abortRelay(identity);
    const current = configs.get(identity.cacheKey);
    if (current) current.refreshedAt = 0;
    resolveConfig(identity, true).catch(() => {});
  }

  function createAnthropicRelay(identity, resolution) {
    const baseURL = `${identity.apiUrl}/api/workspaces/${encodeURIComponent(identity.workspaceId)}/enterprise-providers/anthropic`;
    const scope = scopeKey(identity.accountId, identity.workspaceId);
    let controller = relayControllers.get(scope);
    if (!controller) {
      controller = new AbortController();
      relayControllers.set(scope, controller);
    }
    const identitySignal = AbortSignal.any([controller.signal, identity.sessionSignal]);
    return {
      baseURL,
      signal: identitySignal,
      send: async (body, requestSignal) => {
        assertIdentityCurrent(identity);
        // Single replies carry their scope deadline. Streams reset their idle timer on progress.
        const signal = requestSignal
          ? AbortSignal.any([identitySignal, requestSignal])
          : identitySignal;
        signal.throwIfAborted();
        const live = configs.get(identity.cacheKey)?.config;
        if (live && anthropicVersion(live) !== resolution.record.version)
          throw Object.assign(
            new Error("Managed enterprise configuration changed. Retry the request."),
            { code: "MANAGED_CONFIG_CHANGED" }
          );
        if (!resolution.record.config.allowedModels.includes(body.model))
          throw Object.assign(new Error("Model is not allowed by workspace policy"), {
            code: "MODEL_NOT_ALLOWED",
          });
        const response = await proxyFetch(`${baseURL}/messages`, {
          method: "POST",
          redirect: "error",
          headers: requestHeaders(identity, true),
          body: JSON.stringify({
            ...body,
            configVersion: resolution.record.version,
            inferenceScope: resolution.inferenceScope,
          }),
          signal,
        });
        signal.throwIfAborted();
        if (response.ok) return response;
        // A record the workspace changed, removed or no longer allows refetches
        // the envelope; concurrent refusals share that one request. Any other
        // refusal affects this call only.
        const refusal = await response.json().catch(() => null);
        signal.throwIfAborted();
        const code = refusal?.code ?? refusal?.error?.type;
        if (
          (response.status === 404 && code === "PROVIDER_NOT_CONFIGURED") ||
          (response.status === 403 && code === "PROVIDER_NOT_ALLOWED")
        ) {
          refreshChangedConfig(identity, { abortOpenStreams: true });
        } else if (response.status === 409 && code === "MANAGED_CONFIG_CHANGED") {
          refreshChangedConfig(identity, { abortOpenStreams: false });
        }
        throw Object.assign(new Error("The workspace Anthropic request was declined."), {
          status: response.status,
          code,
        });
      },
    };
  }

  function managedProviderFunctions(identity, resolution) {
    const record = resolution.record;
    if (record.provider === "anthropic")
      return { anthropicRelay: createAnthropicRelay(identity, resolution) };
    const tokenScope =
      resolution.operation === "realtime"
        ? (record.config.realtime?.tokenScope ??
          (record.config.realtime?.protocol === "openai-transcription-ga"
            ? "https://ai.azure.com/.default"
            : AZURE_SCOPE))
        : AZURE_SCOPE;
    // The audio network profile governs transcription traffic only; text scopes keep the default path.
    const audioNetwork =
      resolution.inferenceScope === ENTERPRISE_TRANSCRIPTION_SCOPE
        ? record.config.network
        : undefined;
    const key = `${credentialKey(identity, resolution.generation, record.provider, record.version)}\n${tokenScope}${audioNetwork ? "\naudio-network" : ""}`;
    if (record.provider === "openai-compatible") return {};
    if (record.provider === "bedrock") {
      return {
        credentialProvider: () =>
          dedupeCredential(key, async () => {
            const assertion = await fetchAssertion(identity, "bedrock", resolution.inferenceScope);
            const credentials = await createAwsWebIdentityProvider({
              roleArn: record.config.roleArn,
              roleSessionName: `openwhispr-${identity.workspaceId.slice(0, 8)}`,
              webIdentityToken: assertion,
              durationSeconds: 900,
              clientConfig: { region: record.config.region },
            })();
            assertIdentityCurrent(identity);
            if (
              !credentials?.accessKeyId ||
              !credentials.secretAccessKey ||
              !credentials.sessionToken ||
              !credentials.expiration
            ) {
              throw Object.assign(new Error("AWS did not return temporary credentials"), {
                code: "IDENTITY_EXCHANGE_FAILED",
              });
            }
            return {
              value: {
                accessKeyId: credentials.accessKeyId,
                secretAccessKey: credentials.secretAccessKey,
                sessionToken: credentials.sessionToken,
                expiration: credentials.expiration,
              },
              expiresAt: credentials.expiration.getTime(),
            };
          }),
      };
    }

    return {
      tokenProvider: () =>
        dedupeCredential(key, async () => {
          const assertion = await fetchAssertion(identity, "azure", resolution.inferenceScope);
          const tokenUrl = `https://login.microsoftonline.com/${encodeURIComponent(
            record.config.tenantId
          )}/oauth2/v2.0/token`;
          const body = new URLSearchParams({
            client_id: record.config.clientId,
            grant_type: "client_credentials",
            scope: tokenScope,
            client_assertion_type: "urn:ietf:params:oauth:client-assertion-type:jwt-bearer",
            client_assertion: assertion,
          });
          const token = await fetchWithTimeout(
            tokenUrl,
            {
              method: "POST",
              headers: { "Content-Type": "application/x-www-form-urlencoded" },
              body: body.toString(),
            },
            async (response) => {
              if (!response.ok) {
                const detail = await readError(
                  response,
                  `Microsoft identity error: ${response.status}`
                );
                throw Object.assign(new Error(detail.message), {
                  code: "IDENTITY_EXCHANGE_FAILED",
                });
              }
              return response.json();
            },
            audioNetwork,
            resolution.certificateBundles,
            identity
          );
          assertIdentityCurrent(identity);
          if (typeof token?.access_token !== "string" || !Number.isFinite(token?.expires_in)) {
            throw Object.assign(new Error("Microsoft identity response is malformed"), {
              code: "IDENTITY_EXCHANGE_FAILED",
            });
          }
          return {
            value: token.access_token,
            expiresAt: now() + token.expires_in * 1000,
          };
        }),
    };
  }

  async function resolveProvider(request) {
    const identity = captureIdentity(request);
    const { config } = await resolveConfig(identity);
    assertIdentityCurrent(identity);
    const resolution = resolveManagedEnterpriseScope(
      config,
      request.inferenceScope,
      request.setupMode,
      request.operation
    );
    if (resolution.kind === "error") {
      throw Object.assign(new Error(resolution.message), {
        code: resolution.code,
        messageKey: resolution.messageKey,
      });
    }
    if (resolution.kind === "manual") return { managed: false, identity, config };
    return {
      managed: true,
      identity,
      provider: resolution.provider,
      mode: resolution.mode,
      allowManualSetup: resolution.allowManualSetup,
      model: resolution.model,
      config: resolution.record.config,
      certificateBundles: config.certificateBundles,
      version: resolution.record.version,
      generation: config.generation,
      ...managedProviderFunctions(identity, {
        ...resolution,
        generation: config.generation,
        inferenceScope: request.inferenceScope,
        operation: request.operation,
        certificateBundles: config.certificateBundles,
      }),
    };
  }

  // Without `keep` everything goes (sign-out, reset). On a routine token
  // rotation (`preserveActiveStreams: true`), cached configs/credentials clear
  // so subsequent requests re-fetch, while already-running relay streams stay
  // alive. With `keep`, a window moving to `keep` ends every other identity and
  // leaves that one's requests and cache in place.
  function clear({ keep, preserveActiveStreams = false } = {}) {
    const keepAccountId = normalizeId(keep?.accountId);
    const keepWorkspaceId = normalizeId(keep?.workspaceId);
    const kept = keepAccountId && keepWorkspaceId ? scopeKey(keepAccountId, keepWorkspaceId) : null;
    const leaving = (key) => !kept || keyScope(key) !== kept;
    if (!preserveActiveStreams) {
      for (const [scope, controller] of sessionControllers) {
        if (scope === kept) continue;
        controller.abort();
        sessionControllers.delete(scope);
      }
      for (const [scope, controller] of relayControllers) {
        if (scope === kept) continue;
        controller.abort();
        relayControllers.delete(scope);
      }
    }
    for (const entries of [configs, configRequests, cloudCredentials, cloudCredentialRequests]) {
      for (const key of entries.keys()) if (leaving(key)) entries.delete(key);
    }
    if (kept) {
      removeCachedEntries(cachePath, (entry) => leaving(entry?.key));
      return;
    }
    credentialEpoch += 1;
    try {
      fs.unlinkSync(cachePath);
    } catch (error) {
      if (error?.code !== "ENOENT") logger?.warn?.("Managed enterprise cache removal failed");
    }
  }

  return { getConfig, resolveProvider, clear };
}

module.exports = { createEnterpriseIdentityManager, CONFIG_REFRESH_MS };
