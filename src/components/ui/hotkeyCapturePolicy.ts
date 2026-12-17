export const MODIFIER_ONLY_HOLD_THRESHOLD_MS = 200;

/**
 * DOM button values reserve 0 for left and 2 for right. The native listener
 * names middle and auxiliary buttons as MouseButton3 through MouseButton32.
 */
export function mouseButtonHotkeyFromDomButton(button: number): string | null {
  if (button === 1) return "MouseButton3";
  if (!Number.isInteger(button) || button < 3 || button > 31) return null;
  return `MouseButton${button + 1}`;
}

export function isCapturableDomMouseButton(button: number): boolean {
  return mouseButtonHotkeyFromDomButton(button) !== null;
}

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
    alt: e.altKey || Boolean(prev?.alt) || pressed("Alt", ["Alt"]),
    shift: e.shiftKey || Boolean(prev?.shift) || pressed("Shift", ["Shift"]),
  };
}
