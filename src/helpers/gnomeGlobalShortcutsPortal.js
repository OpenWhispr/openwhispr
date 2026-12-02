const crypto = require("crypto");
const GnomePortalHold = require("./gnomePortalHold");
const debugLogger = require("./debugLogger");
const { i18nMain } = require("./i18nMain");

const PORTAL_SERVICE = "org.freedesktop.portal.Desktop";
const PORTAL_PATH = "/org/freedesktop/portal/desktop";
const GLOBAL_SHORTCUTS_INTERFACE = "org.freedesktop.portal.GlobalShortcuts";
const REQUEST_INTERFACE = "org.freedesktop.portal.Request";
const SESSION_INTERFACE = "org.freedesktop.portal.Session";
const REGISTRY_INTERFACE = "org.freedesktop.host.portal.Registry";
const APP_ID = "open-whispr";
const DBUS_CALL_TIMEOUT_MS = 5000;
const PORTAL_REQUEST_TIMEOUT_MS = 120000;

let dbus = null;

function getDBus() {
  if (dbus) return dbus;
  try {
    dbus = require("@homebridge/dbus-native");
    return dbus;
  } catch (err) {
    debugLogger.log("[GnomeGlobalShortcutsPortal] Failed to load dbus-native:", err.message);
    return null;
  }
}

function vardict(entries = []) {
  return entries.map(([key, signature, value]) => [key, [signature, value]]);
}

function readVariant(value) {
  return Array.isArray(value?.[1]) ? value[1][0] : undefined;
}

function readDict(value) {
  return new Map((value || []).map(([key, variant]) => [key, readVariant(variant)]));
}

function triggerDescription(shortcuts, shortcutId) {
  const binding = shortcuts.find(([id]) => id === shortcutId);
  return readDict(binding?.[1]).get("trigger_description");
}

class GnomeGlobalShortcutsPortal {
  constructor({
    callTimeoutMs = DBUS_CALL_TIMEOUT_MS,
    requestTimeoutMs = PORTAL_REQUEST_TIMEOUT_MS,
  } = {}) {
    this.bus = null;
    this.sessionHandle = null;
    this.callback = null;
    this.available = false;
    this.activationListener = null;
    this.deactivationListener = null;
    this.callTimeoutMs = callTimeoutMs;
    this.requestTimeoutMs = requestTimeoutMs;
    this.watchPhysicalReleases = false;
    this.hold = null;
    this.boundTrigger = null;
    this.shortcutsChangedListener = null;
  }

  async init() {
    if (this.bus) return this.available;

    const dbusModule = getDBus();
    if (!dbusModule) return false;

    try {
      this.bus = dbusModule.sessionBus();
      this.bus.connection.on("error", (err) => {
        debugLogger.log("[GnomeGlobalShortcutsPortal] D-Bus connection error:", err.message);
      });
      await this._invokeDbus({ member: "GetId" });
      if (!process.env.FLATPAK_ID) {
        await this._invoke({
          destination: PORTAL_SERVICE,
          path: PORTAL_PATH,
          interface: REGISTRY_INTERFACE,
          member: "Register",
          signature: "sa{sv}",
          body: [APP_ID, vardict()],
        });
      }
      const version = await this._invoke({
        destination: PORTAL_SERVICE,
        path: PORTAL_PATH,
        interface: "org.freedesktop.DBus.Properties",
        member: "Get",
        signature: "ss",
        body: [GLOBAL_SHORTCUTS_INTERFACE, "version"],
      });
      this.available = Number(readVariant(version)) >= 1;
      if (!this.available) await this.close();
      return this.available;
    } catch (err) {
      debugLogger.log(
        "[GnomeGlobalShortcutsPortal] Global Shortcuts portal unavailable:",
        err.message
      );
      await this.close();
      return false;
    }
  }

  isAvailable() {
    return this.available;
  }

