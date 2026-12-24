const fs = require("fs");
const os = require("os");
const path = require("path");
const debugLogger = require("./debugLogger");
const { writeConfigAtomically } = require("./linuxConfigFile");
const { getLinuxSessionInfo } = require("./linuxSession");
const LinuxDbusService = require("./linuxDbusService");
const { isTransformSlot } = require("./transformSlots");
const {
  DBUS_SERVICE_NAME,
  DBUS_OBJECT_PATH,
  DBUS_INTERFACE,
  buildToggleCommand,
  buildCosmicToggleCommand,
} = LinuxDbusService;
const {
  MODIFIER_CANONICAL,
  isForbiddenUnmodifiedXkbKey,
  resolveXkbKeysym,
} = require("./linuxKeysyms");

const COSMIC_SHORTCUTS_ID = "com.system76.CosmicSettings.Shortcuts";
const COSMIC_SHORTCUTS_VERSION = "v1";

// Canonical modifier order matching pop-os/cosmic-settings-daemon ModifiersDef::from(Modifiers).
const COSMIC_MODIFIER_ORDER = ["Super", "Ctrl", "Alt", "Shift"];

const SLOT_DESCRIPTIONS = Object.freeze({
  dictation: "OpenWhispr Toggle",
  meeting: "OpenWhispr Meeting",
  voiceAgent: "OpenWhispr Voice Assistant",
  translation: "OpenWhispr Translation",
  annotate: "OpenWhispr Annotate",
  pasteLast: "OpenWhispr Paste Last Transcript",
});

function getCosmicCustomShortcutsPath(env = process.env) {
  const xdgConfigHome = env.XDG_CONFIG_HOME || path.join(os.homedir(), ".config");
  return path.join(
    xdgConfigHome,
    "cosmic",
    COSMIC_SHORTCUTS_ID,
    COSMIC_SHORTCUTS_VERSION,
    "custom"
  );
}

function getCosmicDefaultShortcutsPaths(env = process.env) {
  const dataDirs = (env.XDG_DATA_DIRS || "/usr/local/share:/usr/share")
    .split(":")
    .map((dir) => dir.trim())
    .filter(Boolean);
  return dataDirs.map((dir) =>
    path.join(dir, "cosmic", COSMIC_SHORTCUTS_ID, COSMIC_SHORTCUTS_VERSION, "defaults")
  );
}

// String- and comment-aware scanner over RON `Shortcuts` maps (`{ (binding): Action, ... }`).
// Handles both single-line hand-written files and multi-line `ron::ser::to_string_pretty` output
// produced by COSMIC Settings, preserving non-managed entries verbatim.
function skipWhitespaceAndComments(source, index) {
  let i = index;
  while (i < source.length) {
    const ch = source[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "/") {
      i += 2;
      while (i < source.length && source[i] !== "\n") i += 1;
      continue;
    }
    if (ch === "/" && source[i + 1] === "*") {
      i += 2;
      let depth = 1;
      while (i < source.length && depth > 0) {
        if (source[i] === "/" && source[i + 1] === "*") {
          depth += 1;
          i += 2;
        } else if (source[i] === "*" && source[i + 1] === "/") {
          depth -= 1;
          i += 2;
        } else {
          i += 1;
        }
      }
      continue;
    }
    break;
  }
  return i;
}

function scanRonString(source, startIndex) {
  // Supports standard "..." with escapes and raw r#"..."# strings.
  if (source[startIndex] === "r") {
    let i = startIndex + 1;
    let hashes = 0;
    while (source[i] === "#") {
      hashes += 1;
      i += 1;
    }
    if (source[i] === '"') {
      i += 1;
      const closing = `"` + "#".repeat(hashes);
      const end = source.indexOf(closing, i);
      return end === -1 ? source.length : end + closing.length;
    }
  }
  let i = startIndex + 1;
  while (i < source.length) {
    if (source[i] === "\\") {
      i += 2;
      continue;
    }
    if (source[i] === '"') return i + 1;
    i += 1;
  }
  return source.length;
}

function unquoteRonString(literal) {
  if (!literal) return "";
  const trimmed = literal.trim();
  if (trimmed.startsWith("r")) {
    const match = /^r(#*)"([\s\S]*)"\1$/.exec(trimmed);
    if (match) return match[2];
  }
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      return JSON.parse(trimmed);
    } catch {
      return trimmed.slice(1, -1);
    }
  }
  return trimmed;
}

