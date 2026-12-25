const crypto = require("crypto");

// Policy requests fence cookie- or bearer-based identities (hashed headers),
// which captureAuthFence's token-only capture cannot represent — so the fence
// logic stays local here, but the error taxonomy is shared.
const { AuthContextError } = require("./cloudApiRequest");
const { isValidPolicyShape } = require("./policyValidation");
const {
  WORKSPACE_REMOVAL_CAPABILITY,
  withPolicyRequestHeaders,
} = require("./policyRequestHeaders");
const {
  readWorkspacePolicyCache,
  readAccountPolicyCache,
  writeWorkspacePolicyCache,
} = require("./workspacePolicyCache");

function unresolvablePolicyError(message) {
  return Object.assign(new Error(message), { code: "POLICY_UNRESOLVABLE" });
}

function normalizeAccountId(value) {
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

function validTimestamp(value) {
  return typeof value === "string" && Number.isFinite(Date.parse(value));
}

function validatePolicyData(value) {
  if (!value || typeof value !== "object" || typeof value.managed !== "boolean") return false;
  if (value.managed) {
    return isValidPolicyShape(value.policy) && validTimestamp(value.policyUpdatedAt);
  }
  return (
    (value.policy === null || value.policy === undefined || isValidPolicyShape(value.policy)) &&
    value.policyUpdatedAt == null
  );
}

function createWorkspacePolicyManager({
  cachePath,
  getApiUrl,
  getAppVersion,
  proxyFetch,
  tokenStore,
  getValidatedAccountId = () => null,
  broadcast,
  onWorkspaceRemoval = () => {},
  logger,
  requestTimeoutMs = 10_000,
  successfulRefreshMs = 5 * 60 * 1000,
  // An unmanaged verdict restricts nothing, so it is read again less often. A
  // caller the server refused still asks at once (`refresh`).
  unmanagedRefreshMs = 3 * successfulRefreshMs,
  minimumAttemptIntervalMs = 5_000,
  now = Date.now,
}) {
  const snapshots = new Map();
  const lookedUp = new Map();
  const inFlight = new Map();
  const pendingRefreshes = new Map();
  const successfulRefreshes = new Map();
  const lastAttempts = new Map();
  const managedPolicyRequired = new Set();
  let revision = 0;

  function captureIdentity(request = {}) {
    const tokenState = tokenStore.getState();
    if (
      !Number.isSafeInteger(request.expectedAuthGeneration) ||
      request.expectedAuthGeneration < 0
    ) {
      throw new AuthContextError(
        "Authenticated policy request has no validated credential generation",
        "AUTH_CONTEXT_UNVALIDATED"
      );
    }
    if (request.expectedAuthGeneration !== tokenState.generation) {
      throw new AuthContextError("Authentication context changed before policy request");
    }
    const apiUrl = getApiUrl();
    if (!apiUrl) throw new Error("OpenWhispr API URL not configured");
    const authHeaders = normalizeAuthHeaders(request.authHeaders, tokenState?.token);
    if (!Object.keys(authHeaders).length) {
      throw new AuthContextError(
        "Authenticated policy request has no credential",
        "AUTH_CONTEXT_UNVALIDATED"
      );
    }
    const apiOrigin = new URL(apiUrl).origin;
    const accountId = normalizeAccountId(request.accountId);
    const credentialMaterial = JSON.stringify(
      Object.entries(authHeaders).sort(([left], [right]) =>
        left < right ? -1 : left > right ? 1 : 0
      )
    );
    const credentialHash = crypto.createHash("sha256").update(credentialMaterial).digest("hex");
    return {
      accountId,
      apiUrl: apiUrl.replace(/\/+$/, ""),
      apiOrigin,
      credentialHash,
      authHeaders,
      token: tokenState?.token ?? null,
      authGeneration: tokenState.generation,
    };
  }

  function assertIdentityCurrent(identity) {
    const current = tokenStore.getState();
    if (
      current?.generation !== identity.authGeneration ||
      (identity.token ? current?.token !== identity.token : Boolean(current?.token))
    ) {
      throw new AuthContextError("Authentication context changed during policy request");
    }
  }

  function identityKey(identity) {
    return `${identity.apiOrigin}\n${identity.credentialHash}`;
  }

  // Request account ids are labels (a renderer names them, and one can lag a
  // new bearer), so only this bearer's validated binding can vouch for one.
  function isValidatedAccount(identity) {
    return (
      identity.accountId !== null &&
      identity.authHeaders.Authorization === `Bearer ${identity.token}` &&
      identity.accountId === getValidatedAccountId()
    );
  }

  function cacheIdentity(identity) {
    return {
      apiOrigin: identity.apiOrigin,
      credentialHash: identity.credentialHash,
      accountId: identity.accountId,
      ...(isValidatedAccount(identity) && { accountValidated: true }),
    };
  }

  // A rotated credential has no entry of its own yet, and inherits its
  // account's last validated verdict rather than losing it.
  function rawCachedData(identity) {
    const cached = readWorkspacePolicyCache(cachePath, cacheIdentity(identity));
    if (validatePolicyData(cached)) return cached;
    if (!isValidatedAccount(identity)) return null;
    const inherited = readAccountPolicyCache(cachePath, identity);
    return validatePolicyData(inherited) ? inherited : null;
  }

  function cachedData(identity) {
    const cached = rawCachedData(identity);
    return cached?.managed === false && cached.requiresManagedPolicy === true ? null : cached;
  }

  function requiresManagedPolicy(identity) {
    if (managedPolicyRequired.has(identityKey(identity))) return true;
    const cached = rawCachedData(identity);
    if (cached?.managed === false && cached.requiresManagedPolicy === true) return true;
    return (
      readAccountPolicyCache(cachePath, identity)?.requiresManagedPolicy === true &&
      (!isValidatedAccount(identity) || !cached || cached.endpointSupported === false)
    );
  }

  // Whether the account's last validated verdict requires managed policy. A
  // failed lookup carries it, so a credential that can't inherit it yet (a rotated
  // token before its binding) still fails closed. It never grants anything,
  // so a renderer's account label is enough to read it by.
  function accountWasManaged(accountId) {
    const apiUrl = getApiUrl();
    if (!accountId || !URL.canParse(apiUrl)) return false;
    const cached = readAccountPolicyCache(cachePath, {
      apiOrigin: new URL(apiUrl).origin,
      accountId,
    });
    return cached?.managed === true || cached?.requiresManagedPolicy === true;
  }

  function reportRemoval(identity, removal) {
    if (typeof removal?.workspaceId !== "string" || !validTimestamp(removal.removedAt)) return;
    const key = identityKey(identity);
    const account = isValidatedAccount(identity) && readAccountPolicyCache(cachePath, identity);
    const verdicts = lookedUp.has(key)
      ? [snapshots.get(key)?.data, !lookedUp.get(key) && account]
      : [readWorkspacePolicyCache(cachePath, cacheIdentity(identity)), account];
    const managedBy = verdicts.flatMap((verdict) =>
      verdict?.managed && Array.isArray(verdict.managedBy) ? verdict.managedBy : []
    );
    if (!managedBy.includes(removal.workspaceId)) return;
    const recorded = onWorkspaceRemoval({
      accountId: identity.accountId,
      workspaceId: removal.workspaceId,
      removedAt: removal.removedAt,
    });
    if (recorded === false) throw new Error("Could not record the workspace removal");
  }

  function listedRemovals(data) {
    const managing = data.managed && Array.isArray(data.managedBy) ? data.managedBy : [];
    return Array.isArray(data.workspaceRemovals)
      ? data.workspaceRemovals.filter((removal) => !managing.includes(removal?.workspaceId))
      : [];
  }

  function saveVerdict(identity, data) {
    try {
      if (isValidatedAccount(identity)) {
        for (const removal of listedRemovals(data)) reportRemoval(identity, removal);
      }
      writeWorkspacePolicyCache(cachePath, cacheIdentity(identity), data);
      return true;
    } catch (error) {
      logger?.error?.("Policy verdict not saved", error);
      return false;
    }
  }

  function scheduleRefresh(key, request, delayMs) {
    const pending = pendingRefreshes.get(key);
    if (pending) {
      if (!normalizeAccountId(pending.request.accountId) && normalizeAccountId(request.accountId)) {
        pending.request = request;
      }
      return;
    }
    const entry = { request, timer: null };
    const delay = Math.max(0, delayMs);
    entry.timer = setTimeout(() => {
      pendingRefreshes.delete(key);
      const token = tokenStore.getState()?.token;
      const authHeaders = normalizeAuthHeaders(entry.request.authHeaders, token);
      const accountId =
        normalizeAccountId(entry.request.accountId) ??
        (token && authHeaders.Authorization === `Bearer ${token}`
          ? normalizeAccountId(getValidatedAccountId())
          : null);
      void getPolicy({ ...entry.request, ...(accountId && { accountId }) });
    }, delay);
    entry.timer.unref?.();
    pendingRefreshes.set(key, entry);
  }

  function clearScheduledRefresh(key) {
    const pending = pendingRefreshes.get(key);
    if (!pending) return;
    clearTimeout(pending.timer);
    pendingRefreshes.delete(key);
  }

  function errorSnapshot(identity, code, error, httpStatus) {
    const current = snapshots.get(identityKey(identity));
    return {
      success: false,
      status: "error",
      revision: current?.revision ?? revision,
      accountId: identity.accountId,
      authGeneration: identity.authGeneration,
      managed: accountWasManaged(identity.accountId),
      code,
      error,
      httpStatus,
    };
  }

  function markManagedPolicyRequired(identity, message) {
    const key = identityKey(identity);
    const current = snapshots.get(key);
    const cached = rawCachedData(identity);
    if (current?.data.managed || cached?.managed) return;

    const wasRequired = requiresManagedPolicy(identity);
    managedPolicyRequired.add(key);
    if (!wasRequired) {
      try {
        // A first-ever unresolvable verdict has nothing cached to mark, so seed
        // an unmanaged entry; without it a restart fails open on 404/501.
        writeWorkspacePolicyCache(cachePath, cacheIdentity(identity), {
          ...(cached ?? { managed: false, policy: null, policyUpdatedAt: null }),
          requiresManagedPolicy: true,
        });
      } catch (error) {
        logger?.error?.("Policy fail-closed marker write failed", error);
      }
      broadcast?.(errorSnapshot(identity, "POLICY_UNRESOLVABLE", message));
    }
  }

  function publicSnapshot(identity, data, status, snapshotRevision) {
    if (
      !data.managed &&
      accountWasManaged(identity.accountId) &&
      (data.endpointSupported === false || !isValidatedAccount(identity))
    )
      return errorSnapshot(
        identity,
        requiresManagedPolicy(identity) ? "POLICY_UNRESOLVABLE" : "POLICY_UNAVAILABLE",
        "Organization policy was previously required"
      );
    // A policy can arrive before its bearer is bound. Its first validated
    // read must promote the verdict (and replace older restrictive evidence)
    // in the account cache. An unmanaged one waits for a pending refresh, which
    // still needs that evidence to recognize a removal, unless it lists removals
    // itself: saving is what reports those.
    if (data.endpointSupported !== false && isValidatedAccount(identity)) {
      const key = identityKey(identity);
      if (
        !data.managed &&
        accountWasManaged(identity.accountId) &&
        (!pendingRefreshes.has(key) || listedRemovals(data).length > 0)
      ) {
        saveVerdict(identity, data);
      } else if (data.managed && lookedUp.get(key) === false) {
        if (saveVerdict(identity, data)) lookedUp.set(key, true);
      }
    }
    return {
      success: true,
      status,
      revision: snapshotRevision,
      accountId: identity.accountId,
      authGeneration: identity.authGeneration,
      managed: data.managed,
      policy: data.policy ?? null,
      policyUpdatedAt: data.policyUpdatedAt ?? null,
      endpointSupported: data.endpointSupported !== false,
    };
  }

  function accept(identity, data, status) {
    const key = identityKey(identity);
    let current = snapshots.get(key);
    if (!current) {
      const cached = cachedData(identity);
      if (cached) {
        current = { data: cached, revision };
        snapshots.set(key, current);
      }
    }
    if (
      current?.data.managed &&
      data.managed &&
      validTimestamp(current.data.policyUpdatedAt) &&
      validTimestamp(data.policyUpdatedAt) &&
      Date.parse(data.policyUpdatedAt) < Date.parse(current.data.policyUpdatedAt)
    ) {
      // Preserve any newly-joined workspace IDs so a later removal from them is still heard.
      const incoming = Array.isArray(data.managedBy) ? data.managedBy : [];
      const existing = Array.isArray(current.data.managedBy) ? current.data.managedBy : [];
      const merged = [...new Set([...existing, ...incoming])];
      if (merged.length > existing.length) {
        current = { ...current, data: { ...current.data, managedBy: merged } };
        snapshots.set(key, current);
        saveVerdict(identity, current.data);
      }
      return publicSnapshot(identity, current.data, "current", current.revision);
    }

    revision += 1;
    const next = { data, revision };
    snapshots.set(key, next);
    saveVerdict(identity, data);
    const result = publicSnapshot(identity, data, status, revision);
    broadcast?.(result);
    return result;
  }

  function acceptSuccessfulResponse(identity, data, status) {
    managedPolicyRequired.delete(identityKey(identity));
    // A stale (anti-downgraded) response is still a successful server round
    // trip; recording it keeps the refresh TTL engaged behind lagging replicas.
    successfulRefreshes.set(identityKey(identity), now());
    if (
      data.managed ||
      !accountWasManaged(identity.accountId) ||
      (data.endpointSupported !== false && isValidatedAccount(identity))
    ) {
      lookedUp.set(identityKey(identity), isValidatedAccount(identity));
    }
    return accept(identity, data, status);
  }

  async function fetchPolicy(identity) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), requestTimeoutMs);
      try {
        // This manager keeps its own freshness window; a Chromium-cached copy
        // (the endpoint allows max-age=300) would answer a refresh after a
        // server refusal with the verdict the server just contradicted.
        const response = await proxyFetch(`${identity.apiUrl}/api/workspace-policy`, {
          method: "GET",
          headers: withPolicyRequestHeaders(identity.authHeaders, getAppVersion(), null, [
            WORKSPACE_REMOVAL_CAPABILITY,
          ]),
          cache: "no-store",
          signal: controller.signal,
        });
        assertIdentityCurrent(identity);

        if (response.status === 404 || response.status === 501) {
          const current = snapshots.get(identityKey(identity));
          if (current?.data.managed) {
            return publicSnapshot(identity, current.data, "cached", current.revision);
          }
          if (requiresManagedPolicy(identity)) {
            throw unresolvablePolicyError("Organization policy was previously unresolved");
          }
          const cached = cachedData(identity);
          if (cached?.managed) return accept(identity, cached, "cached");
          return acceptSuccessfulResponse(
            identity,
            { managed: false, policy: null, policyUpdatedAt: null, endpointSupported: false },
            "unsupported"
          );
        }
        if (!response.ok) {
          let errorBody = null;
          try {
            errorBody = await response.json();
          } catch {}
          assertIdentityCurrent(identity);
          if (errorBody?.code === "POLICY_UNRESOLVABLE") {
            throw unresolvablePolicyError(errorBody.error || "Organization policy is unresolvable");
          }
          if (response.status === 401 && errorBody?.code === "WORKSPACE_MEMBER_REMOVED") {
            const removals = Array.isArray(errorBody.workspaceRemovals)
              ? errorBody.workspaceRemovals
              : [errorBody];
            for (const removal of removals) reportRemoval(identity, removal);
          }
          const error = new Error(`API error: ${response.status}`);
          error.status = response.status;
          throw error;
        }

        const json = await response.json();
        assertIdentityCurrent(identity);
        const data = {
          ...json?.data,
          endpointSupported: true,
        };
        if (!validatePolicyData(data)) {
          if (data.managed === true) {
            throw unresolvablePolicyError("Managed policy response is malformed");
          }
          throw new Error("Malformed policy response");
        }
        for (const removal of listedRemovals(data)) reportRemoval(identity, removal);
        return acceptSuccessfulResponse(identity, data, "network");
      } finally {
        clearTimeout(timeout);
      }
    } catch (error) {
      try {
        assertIdentityCurrent(identity);
      } catch (authContextError) {
        return errorSnapshot(identity, authContextError.code, authContextError.message);
      }

      if (error?.code === "POLICY_UNRESOLVABLE") markManagedPolicyRequired(identity, error.message);
      // Once the server has called this identity unresolvable, only a managed
      // verdict stands in, whatever failed this time: a dropped connection
      // mustn't bring back the unmanaged one.
      const managedOnly = requiresManagedPolicy(identity);
      // Prefer the in-memory verdict; the disk cache only backs it up, so an
      // unreadable cache file must not discard a valid session snapshot.
      const current = snapshots.get(identityKey(identity));
      if (current && (!managedOnly || current.data.managed)) {
        return publicSnapshot(identity, current.data, "cached", current.revision);
      }
      const cached = cachedData(identity);
      if (cached && (!managedOnly || cached.managed)) {
        return accept(identity, cached, "cached");
      }
      logger?.warn?.("Workspace policy unavailable", { error: error?.message });
      const code = managedOnly ? "POLICY_UNRESOLVABLE" : error?.code || "POLICY_UNAVAILABLE";
      return errorSnapshot(identity, code, error?.message || String(error), error?.status);
    }
  }

  async function getPolicy(request) {
    let identity;
    try {
      identity = captureIdentity(request ?? {});
    } catch (error) {
      const accountId = normalizeAccountId(request?.accountId);
      return {
        success: false,
        status: "error",
        revision,
        accountId,
        authGeneration: tokenStore.getState()?.generation ?? null,
        managed: accountWasManaged(accountId),
        code: error.code || "POLICY_UNAVAILABLE",
        error: error.message,
      };
    }
    const key = identityKey(identity);
    const current = snapshots.get(key);
    // A refusal calls the old verdict into question even if this attempt is
    // throttled or can only return an offline fallback. Keep the verdict for offline use.
    if (request.refresh && current?.data.managed === false) successfulRefreshes.delete(key);
    const lastSuccessfulRefresh = successfulRefreshes.get(key);
    const successfulRefreshAge =
      lastSuccessfulRefresh === undefined ? null : now() - lastSuccessfulRefresh;
    // `refresh` is for a caller the server just refused: the fresh verdict it
    // holds is the one in question. The attempt throttle below still applies.
    if (
      !request.refresh &&
      current &&
      !(current.data.managed === false && requiresManagedPolicy(identity)) &&
      successfulRefreshAge !== null &&
      successfulRefreshAge >= 0 &&
      successfulRefreshAge < (current.data.managed ? successfulRefreshMs : unmanagedRefreshMs)
    ) {
      return publicSnapshot(identity, current.data, "current", current.revision);
    }
    if (inFlight.has(key)) {
      const active = inFlight.get(key);
      if (request.refresh) {
        active.finally(() => {
          const startedAt = lastAttempts.get(key)?.startedAt ?? 0;
          scheduleRefresh(key, request, startedAt + minimumAttemptIntervalMs - now());
        });
      }
      return active.then((result) => {
        if (!result.success) return result;
        const settled = snapshots.get(key);
        return publicSnapshot(identity, settled?.data ?? result, result.status, result.revision);
      });
    }
    const lastAttempt = lastAttempts.get(key);
    const attemptAge = lastAttempt === undefined ? null : now() - lastAttempt.startedAt;
    const attemptIsThrottled =
      attemptAge !== null && attemptAge >= 0 && attemptAge < minimumAttemptIntervalMs;
    if (attemptIsThrottled) {
      if (request.refresh) {
        scheduleRefresh(key, request, minimumAttemptIntervalMs - attemptAge);
      }
      if (requiresManagedPolicy(identity)) {
        return errorSnapshot(
          identity,
          "POLICY_UNRESOLVABLE",
          "Organization policy is awaiting a successful refresh"
        );
      }
      if (current) return publicSnapshot(identity, current.data, "cached", current.revision);
      const cached = cachedData(identity);
      if (cached) return accept(identity, cached, "cached");
      return errorSnapshot(
        identity,
        "POLICY_RETRY_THROTTLED",
        "Workspace policy refresh is rate limited",
        lastAttempt.httpStatus
      );
    }
    clearScheduledRefresh(key);
    const attempt = { startedAt: now() };
    lastAttempts.set(key, attempt);
    const pending = fetchPolicy(identity)
      .then((result) => {
        attempt.httpStatus = result.httpStatus;
        return result;
      })
      .finally(() => {
        if (inFlight.get(key) === pending) inFlight.delete(key);
      });
    inFlight.set(key, pending);
    return pending;
  }

  // The verdict already held in memory for this identity, without a refresh,
  // for callers with a hard deadline whose refresh is taking too long.
  function peekPolicy(request) {
    let identity;
    try {
      identity = captureIdentity(request ?? {});
    } catch {
      return null;
    }
    const current = snapshots.get(identityKey(identity));
    if (!current || (current.data.managed === false && requiresManagedPolicy(identity))) {
      return null;
    }
    return publicSnapshot(identity, current.data, "cached", current.revision);
  }

  // What this identity last had, in memory or on disk, for a caller that can't
  // wait on the network. It decides nothing about freshness: the caller refreshes.
  function heldPolicy(request) {
    let identity;
    try {
      identity = captureIdentity(request ?? {});
    } catch {
      return null;
    }
    const managedOnly = requiresManagedPolicy(identity);
    const current = snapshots.get(identityKey(identity));
    if (current && (!managedOnly || current.data.managed)) {
      return publicSnapshot(identity, current.data, "cached", current.revision);
    }
    const cached = cachedData(identity);
    return cached && (!managedOnly || cached.managed) ? accept(identity, cached, "cached") : null;
  }

  return { getPolicy, peekPolicy, heldPolicy, accountWasManaged };
}

// Main-process capture gate: block an explicit managed denial or an
// unresolved managed policy; guests and unmanaged users keep the feature.
function isScreenContextBlocked(snapshot) {
  return (
    snapshot?.code === "POLICY_UNRESOLVABLE" ||
    Boolean(snapshot?.managed && snapshot?.policy?.features?.screenContextEnabled === false)
  );
}

// Main-process Voice Assistant gate: mirrors renderer isAgentAllowed().
function isAgentBlocked(snapshot) {
  return (
    snapshot?.code === "POLICY_UNRESOLVABLE" ||
    Boolean(snapshot?.managed && snapshot?.policy?.features?.agentEnabled === false)
  );
}

module.exports = { createWorkspacePolicyManager, isScreenContextBlocked, isAgentBlocked };
