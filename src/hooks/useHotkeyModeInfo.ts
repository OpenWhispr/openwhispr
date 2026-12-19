import { useEffect, useState } from "react";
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
  compositorBindCommand: "",
  hyprlandConfigStatus: null,
  loaded: false,
};

export function useHotkeyModeInfo(scope: string, hotkey?: string): HotkeyModeInfo {
  const [modeInfo, setModeInfo] = useState<HotkeyModeInfo>(DEFAULT_INFO);

  useEffect(() => {
    let cancelled = false;
    let latestRequest = 0;
    const checkHotkeyMode = async (): Promise<void> => {
      const request = ++latestRequest;
      try {
        const info = await window.electronAPI?.getHotkeyModeInfo?.(hotkey);
        if (!info || cancelled || request !== latestRequest) return;
        setModeInfo({
          ...DEFAULT_INFO,
          supportsPushToTalk: info.supportsPushToTalk,
          pushToTalkUnavailableReason: info.pushToTalkUnavailableReason,
          loaded: true,
        });
      } catch (error) {
        logger.error("Failed to check hotkey mode", { error }, scope);
      }
    };
    void checkHotkeyMode();
    return () => {
      cancelled = true;
    };
  }, [scope, hotkey]);

  return modeInfo;
}