  async registerKeybinding(preferredTrigger, callback) {
    if (!(await this.init())) return false;

    await this.unregisterKeybinding();
    this.callback = callback;

    try {
      if (this.watchPhysicalReleases && preferredTrigger.includes("+")) {
        this.hold = GnomePortalHold.watch(preferredTrigger, callback);
      }
      const sessionToken = this._newToken();
      const createRequestToken = this._newToken();
      const session = await this._request(
        "CreateSession",
        "a{sv}",
        [
          vardict([
            ["handle_token", "s", createRequestToken],
            ["session_handle_token", "s", sessionToken],
          ]),
        ],
        createRequestToken
      );
      this.sessionHandle = readDict(session).get("session_handle");
      if (!this.sessionHandle) throw new Error("Portal did not return a session handle");

      await this._listenForShortcutEvents();
      const bindRequestToken = this._newToken();
      const result = await this._request(
        "BindShortcuts",
        "oa(sa{sv})sa{sv}",
        [
          this.sessionHandle,
          [
            [
              "dictation",
              vardict([
                ["description", "s", i18nMain.t("onboarding.activation.holdDescription")],
                ["preferred_trigger", "s", preferredTrigger],
              ]),
            ],
          ],
          "",
          vardict([["handle_token", "s", bindRequestToken]]),
        ],
        bindRequestToken
      );
      const shortcuts = readDict(result).get("shortcuts") || [];
      if (!shortcuts.some(([id]) => id === "dictation")) {
        throw new Error("Portal did not bind the dictation shortcut");
      }
      if (this.hold) this.boundTrigger = triggerDescription(shortcuts, "dictation");

      debugLogger.log("[GnomeGlobalShortcutsPortal] Dictation shortcut registered");
      return true;
    } catch (err) {
      debugLogger.log(
        "[GnomeGlobalShortcutsPortal] Failed to register dictation shortcut:",
        err.message
      );
      await this.unregisterKeybinding();
      return false;
    }
  }

  async unregisterKeybinding() {
    this._removeShortcutListeners();
    this.hold?.stop();
    this.hold = null;
    this.boundTrigger = null;
    this.callback = null;
    if (!this.sessionHandle || !this.bus) return;

    const sessionHandle = this.sessionHandle;
    this.sessionHandle = null;
    try {
      await this._invoke({
        destination: PORTAL_SERVICE,
        path: sessionHandle,
        interface: SESSION_INTERFACE,
        member: "Close",
      });
    } catch (err) {
      debugLogger.log("[GnomeGlobalShortcutsPortal] Failed to close session:", err.message);
    }
  }

  async close() {
    await this.unregisterKeybinding();
    const bus = this.bus;
    this.bus = null;
    this.available = false;
    bus?.connection.end();
  }

  async _listenForShortcutEvents() {
    const bus = this.bus;
    const activationSignal = this.bus.mangle(PORTAL_PATH, GLOBAL_SHORTCUTS_INTERFACE, "Activated");
    const deactivationSignal = this.bus.mangle(
      PORTAL_PATH,
      GLOBAL_SHORTCUTS_INTERFACE,
      "Deactivated"
    );
    this.activationListener = ([sessionHandle, shortcutId]) => {
      if (sessionHandle === this.sessionHandle && shortcutId === "dictation") {
        this.callback?.(undefined, "down");
      }
    };
    this.deactivationListener = ([sessionHandle, shortcutId]) => {
      if (sessionHandle === this.sessionHandle && shortcutId === "dictation") {
        this.callback?.(undefined, "up");
      }
    };
    const hold = this.hold;
    if (hold) {
      const holdListener = (phase, fallback) => (args) => {
        if (this.hold !== hold) return fallback(args);
        const [session, id, timestamp] = args;
        if (session === this.sessionHandle && id === "dictation") hold[phase](timestamp);
      };
      this.activationListener = holdListener("activated", this.activationListener);
      this.deactivationListener = holdListener("deactivated", this.deactivationListener);
    }
    bus.signals.on(activationSignal, this.activationListener);
    bus.signals.on(deactivationSignal, this.deactivationListener);
    if (this.hold) {
      this.shortcutsChangedListener = ([session, shortcuts]) => {
        if (session !== this.sessionHandle || this.boundTrigger === null) return;
        // GNOME can change the approved trigger without starting a new session.
        // Compare the opaque descriptions; their localized text is not a keymap.
        if (this.boundTrigger && this.boundTrigger === triggerDescription(shortcuts, "dictation"))
          return;
        this.hold?.stop();
        this.hold = null;
      };
      bus.signals.on(
        bus.mangle(PORTAL_PATH, GLOBAL_SHORTCUTS_INTERFACE, "ShortcutsChanged"),
        this.shortcutsChangedListener
      );
    }
    try {
      await Promise.all([
        this._addMatch(this._shortcutMatch("Activated")),
        this._addMatch(this._shortcutMatch("Deactivated")),
        hold &&
          this._addMatch(this._shortcutMatch("ShortcutsChanged")).catch(() => {
            if (this.hold === hold) {
              hold.stop();
              this.hold = null;
            }
          }),
      ]);
    } catch (err) {
      this._removeShortcutListeners();
      throw err;
    }
  }

