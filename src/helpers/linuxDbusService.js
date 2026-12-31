const debugLogger = require("./debugLogger");
const { isValidTransformId, parseTransformSlot, toTransformSlot } = require("./transformSlots");

const DBUS_SERVICE_NAME = "com.openwhispr.App";
const DBUS_OBJECT_PATH = "/com/openwhispr/App";
const DBUS_INTERFACE = "com.openwhispr.App";
const DEFAULT_NAME_REQUEST_TIMEOUT_MS = 5000;

const SLOT_DBUS_METHOD = Object.freeze({
  dictation: "Toggle",
  meeting: "ToggleMeeting",
  voiceAgent: "ToggleVoiceAgent",
  translation: "ToggleTranslation",
  annotate: "ToggleAnnotate",
});

function buildToggleCommand(slotName = "dictation") {
  const transformId = parseTransformSlot(slotName);
  if (transformId) {
    return `dbus-send --session --type=method_call --dest=${DBUS_SERVICE_NAME} ${DBUS_OBJECT_PATH} ${DBUS_INTERFACE}.RunTransform string:${transformId}`;
  }
  const method = SLOT_DBUS_METHOD[slotName] || "Toggle";
  return `dbus-send --session --type=method_call --dest=${DBUS_SERVICE_NAME} ${DBUS_OBJECT_PATH} ${DBUS_INTERFACE}.${method}`;
}

// cosmic-comp executes Action::Spawn via `/bin/sh -c`, so fall back to systemd's
// `busctl` on distros (Fedora COSMIC, NixOS) where `dbus-tools` isn't preinstalled.
function buildCosmicToggleCommand(slotName = "dictation") {
  const transformId = parseTransformSlot(slotName);
  if (transformId) {
    return `${buildToggleCommand(slotName)} 2>/dev/null || busctl --user --expect-reply=no call ${DBUS_SERVICE_NAME} ${DBUS_OBJECT_PATH} ${DBUS_INTERFACE} RunTransform s ${transformId} 2>/dev/null || true`;
  }
  const method = SLOT_DBUS_METHOD[slotName] || "Toggle";
  return `${buildToggleCommand(slotName)} 2>/dev/null || busctl --user --expect-reply=no call ${DBUS_SERVICE_NAME} ${DBUS_OBJECT_PATH} ${DBUS_INTERFACE} ${method} 2>/dev/null || true`;
}

function getDBus() {
  try {
    return require("@homebridge/dbus-native");
  } catch (err) {
    debugLogger.log?.("[LinuxDbusService] Failed to load dbus-native:", err.message);
    return null;
  }
}

class LinuxDbusService {
  constructor({ nameRequestTimeoutMs = DEFAULT_NAME_REQUEST_TIMEOUT_MS } = {}) {
    this.bus = null;
    this._starting = null;
    this.nameRequestTimeoutMs = nameRequestTimeoutMs;
    this.callbacks = {
      dictation: null,
      meeting: null,
      voiceAgent: null,
      translation: null,
      annotate: null,
    };
    this.defaultCallbacks = {
      dictation: null,
      meeting: null,
      voiceAgent: null,
      translation: null,
      annotate: null,
    };
    this.defaultTransformCallback = null;
    this.handlers = {
      startDictation: null,
      stopDictation: null,
      cancelDictation: null,
      getStatus: null,
    };
    this.onHotkeyEvent = null;
  }

  setSlotCallback(slotName, callback) {
    if (slotName in this.callbacks || parseTransformSlot(slotName)) {
      this.callbacks[slotName] = callback;
    }
  }

  clearSlotCallback(slotName) {
    if (parseTransformSlot(slotName)) {
      delete this.callbacks[slotName];
    } else if (slotName in this.callbacks) {
      this.callbacks[slotName] = null;
    }
  }

  setDefaultSlotCallback(slotName, callback) {
    if (slotName in this.defaultCallbacks || parseTransformSlot(slotName)) {
      this.defaultCallbacks[slotName] = callback;
    }
  }

  setDefaultTransformCallback(callback) {
    this.defaultTransformCallback = callback;
  }

  setHandlers(handlers = {}) {
    Object.assign(this.handlers, handlers);
  }

  isRunning() {
    return this.bus !== null;
  }

  async start() {
    if (this.bus) return true;
    this._starting ??= this._connect().finally(() => {
      this._starting = null;
    });
    return this._starting;
  }

