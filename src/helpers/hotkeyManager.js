const EventEmitter = require("events");
const { globalShortcut, BrowserWindow } = require("electron");
const debugLogger = require("./debugLogger");
const GnomeShortcutManager = require("./gnomeShortcut");
const HyprlandShortcutManager = require("./hyprlandShortcut");
const KDEShortcutManager = require("./kdeShortcut");
const CosmicShortcutManager = require("./cosmicShortcut");
const LinuxDbusService = require("./linuxDbusService");
const { getLinuxSessionInfo } = require("./linuxSession");
const { i18nMain } = require("./i18nMain");
const { parseHotkeyList } = require("./hotkeyList");
const { createHotkeyRepeatGate } = require("./hotkeyRepeatGate");
const { isTransformSlot } = require("./transformSlots");

// Delay to ensure localStorage is accessible after window load
const HOTKEY_REGISTRATION_DELAY_MS = 1000;

// Fallback hotkeys tried when primary hotkey registration fails on startup
const FALLBACK_HOTKEYS = ["F8", "F9", "Control+Shift+Space"];

// Default hotkey for dictation if no saved value exists
const DEFAULT_HOTKEY = "Control+Super";

// Dictation has a dedicated native path; voiceAgent also supports Hold on these
// Linux backends (via evdev on GNOME/COSMIC, native release signals on KDE/Hyprland).
const LINUX_NATIVE_TAP_SLOTS = new Set(["meeting", "voiceAgent", "translation", "annotate"]);
function isLinuxNativeTapSlot(slotName) {
  return LINUX_NATIVE_TAP_SLOTS.has(slotName) || isTransformSlot(slotName);
}

// Settings titles that name each slot in a conflict message, as the renderer does.
const SLOT_LABEL_KEYS = {
  dictation: "settingsPage.general.hotkey.title",
  voiceAgent: "settingsPage.general.voiceAgentHotkey.title",
  translation: "settingsPage.general.translationHotkey.title",
  meeting: "settingsPage.general.meetingHotkey.title",
  annotate: "settingsPage.general.annotateHotkey.title",
};

// KDE registration failure reasons — reuse existing i18n keys
const KDE_FAILURE_REASONS = {
  conflict: (hotkey) => i18nMain.t("hotkey.errors.alreadyRegistered", { hotkey }),
  "modifier-only": (hotkey) => i18nMain.t("hotkey.errors.osReserved", { hotkey }),
};

// Why GNOME can't grab a key the active keymap maps elsewhere (see gnomeShortcut.js)
const GNOME_FAILURE_REASONS = {
  keysym_missing: (hotkey) => i18nMain.t("hotkey.errors.keyNotInKeymap", { hotkey }),
  keysym_reserved: (hotkey) => i18nMain.t("hotkey.errors.keyReservedByGnome", { hotkey }),
};

const COSMIC_FAILURE_REASONS = {
  conflict: (hotkey) => i18nMain.t("hotkey.errors.alreadyRegistered", { hotkey }),
  read_only: () => i18nMain.t("hotkey.errors.cosmicConfigReadOnly"),
};

// Right-side single modifiers are handled by native listeners, not globalShortcut
const RIGHT_SIDE_MODIFIER_PATTERN =
  /^Right(Control|Ctrl|Alt|Option|Shift|Command|Cmd|Super|Meta|Win)$/i;

function isRightSideModifier(hotkey) {
  return RIGHT_SIDE_MODIFIER_PATTERN.test(hotkey);
}

// Modifier-only combos (e.g. "Control+Super") bypass globalShortcut on Windows
// and Linux, and use the native low-level keyboard listener instead.
const MODIFIER_NAMES = new Set([
  "control",
  "ctrl",
  "alt",
  "option",
  "shift",
  "super",
  "meta",
  "win",
  "command",
  "cmd",
  "commandorcontrol",
  "cmdorctrl",
]);

function isModifierOnlyHotkey(hotkey) {
  if (!hotkey || !hotkey.includes("+")) return false;
  return hotkey.split("+").every((part) => MODIFIER_NAMES.has(part.toLowerCase()));
}

function isGlobeLikeHotkey(hotkey) {
  return hotkey === "GLOBE" || hotkey === "Fn";
}

function isMouseButtonHotkey(hotkey) {
  return /^MouseButton[45]$/i.test(hotkey || "");
}

function isIntlBackslashHotkey(hotkey) {
  return hotkey === "<" || (typeof hotkey === "string" && hotkey.endsWith("+<"));
}

// macOS only reports a release for keys the native listener watches (Globe,
// right-side modifiers, mouse buttons) and for modifier chords. A lone regular
// key goes through globalShortcut, which autorepeats and never reports release.
function lacksMacReleaseSignal(hotkey) {
  return (
    !hotkey.includes("+") &&
    !isGlobeLikeHotkey(hotkey) &&
    !isMouseButtonHotkey(hotkey) &&
    !isRightSideModifier(hotkey)
  );
}

function normalizeToAccelerator(hotkey) {
  return hotkey
    .replace(/\bRight(Command|Cmd)\b/g, "Command")
    .replace(/\bRight(Control|Ctrl)\b/g, "Control")
    .replace(/\bRight(Alt|Option)\b/g, "Alt")
    .replace(/\bRightShift\b/g, "Shift");
}

function isUnsupportedFnCombination(hotkey) {
  return /^Fn\+/i.test(hotkey || "");
}

// Suggested alternative hotkeys when registration fails
const SUGGESTED_HOTKEYS = {
  single: ["F8", "F9", "F10", "Pause", "ScrollLock"],
  compound: ["Control+Super", "Control+Alt", "Control+Shift+Space", "Alt+F7"],
};

class HotkeyManager extends EventEmitter {
  constructor() {
    super();
    // Each slot holds a list of hotkeys (#936). `accelerators` mirrors `hotkeys`
    // index-for-index (null for native-listener entries).
    this.slots = new Map();
    const defaultDictation = process.platform === "darwin" ? "GLOBE" : "Control+Super";
    this.slots.set("dictation", { hotkeys: [defaultDictation], callback: null, accelerators: [] });
    this.isInitialized = false;
    this.isListeningMode = false;
    this.voiceAgentActivationMode = "tap";
    this.gnomeManager = null;
    this.useGnome = false;
    this.hyprlandManager = null;
    this.useHyprland = false;
    this.hyprlandInitializationAttempted = false;
    this.hyprlandRegistrationReady = Promise.resolve();
    // Completion of dictation startup, including any backend/globalShortcut fallback.
    // Consumers must not use this to delay the windows or the saved-Hold check.
    this.registrationReady = Promise.resolve();
    this.kdeManager = null;
    this.useKDE = false;
    this.cosmicManager = null;
    this.useCosmic = false;
    this.linuxDbusService = null;
    this._exclusiveQueue = Promise.resolve();
    // While the GNOME, Hyprland, KDE, or COSMIC registration waits to read the saved hotkey,
    // the dictation slot holds a placeholder, so a mode change must not re-register it
    // (the registration takes the mode right after that read) and no slot conflicts with it.
    this.nativeRegistrationPending = false;
    // Injected by main.js: LinuxKeyManager or WindowsKeyManager checkAvailability.
    // Kept as a function so this module never requires the manager it asks about.
    // Hold passes its hotkey, which the Linux listener may have refused.
    this.nativeListenerProbe = null;
  }

  runExclusive(fn) {
    const next = (this._exclusiveQueue || Promise.resolve()).then(fn, fn);
    this._exclusiveQueue = next.catch(() => {});
    return next;
  }

  _getOrCreateLinuxDbusService() {
    if (!this.linuxDbusService) {
      this.linuxDbusService = new LinuxDbusService();
      this.linuxDbusService.onHotkeyEvent = (slotName, action) => {
        const source = this.useGnome
          ? "gnome"
          : this.useHyprland
            ? "hyprland"
            : this.useCosmic
              ? "cosmic"
              : "dbus";
        this.logSlotHotkeyEvent(source, action, slotName);
      };
    }
    return this.linuxDbusService;
  }

  async ensureLinuxDbusService(callback) {
    if (process.platform !== "linux") return false;
    const service = this._getOrCreateLinuxDbusService();
    if (typeof callback === "function") {
      service.setSlotCallback("dictation", callback);
    }
    return service.start();
  }

  // Ensure a slot exists and return it (slots always use the list shape).
  _ensureSlot(slotName) {
    let slot = this.slots.get(slotName);
    if (!slot) {
      slot = { hotkeys: [], callback: null, accelerators: [] };
      this.slots.set(slotName, slot);
    }
    if (!Array.isArray(slot.hotkeys)) slot.hotkeys = [];
    if (!Array.isArray(slot.accelerators)) slot.accelerators = [];
    return slot;
  }

  // Primary (first) dictation hotkey; setting it replaces the whole list.
  get currentHotkey() {
    return this.slots.get("dictation")?.hotkeys?.[0] ?? null;
  }

  set currentHotkey(value) {
    const slot = this._ensureSlot("dictation");
    slot.hotkeys = value ? [value] : [];
    this.slots.set("dictation", slot);
  }

  get hotkeyCallback() {
    return this.slots.get("dictation")?.callback ?? null;
  }

  set hotkeyCallback(value) {
    const slot = this._ensureSlot("dictation");
    slot.callback = value;
    this.slots.set("dictation", slot);
  }

  setListeningMode(enabled) {
    this.isListeningMode = enabled;
    debugLogger.log(`[HotkeyManager] Listening mode: ${enabled ? "enabled" : "disabled"}`);
  }

  isInListeningMode() {
    return this.isListeningMode;
  }

  getFailureReason(hotkey) {
    if (globalShortcut.isRegistered(hotkey)) {
      return {
        reason: "already_registered",
        message: i18nMain.t("hotkey.errors.alreadyRegistered", { hotkey }),
        suggestions: this.getSuggestions(hotkey),
      };
    }

    if (process.platform === "linux") {
      // Linux DE's often reserve Super/Meta combinations
      if (hotkey.includes("Super") || hotkey.includes("Meta")) {
        return {
          reason: "os_reserved",
          message: i18nMain.t("hotkey.errors.osReserved", { hotkey }),
          suggestions: this.getSuggestions(hotkey),
        };
      }
    }

    return {
      reason: "registration_failed",
      message: i18nMain.t("hotkey.errors.registrationFailed", { hotkey }),
      suggestions: this.getSuggestions(hotkey),
    };
  }

  getSuggestions(failedHotkey) {
    const isCompound = failedHotkey.includes("+");
    let suggestions = isCompound ? [...SUGGESTED_HOTKEYS.compound] : [...SUGGESTED_HOTKEYS.single];

    if (process.platform === "darwin" && isCompound) {
      suggestions = ["Control+Alt", "Alt+Command", "Command+Shift+Space"];
    } else if (process.platform === "win32" && isCompound) {
      suggestions = ["Control+Super", "Control+Alt", "Control+Shift+K"];
    } else if (process.platform === "linux" && isCompound) {
      suggestions = ["Control+Super", "Control+Shift+K", "Super+Shift+R"];
    }

    const listenerUnavailable = this._isWindowsKeyListenerUnavailable();
    // A key another slot holds would only be refused as a conflict. Slots without
    // a callback are placeholders, not registered hotkeys.
    const boundHotkeys = new Set(
      [...this.slots.values()].filter((slot) => slot.callback).flatMap((slot) => slot.hotkeys)
    );
    const isUsable = (hotkey) =>
      hotkey !== failedHotkey &&
      !boundHotkeys.has(hotkey) &&
      !(listenerUnavailable && isModifierOnlyHotkey(hotkey));
    const usable = suggestions.filter(isUsable);
    return (usable.length > 0 ? usable : FALLBACK_HOTKEYS.filter(isUsable)).slice(0, 3);
  }