  _removeShortcutListeners() {
    if (!this.bus) return;
    if (this.shortcutsChangedListener) {
      this.bus.signals.removeListener(
        this.bus.mangle(PORTAL_PATH, GLOBAL_SHORTCUTS_INTERFACE, "ShortcutsChanged"),
        this.shortcutsChangedListener
      );
      this.shortcutsChangedListener = null;
      this.bus.removeMatch(this._shortcutMatch("ShortcutsChanged"), () => {});
    }
    if (this.activationListener) {
      this.bus.signals.removeListener(
        this.bus.mangle(PORTAL_PATH, GLOBAL_SHORTCUTS_INTERFACE, "Activated"),
        this.activationListener
      );
      this.activationListener = null;
      this.bus.removeMatch(this._shortcutMatch("Activated"), () => {});
    }
    if (this.deactivationListener) {
      this.bus.signals.removeListener(
        this.bus.mangle(PORTAL_PATH, GLOBAL_SHORTCUTS_INTERFACE, "Deactivated"),
        this.deactivationListener
      );
      this.deactivationListener = null;
      this.bus.removeMatch(this._shortcutMatch("Deactivated"), () => {});
    }
  }

  async _request(member, signature, body, token) {
    const bus = this.bus;
    const requestPath = this._requestPath(token);
    const signal = bus.mangle(requestPath, REQUEST_INTERFACE, "Response");
    const match = `type='signal',sender='${PORTAL_SERVICE}',path='${requestPath}',interface='${REQUEST_INTERFACE}',member='Response'`;
    await this._addMatch(match);

    return new Promise((resolve, reject) => {
      let settled = false;
      let timeoutId;
      const cleanup = () => {
        clearTimeout(timeoutId);
        bus.signals.removeListener(signal, onResponse);
        try {
          bus.removeMatch(match, () => undefined);
        } catch {}
      };
      const finish = (err, result) => {
        if (settled) return;
        settled = true;
        cleanup();
        if (err) reject(err);
        else resolve(result);
      };
      const onResponse = ([response, results]) => {
        if (response === 0) finish(null, results);
        else finish(new Error(`Portal request was rejected (${response})`));
      };
      bus.signals.once(signal, onResponse);
      timeoutId = setTimeout(
        () => finish(new Error(`Portal request "${member}" timed out`)),
        this.requestTimeoutMs
      );
      timeoutId.unref?.();
      bus.invoke(
        {
          destination: PORTAL_SERVICE,
          path: PORTAL_PATH,
          interface: GLOBAL_SHORTCUTS_INTERFACE,
          member,
          signature,
          body,
        },
        (err) => {
          if (!err) return;
          finish(err);
        }
      );
    });
  }

  _invoke(message) {
    return this._callWithTimeout(message.member, (callback) => this.bus.invoke(message, callback));
  }

  _invokeDbus(message) {
    return this._callWithTimeout(message.member, (callback) =>
      this.bus.invokeDbus(message, callback)
    );
  }

  _addMatch(match) {
    return this._callWithTimeout("AddMatch", (callback) => this.bus.addMatch(match, callback));
  }

  _callWithTimeout(member, invoke) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const finish = (err, result) => {
        if (settled) return;
        settled = true;
        clearTimeout(timeoutId);
        if (err) reject(err);
        else resolve(result);
      };
      const timeoutId = setTimeout(
        () => finish(new Error(`D-Bus call "${member}" timed out`)),
        this.callTimeoutMs
      );
      timeoutId.unref?.();
      try {
        invoke(finish);
      } catch (err) {
        finish(err);
      }
    });
  }

  _newToken() {
    return `openwhispr_${crypto.randomUUID().replace(/-/g, "_")}`;
  }

  _requestPath(token) {
    const sender = this.bus.name.slice(1).replace(/\./g, "_");
    return `/org/freedesktop/portal/desktop/request/${sender}/${token}`;
  }

  _shortcutMatch(member) {
    return `type='signal',sender='${PORTAL_SERVICE}',interface='${GLOBAL_SHORTCUTS_INTERFACE}',member='${member}'`;
  }
}

module.exports = GnomeGlobalShortcutsPortal;
