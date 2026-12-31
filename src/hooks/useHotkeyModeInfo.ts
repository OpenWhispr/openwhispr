import { useEffect, useState } from "react";
import { parseHotkeyList } from "../utils/hotkeys";
import logger from "../utils/logger";

export interface HyprlandConfigStatus {
  canWrite: boolean;
  path: string;
}

export interface HotkeyModeInfo {
  isUsingNativeShortcut: boolean;
  isUsingHyprland: boolean;
  /**
   * GNOME only: the hotkey's main key, when Hold can stop only if that key is
   * released before the modifiers (the evdev listener can't read the keyboard).
   */
  gnomeHoldReleaseKey: string | null;
  /** GNOME only: joining the input group would let Hold stop in any release order. */
  gnomeHoldInputAccessDenied: boolean;
  supportsPushToTalk: boolean;
  pushToTalkUnavailableReason: string | null;
  /** Linux only: the evdev listener cannot read /dev/input, which Hold needs. */
  linuxInputAccessDenied: boolean;
  /** Unmanaged Wayland without /dev/input access: globalShortcut works only in XWayland apps. */
  waylandXWaylandOnly: boolean;
  compositorBindCommand: string;
  hyprlandConfigStatus: HyprlandConfigStatus | null;
  /** False until main has answered; the defaults above are optimistic placeholders. */
  loaded: boolean;
}

const DEFAULT_INFO: HotkeyModeInfo = {
  isUsingNativeShortcut: false,
  isUsingHyprland: false,
  gnomeHoldReleaseKey: null,
  gnomeHoldInputAccessDenied: false,
  supportsPushToTalk: true,
  pushToTalkUnavailableReason: null,
  linuxInputAccessDenied: false,
  waylandXWaylandOnly: false,
  compositorBindCommand: "open-whispr --toggle-dictation",
  hyprlandConfigStatus: null,
  loaded: false,
};

/**
 * Resolves how the dictation hotkey is registered for the current session
 * (native shortcut, Hyprland) and, on Hyprland, whether its config is
 * persistable. `scope` tags log output for the calling surface.
 */
export function useHotkeyModeInfo(
  scope: string,
  hotkey?: string,
  slotName: "dictation" | "voiceAgent" = "dictation"
): HotkeyModeInfo {
  const defaultBindCommand =
    slotName === "voiceAgent"
      ? "open-whispr --toggle-voice-agent"
      : "open-whispr --toggle-dictation";
  const [modeInfo, setModeInfo] = useState<HotkeyModeInfo>(() => ({
    ...DEFAULT_INFO,
    compositorBindCommand: defaultBindCommand,
  }));

  useEffect(() => {
    let cancelled = false;
    let latestRequest = 0;
    const checkHotkeyMode = async (): Promise<void> => {
      const request = ++latestRequest;
      try {
        const info = await window.electronAPI?.getHotkeyModeInfo?.(hotkey, slotName);
        if (!info || cancelled || request !== latestRequest) return;
        const hyprlandConfigStatus = info.isUsingHyprland
          ? ((await window.electronAPI?.getHyprlandConfigStatus?.()) ?? null)
          : null;
        if (cancelled || request !== latestRequest) return;
        setModeInfo({
          isUsingNativeShortcut: info.isUsingNativeShortcut,
          isUsingHyprland: info.isUsingHyprland,
          gnomeHoldReleaseKey: info.gnomeHoldReleaseKey ?? null,
          gnomeHoldInputAccessDenied: info.gnomeHoldInputAccessDenied ?? false,
          supportsPushToTalk: info.supportsPushToTalk,
          pushToTalkUnavailableReason: info.pushToTalkUnavailableReason,
          linuxInputAccessDenied: info.linuxInputAccessDenied ?? false,
          waylandXWaylandOnly: info.waylandXWaylandOnly ?? false,
          compositorBindCommand: info.compositorBindCommand ?? defaultBindCommand,
          hyprlandConfigStatus,
          loaded: true,
        });
      } catch (error) {
        logger.error("Failed to check hotkey mode", { error }, scope);
      }
    };
    const unsubscribeWindows = window.electronAPI?.onWindowsPushToTalkUnavailable?.(
      ({ reason }) => {
        if (reason === "startup_failed") void checkHotkeyMode();
      }
    );
    const unsubscribeLinux = window.electronAPI?.onLinuxHotkeyUnrecognized?.((refusedKey) => {
      if (hotkey === undefined || parseHotkeyList(hotkey).includes(refusedKey)) {
        void checkHotkeyMode();
      }
    });
    const unsubscribeLinuxPermission = window.electronAPI?.onLinuxPttPermissionDenied?.(() => {
      void checkHotkeyMode();
    });
    void checkHotkeyMode();
    return () => {
      cancelled = true;
      unsubscribeWindows?.();
      unsubscribeLinux?.();
      unsubscribeLinuxPermission?.();
    };
  }, [scope, hotkey, slotName, defaultBindCommand]);

  return modeInfo;
}
