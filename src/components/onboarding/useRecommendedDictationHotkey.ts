import { useEffect, useState, type Dispatch, type SetStateAction } from "react";
import { getDefaultHotkey, parseHotkeyList } from "../../utils/hotkeys";
import logger from "../../utils/logger";
import { getPlatform } from "../../utils/platform";

/**
 * Tracks main's actual registration: the platform default may be unregistrable
 * (GNOME gsettings and X11 reject modifier-only combos like Control+Super), in
 * which case main silently registered FALLBACK_HOTKEYS instead. Recommend and
 * teach the key that really works, not the one that always errors.
 */
export function useRecommendedDictationHotkey(
  setDictationHotkey: Dispatch<SetStateAction<string>>
): string {
  const [recommended, setRecommended] = useState(getDefaultHotkey);

  useEffect(() => {
    let cancelled = false;
    const adoptFallback = (hotkeys?: string | null) => {
      const fallback = parseHotkeyList(hotkeys)[0];
      if (!fallback) return;
      setDictationHotkey(fallback);
      setRecommended(fallback);
    };
    void window.electronAPI
      ?.getEffectiveDefaultHotkey?.()
      .then(async (key) => {
        const effective = parseHotkeyList(key)[0];
        if (cancelled || !effective) return;
        if (getPlatform() === "win32" && effective !== getDefaultHotkey()) {
          // Without its key listener Windows also loses a saved Right Ctrl, so take
          // the shortcut main has registered rather than only replacing the default.
          const active = parseHotkeyList(await window.electronAPI?.getActiveDictationKey?.())[0];
          if (cancelled) return;
          adoptFallback(active && active !== getDefaultHotkey() ? active : effective);
          return;
        }
        setRecommended(effective);
        // finalizeOnboarding registers dictationHotkey without further input on
        // routes that never show the hotkey step, so an unregistrable renderer
        // default has to be replaced here, not just in the recommendation.
        setDictationHotkey((current) => (current === getDefaultHotkey() ? effective : current));
      })
      .catch((error) =>
        logger.warn("Failed to read effective default hotkey", { error }, "onboarding")
      );
    const unsubscribe = window.electronAPI?.onHotkeyFallbackUsed?.((data) =>
      adoptFallback(data?.fallback)
    );
    const unsubscribeWindowsBlocked = window.electronAPI?.onWindowsPushToTalkUnavailable?.((data) =>
      adoptFallback(data?.hotkey)
    );
    return () => {
      cancelled = true;
      unsubscribe?.();
      unsubscribeWindowsBlocked?.();
    };
  }, [setDictationHotkey]);

  return recommended;
}
