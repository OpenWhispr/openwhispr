import { useEffect, useState } from "react";

function isDocumentActive(): boolean {
  if (typeof document === "undefined") return true;
  if (document.hidden) return false;
  return typeof document.hasFocus === "function" ? document.hasFocus() : true;
}

/**
 * Tracks whether the window is both visible and focused. The Control Panel runs
 * with `backgroundThrottling: false`, so `document.hidden` stays `false` even
 * when hidden in the tray; checking `document.hasFocus()` on mount and focus
 * transitions prevents CSS animations from leaking CPU in hidden/unfocused windows.
 */
export function useWindowActive(enabled = true): boolean {
  const [active, setActive] = useState(() => (enabled ? isDocumentActive() : false));

  useEffect(() => {
    if (!enabled) {
      setActive(false);
      return;
    }

    const sync = () => setActive(isDocumentActive());
    const onFocus = () => setActive(!document.hidden);
    const onBlur = () => setActive(false);

    sync();
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    document.addEventListener("visibilitychange", sync);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
      document.removeEventListener("visibilitychange", sync);
    };
  }, [enabled]);

  return enabled && active;
}
