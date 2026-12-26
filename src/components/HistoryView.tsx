import { lazy, memo, Suspense, useCallback, useEffect, useMemo, useState } from "react";
import { useTranslation } from "react-i18next";
import { cn } from "./lib/utils";
import { useUiLocale } from "../hooks/useUiLocale";
import { Button } from "./ui/button";
import { PAGE_CONTENT_WIDTH_CLASS } from "./ui/pageWidth";
import { Loader2, Sparkles, X, Trash2, Archive } from "./icons";
import TranscriptionItem from "./ui/TranscriptionItem";
import ThemedEmptyIllustration from "./ui/ThemedEmptyIllustration";
import DictationHotkeyHint from "./ui/DictationHotkeyHint";
import { BIDI_VALUE_TOKEN, BidiInterpolatedText } from "./ui/BidiInterpolatedText";
import historyEmptyLight from "../assets/empty-states/home-history-light.svg";
import historyEmptyDark from "../assets/empty-states/home-history-dark.svg";
import { formatMmSs } from "../utils/formatDuration";
import type {
  DictationProgress,
  TranscriptionItem as TranscriptionItemType,
} from "../types/electron";
import { formatDateGroup } from "../utils/dateFormatting";
import { useUpcomingEvents } from "../hooks/useUpcomingEvents";
import UpcomingMeetings from "./UpcomingMeetings";
import { useSettingsStore } from "../stores/settingsStore";
import { effectiveLocalHistoryEnabled } from "../stores/policyRules";
import { usePolicyStore } from "../stores/policyStore";
import { useToneStylePrompt } from "../hooks/useToneStylePrompt";
import ToneStyleBanner from "./toneStyle/ToneStyleBanner";
import ToneStyleSetupDialog from "./toneStyle/ToneStyleSetupDialog";
import { turnOnDictationCleanup } from "./toneStyle/dictationCleanup";
import WrappedBanner from "./wrapped/WrappedBanner";
import { isWrapped2026Active, WRAPPED_BANNER_DISMISSED_KEY } from "./wrapped/wrappedSlides";

const WrappedDialog = lazy(() => import("./wrapped/WrappedDialog"));