  async registerSlot(slotName, hotkeyInput, callback, options) {
    const hotkeys = parseHotkeyList(hotkeyInput);
    if (hotkeys.length === 0) {
      return {
        success: false,
        error: i18nMain.t("hotkey.errors.registrationFailed", {
          hotkey: String(hotkeyInput ?? ""),
        }),
      };
    }
    // Native Linux backends bind only the primary hotkey.
    const hotkey = hotkeys[0];
    // GNOME, KDE and Hyprland shortcuts need a regular key; only the evdev
    // listener, which those desktops do not use, can watch a lone right modifier.
    if (this.isUsingNativeShortcut() && isRightSideModifier(hotkey)) {
      return {
        success: false,
        error: i18nMain.t("hotkey.errors.rightModifierNeedsListener", { hotkey }),
      };
    }
    if (
      hotkeys.length > 1 &&
      (((this.useGnome || this.useHyprland || this.useCosmic) && isLinuxNativeTapSlot(slotName)) ||
        (this.useKDE && slotName !== "cancel"))
    ) {
      debugLogger.log(
        `[HotkeyManager] Slot "${slotName}" has ${hotkeys.length} hotkeys but this Linux desktop backend only applies the primary ("${hotkey}")`
      );
    }

    // On GNOME (X11 or Wayland), route named slots through native gsettings.
    // Voice Assistant in Hold mode delegates to the Linux evdev listener so it
    // never disturbs Dictation's single-list GlobalShortcuts portal session.
    if (this.useGnome && this.gnomeManager && isLinuxNativeTapSlot(slotName)) {
      const conflict = this._findSlotConflict(slotName, hotkey);
      if (conflict) return conflict;

      if (slotName === "voiceAgent" && this.getSlotActivationMode("voiceAgent") === "push") {
        const gnomeHotkey = GnomeShortcutManager.convertToGnomeFormat(hotkey);
        if (!gnomeHotkey || !GnomeShortcutManager.isValidShortcut(gnomeHotkey)) {
          debugLogger.log(
            `[HotkeyManager] Hotkey "${hotkey}" is not valid for GNOME fallback on slot "${slotName}"`
          );
          return {
            success: false,
            error: i18nMain.t("hotkey.errors.registrationFailed", { hotkey }),
          };
        }
        const removed = await this.gnomeManager.unregisterKeybinding(slotName);
        if (removed === false) {
          return {
            success: false,
            error: i18nMain.t("hotkey.errors.registrationFailed", { hotkey }),
          };
        }
        this.gnomeManager.setVoiceAgentCallback(callback);
        const slot = this._ensureSlot(slotName);
        slot.hotkeys = [hotkey];
        slot.callback = callback;
        slot.accelerators = [];
        if (options?.label) slot.label = options.label;
        this.slots.set(slotName, slot);
        debugLogger.log(
          `[HotkeyManager] GNOME push-to-talk slot "${slotName}" ("${hotkey}") delegated to Linux key listener`
        );
        return { success: true, hotkey };
      }

      const gnomeHotkey = GnomeShortcutManager.convertToGnomeFormat(hotkey);
      if (!gnomeHotkey) {
        debugLogger.log(
          `[HotkeyManager] Could not convert hotkey "${hotkey}" to GNOME format for slot "${slotName}"`
        );
        return {
          success: false,
          error: i18nMain.t("hotkey.errors.registrationFailed", { hotkey }),
        };
      }

      if (slotName === "meeting") {
        this.gnomeManager.setMeetingCallback(callback);
      } else if (slotName === "voiceAgent") {
        this.gnomeManager.setVoiceAgentCallback(callback);
      } else if (slotName === "translation") {
        this.gnomeManager.setTranslationCallback(callback);
      } else {
        this.gnomeManager.setSlotCallback(slotName, callback);
      }

      const result = await this.gnomeManager.registerKeybinding(gnomeHotkey, slotName);
      if (result !== true) {
        debugLogger.log(
          `[HotkeyManager] GNOME keybinding registration failed for slot "${slotName}" ("${hotkey}")`
        );
        return {
          success: false,
          error:
            GNOME_FAILURE_REASONS[result]?.(hotkey) ||
            i18nMain.t("hotkey.errors.registrationFailed", { hotkey }),
        };
      }

      const slot = this._ensureSlot(slotName);
      slot.hotkeys = [hotkey];
      slot.callback = callback;
      slot.accelerators = [];
      if (options?.label) slot.label = options.label;
      this.slots.set(slotName, slot);

      debugLogger.log(
        `[HotkeyManager] GNOME slot "${slotName}" set to "${hotkey}" (GNOME format: "${gnomeHotkey}")`
      );
      return { success: true, hotkey };
    }

    // On KDE (X11 or Wayland), route persistent slots through KGlobalAccel D-Bus.
    // Temporary slots like "cancel" stay on globalShortcut to avoid stale
    // KGlobalAccel registrations after crash (Escape would stop working system-wide).
    if (this.useKDE && this.kdeManager && slotName !== "cancel") {
      const conflict = this._findSlotConflict(slotName, hotkey);
      if (conflict) return conflict;

      const previousHotkey = this.getSlotHotkey(slotName);
      await this.unregisterSlot(slotName);

      const registerOnKDE = (key) =>
        this.kdeManager.registerKeybinding(
          key,
          slotName,
          callback,
          this.getSlotActivationMode(slotName) === "push"
        );
      const result = await registerOnKDE(hotkey);
      if (result !== true) {
        // Settings still shows the key the slot had, so it has to keep working.
        if (
          previousHotkey &&
          previousHotkey !== hotkey &&
          (await registerOnKDE(previousHotkey)) === true
        ) {
          const slot = this._ensureSlot(slotName);
          slot.hotkeys = [previousHotkey];
          slot.callback = callback;
          if (options?.label) slot.label = options.label;
        }
        const reason =
          KDE_FAILURE_REASONS[result]?.(hotkey) ||
          i18nMain.t("hotkey.errors.registrationFailed", { hotkey });
        debugLogger.log(
          `[HotkeyManager] KDE keybinding registration failed for slot "${slotName}" ("${hotkey}")`,
          { reason: result }
        );
        return { success: false, error: reason };
      }

      const slot = this._ensureSlot(slotName);
      slot.hotkeys = [hotkey];
      slot.callback = callback;
      slot.accelerators = [];
      if (options?.label) slot.label = options.label;
      this.slots.set(slotName, slot);

      debugLogger.log(`[HotkeyManager] KDE slot "${slotName}" set to "${hotkey}"`);
      return { success: true, hotkey };
    }

    if (this.useCosmic && this.cosmicManager && isLinuxNativeTapSlot(slotName)) {
      const conflict = this._findSlotConflict(slotName, hotkey);
      if (conflict) return conflict;

      if (slotName === "voiceAgent" && this.getSlotActivationMode("voiceAgent") === "push") {
        if (
          typeof CosmicShortcutManager.convertToCosmicBinding === "function" &&
          !CosmicShortcutManager.convertToCosmicBinding(hotkey)
        ) {
          return {
            success: false,
            error: i18nMain.t("hotkey.errors.registrationFailed", { hotkey }),
          };
        }
        const removed = await this.cosmicManager.unregisterKeybinding(slotName);
        if (removed === false) {
          return {
            success: false,
            error: i18nMain.t("hotkey.errors.registrationFailed", { hotkey }),
          };
        }
        this.cosmicManager.setSlotCallback?.(slotName, callback);
        const slot = this._ensureSlot(slotName);
        slot.hotkeys = [hotkey];
        slot.callback = callback;
        slot.accelerators = [];
        if (options?.label) slot.label = options.label;
        this.slots.set(slotName, slot);
        debugLogger.log(
          `[HotkeyManager] COSMIC push-to-talk slot "${slotName}" ("${hotkey}") delegated to Linux key listener`
        );
        return { success: true, hotkey };
      }

      const result = await this.cosmicManager.registerKeybinding(hotkey, slotName, callback);
      if (result !== true) {
        return {
          success: false,
          error:
            COSMIC_FAILURE_REASONS[result]?.(hotkey) ||
            i18nMain.t("hotkey.errors.registrationFailed", { hotkey }),
        };
      }

      const slot = this._ensureSlot(slotName);
      slot.hotkeys = [hotkey];
      slot.callback = callback;
      slot.accelerators = [];
      if (options?.label) slot.label = options.label;
      this.slots.set(slotName, slot);
      debugLogger.log(`[HotkeyManager] COSMIC slot "${slotName}" set to "${hotkey}"`);
      return { success: true, hotkey };
    }

    if (isLinuxNativeTapSlot(slotName) && this.useHyprland && this.hyprlandManager) {
      const conflict = this._findSlotConflict(slotName, hotkey);
      if (conflict) return conflict;

      const isSlotPush =
        slotName === "voiceAgent" && this.getSlotActivationMode("voiceAgent") === "push";
      const success = isSlotPush
        ? await this.hyprlandManager.registerSlotKeybinding(hotkey, slotName, callback, true)
        : await this.hyprlandManager.registerSlotKeybinding(hotkey, slotName, callback);
      if (!success) {
        return {
          success: false,
          error: i18nMain.t("hotkey.errors.registrationFailed", { hotkey }),
        };
      }

      const slot = this._ensureSlot(slotName);
      slot.hotkeys = [hotkey];
      slot.callback = callback;
      slot.accelerators = [];
      if (options?.label) slot.label = options.label;
      this.slots.set(slotName, slot);
      debugLogger.log(`[HotkeyManager] Hyprland slot "${slotName}" set to "${hotkey}"`);
      return { success: true, hotkey };
    }

    if (isLinuxNativeTapSlot(slotName) && this.hyprlandInitializationAttempted) {
      return {
        success: false,
        error: i18nMain.t("hotkey.errors.registrationFailed", { hotkey }),
      };
    }

    const result = this.setupShortcuts(hotkeys, callback, slotName, options);
    if (result.success) {
      const slot = this._ensureSlot(slotName);
      slot.callback = callback;
      if (options?.label) slot.label = options.label;
      this.slots.set(slotName, slot);
    }
    // On GNOME Wayland the X11 grab misses Escape while a Wayland app has focus,
    // so cancel is also bound through the portal. Not in Hold: GNOME keeps one
    // approved shortcut list per app, so binding cancel would re-ask for Hold's.
    if (
      result.success &&
      slotName === "cancel" &&
      this.useGnome &&
      this.gnomeManager &&
      this.activationMode !== "push"
    ) {
      await this.gnomeManager.registerCancelShortcut(hotkey, callback);
    }
    return result;
  }

