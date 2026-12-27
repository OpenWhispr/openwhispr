const MODIFIER_ALIASES = Object.freeze({
  cmd: "meta",
  command: "meta",
  meta: "meta",
  super: "meta",
  win: "meta",
  windows: "meta",
  rightcmd: "meta",
  rightwin: "meta",
  "⌘": "meta",
  ctrl: "ctrl",
  control: "ctrl",
  ctl: "ctrl",
  rightctrl: "ctrl",
  rightcontrol: "ctrl",
  "⌃": "ctrl",
  alt: "alt",
  opt: "alt",
  option: "alt",
  rightalt: "alt",
  rightoption: "alt",
  "⌥": "alt",
  shift: "shift",
  rightshift: "shift",
  "⇧": "shift",
  fn: "fn",
});

const CANONICAL_MODIFIERS = new Set(["meta", "ctrl", "alt", "shift", "fn"]);

const SPECIAL_KEY_ALIASES = Object.freeze({
  enter: "enter",
  return: "enter",
  "↩": "enter",
  esc: "escape",
  escape: "escape",
  tab: "tab",
  space: "space",
  spacebar: "space",
  backspace: "backspace",
  bksp: "backspace",
  del: "delete",
  forwarddelete: "delete",
  home: "home",
  end: "end",
  pageup: "pageup",
  pgup: "pageup",
  pagedown: "pagedown",
  pgdn: "pagedown",
  up: "up",
  arrowup: "up",
  down: "down",
  arrowdown: "down",
  left: "left",
  arrowleft: "left",
  right: "right",
  arrowright: "right",
  capslock: "capslock",
  insert: "insert",
  plus: "+",
  minus: "-",
  equal: "=",
  equals: "=",
  comma: ",",
  period: ".",
  slash: "/",
  backslash: "\\",
  semicolon: ";",
  quote: "'",
  backtick: "`",
  grave: "`",
  volumeup: "volumeup",
  volumedown: "volumedown",
  mute: "mute",
});

const SUPPORTED_SINGLE_CHARS = new Set([..."abcdefghijklmnopqrstuvwxyz0123456789=-][;'\\,/.`+"]);

const SUPPORTED_SPECIAL_KEYS = new Set([
  ...Object.values(SPECIAL_KEY_ALIASES),
  "f1",
  "f2",
  "f3",
  "f4",
  "f5",
  "f6",
  "f7",
  "f8",
  "f9",
  "f10",
  "f11",
  "f12",
]);

function resolveDesktopPlatform(platform) {
  if (platform === "windows" || platform === "win32") return "windows";
  if (platform === "linux") return "linux";
  if (platform === "macos" || platform === "darwin") return "macos";
  if (typeof process !== "undefined" && process.platform === "win32") return "windows";
  if (typeof process !== "undefined" && process.platform === "linux") return "linux";
  return "macos";
}

function primaryModifierForPlatform(platform) {
  return resolveDesktopPlatform(platform) === "macos" ? "meta" : "ctrl";
}

function normalizeModifier(token) {
  if (typeof token !== "string") return null;
  const low = token.trim().toLowerCase();
  return MODIFIER_ALIASES[low] || null;
}

function normalizeKeyName(rawKey, platform) {
  if (typeof rawKey !== "string") return null;
  const trimmed = rawKey.trim().toLowerCase();
  if (!trimmed) return null;

  if (MODIFIER_ALIASES[trimmed]) {
    return MODIFIER_ALIASES[trimmed];
  }

  // On macOS keyboards, the key labeled "delete" is Backspace unless forward-delete is specified;
  // on Windows/Linux, "delete" is forward-delete (VK_DELETE).
  if (trimmed === "delete") {
    return resolveDesktopPlatform(platform) === "macos" ? "backspace" : "delete";
  }

  if (trimmed.length === 1 && SUPPORTED_SINGLE_CHARS.has(trimmed)) {
    return trimmed;
  }

  const mapped = SPECIAL_KEY_ALIASES[trimmed] || trimmed;
  return SUPPORTED_SPECIAL_KEYS.has(mapped) ? mapped : null;
}

function normalizeModifiers(modifiers) {
  if (!Array.isArray(modifiers)) return [];
  const seen = new Set();
  const ordered = [];
  for (const item of modifiers) {
    const mod = normalizeModifier(item);
    if (!mod) return null;
    if (!seen.has(mod)) {
      seen.add(mod);
      ordered.push(mod);
    }
  }
  return ordered;
}

/**
 * Parses a human-readable key chord like "Cmd+Shift+T", "Ctrl++", or "Alt+F4"
 * into `{ key, modifiers }`. Returns null when any token is unrecognized.
 */
function parseKeyChord(chord, platform) {
  if (typeof chord !== "string") return null;
  const compact = chord.trim().replace(/\s+/g, "");
  if (!compact || compact === "+") return null;

  let parts = compact.split("+");
  if (parts.length >= 2 && parts[parts.length - 1] === "" && compact.endsWith("++")) {
    parts = [...parts.slice(0, -2), "+"];
  }

  const modifiers = [];
  const seenMods = new Set();
  let mainKey = null;

  for (let idx = 0; idx < parts.length; idx += 1) {
    const part = parts[idx];
    if (!part) return null;
    const asMod = normalizeModifier(part);
    const isLast = idx === parts.length - 1;

    if (asMod && !isLast) {
      if (!seenMods.has(asMod)) {
        seenMods.add(asMod);
        modifiers.push(asMod);
      }
      continue;
    }

    const normalized = normalizeKeyName(part, platform);
    if (!normalized) return null;
    mainKey = normalized;
  }

  if (!mainKey) return null;
  return { key: mainKey, modifiers };
}

function formatKeyChord(key, modifiers = []) {
  return [...modifiers, key].join("+");
}

module.exports = {
  CANONICAL_MODIFIERS,
  resolveDesktopPlatform,
  primaryModifierForPlatform,
  normalizeModifier,
  normalizeModifiers,
  normalizeKeyName,
  parseKeyChord,
  formatKeyChord,
};
