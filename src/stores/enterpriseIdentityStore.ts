import type { InferenceScope } from "../config/inferenceScopes";
import { create } from "zustand";
import {
  clearManagedEnterpriseIdentity,
  type ClearEnterpriseIdentityOptions,
  getManagedEnterpriseConfig,
} from "../services/EnterpriseIdentityService";
import type {
  EnterpriseSetupMode,
  ManagedEnterpriseConfig,
  ManagedEnterpriseScope,
  ManagedEnterpriseScopeResolution,
} from "../types/enterpriseIdentity";
import logger from "../utils/logger";
import {
  CONFIG_REFRESH_MS,
  resolveManagedEnterpriseScope,
  managedScopesForConfig,
} from "../helpers/enterpriseManagedConfig.mjs";
import {
  isLlmSelectionAllowed,
  isTranscriptionSelectionAllowed,
  requiresManagedAnthropic,
} from "./policyRules";
import { usePolicyStore } from "./policyStore";

interface EnterpriseIdentityState {
  accountId: string | null;
  workspaceId: string | null;
  authGeneration: number | null;
  status: "idle" | "loading" | "ready" | "error";
  config: ManagedEnterpriseConfig | null;
  error: string | null;
  anthropicModels: AnthropicModels;
  managedScopes: ManagedEnterpriseScope[];
  enforcedScopes: ManagedEnterpriseScope[];
  // Which audio operations the transcription entries above cover.
  managedAudioOperations: AudioOperations;
  enforcedAudioOperations: AudioOperations;
  refresh: (
    accountId: string,
    workspaceId: string,
    authGeneration: number,
    forceRefresh?: boolean
  ) => Promise<void>;
  clear: (options?: ClearEnterpriseIdentityOptions) => void;
}

type AnthropicModels = Partial<Record<InferenceScope, string>>;
const ANTHROPIC_MODELS_PREFIX = "managedAnthropicModels:";
// Per workspace and never per config generation, so a refresh or an
// administrator's edit keeps what the member picked.
function anthropicModelsKey(accountId: string | null, workspaceId: string | null): string | null {
  return accountId && workspaceId ? `${ANTHROPIC_MODELS_PREFIX}${accountId}:${workspaceId}` : null;
}

function readAnthropicModels(
  accountId: string | null,
  workspaceId: string | null
): AnthropicModels {
  const key = anthropicModelsKey(accountId, workspaceId);
  if (!key) return {};
  try {
    const models: unknown = JSON.parse(localStorage.getItem(key) ?? "{}");
    return models && typeof models === "object" && !Array.isArray(models)
      ? (models as AnthropicModels)
      : {};
  } catch {
    return {};
  }
}

/** Signing out forgets the account's choices in every workspace. */
function forgetAnthropicModels(
  accountId: string | null,
  options: { allAccounts?: boolean; keepAccountId?: string | null } = {}
): void {
  const { allAccounts = false, keepAccountId = null } = options;
  if (!accountId && !allAccounts) return;
  const prefix = allAccounts ? ANTHROPIC_MODELS_PREFIX : `${ANTHROPIC_MODELS_PREFIX}${accountId}:`;
  const keepPrefix = keepAccountId ? `${ANTHROPIC_MODELS_PREFIX}${keepAccountId}:` : null;
  try {
    const keys: string[] = [];
    for (let index = 0; index < localStorage.length; index++) {
      const key = localStorage.key(index);
      if (key?.startsWith(prefix) && (!keepPrefix || !key.startsWith(keepPrefix))) keys.push(key);
    }
    for (const key of keys) localStorage.removeItem(key);
  } catch {
    // The in-memory selections are cleared with the identity.
  }
}

type AudioOperation = "batch" | "realtime";
// null is unknown (state with no scopes, or a summary or report from a build
// that predates the split) and covers both operations.
type AudioOperations = AudioOperation[] | null;
type ScopeSummary = {
  managed: ManagedEnterpriseScope[];
  enforced: ManagedEnterpriseScope[];
  managedAudioOperations?: AudioOperation[];
  enforcedAudioOperations?: AudioOperation[];
  // When the API last called the workspace non-Enterprise; every window reads it from storage.
  notEnterpriseAt?: number;
};
const EMPTY_SCOPES: ScopeSummary = { managed: [], enforced: [] };

function audioOperationsOf(value: unknown): AudioOperations {
  return Array.isArray(value) ? (value as AudioOperation[]) : null;
}

function scopeStorageKey(accountId: string | null, workspaceId: string | null): string | null {
  return accountId && workspaceId ? `managedEnterpriseScopes:${accountId}:${workspaceId}` : null;
}

function readPersistedScopes(accountId: string | null, workspaceId: string | null): ScopeSummary {
  const key = scopeStorageKey(accountId, workspaceId);
  if (!key || typeof localStorage === "undefined") return EMPTY_SCOPES;
  try {
    const parsed = JSON.parse(localStorage.getItem(key) ?? "null");
    return Array.isArray(parsed?.managed) && Array.isArray(parsed?.enforced)
      ? parsed
      : EMPTY_SCOPES;
  } catch {
    return EMPTY_SCOPES;
  }
}

function persistScopes(accountId: string, workspaceId: string, summary: ScopeSummary): void {
  const key = scopeStorageKey(accountId, workspaceId);
  if (!key || typeof localStorage === "undefined") return;
  try {
    localStorage.setItem(key, JSON.stringify(summary));
  } catch {
    // Storage is a cold-start hint only.
  }
}