  unregisterSlot(slotName, { forceBackendCleanup = false } = {}) {
    const slot = this.slots.get(slotName);
    const hasInMemoryBinding = Boolean(slot && (slot.hotkeys?.length || slot.accelerators?.length));
    const hasPersistentBackend =
      slotName !== "cancel" &&
      Boolean(
        (this.useKDE && typeof this.kdeManager?.unregisterKeybinding === "function") ||
        (this.useGnome && typeof this.gnomeManager?.unregisterKeybinding === "function") ||
        (this.useCosmic && typeof this.cosmicManager?.unregisterKeybinding === "function") ||
        (this.useHyprland && typeof this.hyprlandManager?.unregisterKeybinding === "function")
      );
    if (!hasInMemoryBinding && !(forceBackendCleanup && hasPersistentBackend)) {
      if (isTransformSlot(slotName)) {
        this.slots.delete(slotName);
        this.gnomeManager?.slotCallbacks?.delete?.(slotName);
        this.linuxDbusService?.clearSlotCallback?.(slotName);
      }
      return;
    }

    const cleanupSlotState = () => {
      if (slot) {
        slot.hotkeys = [];
        slot.accelerators = [];
      }
      if (isTransformSlot(slotName)) {
        this.slots.delete(slotName);
        this.gnomeManager?.slotCallbacks?.delete?.(slotName);
        this.linuxDbusService?.clearSlotCallback?.(slotName);
      }
    };

    const clearOnResult = (promise, backendLabel) =>
      promise
        .then((result) => {
          if (result === false) return false;
          cleanupSlotState();
          return true;
        })
        .catch((err) => {
          debugLogger.warn(
            `[HotkeyManager] Error unregistering ${backendLabel} keybinding for slot "${slotName}":`,
            err.message
          );
          return false;
        });

    if (slotName !== "cancel") {
      if (this.useKDE && typeof this.kdeManager?.unregisterKeybinding === "function") {
        return clearOnResult(this.kdeManager.unregisterKeybinding(slotName), "KDE");
      }

      if (this.useGnome && typeof this.gnomeManager?.unregisterKeybinding === "function") {
        const unbind =
          slotName === "dictation"
            ? this.gnomeManager
                .unregisterPushToTalk()
                .then(() => this.gnomeManager.unregisterKeybinding(slotName))
            : this.gnomeManager.unregisterKeybinding(slotName);
        return clearOnResult(unbind, "GNOME");
      }

      if (this.useCosmic && typeof this.cosmicManager?.unregisterKeybinding === "function") {
        return clearOnResult(this.cosmicManager.unregisterKeybinding(slotName), "COSMIC");
      }

      if (this.useHyprland && typeof this.hyprlandManager?.unregisterKeybinding === "function") {
        return clearOnResult(this.hyprlandManager.unregisterKeybinding(slotName), "Hyprland");
      }
    }

    if (slotName === "cancel" && this.useGnome && this.gnomeManager) {
      this.gnomeManager.unregisterCancelShortcut().catch((err) => {
        debugLogger.warn("[HotkeyManager] Error unregistering GNOME cancel shortcut:", err.message);
      });
    }

    // Release what was actually registered; native-listener entries are null.
    for (const accel of slot?.accelerators || []) {
      if (!accel) continue;
      try {
        globalShortcut.unregister(accel);
      } catch {
        // already unregistered
      }
    }
    cleanupSlotState();
  }

  // Primary (first) hotkey for a slot — back-compat for callers that expect a
  // single value (display, GNOME/KDE native paths).
  getSlotHotkey(slotName) {
    return this.slots.get(slotName)?.hotkeys?.[0] ?? null;
  }

  // Full list of hotkeys bound to a slot.
  getSlotHotkeys(slotName) {
    return [...(this.slots.get(slotName)?.hotkeys ?? [])];
  }

  // True if `key` is one of the hotkeys bound to `slotName`.
  slotHasHotkey(slotName, key) {
    if (!key) return false;
    return (this.slots.get(slotName)?.hotkeys ?? []).includes(key);
  }

  // The name a conflict message gives a slot that has no fixed Settings title.
  setSlotLabel(slotName, label) {
    const slot = this.slots.get(slotName);
    if (slot && label) slot.label = label;
  }

  getTransformSlotNames() {
    return [...this.slots.keys()].filter((slotName) => isTransformSlot(slotName));
  }

  getSlotActivationMode(slotName = "dictation") {
    if (slotName === "dictation") {
      return this.activationMode === "push" ? "push" : "tap";
    }
    if (slotName === "voiceAgent") {
      return this.voiceAgentActivationMode === "push" ? "push" : "tap";
    }
    return "tap";
  }

  // Debug-log line for a press or release of a bound hotkey: where it came from,
  // the slots that own it and their activation mode. Key names only, never
  // dictated text. Unbound keys are skipped because the macOS listener reports
  // every right modifier and side mouse button, and so is hotkey capture, where
  // the keys are the new hotkey being typed.
  logHotkeyEvent(source, action, key) {
    if (this.isListeningMode) return;
    const slots = [];
    for (const [slotName, slot] of this.slots) {
      if ((slot.hotkeys ?? []).includes(key)) slots.push(slotName);
    }
    if (slots.length === 0) return;
    const activationMode = slots.some((slotName) => this.getSlotActivationMode(slotName) === "push")
      ? "push"
      : "tap";
    debugLogger.debug("Hotkey event", { source, action, key, slots, activationMode }, "hotkey");
  }

  // Desktop shortcut backends (GNOME, KDE, Hyprland) report a slot, not a key;
  // they bind only the slot's primary hotkey.
  logSlotHotkeyEvent(source, action, slotName) {
    this.logHotkeyEvent(source, action, this.slots.get(slotName)?.hotkeys?.[0]);
  }

  // Every globalShortcut registration goes through here so its presses reach the
  // debug log. The callback gets the hotkey that fired, so shared callbacks act
  // on the right one.
  registerGlobalShortcut(accelerator, hotkey, callback) {
    const isPress = createHotkeyRepeatGate();
    return globalShortcut.register(accelerator, () => {
      // A held key re-fires on every autorepeat, so log the hold once. A key the
      // Windows/Linux listener watches is logged there with its down and up.
      const nativeListenerLogs =
        process.platform !== "darwin" &&
        this.getNativeListenerKeys(this.activationMode, this.voiceAgentActivationMode).includes(
          hotkey
        );
      if (isPress() && !nativeListenerLogs) {
        this.logHotkeyEvent("global-shortcut", "press", hotkey);
      }
      return callback(hotkey);
    });
  }

  // Name of the slot that owns `key`, or null. First match wins.
  findSlotByHotkey(key) {
    if (!key) return null;
    for (const [slotName, slot] of this.slots) {
      if ((slot.hotkeys ?? []).includes(key)) return slotName;
    }
    return null;
  }

  /**
   * Hotkeys that must be watched by a native low-level listener (Windows/Linux)
   * instead of globalShortcut. Modifier-only and right-side-modifier combos never
   * register through globalShortcut, and in push-to-talk mode dictation and
   * voiceAgent also need raw key-down/key-up events. Globe/mouse hotkeys are
   * macOS-only. Each slot may bind several hotkeys, so we evaluate every one.
   */
  getNativeListenerKeys(
    activationMode = this.activationMode,
    voiceAgentActivationMode = this.voiceAgentActivationMode
  ) {
    const keys = [];
    for (const [slotName, slot] of this.slots) {
      const hotkeys = slot.hotkeys ?? [];
      const accelerators = slot.accelerators ?? [];
      for (let i = 0; i < hotkeys.length; i++) {
        const hotkey = hotkeys[i];
        if (!hotkey || isGlobeLikeHotkey(hotkey) || isMouseButtonHotkey(hotkey)) continue;
        const pushToTalk =
          (slotName === "dictation" && activationMode === "push") ||
          (slotName === "voiceAgent" && voiceAgentActivationMode === "push");
        const usesLinuxListenerOnly =
          process.platform === "linux" && accelerators.length > i && accelerators[i] === null;
        const usesNativeIntlBackslash =
          (process.platform === "win32" || process.platform === "linux") &&
          isIntlBackslashHotkey(hotkey);
        if (
          pushToTalk ||
          isModifierOnlyHotkey(hotkey) ||
          isRightSideModifier(hotkey) ||
          usesNativeIntlBackslash ||
          usesLinuxListenerOnly
        ) {
          keys.push(hotkey);
        }
      }
    }
    return keys;
  }

  // What to tell the user when the native listener cannot run. Only a hotkey
  // refusal names the hotkey; Hold's reason is about the mode, not the key.
  _nativeListenerFailureMessage(reason, hotkey) {
    if (reason === "input_access_denied") {
      return `${i18nMain.t("settingsPage.general.hotkey.linuxPttSetupDescription")} ${i18nMain.t(
        "settingsPage.general.hotkey.linuxPttPermissionDescription"
      )}`;
    }
    if (process.platform === "win32" && reason === "binary_missing" && hotkey) {
      return i18nMain.t("hotkey.errors.windowsKeyListenerMissing", { hotkey });
    }
    return i18nMain.t("windows.pttUnavailable");
  }

  // Only the Windows listener can see modifier-only and right-side hotkeys.
  _isWindowsKeyListenerUnavailable() {
    return process.platform === "win32" && this.nativeListenerProbe?.().available === false;
  }

  // GNOME, KDE and Hyprland deliver press and release themselves, so Linux
  // depends on the bundled evdev listener only once initializeHotkey has settled
  // on none of them. Startup restores the saved activation mode before that, so
  // until then nothing may be refused on the listener's account.
  reliesOnLinuxKeyListener() {
    return process.platform === "linux" && this.isInitialized && !this.isUsingNativeShortcut();
  }

  isUnmanagedLinuxWayland() {
    return (
      process.platform === "linux" &&
      !this.isUsingNativeShortcut() &&
      getLinuxSessionInfo().isWayland
    );
  }

  isWaylandXWaylandOnly(hotkey = this.currentHotkey) {
    if (!this.isInitialized || !this.isUnmanagedLinuxWayland()) return false;
    if (!this.nativeListenerProbe) return false;
    const probe = this.nativeListenerProbe(hotkey || "F8");
    return probe?.available === false;
  }

  holdReliesOnLinuxKeyListener(slotName = "dictation") {
    return (
      this.reliesOnLinuxKeyListener() ||
      (this.useCosmic && this.isInitialized) ||
      (this.useGnome && slotName === "voiceAgent" && this.isInitialized)
    );
  }

  // Windows always holds through its listener, COSMIC custom shortcuts run
  // Spawn only on trigger, and GNOME Voice Assistant Hold avoids colliding with
  // Dictation's single-list GlobalShortcuts portal by using the Linux listener.
  _holdReliesOnNativeListener(slotName = "dictation") {
    return (
      (process.platform === "win32" && this.isInitialized) ||
      this.holdReliesOnLinuxKeyListener(slotName)
    );
  }

  // GNOME's portal ends a Hold only when the hotkey's own key comes up while its
  // modifiers are still down: Mutter sends no Deactivated when a modifier is
  // released first. The evdev listener kept on the dictation hotkey in Hold
  // reports that release too, but only when it can read the keyboard and
  // recognize the hotkey. Without it, Settings asks the user to release the
  // main key first (releaseKey), and offers the input group when access is
  // what's missing.
  getGnomeHoldReleaseHelp(hotkey = this.currentHotkey, slotName = "dictation") {
    const none = { releaseKey: null, inputAccessDenied: false };
    if (slotName !== "dictation") return none;
    // supportsPushToTalk already refuses modifier-only hotkeys on GNOME.
    if (!this.isUsingGnome() || !hotkey?.includes("+") || !this.supportsPushToTalk(hotkey)) {
      return none;
    }
    const probe = this.nativeListenerProbe?.(hotkey);
    if (!probe || probe.available) return none;
    return {
      releaseKey: hotkey.split("+").pop(),
      inputAccessDenied: probe.reason === "input_access_denied",
    };
  }

  _getHotkeyHoldFailure(hotkey, slotName = "dictation") {
    if (process.platform === "darwin" && hotkey && lacksMacReleaseSignal(hotkey)) {
      return { hotkey, error: i18nMain.t("hotkey.errors.holdNeedsReleaseKey", { hotkey }) };
    }
    // Without the portal no key can hold on GNOME dictation, so a regular key would not help.
    if (
      this.useGnome &&
      slotName === "dictation" &&
      this.gnomeManager?.supportsPushToTalk?.() === false
    ) {
      return { hotkey, error: i18nMain.t("hotkey.errors.holdNeedsGnomePortal") };
    }
    if (
      (this.useGnome || this.useHyprland || this.useKDE) &&
      hotkey &&
      isModifierOnlyHotkey(hotkey)
    ) {
      return { hotkey, error: i18nMain.t("hotkey.errors.holdNeedsRegularKey") };
    }
    if (this.useGnome && slotName === "voiceAgent" && hotkey) {
      const gnomeHotkey = GnomeShortcutManager.convertToGnomeFormat(hotkey);
      if (!gnomeHotkey || !GnomeShortcutManager.isValidShortcut(gnomeHotkey)) {
        return { hotkey, error: i18nMain.t("hotkey.errors.registrationFailed", { hotkey }) };
      }
    }
    if (
      this.useCosmic &&
      slotName === "voiceAgent" &&
      hotkey &&
      typeof CosmicShortcutManager.convertToCosmicBinding === "function" &&
      !CosmicShortcutManager.convertToCosmicBinding(hotkey)
    ) {
      return { hotkey, error: i18nMain.t("hotkey.errors.registrationFailed", { hotkey }) };
    }
    if (this._holdReliesOnNativeListener(slotName) && this.nativeListenerProbe) {
      const { available, reason } = this.nativeListenerProbe(hotkey || "F8");
      if (!available) {
        const error =
          reason === "unrecognized_key"
            ? i18nMain.t("hotkey.errors.holdKeyNotRecognized", { hotkey })
            : this._nativeListenerFailureMessage(reason);
        return { hotkey, reason, error };
      }
    }
    return null;
  }

