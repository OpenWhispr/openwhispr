// Shared Electron accelerator -> X11/XKB keysym mapping for Linux desktop
// shortcut backends (GNOME gsettings/portal and COSMIC RON bindings).

const ELECTRON_TO_XKB_KEY_MAP = {
  space: "space",
  tab: "Tab",
  escape: "Escape",
  esc: "Escape",
  backspace: "BackSpace",
  delete: "Delete",
  del: "Delete",
  return: "Return",
  enter: "Return",
  home: "Home",
  end: "End",
  insert: "Insert",
  ins: "Insert",
  pause: "Pause",
  print: "Print",
  printscreen: "Print",
  pageup: "Page_Up",
  pagedown: "Page_Down",
  scrolllock: "Scroll_Lock",
  numlock: "Num_Lock",
  capslock: "Caps_Lock",
  arrowup: "Up",
  arrowdown: "Down",
  arrowleft: "Left",
  arrowright: "Right",
  up: "Up",
  down: "Down",
  left: "Left",
  right: "Right",
  backquote: "grave",
  "`": "grave",
  ",": "comma",
  ".": "period",
  "/": "slash",
  "-": "minus",
  "=": "equal",
  ";": "semicolon",
  "'": "apostrophe",
  "[": "bracketleft",
  "]": "bracketright",
  "\\": "backslash",
  "<": "less",
  plus: "plus",
  "+": "plus",
  mediaplaypause: "XF86AudioPlay",
  mediastop: "XF86AudioStop",
  medianexttrack: "XF86AudioNext",
  mediaprevioustrack: "XF86AudioPrev",
  volumeup: "XF86AudioRaiseVolume",
  volumedown: "XF86AudioLowerVolume",
  volumemute: "XF86AudioMute",
};

// HotkeyInput stores physical US-QWERTY keys, so Shift+punctuation maps to the
// shifted keysym when the desktop matches translated keysyms.
const SHIFTED_PUNCTUATION_TO_XKB_KEY_MAP = {
  "`": "asciitilde",
  backquote: "asciitilde",
  1: "exclam",
  2: "at",
  3: "numbersign",
  4: "dollar",
  5: "percent",
  6: "asciicircum",
  7: "ampersand",
  8: "asterisk",
  9: "parenleft",
  0: "parenright",
  "-": "underscore",
  "=": "plus",
  "[": "braceleft",
  "]": "braceright",
  "\\": "bar",
  ";": "colon",
  "'": "quotedbl",
  ",": "less",
  ".": "greater",
  "<": "greater",
  "/": "question",
};

const MODIFIER_CANONICAL = {
  commandorcontrol: "Ctrl",
  cmdorctrl: "Ctrl",
  control: "Ctrl",
  ctrl: "Ctrl",
  rightcontrol: "Ctrl",
  rightctrl: "Ctrl",
  alt: "Alt",
  option: "Alt",
  rightalt: "Alt",
  rightoption: "Alt",
  shift: "Shift",
  rightshift: "Shift",
  super: "Super",
  meta: "Super",
  win: "Super",
  command: "Super",
  cmd: "Super",
  rightsuper: "Super",
  rightmeta: "Super",
  rightwin: "Super",
  rightcommand: "Super",
  rightcmd: "Super",
};

// Matches pop-os/cosmic-settings-daemon is_forbidden_unmodified_keysym():
// unmodified typing/navigation keys cannot be bound without a modifier.
const FORBIDDEN_UNMODIFIED_XKB_KEYS = new Set([
  "space",
  "Tab",
  "Return",
  "Scroll_Lock",
  "Print",
  "Sys_Req",
  "Num_Lock",
  "Caps_Lock",
]);

function isForbiddenUnmodifiedXkbKey(keysym) {
  if (!keysym) return true;
  if (/^[a-zA-Z0-9]$/.test(keysym)) return true;
  return FORBIDDEN_UNMODIFIED_XKB_KEYS.has(keysym);
}

function resolveXkbKeysym(rawKey, { foldShiftedPunctuation = false, hasShift = false } = {}) {
  if (!rawKey || typeof rawKey !== "string") return null;
  const keyLower = rawKey.toLowerCase();

  if (foldShiftedPunctuation && hasShift && SHIFTED_PUNCTUATION_TO_XKB_KEY_MAP[keyLower]) {
    return { keysym: SHIFTED_PUNCTUATION_TO_XKB_KEY_MAP[keyLower], consumedShift: true };
  }
  if (rawKey === " ") {
    return { keysym: "space", consumedShift: false };
  }
  if (ELECTRON_TO_XKB_KEY_MAP[keyLower]) {
    return { keysym: ELECTRON_TO_XKB_KEY_MAP[keyLower], consumedShift: false };
  }
  if (/^F([1-9]|1[0-9]|2[0-4])$/i.test(rawKey)) {
    return { keysym: rawKey.toUpperCase(), consumedShift: false };
  }
  if (/^[a-zA-Z0-9]$/.test(rawKey)) {
    return { keysym: keyLower, consumedShift: false };
  }
  return null;
}

module.exports = {
  ELECTRON_TO_XKB_KEY_MAP,
  SHIFTED_PUNCTUATION_TO_XKB_KEY_MAP,
  MODIFIER_CANONICAL,
  isForbiddenUnmodifiedXkbKey,
  resolveXkbKeysym,
};