function summarize(config: ManagedEnterpriseConfig | null): ScopeSummary {
  return managedScopesForConfig(config) as ScopeSummary;
}

/**
 * The managed setup a failed fetch keeps holding. A workspace the API says is
 * no longer Enterprise has none left, so routing returns to the user's own
 * setup; any other failure keeps the last known one so it still fails closed.
 */
function scopesHeldAfterError(
  code: unknown,
  config: ManagedEnterpriseConfig | null,
  accountId: string | null,
  workspaceId: string | null
): ScopeSummary {
  if (code === "ENTERPRISE_REQUIRED") {
    if (accountId && workspaceId)
      persistScopes(accountId, workspaceId, { ...EMPTY_SCOPES, notEnterpriseAt: Date.now() });
    return EMPTY_SCOPES;
  }
  const persisted = readPersistedScopes(accountId, workspaceId);
  if (accountId && workspaceId && persisted.notEnterpriseAt !== undefined) {
    delete persisted.notEnterpriseAt;
    persistScopes(accountId, workspaceId, persisted);
  }
  return config ? summarize(config) : persisted;
}

/** Scopes that must fail closed when the config is gone: the main process's list, else the last known one. */
function enforcedScopesOnError(
  reported: unknown,
  enforcementRequired: boolean | undefined,
  lastKnown: ScopeSummary
): ManagedEnterpriseScope[] {
  if (Array.isArray(reported)) return reported as ManagedEnterpriseScope[];
  if (enforcementRequired === false) return [];
  return lastKnown.enforced;
}

/** The audio operations behind enforcedScopesOnError's transcription entry, from the same source. */
function enforcedAudioOperationsOnError(
  reportedScopes: unknown,
  reportedOperations: unknown,
  enforcementRequired: boolean | undefined,
  lastKnown: ScopeSummary
): AudioOperations {
  if (Array.isArray(reportedScopes)) return audioOperationsOf(reportedOperations);
  if (enforcementRequired === false) return [];
  return audioOperationsOf(lastKnown.enforcedAudioOperations);
}

let requestSequence = 0;
let inFlightKey: string | null = null;
let inFlightPromise: Promise<void> | null = null;
let lastResolvedWorkspaceConfig: {
  accountId: string;
  workspaceId: string;
  config: ManagedEnterpriseConfig;
} | null = null;
let lifecycleListenersReady = false;

export const useEnterpriseIdentityStore = create<EnterpriseIdentityState>((set, get) => ({
  accountId: null,
  workspaceId: null,
  authGeneration: null,
  status: "idle",
  config: null,
  anthropicModels: {},
  error: null,
  managedScopes: [],
  enforcedScopes: [],
  managedAudioOperations: null,
  enforcedAudioOperations: null,

  refresh: (accountId, workspaceId, authGeneration, forceRefresh = false) => {
    ensureLifecycleListeners();
    const key = `${accountId}:${workspaceId}:${authGeneration}:${forceRefresh ? "force" : "normal"}`;
    if (inFlightKey === key && inFlightPromise) return inFlightPromise;
    const sequence = ++requestSequence;
    const current = get();
    const sameWorkspace = current.accountId === accountId && current.workspaceId === workspaceId;
    const sameIdentity = sameWorkspace && current.authGeneration === authGeneration;
    set({
      accountId,
      workspaceId,
      anthropicModels: sameWorkspace
        ? current.anthropicModels
        : readAnthropicModels(accountId, workspaceId),
      authGeneration,
      status: sameIdentity && current.config ? "ready" : "loading",
      config: sameIdentity ? current.config : null,
      error: null,
      managedScopes: sameIdentity ? current.managedScopes : [],
      enforcedScopes: sameIdentity ? current.enforcedScopes : [],
      managedAudioOperations: sameIdentity ? current.managedAudioOperations : null,
      enforcedAudioOperations: sameIdentity ? current.enforcedAudioOperations : null,
    });

    const promise = (async () => {
      try {
        const result = await getManagedEnterpriseConfig(
          accountId,
          workspaceId,
          authGeneration,
          forceRefresh
        );
        if (sequence !== requestSequence) return;
        if (
          !result.success ||
          result.accountId !== accountId ||
          result.workspaceId !== workspaceId ||
          result.authGeneration !== authGeneration
        ) {
          throw Object.assign(
            new Error(result.error || "Managed enterprise AI configuration is unavailable."),
            {
              code: result.code,
              enforcementRequired: result.enforcementRequired,
              enforcedScopes: result.enforcedScopes,
              enforcedAudioOperations: (result as { enforcedAudioOperations?: unknown })
                .enforcedAudioOperations,
            }
          );
        }
        const summary = summarize(result.config ?? null);
        persistScopes(accountId, workspaceId, summary);
        lastResolvedWorkspaceConfig = result.config
          ? { accountId, workspaceId, config: result.config }
          : null;
        set({
          status: "ready",
          config: result.config ?? null,
          error: null,
          managedScopes: summary.managed,
          enforcedScopes: [],
          managedAudioOperations: audioOperationsOf(summary.managedAudioOperations),
          enforcedAudioOperations: null,
        });
      } catch (error) {
        if (sequence !== requestSequence) return;
        const message = error instanceof Error ? error.message : String(error);
        const enforcementRequired = (error as { enforcementRequired?: boolean })
          .enforcementRequired;
        logger.warn("Managed enterprise AI configuration unavailable", { error: message }, "auth");
        // Another identity's config never stands in, even to fail closed.
        const lastKnown = scopesHeldAfterError(
          (error as { code?: unknown }).code,
          sameIdentity ? current.config : null,
          accountId,
          workspaceId
        );
        set({
          status: "error",
          config: null,
          error: message,
          managedScopes: lastKnown.managed,
          enforcedScopes: enforcedScopesOnError(
            (error as { enforcedScopes?: unknown }).enforcedScopes,
            enforcementRequired,
            lastKnown
          ),
          managedAudioOperations: audioOperationsOf(lastKnown.managedAudioOperations),
          enforcedAudioOperations: enforcedAudioOperationsOnError(
            (error as { enforcedScopes?: unknown }).enforcedScopes,
            (error as { enforcedAudioOperations?: unknown }).enforcedAudioOperations,
            enforcementRequired,
            lastKnown
          ),
        });
      } finally {
        if (sequence === requestSequence) {
          inFlightKey = null;
          inFlightPromise = null;
        }
      }
    })();
    inFlightKey = key;
    inFlightPromise = promise;
    return promise;
  },

  clear: (options) => {
    requestSequence += 1;
    inFlightKey = null;
    inFlightPromise = null;
    lastResolvedWorkspaceConfig = null;
    const { accountId } = get();
    // A workspace-less moment for the same account is no sign-out. When signing
    // out after a workspace-less transition or restart (`accountId` already
    // null), sweep any remaining saved workspace model picks for other accounts too.
    if (!options?.next?.accountId) forgetAnthropicModels(accountId, { allAccounts: true });
    else if (options.next.accountId !== accountId)
      forgetAnthropicModels(accountId, {
        allAccounts: accountId === null,
        keepAccountId: options.next.accountId,
      });
    clearManagedEnterpriseIdentity(options);
    set({
      accountId: null,
      workspaceId: null,
      authGeneration: null,
      status: "idle",
      config: null,
      anthropicModels: {},
      error: null,
      managedScopes: [],
      enforcedScopes: [],
      managedAudioOperations: null,
      enforcedAudioOperations: null,
    });
  },
}));

