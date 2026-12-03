const { runAbortableOperation } = require("./enterpriseProviderErrors");
const { requiresEnterpriseTransport } = require("./enterpriseAudioTransport");

const createEnterpriseAudioConfigChangedError = () =>
  Object.assign(new Error("Enterprise audio configuration changed"), {
    code: "MANAGED_CONFIG_CHANGED",
    messageKey: "common.managedConfigUnavailable",
  });

// Mirrors the server's per-scope enforcement: a text-only or optional audio
// workspace must never pull a personal meeting onto the enterprise route.
// Every caller gates meetings, hence the realtime default: a required record
// enforces realtime only when it configures it (resolveManagedEnterpriseScope).
function enforcesEnterpriseTranscription(snapshot, operation = "realtime") {
  const reported = snapshot?.enforcedAudioOperations;
  return Boolean(
    (snapshot?.enforcedScopes?.includes("transcription") &&
      // Reports without operation info predate the split and enforce both.
      (!Array.isArray(reported) || reported.includes(operation))) ||
    snapshot?.config?.providers?.some(
      (record) =>
        record.mode !== "disabled" &&
        (record.mode === "managed_required" || !record.allowManualSetup) &&
        (record.config.transcription || record.config.batch || record.config.realtime) &&
        (operation === "batch" || record.config.realtime !== undefined)
    )
  );
}

function canonicalJson(value) {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(",")}]`;
  if (value && typeof value === "object") {
    const keys = Object.keys(value)
      .filter((key) => value[key] !== undefined)
      .sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(",")}}`;
  }
  return JSON.stringify(value);
}

function isAudioProviderRecord(record) {
  return Boolean(
    record &&
    (record.provider === "azure" ||
      record.provider === "openai-compatible" ||
      record.config?.transcription ||
      record.config?.batch ||
      record.config?.realtime ||
      record.config?.network)
  );
}

function normalizeCertificateBundles(bundles) {
  if (!Array.isArray(bundles)) return [];
  return [...bundles]
    .sort((a, b) => String(a?.id ?? "").localeCompare(String(b?.id ?? "")))
    .map((bundle) => ({ id: bundle?.id ?? null, pem: bundle?.pem ?? null }));
}

function enterpriseAudioBindingSignature(snapshot) {
  if (!snapshot) return null;
  const providers = Array.isArray(snapshot.config?.providers)
    ? snapshot.config.providers
        .filter(isAudioProviderRecord)
        .sort((a, b) => String(a?.provider ?? "").localeCompare(String(b?.provider ?? "")))
        .map((record) => ({
          provider: record.provider,
          version: record.version,
          mode: record.mode,
          allowManualSetup: record.allowManualSetup,
          config: record.config,
        }))
    : [];
  return canonicalJson({
    hasConfig: Boolean(snapshot.config),
    enforcedBatch: enforcesEnterpriseTranscription(snapshot, "batch"),
    enforcedRealtime: enforcesEnterpriseTranscription(snapshot, "realtime"),
    enforcedTranscriptionScope: Boolean(snapshot.enforcedScopes?.includes("transcription")),
    enforcedAudioOperations: Array.isArray(snapshot.enforcedAudioOperations)
      ? [...snapshot.enforcedAudioOperations].sort()
      : null,
    providers,
    certificateBundles: normalizeCertificateBundles(snapshot.config?.certificateBundles),
    azureEndpointContract: snapshot.config?.azureEndpointContract ?? null,
    supportedClouds: snapshot.config?.supportedClouds ?? null,
  });
}

// Compares only audio-relevant provider, policy, certificate, and network
// settings so unrelated text-provider changes (e.g. removing Anthropic) do not
// retire active enterprise audio meetings.
function enterpriseAudioBindingChanged(previous, next) {
  return enterpriseAudioBindingSignature(previous) !== enterpriseAudioBindingSignature(next);
}

