import { useState, useCallback, useEffect, useRef } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import type { PasteToolsResult } from "../types/electron";
import { useLocalStorage } from "./useLocalStorage";
import logger from "../utils/logger";
import { usesAppControlPicker } from "../utils/macAppControl";
import { clearAccessibilitySkipped } from "../utils/permissions";

export interface UsePermissionsReturn {
  // State
  micPermissionGranted: boolean;
  accessibilityPermissionGranted: boolean;
  accessibilityChecked: boolean;
  micPermissionError: string | null;
  pasteToolsInfo: PasteToolsResult | null;
  isCheckingPasteTools: boolean;
  accessibilityTroubleshooting: boolean;

  requestMicPermission: () => Promise<void>;
  requestAccessibilityPermission: () => Promise<void>;
  checkPasteToolsAvailability: () => Promise<PasteToolsResult | null>;
  openMicPrivacySettings: () => Promise<void>;
  openAccessibilitySettings: () => Promise<void>;
  openSoundInputSettings: () => Promise<void>;
  setMicPermissionGranted: (granted: boolean) => void;
  setAccessibilityPermissionGranted: (granted: boolean) => void;
}

export interface UsePermissionsProps {
  showAlertDialog: (dialog: { title: string; description?: string }) => void;
}

interface UsePermissionsOptions {
  macAccessibilityChecksEnabled?: boolean;
}

const stopTracks = (stream?: MediaStream) => {
  try {
    stream?.getTracks?.().forEach((track) => track.stop());
  } catch {
    // ignore track cleanup errors
  }
};

const getPlatformSettingsPath = (t: TFunction): string => {
  if (typeof navigator !== "undefined") {
    const ua = navigator.userAgent.toLowerCase();
    if (ua.includes("win")) return t("hooks.permissions.paths.windowsMicrophone");
    if (ua.includes("linux")) return t("hooks.permissions.paths.linuxSound");
  }
  return t("hooks.permissions.paths.defaultSound");
};

const getPlatformPrivacyPath = (t: TFunction): string => {
  if (typeof navigator !== "undefined") {
    const ua = navigator.userAgent.toLowerCase();
    if (ua.includes("win")) return t("hooks.permissions.paths.windowsMicrophone");
    if (ua.includes("linux")) return t("hooks.permissions.paths.linuxPrivacy");
  }
  return t("hooks.permissions.paths.defaultPrivacy");
};

const getPlatform = (): "darwin" | "win32" | "linux" => {
  if (typeof window !== "undefined" && window.electronAPI?.getPlatform) {
    const platform = window.electronAPI.getPlatform();
    if (platform === "darwin" || platform === "win32" || platform === "linux") {
      return platform;
    }
  }
  // Fallback to user agent detection
  if (typeof navigator !== "undefined") {
    const ua = navigator.userAgent.toLowerCase();
    if (ua.includes("mac")) return "darwin";
    if (ua.includes("win")) return "win32";
    if (ua.includes("linux")) return "linux";
  }
  return "darwin"; // Default fallback
};

const describeMicError = (error: unknown, t: TFunction): string => {
  if (!error || typeof error !== "object") {
    return t("hooks.permissions.micErrors.accessFailed");
  }

  const err = error as { name?: string; message?: string };
  const name = err.name || "";
  const message = (err.message || "").toLowerCase();
  const settingsPath = getPlatformSettingsPath(t);
  const privacyPath = getPlatformPrivacyPath(t);

  if (name === "NotFoundError") {
    return t("hooks.permissions.micErrors.noMicrophones", { settingsPath });
  }

  if (name === "NotAllowedError" || name === "SecurityError") {
    return t("hooks.permissions.micErrors.permissionDenied", { privacyPath });
  }

  if (name === "NotReadableError" || name === "AbortError") {
    return t("hooks.permissions.micErrors.couldNotStart", { settingsPath });
  }

  if (message.includes("no audio input") || message.includes("not available")) {
    return t("hooks.permissions.micErrors.noActiveInput", { settingsPath });
  }

  return t("hooks.permissions.micErrors.unknown", {
    error: err.message || t("hooks.permissions.micErrors.unknownFallback"),
  });
};