function refreshCurrentManagedIdentity(): Promise<void> | undefined {
  const state = useEnterpriseIdentityStore.getState();
  if (!state.accountId || !state.workspaceId || state.authGeneration == null) return;
  return state.refresh(state.accountId, state.workspaceId, state.authGeneration, true);
}

const NOT_ENTERPRISE_RECHECK_MS = 15 * 60 * 1000;

function nonEnterpriseAge(): number | undefined {
  const { accountId, workspaceId } = useEnterpriseIdentityStore.getState();
  const answeredAt = readPersistedScopes(accountId, workspaceId).notEnterpriseAt;
  return typeof answeredAt === "number" ? Date.now() - answeredAt : undefined;
}

// A personal route may have become mandatory Enterprise routing since the last idle poll.
// Wait for the current identity's first answer before choosing a provider; once a workspace
// is confirmed non-Enterprise, recheck in the background so dictation and actions never stall.
export function refreshEnterpriseIdentityForUse(): Promise<void> | undefined {
  if (usePolicyStore.getState().localOnly) return;
  const state = useEnterpriseIdentityStore.getState();
  const { accountId, workspaceId } = state;
  const persisted = readPersistedScopes(accountId, workspaceId);
  const age =
    typeof persisted.notEnterpriseAt === "number"
      ? Date.now() - persisted.notEnterpriseAt
      : undefined;
  const confirmedNonEnterprise =
    age !== undefined &&
    state.managedScopes.length === 0 &&
    state.enforcedScopes.length === 0 &&
    persisted.managed.length === 0 &&
    persisted.enforced.length === 0 &&
    usePolicyStore.getState().status !== "managed";
  // On first sign-in the new workspace can require a managed provider before
  // the renderer has any persisted hint about its routing policy, so an
  // identity's first answer is awaited. A refresh of an identity whose answer
  // is held (a poll, focus refresh, or confirmed non-Enterprise recheck) never
  // delays a request.
  const awaitingFirstAnswer =
    !confirmedNonEnterprise &&
    (state.status === "idle" || state.status === "loading") &&
    !state.config;
  let pending = awaitingFirstAnswer ? inFlightPromise : null;
  if (!pending && age !== undefined && (age < 0 || age >= CONFIG_REFRESH_MS)) {
    const recheck = inFlightPromise ?? refreshCurrentManagedIdentity() ?? null;
    if (!confirmedNonEnterprise) pending = recheck;
  }
  if (!pending) return;
  return (async (): Promise<void> => {
    // A workspace-list refresh may supersede ours. Wait for its answer too.
    do {
      await pending;
      const current = useEnterpriseIdentityStore.getState();
      // A token rotation keeps the account and workspace, so routing still holds.
      if (current.accountId !== accountId || current.workspaceId !== workspaceId) {
        throw new DOMException(
          "Enterprise identity changed before provider selection",
          "AbortError"
        );
      }
      pending = inFlightPromise;
    } while (pending);
  })();
}

/** Waits for any in-flight enterprise configuration fetch to settle without throwing. */
export async function waitForPendingEnterpriseIdentity(): Promise<void> {
  while (inFlightPromise) {
    const pending = inFlightPromise;
    try {
      await pending;
    } catch {
      // Failures are reflected in store state; callers recheck ownership afterwards.
    }
    if (inFlightPromise === pending) break;
  }
}