// routing: "bound" needs the current binding, "load" fetches a missing one for an
// explicit managed request, and "personal" keeps requests without a managed
// context local unless the binding is known to enforce enterprise transcription.
function createEnterpriseAudioRequestResolver({
  getIdentity,
  getBinding,
  setBinding,
  getAuthHeaders,
  getWorkspaces,
  getConfig,
  getScopeRevision = () => 0,
}) {
  return async (event, context, routing = "bound") => {
    if (routing === "personal" && !enforcesEnterpriseTranscription(getBinding())) return null;
    const resolveMissing = routing === "load";
    const identity = getIdentity();
    const scopeRevision = getScopeRevision();
    const authChanged = () =>
      Object.assign(new Error("Enterprise audio identity changed"), {
        code: "AUTH_CONTEXT_CHANGED",
        messageKey: "common.managedConfigUnavailable",
      });
    const assertIdentity = () => {
      const current = getIdentity();
      if (
        current.accountId !== identity.accountId ||
        current.authGeneration !== identity.authGeneration ||
        current.signedIn !== identity.signedIn ||
        getScopeRevision() !== scopeRevision
      )
        throw authChanged();
    };
    if (!identity.signedIn && !context && resolveMissing) return null;
    if (
      !identity.accountId ||
      (context &&
        (context.accountId !== identity.accountId ||
          context.authGeneration !== identity.authGeneration))
    )
      throw authChanged();
    const authHeaders = await getAuthHeaders(event);
    assertIdentity();
    let binding = getBinding();
    if (!binding && resolveMissing) {
      const workspaces = await getWorkspaces(authHeaders);
      assertIdentity();
      if (!context?.workspaceId && workspaces.length === 0) return null;
      if (!workspaces.some((workspace) => workspace.id === context?.workspaceId))
        throw authChanged();
      const snapshot = await getConfig({
        accountId: identity.accountId,
        workspaceId: context.workspaceId,
        expectedAuthGeneration: identity.authGeneration,
        authHeaders,
      });
      assertIdentity();
      if (!snapshot.success || !snapshot.config) throw createEnterpriseAudioConfigChangedError();
      binding = { ...snapshot, generation: snapshot.config.generation };
      setBinding(binding);
    }
    if (
      !binding ||
      binding.accountId !== identity.accountId ||
      binding.authGeneration !== identity.authGeneration ||
      (context &&
        (context.workspaceId !== binding.workspaceId ||
          (context.generation !== undefined && context.generation !== binding.generation)))
    )
      throw authChanged();
    return {
      accountId: binding.accountId,
      workspaceId: binding.workspaceId,
      expectedAuthGeneration: binding.authGeneration,
      authHeaders,
      setupMode: context?.setupMode ?? "auto",
    };
  };
}

