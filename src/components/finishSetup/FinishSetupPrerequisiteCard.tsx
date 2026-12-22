import { Fragment, useEffect, useRef, useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { AlertCircle, Check, Download, Loader2, X } from "../icons";
import { Button } from "../ui/button";
import { BIDI_VALUE_TOKEN, BidiInterpolatedText } from "../ui/BidiInterpolatedText";
import { useToast } from "../ui/useToast";
import { useAuth } from "../../hooks/useAuth";
import { useModelDownload } from "../../hooks/useModelDownload";
import {
  claimLocalSetupDownload,
  releaseLocalSetupDownload,
} from "../onboarding/localSetupDownloadClaims";
import { isAgentAllowed, isModeAllowedByPolicy } from "../../stores/policyRules";
import { usePolicyStore } from "../../stores/policyStore";
import { useSettingsStore } from "../../stores/settingsStore";
import { turnOnDictationCleanup } from "../toneStyle/dictationCleanup";
import logger from "../../utils/logger";
import { applyDownloadedFinishSetupModel, type FinishSetupPrerequisite } from "./finishSetupState";

const BIDI_SECOND_TOKEN = "__OPENWHISPR_BIDI_VALUE_2__";

function renderTwoBidiValues(text: string, first: string, second: string): ReactElement {
  return (
    <>
      {text.split(BIDI_VALUE_TOKEN).map((chunk, i, firstParts) => (
        <Fragment key={i}>
          {chunk.split(BIDI_SECOND_TOKEN).map((sub, j, secondParts) => (
            <Fragment key={j}>
              {sub}
              {j < secondParts.length - 1 && <bdi dir="ltr">{second}</bdi>}
            </Fragment>
          ))}
          {i < firstParts.length - 1 && <bdi dir="ltr">{first}</bdi>}
        </Fragment>
      ))}
    </>
  );
}

interface FinishSetupPrerequisiteCardProps {
  prerequisite: FinishSetupPrerequisite;
  onOpenSettings: (section?: string, subTab?: string) => void;
}

export default function FinishSetupPrerequisiteCard({
  prerequisite,
  onOpenSettings,
}: FinishSetupPrerequisiteCardProps): ReactElement {
  const { t } = useTranslation();
  const { toast } = useToast();
  const { isSignedIn, isOfflineAccount } = useAuth();
  const canUseCloud = isSignedIn && !isOfflineAccount;
  const [startingModelId, setStartingModelId] = useState<string | null>(null);
  const downloadingVulkanRef = useRef(false);
  const [downloadedModelIds, setDownloadedModelIds] = useState<ReadonlySet<string>>(
    () => new Set()
  );

  const llmDownloader = useModelDownload({
    modelType: "llm",
    showErrorDialog: false,
  });

  const candidateModelId = prerequisite.kind === "downloadLocalModel" ? prerequisite.modelId : null;

  // Check whether the recommended local model is already on disk so we can offer
  // instant one-click activation instead of re-downloading.
  useEffect(() => {
    if (!candidateModelId) return;
    let cancelled = false;
    void window.electronAPI
      ?.modelGetAll?.()
      .then((models) => {
        if (cancelled || !Array.isArray(models)) return;
        const ready = new Set<string>();
        for (const model of models) {
          if (model.isDownloaded) ready.add(model.id);
        }
        setDownloadedModelIds(ready);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [candidateModelId]);

  const handleActivateExistingModel = (
    rowKind: "cleanup" | "assistant",
    modelId: string,
    replaceCleanup: boolean
  ) => {
    if (applyDownloadedFinishSetupModel(rowKind, modelId, { replaceCleanup })) {
      toast({
        title: t("finishSetup.prereq.modelReadyToast"),
        variant: "success",
      });
    }
  };

  const handleDownloadModel = async (
    prereq: Extract<FinishSetupPrerequisite, { kind: "downloadLocalModel" }>
  ) => {
    const { rowKind, modelId, replaceCleanup, graphicsPack } = prereq;
    setStartingModelId(modelId);
    const llmClaim = { kind: "llm" as const, id: modelId };
    claimLocalSetupDownload(llmClaim);
    try {
      if (graphicsPack) {
        const vulkanStatus = await window.electronAPI
          ?.getLlamaVulkanStatus?.()
          .catch(() => undefined);
        if (!vulkanStatus?.downloaded) {
          claimLocalSetupDownload(graphicsPack);
          downloadingVulkanRef.current = true;
          try {
            const packResult = await window.electronAPI?.downloadLlamaVulkanBinary?.();
            if (packResult?.cancelled) return;
            if (packResult && packResult.success !== true) {
              logger.warn(
                "Finish setup graphics pack download failed; falling back to CPU",
                { error: packResult.error ?? "unknown" },
                "finish-setup"
              );
            }
          } finally {
            downloadingVulkanRef.current = false;
            releaseLocalSetupDownload(graphicsPack);
          }
        }
      }

      const ok = await llmDownloader.downloadModel(modelId);
      if (ok) {
        setDownloadedModelIds((prev) => new Set(prev).add(modelId));
        applyDownloadedFinishSetupModel(rowKind, modelId, { replaceCleanup });
        toast({
          title: t("finishSetup.prereq.modelReadyToast"),
          variant: "success",
        });
      }
    } finally {
      releaseLocalSetupDownload(llmClaim);
      setStartingModelId((current) => (current === modelId ? null : current));
    }
  };

  const handleCancelDownload = async (modelId: string) => {
    if (downloadingVulkanRef.current) {
      void window.electronAPI?.cancelLlamaVulkanDownload?.().catch(() => {});
    }
    await llmDownloader.cancelDownload(modelId);
  };

  const handleSwitchToCloud = () => {
    const policy = usePolicyStore.getState();
    if (policy.localOnly || !isModeAllowedByPolicy(policy, "llm", "openwhispr")) {
      return;
    }
    const settings = useSettingsStore.getState();
    settings.setCloudReasoningForAllScopes({
      cleanupCloudMode: "openwhispr",
      cleanupProvider: "openwhispr",
    });
    settings.setUseCleanupModel(true);
    if (isAgentAllowed(policy)) {
      settings.setUseDictationAgent(true);
    }
    toast({
      title: t("finishSetup.prereq.switchedToCloudToast"),
      variant: "success",
    });
  };

  if (prerequisite.kind === "cleanupOff") {
    return (
      <div className="rounded-2xl border border-amber bg-amber-surface p-4 space-y-3">
        <div className="flex items-start gap-2.5">
          <AlertCircle size={15} className="mt-0.5 shrink-0 text-amber" />
          <div className="min-w-0">
            <p className="text-xs font-semibold text-amber">
              {t("finishSetup.prereq.cleanupOffTitle")}
            </p>
            <p className="mt-1 text-xs leading-relaxed text-secondary">
              {t("finishSetup.prereq.cleanupOffBody")}
            </p>
          </div>
        </div>
        <Button
          size="sm"
          className="h-8 text-xs"
          onClick={() => {
            turnOnDictationCleanup();
            toast({ title: t("finishSetup.prereq.cleanupEnabledToast"), variant: "success" });
          }}
        >
          {t("finishSetup.prereq.turnOnCleanup")}
        </Button>
      </div>
    );
  }

  if (prerequisite.kind === "agentOff") {
    return (
      <div className="rounded-2xl border border-amber bg-amber-surface p-4 space-y-3">
        <div className="flex items-start gap-2.5">
          <AlertCircle size={15} className="mt-0.5 shrink-0 text-amber" />
          <div className="min-w-0">
            <p className="text-xs font-semibold text-amber">
              {t("finishSetup.prereq.agentOffTitle")}
            </p>
            <p className="mt-1 text-xs leading-relaxed text-secondary">
              {t("finishSetup.prereq.agentOffBody")}
            </p>
          </div>
        </div>
        <Button
          size="sm"
          className="h-8 text-xs"
          onClick={() => {
            useSettingsStore.getState().setUseDictationAgent(true);
            toast({ title: t("finishSetup.prereq.agentEnabledToast"), variant: "success" });
          }}
        >
          {t("finishSetup.prereq.turnOnAgent")}
        </Button>
      </div>
    );
  }

  if (prerequisite.kind === "managedError") {
    return (
      <div className="rounded-2xl border border-amber bg-amber-surface p-4 space-y-3">
        <div className="flex items-start gap-2.5">
          <AlertCircle size={15} className="mt-0.5 shrink-0 text-amber" />
          <div className="min-w-0">
            <p className="text-xs font-semibold text-amber">
              {t("finishSetup.prereq.managedErrorTitle")}
            </p>
            <p className="mt-1 text-xs leading-relaxed text-secondary">
              {t("finishSetup.prereq.managedErrorBody")}
            </p>
          </div>
        </div>
        <Button
          size="sm"
          className="h-8 text-xs"
          onClick={() => onOpenSettings("llms", prerequisite.settingsSubTab)}
        >
          {t("finishSetup.prereq.openModelSettings")}
        </Button>
      </div>
    );
  }

  if (prerequisite.kind === "needsVisionModel") {
    const canSwitchCloudNow = prerequisite.cloudAllowed && canUseCloud;
    const canOfferSignIn = prerequisite.cloudAllowed && !canUseCloud;

    return (
      <div className="rounded-2xl border border-amber bg-amber-surface p-4 space-y-3">
        <div className="flex items-start gap-2.5">
          <AlertCircle size={15} className="mt-0.5 shrink-0 text-amber" />
          <div className="min-w-0">
            <p className="text-xs font-semibold text-amber">
              {t("finishSetup.prereq.needsVisionTitle")}
            </p>
            <p className="mt-1 text-xs leading-relaxed text-secondary">
              {prerequisite.cloudAllowed
                ? t("finishSetup.prereq.needsVisionBody")
                : t("finishSetup.prereq.needsVisionBodyNoCloud")}
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canSwitchCloudNow && (
            <Button size="sm" className="h-8 text-xs" onClick={handleSwitchToCloud}>
              {t("finishSetup.prereq.useCloud")}
            </Button>
          )}
          {canOfferSignIn && (
            <Button size="sm" className="h-8 text-xs" onClick={() => onOpenSettings("account")}>
              {t("finishSetup.prereq.signInAction")}
            </Button>
          )}
          <Button
            variant={canSwitchCloudNow || canOfferSignIn ? "outline" : "default"}
            size="sm"
            className="h-8 text-xs"
            onClick={() => onOpenSettings("llms", prerequisite.settingsSubTab)}
          >
            {t("finishSetup.prereq.openModelSettings")}
          </Button>
        </div>
      </div>
    );
  }

  if (prerequisite.kind === "downloadLocalModel") {
    const activeDownload = llmDownloader.downloads[prerequisite.modelId];
    const downloadError = llmDownloader.downloadErrors[prerequisite.modelId];
    const isDownloading = Boolean(activeDownload) || startingModelId === prerequisite.modelId;
    const isAlreadyDownloaded = downloadedModelIds.has(prerequisite.modelId);
    const percent = Math.round(activeDownload?.progress ?? 0);

    return (
      <div className="rounded-2xl border border-amber bg-amber-surface p-4 space-y-3">
        <div className="flex items-start gap-2.5">
          <AlertCircle size={15} className="mt-0.5 shrink-0 text-amber" />
          <div className="min-w-0">
            <p className="text-xs font-semibold text-amber">
              {prerequisite.cleanupOnlyReason
                ? t("finishSetup.prereq.cleanupOnlyTitle")
                : prerequisite.rowKind === "cleanup"
                  ? t("finishSetup.prereq.missingCleanupModelTitle")
                  : t("finishSetup.prereq.missingAssistantModelTitle")}
            </p>
            <p className="mt-1 text-xs leading-relaxed text-secondary">
              {prerequisite.cleanupOnlyReason
                ? t(
                    prerequisite.cloudAllowed
                      ? "finishSetup.prereq.cleanupOnlyBody"
                      : "finishSetup.prereq.cleanupOnlyBodyNoCloud"
                  )
                : prerequisite.rowKind === "cleanup"
                  ? t(
                      prerequisite.cloudAllowed
                        ? "finishSetup.prereq.missingCleanupModelBody"
                        : "finishSetup.prereq.missingCleanupModelBodyNoCloud"
                    )
                  : t(
                      prerequisite.cloudAllowed
                        ? "finishSetup.prereq.missingAssistantModelBody"
                        : "finishSetup.prereq.missingAssistantModelBodyNoCloud"
                    )}
            </p>
          </div>
        </div>

        {isDownloading ? (
          <div className="space-y-2">
            <div className="flex items-center justify-between gap-2 text-xs text-primary">
              <span className="inline-flex min-w-0 items-center gap-1.5">
                <Loader2
                  size={13}
                  aria-hidden="true"
                  className="animate-spin text-brand-solid shrink-0"
                />
                <span className="truncate">
                  <BidiInterpolatedText
                    text={t("finishSetup.prereq.downloadingModel", { model: BIDI_VALUE_TOKEN })}
                    value={prerequisite.modelName}
                  />
                </span>
              </span>
              <div className="flex items-center gap-2 shrink-0">
                <span dir="ltr" className="tabular-nums text-secondary">
                  {percent}%
                </span>
                <button
                  type="button"
                  onClick={() => void handleCancelDownload(prerequisite.modelId)}
                  aria-label={t("common.cancel")}
                  className="rounded p-0.5 text-secondary hover:bg-state-hover hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-solid/30"
                >
                  <X size={13} aria-hidden="true" />
                </button>
              </div>
            </div>
            <div
              role="progressbar"
              aria-valuenow={percent}
              aria-valuemin={0}
              aria-valuemax={100}
              aria-label={prerequisite.modelName}
              className="h-1.5 w-full overflow-hidden rounded-full bg-surface-tertiary"
            >
              <div
                className="h-full rounded-full bg-brand-solid transition-all duration-200"
                style={{ width: `${Math.max(4, percent)}%` }}
              />
            </div>
          </div>
        ) : (
          <div className="flex flex-wrap items-center gap-2">
            {isAlreadyDownloaded ? (
              <Button
                size="sm"
                className="h-8 gap-1.5 text-xs"
                onClick={() =>
                  handleActivateExistingModel(
                    prerequisite.rowKind,
                    prerequisite.modelId,
                    prerequisite.replaceCleanup
                  )
                }
              >
                <Check size={13} />
                <BidiInterpolatedText
                  text={t("finishSetup.prereq.activateDownloaded", { model: BIDI_VALUE_TOKEN })}
                  value={prerequisite.modelName}
                />
              </Button>
            ) : (
              <Button
                size="sm"
                className="h-8 gap-1.5 text-xs"
                onClick={() => void handleDownloadModel(prerequisite)}
              >
                <Download size={13} />
                {renderTwoBidiValues(
                  t("finishSetup.prereq.downloadRecommended", {
                    model: BIDI_VALUE_TOKEN,
                    size: BIDI_SECOND_TOKEN,
                  }),
                  prerequisite.modelName,
                  prerequisite.sizeLabel
                )}
              </Button>
            )}
            {prerequisite.cloudAllowed && canUseCloud ? (
              <Button
                variant="outline"
                size="sm"
                className="h-8 text-xs"
                onClick={handleSwitchToCloud}
              >
                {t("finishSetup.prereq.useCloud")}
              </Button>
            ) : (
              <Button
                variant="outline"
                size="sm"
                className="h-8 text-xs"
                onClick={() => onOpenSettings("llms", prerequisite.settingsSubTab)}
              >
                {t("finishSetup.prereq.openModelSettings")}
              </Button>
            )}
          </div>
        )}

        {downloadError && (
          <p dir="auto" className="text-xs text-red">
            {downloadError}
          </p>
        )}
      </div>
    );
  }

  if (prerequisite.kind === "machineTooSmallForLocal") {
    const canOfferCloud = prerequisite.cloudAllowed && canUseCloud;
    const canOfferSignIn = prerequisite.cloudAllowed && !canUseCloud;
    const titleKey =
      prerequisite.reason === "tooSlow"
        ? "finishSetup.prereq.machineTooSlowTitle"
        : "finishSetup.prereq.machineTooSmallTitle";
    const bodyKey =
      prerequisite.reason === "tooSlow"
        ? prerequisite.cloudAllowed
          ? "finishSetup.prereq.machineTooSlowBody"
          : "finishSetup.prereq.machineTooSlowBodyNoCloud"
        : prerequisite.cloudAllowed
          ? "finishSetup.prereq.machineTooSmallBody"
          : "finishSetup.prereq.machineTooSmallBodyNoCloud";

    return (
      <div className="rounded-2xl border border-amber bg-amber-surface p-4 space-y-3">
        <div className="flex items-start gap-2.5">
          <AlertCircle size={15} className="mt-0.5 shrink-0 text-amber" />
          <div className="min-w-0">
            <p className="text-xs font-semibold text-amber">{t(titleKey)}</p>
            <p className="mt-1 text-xs leading-relaxed text-secondary">
              <BidiInterpolatedText
                text={t(bodyKey, { model: BIDI_VALUE_TOKEN })}
                value={prerequisite.modelName}
              />
            </p>
          </div>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          {canOfferCloud && (
            <Button size="sm" className="h-8 text-xs" onClick={handleSwitchToCloud}>
              {t("finishSetup.prereq.useCloud")}
            </Button>
          )}
          {canOfferSignIn && (
            <Button size="sm" className="h-8 text-xs" onClick={() => onOpenSettings("account")}>
              {t("finishSetup.prereq.signInAction")}
            </Button>
          )}
          <Button
            variant={canOfferCloud || canOfferSignIn ? "outline" : "default"}
            size="sm"
            className="h-8 text-xs"
            onClick={() => onOpenSettings("llms", prerequisite.settingsSubTab)}
          >
            {t("finishSetup.prereq.openModelSettings")}
          </Button>
        </div>
      </div>
    );
  }

  return (
    <div className="rounded-2xl border border-amber bg-amber-surface p-4 space-y-3">
      <div className="flex items-start gap-2.5">
        <AlertCircle size={15} className="mt-0.5 shrink-0 text-amber" />
        <div className="min-w-0">
          <p className="text-xs font-semibold text-amber">
            {prerequisite.signedOutCloud
              ? t("finishSetup.prereq.signInTitle")
              : prerequisite.cleanupOnlyReason
                ? t("finishSetup.prereq.cleanupOnlyTitle")
                : t("finishSetup.prereq.configureModelTitle")}
          </p>
          <p className="mt-1 text-xs leading-relaxed text-secondary">
            {prerequisite.signedOutCloud
              ? t("finishSetup.prereq.signInBody")
              : prerequisite.cleanupOnlyReason
                ? t("finishSetup.prereq.cleanupOnlyBody")
                : t("finishSetup.prereq.configureModelBody")}
          </p>
        </div>
      </div>
      <div className="flex flex-wrap items-center gap-2">
        <Button
          size="sm"
          className="h-8 text-xs"
          onClick={() =>
            prerequisite.signedOutCloud
              ? onOpenSettings("account")
              : onOpenSettings("llms", prerequisite.settingsSubTab)
          }
        >
          {prerequisite.signedOutCloud
            ? t("finishSetup.prereq.signInAction")
            : t("finishSetup.prereq.openModelSettings")}
        </Button>
        {prerequisite.signedOutCloud && (
          <Button
            variant="outline"
            size="sm"
            className="h-8 text-xs"
            onClick={() => onOpenSettings("llms", prerequisite.settingsSubTab)}
          >
            {t("finishSetup.prereq.openModelSettings")}
          </Button>
        )}
      </div>
    </div>
  );
}
