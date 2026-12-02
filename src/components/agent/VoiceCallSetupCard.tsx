import { useTranslation } from "react-i18next";
import { X } from "../icons";
import { ICON_BUTTON, PILL_BUTTON, PRIMARY_PILL_BUTTON } from "../chat/interactions/cardStyles";
import { openProviderSettings } from "../../utils/describeProviderError";
import { useSettingsStore } from "../../stores/settingsStore";
import { LOCAL_MODEL_REFUSAL_MESSAGE_KEYS } from "../../stores/policyRules";
import type { VoiceCallStartFailure } from "./useVoiceCall";
import type { VoiceModelDownloadState } from "./useVoiceModelDownload";
import { VoiceLicenseNotice } from "./VoiceCallSettings";
import { useLanguageName } from "./useVoiceLanguageName";

type Action = "download" | "settings" | "llmSettings" | "micSettings" | "language" | "retry";

const ACTIONS: Record<VoiceCallStartFailure["reason"], Action | null> = {
  "voice-models-missing": "download",
  "speech-model-missing": "settings",
  "speech-model-refused": "settings",
  "language-model-missing": "language",
  "auto-model-missing": "language",
  "language-unsupported": "language",
  "brain-not-downloaded": "llmSettings",
  "brain-sign-in-required": "llmSettings",
  "brain-key-missing": "llmSettings",
  "meeting-recording": null,
  "mic-busy": null,
  "mic-denied": "micSettings",
  "start-failed": "retry",
};

const ACTION_LABELS: Record<Action, string> = {
  download: "agentWindow.call.setup.download",
  settings: "agentWindow.call.setup.openSettings",
  llmSettings: "agentWindow.call.setup.openSettings",
  micSettings: "agentWindow.call.setup.openSettings",
  language: "agentWindow.call.setup.changeLanguage",
  retry: "agentWindow.call.setup.retry",
};

interface VoiceCallSetupCardProps {
  failure: VoiceCallStartFailure;
  modelDownload: VoiceModelDownloadState;
  /** Try starting the call again (e.g. after a transient start failure). */
  onRetry: () => void;
  onChangeLanguage: () => void;
  onClose: () => void;
}

/** Why a call couldn't start, with what fixes it: a download, Settings, or another language. */
export function VoiceCallSetupCard({
  failure,
  modelDownload,
  onRetry,
  onChangeLanguage,
  onClose,
}: VoiceCallSetupCardProps) {
  const { t } = useTranslation();
  const nameOf = useLanguageName();
  const language = useSettingsStore((state) => state.voiceCallLanguage);
  const {
    download,
    failed: downloadFailed,
    errorMessage: downloadErrorMessage,
    start: startDownload,
    cancel: cancelDownload,
  } = modelDownload;
  const action = ACTIONS[failure.reason];
  const missingBytes = "missingBytes" in failure ? (failure.missingBytes ?? 0) : 0;

  const run = (chosen: Action) => {
    if (chosen === "download") startDownload(missingBytes);
    else if (chosen === "settings") openProviderSettings("speechToText");
    else if (chosen === "llmSettings") openProviderSettings("llms");
    else if (chosen === "micSettings") void window.electronAPI?.openMicrophoneSettings?.();
    else if (chosen === "language") onChangeLanguage();
    else onRetry();
  };

  const missingMb = missingBytes ? Math.ceil(missingBytes / 1_000_000) : null;

  return (
    <div
      role="alertdialog"
      aria-labelledby="voice-call-setup-message"
      className="flex flex-col gap-3 rounded-2xl border border-border bg-surface-1 p-3 text-[15px] text-foreground shadow-[var(--shadow-card)]"
    >
      <div className="flex items-start gap-2">
        <p id="voice-call-setup-message" dir="auto" className="flex-1 pt-1">
          {downloadFailed
            ? (downloadErrorMessage ?? t("agentWindow.call.setup.downloadFailed"))
            : failure.reason === "speech-model-refused"
              ? t(LOCAL_MODEL_REFUSAL_MESSAGE_KEYS[failure.code])
              : t(`agentWindow.call.setup.reasons.${failure.reason}`, {
                  size: missingMb ?? "",
                  language: nameOf(language),
                })}
        </p>
        <button
          type="button"
          // Closing stops the download; a card that only moves (a minimize) lets it go on.
          onClick={() => {
            cancelDownload();
            onClose();
          }}
          aria-label={t("agentWindow.actions.close")}
          title={t("agentWindow.actions.close")}
          className={ICON_BUTTON}
        >
          <X size={15} />
        </button>
      </div>
      {failure.reason === "voice-models-missing" && <VoiceLicenseNotice />}
      {action && (
        <div className="flex items-center justify-end gap-2">
          {download ? (
            <>
              <span className="text-[13px] text-muted-foreground" aria-live="polite">
                {t("agentWindow.call.setup.downloading", { percent: download.percent })}
              </span>
              <button type="button" onClick={cancelDownload} className={PILL_BUTTON}>
                {t("agentWindow.call.setup.cancel")}
              </button>
            </>
          ) : (
            <>
              {/* A model that hears the language is a download in Settings. */}
              {(failure.reason === "language-model-missing" ||
                failure.reason === "auto-model-missing") && (
                <button type="button" onClick={() => run("settings")} className={PILL_BUTTON}>
                  {t(ACTION_LABELS.settings)}
                </button>
              )}
              <button type="button" onClick={() => run(action)} className={PRIMARY_PILL_BUTTON}>
                {t(ACTION_LABELS[action])}
              </button>
            </>
          )}
        </div>
      )}
    </div>
  );
}
