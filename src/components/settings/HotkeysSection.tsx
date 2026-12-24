import { useEffect, useId, useState } from "react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { useDialogs } from "../../hooks/useDialogs";
import { useHotkeyRegistration } from "../../hooks/useHotkeyRegistration";
import { useHotkeyModeInfo } from "../../hooks/useHotkeyModeInfo";
import { useScreenRecordingPermission } from "../../hooks/useScreenRecordingPermission";
import { useSettingsStore, type HotkeyRegistrationResult } from "../../stores/settingsStore";
import { usePolicyStore } from "../../stores/policyStore";
import { isAgentAllowed, isScreenContextAllowed } from "../../stores/policyRules";
import { validateHotkeyForSlot, type LabeledHotkeySlot } from "../../utils/hotkeyValidation";
import { buildTransformConflictSlots } from "../../helpers/transforms";
import { getCachedPlatform } from "../../utils/platform";
import { formatHotkeyLabel } from "../../utils/hotkeys";
import logger from "../../utils/logger";
import { ChevronDown, Info, Monitor, Trash2 } from "../icons";
import { Alert, AlertTitle, AlertDescription } from "../ui/alert";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { ConfirmDialog } from "../ui/dialog";
import { BIDI_VALUE_TOKEN, BidiInterpolatedText } from "../ui/BidiInterpolatedText";
import { HotkeyListInput } from "../ui/HotkeyListInput";
import { ActivationModeSelector } from "../ui/ActivationModeSelector";
import LinuxPttSetupInfo from "../ui/LinuxPttSetupInfo";
import PermissionCard from "../ui/PermissionCard";
import WaylandShortcutSetupInfo from "../ui/WaylandShortcutSetupInfo";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsPanel, SettingsPanelRow, SettingsRow, SectionHeader } from "../ui/SettingsSection";
import { Toggle } from "../ui/toggle";
import { KeepAlive } from "./KeepAlive";

interface Props {
  active: boolean;
  linuxPttAvailable: boolean;
  showAlertDialog: (options: { title: string; description?: string }) => void;
  onOpenTransforms?: () => void;
}

const PASTE_LAST_SUGGESTED = "Alt+Shift+Z";
const PASTE_LAST_SUGGESTED_MAC = "Control+Command+V";

const meetingRegisterFn = async (hotkey: string) => {
  const result = await window.electronAPI?.registerMeetingHotkey?.(hotkey);
  // Omit message so useHotkeyRegistration uses its translated failure text.
  return result ?? { success: false };
};

