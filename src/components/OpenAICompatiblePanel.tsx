import {
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
  type FocusEvent,
  type ReactNode,
} from "react";
import { useTranslation } from "react-i18next";
import { Button } from "./ui/button";
import ModelCardList from "./ui/ModelCardList";
import SearchableModelList, { MODEL_SEARCH_THRESHOLD } from "./ui/SearchableModelList";
import { buildApiUrl, getModelListBaseCandidates, normalizeBaseUrl } from "../config/constants";
import { isSecureHttpEndpoint } from "../utils/urlUtils";
import { resolveApiKey } from "../utils/resolveApiKey";
import { GetApiKeyLink } from "./ui/GetApiKeyLink";
import { ConnectionCheckAnnouncer } from "./ui/ConnectionCheckAnnouncer";
import { ProviderCheckField } from "./ui/ProviderCheckField";
import SecretRefErrorText from "./ui/SecretRefErrorText";
import { usePanelVisible } from "./ui/usePanelVisible";
import { isWindowSwitchBlur, useFocusHold } from "../hooks/useFocusHold";
import { useConnectionAutoCheck } from "../hooks/useConnectionAutoCheck";
import { credentialDraftRefused, useCredentialDraft } from "../hooks/useCredentialDraft";
import { useTypingPause } from "../hooks/useTypingPause";
import { offersOpenRouterModel, openRouterModelList } from "../utils/openRouterModels";
import type { ModelCapability } from "../config/inferenceScopes";

interface ModelOption {
  value: string;
  label: string;
  description?: string;
  ownedBy?: string;
  eligibleForScope: boolean;
}

const EMPTY_MODEL_OPTIONS: ModelOption[] = [];

interface OpenAICompatiblePanelProps {
  baseUrl: string;
  setBaseUrl: (value: string) => void;
  apiKey: string;
  setApiKey: (value: string) => void;
  model: string;
  setModel: (value: string) => void;
  defaultBaseUrl?: string;
  baseUrlPlaceholder?: string;
  helpExamples?: ReactNode;
  // Hide the endpoint editor when the URL is fixed by the caller (e.g. OpenRouter).
  lockedBaseUrl?: boolean;
  // Providers whose /models is public but whose inference needs a key.
  apiKeyRequired?: boolean;
  getKeyUrl?: string;
  // The connection the panel checks: the user's own server, or OpenRouter.
  provider?: "custom" | "openrouter";
  // What the scope's requests need; OpenRouter's list leaves out models without it.
  modelNeeds?: readonly ModelCapability[];
}