  async _connect() {
    const dbusModule = getDBus();
    if (!dbusModule) return false;

    let bus = null;
    try {
      bus = dbusModule.sessionBus();
      let rejectNameRequest = null;
      bus.connection?.on?.("error", (err) => {
        debugLogger.log?.("[LinuxDbusService] D-Bus connection error:", err.message);
        rejectNameRequest?.(err);
      });

      const nameReply = await new Promise((resolve, reject) => {
        let settled = false;
        const finish = (handler, value) => {
          if (settled) return;
          settled = true;
          clearTimeout(timeoutId);
          rejectNameRequest = null;
          handler(value);
        };
        rejectNameRequest = (err) => finish(reject, err);
        const timeoutId = setTimeout(
          () => rejectNameRequest?.(new Error("D-Bus name request timed out")),
          this.nameRequestTimeoutMs
        );
        timeoutId.unref?.();
        bus.requestName(DBUS_SERVICE_NAME, 0, (err, reply) => {
          if (err) finish(reject, err);
          else finish(resolve, reply);
        });
      });

      // DBUS_REQUEST_NAME_REPLY_PRIMARY_OWNER (1) or ALREADY_OWNER (4)
      if (nameReply !== 1 && nameReply !== 4) {
        throw new Error(`D-Bus name request returned ${nameReply}`);
      }

      const invokeToggle = (slot) => {
        this.onHotkeyEvent?.(slot, "press");
        const cb = this.callbacks[slot] || this.defaultCallbacks[slot];
        if (typeof cb !== "function") return;
        // The Voice Assistant callback also takes Hold's down/up, so a toggle is
        // named: it toggles whatever the shortcut's activation mode.
        if (slot === "voiceAgent") cb(undefined, "toggle");
        else cb();
      };

      // Sent by a compositor binding, the app's own on Hyprland or one the user
      // wrote where no desktop backend binds.
      const invokeVoiceAgentPtt = (phase) => {
        this.onHotkeyEvent?.("voiceAgent", phase);
        const cb = this.callbacks.voiceAgent || this.defaultCallbacks.voiceAgent;
        if (typeof cb === "function") cb(undefined, phase);
      };

      const invokeStart = () => {
        this.onHotkeyEvent?.("dictation", "start");
        if (typeof this.handlers.startDictation === "function") {
          this.handlers.startDictation();
          return;
        }
        if (typeof this.callbacks.dictation === "function") {
          this.callbacks.dictation(undefined, "start");
        }
      };

      const invokeStop = () => {
        this.onHotkeyEvent?.("dictation", "stop");
        if (typeof this.handlers.stopDictation === "function") {
          this.handlers.stopDictation();
          return;
        }
        if (typeof this.callbacks.dictation === "function") {
          this.callbacks.dictation(undefined, "stop");
        }
      };

      const invokeCancel = () => {
        this.onHotkeyEvent?.("dictation", "cancel");
        if (typeof this.handlers.cancelDictation === "function") {
          this.handlers.cancelDictation();
          return;
        }
        if (typeof this.callbacks.dictation === "function") {
          this.callbacks.dictation(undefined, "cancel");
        }
      };

      const exportedMethods = {
        Toggle: () => invokeToggle("dictation"),
        ToggleDictation: () => invokeToggle("dictation"),
        Start: invokeStart,
        StartDictation: invokeStart,
        Stop: invokeStop,
        StopDictation: invokeStop,
        Cancel: invokeCancel,
        CancelDictation: invokeCancel,
        PttDown: () => {
          this.onHotkeyEvent?.("dictation", "down");
          this.callbacks.dictation?.(undefined, "down");
        },
        PttUp: () => {
          this.onHotkeyEvent?.("dictation", "up");
          this.callbacks.dictation?.(undefined, "up");
        },
        VoiceAgentPttDown: () => invokeVoiceAgentPtt("down"),
        VoiceAgentPttUp: () => invokeVoiceAgentPtt("up"),
        ToggleMeeting: () => invokeToggle("meeting"),
        ToggleVoiceAgent: () => invokeToggle("voiceAgent"),
        ToggleTranslation: () => invokeToggle("translation"),
        ToggleAnnotate: () => invokeToggle("annotate"),
        RunTransform: (transformId) => {
          if (!isValidTransformId(transformId)) return;
          const slot = toTransformSlot(transformId);
          this.onHotkeyEvent?.(slot, "press");
          const cb = this.callbacks[slot] || this.defaultCallbacks[slot];
          if (typeof cb === "function") {
            cb();
            return;
          }
          if (typeof this.defaultTransformCallback === "function") {
            this.defaultTransformCallback(transformId);
          }
        },
        GetStatus: () => String(this.handlers.getStatus?.() || "idle"),
      };

      const methodSignatures = Object.fromEntries(
        Object.keys(exportedMethods).map((name) => [
          name,
          name === "GetStatus" ? ["", "s"] : name === "RunTransform" ? ["s", ""] : ["", ""],
        ])
      );

      bus.exportInterface(exportedMethods, DBUS_OBJECT_PATH, {
        name: DBUS_INTERFACE,
        methods: methodSignatures,
      });

      this.bus = bus;
      debugLogger.log?.("[LinuxDbusService] D-Bus service initialized:", DBUS_SERVICE_NAME);
      return true;
    } catch (err) {
      debugLogger.log?.("[LinuxDbusService] Failed to initialize D-Bus service:", err.message);
      if (bus) {
        try {
          bus.connection?.end?.();
        } catch {}
      }
      this.bus = null;
      return false;
    }
  }

  close() {
    if (!this.bus) return;
    const bus = this.bus;
    this.bus = null;
    try {
      bus.connection?.end?.();
    } catch {}
  }
}

module.exports = LinuxDbusService;
module.exports.DBUS_SERVICE_NAME = DBUS_SERVICE_NAME;
module.exports.DBUS_OBJECT_PATH = DBUS_OBJECT_PATH;
module.exports.DBUS_INTERFACE = DBUS_INTERFACE;
module.exports.SLOT_DBUS_METHOD = SLOT_DBUS_METHOD;
module.exports.buildToggleCommand = buildToggleCommand;
module.exports.buildCosmicToggleCommand = buildCosmicToggleCommand;