  // Unmanaged Linux evdev and macOS voiceAgent bind every shortcut in the list;
  // desktop shortcut backends (GNOME/COSMIC/KDE/Hyprland) bind only the primary.
  getHoldFailure(hotkeys, slotName = "dictation") {
    const targetHotkeys = hotkeys !== undefined ? hotkeys : this.getSlotHotkeys(slotName);
    const keys = parseHotkeyList(targetHotkeys);
    if (!keys.length) {
      const fallbackHotkey = slotName === "dictation" ? this.currentHotkey : null;
      return this._getHotkeyHoldFailure(fallbackHotkey, slotName);
    }
    const checkAllKeys =
      this.reliesOnLinuxKeyListener() ||
      (process.platform === "darwin" && slotName === "voiceAgent");
    if (!checkAllKeys) {
      return this._getHotkeyHoldFailure(keys[0], slotName);
    }
    for (const key of keys) {
      const failure = this._getHotkeyHoldFailure(key, slotName);
      if (failure) return failure;
    }
    return null;
  }

  supportsPushToTalk(hotkey, slotName = "dictation") {
    const targetHotkey =
      hotkey !== undefined
        ? hotkey
        : slotName === "dictation"
          ? this.currentHotkey
          : this.getSlotHotkey(slotName);
    return !this._getHotkeyHoldFailure(targetHotkey, slotName);
  }

  getPushToTalkUnavailableReason(hotkey, slotName = "dictation") {
    const targetHotkey =
      hotkey !== undefined
        ? hotkey
        : slotName === "dictation"
          ? this.currentHotkey
          : this.getSlotHotkey(slotName);
    return (
      this._getHotkeyHoldFailure(targetHotkey, slotName)?.error ??
      i18nMain.t("windows.pttUnavailable")
    );
  }

  // Returns the dictation shortcut that works in Tap, or null if none does.
  // The caller tells the user about the replacement and the mode change.
  useWindowsDictationTapFallback() {
    const slot = this._ensureSlot("dictation");
    if (!slot.callback) return null;

    const unavailableHotkeys = slot.hotkeys.filter((_hotkey, index) => !slot.accelerators[index]);
    if (unavailableHotkeys.length > 0) {
      const workingHotkeys = slot.hotkeys.filter((_hotkey, index) => slot.accelerators[index]);
      if (workingHotkeys.length > 0) {
        // Keep the accelerators that are already registered with Electron.
        slot.hotkeys = workingHotkeys;
        slot.accelerators = slot.accelerators.filter(Boolean);
      } else if (
        !FALLBACK_HOTKEYS.some((hotkey) => this.setupShortcuts(hotkey, slot.callback).success)
      ) {
        this.notifyHotkeyFailure(unavailableHotkeys.join(","), {
          error: i18nMain.t("windows.pttUnavailable"),
        });
        return null;
      }
      this.notifyActiveHotkey(slot.hotkeys.join(","));
    }
    return slot.hotkeys.join(",") || null;
  }

  // Drop listener-only bindings from non-dictation slots when Windows blocks
  // the key listener, keeping any globalShortcut alternates without overwriting
  // saved settings. The consolidated listenerBlocked notice covers the session.
  dropUnavailableWindowsListenerSlots() {
    for (const [slotName, slot] of this.slots) {
      if (slotName === "dictation" || slotName === "cancel") continue;
      const unavailableHotkeys = slot.hotkeys.filter((_hotkey, index) => !slot.accelerators[index]);
      if (unavailableHotkeys.length === 0) continue;

      slot.hotkeys = slot.hotkeys.filter((_hotkey, index) => slot.accelerators[index]);
      slot.accelerators = slot.accelerators.filter(Boolean);
      debugLogger.warn(
        `[HotkeyManager] Dropped Windows listener-only shortcuts for slot "${slotName}"`,
        { dropped: unavailableHotkeys, remaining: slot.hotkeys }
      );
    }
  }

  async setActivationMode(mode) {
    const nextMode = mode === "push" ? "push" : "tap";
    const previousMode = this.activationMode === "push" ? "push" : "tap";
    if (this.activationMode === nextMode) return true;

    const hotkey = this.currentHotkey;
    const callback = this.hotkeyCallback;
    const holdFailure = nextMode === "push" && this.getHoldFailure();
    if (holdFailure) {
      if (holdFailure.hotkey) this.notifyHotkeyFailure(holdFailure.hotkey, holdFailure);
      return false;
    }

    if (this.nativeRegistrationPending) {
      this.activationMode = nextMode;
      return true;
    }

    let result = true;
    try {
      if (this.useGnome && this.gnomeManager && hotkey && callback) {
        result = await this.registerGnomeDictationHotkey(hotkey, callback, nextMode);
      } else if (this.useHyprland && this.hyprlandManager && hotkey) {
        result = await this.hyprlandManager.updateKeybinding(hotkey, nextMode === "push");
        if (!result) {
          await this.hyprlandManager.updateKeybinding(hotkey, previousMode === "push");
        }
      } else if (this.useCosmic && this.cosmicManager && hotkey) {
        if (nextMode === "push") {
          result = await this.cosmicManager.unregisterKeybinding("dictation");
        } else {
          result = await this.cosmicManager.registerKeybinding(hotkey, "dictation", callback);
        }
      }
    } catch (err) {
      debugLogger.warn("[HotkeyManager] Failed to change activation mode:", err.message);
      result = false;
    }
    const success = result === true;

    if (
      !success &&
      previousMode === "push" &&
      nextMode === "tap" &&
      this.useGnome &&
      this.gnomeManager &&
      hotkey &&
      callback
    ) {
      try {
        const restored = await this.registerGnomeDictationHotkey(hotkey, callback, "push");
        if (restored !== true) {
          debugLogger.warn("[HotkeyManager] Could not restore GNOME push-to-talk binding");
        }
      } catch (err) {
        debugLogger.warn(
          "[HotkeyManager] Error restoring GNOME push-to-talk binding:",
          err.message
        );
      }
    }

    if (!success) {
      if (hotkey) {
        this.notifyHotkeyFailure(hotkey, {
          error:
            GNOME_FAILURE_REASONS[result]?.(hotkey) ||
            COSMIC_FAILURE_REASONS[result]?.(hotkey) ||
            i18nMain.t("hotkey.errors.registrationFailed", { hotkey }),
        });
      }
      return false;
    }

    this.activationMode = nextMode;
    return true;
  }

  async setVoiceAgentActivationMode(mode) {
    const nextMode = mode === "push" ? "push" : "tap";
    const previousMode = this.voiceAgentActivationMode === "push" ? "push" : "tap";
    if (this.voiceAgentActivationMode === nextMode) return true;

    const slot = this.slots.get("voiceAgent");
    const hotkeys = slot?.hotkeys ?? [];
    const primary = hotkeys[0] ?? null;
    const callback = slot?.callback ?? null;
    const holdFailure = nextMode === "push" && this.getHoldFailure(hotkeys, "voiceAgent");
    if (holdFailure) {
      if (holdFailure.hotkey) this.notifyHotkeyFailure(holdFailure.hotkey, holdFailure);
      return false;
    }

    let result = true;
    try {
      if (this.useGnome && this.gnomeManager && primary && callback) {
        if (nextMode === "push") {
          result = await this.gnomeManager.unregisterKeybinding("voiceAgent");
        } else {
          const gnomeHotkey = GnomeShortcutManager.convertToGnomeFormat(primary);
          if (!gnomeHotkey) {
            result = false;
          } else {
            this.gnomeManager.setVoiceAgentCallback(callback);
            result = await this.gnomeManager.registerKeybinding(gnomeHotkey, "voiceAgent");
          }
        }
      } else if (this.useHyprland && this.hyprlandManager && primary && callback) {
        result = await this.hyprlandManager.registerSlotKeybinding(
          primary,
          "voiceAgent",
          callback,
          nextMode === "push"
        );
        if (!result) {
          await this.hyprlandManager.registerSlotKeybinding(
            primary,
            "voiceAgent",
            callback,
            previousMode === "push"
          );
        }
      } else if (this.useCosmic && this.cosmicManager && primary && callback) {
        if (nextMode === "push") {
          result = await this.cosmicManager.unregisterKeybinding("voiceAgent");
        } else {
          result = await this.cosmicManager.registerKeybinding(primary, "voiceAgent", callback);
        }
      }
    } catch (err) {
      debugLogger.warn(
        "[HotkeyManager] Failed to change voice agent activation mode:",
        err.message
      );
      result = false;
    }

    if (result !== true) {
      if (primary) {
        this.notifyHotkeyFailure(primary, {
          error:
            GNOME_FAILURE_REASONS[result]?.(primary) ||
            KDE_FAILURE_REASONS[result]?.(primary) ||
            COSMIC_FAILURE_REASONS[result]?.(primary) ||
            i18nMain.t("hotkey.errors.registrationFailed", { hotkey: primary }),
        });
      }
      return false;
    }

    this.voiceAgentActivationMode = nextMode;
    return true;
  }

  // Which mouse buttons the macOS listener must swallow for these slots, and
  // whether OpenWhispr owns Globe — if it does, macOS's own standalone Globe
  // action has to stand down.
  getMacNativeListenerConfig(slotNames) {
    const mouseButtons = new Set();
    let suppressGlobeAction = false;

    for (const slotName of slotNames) {
      for (const hotkey of this.getSlotHotkeys(slotName)) {
        if (isMouseButtonHotkey(hotkey)) {
          mouseButtons.add(hotkey);
        } else if (isGlobeLikeHotkey(hotkey)) {
          suppressGlobeAction = true;
        }
      }
    }

    return { mouseButtons: [...mouseButtons], suppressGlobeAction };
  }

  // A hotkey only the Linux evdev listener or windows-key-listener.exe can serve
  // must fail registration when that listener cannot run (no binary, or on Linux
  // no read access to /dev/input): everything that rescues the user — the
  // FALLBACK_HOTKEYS loop plus its toast on startup, the inline error in Settings
  // and onboarding, the slot rollback — hangs off a failed registration, so
  // reporting success leaves dictation silently dead. Returns null when the
  // hotkey can be served.
  _nativeListenerUnavailable(hotkey) {
    if (process.platform !== "linux" && process.platform !== "win32") return null;
    if (!this.nativeListenerProbe) return null;

    const { available, reason } = this.nativeListenerProbe(hotkey);
    if (available) return null;

    debugLogger.warn(`[HotkeyManager] "${hotkey}" rejected - native key listener unavailable`, {
      reason,
    });
    const deniedAccess = reason === "input_access_denied";
    return {
      success: false,
      hotkey,
      error: this._nativeListenerFailureMessage(reason, hotkey),
      reason: deniedAccess ? "input_access_denied" : "native_listener_unavailable",
      // Only regular-key hotkeys avoid the listener that just failed.
      suggestions: this.getSuggestions(hotkey).filter(
        (suggestion) => !isModifierOnlyHotkey(suggestion) && !isRightSideModifier(suggestion)
      ),
    };
  }

