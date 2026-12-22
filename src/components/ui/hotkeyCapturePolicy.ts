export const MODIFIER_ONLY_HOLD_THRESHOLD_MS = 200;

export function hasMetModifierOnlyHoldThreshold(holdDurationMs: number): boolean {
  return holdDurationMs >= MODIFIER_ONLY_HOLD_THRESHOLD_MS;
}

export function shouldAcceptModifierOnlyCapture(hotkey: string, holdDurationMs: number): boolean {
  return hotkey.startsWith("Right") || hasMetModifierOnlyHoldThreshold(holdDurationMs);
}

export function shouldRestoreCaptureFocus(
  activeElement: Element | null,
  body: HTMLElement | null
): boolean {
  return activeElement === null || activeElement === body;
}

export interface HeldModifiers {
  ctrl: boolean;
  meta: boolean;
  alt: boolean;
  shift: boolean;
}

type ModifierKeyEvent = Pick<
  KeyboardEvent,
  "code" | "ctrlKey" | "metaKey" | "altKey" | "shiftKey"
> & {
  key?: string;
  getModifierState?: (keyArg: string) => boolean;
};

const ASCII_LETTER = /^[a-zA-Z]$/;
const LAYOUT_PUNCTUATION = new Set([",", ".", ";", "'", "-", "=", "[", "]", "\\", "/", "`"]);

/**
 * Windows synthesizes a Left Control press before Right Alt on AltGr layouts
 * (e.g. AZERTY, QWERTZ) and reports the Right Alt event with `key: "AltGraph"`.
 */
export function isAltGraphEvent(e: ModifierKeyEvent): boolean {
  return (
    e.key === "AltGraph" || (e.code === "AltRight" && Boolean(e.getModifierState?.("AltGraph")))
  );
}

/**
 * Prefer the layout-mapped ASCII letter or non-digit punctuation from `e.key`
 * over the US physical `e.code` so AZERTY/QWERTZ/Dvorak chords match the
 * virtual key Windows and Electron globalShortcut bind (`KeyQ` on AZERTY is
 * `A`, `Semicolon` is `M`, `KeyM` is `,`). Top-row digits (e.g. AZERTY `Digit4`
 * = `'`, `Digit6` = `-`), numpad keys, non-Latin layouts, and macOS Option
 * symbols fall back to `codeToKey[e.code]`.
 */
export function resolveCapturedBaseKey(
  e: Pick<KeyboardEvent, "code" | "key">,
  codeToKey: Record<string, string>
): string | null {
  if (e.key && ASCII_LETTER.test(e.key)) {
    return e.key.toUpperCase();
  }
  if (
    e.key &&
    LAYOUT_PUNCTUATION.has(e.key) &&
    !e.code.startsWith("Digit") &&
    !e.code.startsWith("Numpad")
  ) {
    return e.key;
  }
  return codeToKey[e.code] ?? null;
}

/**
 * Modifiers held once this keydown lands. Chromium on X11/XWayland can leave the
 * pressed key's own modifier out of its flags (a MetaLeft keydown reports metaKey
 * false while ControlLeft reports ctrlKey true), so the field saw Ctrl+Meta as
 * Ctrl alone (#2750). Prefer `e.key` when resolved so XKB modifier remaps
 * (`ctrl:swapcaps`, `altwin:swap_lalt_lwin`) report the mapped modifier.
 */
export function heldModifiersAfterKeyDown(
  e: ModifierKeyEvent,
  prev?: HeldModifiers,
  options?: { ctrlCode?: string; platform?: string; ignoreSyntheticAltGrCtrl?: boolean }
): HeldModifiers {
  const hasMappedKey = Boolean(e.key && e.key !== "Unidentified");
  const pressed = (stem: string, keys: string[]) =>
    hasMappedKey ? keys.includes(e.key!) : e.code === `${stem}Left` || e.code === `${stem}Right`;
  const altGraph = isAltGraphEvent(e);
  const isWindows = options?.platform === "win32";
  const stripSyntheticAltGrCtrl =
    isWindows &&
    ((altGraph && e.code === "AltRight" && options?.ctrlCode !== "ControlRight") ||
      (Boolean(options?.ignoreSyntheticAltGrCtrl) && e.code !== "ControlRight"));
  return {
    ctrl: stripSyntheticAltGrCtrl
      ? false
      : e.ctrlKey || Boolean(prev?.ctrl) || pressed("Control", ["Control"]),
    meta: e.metaKey || Boolean(prev?.meta) || pressed("Meta", ["Meta", "Super", "OS"]),
    alt: altGraph || e.altKey || Boolean(prev?.alt) || pressed("Alt", ["Alt", "AltGraph"]),
    shift: e.shiftKey || Boolean(prev?.shift) || pressed("Shift", ["Shift"]),
  };
}