function HistoryProgress() {
  const { t } = useTranslation();
  const [progress, setProgress] = useState<DictationProgress | null>(null);
  const [now, setNow] = useState(Date.now);

  useEffect(() => {
    // History can open mid-dictation. A later event wins over a pending snapshot.
    let acceptSnapshot = true;
    const unsubscribe = window.electronAPI.onDictationProgress((value) => {
      acceptSnapshot = false;
      setProgress(value);
    });
    void window.electronAPI.getDictationProgress().then((value) => {
      if (acceptSnapshot) setProgress(value);
    });
    return () => {
      acceptSnapshot = false;
      unsubscribe();
    };
  }, []);

  const startedAt = progress?.startedAt;
  useEffect(() => {
    if (!startedAt) return;
    setNow(Date.now());
    const timer = setInterval(() => setNow(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [startedAt]);

  if (!progress) return null;
  return (
    <div
      role="status"
      className="mb-4 flex items-center gap-2.5 rounded-xl border border-default/70 bg-surface-secondary/40 px-4 py-3 text-sm text-primary"
    >
      <Loader2 size={15} aria-hidden className="animate-spin text-brand-solid" />
      {progress.stage === "cleanup"
        ? t("controlPanel.history.cleaningUp")
        : t("controlPanel.history.transcribing")}
      <span aria-hidden className="ms-auto text-xs tabular-nums text-secondary">
        {formatMmSs(Math.max(0, Math.floor((now - progress.startedAt) / 1000)))}
      </span>
    </div>
  );
}

interface HistoryViewProps {
  history: TranscriptionItemType[];
  isLoading: boolean;
  hotkey: string;
  aiCTADismissed: boolean;
  setAiCTADismissed: (dismissed: boolean) => void;
  useCleanupModel: boolean;
  copyToClipboard: (text: string) => void;
  deleteTranscription: (id: number) => void;
  clearAllTranscriptions: () => void;
  onOpenSettings: (section?: string) => void;
  onOpenIntegrations: () => void;
  onShowAudioInFolder: (id: number) => void;
  onRetryCleanup?: (item: TranscriptionItemType) => Promise<void>;
  onRetryTranscription: (id: number, options?: { isRecover?: boolean }) => Promise<void>;
  showDiscarded: boolean;
  onToggleDiscarded: () => void;
  userName?: string | null;
}

function HistoryView({
  history,
  isLoading,
  hotkey,
  aiCTADismissed,
  setAiCTADismissed,
  useCleanupModel,
  copyToClipboard,
  deleteTranscription,
  clearAllTranscriptions,
  onOpenSettings,
  onOpenIntegrations,
  onShowAudioInFolder,
  onRetryCleanup,
  onRetryTranscription,
  showDiscarded,
  onToggleDiscarded,
  userName,
}: HistoryViewProps) {
  const { t } = useTranslation();
  const locale = useUiLocale();
  const personalDataRetentionEnabled = useSettingsStore((s) => s.dataRetentionEnabled);
  const dataRetentionEnabled = usePolicyStore((policyState) =>
    effectiveLocalHistoryEnabled(policyState, personalDataRetentionEnabled)
  );
  const { events, isLoading: eventsLoading, isConnected, mcalNeedsReconnect } = useUpcomingEvents();
  const toneStylePrompt = useToneStylePrompt();
  const [wrappedDismissed, setWrappedDismissed] = useState(
    () => localStorage.getItem(WRAPPED_BANNER_DISMISSED_KEY) === "true"
  );
  const [wrappedOpen, setWrappedOpen] = useState(false);
  const [hasOpenedWrapped, setHasOpenedWrapped] = useState(false);
  const openWrappedDialog = useCallback(() => {
    setHasOpenedWrapped(true);
    setWrappedOpen(true);
  }, []);
  const dismissWrappedBanner = useCallback(() => {
    localStorage.setItem(WRAPPED_BANNER_DISMISSED_KEY, "true");
    setWrappedDismissed(true);
  }, []);
  const firstName = userName?.trim().split(/\s+/)[0];
  const hasHistory = history.length > 0;
  const showWrappedBanner =
    !wrappedDismissed &&
    isWrapped2026Active() &&
    !toneStylePrompt.showBanner &&
    (!isLoading || hasHistory);

  const groupedHistory = useMemo(() => {
    if (history.length === 0) return [];

    const groups: { label: string; items: TranscriptionItemType[] }[] = [];
    let currentLabel: string | null = null;

    for (const item of history) {
      const label = formatDateGroup(item.timestamp, t, locale);

      if (label !== currentLabel) {
        groups.push({ label, items: [item] });
        currentLabel = label;
      } else {
        groups[groups.length - 1].items.push(item);
      }
    }

    return groups;
  }, [history, t, locale]);

  const discardedToggle = (
    <button
      onClick={onToggleDiscarded}
      className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] text-secondary/70 hover:!text-primary hover:!bg-text-primary/5 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-focus/30 transition-all duration-200"
    >
      <Archive size={11} />
      <span>
        {showDiscarded
          ? t("controlPanel.history.discarded.hide")
          : t("controlPanel.history.discarded.show")}
      </span>
    </button>
  );

  return (
    <div className={cn(PAGE_CONTENT_WIDTH_CLASS, "px-6 pt-4 pb-6")}>
      {/* Hidden until the first load settles, so a returning user isn't greeted as new. */}
      <h2 className={cn("mb-4 text-xl text-primary", isLoading && !hasHistory && "invisible")}>
        {firstName ? (
          <BidiInterpolatedText
            text={t(
              hasHistory
                ? "controlPanel.history.welcomeBackNamed"
                : "controlPanel.history.welcomeNamed",
              { name: BIDI_VALUE_TOKEN }
            )}
            value={firstName}
            dir="auto"
          />
        ) : (
          t(hasHistory ? "controlPanel.history.welcomeBack" : "controlPanel.history.welcome")
        )}
      </h2>
      {showWrappedBanner && (
        <WrappedBanner onOpen={openWrappedDialog} onDismiss={dismissWrappedBanner} />
      )}
      {hasOpenedWrapped && (
        <Suspense fallback={null}>
          <WrappedDialog open={wrappedOpen} onOpenChange={setWrappedOpen} />
        </Suspense>
      )}
      {toneStylePrompt.showBanner && (
        <ToneStyleBanner
          cleanupEnabled={useCleanupModel}
          onStart={() => {
            if (!useCleanupModel) turnOnDictationCleanup();
            toneStylePrompt.setDialogOpen(true);
          }}
          onDismiss={toneStylePrompt.dismissBanner}
        />
      )}
      <ToneStyleSetupDialog
        open={toneStylePrompt.dialogOpen}
        onOpenChange={toneStylePrompt.setDialogOpen}
        onOpenSettings={onOpenSettings}
      />
      {/* The Tone & Style banner offers to turn cleanup on itself. */}
      {!useCleanupModel && !aiCTADismissed && !toneStylePrompt.showBanner && (
        <div className="mb-3 relative rounded-lg border border-brand-solid/20 bg-brand-solid/5 dark:bg-brand-solid/10 p-3">
          <button
            onClick={() => {
              localStorage.setItem("aiCTADismissed", "true");
              setAiCTADismissed(true);
            }}
            aria-label={t("common.close")}
            className="absolute top-2 end-2 p-1 rounded-sm text-secondary hover:text-primary hover:bg-state-hover transition-colors"
          >
            <X size={14} />
          </button>
          <div className="flex items-start gap-3 pe-6">
            <div className="shrink-0 w-8 h-8 rounded-md bg-brand-solid/10 dark:bg-brand-solid/20 flex items-center justify-center">
              <Sparkles size={16} className="text-brand-solid" />
            </div>
            <div className="flex-1 min-w-0">
              <p className="text-xs font-medium text-primary mb-0.5">
                {t("controlPanel.aiCta.title")}
              </p>
              <p className="text-xs text-secondary mb-2">{t("controlPanel.aiCta.description")}</p>
              <Button
                variant="default"
                size="sm"
                className="h-7 text-xs"
                onClick={() => onOpenSettings("intelligence")}
              >
                {t("controlPanel.aiCta.enable")}
              </Button>
            </div>
          </div>
        </div>
      )}

      <div className="flex gap-8">
        <div className="min-w-0 flex-1">
          <HistoryProgress />
          {!dataRetentionEnabled && (
            <div className="mb-3 rounded-lg border border-amber bg-amber-surface px-3.5 py-2.5 flex items-center gap-2.5">
              <span className="text-amber shrink-0 text-sm">⊘</span>
              <p className="text-xs text-amber leading-relaxed">
                {t("controlPanel.history.dataRetentionDisabled")}
              </p>
            </div>
          )}
          {isLoading && history.length === 0 ? (
            <div className="rounded-2xl border border-default/70 bg-surface-primary/50 dark:bg-surface-primary/60">
              <div className="flex items-center justify-center gap-2 py-10">
                <Loader2 size={14} className="animate-spin text-brand-solid" />
                <span className="text-sm text-secondary">{t("controlPanel.loading")}</span>
              </div>
            </div>
          ) : history.length === 0 ? (
            <div className="flex min-h-72 flex-col items-center px-4 pt-6 text-center">
              <ThemedEmptyIllustration
                light={historyEmptyLight}
                dark={historyEmptyDark}
                width={560}
                height={102}
                className="[mask-image:linear-gradient(to_right,transparent,black_20%,black_80%,transparent)]"
              />
              <h2 className="mt-6 text-lg font-semibold text-primary">
                {t("controlPanel.history.empty")}
              </h2>
              <p className="mt-2 max-w-md text-sm text-secondary">
                {t("controlPanel.history.emptyDescription")}
              </p>
              <DictationHotkeyHint hotkey={hotkey} className="mt-2" />
            </div>
          ) : (
            <div className="group">
              {groupedHistory.map((group, index) => (
                <div key={group.label} className={index > 0 ? "mt-6" : ""}>
                  <div className="sticky -top-1 z-10 -mx-6 px-6 pt-2 pb-2.5 bg-surface-primary flex items-center justify-between">
                    <span className="text-sm text-secondary">{group.label}</span>
                    {index === 0 && (
                      <div className="flex items-center gap-1.5 opacity-0 group-hover:opacity-100 focus-within:opacity-100 transition-opacity duration-200">
                        {discardedToggle}
                        <button
                          onClick={clearAllTranscriptions}
                          className="flex items-center gap-1 px-1.5 py-0.5 rounded text-[11px] text-secondary/70 hover:!text-red hover:!bg-red-solid/8 dark:hover:!bg-red-solid/10 active:scale-[0.98] focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-focus/30 transition-all duration-200"
                        >
                          <Trash2 size={11} />
                          <span>{t("controlPanel.history.clearAll")}</span>
                        </button>
                      </div>
                    )}
                  </div>
                  <div className="relative z-0 overflow-clip rounded-2xl border border-default/70 bg-surface-primary/50 divide-y divide-default/60 dark:bg-surface-primary/60">
                    {group.items.map((item) => (
                      <TranscriptionItem
                        key={item.id}
                        item={item}
                        onCopy={copyToClipboard}
                        onDelete={deleteTranscription}
                        onShowAudioInFolder={onShowAudioInFolder}
                        onRetryTranscription={onRetryTranscription}
                        onRetryCleanup={useCleanupModel ? onRetryCleanup : undefined}
                        onOpenSettings={(section) => onOpenSettings(section ?? "transcription")}
                      />
                    ))}
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>

        {/* With history, drop the day cards by one date row (pt-2 + text-sm line + pb-2.5) so
            the first one lines up with the first transcription. */}
        <div className={cn("hidden w-80 shrink-0 md:block", history.length > 0 && "pt-[2.375rem]")}>
          <UpcomingMeetings
            events={events}
            isLoading={eventsLoading}
            isConnected={isConnected}
            mcalNeedsReconnect={mcalNeedsReconnect}
            onConnectCalendar={onOpenIntegrations}
          />
        </div>
      </div>
    </div>
  );
}

export default memo(HistoryView);