  // Register one hotkey without mutating any slot. `accelerator` is null for
  // hotkeys handled by native listeners.
  _registerSingleHotkey(hotkey, callback, slotName = "dictation") {
    try {
      if (isMouseButtonHotkey(hotkey)) {
        if (process.platform !== "darwin") {
          return { success: false, hotkey, error: i18nMain.t("hotkey.errors.mouseButtonOnlyMac") };
        }
        debugLogger.log(
          `[HotkeyManager] Mouse button "${hotkey}" set - using macOS native listener`
        );
        return { success: true, hotkey, accelerator: null };
      }

      if (isGlobeLikeHotkey(hotkey)) {
        if (process.platform !== "darwin") {
          debugLogger.log("[HotkeyManager] GLOBE key rejected - not on macOS");
          return { success: false, hotkey, error: i18nMain.t("hotkey.errors.globeOnlyMac") };
        }
        debugLogger.log(`[HotkeyManager] GLOBE/Fn key "${hotkey}" set successfully`);
        return { success: true, hotkey, accelerator: null };
      }

      // Electron cannot represent Fn as part of an accelerator. Registering
      // Fn+A as A claims an ordinary typing key globally, so only standalone
      // Globe/Fn (handled by the native listener above) is supported.
      if (isUnsupportedFnCombination(hotkey)) {
        return {
          success: false,
          hotkey,
          error: i18nMain.t("hotkey.errors.fnCombinationUnsupported", {
            defaultValue: "The Globe/Fn key can only be used by itself.",
          }),
          reason: "fn_combination_unsupported",
        };
      }

      if (isRightSideModifier(hotkey)) {
        const unavailable = this._nativeListenerUnavailable(hotkey);
        if (unavailable) return unavailable;
        debugLogger.log(
          `[HotkeyManager] Right-side modifier "${hotkey}" set - using native listener`
        );
        return { success: true, hotkey, accelerator: null };
      }

      // Both Windows and Linux watch modifier-only and ISO '<' (VK_OEM_102 /
      // KEY_102ND) chords with a low-level listener; Electron's globalShortcut
      // rejects modifier-only chords and misbinds '<' to US ANSI Shift+comma.
      if (
        (isModifierOnlyHotkey(hotkey) || isIntlBackslashHotkey(hotkey)) &&
        (process.platform === "win32" || process.platform === "linux")
      ) {
        const unavailable = this._nativeListenerUnavailable(hotkey);
        if (unavailable) return unavailable;
        debugLogger.log(`[HotkeyManager] Native-listener hotkey "${hotkey}" set`);
        return { success: true, hotkey, accelerator: null };
      }

      // On unmanaged Linux Wayland (Sway, Niri, River, Labwc) — and for the
      // transient `cancel` slot on COSMIC — XWayland globalShortcut only hears keys
      // while an X11 window has focus. When the evdev listener can read /dev/input,
      // route through it so shortcuts work across native Wayland and XWayland apps.
      if (
        (this.isUnmanagedLinuxWayland() || (this.useCosmic && slotName === "cancel")) &&
        this.nativeListenerProbe?.(hotkey)?.available === true
      ) {
        debugLogger.log(
          `[HotkeyManager] Wayland "${hotkey}" set for "${slotName}" - using Linux native listener`
        );
        return { success: true, hotkey, accelerator: null };
      }

      const accelerator = normalizeToAccelerator(hotkey);
      if (process.platform === "linux") {
        globalShortcut.unregister(accelerator);
      }

      const success = this.registerGlobalShortcut(accelerator, hotkey, callback);
      debugLogger.log(`[HotkeyManager] Registration result for "${hotkey}": ${success}`);
      if (success) {
        return { success: true, hotkey, accelerator };
      }

      const failureInfo = this.getFailureReason(accelerator);
      debugLogger.error("Failed to register hotkey", { error: hotkey, ...failureInfo }, "hotkey");
      return {
        success: false,
        hotkey,
        error: failureInfo.message,
        reason: failureInfo.reason,
        suggestions: failureInfo.suggestions,
      };
    } catch (error) {
      debugLogger.error("Error setting up shortcut", { error: error.message }, "hotkey");
      return {
        success: false,
        hotkey,
        error: i18nMain.t("hotkey.errors.registrationFailed", { hotkey }),
      };
    }
  }

  /**
   * Register a slot's hotkey list (string, comma-separated string, or array).
   * Default is best-effort: succeeds if at least one hotkey registers, with
   * individual failures in `result.failures`. `atomic: true` rolls the whole
   * slot back to its previous bindings on any failure.
   */
  setupShortcuts(
    hotkeyInput = "Control+Super",
    callback,
    slotName = "dictation",
    { atomic = false } = {}
  ) {
    if (!callback) {
      throw new Error(i18nMain.t("hotkey.errors.callbackRequired"));
    }

    const slot = this._ensureSlot(slotName);
    const desired = parseHotkeyList(hotkeyInput);

    debugLogger.log(
      `[HotkeyManager] Setting up hotkeys: "${desired.join(", ")}" for slot "${slotName}"`
    );
    debugLogger.log(`[HotkeyManager] Platform: ${process.platform}, Arch: ${process.arch}`);
    debugLogger.log(
      `[HotkeyManager] Current hotkeys for slot: "${(slot.hotkeys || []).join(", ")}"`
    );

    if (desired.length === 0) {
      return {
        success: false,
        error: i18nMain.t("hotkey.errors.registrationFailed", { hotkey: "" }),
      };
    }

    // Reject if any desired hotkey conflicts with another slot before tearing
    // down this slot's current registration.
    for (const hotkey of desired) {
      const conflict = this._findSlotConflict(slotName, hotkey);
      if (conflict) return conflict;
    }

    const previousHotkeys = [...(slot.hotkeys || [])];
    const previousAccelerators = [...(slot.accelerators || [])];

    // Unregister this slot's previous globalShortcut accelerators.
    for (const prevAccel of previousAccelerators) {
      if (!prevAccel) continue;
      try {
        debugLogger.log(`[HotkeyManager] Unregistering previous accelerator: "${prevAccel}"`);
        globalShortcut.unregister(prevAccel);
      } catch (error) {
        debugLogger.warn(
          `[HotkeyManager] Skipping previous unregister for "${prevAccel}": ${error.message}`
        );
      }
    }

    const registeredHotkeys = [];
    const registeredAccelerators = [];
    const failures = [];
    for (const hotkey of desired) {
      const res = this._registerSingleHotkey(hotkey, callback, slotName);
      if (res.success) {
        registeredHotkeys.push(res.hotkey);
        registeredAccelerators.push(res.accelerator ?? null);
      } else {
        failures.push(res);
      }
    }

    if (registeredHotkeys.length === 0 || (atomic && failures.length > 0)) {
      // Roll back: unregister anything we just registered, then restore the
      // previous bindings so the slot keeps working.
      registeredAccelerators.forEach((accel) => {
        if (!accel) return;
        try {
          globalShortcut.unregister(accel);
        } catch {
          // already unregistered
        }
      });
      this._restorePreviousHotkeys(previousHotkeys, previousAccelerators, callback);
      slot.hotkeys = previousHotkeys;
      slot.accelerators = previousAccelerators;

      const failureInfo = failures[0] || {};
      let errorMessage =
        failureInfo.error || i18nMain.t("hotkey.errors.registrationFailed", { hotkey: desired[0] });
      const suggestions = failureInfo.suggestions || [];
      if (suggestions.length > 0) {
        errorMessage += ` ${i18nMain.t("hotkey.errors.trySuggestions", {
          suggestions: suggestions.join(", "),
        })}`;
      }
      return { success: false, error: errorMessage, reason: failureInfo.reason, suggestions };
    }

    slot.hotkeys = registeredHotkeys;
    slot.accelerators = registeredAccelerators;
    slot.callback = callback;
    debugLogger.log(
      `[HotkeyManager] Slot "${slotName}" registered: "${registeredHotkeys.join(", ")}"`
    );

    const result = { success: true, hotkey: registeredHotkeys[0], hotkeys: registeredHotkeys };
    if (failures.length > 0) {
      result.failures = failures.map((f) => ({ hotkey: f.hotkey, error: f.error }));
    }
    return result;
  }

  _findSlotConflict(slotName, hotkey) {
    const accelerator =
      isGlobeLikeHotkey(hotkey) ||
      isMouseButtonHotkey(hotkey) ||
      isRightSideModifier(hotkey) ||
      isModifierOnlyHotkey(hotkey)
        ? null
        : normalizeToAccelerator(hotkey);
    const hyprlandBinding = this.useHyprland
      ? HyprlandShortcutManager.getCanonicalBinding(hotkey)
      : null;
    const cosmicBinding = this.useCosmic
      ? (CosmicShortcutManager.convertToCosmicBinding?.(hotkey)?.canonicalKey ?? null)
      : null;

    for (const [otherSlotName, otherSlot] of this.slots) {
      if (otherSlotName === slotName) continue;
      if (otherSlotName === "dictation" && this.nativeRegistrationPending) continue;
      const otherHotkeys = otherSlot.hotkeys || [];
      const otherAccelerators = otherSlot.accelerators || [];
      const hasEquivalentHyprlandBinding =
        hyprlandBinding &&
        otherHotkeys.some(
          (otherHotkey) =>
            HyprlandShortcutManager.getCanonicalBinding(otherHotkey) === hyprlandBinding
        );
      const hasEquivalentCosmicBinding =
        cosmicBinding &&
        otherHotkeys.some(
          (otherHotkey) =>
            CosmicShortcutManager.convertToCosmicBinding?.(otherHotkey)?.canonicalKey ===
            cosmicBinding
        );
      const match =
        otherHotkeys.includes(hotkey) ||
        (accelerator && otherAccelerators.includes(accelerator)) ||
        hasEquivalentHyprlandBinding ||
        hasEquivalentCosmicBinding;
      if (match) {
        debugLogger.warn(
          `[HotkeyManager] Hotkey "${hotkey}" conflicts with slot "${otherSlotName}"`
        );
        const conflictLabel = SLOT_LABEL_KEYS[otherSlotName]
          ? i18nMain.t(SLOT_LABEL_KEYS[otherSlotName])
          : otherSlot.label ||
            (isTransformSlot(otherSlotName)
              ? i18nMain.t("transforms.title", { defaultValue: "Transforms" })
              : otherSlotName);
        return {
          success: false,
          error: i18nMain.t("hotkey.errors.slotConflict", {
            slot: conflictLabel,
            defaultValue: `This shortcut is already used for ${conflictLabel}.`,
          }),
          reason: "slot_conflict",
          conflictSlot: otherSlotName,
        };
      }
    }
    return null;
  }

  _restorePreviousHotkeys(previousHotkeys, previousAccelerators, callback) {
    (previousHotkeys || []).forEach((previousHotkey, i) => {
      // Native-listener entries (null accelerator) are re-armed by
      // reconcileNativeKeyListeners instead.
      const prevAccel = previousAccelerators?.[i];
      if (!prevAccel) return;
      try {
        const restored = this.registerGlobalShortcut(prevAccel, previousHotkey, callback);
        if (restored) {
          debugLogger.log(
            `[HotkeyManager] Restored previous hotkey "${previousHotkey}" after failed registration`
          );
        } else {
          debugLogger.warn(`[HotkeyManager] Could not restore previous hotkey "${previousHotkey}"`);
        }
      } catch (err) {
        debugLogger.warn(
          `[HotkeyManager] Exception restoring previous hotkey "${previousHotkey}": ${err.message}`
        );
      }
    });
  }

  async initializeGnomeShortcuts(callback) {
    if (process.platform !== "linux" || !GnomeShortcutManager.isGnome()) {
      return false;
    }

    try {
      this.gnomeManager = new GnomeShortcutManager({
        dbusService: this._getOrCreateLinuxDbusService(),
      });
      this.gnomeManager.onHotkeyEvent = (slotName, action) =>
        this.logSlotHotkeyEvent("gnome", action, slotName);

      const dbusOk = await this.gnomeManager.initDBusService(callback);
      if (dbusOk) {
        const portalOk = await this.gnomeManager.initGlobalShortcutsPortal();
        this.useGnome = true;
        this.hotkeyCallback = callback;
        debugLogger.log("[HotkeyManager] GNOME Global Shortcuts portal:", portalOk);
        return true;
      }
    } catch (err) {
      debugLogger.log("[HotkeyManager] GNOME shortcut init failed:", err.message);
      this.gnomeManager = null;
      this.useGnome = false;
    }

    return false;
  }