function maskRonStringsAndComments(source) {
  const chars = source.split("");
  let i = 0;
  while (i < source.length) {
    const next = skipWhitespaceAndComments(source, i);
    if (next > i) {
      for (let k = i; k < next; k++) {
        if (chars[k] !== "\n" && chars[k] !== "\r") chars[k] = " ";
      }
      i = next;
      continue;
    }
    const ch = source[i];
    if (ch === '"' || (ch === "r" && (source[i + 1] === '"' || source[i + 1] === "#"))) {
      const end = scanRonString(source, i);
      for (let k = i; k < end; k++) {
        if (chars[k] !== "\n" && chars[k] !== "\r") chars[k] = "_";
      }
      chars[i] = '"';
      if (end - 1 > i) chars[end - 1] = '"';
      i = end;
      continue;
    }
    i += 1;
  }
  return chars.join("");
}

function parseBindingTuple(tupleText) {
  const masked = maskRonStringsAndComments(tupleText);
  const modsMatch = /\bmodifiers\s*:\s*\[([^\]]*)\]/.exec(masked);
  const modifiers = new Set();
  if (modsMatch) {
    for (const rawMod of modsMatch[1].split(",")) {
      const mod = rawMod.trim().toLowerCase();
      if (mod === "super") modifiers.add("Super");
      else if (mod === "ctrl") modifiers.add("Ctrl");
      else if (mod === "alt") modifiers.add("Alt");
      else if (mod === "shift") modifiers.add("Shift");
    }
  }

  let key = null;
  const keyFieldMatch = /\bkey\s*:\s*/.exec(masked);
  if (keyFieldMatch) {
    const valueStart = skipWhitespaceAndComments(
      tupleText,
      keyFieldMatch.index + keyFieldMatch[0].length
    );
    if (masked.startsWith("Some", valueStart)) {
      const openParen = masked.indexOf("(", valueStart);
      const closeParen = openParen !== -1 ? masked.indexOf(")", openParen + 1) : -1;
      if (openParen !== -1 && closeParen !== -1) {
        key = unquoteRonString(tupleText.slice(openParen + 1, closeParen));
      }
    } else if (tupleText[valueStart] === '"' || tupleText[valueStart] === "r") {
      const valueEnd = scanRonString(tupleText, valueStart);
      key = unquoteRonString(tupleText.slice(valueStart, valueEnd));
    } else if (!masked.startsWith("None", valueStart)) {
      const identMatch = /^[A-Za-z0-9_]+/.exec(masked.slice(valueStart));
      if (identMatch) key = identMatch[0];
    }
  }
  if (key === "None" || key === "") key = null;

  const keycodeMatch = /\bkeycode\s*:\s*(?:Some\s*\(\s*(\d+)\s*\)|(\d+))/.exec(masked);
  const keycode = keycodeMatch ? Number(keycodeMatch[1] || keycodeMatch[2]) : null;

  return {
    modifiers: COSMIC_MODIFIER_ORDER.filter((mod) => modifiers.has(mod)),
    key,
    keycode,
  };
}

function canonicalBindingKey({ modifiers, key, keycode }) {
  const modsPart = [...new Set(modifiers)].sort().join("+");
  const normalizedKey = key ? key.toLowerCase() : keycode != null ? `keycode:${keycode}` : "none";
  return `${modsPart}|${normalizedKey}`;
}

function parseActionValue(actionText) {
  const trimmed = actionText.trim().replace(/^(?:Action::)/, "");
  if (trimmed === "Disable") {
    return { type: "Disable", spawnCommand: null };
  }
  const spawnMatch = /^Spawn\s*\(([\s\S]*)\)$/.exec(trimmed);
  if (spawnMatch) {
    return { type: "Spawn", spawnCommand: unquoteRonString(spawnMatch[1]) };
  }
  return { type: "Other", spawnCommand: null };
}

function isManagedOpenWhisprEntry(entry) {
  if (entry.action.type !== "Spawn" || !entry.action.spawnCommand) return false;
  return entry.action.spawnCommand.includes(
    `--dest=${DBUS_SERVICE_NAME} ${DBUS_OBJECT_PATH} ${DBUS_INTERFACE}.`
  );
}