function refreshOnFocus(): void {
  if (usePolicyStore.getState().status === "unmanaged") {
    const age = nonEnterpriseAge();
    if (age !== undefined && age >= 0 && age < CONFIG_REFRESH_MS) return;
  }
  void refreshCurrentManagedIdentity();
}

// Bound on first refresh() rather than at module load: the listeners no-op
// until an identity is resolved, and test harnesses import this store with
// partial window stubs that lack setInterval (same pattern as
// ensurePolicyLifecycleListeners in policyStore).
function ensureLifecycleListeners(): void {
  if (lifecycleListenersReady || typeof window === "undefined") return;
  lifecycleListenersReady = true;
  window.addEventListener("focus", refreshOnFocus);
  window.addEventListener("storage", (event) => {
    const state = useEnterpriseIdentityStore.getState();
    if (event.key && event.key === anthropicModelsKey(state.accountId, state.workspaceId))
      useEnterpriseIdentityStore.setState({
        anthropicModels: readAnthropicModels(state.accountId, state.workspaceId),
      });
  });
  let expiryTimer: number | undefined;
  const poll = (): void => {
    if (expiryTimer !== undefined) window.clearTimeout(expiryTimer);
    expiryTimer = undefined;
    const age = usePolicyStore.getState().status === "unmanaged" ? nonEnterpriseAge() : undefined;
    if (age !== undefined && age >= 0 && age < NOT_ENTERPRISE_RECHECK_MS) {
      // The refusal can arrive just after a timer tick. Wake at its expiry instead
      // of waiting another five minutes. A peer's newer answer is checked on wake.
      const remaining = NOT_ENTERPRISE_RECHECK_MS - age;
      if (remaining < CONFIG_REFRESH_MS) expiryTimer = window.setTimeout(poll, remaining);
      return;
    }
    void refreshCurrentManagedIdentity();
  };
  window.setInterval(poll, CONFIG_REFRESH_MS);
  // What says the workspace may be Enterprise now asks at once: a policy that starts managing
  // the account, and an administrator's device-test link.
  usePolicyStore.subscribe((policy, previous) => {
    if (
      policy.status === "managed" &&
      previous.status !== "managed" &&
      (previous.status !== "idle" || nonEnterpriseAge() !== undefined)
    )
      refreshCurrentManagedIdentity();
  });
  window.electronAPI?.onEnterpriseAudioTestRequested?.(refreshCurrentManagedIdentity);
  window.electronAPI?.onManagedEnterpriseConfigChanged?.((snapshot) => {
    const state = useEnterpriseIdentityStore.getState();
    if (
      snapshot.accountId !== state.accountId ||
      snapshot.workspaceId !== state.workspaceId ||
      snapshot.authGeneration !== state.authGeneration
    ) {
      return;
    }
    const currentGeneration = state.config?.generation ?? -1;
    if (snapshot.config && snapshot.config.generation < currentGeneration) return;
    if (snapshot.config) {
      const summary = summarize(snapshot.config);
      if (state.accountId && state.workspaceId) {
        persistScopes(state.accountId, state.workspaceId, summary);
      }
      useEnterpriseIdentityStore.setState({
        status: "ready",
        config: snapshot.config,
        error: null,
        managedScopes: summary.managed,
        enforcedScopes: [],
        managedAudioOperations: audioOperationsOf(summary.managedAudioOperations),
        enforcedAudioOperations: null,
      });
      return;
    }
    const lastKnown = scopesHeldAfterError(
      snapshot.code,
      state.config,
      state.accountId,
      state.workspaceId
    );
    useEnterpriseIdentityStore.setState({
      status: "error",
      config: null,
      error: snapshot.code,
      managedScopes: lastKnown.managed,
      enforcedScopes: enforcedScopesOnError(
        snapshot.enforcedScopes,
        snapshot.enforcementRequired,
        lastKnown
      ),
      managedAudioOperations: audioOperationsOf(lastKnown.managedAudioOperations),
      enforcedAudioOperations: enforcedAudioOperationsOnError(
        snapshot.enforcedScopes,
        snapshot.enforcedAudioOperations,
        snapshot.enforcementRequired,
        lastKnown
      ),
    });
  });
}

// The vision override is the dictation agent's image lane; it has no managed
// scope of its own (enterprise envelopes predate it), so managed resolution
// follows the agent scope instead of failing as an unknown scope.
const MANAGED_SCOPE_ALIASES: Partial<Record<ManagedEnterpriseScope, ManagedEnterpriseScope>> = {
  dictationAgentVision: "dictationAgent",
};

export function setManagedAnthropicModel(requestedScope: InferenceScope, model: string): void {
  const scope = requestedScope === "dictationAgentVision" ? "dictationAgent" : requestedScope;
  const state = useEnterpriseIdentityStore.getState();
  const resolution = getManagedScopeResolution(scope, "managed");
  const key = anthropicModelsKey(state.accountId, state.workspaceId);
  if (
    !key ||
    resolution.kind !== "managed" ||
    resolution.provider !== "anthropic" ||
    !resolution.record.config.allowedModels?.includes(model)
  )
    throw new Error("Model is not allowed by workspace policy.");
  const anthropicModels = { ...state.anthropicModels, [scope]: model };
  try {
    localStorage.setItem(key, JSON.stringify(anthropicModels));
  } catch {
    // Keep this window's selection when browser storage is unavailable.
  }
  useEnterpriseIdentityStore.setState({ anthropicModels });
}