  async registerGnomeDictationHotkey(hotkey, callback, mode = this.activationMode) {
    if (mode === "push") {
      if (isModifierOnlyHotkey(hotkey)) return false;
      return this.gnomeManager.registerPushToTalk(hotkey, callback);
    }

    await this.gnomeManager.unregisterPushToTalk();
    const gnomeHotkey = GnomeShortcutManager.convertToGnomeFormat(hotkey);
    return this.gnomeManager.registerKeybinding(gnomeHotkey);
  }

  // Tap only, for the same reason registerSlot keeps cancel off the portal in
  // Hold. Escape is the key useAudioRecording binds to the cancel slot.
  async requestGnomeCancelShortcutApproval() {
    if (!this.useGnome || !this.gnomeManager || this.activationMode === "push") return false;
    return this.gnomeManager.requestCancelShortcutApproval("Escape");
  }

  async initializeKDEShortcuts(callback) {
    if (process.platform !== "linux" || !KDEShortcutManager.isKDE()) {
      return false;
    }

    try {
      this.kdeManager = new KDEShortcutManager();
      this.kdeManager.onHotkeyEvent = (slotName, action) =>
        this.logSlotHotkeyEvent("kde", action, slotName);
      const ok = await this.kdeManager.init();
      if (ok) {
        await this.kdeManager.removeRetiredAgentKeybinding();
        this.useKDE = true;
        this.hotkeyCallback = callback;
        debugLogger.log("[HotkeyManager] KDE shortcuts initialized via KGlobalAccel D-Bus");
        return true;
      }
    } catch (err) {
      debugLogger.log("[HotkeyManager] KDE shortcut init failed:", err.message);
      this.kdeManager = null;
      this.useKDE = false;
    }

    return false;
  }

  async initializeHyprlandShortcuts(callback) {
    const isLinux = process.platform === "linux";
    const isWayland = HyprlandShortcutManager.isWayland();
    const isHyprland = HyprlandShortcutManager.isHyprland();

    debugLogger.log("[HotkeyManager] Hyprland detection", {
      isLinux,
      isWayland,
      isHyprland,
      XDG_SESSION_TYPE: process.env.XDG_SESSION_TYPE || "(unset)",
      HYPRLAND_INSTANCE_SIGNATURE: process.env.HYPRLAND_INSTANCE_SIGNATURE ? "present" : "(unset)",
      XDG_CURRENT_DESKTOP: process.env.XDG_CURRENT_DESKTOP || "(unset)",
    });

    if (!isLinux || !isWayland) {
      return false;
    }

    if (isHyprland) {
      this.hyprlandInitializationAttempted = true;
      if (!HyprlandShortcutManager.isHyprctlAvailable()) {
        debugLogger.log("[HotkeyManager] Hyprland detected but hyprctl not available");
        return false;
      }

      try {
        this.hyprlandManager = new HyprlandShortcutManager({
          dbusService: this._getOrCreateLinuxDbusService(),
        });
        this.hyprlandManager.onHotkeyEvent = (slotName, action) =>
          this.logSlotHotkeyEvent("hyprland", action, slotName);

        const dbusOk = await this.hyprlandManager.initDBusService(callback);
        debugLogger.log("[HotkeyManager] Hyprland D-Bus init result:", dbusOk);
        if (dbusOk) {
          this.useHyprland = true;
          this.hotkeyCallback = callback;
          return true;
        }
      } catch (err) {
        debugLogger.log("[HotkeyManager] Hyprland shortcut init failed:", err.message);
        this.hyprlandManager = null;
        this.useHyprland = false;
      }
    }

    return false;
  }

  async initializeCosmicShortcuts(callback) {
    if (process.platform !== "linux" || !CosmicShortcutManager.isCosmic()) {
      return false;
    }

    try {
      this.cosmicManager = new CosmicShortcutManager({
        dbusService: this._getOrCreateLinuxDbusService(),
      });
      this.cosmicManager.onHotkeyEvent = (slotName, action) =>
        this.logSlotHotkeyEvent("cosmic", action, slotName);

      const dbusOk = await this.cosmicManager.initDBusService(callback);
      if (dbusOk) {
        this.useCosmic = true;
        this.hotkeyCallback = callback;
        debugLogger.log("[HotkeyManager] COSMIC shortcuts initialized via custom RON + D-Bus");
        return true;
      }
    } catch (err) {
      debugLogger.log("[HotkeyManager] COSMIC shortcut init failed:", err.message);
      this.cosmicManager = null;
      this.useCosmic = false;
    }

    return false;
  }

  async initializeHotkey(mainWindow, callback) {
    if (!mainWindow || !callback) {
      throw new Error("mainWindow and callback are required");
    }

    this.mainWindow = mainWindow;
    this.hotkeyCallback = callback;
    this.registrationReady = Promise.resolve();

    // Try GNOME native shortcuts on any GNOME session (X11 or Wayland).
    // On Wayland: required (globalShortcut/XGrabKey doesn't work globally).
    // On X11: provides conflict detection via gsettings, visible in GNOME Settings.
    if (process.platform === "linux" && GnomeShortcutManager.isGnome()) {
      const gnomeOk = await this.initializeGnomeShortcuts(callback);

      if (gnomeOk) {
        const registerGnomeHotkey = async () => {
          try {
            const hotkey = await this.getSavedDictationHotkey();
            this.nativeRegistrationPending = false;
            const result = await this.registerGnomeDictationHotkey(hotkey, callback);
            if (result === true) {
              this.currentHotkey = hotkey;
              this.notifyActiveHotkey(hotkey);
              debugLogger.log(`[HotkeyManager] GNOME hotkey "${hotkey}" registered successfully`);
            } else {
              const ok = await this.tryNativeFallbacks(hotkey, "GNOME", (fb) =>
                this.registerGnomeDictationHotkey(fb, callback).then((r) => r === true)
              );
              if (!ok) {
                this.useGnome = false;
                return this.loadSavedHotkeyOrDefault(mainWindow, callback);
              }
            }
          } catch (err) {
            debugLogger.log(
              "[HotkeyManager] GNOME keybinding failed, falling back to globalShortcut:",
              err.message
            );
            this.useGnome = false;
            return this.loadSavedHotkeyOrDefault(mainWindow, callback);
          }
        };

        this.nativeRegistrationPending = true;
        this.registrationReady = new Promise((resolve) =>
          setTimeout(resolve, HOTKEY_REGISTRATION_DELAY_MS)
        ).then(registerGnomeHotkey);
        this.isInitialized = true;
        return;
      }
    }

    // Try Hyprland native shortcuts (Wayland only, non-GNOME)
    if (
      process.platform === "linux" &&
      HyprlandShortcutManager.isWayland() &&
      HyprlandShortcutManager.isHyprland()
    ) {
      const hyprlandOk = await this.initializeHyprlandShortcuts(callback);

      if (hyprlandOk) {
        const registerHyprlandHotkey = async () => {
          try {
            const hotkey = await this.getSavedDictationHotkey();
            this.nativeRegistrationPending = false;

            const success = await this.hyprlandManager.registerKeybinding(
              hotkey,
              this.activationMode === "push"
            );
            if (success) {
              this.currentHotkey = hotkey;
              this.notifyActiveHotkey(hotkey);
              debugLogger.log(
                `[HotkeyManager] Hyprland hotkey "${hotkey}" registered successfully`
              );
            } else {
              const ok = await this.tryNativeFallbacks(hotkey, "Hyprland", (fb) =>
                this.hyprlandManager.registerKeybinding(fb, this.activationMode === "push")
              );
              if (!ok) {
                this.useHyprland = false;
                return this.loadSavedHotkeyOrDefault(mainWindow, callback);
              }
            }
          } catch (err) {
            debugLogger.log(
              "[HotkeyManager] Hyprland keybinding failed, falling back to globalShortcut:",
              err.message
            );
            this.useHyprland = false;
            return this.loadSavedHotkeyOrDefault(mainWindow, callback);
          }
        };

        this.nativeRegistrationPending = true;
        this.registrationReady = new Promise((resolve) =>
          setTimeout(resolve, HOTKEY_REGISTRATION_DELAY_MS)
        ).then(registerHyprlandHotkey);
        this.hyprlandRegistrationReady = this.registrationReady;
        this.isInitialized = true;
        return;
      }
    }
    // Falls through to KDE or globalShortcut below when GNOME/Hyprland/KDE are not applicable

    // Try KDE native shortcuts on any KDE session (X11 or Wayland)
    if (process.platform === "linux" && KDEShortcutManager.isKDE()) {
      void this.ensureLinuxDbusService(callback).catch(() => {});
      const kdeOk = await this.initializeKDEShortcuts(callback);

      if (kdeOk) {
        const registerKDEHotkey = async () => {
          try {
            const hotkey = await this.getSavedDictationHotkey();
            this.nativeRegistrationPending = false;
            const result = await this.kdeManager.registerKeybinding(
              hotkey,
              "dictation",
              callback,
              this.activationMode === "push"
            );
            if (result === true) {
              this.currentHotkey = hotkey;
              this.notifyActiveHotkey(hotkey);
              debugLogger.log(`[HotkeyManager] KDE hotkey "${hotkey}" registered successfully`);
            } else if (result === "conflict" || result === "modifier-only") {
              const ok = await this.tryNativeFallbacks(hotkey, "KDE", (fb) =>
                this.kdeManager
                  .registerKeybinding(fb, "dictation", callback, this.activationMode === "push")
                  .then((r) => r === true)
              );
              if (!ok) {
                this.currentHotkey = hotkey;
                this.notifyHotkeyFailure(hotkey, {
                  error: i18nMain.t("hotkey.errors.registrationFailed", { hotkey }),
                });
              }
            } else {
              debugLogger.log(
                "[HotkeyManager] KDE keybinding failed, falling back to globalShortcut"
              );
              this.kdeManager.close();
              this.kdeManager = null;
              this.useKDE = false;
              return this.loadSavedHotkeyOrDefault(mainWindow, callback);
            }
          } catch (err) {
            debugLogger.log(
              "[HotkeyManager] KDE keybinding failed, falling back to globalShortcut:",
              err.message
            );
            this.kdeManager?.close();
            this.kdeManager = null;
            this.useKDE = false;
            return this.loadSavedHotkeyOrDefault(mainWindow, callback);
          }
        };

        this.nativeRegistrationPending = true;
        this.registrationReady = new Promise((resolve) =>
          setTimeout(resolve, HOTKEY_REGISTRATION_DELAY_MS)
        ).then(registerKDEHotkey);
        this.isInitialized = true;
        return;
      }
    }

    // Try COSMIC native shortcuts (Pop!_OS 24.04+, Fedora COSMIC, Arch COSMIC)
    if (process.platform === "linux" && CosmicShortcutManager.isCosmic()) {
      const cosmicOk = await this.initializeCosmicShortcuts(callback);

      if (cosmicOk) {
        const registerCosmicHotkey = async () => {
          try {
            const hotkey = await this.getSavedDictationHotkey();
            this.nativeRegistrationPending = false;

            if (this.activationMode === "push") {
              await this.cosmicManager.unregisterKeybinding("dictation");
              this.currentHotkey = hotkey;
              this.notifyActiveHotkey(hotkey);
              debugLogger.log(
                `[HotkeyManager] COSMIC push-to-talk hotkey "${hotkey}" delegated to Linux key listener`
              );
              return;
            }

            const result = await this.cosmicManager.registerKeybinding(
              hotkey,
              "dictation",
              callback
            );
            if (result === true) {
              this.currentHotkey = hotkey;
              this.notifyActiveHotkey(hotkey);
              debugLogger.log(`[HotkeyManager] COSMIC hotkey "${hotkey}" registered successfully`);
            } else if (result === "conflict") {
              const ok = await this.tryNativeFallbacks(hotkey, "COSMIC", (fb) =>
                this.cosmicManager
                  .registerKeybinding(fb, "dictation", callback)
                  .then((r) => r === true)
              );
              if (!ok) {
                this.currentHotkey = hotkey;
                this.notifyHotkeyFailure(hotkey, {
                  error: COSMIC_FAILURE_REASONS.conflict(hotkey),
                });
              }
            } else {
              debugLogger.log(
                "[HotkeyManager] COSMIC keybinding failed, falling back to globalShortcut"
              );
              this.cosmicManager.close();
              this.cosmicManager = null;
              this.useCosmic = false;
              return this.loadSavedHotkeyOrDefault(mainWindow, callback);
            }
          } catch (err) {
            debugLogger.log(
              "[HotkeyManager] COSMIC keybinding failed, falling back to globalShortcut:",
              err.message
            );
            this.cosmicManager?.close();
            this.cosmicManager = null;
            this.useCosmic = false;
            return this.loadSavedHotkeyOrDefault(mainWindow, callback);
          }
        };

        this.nativeRegistrationPending = true;
        this.registrationReady = new Promise((resolve) =>
          setTimeout(resolve, HOTKEY_REGISTRATION_DELAY_MS)
        ).then(registerCosmicHotkey);
        this.isInitialized = true;
        return;
      }
    }

    if (process.platform === "linux") {
      void this.ensureLinuxDbusService(callback).catch(() => {});
      globalShortcut.unregisterAll();
    }

    // Register from env var immediately if available, otherwise wait for page load.
    const envHotkey = process.env.DICTATION_KEY || "";
    if (envHotkey) {
      const result = this.setupShortcuts(envHotkey, callback);
      if (result.success) {
        this._notifyStartupRegistration(envHotkey, result);
        debugLogger.log(`[HotkeyManager] Hotkey "${envHotkey}" registered from env`);
      } else {
        debugLogger.log(`[HotkeyManager] Env hotkey "${envHotkey}" failed, waiting for page`);
        this.registrationReady = this.loadSavedHotkeyOrDefault(mainWindow, callback);
      }
    } else {
      this.registrationReady = new Promise((resolve) => {
        let settled = false;
        const loadHotkey = () => {
          if (settled) return;
          settled = true;
          mainWindow.webContents.removeListener?.("did-finish-load", loadHotkey);
          mainWindow.webContents.removeListener?.("did-stop-loading", loadHotkey);
          resolve(this.loadSavedHotkeyOrDefault(mainWindow, callback));
        };
        const hasMainFrameCheck = typeof mainWindow.webContents.isLoadingMainFrame === "function";
        const isLoadingDocument = hasMainFrameCheck
          ? mainWindow.webContents.isLoadingMainFrame()
          : mainWindow.webContents.isLoading();
        if (isLoadingDocument) {
          mainWindow.webContents.once("did-finish-load", loadHotkey);
          // In Electron 43+, loadFile() resolves on did-finish-load one IPC tick
          // before did-stop-loading flips isLoadingMainFrame() to false.
          if (hasMainFrameCheck) {
            mainWindow.webContents.once("did-stop-loading", loadHotkey);
          }
        } else {
          loadHotkey();
        }
      });
    }

    this.isInitialized = true;
  }