function parseCosmicShortcutsRon(content) {
  if (!content || !content.trim()) return { valid: true, directives: [], entries: [] };

  const directives = [];
  let i = skipWhitespaceAndComments(content, 0);
  while (content.startsWith("#![", i)) {
    const close = content.indexOf("]", i + 3);
    if (close === -1) return { valid: false, directives: [], entries: [] };
    directives.push(content.slice(i, close + 1));
    i = skipWhitespaceAndComments(content, close + 1);
  }
  if (content[i] !== "{") return { valid: false, directives: [], entries: [] };

  let closeBrace = -1;
  let braceDepth = 0;
  for (let pos = i; pos < content.length; pos++) {
    pos = skipWhitespaceAndComments(content, pos);
    if (pos >= content.length) break;
    const ch = content[pos];
    if (ch === '"' || (ch === "r" && (content[pos + 1] === '"' || content[pos + 1] === "#"))) {
      pos = scanRonString(content, pos) - 1;
      continue;
    }
    if (ch === "{") braceDepth += 1;
    else if (ch === "}") {
      braceDepth -= 1;
      if (braceDepth === 0) {
        closeBrace = pos;
        break;
      }
    }
  }
  if (closeBrace === -1) return { valid: false, directives: [], entries: [] };

  const entries = [];
  let cursor = i + 1;
  while (cursor < closeBrace) {
    cursor = skipWhitespaceAndComments(content, cursor);
    if (cursor >= closeBrace) break;
    if (content[cursor] !== "(") return { valid: false, directives: [], entries: [] };

    const entryStart = cursor;
    let parenDepth = 0;
    let tupleEnd = -1;
    for (let pos = cursor; pos < closeBrace; pos++) {
      pos = skipWhitespaceAndComments(content, pos);
      if (pos >= closeBrace) break;
      const ch = content[pos];
      if (ch === '"' || (ch === "r" && (content[pos + 1] === '"' || content[pos + 1] === "#"))) {
        pos = scanRonString(content, pos) - 1;
        continue;
      }
      if (ch === "(") parenDepth += 1;
      else if (ch === ")") {
        parenDepth -= 1;
        if (parenDepth === 0) {
          tupleEnd = pos + 1;
          break;
        }
      }
    }
    if (tupleEnd === -1) return { valid: false, directives: [], entries: [] };

    const tupleText = content.slice(cursor, tupleEnd);
    cursor = skipWhitespaceAndComments(content, tupleEnd);
    if (content[cursor] !== ":") return { valid: false, directives: [], entries: [] };
    cursor = skipWhitespaceAndComments(content, cursor + 1);

    const actionStart = cursor;
    let depth = 0;
    let actionEnd = closeBrace;
    for (let pos = cursor; pos < closeBrace; pos++) {
      pos = skipWhitespaceAndComments(content, pos);
      if (pos >= closeBrace) break;
      const ch = content[pos];
      if (ch === '"' || (ch === "r" && (content[pos + 1] === '"' || content[pos + 1] === "#"))) {
        pos = scanRonString(content, pos) - 1;
        continue;
      }
      if (ch === "(" || ch === "[" || ch === "{") depth += 1;
      else if (ch === ")" || ch === "]" || ch === "}") depth -= 1;
      else if (ch === "," && depth === 0) {
        actionEnd = pos;
        break;
      }
    }

    const actionText = content.slice(actionStart, actionEnd).trim();
    if (!actionText) return { valid: false, directives: [], entries: [] };

    const rawEnd = content[actionEnd] === "," ? actionEnd + 1 : actionEnd;
    const rawText = content.slice(entryStart, rawEnd).trim().replace(/,$/, "");
    const binding = parseBindingTuple(tupleText);
    const action = parseActionValue(actionText);
    entries.push({
      binding,
      canonicalKey: canonicalBindingKey(binding),
      action,
      rawText,
    });
    cursor = rawEnd;
  }

  return { valid: true, directives, entries };
}

function serializeManagedCosmicEntry({ modifiers, key }, description, command) {
  const modsStr = modifiers.join(", ");
  const parts = [`modifiers: [${modsStr}]`];
  if (key) {
    parts.push(`key: ${JSON.stringify(key)}`);
  }
  if (description) {
    parts.push(`description: Some(${JSON.stringify(description)})`);
  }
  return `(${parts.join(", ")}): Spawn(${JSON.stringify(command)})`;
}

function serializeCosmicShortcutsFile(preservedRawEntries, managedLines, directives = []) {
  const prefix = directives.length > 0 ? `${directives.join("\n")}\n` : "";
  const allEntries = [...preservedRawEntries, ...managedLines];
  if (allEntries.length === 0) {
    return `${prefix}{\n}\n`;
  }
  const indented = allEntries.map((entry) => {
    const clean = entry.trim().replace(/,$/, "");
    return `    ${clean},`;
  });
  return `${prefix}{\n${indented.join("\n")}\n}\n`;
}

class CosmicShortcutManager {
  constructor({ dbusService = null, env = process.env } = {}) {
    this.env = env;
    this.dbusService = dbusService;
    this._ownsDbusService = !dbusService;
    this.registeredSlots = new Map(); // slotName -> { binding, canonicalKey, command, description }
    this.onHotkeyEvent = null;
  }

