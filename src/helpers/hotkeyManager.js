const EventEmitter = require("events");
const { globalShortcut, BrowserWindow } = require("electron");
const debugLogger = require("./debugLogger");
const { i18nMain } = require("./i18nMain");
const { parseHotkeyList } = require("./hotkeyList");
const { createHotkeyRepeatGate } = require("./hotkeyRepeatGate");

// Delay to ensure localStorage is accessible after window load
const HOTKEY_REGISTRATION_DELAY_MS = 1000;

// Fallback hotkeys tried when primary hotkey registration fails on startup
const FALLBACK_HOTKEYS = ["F8", "F9", "Control+Shift+Space"];

// Default hotkey for dictation if no saved value exists
const DEFAULT_HOTKEY = "Control+Super";

// Settings titles that name each slot in a conflict message, as the renderer does.
const SLOT_LABEL_KEYS = {
  dictation: "settingsPage.general.hotkey.title",
  voiceAgent: "settingsPage.general.voiceAgentHotkey.title",
  translation: "settingsPage.general.translationHotkey.title",
  meeting: "settingsPage.general.meetingHotkey.title",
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
    const defaultDictation = "GLOBE";
    this.slots.set("dictation", { hotkeys: [defaultDictation], callback: null, accelerators: [] });
    this.isInitialized = false;
    this.isListeningMode = false;
    // Completion of dictation startup, including any backend/globalShortcut fallback.
    // Consumers must not use this to delay the windows or the saved-Hold check.
    this.registrationReady = Promise.resolve();
    this._exclusiveQueue = Promise.resolve();
  }

  runExclusive(fn) {
    const next = (this._exclusiveQueue || Promise.resolve()).then(fn, fn);
    this._exclusiveQueue = next.catch(() => {});
    return next;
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

    return {
      reason: "registration_failed",
      message: i18nMain.t("hotkey.errors.registrationFailed", { hotkey }),
      suggestions: this.getSuggestions(hotkey),
    };
  }

  getSuggestions(failedHotkey) {
    const isCompound = failedHotkey.includes("+");
    let suggestions = isCompound ? [...SUGGESTED_HOTKEYS.compound] : [...SUGGESTED_HOTKEYS.single];

    if (isCompound) {
      suggestions = ["Control+Alt", "Alt+Command", "Command+Shift+Space"];
    } else {
    }

    const listenerUnavailable = false;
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
    const result = this.setupShortcuts(hotkeys, callback, slotName, options);
    if (result.success) {
      const slot = this._ensureSlot(slotName);
      slot.callback = callback;
      this.slots.set(slotName, slot);
    }
    return result;
  }

  unregisterSlot(slotName) {
    const slot = this.slots.get(slotName);
    if (!slot || !(slot.hotkeys?.length || slot.accelerators?.length)) return;

    // Release what was actually registered; native-listener entries are null.
    for (const accel of slot.accelerators || []) {
      if (!accel) continue;
      try {
        globalShortcut.unregister(accel);
      } catch {
        // already unregistered
      }
    }
    slot.hotkeys = [];
    slot.accelerators = [];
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
    // Only dictation can hold; every other slot toggles.
    const activationMode =
      slots.includes("dictation") && this.activationMode === "push" ? "push" : "tap";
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
      const nativeListenerLogs = false;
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

  _getHotkeyHoldFailure(hotkey) {
    if (hotkey && lacksMacReleaseSignal(hotkey)) {
      return { hotkey, error: i18nMain.t("hotkey.errors.holdNeedsReleaseKey", { hotkey }) };
    }
    return null;
  }

  getHoldFailure(hotkeys = this.getSlotHotkeys("dictation")) {
    return this._getHotkeyHoldFailure(parseHotkeyList(hotkeys)[0] ?? this.currentHotkey);
  }

  supportsPushToTalk(hotkey = this.currentHotkey) {
    return !this._getHotkeyHoldFailure(hotkey);
  }

  getPushToTalkUnavailableReason(hotkey = this.currentHotkey) {
    return this._getHotkeyHoldFailure(hotkey)?.error ?? i18nMain.t("windows.pttUnavailable");
  }

  // Returns the dictation shortcut that works in Tap, or null if none does.
  async setActivationMode(mode) {
    const nextMode = mode === "push" ? "push" : "tap";
    if (this.activationMode === nextMode) return true;

    const holdFailure = nextMode === "push" && this.getHoldFailure();
    if (holdFailure) {
      if (holdFailure.hotkey) this.notifyHotkeyFailure(holdFailure.hotkey, holdFailure);
      return false;
    }

    this.activationMode = nextMode;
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

  _registerSingleHotkey(hotkey, callback, slotName = "dictation") {
    try {
      if (isMouseButtonHotkey(hotkey)) {
        debugLogger.log(
          `[HotkeyManager] Mouse button "${hotkey}" set - using macOS native listener`
        );
        return { success: true, hotkey, accelerator: null };
      }

      if (isGlobeLikeHotkey(hotkey)) {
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
        debugLogger.log(
          `[HotkeyManager] Right-side modifier "${hotkey}" set - using native listener`
        );
        return { success: true, hotkey, accelerator: null };
      }

      const accelerator = normalizeToAccelerator(hotkey);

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
    for (const [otherSlotName, otherSlot] of this.slots) {
      if (otherSlotName === slotName) continue;
      const otherHotkeys = otherSlot.hotkeys || [];
      const otherAccelerators = otherSlot.accelerators || [];
      const match =
        otherHotkeys.includes(hotkey) || (accelerator && otherAccelerators.includes(accelerator));
      if (match) {
        debugLogger.warn(
          `[HotkeyManager] Hotkey "${hotkey}" conflicts with slot "${otherSlotName}"`
        );
        return {
          success: false,
          error: i18nMain.t("hotkey.errors.slotConflict", {
            slot: SLOT_LABEL_KEYS[otherSlotName]
              ? i18nMain.t(SLOT_LABEL_KEYS[otherSlotName])
              : otherSlotName,
            defaultValue: `This hotkey is already used for ${otherSlotName}`,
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

  async initializeHotkey(mainWindow, callback) {
    if (!mainWindow || !callback) {
      throw new Error("mainWindow and callback are required");
    }

    this.mainWindow = mainWindow;
    this.hotkeyCallback = callback;
    this.registrationReady = Promise.resolve();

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
          {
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
    return "GLOBE";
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
      throw new Error("Callback function is required for hotkey update");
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

      const holdFailure = this.activationMode === "push" && this.getHoldFailure(hotkeys);
      if (holdFailure) return { success: false, message: holdFailure.error };

      for (const hotkey of hotkeys) {
        const conflict = this._findSlotConflict("dictation", hotkey);
        if (conflict) {
          return { success: false, message: conflict.error, reason: conflict.reason };
        }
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
    for (const slotName of this.slots.keys()) {
      const slot = this.slots.get(slotName);
      if (slot) {
        slot.hotkeys = [];
        slot.accelerators = [];
      }
    }
    globalShortcut.unregisterAll();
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