function isManagedSelectionAllowedByPolicy(
  scope: ManagedEnterpriseScope,
  provider: string
): boolean {
  const policy = usePolicyStore.getState();
  const selection = { mode: "enterprise" as const, provider };
  return scope === "transcription"
    ? isTranscriptionSelectionAllowed(policy, selection)
    : isLlmSelectionAllowed(policy, selection);
}

/**
 * The setup mode a text scope routes by. An Anthropic-only policy leaves
 * personal setup nothing to run on, so the workspace's own Anthropic record
 * serves a member who chose it, rather than every AI text request failing.
 */
export function effectiveSetupMode(
  setupMode: EnterpriseSetupMode,
  scope: ManagedEnterpriseScope
): EnterpriseSetupMode {
  if (setupMode !== "manual" || scope === "transcription") return setupMode;
  const { status, policy } = usePolicyStore.getState();
  return status === "managed" && requiresManagedAnthropic(policy?.llm) ? "auto" : setupMode;
}

function resolveScope(
  config: ManagedEnterpriseConfig | null,
  requestedScope: ManagedEnterpriseScope,
  setupMode: EnterpriseSetupMode,
  scopeHold: false | "unavailable" | "loading",
  operation: "batch" | "realtime" = "batch"
): ManagedEnterpriseScopeResolution {
  const scope = MANAGED_SCOPE_ALIASES[requestedScope] ?? requestedScope;
  if (!config && scopeHold) {
    return scopeHold === "loading"
      ? {
          kind: "error",
          code: "MANAGED_CONFIG_LOADING",
          message: "Checking your organization's managed setup. Try again in a moment.",
          messageKey: "common.managedConfigLoading",
        }
      : {
          kind: "error",
          code: "MANAGED_CONFIG_UNAVAILABLE",
          message:
            "Managed enterprise access is unavailable. Sign in again or contact your IT administrator.",
          messageKey: "common.managedConfigUnavailable",
        };
  }
  const resolution = resolveManagedEnterpriseScope(
    config,
    scope,
    effectiveSetupMode(setupMode, scope),
    operation
  ) as ManagedEnterpriseScopeResolution;
  if (
    resolution.kind === "managed" &&
    !isManagedSelectionAllowedByPolicy(scope, resolution.provider)
  ) {
    const required = resolution.mode === "managed_required" || !resolution.allowManualSetup;
    logger.warn("Managed enterprise provider is blocked by workspace policy", {
      provider: resolution.provider,
      scope,
      required,
    });
    return required
      ? {
          kind: "error",
          code: "PROVIDER_POLICY_CONFLICT",
          message:
            "Managed access is blocked by your workspace policy. Contact your IT administrator.",
          messageKey: "common.managedPolicyConflict",
        }
      : { kind: "manual" };
  }
  if (scope !== "transcription") {
    if (resolution.kind === "managed" && resolution.provider === "anthropic") {
      const selected = useEnterpriseIdentityStore.getState().anthropicModels[scope];
      if (selected && resolution.record.config.allowedModels?.includes(selected))
        return { ...resolution, model: selected };
    }
    // Removing the connection does not reopen a personal route. The explicit
    // enterprise-only policy survives removal, even on a fresh installation.
    const { status, policy } = usePolicyStore.getState();
    if (
      resolution.kind === "manual" &&
      status === "managed" &&
      requiresManagedAnthropic(policy?.llm)
    )
      return {
        kind: "error",
        code: "MANAGED_CONFIG_UNAVAILABLE",
        message:
          "Managed enterprise access is unavailable. Sign in again or contact your administrator.",
        messageKey: "common.managedConfigUnavailable",
      };
  }
  return resolution;
}

/**
 * Per-scope fail-closed decision. `"loading"` only while the first fetch for
 * this identity is still pending and the last-known config enforced the
 * scope; `"unavailable"` once the config is confirmed gone (error) and either
 * the main process reported this scope enforced or, in managed setup mode,
 * the scope was ever managed for this workspace. Otherwise `false`, so an
 * unrelated scope (e.g. transcription on an LLM-only workspace) never fails
 * closed just because another scope's config outage occurred.
 */
