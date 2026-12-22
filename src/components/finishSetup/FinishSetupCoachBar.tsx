import type { ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { ArrowLeft, ArrowRight, Check, X } from "../icons";
import { Button } from "../ui/button";
import { Tooltip } from "../ui/tooltip";
import { BIDI_VALUE_TOKEN, BidiInterpolatedText } from "../ui/BidiInterpolatedText";
import { cn } from "../lib/utils";
import type { FinishSetupStepId } from "./finishSetupState";

interface FinishSetupCoachBarProps {
  stepId: FinishSetupStepId;
  isDone: boolean;
  hasNextStep: boolean;
  userName?: string | null;
  waylandXWaylandOnly?: boolean;
  onReturnToGuide: () => void;
  onNextStep: () => void;
  onDismiss: () => void;
}

export default function FinishSetupCoachBar({
  stepId,
  isDone,
  hasNextStep,
  userName,
  waylandXWaylandOnly = false,
  onReturnToGuide,
  onNextStep,
  onDismiss,
}: FinishSetupCoachBarProps): ReactElement {
  const { t } = useTranslation();
  const displayName = userName?.trim() || "";

  const renderMessage = () => {
    if (isDone) {
      return t(`finishSetup.coach.${stepId}.done`);
    }
    if (stepId === "dictionary" && displayName) {
      return (
        <BidiInterpolatedText
          text={t("finishSetup.coach.dictionary.promptWithName", { name: BIDI_VALUE_TOKEN })}
          value={displayName}
          dir="auto"
        />
      );
    }
    if (stepId === "transforms" && waylandXWaylandOnly) {
      return t("finishSetup.coach.transforms.promptWayland");
    }
    return t(`finishSetup.coach.${stepId}.prompt`);
  };

  return (
    <div className="pointer-events-none absolute inset-x-4 bottom-4 z-30 flex justify-center">
      <div
        role="status"
        className={cn(
          "pointer-events-auto flex w-full max-w-2xl flex-wrap items-center justify-between gap-2.5 rounded-2xl border bg-surface-secondary px-4 py-2.5 shadow-lg transition-colors sm:flex-nowrap",
          isDone ? "border-green/50" : "border-brand-solid/35"
        )}
      >
        <div className="flex min-w-0 flex-1 items-center gap-2.5">
          {isDone ? (
            <span className="flex size-5 shrink-0 items-center justify-center rounded-full bg-green-solid text-on-solid">
              <Check size={11} strokeWidth={3} aria-hidden="true" />
            </span>
          ) : (
            <span aria-hidden="true" className="size-2 shrink-0 rounded-full bg-brand-solid" />
          )}
          <span className="text-xs leading-snug text-primary">{renderMessage()}</span>
        </div>

        <div className="flex shrink-0 items-center gap-1.5">
          {isDone ? (
            <Button size="sm" className="h-7 gap-1 px-3 text-xs" onClick={onNextStep}>
              {hasNextStep ? t("finishSetup.coach.nextStep") : t("finishSetup.coach.allDone")}
              {hasNextStep && (
                <ArrowRight size={12} aria-hidden="true" className="rtl:rotate-180" />
              )}
            </Button>
          ) : (
            <Button
              variant="ghost"
              size="sm"
              className="h-7 gap-1 px-2.5 text-xs text-secondary hover:text-primary"
              onClick={onReturnToGuide}
            >
              <ArrowLeft size={12} aria-hidden="true" className="rtl:rotate-180" />
              {t("finishSetup.title")}
            </Button>
          )}
          <Tooltip content={t("finishSetup.coach.hideTip")}>
            <button
              type="button"
              onClick={onDismiss}
              aria-label={t("finishSetup.coach.hideTip")}
              className="rounded-md p-1 text-secondary transition-colors hover:bg-state-hover hover:text-primary focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-brand-solid/30"
            >
              <X size={13} aria-hidden="true" />
            </button>
          </Tooltip>
        </div>
      </div>
    </div>
  );
}
