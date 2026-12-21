import React, { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Check, Loader2, Sparkles } from "../icons";
import { Button } from "../ui/button";
import ImportPreviewDialog from "./ImportPreviewDialog";
import { useCompetitorImport } from "./useCompetitorImport";

/**
 * Compact, non-blocking switcher prompt shown during onboarding only when a
 * third-party dictation competitor (Wispr Flow, Superwhisper, VoiceInk, or
 * Aqua Voice) is detected locally. Excludes built-in macOS Text Replacements so
 * non-switchers on macOS are not prompted.
 */
const ONBOARDING_EXCLUDED_SOURCES = new Set(["macos-text-replacements"]);

export default function OnboardingImportCard(): React.ReactElement | null {
  const { t } = useTranslation();
  const [detectedIds, setDetectedIds] = useState<string[]>([]);
  const [importedIds, setImportedIds] = useState<Set<string>>(() => new Set());
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  const { state, rendererPlan, startImport, toggleEntity, confirmImport, closeDialog } =
    useCompetitorImport({
      onError: (_title, description) => setErrorMessage(description),
      onComplete: (summary) => {
        setErrorMessage(null);
        setImportedIds((prev) => new Set(prev).add(summary.sourceId));
      },
    });

  useEffect(() => {
    let cancelled = false;
    void window.electronAPI
      ?.importerDetectInstalled?.()
      .then((res) => {
        if (!cancelled && res?.success && Array.isArray(res.detected)) {
          setDetectedIds(
            res.detected
              .map((entry) => entry.sourceId)
              .filter((id) => !ONBOARDING_EXCLUDED_SOURCES.has(id))
          );
        }
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, []);

  if (detectedIds.length === 0) return null;

  const pickingSourceId = state.phase === "picking" ? state.sourceId : null;

  return (
    <div className="shrink-0 rounded-xl border border-[var(--onboarding-control-border)] bg-[var(--onboarding-surface)] px-3.5 py-2.5">
      <div className="flex items-center gap-1.5 text-xs font-medium text-[var(--onboarding-text-primary)]">
        <Sparkles className="size-3.5 shrink-0 text-[var(--onboarding-accent)]" />
        <span>{t("settings.competitorImport.onboarding.title")}</span>
      </div>
      <p className="mt-0.5 text-[11px] leading-relaxed text-[var(--onboarding-text-secondary)]">
        {t("settings.competitorImport.onboarding.description")}
      </p>
      <div className="mt-2 flex flex-wrap gap-1.5">
        {detectedIds.map((sourceId) => {
          const done = importedIds.has(sourceId);
          const busy = pickingSourceId === sourceId;
          return (
            <Button
              key={sourceId}
              type="button"
              variant="outline"
              size="sm"
              className="h-7 gap-1.5 text-xs"
              disabled={pickingSourceId !== null}
              onClick={() => {
                setErrorMessage(null);
                void startImport(sourceId, "auto");
              }}
            >
              {busy ? (
                <Loader2 className="size-3 animate-spin" />
              ) : done ? (
                <Check className="size-3 text-green" />
              ) : null}
              <span>
                {t("settings.competitorImport.quickImport", {
                  source: t(`settings.competitorImport.sources.${sourceId}.name`, {
                    defaultValue: sourceId,
                  }),
                })}
              </span>
            </Button>
          );
        })}
      </div>
      {errorMessage && (
        <p role="alert" className="mt-1.5 text-[11px] text-red">
          {errorMessage}
        </p>
      )}
      <ImportPreviewDialog
        state={state}
        rendererPlan={rendererPlan}
        onToggleEntity={toggleEntity}
        onConfirm={() => void confirmImport()}
        onClose={closeDialog}
        contentClassName="z-[70]"
        overlayClassName="z-[70]"
      />
    </div>
  );
}