  static isCosmic(env = process.env) {
    return process.platform === "linux" && getLinuxSessionInfo(env).isCosmic;
  }

  static convertToCosmicBinding(hotkey) {
    if (!hotkey || typeof hotkey !== "string") return null;

    const parts = hotkey
      .split("+")
      .map((part) => part.trim())
      .filter(Boolean);
    if (parts.length === 0) return null;

    const modifierSet = new Set();
    let rawKey = null;

    for (const part of parts) {
      const mod = MODIFIER_CANONICAL[part.toLowerCase()];
      if (mod) {
        // Right-side single modifiers without another key cannot be distinguished
        // by cosmic-comp's Modifiers bitmask.
        if (parts.length === 1 && /^right/i.test(part)) return null;
        modifierSet.add(mod);
      } else {
        if (rawKey !== null) return null;
        rawKey = part;
      }
    }

    const modifiers = COSMIC_MODIFIER_ORDER.filter((mod) => modifierSet.has(mod));

    // Modifier-only chord (e.g. Control+Super): cosmic-comp queues modifier-only
    // bindings on press and fires Action::Spawn on clean modifier release.
    if (rawKey === null) {
      if (modifiers.length < 2 && !modifierSet.has("Super")) return null;
      const binding = { modifiers, key: null, keycode: null };
      return { ...binding, canonicalKey: canonicalBindingKey(binding) };
    }

    const resolved = resolveXkbKeysym(rawKey, {
      foldShiftedPunctuation: true,
      hasShift: modifierSet.has("Shift"),
    });
    if (!resolved) return null;

    const finalModifiers = resolved.consumedShift
      ? modifiers.filter((mod) => mod !== "Shift")
      : modifiers;

    if (finalModifiers.length === 0 && isForbiddenUnmodifiedXkbKey(resolved.keysym)) {
      return null;
    }

    const binding = { modifiers: finalModifiers, key: resolved.keysym, keycode: null };
    return { ...binding, canonicalKey: canonicalBindingKey(binding) };
  }

  get bus() {
    return this.dbusService?.bus ?? null;
  }

  async initDBusService(dictationCallback) {
    if (!this.dbusService) {
      this.dbusService = new LinuxDbusService();
      this._ownsDbusService = true;
    }
    if (this._ownsDbusService) {
      this.dbusService.onHotkeyEvent = (slotName, action) => this.onHotkeyEvent?.(slotName, action);
    }
    this.dbusService.setSlotCallback("dictation", dictationCallback);
    return this.dbusService.start();
  }

  setSlotCallback(slotName, callback) {
    this.dbusService?.setSlotCallback(slotName, callback);
  }

  _readParsedCustomFile() {
    const customPath = getCosmicCustomShortcutsPath(this.env);
    let content = "";
    try {
      content = fs.readFileSync(customPath, "utf8");
    } catch (err) {
      if (err.code !== "ENOENT") throw err;
    }
    const parsed = parseCosmicShortcutsRon(content);
    if (!parsed.valid) {
      throw new Error(`Existing COSMIC custom shortcuts file could not be parsed: ${customPath}`);
    }
    return { customPath, directives: parsed.directives, entries: parsed.entries };
  }

  _readActiveSystemDefaults(disabledKeys) {
    const activeDefaults = new Map();
    for (const defaultPath of getCosmicDefaultShortcutsPaths(this.env)) {
      let content;
      try {
        content = fs.readFileSync(defaultPath, "utf8");
      } catch {
        continue;
      }
      const parsed = parseCosmicShortcutsRon(content);
      if (!parsed.valid) continue;
      for (const entry of parsed.entries) {
        if (entry.action.type === "Disable") continue;
        if (disabledKeys.has(entry.canonicalKey)) continue;
        if (!activeDefaults.has(entry.canonicalKey)) {
          activeDefaults.set(entry.canonicalKey, defaultPath);
        }
      }
    }
    return activeDefaults;
  }

