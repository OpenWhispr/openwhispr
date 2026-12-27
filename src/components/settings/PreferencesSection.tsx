import { useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { AlertTriangle, ChevronRight, Monitor, Moon, Sun, X } from "../icons";
import { Alert, AlertDescription, AlertTitle } from "../ui/alert";
import { Button } from "../ui/button";
import LanguageSelector from "../ui/LanguageSelector";
import MicrophoneSettings from "../ui/MicrophoneSettings";
import {
  SETTINGS_SELECT_CLASS,
  SectionHeader,
  SettingsPanel,
  SettingsPanelRow,
  SettingsRow,
} from "../ui/SettingsSection";
import { Toggle } from "../ui/toggle";
import { UI_LANGUAGE_OPTIONS } from "../../locales/uiLanguages";
import type { DictationErrorDuration } from "../../stores/settingsStore";
import type {
  ChineseScriptPreference,
  EnglishVariantPreference,
  MeetingDetectionApp,
  PasteToolsResult,
} from "../../types/electron";
import { getPasteReadinessWarning, type YdotoolStatus } from "../../utils/pasteReadiness";

const SEGMENTED_CONTAINER_CLASS =
  "inline-flex flex-wrap max-w-full items-center gap-px p-0.5 bg-surface-secondary/60 rounded-md";

const FOCUS_RING_CLASS =
  "focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-focus/40 focus-visible:ring-offset-1";

const segmentedButtonClass = (isSelected: boolean) =>
  `flex items-center gap-1 px-2.5 py-1 rounded-[5px] text-xs font-medium transition-colors duration-100 whitespace-nowrap ${FOCUS_RING_CLASS} ${
    isSelected
      ? "bg-surface-primary dark:bg-surface-tertiary text-primary shadow-sm"
      : "text-secondary hover:text-primary"
  }`;

type AfterDictationMode = "paste" | "copy" | "history";

export interface PreferencesSectionProps {
  theme: "light" | "dark" | "auto";
  setTheme: (theme: "light" | "dark" | "auto") => void;
  uiLanguage: string;
  setUiLanguage: (lang: string) => void;
  autoStartEnabled: boolean;
  autoStartNeedsApproval: boolean;
  autoStartLoading: boolean;
  onAutoStartChange: (enabled: boolean) => void;
  startMinimized: boolean;
  setStartMinimized: (value: boolean) => void;
  preferredLanguage: string;
  englishVariantPreference: EnglishVariantPreference;
  chineseScriptPreference: ChineseScriptPreference;
  onUpdateTranscriptionSettings: (settings: {
    preferredLanguage?: string;
    englishVariantPreference?: EnglishVariantPreference;
    chineseScriptPreference?: ChineseScriptPreference;
  }) => void;
  autoPasteEnabled: boolean;
  setAutoPasteEnabled: (value: boolean) => void;
  keepTranscriptionInClipboard: boolean;
  setKeepTranscriptionInClipboard: (value: boolean) => void;
  autoLearnCorrections: boolean;
  setAutoLearnCorrections: (value: boolean) => void;
  floatingIconAutoHide: boolean;
  setFloatingIconAutoHide: (value: boolean) => void;
  panelStartPosition: "bottom-right" | "center" | "bottom-left";
  setPanelStartPosition: (value: "bottom-right" | "center" | "bottom-left") => void;
  dictationErrorDuration: DictationErrorDuration;
  setDictationErrorDuration: (value: DictationErrorDuration) => void;
  microphoneSelectionMode: "system" | "built-in" | "specific";
  selectedMicDeviceId: string;
  selectedMicDeviceLabel: string;
  micWarmHoldSeconds: number;
  setMicrophoneSelectionMode: (mode: "system" | "built-in" | "specific") => void;
  setSelectedMicDevice: (deviceId: string, label: string) => void;
  setMicWarmHoldSeconds: (seconds: number) => void;
  audioCuesEnabled: boolean;
  setAudioCuesEnabled: (value: boolean) => void;
  pauseMediaOnDictation: boolean;
  setPauseMediaOnDictation: (value: boolean) => void;
  notificationsEnabled: boolean;
  setNotificationsEnabled: (value: boolean) => void;
  notifyMeetingDetection: boolean;
  setNotifyMeetingDetection: (value: boolean) => void;
  meetingDetectionIgnoredApps: MeetingDetectionApp[];
  setMeetingDetectionIgnoredApps: (apps: MeetingDetectionApp[]) => void;
  notifyCalendarReminders: boolean;
  setNotifyCalendarReminders: (value: boolean) => void;
  platform: string;
  accessibilityPermissionGranted?: boolean;
  pasteToolsInfo: PasteToolsResult | null;
  ydotoolStatus: YdotoolStatus | null;
  effectiveDataRetentionEnabled?: boolean;
  historyLockedByPolicy?: boolean;
  onOpenPermissions: () => void;
  onOpenPrivacyData?: () => void;
  onOpenDictionary?: () => void;
}

export default function PreferencesSection({
  theme,
  setTheme,
  uiLanguage,
  setUiLanguage,
  autoStartEnabled,
  autoStartNeedsApproval,
  autoStartLoading,
  onAutoStartChange,
  startMinimized,
  setStartMinimized,
  preferredLanguage,
  englishVariantPreference,
  chineseScriptPreference,
  onUpdateTranscriptionSettings,
  autoPasteEnabled,
  setAutoPasteEnabled,
  keepTranscriptionInClipboard,
  setKeepTranscriptionInClipboard,
  autoLearnCorrections,
  setAutoLearnCorrections,
  floatingIconAutoHide,
  setFloatingIconAutoHide,
  panelStartPosition,
  setPanelStartPosition,
  dictationErrorDuration,
  setDictationErrorDuration,
  microphoneSelectionMode,
  selectedMicDeviceId,
  selectedMicDeviceLabel,
  micWarmHoldSeconds,
  setMicrophoneSelectionMode,
  setSelectedMicDevice,
  setMicWarmHoldSeconds,
  audioCuesEnabled,
  setAudioCuesEnabled,
  pauseMediaOnDictation,
  setPauseMediaOnDictation,
  notificationsEnabled,
  setNotificationsEnabled,
  notifyMeetingDetection,
  setNotifyMeetingDetection,
  meetingDetectionIgnoredApps,
  setMeetingDetectionIgnoredApps,
  notifyCalendarReminders,
  setNotifyCalendarReminders,
  platform,
  accessibilityPermissionGranted,
  pasteToolsInfo,
  ydotoolStatus,
  effectiveDataRetentionEnabled = true,
  historyLockedByPolicy = false,
  onOpenPermissions,
  onOpenPrivacyData,
  onOpenDictionary,
}: PreferencesSectionProps) {
  const { t } = useTranslation();
  const baseId = useId();
  const regionalPanelId = `${baseId}-regional-panel`;
  const englishVariantId = `${baseId}-english-variant`;
  const chineseScriptId = `${baseId}-chinese-script`;
  const errorDurationId = `${baseId}-dictation-error-duration`;

  // Auto-expand regional spelling/script on initial mount only if customized,
  // so users can collapse it or reset to defaults without it snapping shut mid-edit.
  const [regionalOpen, setRegionalOpen] = useState(
    () =>
      englishVariantPreference !== "as-transcribed" || chineseScriptPreference !== "as-transcribed"
  );

  const afterDictationMode: AfterDictationMode = autoPasteEnabled
    ? "paste"
    : keepTranscriptionInClipboard
      ? "copy"
      : "history";

  const handleAfterDictationModeChange = (mode: AfterDictationMode) => {
    if (mode === afterDictationMode) return;
    if (mode === "paste") {
      setAutoPasteEnabled(true);
      setKeepTranscriptionInClipboard(false);
    } else if (mode === "copy") {
      setAutoPasteEnabled(false);
      setKeepTranscriptionInClipboard(true);
    } else {
      setAutoPasteEnabled(false);
      setKeepTranscriptionInClipboard(false);
    }
  };

  const pasteReadinessWarning =
    afterDictationMode === "paste"
      ? getPasteReadinessWarning({
          platform,
          accessibilityPermissionGranted,
          pasteToolsInfo,
          ydotoolStatus,
          t,
        })
      : null;

  const regionalSummaryParts: string[] = [];
  if (englishVariantPreference === "en-GB") {
    regionalSummaryParts.push(t("settings.language.englishVariantBritish"));
  } else if (englishVariantPreference === "en-US") {
    regionalSummaryParts.push(t("settings.language.englishVariantAmerican"));
  }
  if (chineseScriptPreference === "simplified") {
    regionalSummaryParts.push(t("settings.language.chineseScriptSimplified"));
  } else if (chineseScriptPreference === "traditional") {
    regionalSummaryParts.push(t("settings.language.chineseScriptTraditional"));
  }
  const regionalSummary =
    regionalSummaryParts.length > 0
      ? regionalSummaryParts.join(" · ")
      : t("settings.language.regionalDefault");

  const afterDictationDescription =
    afterDictationMode === "paste"
      ? t("settingsPage.general.clipboard.autoPasteDescription")
      : afterDictationMode === "copy"
        ? t("settingsPage.general.dictation.afterDictationCopyDescription")
        : t("settingsPage.general.dictation.afterDictationHistoryDescription");

  return (
    <div className="space-y-6">
      {/* 1. Appearance & Startup */}
      <div>
        <SectionHeader
          title={t("settingsPage.general.app.title")}
          description={t("settingsPage.general.app.description")}
        />
        <SettingsPanel>
          <SettingsPanelRow>
            <SettingsRow
              label={t("settingsPage.general.appearance.theme")}
              description={t("settingsPage.general.appearance.themeDescription")}
            >
              <div
                className={SEGMENTED_CONTAINER_CLASS}
                role="group"
                aria-label={t("settingsPage.general.appearance.theme")}
              >
                {(
                  [
                    {
                      value: "light",
                      icon: Sun,
                      label: t("settingsPage.general.appearance.light"),
                    },
                    {
                      value: "dark",
                      icon: Moon,
                      label: t("settingsPage.general.appearance.dark"),
                    },
                    {
                      value: "auto",
                      icon: Monitor,
                      label: t("settingsPage.general.appearance.auto"),
                    },
                  ] as const
                ).map((option) => {
                  const Icon = option.icon;
                  const isSelected = theme === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      aria-pressed={isSelected}
                      onClick={() => setTheme(option.value)}
                      className={segmentedButtonClass(isSelected)}
                    >
                      <Icon className={`w-3 h-3 ${isSelected ? "text-brand-solid" : ""}`} />
                      {option.label}
                    </button>
                  );
                })}
              </div>
            </SettingsRow>
          </SettingsPanelRow>

          <SettingsPanelRow>
            <SettingsRow
              label={t("settings.language.uiLabel")}
              description={t("settings.language.uiDescription")}
            >
              <LanguageSelector
                ariaLabel={t("settings.language.uiLabel")}
                value={uiLanguage}
                onChange={setUiLanguage}
                options={UI_LANGUAGE_OPTIONS}
                className="min-w-32"
              />
            </SettingsRow>
          </SettingsPanelRow>

          <SettingsPanelRow>
            <div className="space-y-2.5">
              <SettingsRow
                label={t("settingsPage.general.startup.launchAtLogin")}
                description={t("settingsPage.general.startup.launchAtLoginDescription")}
              >
                <Toggle
                  ariaLabel={t("settingsPage.general.startup.launchAtLogin")}
                  checked={autoStartEnabled}
                  onChange={onAutoStartChange}
                  disabled={autoStartLoading}
                />
              </SettingsRow>
              {autoStartNeedsApproval && (
                <Alert variant="warning">
                  <AlertTriangle className="h-4 w-4" />
                  <AlertTitle>{t("settingsPage.general.startup.needsApproval.title")}</AlertTitle>
                  <AlertDescription className="space-y-2">
                    <p>{t("settingsPage.general.startup.needsApproval.description")}</p>
                    <Button
                      onClick={() => void window.electronAPI?.openLoginItemsSettings?.()}
                      variant="outline"
                      size="sm"
                    >
                      {t("settingsPage.general.startup.needsApproval.action")}
                    </Button>
                  </AlertDescription>
                </Alert>
              )}
            </div>
          </SettingsPanelRow>

          <SettingsPanelRow>
            <SettingsRow
              label={t("settingsPage.general.startup.startMinimized")}
              description={t("settingsPage.general.startup.startMinimizedDescription")}
            >
              <Toggle
                ariaLabel={t("settingsPage.general.startup.startMinimized")}
                checked={startMinimized}
                onChange={setStartMinimized}
              />
            </SettingsRow>
          </SettingsPanelRow>
        </SettingsPanel>
      </div>

      {/* 2. Dictation */}
      <div>
        <SectionHeader
          title={t("settingsPage.general.dictation.title")}
          description={t("settingsPage.general.dictation.description")}
        />
        <SettingsPanel>
          <SettingsPanelRow>
            <div className="space-y-2.5">
              <SettingsRow
                label={t("settings.language.transcriptionLabel")}
                description={t("settings.language.transcriptionDescription")}
              >
                <LanguageSelector
                  ariaLabel={t("settings.language.transcriptionLabel")}
                  value={preferredLanguage}
                  onChange={(value) => onUpdateTranscriptionSettings({ preferredLanguage: value })}
                />
              </SettingsRow>

              {preferredLanguage === "auto" && (
                <div className="rounded-md border border-default/60 bg-surface-secondary/30 dark:bg-surface-tertiary/20">
                  <button
                    type="button"
                    aria-expanded={regionalOpen}
                    aria-controls={regionalOpen ? regionalPanelId : undefined}
                    onClick={() => setRegionalOpen((open) => !open)}
                    className={`w-full flex items-center justify-between gap-2 px-3 py-2 text-start text-xs hover:bg-text-primary/3 transition-colors rounded-md ${FOCUS_RING_CLASS}`}
                  >
                    <span className="flex flex-wrap items-center gap-x-2 gap-y-0.5 min-w-0">
                      <span className="font-medium text-primary">
                        {t("settings.language.regionalTitle")}
                      </span>
                      <span className="text-secondary/80 truncate">{regionalSummary}</span>
                    </span>
                    <ChevronRight
                      className={`h-3.5 w-3.5 shrink-0 text-secondary transition-transform duration-150 ${
                        regionalOpen ? "rotate-90" : "rtl:rotate-180"
                      }`}
                    />
                  </button>

                  {regionalOpen && (
                    <div
                      id={regionalPanelId}
                      className="px-3 pb-3 pt-2.5 border-t border-default/60 space-y-3"
                    >
                      <SettingsRow
                        label={t("settings.language.englishVariantLabel")}
                        htmlFor={englishVariantId}
                        description={t("settings.language.englishVariantDescription")}
                      >
                        <select
                          id={englishVariantId}
                          className={`${SETTINGS_SELECT_CLASS} min-w-44 max-w-full`}
                          aria-label={t("settings.language.englishVariantLabel")}
                          value={englishVariantPreference}
                          onChange={(event) =>
                            onUpdateTranscriptionSettings({
                              englishVariantPreference: event.target
                                .value as EnglishVariantPreference,
                            })
                          }
                        >
                          <option value="as-transcribed">
                            {t("settings.language.englishVariantAsTranscribed")}
                          </option>
                          <option value="en-GB">
                            {t("settings.language.englishVariantBritish")}
                          </option>
                          <option value="en-US">
                            {t("settings.language.englishVariantAmerican")}
                          </option>
                        </select>
                      </SettingsRow>
                      <SettingsRow
                        label={t("settings.language.chineseScriptLabel")}
                        htmlFor={chineseScriptId}
                        description={t("settings.language.chineseScriptDescription")}
                      >
                        <select
                          id={chineseScriptId}
                          className={`${SETTINGS_SELECT_CLASS} min-w-44 max-w-full`}
                          aria-label={t("settings.language.chineseScriptLabel")}
                          value={chineseScriptPreference}
                          onChange={(event) =>
                            onUpdateTranscriptionSettings({
                              chineseScriptPreference: event.target
                                .value as ChineseScriptPreference,
                            })
                          }
                        >
                          <option value="as-transcribed">
                            {t("settings.language.chineseScriptAsTranscribed")}
                          </option>
                          <option value="simplified">
                            {t("settings.language.chineseScriptSimplified")}
                          </option>
                          <option value="traditional">
                            {t("settings.language.chineseScriptTraditional")}
                          </option>
                        </select>
                      </SettingsRow>
                    </div>
                  )}
                </div>
              )}
            </div>
          </SettingsPanelRow>

          {/* After dictation (3-mode control + conditional Keep in clipboard + readiness warning) */}
          <SettingsPanelRow>
            <div className="space-y-3">
              <div className="space-y-2.5">
                <div className="min-w-0">
                  <p className="text-xs font-medium text-primary">
                    {t("settingsPage.general.dictation.afterDictation")}
                  </p>
                  <p className="text-xs text-secondary/80 mt-0.5 leading-relaxed">
                    {afterDictationDescription}
                  </p>
                </div>
                <div
                  className={SEGMENTED_CONTAINER_CLASS}
                  role="group"
                  aria-label={t("settingsPage.general.dictation.afterDictation")}
                >
                  {(
                    [
                      {
                        value: "paste",
                        label: t("settingsPage.general.dictation.modePaste"),
                      },
                      {
                        value: "copy",
                        label: t("settingsPage.general.dictation.modeCopy"),
                      },
                      {
                        value: "history",
                        label: t("settingsPage.general.dictation.modeHistory"),
                      },
                    ] as const
                  ).map((option) => {
                    const isSelected = afterDictationMode === option.value;
                    return (
                      <button
                        key={option.value}
                        type="button"
                        aria-pressed={isSelected}
                        onClick={() => handleAfterDictationModeChange(option.value)}
                        className={segmentedButtonClass(isSelected)}
                      >
                        {option.label}
                      </button>
                    );
                  })}
                </div>
              </div>

              {pasteReadinessWarning && (
                <div
                  role="status"
                  className="rounded-md border border-amber-solid/30 bg-amber-solid/8 px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
                >
                  <span className="text-primary">{pasteReadinessWarning}</span>
                  <button
                    type="button"
                    onClick={onOpenPermissions}
                    className={`font-medium text-brand-solid hover:underline shrink-0 rounded-sm ${FOCUS_RING_CLASS}`}
                  >
                    {t("settingsPage.general.dictation.fixInPermissions")}
                  </button>
                </div>
              )}

              {afterDictationMode === "history" && !effectiveDataRetentionEnabled && (
                <div
                  role="status"
                  className="rounded-md border border-amber-solid/30 bg-amber-solid/8 px-3 py-2 flex flex-wrap items-center justify-between gap-2 text-xs"
                >
                  <span className="text-primary">
                    {historyLockedByPolicy
                      ? t("settingsPage.general.dictation.historyLockedByOrg")
                      : t("settingsPage.general.dictation.historyDisabledWarning")}
                  </span>
                  {!historyLockedByPolicy && onOpenPrivacyData && (
                    <button
                      type="button"
                      onClick={onOpenPrivacyData}
                      className={`font-medium text-brand-solid hover:underline shrink-0 rounded-sm ${FOCUS_RING_CLASS}`}
                    >
                      {t("settingsPage.general.dictation.openPrivacyData")}
                    </button>
                  )}
                </div>
              )}

              {afterDictationMode === "paste" && (
                <div className="pt-2.5 border-t border-default/60">
                  <SettingsRow
                    label={t("settingsPage.general.clipboard.keepInClipboard")}
                    description={t("settingsPage.general.clipboard.keepInClipboardDescription")}
                  >
                    <Toggle
                      ariaLabel={t("settingsPage.general.clipboard.keepInClipboard")}
                      checked={keepTranscriptionInClipboard}
                      onChange={setKeepTranscriptionInClipboard}
                    />
                  </SettingsRow>
                </div>
              )}
            </div>
          </SettingsPanelRow>

          {/* Auto-learn from corrections */}
          <SettingsPanelRow
            className={afterDictationMode === "paste" || autoLearnCorrections ? "" : "opacity-60"}
          >
            <SettingsRow
              label={t("settingsPage.dictionary.autoLearnTitle")}
              description={
                afterDictationMode === "paste" ? (
                  <>
                    <span>{t("settingsPage.dictionary.autoLearnDescription")}</span>
                    {onOpenDictionary && (
                      <>
                        {" "}
                        <button
                          type="button"
                          onClick={onOpenDictionary}
                          className={`font-medium text-brand-solid hover:underline rounded-sm ${FOCUS_RING_CLASS}`}
                        >
                          {t("settingsPage.general.dictation.openDictionary")}
                        </button>
                      </>
                    )}
                  </>
                ) : (
                  t("settingsPage.general.dictation.autoLearnRequiresPaste")
                )
              }
            >
              <Toggle
                ariaLabel={t("settingsPage.dictionary.autoLearnTitle")}
                checked={autoLearnCorrections}
                disabled={afterDictationMode !== "paste" && !autoLearnCorrections}
                onChange={setAutoLearnCorrections}
              />
            </SettingsRow>
          </SettingsPanelRow>

          {/* Dictation panel visibility & position */}
          <SettingsPanelRow>
            <SettingsRow
              label={t("settingsPage.general.floatingIcon.autoHide")}
              description={t("settingsPage.general.floatingIcon.autoHideDescription")}
            >
              <Toggle
                ariaLabel={t("settingsPage.general.floatingIcon.autoHide")}
                checked={floatingIconAutoHide}
                onChange={setFloatingIconAutoHide}
              />
            </SettingsRow>
          </SettingsPanelRow>

          <SettingsPanelRow>
            <div className="space-y-2.5">
              <div className="min-w-0">
                <p className="text-xs font-medium text-primary">
                  {t("settingsPage.general.floatingIcon.startPosition")}
                </p>
                <p className="text-xs text-secondary/80 mt-0.5 leading-relaxed">
                  {t("settingsPage.general.floatingIcon.startPositionDescription")}
                </p>
              </div>
              <div
                dir="ltr"
                className={SEGMENTED_CONTAINER_CLASS}
                role="group"
                aria-label={t("settingsPage.general.floatingIcon.startPosition")}
              >
                {(
                  [
                    {
                      value: "bottom-left",
                      label: t("settingsPage.general.floatingIcon.bottomLeft"),
                    },
                    {
                      value: "center",
                      label: t("settingsPage.general.floatingIcon.center"),
                    },
                    {
                      value: "bottom-right",
                      label: t("settingsPage.general.floatingIcon.bottomRight"),
                    },
                  ] as const
                ).map((option) => {
                  const isSelected = panelStartPosition === option.value;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      aria-pressed={isSelected}
                      onClick={() => setPanelStartPosition(option.value)}
                      className={segmentedButtonClass(isSelected)}
                    >
                      <span dir="auto">{option.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>
          </SettingsPanelRow>

          <SettingsPanelRow>
            <SettingsRow
              label={t("settingsPage.general.dictation.errorDuration")}
              htmlFor={errorDurationId}
              description={t("settingsPage.general.dictation.errorDurationDescription")}
            >
              <select
                id={errorDurationId}
                className={`${SETTINGS_SELECT_CLASS} min-w-44 max-w-full`}
                aria-label={t("settingsPage.general.dictation.errorDuration")}
                value={dictationErrorDuration}
                onChange={(event) =>
                  setDictationErrorDuration(event.target.value as DictationErrorDuration)
                }
              >
                <option value="auto">
                  {t("settingsPage.general.dictation.errorDurationAuto")}
                </option>
                <option value="5s">{t("settingsPage.general.dictation.errorDuration5s")}</option>
                <option value="10s">{t("settingsPage.general.dictation.errorDuration10s")}</option>
                <option value="15s">{t("settingsPage.general.dictation.errorDuration15s")}</option>
                <option value="until-closed">
                  {t("settingsPage.general.dictation.errorDurationUntilClosed")}
                </option>
              </select>
            </SettingsRow>
          </SettingsPanelRow>
        </SettingsPanel>
      </div>

      {/* 3. Audio */}
      <div>
        <SectionHeader
          title={t("settingsPage.general.audio.title")}
          description={t("settingsPage.general.audio.description")}
        />
        <SettingsPanel>
          <MicrophoneSettings
            microphoneSelectionMode={microphoneSelectionMode}
            selectedMicDeviceId={selectedMicDeviceId}
            selectedMicDeviceLabel={selectedMicDeviceLabel}
            micWarmHoldSeconds={micWarmHoldSeconds}
            onSelectionModeChange={setMicrophoneSelectionMode}
            onDeviceSelect={setSelectedMicDevice}
            onMicWarmHoldSecondsChange={setMicWarmHoldSeconds}
            onOpenPermissions={onOpenPermissions}
          />
          <SettingsPanelRow>
            <SettingsRow
              label={t("settingsPage.general.soundEffects.dictationSounds")}
              description={t("settingsPage.general.soundEffects.dictationSoundsDescription")}
            >
              <Toggle
                ariaLabel={t("settingsPage.general.soundEffects.dictationSounds")}
                checked={audioCuesEnabled}
                onChange={setAudioCuesEnabled}
              />
            </SettingsRow>
          </SettingsPanelRow>
          <SettingsPanelRow>
            <SettingsRow
              label={t("settingsPage.general.soundEffects.pauseMedia")}
              description={t("settingsPage.general.soundEffects.pauseMediaDescription")}
            >
              <Toggle
                ariaLabel={t("settingsPage.general.soundEffects.pauseMedia")}
                checked={pauseMediaOnDictation}
                onChange={setPauseMediaOnDictation}
              />
            </SettingsRow>
          </SettingsPanelRow>
        </SettingsPanel>
      </div>

      {/* 4. Notifications */}
      <div>
        <SectionHeader
          title={t("settingsPage.general.notifications.title")}
          description={t("settingsPage.general.notifications.description")}
        />
        <SettingsPanel>
          <SettingsPanelRow>
            <SettingsRow
              label={t("settingsPage.general.notifications.allowAll")}
              description={
                notificationsEnabled
                  ? t("settingsPage.general.notifications.allowAllDescription")
                  : t("settingsPage.general.notifications.allowAllMutedDescription")
              }
            >
              <Toggle
                ariaLabel={t("settingsPage.general.notifications.allowAll")}
                checked={notificationsEnabled}
                onChange={setNotificationsEnabled}
              />
            </SettingsRow>
          </SettingsPanelRow>

          <SettingsPanelRow>
            <div className="space-y-2.5">
              <div className={notificationsEnabled ? "" : "opacity-60"}>
                <SettingsRow
                  label={t("settingsPage.general.notifications.meetingDetection")}
                  description={t("settingsPage.general.notifications.meetingDetectionDescription")}
                >
                  <Toggle
                    ariaLabel={t("settingsPage.general.notifications.meetingDetection")}
                    checked={notifyMeetingDetection}
                    onChange={setNotifyMeetingDetection}
                    disabled={!notificationsEnabled}
                  />
                </SettingsRow>
              </div>

              {meetingDetectionIgnoredApps.length > 0 && (
                // Keep ignored app chips removable even when notifications or detection are off.
                <div className="pt-1 flex flex-wrap items-center gap-1.5 text-xs">
                  <span className="text-secondary/80 me-1">
                    {t("settingsPage.general.notifications.ignoredApps")}:
                  </span>
                  {meetingDetectionIgnoredApps.map((app) => (
                    <span
                      key={app.id}
                      className="inline-flex items-center gap-1 rounded-full border border-default/70 bg-surface-secondary/70 px-2 py-0.5 text-xs text-primary"
                    >
                      <span dir="auto" className="max-w-[180px] truncate" title={app.name}>
                        {app.name}
                      </span>
                      <button
                        type="button"
                        aria-label={`${t("settingsPage.general.notifications.stopIgnoringApp")} ${app.name}`}
                        onClick={() =>
                          setMeetingDetectionIgnoredApps(
                            meetingDetectionIgnoredApps.filter((ignored) => ignored.id !== app.id)
                          )
                        }
                        className={`p-1 -me-1 rounded-full text-secondary hover:text-primary hover:bg-text-primary/8 transition-colors ${FOCUS_RING_CLASS}`}
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </span>
                  ))}
                </div>
              )}
            </div>
          </SettingsPanelRow>

          <SettingsPanelRow className={notificationsEnabled ? "" : "opacity-60"}>
            <SettingsRow
              label={t("settingsPage.general.notifications.calendarReminders")}
              description={t("settingsPage.general.notifications.calendarRemindersDescription")}
            >
              <Toggle
                ariaLabel={t("settingsPage.general.notifications.calendarReminders")}
                checked={notifyCalendarReminders}
                onChange={setNotifyCalendarReminders}
                disabled={!notificationsEnabled}
              />
            </SettingsRow>
          </SettingsPanelRow>
        </SettingsPanel>
      </div>
    </div>
  );
}
