import type { Platform } from "../../utils/platform";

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
};

const ASCII_LETTER = /^[a-zA-Z]$/;
const LAYOUT_PUNCTUATION = new Set([",", ".", ";", "'", "-", "=", "[", "]", "\\", "/", "`"]);

/** The key names Electron and windows-key-listener.c bind to each Windows virtual key. */
const WINDOWS_PUNCTUATION_KEYS: Record<number, string> = {
  186: ";",
  187: "=",
  188: ",",
  189: "-",
  190: ".",
  191: "/",
  192: "`",
  219: "[",
  220: "\\",
  221: "]",
  222: "'",
  226: "<",
};

/** AZERTY's `!` key and UK's `` ` `` key: neither Windows backend can bind it. */
const VK_OEM_8 = 223;

/**
 * Names the pressed key the way the backend that binds it will look it up:
 * - Windows matches virtual keys, which `keyCode` reports whatever the layout prints.
 * - macOS finds the key that types the character with no modifiers held, so Shift
 *   only keeps letters usable and Option keeps nothing.
 * - Linux stays on physical keys: linux-key-listener.c watches key positions.
 */
export function resolveCapturedBaseKey(
  e: Pick<KeyboardEvent, "code" | "key" | "keyCode" | "shiftKey" | "altKey">,
  codeToKey: Record<string, string>,
  platform: Platform
): string | null {
  if (platform === "win32") {
    if (e.keyCode === VK_OEM_8) return null;
    if (e.keyCode >= 65 && e.keyCode <= 90) return String.fromCharCode(e.keyCode);
    if (WINDOWS_PUNCTUATION_KEYS[e.keyCode]) return WINDOWS_PUNCTUATION_KEYS[e.keyCode];
  } else if (platform === "darwin" && !e.altKey) {
    if (ASCII_LETTER.test(e.key)) return e.key.toUpperCase();
    if (!e.shiftKey && LAYOUT_PUNCTUATION.has(e.key) && !/^(Digit|Numpad)/.test(e.code)) {
      return e.key;
    }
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
  prev?: HeldModifiers
): HeldModifiers {
  const hasMappedKey = Boolean(e.key && e.key !== "Unidentified");
  const pressed = (stem: string, keys: string[]) =>
    hasMappedKey ? keys.includes(e.key!) : e.code === `${stem}Left` || e.code === `${stem}Right`;
  return {
    ctrl: e.ctrlKey || Boolean(prev?.ctrl) || pressed("Control", ["Control"]),
    meta: e.metaKey || Boolean(prev?.meta) || pressed("Meta", ["Meta", "Super", "OS"]),
    alt: e.altKey || Boolean(prev?.alt) || pressed("Alt", ["Alt", "AltGraph"]),
    shift: e.shiftKey || Boolean(prev?.shift) || pressed("Shift", ["Shift"]),
  };
}