  async loadSavedHotkeyOrDefault(mainWindow, callback) {
    try {
      // First check file-based storage (environment variable) - more reliable
      let savedHotkey = process.env.DICTATION_KEY || "";

      // Fall back to localStorage if env var is empty
      if (!savedHotkey) {
        try {
          savedHotkey = await mainWindow.webContents.executeJavaScript(`
            localStorage.getItem("dictationKey") || ""
          `);
        } catch (jsErr) {
          debugLogger.log(`[HotkeyManager] executeJavaScript failed: ${jsErr.message}`);
          savedHotkey = "";
        }

        // If we found a hotkey in localStorage but not in env, migrate it to .env file
        if (savedHotkey && savedHotkey.trim() !== "") {
          debugLogger.log(
            `[HotkeyManager] Migrating hotkey "${savedHotkey}" from localStorage to .env`
          );
          await this._persistHotkeyToEnvFile(savedHotkey);
        }
      }

      let savedFailure = null;
      if (savedHotkey && savedHotkey.trim() !== "") {
        const result = this.setupShortcuts(savedHotkey, callback);
        if (result.success) {
          this._notifyStartupRegistration(savedHotkey, result);
          debugLogger.log(`[HotkeyManager] Restored saved hotkey: "${savedHotkey}"`);
          return;
        }
        debugLogger.log(`[HotkeyManager] Saved hotkey "${savedHotkey}" failed to register`);
        savedFailure = result;
      }

      const defaultHotkey = this.getEffectiveDefaultHotkey();
      // The user knows their saved hotkey, not the default, so a replacement is
      // reported against the hotkey they chose.
      const replacedHotkey = savedFailure ? savedHotkey : defaultHotkey;

      if (defaultHotkey === "GLOBE") {
        if (savedFailure) this.notifyHotkeyFailure(savedHotkey, savedFailure);
        this.currentHotkey = "GLOBE";
        debugLogger.log("[HotkeyManager] Using GLOBE key as default on macOS");
        await this._persistHotkeyToEnvFile("GLOBE");
        return;
      }

      const result = this.setupShortcuts(defaultHotkey, callback);
      if (result.success) {
        debugLogger.log(
          `[HotkeyManager] Default hotkey "${defaultHotkey}" registered successfully`
        );
        // The saved hotkey stays saved so the next launch retries it.
        if (savedFailure) {
          this.notifyActiveHotkey(defaultHotkey);
          this.notifyHotkeyFallback(savedHotkey, defaultHotkey);
        }
        return;
      }

      debugLogger.log(
        `[HotkeyManager] Default hotkey "${defaultHotkey}" failed, trying fallbacks...`
      );
      for (const fallback of FALLBACK_HOTKEYS) {
        const fallbackResult = this.setupShortcuts(fallback, callback);
        if (fallbackResult.success) {
          debugLogger.log(`[HotkeyManager] Fallback hotkey "${fallback}" registered successfully`);
          // A fallback found without the Windows listener (blocked this session, or
          // its binary missing as in #2005) isn't saved, so the next launch retries
          // the saved hotkey (e.g. a re-created window after the helper was blocked).
          if (!this._isWindowsKeyListenerUnavailable()) {
            await this._persistHotkeyToEnvFile(fallback);
          }
          this.notifyActiveHotkey(fallback);
          this.notifyHotkeyFallback(replacedHotkey, fallback);
          return;
        }
      }

      debugLogger.log("[HotkeyManager] All hotkey fallbacks failed");
      if (savedFailure) this.notifyHotkeyFailure(savedHotkey, savedFailure);
      this.notifyHotkeyFailure(defaultHotkey, result);
    } catch (err) {
      debugLogger.error("Failed to initialize hotkey", { error: err.message }, "hotkey");
    } finally {
      this.emit("hotkey-loaded", this.currentHotkey);
    }
  }

  async _persistHotkeyToEnvFile(hotkey) {
    process.env.DICTATION_KEY = hotkey;
    try {
      const EnvironmentManager = require("./environment");
      const envManager = new EnvironmentManager();
      await envManager.saveAllKeysToEnvFile();
      debugLogger.log(`[HotkeyManager] Persisted hotkey "${hotkey}" to .env file`);
    } catch (err) {
      debugLogger.warn("[HotkeyManager] Failed to persist hotkey to .env file:", err.message);
    }
  }