function scopeFailsClosed(
  state: Pick<
    EnterpriseIdentityState,
    | "status"
    | "config"
    | "accountId"
    | "workspaceId"
    | "managedScopes"
    | "enforcedScopes"
    | "managedAudioOperations"
    | "enforcedAudioOperations"
  >,
  requestedScope: ManagedEnterpriseScope,
  setupMode: EnterpriseSetupMode,
  operation: AudioOperation = "batch"
): false | "unavailable" | "loading" {
  const scope = MANAGED_SCOPE_ALIASES[requestedScope] ?? requestedScope;
  // A required batch-only workspace never claimed meetings, so its hold leaves realtime alone.
  const covers = (operations: AudioOperations | undefined): boolean =>
    scope !== "transcription" || !Array.isArray(operations) || operations.includes(operation);
  if ((state.status === "idle" || state.status === "loading") && !state.config) {
    // Covers both the very first fetch for an identity ("idle", right after
    // app start or a workspace switch, before refresh() has even been
    // called) and a retry after an error ("loading" with in-memory
    // enforcement carried forward). Prefer that in-memory enforcement; fall
    // back to the persisted cold-start hint only when nothing was carried
    // forward yet. After clear() there is no accountId/workspaceId, so the
    // hint lookup finds nothing and a signed-out user is never held.
    const hint = state.enforcedScopes.length
      ? { enforced: state.enforcedScopes, enforcedAudioOperations: state.enforcedAudioOperations }
      : readPersistedScopes(state.accountId, state.workspaceId);
    if (hint.enforced.includes(scope) && covers(hint.enforcedAudioOperations)) return "loading";
    if (state.accountId && state.workspaceId && scope !== "transcription") {
      const { status, policy } = usePolicyStore.getState();
      if (status === "managed" && requiresManagedAnthropic(policy?.llm)) return "loading";
    }
    return false;
  }
  if (state.enforcedScopes.includes(scope) && covers(state.enforcedAudioOperations))
    return "unavailable";
  if (
    setupMode === "managed" &&
    state.status === "error" &&
    state.managedScopes.includes(scope) &&
    covers(state.managedAudioOperations)
  ) {
    return "unavailable";
  }
  return false;
}

type TextScopeResolution =
  | Exclude<ManagedEnterpriseScopeResolution, { kind: "managed" }>
  | (Extract<ManagedEnterpriseScopeResolution, { kind: "managed" }> & {
      provider: "bedrock" | "azure" | "anthropic";
    });

/** Imperative reads (services, stores). Components should use useManagedScopeResolution. */
export function getManagedScopeResolution(
  scope: InferenceScope,
  setupMode: EnterpriseSetupMode
): TextScopeResolution;
export function getManagedScopeResolution(
  scope: ManagedEnterpriseScope,
  setupMode: EnterpriseSetupMode,
  operation?: "batch" | "realtime"
): ManagedEnterpriseScopeResolution;
export function getManagedScopeResolution(
  scope: ManagedEnterpriseScope,
  setupMode: EnterpriseSetupMode,
  operation: "batch" | "realtime" = "batch"
): ManagedEnterpriseScopeResolution {
  const state = useEnterpriseIdentityStore.getState();
  return resolveScope(
    state.config,
    scope,
    setupMode,
    scopeFailsClosed(state, scope, setupMode, operation),
    operation
  );
}

/** Subscribes to the managed config so the UI re-renders when an administrator changes it. */
export function useManagedScopeResolution(
  scope: InferenceScope,
  setupMode: EnterpriseSetupMode
): TextScopeResolution;
export function useManagedScopeResolution(
  scope: ManagedEnterpriseScope,
  setupMode: EnterpriseSetupMode,
  operation?: "batch" | "realtime"
): ManagedEnterpriseScopeResolution;
export function useManagedScopeResolution(
  scope: ManagedEnterpriseScope,
  setupMode: EnterpriseSetupMode,
  operation: "batch" | "realtime" = "batch"
): ManagedEnterpriseScopeResolution {
  const config = useEnterpriseIdentityStore((state) => state.config);
  useEnterpriseIdentityStore((state) => state.anthropicModels);
  usePolicyStore((state) => state.policy);
  usePolicyStore((state) => state.status);
  usePolicyStore((state) => state.appVersion);
  const scopeHold = useEnterpriseIdentityStore((state) =>
    scopeFailsClosed(state, scope, setupMode, operation)
  );
  return resolveScope(config, scope, setupMode, scopeHold, operation);
}

type RoutingIdentity = Pick<
  EnterpriseIdentityState,
  "accountId" | "workspaceId" | "status" | "config" | "managedScopes" | "enforcedScopes"
>;

export const PERSONAL_INFERENCE_ROUTE = "personal";

/** The text scopes routes are tracked for. The vision override follows the agent scope. */
const INFERENCE_ROUTE_SCOPES = [
  "dictationCleanup",
  "dictationAgent",
  "dictationTranslation",
  "noteFormatting",
  "chatIntelligence",
] as const;
type InferenceRouteScope = (typeof INFERENCE_ROUTE_SCOPES)[number];

/** What a dictation can send for text inference: cleanup, a command or selection edit, translation. */
export const DICTATION_INFERENCE_SCOPES: readonly InferenceScope[] = [
  "dictationCleanup",
  "dictationAgent",
  "dictationTranslation",
];

function routeScope(scope: InferenceScope): InferenceRouteScope {
  return (scope === "dictationAgentVision" ? "dictationAgent" : scope) as InferenceRouteScope;
}

function routeScopes(scopes: InferenceScope | readonly InferenceScope[]): InferenceRouteScope[] {
  return [...new Set((typeof scopes === "string" ? [scopes] : scopes).map(routeScope))];
}

// The settings store owns the member's setup mode and imports this module, so
// it hands over a reader instead of being imported here.
let readRoutingSetupMode = (): EnterpriseSetupMode => "auto";

/**
 * Whether `scope`'s text goes to the workspace's managed provider, or is held
 * for it, in this identity state. Policy counts only where an Anthropic-only
 * policy leaves personal setup nothing to run on; a same-account policy refresh
 * keeps its verdict, so loading never flips a route.
 */