function createEnterpriseAudioRuntime({
  resolveProvider,
  transport,
  credentials,
  systemFetch,
  getRetirementSignal = () => null,
}) {
  async function resolve(request, operation = "batch") {
    const resolved = await resolveProvider({
      ...request,
      inferenceScope: "transcription",
      operation,
    });
    if (!resolved.managed) return null;
    const retirement = getRetirementSignal();
    const credentialGeneration = credentials.generation;
    const { config, provider } = resolved;
    const section =
      operation === "realtime"
        ? config.realtime
        : provider === "azure"
          ? config.transcription
          : config.batch;
    if (!section)
      throw Object.assign(new Error("Enterprise audio operation is unavailable"), {
        code: "MANAGED_OPERATION_UNAVAILABLE",
        messageKey: "enterprise.audio.operationUnavailable",
      });
    const network = config.network ?? {};
    const bundle = network.caBundleId
      ? resolved.certificateBundles?.find((entry) => entry.id === network.caBundleId)
      : null;
    if (network.caBundleId && !bundle)
      throw Object.assign(new Error("Enterprise certificate bundle is unavailable"), {
        code: "MANAGED_CA_UNAVAILABLE",
        messageKey: "enterprise.audio.certificateUnavailable",
      });
    let endpoint = section.endpoint;
    if (provider === "azure") {
      if (operation === "batch") {
        const { buildManagedAzureTranscriptionUrl } = await import("../utils/urlUtils.ts");
        endpoint = buildManagedAzureTranscriptionUrl(
          config.endpoint,
          section.defaultDeployment,
          config.apiVersion
        );
      } else {
        const url = new URL(config.endpoint);
        url.protocol = "wss:";
        url.pathname =
          section.protocol === "openai-transcription-ga"
            ? "/openai/v1/realtime"
            : "/openai/realtime";
        url.searchParams.set("intent", "transcription");
        if (section.protocol !== "openai-transcription-ga")
          url.searchParams.set("api-version", section.apiVersion);
        endpoint = url.href;
      }
    }
    if (!endpoint) throw new Error("Enterprise audio endpoint is unavailable");
    // Existing Azure batch workspaces keep Electron's proxy, PAC and auth negotiation.
    const systemNetwork =
      Boolean(systemFetch) &&
      provider === "azure" &&
      operation === "batch" &&
      !requiresEnterpriseTransport(network);
    const resolvedConfigJson = canonicalJson(config);
    const resolvedCertPem = network.caBundleId ? (bundle?.pem ?? null) : null;
    async function assertCurrent() {
      retirement?.throwIfAborted();
      if (credentials.generation !== credentialGeneration)
        throw createEnterpriseAudioConfigChangedError();
      const current = await resolveProvider({
        ...request,
        inferenceScope: "transcription",
        operation,
      });
      retirement?.throwIfAborted();
      const currentCertPem = network.caBundleId
        ? (current.certificateBundles?.find((entry) => entry.id === network.caBundleId)?.pem ??
          null)
        : null;
      if (
        credentials.generation !== credentialGeneration ||
        !current.managed ||
        current.provider !== provider ||
        current.version !== resolved.version ||
        currentCertPem !== resolvedCertPem ||
        canonicalJson(current.config) !== resolvedConfigJson
      )
        throw createEnterpriseAudioConfigChangedError();
      return current;
    }
    const readCredential = (slot) =>
      credentials.read(resolved.identity.accountId, resolved.identity.workspaceId, slot);
    async function headers() {
      const current = await assertCurrent();
      const secret =
        provider === "azure"
          ? await current.tokenProvider()
          : await credentials.read(
              current.identity.accountId,
              current.identity.workspaceId,
              section.authentication.credentialSlot
            );
      await assertCurrent();
      if (credentials.generation !== credentialGeneration)
        throw createEnterpriseAudioConfigChangedError();
      return provider === "azure" || section.authentication.type === "bearer"
        ? { Authorization: `Bearer ${secret}` }
        : { "api-key": secret };
    }
    return {
      provider,
      operation,
      endpoint,
      model: section.defaultDeployment,
      network,
      section,
      generation: resolved.generation,
      providerVersion: resolved.version,
      credentialGeneration,
      signal: retirement,
      protocol: section.protocol,
      systemNetwork,
      async request(init) {
        const signal = AbortSignal.any([retirement, init.signal].filter(Boolean));
        const auth = await runAbortableOperation(headers, signal);
        const response = await runAbortableOperation(
          () =>
            systemNetwork
              ? systemFetch(endpoint, { ...init, signal, headers: { ...init.headers, ...auth } })
              : transport.request(endpoint, {
                  ...init,
                  signal,
                  headers: { ...init.headers, ...auth },
                  network,
                  readCredential,
                  caPem: bundle?.pem,
                }),
          signal
        );
        await runAbortableOperation(assertCurrent, signal);
        return response;
      },
      async createSocket(signal) {
        signal = AbortSignal.any([retirement, signal].filter(Boolean));
        return transport.createSocket(endpoint, {
          headers: await runAbortableOperation(headers, signal),
          network,
          readCredential,
          caPem: bundle?.pem,
          signal,
        });
      },
      assertCurrent,
    };
  }
  return { resolve };
}

module.exports = {
  createEnterpriseAudioRuntime,
  createEnterpriseAudioRequestResolver,
  createEnterpriseAudioConfigChangedError,
  enforcesEnterpriseTranscription,
  enterpriseAudioBindingChanged,
};