  async registerKeybinding(hotkey, slotName = "dictation", callback) {
    if (!CosmicShortcutManager.isCosmic(this.env)) {
      debugLogger.log?.("[CosmicShortcut] Not running on COSMIC, skipping registration");
      return false;
    }

    const converted = CosmicShortcutManager.convertToCosmicBinding(hotkey);
    if (!converted) {
      debugLogger.log?.(
        `[CosmicShortcut] Could not convert hotkey "${hotkey}" for slot "${slotName}"`
      );
      return false;
    }

    const description =
      SLOT_DESCRIPTIONS[slotName] || (isTransformSlot(slotName) ? "OpenWhispr Rewrite" : null);
    if (!description) {
      debugLogger.log?.(`[CosmicShortcut] Unknown slot "${slotName}"`);
      return false;
    }

    try {
      const { customPath, directives, entries } = this._readParsedCustomFile();
      const userEntries = entries.filter((entry) => !isManagedOpenWhisprEntry(entry));
      const disabledKeys = new Set(
        userEntries
          .filter((entry) => entry.action.type === "Disable")
          .map((entry) => entry.canonicalKey)
      );

      const userConflict = userEntries.find(
        (entry) => entry.action.type !== "Disable" && entry.canonicalKey === converted.canonicalKey
      );
      if (userConflict) {
        debugLogger.log?.(
          `[CosmicShortcut] Conflict in custom shortcuts for "${hotkey}" (${converted.canonicalKey})`
        );
        return "conflict";
      }

      const systemDefaults = this._readActiveSystemDefaults(disabledKeys);
      if (systemDefaults.has(converted.canonicalKey)) {
        debugLogger.log?.(
          `[CosmicShortcut] Conflict with COSMIC system shortcut for "${hotkey}" (${converted.canonicalKey})`
        );
        return "conflict";
      }

      for (const [otherSlot, info] of this.registeredSlots) {
        if (otherSlot !== slotName && info.canonicalKey === converted.canonicalKey) {
          return "conflict";
        }
      }

      const nextSlots = new Map(this.registeredSlots);
      nextSlots.set(slotName, {
        binding: converted,
        canonicalKey: converted.canonicalKey,
        description,
        command: buildCosmicToggleCommand(slotName),
      });

      const managedLines = [...nextSlots.values()].map((info) =>
        serializeManagedCosmicEntry(info.binding, info.description, info.command)
      );
      const output = serializeCosmicShortcutsFile(
        userEntries.map((entry) => entry.rawText),
        managedLines,
        directives
      );
      writeConfigAtomically(customPath, output, { ensureDir: true });

      this.registeredSlots = nextSlots;
      if (typeof callback === "function") {
        this.setSlotCallback(slotName, callback);
      }
      debugLogger.log?.(
        `[CosmicShortcut] Registered "${hotkey}" (${converted.canonicalKey}) for slot "${slotName}"`
      );
      return true;
    } catch (err) {
      debugLogger.log?.(
        `[CosmicShortcut] Failed to register "${hotkey}" for slot "${slotName}":`,
        err.message
      );
      return err.code === "EACCES" || err.code === "EROFS" ? "read_only" : false;
    }
  }

  async unregisterKeybinding(slotName = "dictation") {
    if (!this.registeredSlots.has(slotName)) {
      try {
        const { customPath, directives, entries } = this._readParsedCustomFile();
        const targetCommands = new Set([
          buildCosmicToggleCommand(slotName),
          buildToggleCommand(slotName),
        ]);
        const remaining = entries.filter(
          (entry) =>
            !(isManagedOpenWhisprEntry(entry) && targetCommands.has(entry.action.spawnCommand))
        );
        if (remaining.length !== entries.length) {
          writeConfigAtomically(
            customPath,
            serializeCosmicShortcutsFile(
              remaining.map((entry) => entry.rawText),
              [],
              directives
            ),
            { ensureDir: true }
          );
        }
      } catch {}
      return true;
    }

    try {
      const { customPath, directives, entries } = this._readParsedCustomFile();
      const userEntries = entries.filter((entry) => !isManagedOpenWhisprEntry(entry));
      const nextSlots = new Map(this.registeredSlots);
      nextSlots.delete(slotName);

      const managedLines = [...nextSlots.values()].map((info) =>
        serializeManagedCosmicEntry(info.binding, info.description, info.command)
      );
      writeConfigAtomically(
        customPath,
        serializeCosmicShortcutsFile(
          userEntries.map((entry) => entry.rawText),
          managedLines,
          directives
        ),
        { ensureDir: true }
      );
      this.registeredSlots = nextSlots;
      debugLogger.log?.(`[CosmicShortcut] Unregistered slot "${slotName}"`);
      return true;
    } catch (err) {
      debugLogger.log?.(`[CosmicShortcut] Failed to unregister slot "${slotName}":`, err.message);
      return false;
    }
  }

  close() {
    if (this._ownsDbusService && this.dbusService) {
      this.dbusService.close();
    }
  }
}

module.exports = CosmicShortcutManager;
module.exports.parseCosmicShortcutsRon = parseCosmicShortcutsRon;
module.exports.getCosmicCustomShortcutsPath = getCosmicCustomShortcutsPath;