  async saveHotkeyToRenderer(hotkey) {
    // Save via EnvironmentManager (writes to .env file + process.env).
    // This is the authoritative backend store, read by getSavedHotkey() on next startup.
    try {
      const EnvironmentManager = require("./environment");
      const envManager = new EnvironmentManager();
      envManager.saveDictationKey(hotkey);
      debugLogger.log(`[HotkeyManager] Persisted hotkey "${hotkey}" to .env file`);
    } catch (err) {
      debugLogger.warn("[HotkeyManager] Failed to save dictation key to env:", err.message);
    }

    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      try {
        this.mainWindow.webContents.send("setting-updated", { key: "dictationKey", value: hotkey });
        debugLogger.log(`[HotkeyManager] Sent dictationKey update to main window`);
        return true;
      } catch (err) {
        debugLogger.error("[HotkeyManager] Failed to send dictationKey update:", err.message);
        return false;
      }
    } else {
      debugLogger.warn("[HotkeyManager] Main window not available for setting sync");
      return false;
    }
  }

  // DE backends bind one accelerator per slot, so startup registers the primary
  // saved hotkey. main.js checks a saved Hold against the same key.
  async getSavedDictationHotkey() {
    return parseHotkeyList(await this.getSavedHotkey())[0] || DEFAULT_HOTKEY;
  }

  async getSavedHotkey() {
    // Read localStorage first (user's preferred hotkey), .env as backup.
    // localStorage keeps the preference even after a temporary fallback,
    // so the app retries the preferred hotkey on each startup and only
    // falls back again if the conflict still exists.
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      try {
        const lsKey = await this.mainWindow.webContents.executeJavaScript(
          `localStorage.getItem("dictationKey") || ""`
        );
        if (lsKey && lsKey.trim() !== "") return lsKey;
      } catch (err) {
        debugLogger.log(
          "[HotkeyManager] Failed to read dictationKey from localStorage:",
          err.message
        );
      }
    }

    try {
      const EnvironmentManager = require("./environment");
      const envManager = new EnvironmentManager();
      const envKey = envManager.getDictationKey();
      if (envKey && envKey.trim() !== "") return envKey;
    } catch (err) {
      debugLogger.log("[HotkeyManager] Failed to read dictationKey from .env:", err.message);
    }

    return DEFAULT_HOTKEY;
  }

  /**
   * Returns the effective default hotkey for the current platform.
   * Where Control+Super doesn't work (X11 modifier-only, GNOME gsettings
   * requires a regular key, Windows without its key listener), returns the
   * first fallback (F8).
   */
  getEffectiveDefaultHotkey() {
    if (process.platform === "darwin") return "GLOBE";
    if (this._isWindowsKeyListenerUnavailable()) return FALLBACK_HOTKEYS[0];
    if (process.platform !== "linux") return DEFAULT_HOTKEY;

    const isX11 = !GnomeShortcutManager.isWayland();

    // Modifier-only combos (e.g. Control+Super) don't work on:
    // - X11: XGrabKey can't capture modifier-only sequences
    // - GNOME (X11/Wayland): gsettings requires a regular key in the combo
    if ((isX11 || GnomeShortcutManager.isGnome()) && isModifierOnlyHotkey(DEFAULT_HOTKEY)) {
      return FALLBACK_HOTKEYS[0];
    }

    return DEFAULT_HOTKEY;
  }

  /**
   * Try fallback hotkeys via a native registration function.
   * @param {string} hotkey - The original hotkey that failed
   * @param {string} backend - Backend name for logging (e.g. "GNOME", "KDE", "Hyprland")
   * @param {(fallback: string) => Promise<boolean>} registerFn - Tries registering a single fallback, returns true on success
   * @returns {Promise<boolean>} true if a fallback was registered
   */
  async tryNativeFallbacks(hotkey, backend, registerFn) {
    debugLogger.log(
      `[HotkeyManager] ${backend} keybinding failed for "${hotkey}", trying fallbacks via ${backend} native...`
    );
    for (const fallback of FALLBACK_HOTKEYS) {
      if (this._findSlotConflict("dictation", fallback)) {
        debugLogger.log(
          `[HotkeyManager] Skipping ${backend} fallback hotkey "${fallback}" (used by another slot)`
        );
        continue;
      }
      const success = await registerFn(fallback);
      if (success) {
        this.currentHotkey = fallback;
        debugLogger.log(
          `[HotkeyManager] ${backend} fallback hotkey "${fallback}" registered successfully`
        );
        // Persist to .env only, not localStorage (preserves user's preferred key for retry on next launch).
        await this._persistHotkeyToEnvFile(fallback);
        this.notifyActiveHotkey(fallback);
        this.notifyHotkeyFallback(hotkey, fallback);
        return true;
      }
    }
    debugLogger.log(`[HotkeyManager] All ${backend} fallback hotkeys failed`);
    return false;
  }

  notifyActiveHotkey(hotkey) {
    for (const win of BrowserWindow.getAllWindows()) {
      if (!win.isDestroyed()) {
        win.webContents.send("dictation-key-active", hotkey);
      }
    }
  }

  // Tell the renderer which hotkeys actually registered and which failed.
  _notifyStartupRegistration(requestedHotkey, result) {
    this.notifyActiveHotkey(result.hotkeys ? result.hotkeys.join(",") : requestedHotkey);
    this.notifyRestoreFailures(requestedHotkey, result);
  }

  // Tell the user which saved hotkeys no longer register, so a slot never goes
  // silently dead at startup.
  notifyRestoreFailures(requestedHotkey, result) {
    if (!result.success) this.notifyHotkeyFailure(requestedHotkey, result);
    for (const failure of result.failures || []) {
      this.notifyHotkeyFailure(failure.hotkey, failure);
    }
  }

  notifyHotkeyFallback(originalHotkey, fallbackHotkey) {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send("hotkey-fallback-used", {
        original: originalHotkey,
        fallback: fallbackHotkey,
      });
    }
  }

  notifyHotkeyFailure(hotkey, result) {
    if (this.mainWindow && !this.mainWindow.isDestroyed()) {
      this.mainWindow.webContents.send("hotkey-registration-failed", {
        hotkey,
        error: result?.error || i18nMain.t("hotkey.errors.registrationFailed", { hotkey }),
        suggestions: result?.suggestions || ["F8", "F9", "Control+Shift+Space"],
      });
    }
  }

  async updateHotkey(hotkeyInput, callback) {
    if (!callback) {
      throw new Error("Callback function is required for shortcut update");
    }

    try {
      const hotkeys = parseHotkeyList(hotkeyInput);
      if (hotkeys.length === 0) {
        return {
          success: false,
          message: i18nMain.t("hotkey.errors.registrationFailed", { hotkey: "" }),
        };
      }
      const hotkeyStr = hotkeys.join(",");
      // DE backends bind one accelerator per slot; extras stay in storage.
      const primary = hotkeys[0];

      const holdFailure = this.activationMode === "push" && this.getHoldFailure(hotkeys);
      if (holdFailure) return { success: false, message: holdFailure.error };

      if (this.isUsingNativeShortcut() && isRightSideModifier(primary)) {
        return {
          success: false,
          message: i18nMain.t("hotkey.errors.rightModifierNeedsListener", { hotkey: primary }),
        };
      }

      for (const hotkey of hotkeys) {
        const conflict = this._findSlotConflict("dictation", hotkey);
        if (conflict) {
          return { success: false, message: conflict.error, reason: conflict.reason };
        }
      }

      if (this.useGnome && this.gnomeManager) {
        debugLogger.log(`[HotkeyManager] Updating GNOME hotkey to "${primary}"`);
        const result = await this.registerGnomeDictationHotkey(primary, callback);
        if (result !== true) {
          return {
            success: false,
            message:
              GNOME_FAILURE_REASONS[result]?.(primary) ||
              i18nMain.t("hotkey.errors.updateFailedCheckFormat", { hotkey: primary }),
          };
        }
        this.currentHotkey = primary;
        this.notifyActiveHotkey(primary);
        const saved = await this.saveHotkeyToRenderer(hotkeyStr);
        if (!saved) {
          debugLogger.warn(
            "[HotkeyManager] GNOME hotkey registered but failed to persist to localStorage"
          );
        }
        return {
          success: true,
          message: i18nMain.t("hotkey.updatedVia", { hotkey: primary, backend: "GNOME" }),
        };
      }

      if (this.useHyprland && this.hyprlandManager) {
        debugLogger.log(`[HotkeyManager] Updating Hyprland hotkey to "${primary}"`);
        const success = await this.hyprlandManager.updateKeybinding(
          primary,
          this.activationMode === "push"
        );
        if (!success) {
          return {
            success: false,
            message: i18nMain.t("hotkey.errors.updateFailedCheckFormat", { hotkey: primary }),
          };
        }
        this.currentHotkey = primary;
        this.notifyActiveHotkey(primary);
        const saved = await this.saveHotkeyToRenderer(hotkeyStr);
        if (!saved) {
          debugLogger.warn(
            "[HotkeyManager] Hyprland hotkey registered but failed to persist to localStorage"
          );
        }
        return {
          success: true,
          message: i18nMain.t("hotkey.updatedVia", { hotkey: primary, backend: "Hyprland" }),
        };
      }

      if (this.useCosmic && this.cosmicManager) {
        debugLogger.log(`[HotkeyManager] Updating COSMIC hotkey to "${primary}"`);
        if (this.activationMode === "push") {
          await this.cosmicManager.unregisterKeybinding("dictation");
        } else {
          const previousHotkey = this.currentHotkey;
          const result = await this.cosmicManager.registerKeybinding(
            primary,
            "dictation",
            callback
          );
          if (result !== true) {
            if (previousHotkey && previousHotkey !== primary) {
              await this.cosmicManager.registerKeybinding(previousHotkey, "dictation", callback);
            }
            return {
              success: false,
              message:
                COSMIC_FAILURE_REASONS[result]?.(primary) ||
                i18nMain.t("hotkey.errors.updateFailedCheckFormat", { hotkey: primary }),
            };
          }
        }
        this.currentHotkey = primary;
        this.notifyActiveHotkey(primary);
        const saved = await this.saveHotkeyToRenderer(hotkeyStr);
        if (!saved) {
          debugLogger.warn(
            "[HotkeyManager] COSMIC hotkey registered but failed to persist to localStorage"
          );
        }
        return {
          success: true,
          message: i18nMain.t("hotkey.updatedVia", { hotkey: primary, backend: "COSMIC" }),
        };
      }

      if (this.useKDE && this.kdeManager) {
        debugLogger.log(`[HotkeyManager] Updating KDE hotkey to "${primary}"`);
        const previousHotkey = this.currentHotkey;
        await this.kdeManager.unregisterKeybinding("dictation");
        const result = await this.kdeManager.registerKeybinding(
          primary,
          "dictation",
          callback,
          this.activationMode === "push"
        );
        if (result !== true) {
          if (previousHotkey) {
            const restored = await this.kdeManager.registerKeybinding(
              previousHotkey,
              "dictation",
              callback,
              this.activationMode === "push"
            );
            if (restored === true) {
              debugLogger.log(`[HotkeyManager] Restored previous KDE hotkey "${previousHotkey}"`);
            }
          }
          const reason =
            KDE_FAILURE_REASONS[result]?.(primary) ||
            i18nMain.t("hotkey.errors.registrationFailed", { hotkey: primary });
          return { success: false, message: reason };
        }
        this.currentHotkey = primary;
        this.notifyActiveHotkey(primary);
        const saved = await this.saveHotkeyToRenderer(hotkeyStr);
        if (!saved) {
          debugLogger.warn(
            "[HotkeyManager] KDE hotkey registered but failed to persist to localStorage"
          );
        }
        return {
          success: true,
          message: i18nMain.t("hotkey.updatedVia", { hotkey: primary, backend: "KDE D-Bus" }),
        };
      }

      const result = this.setupShortcuts(hotkeys, callback, "dictation", { atomic: true });
      if (result.success) {
        this.notifyActiveHotkey(hotkeyStr);
        const saved = await this.saveHotkeyToRenderer(hotkeyStr);
        if (!saved) {
          debugLogger.warn(
            "[HotkeyManager] Hotkey registered but failed to persist to localStorage"
          );
        }
        return { success: true, message: i18nMain.t("hotkey.updated", { hotkey: hotkeyStr }) };
      } else {
        return {
          success: false,
          message: result.error,
          suggestions: result.suggestions,
        };
      }
    } catch (error) {
      debugLogger.error("[HotkeyManager] Failed to update hotkey:", error.message);
      return {
        success: false,
        message: i18nMain.t("hotkey.errors.updateFailed", { error: error.message }),
      };
    }
  }

  getCurrentHotkey() {
    return this.currentHotkey;
  }

  unregisterAll() {
    if (this.gnomeManager) {
      // Unregister every slot that was registered via GNOME
      const gnomeSlots = [...this.gnomeManager.registeredSlots];
      for (const slotName of gnomeSlots) {
        this.gnomeManager.unregisterKeybinding(slotName).catch((err) => {
          debugLogger.warn(
            `[HotkeyManager] Error unregistering GNOME keybinding for slot "${slotName}":`,
            err.message
          );
        });
      }
      void this.gnomeManager.close().catch((err) => {
        debugLogger.warn("[HotkeyManager] Error closing GNOME shortcut manager:", err.message);
      });
      this.gnomeManager = null;
      this.useGnome = false;
    }
    if (this.kdeManager) {
      const kdeSlots = [...this.kdeManager.registeredSlots];
      for (const slotName of kdeSlots) {
        this.kdeManager.unregisterKeybinding(slotName).catch((err) => {
          debugLogger.warn(
            `[HotkeyManager] Error unregistering KDE keybinding for slot "${slotName}":`,
            err.message
          );
        });
      }
      this.kdeManager.close();
      this.kdeManager = null;
      this.useKDE = false;
    }
    if (this.hyprlandManager) {
      this.hyprlandManager.unregisterKeybinding().catch((err) => {
        debugLogger.warn("[HotkeyManager] Error unregistering Hyprland keybinding:", err.message);
      });
      this.hyprlandManager.close();
      this.hyprlandManager = null;
      this.useHyprland = false;
    }
    if (this.cosmicManager) {
      for (const slotName of [...this.cosmicManager.registeredSlots.keys()]) {
        this.cosmicManager.unregisterKeybinding(slotName).catch((err) => {
          debugLogger.warn(
            `[HotkeyManager] Error unregistering COSMIC keybinding for slot "${slotName}":`,
            err.message
          );
        });
      }
      this.cosmicManager.close();
      this.cosmicManager = null;
      this.useCosmic = false;
    }
    if (this.linuxDbusService) {
      this.linuxDbusService.close();
      this.linuxDbusService = null;
    }
    for (const slotName of this.slots.keys()) {
      const slot = this.slots.get(slotName);
      if (slot) {
        slot.hotkeys = [];
        slot.accelerators = [];
      }
    }
    globalShortcut.unregisterAll();
  }

  isUsingGnome() {
    return this.useGnome;
  }

  isUsingHyprland() {
    return this.useHyprland;
  }

  getHyprlandConfigStatus() {
    if (!this.hyprlandManager) return null;
    const status = HyprlandShortcutManager.getHyprlandConfigStatus();
    return { ...status, canWrite: status.canWrite && !this.hyprlandManager.persistencePending };
  }

  isUsingKDE() {
    return this.useKDE;
  }

  isUsingCosmic() {
    return this.useCosmic;
  }

  isUsingNativeShortcut() {
    return this.useGnome || this.useHyprland || this.useKDE || this.useCosmic;
  }

  isHotkeyRegistered(hotkey) {
    return globalShortcut.isRegistered(hotkey);
  }
}

module.exports = HotkeyManager;
module.exports.isGlobeLikeHotkey = isGlobeLikeHotkey;
module.exports.isModifierOnlyHotkey = isModifierOnlyHotkey;
module.exports.isRightSideModifier = isRightSideModifier;
module.exports.isMouseButtonHotkey = isMouseButtonHotkey;
module.exports.isIntlBackslashHotkey = isIntlBackslashHotkey;