export const usePermissions = (
  showAlertDialog?: UsePermissionsProps["showAlertDialog"],
  { macAccessibilityChecksEnabled = true }: UsePermissionsOptions = {}
): UsePermissionsReturn => {
  const { t } = useTranslation();
  const [micPermissionGranted, setMicPermissionGranted] = useLocalStorage(
    "micPermissionGranted",
    false
  );
  const [micPermissionError, setMicPermissionError] = useState<string | null>(null);
  const [accessibilityPermissionGranted, setStoredAccessibilityPermissionGranted] = useLocalStorage(
    "accessibilityPermissionGranted",
    false
  );
  const setAccessibilityPermissionGranted = useCallback(
    (granted: boolean) => {
      setStoredAccessibilityPermissionGranted(granted);
      if (granted && getPlatform() === "darwin") {
        clearAccessibilitySkipped();
      }
    },
    [setStoredAccessibilityPermissionGranted]
  );
  const [accessibilityChecked, setAccessibilityChecked] = useState(
    () => getPlatform() !== "darwin"
  );
  const [pasteToolsInfo, setPasteToolsInfo] = useState<PasteToolsResult | null>(null);
  const [isCheckingPasteTools, setIsCheckingPasteTools] = useState(false);
  const [accessibilityTroubleshooting, setAccessibilityTroubleshooting] = useState(false);
  const accessibilityPollCount = useRef(0);
  const owner = useRef(0);
  const pasteRequest = useRef(0);
  const micRequest = useRef(0);
  const accessibilityRequest = useRef(0);

  useEffect(
    () => () => {
      ++owner.current;
      ++pasteRequest.current;
      ++micRequest.current;
      ++accessibilityRequest.current;
    },
    []
  );

  const checkAccessibility = useCallback(
    async (poll = false) => {
      const request = ++accessibilityRequest.current;
      try {
        const granted = await window.electronAPI?.checkAccessibilityPermission?.(true);
        if (request !== accessibilityRequest.current || granted === undefined) return;
        setAccessibilityPermissionGranted(granted);
        setAccessibilityChecked(true);
        if (granted) {
          setAccessibilityTroubleshooting(false);
          accessibilityPollCount.current = 0;
        } else if (poll && ++accessibilityPollCount.current >= 5) {
          setAccessibilityTroubleshooting(true);
        }
      } catch {}
    },
    [setAccessibilityPermissionGranted]
  );

  const openSystemSettings = useCallback(
    async (
      settingType: "microphone" | "sound" | "accessibility",
      apiMethod: () => Promise<{ success: boolean; error?: string } | undefined> | undefined
    ) => {
      const appControl = settingType === "accessibility" && usesAppControlPicker();
      const titles = {
        microphone: t("hooks.permissions.settingsTitles.microphone"),
        sound: t("hooks.permissions.settingsTitles.sound"),
        accessibility: appControl
          ? t("hooks.audioRecording.errorActions.soundSettingsFailed")
          : t("hooks.permissions.settingsTitles.accessibility"),
      };
      const unableToOpenDescriptions = {
        microphone: t("hooks.permissions.settingsErrors.unableToOpenMicrophone"),
        sound: t("hooks.permissions.settingsErrors.unableToOpenSound"),
        accessibility: appControl
          ? t("settingsPage.permissions.appControlReview")
          : t("hooks.permissions.settingsErrors.unableToOpenAccessibility"),
      };
      try {
        const result = await apiMethod?.();
        if (result && !result.success && (appControl || result.error)) {
          showAlertDialog?.({
            title: titles[settingType],
            description: appControl ? unableToOpenDescriptions.accessibility : result.error,
          });
        }
      } catch (error) {
        logger.error(`Failed to open ${settingType} settings:`, error);
        showAlertDialog?.({
          title: titles[settingType],
          description: unableToOpenDescriptions[settingType],
        });
      }
    },
    [showAlertDialog, t]
  );

  const openAccessibilitySettings = useCallback(
    () => openSystemSettings("accessibility", window.electronAPI?.openAccessibilitySettings),
    [openSystemSettings]
  );

  const openMicPrivacySettings = useCallback(
    () => openSystemSettings("microphone", window.electronAPI?.openMicrophoneSettings),
    [openSystemSettings]
  );

  const openSoundInputSettings = useCallback(
    () => openSystemSettings("sound", window.electronAPI?.openSoundInputSettings),
    [openSystemSettings]
  );

  const requestMicPermission = useCallback(async () => {
    const request = ++micRequest.current;
    if (!navigator?.mediaDevices || typeof navigator.mediaDevices.getUserMedia !== "function") {
      const message = t("hooks.permissions.micUnavailable");
      setMicPermissionError(message);
      if (showAlertDialog) {
        showAlertDialog({
          title: t("hooks.permissions.titles.microphoneUnavailable"),
          description: message,
        });
      } else {
        alert(message);
      }
      return;
    }

    setMicPermissionError(null);

    try {
      // macOS hardened runtime requires main-process mic prompt before getUserMedia works
      if (window.electronAPI?.requestMicrophoneAccess) {
        try {
          await window.electronAPI.requestMicrophoneAccess();
        } catch {
          // ignored — getUserMedia below will surface the error
        }
      }

      if (request !== micRequest.current) return;
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stopTracks(stream);
      if (request !== micRequest.current) return;
      setMicPermissionGranted(true);
      setMicPermissionError(null);
    } catch (err) {
      if (request !== micRequest.current) return;
      logger.error("Microphone permission denied:", err);
      const message = describeMicError(err, t);
      setMicPermissionError(message);
      if (showAlertDialog) {
        showAlertDialog({
          title: t("hooks.permissions.titles.microphonePermissionRequired"),
          description: message,
        });
      } else {
        alert(message);
      }
    }
  }, [showAlertDialog, t, setMicPermissionGranted]);

  const checkPasteToolsAvailability = useCallback(async (): Promise<PasteToolsResult | null> => {
    const request = ++pasteRequest.current;
    setIsCheckingPasteTools(true);
    try {
      if (window.electronAPI?.checkPasteTools) {
        const result = await window.electronAPI.checkPasteTools();
        if (request !== pasteRequest.current) return null;
        setPasteToolsInfo(result);

        // On Windows and Linux with tools available, auto-grant accessibility
        if (result.platform === "win32") {
          setAccessibilityPermissionGranted(true);
        } else if (result.platform === "linux" && result.available) {
          setAccessibilityPermissionGranted(true);
        }
        return result;
      }
      return null;
    } catch (error) {
      logger.error("Failed to check paste tools:", error);
      return null;
    } finally {
      if (request === pasteRequest.current) setIsCheckingPasteTools(false);
    }
  }, [setAccessibilityPermissionGranted]);

  const requestAccessibilityPermission = useCallback(async () => {
    const generation = owner.current;
    const platform = getPlatform();

    if (platform === "darwin") {
      // Check if already granted. Read directly: the 2 s poll supersedes checkAccessibility's reads.
      const alreadyGranted = await window.electronAPI?.checkAccessibilityPermission?.(true);
      if (generation !== owner.current) return;
      if (alreadyGranted) {
        ++accessibilityRequest.current;
        setAccessibilityPermissionGranted(true);
        setAccessibilityChecked(true);
        return;
      }

      // Open System Settings directly — avoids the undismissable macOS TCC dialog
      // that isTrustedAccessibilityClient(true) would show.
      await openAccessibilitySettings();
      return;
    }

    // On Windows, PowerShell SendKeys is always available
    if (platform === "win32") {
      setAccessibilityPermissionGranted(true);
      return;
    }

    // On Linux, auto-paste is optional — grant regardless of paste tool availability
    if (platform === "linux") {
      await checkPasteToolsAvailability();
      if (generation === owner.current) setAccessibilityPermissionGranted(true);
    }
  }, [openAccessibilitySettings, checkPasteToolsAvailability, setAccessibilityPermissionGranted]);

  // Check paste tools on mount
  useEffect(() => {
    checkPasteToolsAvailability();
  }, [checkPasteToolsAvailability]);

  // On macOS, re-validate microphone permission on mount to override stale
  // localStorage values (e.g. after TCC reset or app update).
  useEffect(() => {
    if (getPlatform() !== "darwin") return;
    const request = ++micRequest.current;
    window.electronAPI
      ?.checkMicrophoneAccess?.()
      .then((result) => {
        if (result && request === micRequest.current) setMicPermissionGranted(result.granted);
      })
      .catch(() => {});
    const requests = micRequest;
    return () => {
      ++requests.current;
    };
  }, [setMicPermissionGranted]);

  // On macOS, re-validate accessibility permission once this screen is allowed
  // to touch protected features, overriding stale localStorage values.
  useEffect(() => {
    if (getPlatform() !== "darwin" || !macAccessibilityChecksEnabled) return;
    const refresh = () => void checkAccessibility();
    refresh();
    // A grant can be revoked in System Settings after polling has stopped.
    const appControl = usesAppControlPicker();
    if (appControl) window.addEventListener("focus", refresh);
    const requests = accessibilityRequest;
    return () => {
      if (appControl) window.removeEventListener("focus", refresh);
      ++requests.current;
    };
  }, [macAccessibilityChecksEnabled, checkAccessibility]);

  // Poll for accessibility permission changes on macOS (e.g. user grants in System Settings)
  useEffect(() => {
    if (getPlatform() !== "darwin" || !macAccessibilityChecksEnabled) return;
    if (accessibilityPermissionGranted) {
      setAccessibilityTroubleshooting(false);
      accessibilityPollCount.current = 0;
      return;
    }

    const interval = setInterval(() => {
      void checkAccessibility(true);
    }, 2000);

    const requests = accessibilityRequest;
    return () => {
      clearInterval(interval);
      ++requests.current;
    };
  }, [accessibilityPermissionGranted, macAccessibilityChecksEnabled, checkAccessibility]);

  return {
    micPermissionGranted,
    accessibilityPermissionGranted,
    accessibilityChecked,
    micPermissionError,
    pasteToolsInfo,
    isCheckingPasteTools,
    accessibilityTroubleshooting,
    requestMicPermission,
    requestAccessibilityPermission,
    checkPasteToolsAvailability,
    openMicPrivacySettings,
    openAccessibilitySettings,
    openSoundInputSettings,
    setMicPermissionGranted,
    setAccessibilityPermissionGranted,
  };
};