function routesToManagedProvider(
  state: RoutingIdentity,
  scope: InferenceRouteScope,
  setupMode: EnterpriseSetupMode
): boolean {
  // An Anthropic-only policy holds every text scope for the workspace even when
  // its provider record is missing or removed, so leaving it must still fence.
  if (state.accountId && state.workspaceId) {
    const { status, policy } = usePolicyStore.getState();
    if (status === "managed" && requiresManagedAnthropic(policy?.llm)) return true;
  }
  // While the first fetch is pending the cold-start hint stands in, so loading never flips the route.
  const hinted =
    (state.status === "idle" || state.status === "loading") && !state.config
      ? readPersistedScopes(state.accountId, state.workspaceId)
      : EMPTY_SCOPES;
  if (state.enforcedScopes.includes(scope) || hinted.enforced.includes(scope)) return true;
  if (!state.managedScopes.includes(scope) && !hinted.managed.includes(scope)) return false;
  // A required record still routes in manual setup; an optional one does not.
  // During a same-workspace token rotation, consult the last resolved config
  // for that workspace so a policy-blocked optional provider does not flicker
  // to managed via persisted hints.
  const mode = effectiveSetupMode(setupMode, scope);
  const routingConfig =
    state.config ??
    (state.status === "loading" &&
    lastResolvedWorkspaceConfig?.accountId === state.accountId &&
    lastResolvedWorkspaceConfig?.workspaceId === state.workspaceId
      ? lastResolvedWorkspaceConfig.config
      : null);
  if (routingConfig) {
    const resolved = resolveManagedEnterpriseScope(routingConfig, scope, mode);
    if (resolved.kind === "manual") return false;
    if (
      resolved.kind === "managed" &&
      !isManagedSelectionAllowedByPolicy(scope, resolved.provider) &&
      resolved.mode !== "managed_required" &&
      resolved.allowManualSetup
    ) {
      return false;
    }
    return true;
  }
  if (state.status === "error") return mode === "managed";
  return mode !== "manual";
}

function effectiveRouteAccountId(): string | null {
  return useEnterpriseIdentityStore.getState().accountId ?? usePolicyStore.getState().accountId;
}

/**
 * Where `scope`'s text inference goes: the workspace's managed provider, or the
 * member's own setup. A personal route stays personal across workspace switches
 * and token rotations; main checks credentials again at dispatch.
 */
export function inferenceRoutingKey(
  scope: InferenceScope,
  state: RoutingIdentity = useEnterpriseIdentityStore.getState(),
  setupMode: EnterpriseSetupMode = readRoutingSetupMode()
): string {
  return routesToManagedProvider(state, routeScope(scope), setupMode)
    ? `managed:${state.accountId}:${state.workspaceId}`
    : PERSONAL_INFERENCE_ROUTE;
}

function currentRoutes(): Record<InferenceRouteScope, string> {
  const state = useEnterpriseIdentityStore.getState();
  const setupMode = readRoutingSetupMode();
  return Object.fromEntries(
    INFERENCE_ROUTE_SCOPES.map((scope) => [scope, inferenceRoutingKey(scope, state, setupMode)])
  ) as Record<InferenceRouteScope, string>;
}

let inferenceRoutes = currentRoutes();
let lastRouteAccountId: string | null = effectiveRouteAccountId();
let lastRouteWorkspaceId: string | null = useEnterpriseIdentityStore.getState().workspaceId;
const inferenceOwnerGenerations = Object.fromEntries(
  INFERENCE_ROUTE_SCOPES.map((scope) => [scope, 0])
) as Record<InferenceRouteScope, number>;
// Tracks managed-route arrivals per scope and origin so entering a managed route
// for workspace B permanently fences prior personal work from workspace A without
// falsely fencing work that originated inside workspace B while B was loading.
const totalManagedEntries = Object.fromEntries(
  INFERENCE_ROUTE_SCOPES.map((scope) => [scope, 0])
) as Record<InferenceRouteScope, number>;
const originManagedEntries = Object.fromEntries(
  INFERENCE_ROUTE_SCOPES.map((scope) => [scope, new Map<string, number>()])
) as Record<InferenceRouteScope, Map<string, number>>;
const originKey = (accountId: string | null, workspaceId: string | null): string =>
  `${accountId ?? ""}:${workspaceId ?? ""}`;
const managedEntriesForOrigin = (
  scope: InferenceRouteScope,
  accountId: string | null,
  workspaceId: string | null
): number => originManagedEntries[scope].get(originKey(accountId, workspaceId)) ?? 0;

const inferenceRouteListeners = new Set<{
  scopes: InferenceRouteScope[] | null;
  listener: () => void;
}>();