export default function OpenAICompatiblePanel({
  baseUrl,
  setBaseUrl,
  apiKey: savedApiKey,
  setApiKey,
  model,
  setModel,
  defaultBaseUrl,
  baseUrlPlaceholder = "https://api.openai.com/v1",
  helpExamples,
  lockedBaseUrl = false,
  apiKeyRequired = false,
  getKeyUrl,
  provider = "custom",
  modelNeeds,
}: OpenAICompatiblePanelProps) {
  const { t } = useTranslation();
  const [draft, setDraft] = useState<string | null>(null);
  const draftBase = draft ?? baseUrl;
  const [catalog, setCatalog] = useState<{
    owner: string;
    endpoint: string;
    options: ModelOption[];
    loading: boolean;
    error: { key: string } | { message: string } | null;
  }>({ owner: "", endpoint: "", options: [], loading: false, error: null });
  const requestRef = useRef(0);
  const activeRequestRef = useRef<{ owner: string; controller: AbortController } | null>(null);
  const liveRef = useRef(false);
  const lastStartedEndpointRef = useRef<string | null>(null);
  const keyDraft = useCredentialDraft();
  const apiKey = keyDraft.value("apiKey", savedApiKey);
  // OpenRouter's tested list supplies the recommendation ranking for this scope.
  const testedModels = provider === "openrouter" ? openRouterModelList(modelNeeds) : null;
  useEffect(() => {
    liveRef.current = true;
    const requests = requestRef;
    return () => {
      liveRef.current = false;
      activeRequestRef.current?.controller.abort();
      activeRequestRef.current = null;
      requests.current++;
    };
  }, []);
  const completedOwnerRef = useRef<string | null>(null);
  // The list reads the model and the address setter through refs, so neither a pick nor a
  // parent's new setter on each render reloads it.
  const modelRef = useRef(model);
  const setBaseUrlRef = useRef(setBaseUrl);
  useEffect(() => {
    modelRef.current = model;
    setBaseUrlRef.current = setBaseUrl;
  }, [model, setBaseUrl]);
  const normalizedBase = normalizeBaseUrl(baseUrl);
  const committedKey = savedApiKey.trim();
  const visible = usePanelVisible();
  const editing = useFocusHold();
  // An address with no http:// or https:// is left to the model list, which says so.
  const checkReady =
    provider === "openrouter" ? Boolean(apiKey.trim()) : normalizedBase.includes("://");
  // The address applies when its field is left, so it is never half-typed here.
  const delayMs = useTypingPause({
    typed: apiKey,
    context: JSON.stringify([provider, normalizedBase, model, visible]),
    held: editing.held,
  });
  const check = useConnectionAutoCheck({
    // The model is this panel's own (or "" under a tab that is only browsed), so a saved model
    // the server no longer lists fails as modelNotFound.
    config: { scope: "reasoning", provider, baseUrl: normalizedBase, apiKey, model },
    // A hidden panel is not ready to ask; a shown one asks again, and the main process answers
    // a check it remembers at once.
    ready: checkReady && visible,
    delayMs,
  });
  const credentialRevision = check.credentialRevision;
  // Memory-only ownership; bound to the committed key and referenced secret revision
  // so live/refused drafts never blank models while target secret rotations trigger a reload.
  const owner = JSON.stringify([normalizedBase, committedKey, lockedBaseUrl, credentialRevision]);
  // A key saved for the same address keeps its list on screen (and the search typed into it)
  // until the reload answers.
  const endpoint = JSON.stringify([normalizedBase, lockedBaseUrl]);
  const modelOptions = catalog.endpoint === endpoint ? catalog.options : EMPTY_MODEL_OPTIONS;
  const modelsLoading = catalog.owner === owner && catalog.loading;
  const modelsError =
    catalog.owner === owner && catalog.error
      ? "key" in catalog.error
        ? t(catalog.error.key)
        : catalog.error.message
      : null;

  const followKeyDraft = keyDraft.follow;
  const refused = credentialDraftRefused(provider, check.failure?.errorCode);
  useEffect(() => {
    followKeyDraft({
      phase: check.phase,
      checked: { apiKey },
      refused,
      credentialRevision,
    });
  }, [check.phase, credentialRevision, apiKey, refused, followKeyDraft]);

  const hasBase = normalizedBase !== "";
  const trimmedDraft = draftBase.trim();
  const hasSavedBase = Boolean((baseUrl || "").trim());
  const isDraftDirty = trimmedDraft !== (baseUrl || "").trim();
  // The status describes the applied address, so it waits while another one is typed.
  const endpointCheck = isDraftDirty ? { ...check, phase: "idle" as const, failure: null } : check;
  const failureReason =
    !apiKey.trim() && check.failure?.errorCode === "credentialsRejected"
      ? t("reasoning.custom.endpointUnauthorized")
      : undefined;
  // While the check covers the address, its reason under the field replaces the list's line.
  const listErrorShown =
    Boolean(modelsError) && (lockedBaseUrl || !checkReady || check.phase === "connected");
  const keyLabel = t(apiKeyRequired ? "common.apiKey" : "reasoning.custom.apiKeyOptional");

  const loadRemoteModels = useCallback(
    async (baseOverride = normalizedBase) => {
      if (!liveRef.current) return;
      const normalized = normalizeBaseUrl(baseOverride);
      const requestOwner = JSON.stringify([
        normalized,
        committedKey,
        lockedBaseUrl,
        credentialRevision,
      ]);
      const requestEndpoint = JSON.stringify([normalized, lockedBaseUrl]);
      lastStartedEndpointRef.current = requestEndpoint;
      activeRequestRef.current?.controller.abort();
      completedOwnerRef.current = null;
      const request = ++requestRef.current;
      const isCurrent = () => liveRef.current && request === requestRef.current;
      const controller = new AbortController();
      activeRequestRef.current = { owner: requestOwner, controller };
      setCatalog((previous) => ({
        owner: requestOwner,
        endpoint: requestEndpoint,
        options: previous.endpoint === requestEndpoint ? previous.options : [],
        loading: !!normalized,
        error: null,
      }));
      if (!normalized) return;
      const invalidKey = !normalized.includes("://")
        ? "reasoning.custom.endpointWithProtocol"
        : !isSecureHttpEndpoint(normalized)
          ? "reasoning.custom.httpsRequired"
          : null;
      if (invalidKey) {
        setCatalog({
          owner: requestOwner,
          endpoint: requestEndpoint,
          options: [],
          loading: false,
          error: { key: invalidKey },
        });
        return;
      }

      let resolvedKey = "";
      try {
        // The field keeps a $VAR reference as typed; only the request gets its expansion.
        resolvedKey = committedKey ? await resolveApiKey(committedKey) : "";
        if (!isCurrent()) return;
        const headers: Record<string, string> = {};
        if (committedKey && !resolvedKey) {
          throw new Error(t("onboarding.rehaul.provider.errors.secretRefUnset"));
        }
        if (resolvedKey) {
          headers.Authorization = `Bearer ${resolvedKey}`;
        }

        const fetchModelOptions = async (base: string): Promise<ModelOption[]> => {
          const response = await fetch(buildApiUrl(base, "/models"), {
            method: "GET",
            headers,
            signal: controller.signal,
          });

          if (!response.ok) {
            const errorText = await response.text().catch(() => "");
            const summary = errorText
              ? `${response.status} ${errorText.slice(0, 200)}`
              : `${response.status} ${response.statusText}`;
            throw new Error(summary.trim());
          }

          const payload = await response.json().catch(() => ({}));
          const rawModels = Array.isArray(payload?.data)
            ? payload.data
            : Array.isArray(payload?.models)
              ? payload.models
              : [];

          const options = (rawModels as Array<Record<string, unknown>>)
            .map((item): ModelOption | null => {
              // Coerce fields defensively: non-conformant endpoints may return
              // numeric ids or object descriptions, which would crash the render.
              const rawValue = item?.id ?? item?.name;
              if (rawValue === undefined || rawValue === null || rawValue === "") return null;
              const value = String(rawValue);
              const ownedBy = typeof item?.owned_by === "string" ? item.owned_by : undefined;
              const description =
                typeof item?.description === "string" ? item.description : undefined;
              return {
                value,
                label: value,
                description,
                ownedBy,
                eligibleForScope:
                  provider !== "openrouter" || offersOpenRouterModel(item, modelNeeds),
              };
            })
            .filter(
              (option): option is ModelOption =>
                option !== null && (option.eligibleForScope || option.value === modelRef.current)
            );
          // A saved pick that is off the list ranks -1, so it leads.
          return testedModels
            ? options.sort((a, b) => testedModels.indexOf(a.value) - testedModels.indexOf(b.value))
            : options;
        };

        // When the entered base yields no models, fall back through sibling
        // bases and adopt the working one so inference targets it too.
        const candidates = lockedBaseUrl ? [normalized] : getModelListBaseCandidates(normalized);
        let mapped: ModelOption[] = [];
        let resolvedBase = normalized;
        let primaryError: Error | null = null;

        for (const candidate of candidates) {
          if (!isCurrent()) return;
          try {
            const options = await fetchModelOptions(candidate);
            if (options.length > 0) {
              mapped = options;
              resolvedBase = candidate;
              break;
            }
          } catch (error) {
            if (candidate === normalized) primaryError = error as Error;
          }
        }

        if (mapped.length === 0 && primaryError) throw primaryError;

        if (!isCurrent()) return;
        const resolvedOwner = JSON.stringify([
          resolvedBase,
          committedKey,
          lockedBaseUrl,
          credentialRevision,
        ]);
        completedOwnerRef.current = resolvedOwner;
        setCatalog({
          owner: resolvedOwner,
          endpoint: JSON.stringify([resolvedBase, lockedBaseUrl]),
          options: mapped,
          loading: false,
          error: null,
        });
        // Discovery never clears a manually entered model ID or endpoint draft.
        if (resolvedBase !== normalized) {
          activeRequestRef.current = { owner: resolvedOwner, controller };
          setBaseUrlRef.current(resolvedBase);
        }
      } catch (error) {
        if (!isCurrent()) return;
        completedOwnerRef.current = requestOwner;
        const message = error instanceof Error ? error.message : "";
        setCatalog({
          owner: requestOwner,
          endpoint: requestEndpoint,
          options: [],
          loading: false,
          error:
            /\b(401|403)\b/.test(message) && !resolvedKey
              ? { key: "reasoning.custom.endpointUnauthorized" }
              : message
                ? { message }
                : { key: "reasoning.custom.unableToLoadModels" },
        });
      }
    },
    [
      normalizedBase,
      committedKey,
      lockedBaseUrl,
      credentialRevision,
      provider,
      modelNeeds,
      testedModels,
      t,
    ]
  );

  // Automatic discovery synchronizes the committed configuration with a
  // remote catalog. Explicit Apply/Reset/Refresh requests stay in their events.
  // When only the credential changes on the same endpoint, wait for the
  // connection check to settle before reloading so a half-verified credential
  // or unset $VAR reference never triggers a wasted /models request.
  const hasConnectionCheck =
    typeof window !== "undefined" &&
    typeof window.electronAPI?.testProviderConnection === "function";
  const checkPending =
    hasConnectionCheck && (check.phase === "waiting" || check.phase === "checking");
  useEffect(() => {
    if (!visible || isDraftDirty) return;
    if (completedOwnerRef.current === owner || activeRequestRef.current?.owner === owner) return;
    if (lastStartedEndpointRef.current === endpoint && checkPending) return;
    void loadRemoteModels();
  }, [owner, endpoint, loadRemoteModels, visible, isDraftDirty, checkPending]);

  // Committing the draft can reuse an explicit request with the same endpoint and key.
  useEffect(() => {
    if (!visible || isDraftDirty) return;
    const requests = requestRef;
    return () => {
      const active = activeRequestRef.current;
      if (active?.owner === owner) {
        active.controller.abort();
        activeRequestRef.current = null;
        requests.current++;
        setCatalog((previous) =>
          previous.owner === owner && previous.loading ? { ...previous, loading: false } : previous
        );
      }
    };
  }, [owner, loadRemoteModels, visible, isDraftDirty]);

  const applyBase = () => {
    const normalized = trimmedDraft ? normalizeBaseUrl(trimmedDraft) : trimmedDraft;
    setDraft(null);
    setBaseUrl(normalized);
    void loadRemoteModels(normalized);
  };

  const handleBlur = (event: FocusEvent<HTMLInputElement>) => {
    // Switching to another app blurs the field mid-edit; the address applies once it is left.
    if (isWindowSwitchBlur(event)) return;
    if (trimmedDraft && isDraftDirty) applyBase();
  };

  const handleReset = () => {
    const target = defaultBaseUrl ?? "";
    setDraft(null);
    setBaseUrl(target);
    void loadRemoteModels(target);
  };

  const handleRefresh = () => {
    if (isDraftDirty) {
      applyBase();
      return;
    }
    if (!trimmedDraft) return;
    void loadRemoteModels();
  };

  // Preserve an incompatible saved pick only while it is selected, without reloading the catalog.
  const displayedModels = useMemo(
    () =>
      isDraftDirty
        ? EMPTY_MODEL_OPTIONS
        : modelOptions
            .filter((option) => option.eligibleForScope || option.value === model)
            .map((option) => ({
              ...option,
              description:
                option.description ||
                (option.ownedBy
                  ? t("reasoning.custom.ownerLabel", { owner: option.ownedBy })
                  : undefined),
            })),
    [isDraftDirty, modelOptions, model, t]
  );
  const queryUrl = buildApiUrl(hasBase ? normalizedBase : baseUrlPlaceholder, "/models");

  return (
    <>
      <ConnectionCheckAnnouncer announcement={check.announcement} />
      {!lockedBaseUrl && (
        <div className="space-y-2" onFocus={editing.onFocus} onBlur={editing.onBlur}>
          <h4 className="font-medium text-primary">{t("reasoning.custom.endpointTitle")}</h4>
          <ProviderCheckField
            aria-label={t("reasoning.custom.endpointTitle")}
            check={endpointCheck}
            failureReason={failureReason}
            value={draftBase}
            onChange={(event) =>
              setDraft(event.target.value.trim() === baseUrl.trim() ? null : event.target.value)
            }
            onBlur={handleBlur}
            placeholder={baseUrlPlaceholder}
            autoComplete="off"
            spellCheck={false}
          />
          {helpExamples ?? (
            <p className="text-xs text-secondary">
              {t("reasoning.custom.endpointExamples")}{" "}
              <code dir="ltr" className="text-brand-solid">
                https://openrouter.ai/api/v1
              </code>{" "}
              (OpenRouter),{" "}
              <code dir="ltr" className="text-brand-solid">
                https://api.together.xyz/v1
              </code>{" "}
              (Together).
            </p>
          )}
        </div>
      )}

      <div className="space-y-2 pt-3" onFocus={editing.onFocus} onBlur={editing.onBlur}>
        <div className="flex items-baseline justify-between">
          <h4 className="font-medium text-primary">{keyLabel}</h4>
          {getKeyUrl && <GetApiKeyLink url={getKeyUrl} />}
        </div>
        <ProviderCheckField
          aria-label={keyLabel}
          // At a fixed address the key completes the connection, so it carries the status.
          check={lockedBaseUrl ? check : undefined}
          invalidOn="credentialsRejected"
          type="password"
          value={apiKey}
          onChange={(event) => keyDraft.change("apiKey", event.target.value.trim(), setApiKey)}
          onBlur={keyDraft.save}
          placeholder={t("apiKeyInput.placeholder")}
          autoComplete="off"
          spellCheck={false}
        />
        <SecretRefErrorText code={keyDraft.error("apiKey")} />
        {!apiKeyRequired && (
          <p className="text-xs text-secondary/70 mt-1">{t("reasoning.custom.apiKeyHelp")}</p>
        )}
        {apiKeyRequired && !apiKey.trim() && (
          <p className="text-xs text-amber">{t("reasoning.custom.keyRequiredHint")}</p>
        )}
      </div>

      <div className="space-y-2 pt-3">
        <div className="flex items-center justify-between">
          <h4 className="text-sm font-medium text-primary">{t("reasoning.availableModels")}</h4>
          <div className="flex gap-2">
            {defaultBaseUrl !== undefined && (
              <Button
                type="button"
                size="sm"
                variant="outline"
                onClick={handleReset}
                className="text-xs"
              >
                {t("common.reset")}
              </Button>
            )}
            <Button
              type="button"
              size="sm"
              variant="outline"
              onClick={handleRefresh}
              disabled={modelsLoading || (!trimmedDraft && !hasSavedBase)}
              className="text-xs"
            >
              {modelsLoading
                ? t("common.loading")
                : isDraftDirty
                  ? t("reasoning.custom.applyAndRefresh")
                  : t("common.refresh")}
            </Button>
          </div>
        </div>
        <p className="text-xs text-secondary">
          {t("reasoning.custom.queryPrefix")}{" "}
          <code dir="ltr" className="break-all">
            {queryUrl}
          </code>{" "}
          {t("reasoning.custom.querySuffix")}
        </p>
        {isDraftDirty && (
          <p className="text-xs text-brand-solid">{t("reasoning.custom.modelsReloadHint")}</p>
        )}
        {!hasBase && <p className="text-xs text-amber">{t("reasoning.custom.enterEndpoint")}</p>}
        {hasBase && (
          <>
            {modelsLoading && (
              <p className="text-xs text-brand-solid">{t("reasoning.custom.fetchingModels")}</p>
            )}
            {listErrorShown && <p className="text-xs text-red">{modelsError}</p>}
            {!modelsLoading && !modelsError && modelOptions.length === 0 && (
              <p className="text-xs text-amber">{t("reasoning.custom.noModels")}</p>
            )}
            {!modelsLoading && displayedModels.length > 0 && !model && (
              <p className="text-xs text-amber">{t("reasoning.custom.selectModelHint")}</p>
            )}
          </>
        )}
        {displayedModels.length > 0 &&
        (displayedModels.length > MODEL_SEARCH_THRESHOLD || Boolean(testedModels)) ? (
          <SearchableModelList
            models={displayedModels}
            selectedModel={model}
            onModelSelect={setModel}
            modelRanking={testedModels ?? undefined}
          />
        ) : (
          <ModelCardList
            models={displayedModels}
            selectedModel={model}
            onModelSelect={setModel}
            truncateDescription
          />
        )}
      </div>
    </>
  );
}