function HotkeysControls({ active, linuxPttAvailable, showAlertDialog, onOpenTransforms }: Props) {
  const { t } = useTranslation();
  const {
    dictationKey,
    setDictationKey,
    meetingKey,
    setMeetingKey,
    voiceAgentKey,
    setVoiceAgentKey,
    translationKey,
    setTranslationKey,
    annotateEnabled,
    setAnnotateEnabled,
    annotateKey,
    setAnnotateKey,
    pasteLastKey,
    setPasteLastKey,
    annotateDefaultTarget,
    setAnnotateDefaultTarget,
    annotateAutoSubmit,
    setAnnotateAutoSubmit,
    annotateNewChat,
    setAnnotateNewChat,
    annotateCropMode,
    setAnnotateCropMode,
    annotateSaveCaptures,
    setAnnotateSaveCaptures,
    annotateCaptureRetentionDays,
    setAnnotateCaptureRetentionDays,
    transformHotkeys,
    customTransforms,
    activationMode,
    setActivationMode,
    meetingHotkeyLayoutMode,
    setMeetingHotkeyLayoutMode,
  } = useSettingsStore(
    useShallow((settings) => ({
      dictationKey: settings.dictationKey,
      setDictationKey: settings.setDictationKey,
      meetingKey: settings.meetingKey,
      setMeetingKey: settings.setMeetingKey,
      voiceAgentKey: settings.voiceAgentKey,
      setVoiceAgentKey: settings.setVoiceAgentKey,
      translationKey: settings.translationKey,
      setTranslationKey: settings.setTranslationKey,
      annotateEnabled: settings.annotateEnabled,
      setAnnotateEnabled: settings.setAnnotateEnabled,
      annotateKey: settings.annotateKey,
      setAnnotateKey: settings.setAnnotateKey,
      pasteLastKey: settings.pasteLastKey,
      setPasteLastKey: settings.setPasteLastKey,
      annotateDefaultTarget: settings.annotateDefaultTarget,
      setAnnotateDefaultTarget: settings.setAnnotateDefaultTarget,
      annotateAutoSubmit: settings.annotateAutoSubmit,
      setAnnotateAutoSubmit: settings.setAnnotateAutoSubmit,
      annotateNewChat: settings.annotateNewChat,
      setAnnotateNewChat: settings.setAnnotateNewChat,
      annotateCropMode: settings.annotateCropMode,
      setAnnotateCropMode: settings.setAnnotateCropMode,
      annotateSaveCaptures: settings.annotateSaveCaptures,
      setAnnotateSaveCaptures: settings.setAnnotateSaveCaptures,
      annotateCaptureRetentionDays: settings.annotateCaptureRetentionDays,
      setAnnotateCaptureRetentionDays: settings.setAnnotateCaptureRetentionDays,
      transformHotkeys: settings.transformHotkeys,
      customTransforms: settings.customTransforms,
      activationMode: settings.activationMode,
      setActivationMode: settings.setActivationMode,
      meetingHotkeyLayoutMode: settings.meetingHotkeyLayoutMode,
      setMeetingHotkeyLayoutMode: settings.setMeetingHotkeyLayoutMode,
    }))
  );
  const agentAllowedByPolicy = usePolicyStore(isAgentAllowed);
  const screenContextAllowedByPolicy = usePolicyStore(isScreenContextAllowed);
  // A resolved org decision, unlike a policy that is still loading.
  const screenContextBlockedByOrg = usePolicyStore(
    (state) => state.status === "managed" && state.policy?.features.screenContextEnabled === false
  );
  const { confirmDialog, showConfirmDialog, hideConfirmDialog } = useDialogs();
  const {
    isMacOS: isAnnotateMacOS,
    granted: annotateScreenGranted,
    supported: annotateScreenSupported,
    needsRelaunch: annotateScreenNeedsRelaunch,
    loaded: annotateScreenLoaded,
    request: requestAnnotateScreenAccess,
  } = useScreenRecordingPermission();
  const [savedCapturesCount, setSavedCapturesCount] = useState<number>(0);
  const [annotateAdvancedOpen, setAnnotateAdvancedOpen] = useState(false);
  const annotateAdvancedPanelId = useId();

  useEffect(() => {
    if (!active) return;
    let current = true;
    const refreshCount = () => {
      void window.electronAPI
        ?.getSavedCapturesCount?.()
        .then((count) => {
          if (current && typeof count === "number") setSavedCapturesCount(count);
        })
        .catch(() => {});
    };
    refreshCount();
    window.addEventListener("focus", refreshCount);
    const unsubCaptures = window.electronAPI?.onSavedCapturesChanged?.(refreshCount);
    const unsubScope = window.electronAPI?.onDatabaseAccountScopeChanged?.(refreshCount);
    return () => {
      current = false;
      window.removeEventListener("focus", refreshCount);
      unsubCaptures?.();
      unsubScope?.();
    };
  }, [active, annotateCaptureRetentionDays]);

  const { registerHotkey, isRegistering: isHotkeyRegistering } = useHotkeyRegistration({
    onSuccess: (registeredHotkey) => {
      setDictationKey(registeredHotkey);
    },
    showSuccessToast: false,
    showErrorToast: true,
    showAlert: showAlertDialog,
  });

  const { registerHotkey: registerMeetingHotkey, isRegistering: isMeetingHotkeyRegistering } =
    useHotkeyRegistration({
      onSuccess: (registeredHotkey) => {
        setMeetingKey(registeredHotkey);
      },
      showSuccessToast: false,
      showErrorToast: true,
      showAlert: showAlertDialog,
      registerFn: meetingRegisterFn,
    });

  // Preserve main's translated failure and return a boolean so HotkeyListInput
  // rolls an unsuccessful registration back.
  const [isAgentHotkeyCommitting, setIsAgentHotkeyCommitting] = useState(false);
  const commitAgentHotkey = async (
    setter: (key: string) => Promise<HotkeyRegistrationResult>,
    key: string
  ) => {
    setIsAgentHotkeyCommitting(true);
    try {
      const result = await setter(key);
      if (!result.success) {
        showAlertDialog({
          title: t("hooks.hotkeyRegistration.titles.notRegistered"),
          description: result.message || t("hooks.hotkeyRegistration.errors.failedToRegister"),
        });
      }
      return result.success;
    } finally {
      setIsAgentHotkeyCommitting(false);
    }
  };

  const annotateActive = annotateEnabled && screenContextAllowedByPolicy && annotateScreenSupported;
  const activeAnnotateKey = annotateActive ? annotateKey : "";

  const deleteAllCaptures = async () => {
    const result = await window.electronAPI?.deleteAllSavedCaptures?.().catch(() => null);
    if (result?.success) setSavedCapturesCount(0);
    else showAlertDialog({ title: t("settingsPage.general.annotateHotkey.deleteAllFailed") });
  };

  const transformConflictSlots: LabeledHotkeySlot[] = buildTransformConflictSlots(
    transformHotkeys,
    customTransforms,
    t
  );

  const validateDictationHotkey = (hotkey: string) =>
    validateHotkeyForSlot(
      hotkey,
      {
        "settingsPage.general.meetingHotkey.title": meetingKey,
        "settingsPage.general.voiceAgentHotkey.title": voiceAgentKey,
        "settingsPage.general.translationHotkey.title": translationKey,
        "settingsPage.general.annotateHotkey.title": activeAnnotateKey,
        "settingsPage.general.pasteLastHotkey.title": pasteLastKey,
      },
      t,
      transformConflictSlots
    );

  const validateMeetingHotkey = (hotkey: string) =>
    validateHotkeyForSlot(
      hotkey,
      {
        "settingsPage.general.hotkey.title": dictationKey,
        "settingsPage.general.voiceAgentHotkey.title": voiceAgentKey,
        "settingsPage.general.translationHotkey.title": translationKey,
        "settingsPage.general.annotateHotkey.title": activeAnnotateKey,
        "settingsPage.general.pasteLastHotkey.title": pasteLastKey,
      },
      t,
      transformConflictSlots
    );

  const validateVoiceAgentHotkey = (hotkey: string) =>
    validateHotkeyForSlot(
      hotkey,
      {
        "settingsPage.general.hotkey.title": dictationKey,
        "settingsPage.general.meetingHotkey.title": meetingKey,
        "settingsPage.general.translationHotkey.title": translationKey,
        "settingsPage.general.annotateHotkey.title": activeAnnotateKey,
        "settingsPage.general.pasteLastHotkey.title": pasteLastKey,
      },
      t,
      transformConflictSlots
    );

  const validateTranslationHotkey = (hotkey: string) =>
    validateHotkeyForSlot(
      hotkey,
      {
        "settingsPage.general.hotkey.title": dictationKey,
        "settingsPage.general.meetingHotkey.title": meetingKey,
        "settingsPage.general.voiceAgentHotkey.title": voiceAgentKey,
        "settingsPage.general.annotateHotkey.title": activeAnnotateKey,
        "settingsPage.general.pasteLastHotkey.title": pasteLastKey,
      },
      t,
      transformConflictSlots
    );

  const validateAnnotateHotkey = (hotkey: string) =>
    validateHotkeyForSlot(
      hotkey,
      {
        "settingsPage.general.hotkey.title": dictationKey,
        "settingsPage.general.meetingHotkey.title": meetingKey,
        "settingsPage.general.voiceAgentHotkey.title": voiceAgentKey,
        "settingsPage.general.translationHotkey.title": translationKey,
        "settingsPage.general.pasteLastHotkey.title": pasteLastKey,
      },
      t,
      transformConflictSlots
    );

  const validatePasteLastHotkey = (hotkey: string) =>
    validateHotkeyForSlot(
      hotkey,
      {
        "settingsPage.general.hotkey.title": dictationKey,
        "settingsPage.general.meetingHotkey.title": meetingKey,
        "settingsPage.general.voiceAgentHotkey.title": voiceAgentKey,
        "settingsPage.general.translationHotkey.title": translationKey,
        "settingsPage.general.annotateHotkey.title": activeAnnotateKey,
      },
      t,
      transformConflictSlots
    );

  // A saved shortcut is what turns this on. The field stays open without one, so
  // a suggested shortcut that is taken can be replaced right there.
  const [pasteLastOpen, setPasteLastOpen] = useState(false);
  const pasteLastActive = pasteLastOpen || !!pasteLastKey;
  const handlePasteLastToggle = async (enabled: boolean) => {
    if (!enabled) {
      if (pasteLastKey && !(await commitAgentHotkey(setPasteLastKey, ""))) return;
      setPasteLastOpen(false);
      return;
    }
    setPasteLastOpen(true);
    const suggested =
      getCachedPlatform() === "darwin" ? PASTE_LAST_SUGGESTED_MAC : PASTE_LAST_SUGGESTED;
    if (!validatePasteLastHotkey(suggested)) await commitAgentHotkey(setPasteLastKey, suggested);
  };

  const handleAnnotateToggle = async (enabled: boolean) => {
    if (!enabled) {
      if (annotateKey) {
        const cleared = await commitAgentHotkey(setAnnotateKey, "");
        if (!cleared) return;
      }
      setAnnotateEnabled(false);
      return;
    }
    setAnnotateEnabled(true);
    if (isAnnotateMacOS && !annotateScreenGranted) {
      void requestAnnotateScreenAccess();
    }
  };

  const {
    isUsingNativeShortcut,
    isUsingHyprland,
    hyprlandConfigStatus,
    gnomeHoldReleaseKey,
    gnomeHoldInputAccessDenied,
    pushToTalkUnavailableReason,
    linuxInputAccessDenied,
    waylandXWaylandOnly,
    compositorBindCommand,
  } = useHotkeyModeInfo("settings", dictationKey);
  const [effectiveDefaultHotkey, setEffectiveDefaultHotkey] = useState<string | null>(null);

  useEffect(() => {
    if (!active) return;
    let current = true;
    const loadEffectiveDefaultHotkey = async () => {
      try {
        const key = await window.electronAPI?.getEffectiveDefaultHotkey?.();
        if (current && key) setEffectiveDefaultHotkey(key);
      } catch (error) {
        if (current) logger.error("Failed to get effective default hotkey", error, "settings");
      }
    };
    void loadEffectiveDefaultHotkey();
    return () => {
      current = false;
    };
  }, [active]);

  // Keep registration ownership, but not key-capture controls, alive on section exit.
  if (!active) return null;

  return (
    <div className="space-y-6">
      {isUsingHyprland && hyprlandConfigStatus && !hyprlandConfigStatus.canWrite && (
        <Alert>
          <Info className="h-4 w-4" />
          <AlertTitle>
            {t("settingsPage.general.hotkey.hyprlandConfigWriteWarningTitle")}
          </AlertTitle>
          <AlertDescription>
            <BidiInterpolatedText
              text={t("settingsPage.general.hotkey.hyprlandConfigWriteWarningDescription", {
                path: BIDI_VALUE_TOKEN,
              })}
              value={hyprlandConfigStatus.path}
            />
          </AlertDescription>
        </Alert>
      )}
      {/* Dictation Hotkey */}
      <div>
        <SectionHeader
          title={t("settingsPage.general.hotkey.title")}
          description={t("settingsPage.general.hotkey.description")}
          note={
            isUsingHyprland ? t("settingsPage.general.hotkey.hyprlandUnbindDescription") : undefined
          }
        />
        <SettingsPanel>
          <SettingsPanelRow>
            <HotkeyListInput
              ariaLabel={t("settingsPage.general.hotkey.title")}
              value={dictationKey}
              onChange={(list) => registerHotkey(list)}
              validate={validateDictationHotkey}
              disabled={isHotkeyRegistering}
              maxHotkeys={isUsingNativeShortcut ? 1 : undefined}
              required
              footerEnd={
                effectiveDefaultHotkey &&
                dictationKey &&
                dictationKey !== effectiveDefaultHotkey ? (
                  <button
                    type="button"
                    onClick={() => registerHotkey(effectiveDefaultHotkey)}
                    disabled={isHotkeyRegistering}
                    className="text-xs text-secondary/70 hover:text-primary transition-colors disabled:opacity-50"
                  >
                    <BidiInterpolatedText
                      text={t("settingsPage.general.hotkey.resetToDefault", {
                        hotkey: BIDI_VALUE_TOKEN,
                      })}
                      value={formatHotkeyLabel(effectiveDefaultHotkey)}
                    />
                  </button>
                ) : null
              }
            />
          </SettingsPanelRow>

          {(!isUsingNativeShortcut || getCachedPlatform() === "linux") && (
            <SettingsPanelRow>
              <div className="flex items-center justify-between gap-3">
                <span className="text-xs text-secondary/80">
                  {t("settingsPage.general.hotkey.activationMode")}
                </span>
                <ActivationModeSelector
                  value={activationMode}
                  // Main may be running a session-only mode; selecting it
                  // again must not save it over the user's saved mode.
                  onChange={(mode) => {
                    if (mode !== activationMode) setActivationMode(mode);
                  }}
                  pushDisabledReason={pushToTalkUnavailableReason ?? undefined}
                />
              </div>
              {activationMode === "push" && gnomeHoldReleaseKey && (
                <p className="mt-2 text-xs text-secondary">
                  <BidiInterpolatedText
                    text={t("settingsPage.general.hotkey.gnomeHoldReleaseHint", {
                      key: BIDI_VALUE_TOKEN,
                    })}
                    value={formatHotkeyLabel(gnomeHoldReleaseKey)}
                  />
                </p>
              )}
              {/* Denied input access gets the setup box below instead. */}
              {pushToTalkUnavailableReason && !linuxInputAccessDenied && (
                <p className="mt-2 text-xs text-secondary">{pushToTalkUnavailableReason}</p>
              )}
              {getCachedPlatform() === "linux" && waylandXWaylandOnly && (
                <WaylandShortcutSetupInfo command={compositorBindCommand} />
              )}
              {getCachedPlatform() === "linux" &&
                !waylandXWaylandOnly &&
                (activationMode === "push" || linuxInputAccessDenied) && (
                  <LinuxPttSetupInfo isAvailable={!linuxInputAccessDenied && linuxPttAvailable} />
                )}
              {activationMode === "push" && gnomeHoldInputAccessDenied && (
                <LinuxPttSetupInfo isAvailable={false} releaseOrder />
              )}
            </SettingsPanelRow>
          )}
        </SettingsPanel>
      </div>

      {/* Voice Agent Hotkey */}
      {agentAllowedByPolicy && (
        <div>
          <SectionHeader
            title={t("settingsPage.general.voiceAgentHotkey.title")}
            description={t("settingsPage.general.voiceAgentHotkey.description")}
          />
          <SettingsPanel>
            <SettingsPanelRow>
              <HotkeyListInput
                ariaLabel={t("settingsPage.general.voiceAgentHotkey.title")}
                value={voiceAgentKey}
                onChange={(list) => commitAgentHotkey(setVoiceAgentKey, list)}
                onClear={() => commitAgentHotkey(setVoiceAgentKey, "")}
                validate={validateVoiceAgentHotkey}
                disabled={isAgentHotkeyCommitting}
                maxHotkeys={isUsingNativeShortcut ? 1 : undefined}
              />
            </SettingsPanelRow>
          </SettingsPanel>
        </div>
      )}

      {/* Translation Hotkey */}
      <div>
        <SectionHeader
          title={t("settingsPage.general.translationHotkey.title")}
          description={t("settingsPage.general.translationHotkey.description")}
        />
        <SettingsPanel>
          <SettingsPanelRow>
            <HotkeyListInput
              ariaLabel={t("settingsPage.general.translationHotkey.title")}
              value={translationKey}
              onChange={(list) => commitAgentHotkey(setTranslationKey, list)}
              onClear={() => commitAgentHotkey(setTranslationKey, "")}
              validate={validateTranslationHotkey}
              disabled={isAgentHotkeyCommitting}
              maxHotkeys={isUsingNativeShortcut ? 1 : undefined}
            />
          </SettingsPanelRow>
        </SettingsPanel>
      </div>

      {/* Paste Last Transcript Hotkey */}
      <div>
        <SectionHeader
          title={t("settingsPage.general.pasteLastHotkey.title")}
          description={t("settingsPage.general.pasteLastHotkey.description")}
        />
        <SettingsPanel>
          <SettingsPanelRow>
            <SettingsRow
              label={t("settingsPage.general.pasteLastHotkey.enableLabel")}
              description={t("settingsPage.general.pasteLastHotkey.enableDescription")}
            >
              <Toggle
                ariaLabel={t("settingsPage.general.pasteLastHotkey.enableLabel")}
                checked={pasteLastActive}
                disabled={isAgentHotkeyCommitting}
                onChange={(checked) => void handlePasteLastToggle(checked)}
              />
            </SettingsRow>
          </SettingsPanelRow>
          {pasteLastActive && (
            <SettingsPanelRow>
              <HotkeyListInput
                ariaLabel={t("settingsPage.general.pasteLastHotkey.title")}
                value={pasteLastKey}
                onChange={(list) => commitAgentHotkey(setPasteLastKey, list)}
                onClear={() => commitAgentHotkey(setPasteLastKey, "")}
                validate={validatePasteLastHotkey}
                disabled={isAgentHotkeyCommitting}
                maxHotkeys={isUsingNativeShortcut ? 1 : undefined}
              />
            </SettingsPanelRow>
          )}
        </SettingsPanel>
      </div>

      {/* Meeting Mode Hotkey */}
      <div>
        <SectionHeader
          title={t("settingsPage.general.meetingHotkey.title")}
          description={t("settingsPage.general.meetingHotkey.description")}
        />
        <SettingsPanel>
          <SettingsPanelRow>
            <HotkeyListInput
              ariaLabel={t("settingsPage.general.meetingHotkey.title")}
              value={meetingKey}
              onChange={(list) => registerMeetingHotkey(list)}
              onClear={async (): Promise<boolean> => {
                try {
                  const result = await window.electronAPI?.registerMeetingHotkey?.("");
                  if (result?.success) {
                    setMeetingKey("");
                    return true;
                  }
                  showAlertDialog({
                    title: t("hooks.hotkeyRegistration.titles.notRegistered"),
                    description:
                      result?.message || t("hooks.hotkeyRegistration.errors.couldNotRegister"),
                  });
                } catch {
                  showAlertDialog({
                    title: t("hooks.hotkeyRegistration.titles.notRegistered"),
                    description: t("hooks.hotkeyRegistration.errors.couldNotRegister"),
                  });
                }
                return false;
              }}
              validate={validateMeetingHotkey}
              disabled={isMeetingHotkeyRegistering}
              maxHotkeys={isUsingNativeShortcut ? 1 : undefined}
            />
          </SettingsPanelRow>
          <SettingsPanelRow className="flex items-center justify-between gap-3 border-t border-default/70">
            <span className="text-xs text-secondary/80">
              {t("settingsPage.general.meetingHotkey.layoutLabel")}
            </span>
            <Select
              value={meetingHotkeyLayoutMode}
              onValueChange={(value) =>
                setMeetingHotkeyLayoutMode(value as "side-panel" | "full-width")
              }
            >
              <SelectTrigger
                aria-label={t("settingsPage.general.meetingHotkey.layoutLabel")}
                className="h-7 w-36 text-xs rounded-lg px-2.5 [&>svg]:h-3 [&>svg]:w-3"
              >
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                <SelectItem value="full-width" className="text-xs py-1.5 ps-2.5 pe-7 rounded-md">
                  {t("settingsPage.general.meetingHotkey.layoutFullWidth")}
                </SelectItem>
                <SelectItem value="side-panel" className="text-xs py-1.5 ps-2.5 pe-7 rounded-md">
                  {t("settingsPage.general.meetingHotkey.layoutSidePanel")}
                </SelectItem>
              </SelectContent>
            </Select>
          </SettingsPanelRow>
        </SettingsPanel>
      </div>

      {/* Screen Annotation Shortcut (Beta) */}
      <div>
        <div className="mb-3">
          <div className="flex items-center gap-2">
            <h3 className="text-xs font-semibold text-primary tracking-tight">
              {t("settingsPage.general.annotateHotkey.title")}
            </h3>
            <Badge variant="secondary" className="shrink-0 text-[10px] uppercase tracking-wide">
              {t("common.beta")}
            </Badge>
          </div>
          <p className="text-xs text-secondary/80 mt-0.5 leading-relaxed">
            {t("settingsPage.general.annotateHotkey.description")}
          </p>
        </div>
        <SettingsPanel>
          <SettingsPanelRow>
            <SettingsRow
              label={t("settingsPage.general.annotateHotkey.enableLabel")}
              description={
                screenContextBlockedByOrg
                  ? t("common.managedByOrg")
                  : !annotateScreenSupported
                    ? t("annotate.errors.unsupportedPlatform")
                    : t("settingsPage.general.annotateHotkey.enableDescription")
              }
            >
              <Toggle
                ariaLabel={t("settingsPage.general.annotateHotkey.enableLabel")}
                checked={annotateActive}
                disabled={
                  !screenContextAllowedByPolicy ||
                  !annotateScreenSupported ||
                  isAgentHotkeyCommitting
                }
                onChange={(checked) => void handleAnnotateToggle(checked)}
              />
            </SettingsRow>
          </SettingsPanelRow>

          {annotateActive && (
            <>
              {annotateScreenLoaded &&
                isAnnotateMacOS &&
                (!annotateScreenGranted || annotateScreenNeedsRelaunch) && (
                  <SettingsPanelRow>
                    <PermissionCard
                      icon={Monitor}
                      title={t("settingsPage.general.annotateHotkey.permissionTitle")}
                      description={
                        annotateScreenNeedsRelaunch
                          ? t("settingsPage.general.annotateHotkey.permissionRelaunch")
                          : t("settingsPage.general.annotateHotkey.permissionDescription")
                      }
                      granted={annotateScreenGranted && !annotateScreenNeedsRelaunch}
                      onRequest={() => void requestAnnotateScreenAccess()}
                      buttonText={t("settingsPage.general.annotateHotkey.permissionButton")}
                    />
                  </SettingsPanelRow>
                )}

              <SettingsPanelRow>
                <HotkeyListInput
                  ariaLabel={t("settingsPage.general.annotateHotkey.title")}
                  value={annotateKey}
                  onChange={(list) => commitAgentHotkey(setAnnotateKey, list)}
                  onClear={() => commitAgentHotkey(setAnnotateKey, "")}
                  validate={validateAnnotateHotkey}
                  disabled={isAgentHotkeyCommitting}
                  maxHotkeys={isUsingNativeShortcut ? 1 : undefined}
                />
              </SettingsPanelRow>

              <SettingsPanelRow>
                <button
                  type="button"
                  aria-expanded={annotateAdvancedOpen}
                  aria-controls={annotateAdvancedOpen ? annotateAdvancedPanelId : undefined}
                  onClick={() => setAnnotateAdvancedOpen((open) => !open)}
                  className="flex w-full items-center gap-2 text-start text-xs text-secondary transition-colors hover:text-primary"
                >
                  <span className="flex-1 font-medium">
                    {t("settingsPage.general.annotateHotkey.advancedOptions")}
                  </span>
                  <ChevronDown
                    aria-hidden="true"
                    className={
                      annotateAdvancedOpen
                        ? "size-4 rotate-180 transition-transform"
                        : "size-4 transition-transform"
                    }
                  />
                </button>
              </SettingsPanelRow>

              {annotateAdvancedOpen && (
                <div
                  id={annotateAdvancedPanelId}
                  className="divide-y divide-default/60 dark:divide-default/50"
                >
                  <SettingsPanelRow className="flex items-center justify-between gap-3">
                    <span className="text-xs text-secondary/80">
                      {t("settingsPage.general.annotateHotkey.defaultTargetLabel")}
                    </span>
                    <Select value={annotateDefaultTarget} onValueChange={setAnnotateDefaultTarget}>
                      <SelectTrigger
                        aria-label={t("settingsPage.general.annotateHotkey.defaultTargetLabel")}
                        className="h-7 w-auto min-w-52 max-w-[18rem] text-xs rounded-lg px-2.5 [&>svg]:h-3 [&>svg]:w-3"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem
                          value="lastUsed"
                          className="text-xs py-1.5 ps-2.5 pe-7 rounded-md"
                        >
                          {t("settingsPage.general.annotateHotkey.targetLastUsed")}
                        </SelectItem>
                        <SelectItem
                          value="previous"
                          className="text-xs py-1.5 ps-2.5 pe-7 rounded-md"
                        >
                          {t("settingsPage.general.annotateHotkey.targetPrevious")}
                        </SelectItem>
                        <SelectItem
                          value="claude-code"
                          className="text-xs py-1.5 ps-2.5 pe-7 rounded-md"
                        >
                          Claude Code
                        </SelectItem>
                        <SelectItem
                          value="claude"
                          className="text-xs py-1.5 ps-2.5 pe-7 rounded-md"
                        >
                          Claude
                        </SelectItem>
                        <SelectItem
                          value="chatgpt"
                          className="text-xs py-1.5 ps-2.5 pe-7 rounded-md"
                        >
                          ChatGPT
                        </SelectItem>
                        <SelectItem
                          value="gemini"
                          className="text-xs py-1.5 ps-2.5 pe-7 rounded-md"
                        >
                          Gemini
                        </SelectItem>
                        <SelectItem
                          value="antigravity"
                          className="text-xs py-1.5 ps-2.5 pe-7 rounded-md"
                        >
                          Antigravity
                        </SelectItem>
                        <SelectItem
                          value="cursor"
                          className="text-xs py-1.5 ps-2.5 pe-7 rounded-md"
                        >
                          Cursor
                        </SelectItem>
                        <SelectItem value="grok" className="text-xs py-1.5 ps-2.5 pe-7 rounded-md">
                          Grok
                        </SelectItem>
                        <SelectItem
                          value="clipboard"
                          className="text-xs py-1.5 ps-2.5 pe-7 rounded-md"
                        >
                          {t("settingsPage.general.annotateHotkey.targetClipboard")}
                        </SelectItem>
                      </SelectContent>
                    </Select>
                  </SettingsPanelRow>

                  <SettingsPanelRow className="flex items-center justify-between gap-3">
                    <span className="text-xs text-secondary/80">
                      {t("settingsPage.general.annotateHotkey.cropModeLabel")}
                    </span>
                    <Select
                      value={annotateCropMode}
                      onValueChange={(value) => setAnnotateCropMode(value as "full" | "region")}
                    >
                      <SelectTrigger
                        aria-label={t("settingsPage.general.annotateHotkey.cropModeLabel")}
                        className="h-7 w-auto min-w-52 max-w-[18rem] text-xs rounded-lg px-2.5 [&>svg]:h-3 [&>svg]:w-3"
                      >
                        <SelectValue />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="full" className="text-xs py-1.5 ps-2.5 pe-7 rounded-md">
                          {t("settingsPage.general.annotateHotkey.cropModeFull")}
                        </SelectItem>
                        <SelectItem
                          value="region"
                          className="text-xs py-1.5 ps-2.5 pe-7 rounded-md"
                        >
                          {t("settingsPage.general.annotateHotkey.cropModeRegion")}
                        </SelectItem>
                      </SelectContent>
                    </Select>
                  </SettingsPanelRow>

                  <SettingsPanelRow>
                    <SettingsRow
                      label={t("settingsPage.general.annotateHotkey.autoSubmitLabel")}
                      description={t("settingsPage.general.annotateHotkey.autoSubmitDescription")}
                    >
                      <Toggle
                        ariaLabel={t("settingsPage.general.annotateHotkey.autoSubmitLabel")}
                        checked={annotateAutoSubmit}
                        onChange={setAnnotateAutoSubmit}
                      />
                    </SettingsRow>
                  </SettingsPanelRow>

                  <SettingsPanelRow>
                    <SettingsRow
                      label={t("settingsPage.general.annotateHotkey.newChatLabel")}
                      description={t("settingsPage.general.annotateHotkey.newChatDescription")}
                    >
                      <Toggle
                        ariaLabel={t("settingsPage.general.annotateHotkey.newChatLabel")}
                        checked={annotateNewChat}
                        onChange={setAnnotateNewChat}
                      />
                    </SettingsRow>
                  </SettingsPanelRow>

                  <SettingsPanelRow>
                    <SettingsRow
                      label={t("settingsPage.general.annotateHotkey.saveCapturesLabel")}
                      description={t("settingsPage.general.annotateHotkey.saveCapturesDescription")}
                    >
                      <Toggle
                        ariaLabel={t("settingsPage.general.annotateHotkey.saveCapturesLabel")}
                        checked={annotateSaveCaptures}
                        onChange={setAnnotateSaveCaptures}
                      />
                    </SettingsRow>
                  </SettingsPanelRow>

                  {annotateSaveCaptures && (
                    <SettingsPanelRow className="flex items-center justify-between gap-3">
                      <span className="text-xs text-secondary/80">
                        {t("settingsPage.general.annotateHotkey.retentionLabel")}
                      </span>
                      <Select
                        value={String(annotateCaptureRetentionDays)}
                        onValueChange={(value) => setAnnotateCaptureRetentionDays(Number(value))}
                      >
                        <SelectTrigger
                          aria-label={t("settingsPage.general.annotateHotkey.retentionLabel")}
                          className="h-7 w-auto min-w-52 max-w-[18rem] text-xs rounded-lg px-2.5 [&>svg]:h-3 [&>svg]:w-3"
                        >
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          <SelectItem value="7" className="text-xs py-1.5 ps-2.5 pe-7 rounded-md">
                            {t("settingsPage.general.annotateHotkey.retention7Days")}
                          </SelectItem>
                          <SelectItem value="30" className="text-xs py-1.5 ps-2.5 pe-7 rounded-md">
                            {t("settingsPage.general.annotateHotkey.retention30Days")}
                          </SelectItem>
                          <SelectItem value="90" className="text-xs py-1.5 ps-2.5 pe-7 rounded-md">
                            {t("settingsPage.general.annotateHotkey.retention90Days")}
                          </SelectItem>
                          <SelectItem value="0" className="text-xs py-1.5 ps-2.5 pe-7 rounded-md">
                            {t("settingsPage.general.annotateHotkey.retentionManual")}
                          </SelectItem>
                        </SelectContent>
                      </Select>
                    </SettingsPanelRow>
                  )}

                  {(savedCapturesCount > 0 || annotateSaveCaptures) && (
                    <SettingsPanelRow className="flex items-center justify-between gap-3">
                      <span className="text-xs text-secondary/80">
                        {t("settingsPage.general.annotateHotkey.savedCount", {
                          count: savedCapturesCount,
                        })}
                      </span>
                      <Button
                        variant="outline"
                        size="sm"
                        disabled={savedCapturesCount === 0}
                        onClick={() =>
                          showConfirmDialog({
                            title: t("settingsPage.general.annotateHotkey.deleteAllConfirmTitle"),
                            description: t(
                              "settingsPage.general.annotateHotkey.deleteAllConfirmDescription"
                            ),
                            confirmText: t("settingsPage.general.annotateHotkey.deleteAllCaptures"),
                            variant: "destructive",
                            onConfirm: () => void deleteAllCaptures(),
                          })
                        }
                        className="h-7 text-xs"
                      >
                        <Trash2 className="me-1.5 h-3.5 w-3.5" />
                        {t("settingsPage.general.annotateHotkey.deleteAllCaptures")}
                      </Button>
                    </SettingsPanelRow>
                  )}
                </div>
              )}
            </>
          )}

          {/* Standalone Delete All Captures row when disabled with saved captures still on disk. */}
          {!annotateActive && savedCapturesCount > 0 && (
            <SettingsPanelRow className="flex items-center justify-between gap-3">
              <span className="text-xs text-secondary/80">
                {t("settingsPage.general.annotateHotkey.savedCount", {
                  count: savedCapturesCount,
                })}
              </span>
              <Button
                variant="outline"
                size="sm"
                onClick={() =>
                  showConfirmDialog({
                    title: t("settingsPage.general.annotateHotkey.deleteAllConfirmTitle"),
                    description: t(
                      "settingsPage.general.annotateHotkey.deleteAllConfirmDescription"
                    ),
                    confirmText: t("settingsPage.general.annotateHotkey.deleteAllCaptures"),
                    variant: "destructive",
                    onConfirm: () => void deleteAllCaptures(),
                  })
                }
                className="h-7 text-xs"
              >
                <Trash2 className="me-1.5 h-3.5 w-3.5" />
                {t("settingsPage.general.annotateHotkey.deleteAllCaptures")}
              </Button>
            </SettingsPanelRow>
          )}
        </SettingsPanel>
      </div>
      <ConfirmDialog
        open={confirmDialog.open}
        onOpenChange={(open) => !open && hideConfirmDialog()}
        title={confirmDialog.title}
        description={confirmDialog.description}
        confirmText={confirmDialog.confirmText}
        cancelText={confirmDialog.cancelText}
        onConfirm={confirmDialog.onConfirm}
        variant={confirmDialog.variant}
      />

      {transformConflictSlots.length > 0 && (
        <div>
          <SectionHeader
            title={t("settingsPage.general.transformHotkeys.title")}
            description={t("settingsPage.general.transformHotkeys.description")}
          />
          <SettingsPanel>
            {transformConflictSlots.map((slot) => (
              <SettingsPanelRow
                key={`${slot.label}:${slot.hotkey}`}
                className="flex items-center justify-between gap-3"
              >
                <span className="min-w-0 truncate text-xs text-primary">{slot.label}</span>
                <kbd className="shrink-0 rounded-md border border-default bg-surface-secondary px-2 py-0.5 font-mono text-[11px] text-secondary">
                  {formatHotkeyLabel(slot.hotkey)}
                </kbd>
              </SettingsPanelRow>
            ))}
            {onOpenTransforms && (
              <SettingsPanelRow className="flex justify-end border-t border-default/70">
                <Button type="button" variant="outline" size="sm" onClick={onOpenTransforms}>
                  {t("settingsPage.general.transformHotkeys.manage")}
                </Button>
              </SettingsPanelRow>
            )}
          </SettingsPanel>
        </div>
      )}
    </div>
  );
}

export default function HotkeysSection(props: Props) {
  return (
    <KeepAlive active={props.active}>
      <HotkeysControls {...props} />
    </KeepAlive>
  );
}