function reevaluateInferenceRoutes(): void {
  const state = useEnterpriseIdentityStore.getState();
  const next = currentRoutes();
  const nextAccountId = effectiveRouteAccountId();
  const nextWorkspaceId = state.workspaceId;
  const switchedSignedInAccount =
    lastRouteAccountId !== null && nextAccountId !== null && nextAccountId !== lastRouteAccountId;
  const switchedWorkspace =
    lastRouteWorkspaceId !== null &&
    nextWorkspaceId !== null &&
    nextWorkspaceId !== lastRouteWorkspaceId;
  const leftManaged: InferenceRouteScope[] = [];
  const notify: InferenceRouteScope[] = [];
  for (const scope of INFERENCE_ROUTE_SCOPES) {
    if (next[scope] === inferenceRoutes[scope]) continue;
    if (inferenceRoutes[scope] !== PERSONAL_INFERENCE_ROUTE) {
      // Leaving a managed route fences its work: that workspace's audio and text
      // must not reach another provider.
      leftManaged.push(scope);
      notify.push(scope);
    }
    if (next[scope] !== PERSONAL_INFERENCE_ROUTE) {
      totalManagedEntries[scope]++;
      const key = originKey(nextAccountId, nextWorkspaceId);
      originManagedEntries[scope].set(key, (originManagedEntries[scope].get(key) ?? 0) + 1);
      if (
        inferenceRoutes[scope] === PERSONAL_INFERENCE_ROUTE &&
        (switchedSignedInAccount || switchedWorkspace)
      ) {
        notify.push(scope);
      }
    }
  }
  inferenceRoutes = next;
  // Preserve the originating workspace while another workspace's config is still
  // loading so its eventual transition to a managed route still fences prior work.
  if (nextAccountId === null || nextAccountId !== lastRouteAccountId) {
    lastRouteWorkspaceId = nextWorkspaceId;
  } else if (nextWorkspaceId !== null && state.status !== "loading") {
    lastRouteWorkspaceId = nextWorkspaceId;
  }
  lastRouteAccountId = nextAccountId;
  for (const scope of leftManaged) inferenceOwnerGenerations[scope]++;
  if (!notify.length) return;
  for (const { scopes, listener } of [...inferenceRouteListeners])
    if (!scopes || scopes.some((scope) => notify.includes(scope))) listener();
}
useEnterpriseIdentityStore.subscribe(reevaluateInferenceRoutes);
// An Anthropic-only policy decides whether personal setup can route at all.
usePolicyStore.subscribe(reevaluateInferenceRoutes);

/** Lets the settings store supply the member's setup mode and report changes to it. */
export function bindInferenceRouteSetupMode(
  read: () => EnterpriseSetupMode,
  subscribe: (onChange: () => void) => unknown
): void {
  readRoutingSetupMode = read;
  subscribe(reevaluateInferenceRoutes);
  reevaluateInferenceRoutes();
}

/**
 * Captures the routes of the scopes some work will use. The check turns false
 * once any of them leaves the managed route it was on (or crosses accounts or
 * workspaces into a loading/managed route), and stays false even if that route
 * is selected again.
 */
export function captureInferenceOwner(
  scopes: InferenceScope | readonly InferenceScope[]
): () => boolean {
  const startAccountId = effectiveRouteAccountId();
  const startWorkspaceId = useEnterpriseIdentityStore.getState().workspaceId;
  const captured = routeScopes(scopes).map(
    (scope) =>
      [
        scope,
        inferenceOwnerGenerations[scope],
        totalManagedEntries[scope] -
          managedEntriesForOrigin(scope, startAccountId, startWorkspaceId),
      ] as const
  );
  return () => {
    const state = useEnterpriseIdentityStore.getState();
    const currentAccountId = effectiveRouteAccountId();
    const currentWorkspaceId = state.workspaceId;
    const switchedAccount = currentAccountId !== startAccountId;
    const switchedWorkspace = startWorkspaceId !== null && currentWorkspaceId !== startWorkspaceId;
    return captured.every(([scope, generation, startOtherManagedEntries]) => {
      if (inferenceOwnerGenerations[scope] !== generation) return false;
      const currentOtherManagedEntries =
        totalManagedEntries[scope] -
        managedEntriesForOrigin(scope, startAccountId, startWorkspaceId);
      if (currentOtherManagedEntries !== startOtherManagedEntries) return false;
      // Never let personal/signed-out work dispatch into another account's or
      // another workspace's managed provider — including while the new workspace's
      // config is still loading — while allowing initial config loading and token
      // refresh within the same workspace.
      if (
        (switchedAccount || switchedWorkspace) &&
        (state.status === "loading" || inferenceRoutingKey(scope) !== PERSONAL_INFERENCE_ROUTE)
      )
        return false;
      return true;
    });
  };
}

/**
 * Whether work started on `route` (and optionally `sourceWorkspaceId`) may still
 * run: managed routes require an exact match, and personal routes cannot dispatch
 * into another workspace's managed (or still-loading) route.
 */
export function isInferenceRouteCurrent(
  route: string,
  scope: InferenceScope,
  sourceWorkspaceId?: string | null
): boolean {
  const currentRoute = inferenceRoutingKey(scope);
  if (route !== PERSONAL_INFERENCE_ROUTE) return route === currentRoute;
  const state = useEnterpriseIdentityStore.getState();
  const switchedWorkspace =
    sourceWorkspaceId !== undefined &&
    sourceWorkspaceId !== null &&
    state.workspaceId !== sourceWorkspaceId;
  if (currentRoute === PERSONAL_INFERENCE_ROUTE) {
    return !(switchedWorkspace && state.status === "loading");
  }
  return (
    sourceWorkspaceId !== undefined &&
    sourceWorkspaceId !== null &&
    state.workspaceId === sourceWorkspaceId
  );
}

/**
 * Fires when one of `scopes` leaves a managed route that running work may have
 * started on. Without scopes it fires for any of them.
 */
export function subscribeInferenceRouteChange(
  listener: () => void,
  scopes?: InferenceScope | readonly InferenceScope[]
): () => void {
  const entry = { scopes: scopes === undefined ? null : routeScopes(scopes), listener };
  inferenceRouteListeners.add(entry);
  return () => {
    inferenceRouteListeners.delete(entry);
  };
}
