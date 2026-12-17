const test = require("node:test");
const assert = require("node:assert/strict");
const EventEmitter = require("node:events");
const Module = require("node:module");

const dbusServicePath = require.resolve("../../src/helpers/linuxDbusService");

function withMockDbus(dbusMock, fn) {
  const originalLoad = Module._load;
  Module._load = function patchedLoad(request, parent, isMain) {
    if (request === "@homebridge/dbus-native") return dbusMock;
    return originalLoad.call(this, request, parent, isMain);
  };
  delete require.cache[dbusServicePath];
  const LinuxDbusService = require(dbusServicePath);
  return Promise.resolve()
    .then(() => fn(LinuxDbusService))
    .finally(() => {
      Module._load = originalLoad;
      delete require.cache[dbusServicePath];
    });
}

test("LinuxDbusService exports full control contract and routes all slot & lifecycle methods", async () => {
  let exported = null;
  let ended = false;
  const connection = new EventEmitter();
  connection.end = () => {
    ended = true;
  };

  const dbusMock = {
    sessionBus() {
      return {
        connection,
        requestName(_name, _flags, cb) {
          cb(null, 1);
        },
        exportInterface(methods, objectPath, iface) {
          exported = { methods, objectPath, iface };
        },
      };
    },
  };

  await withMockDbus(dbusMock, async (LinuxDbusService) => {
    const events = [];
    const calls = [];
    let status = "idle";
    const service = new LinuxDbusService();
    service.onHotkeyEvent = (slot, action) => events.push(`${slot}:${action}`);
    service.setSlotCallback("dictation", (_hk, phase) => calls.push(`dictation:${phase ?? "tap"}`));
    service.setSlotCallback("meeting", () => calls.push("meeting"));
    service.setSlotCallback("voiceAgent", () => calls.push("voiceAgent"));
    service.setSlotCallback("translation", () => calls.push("translation"));
    service.setHandlers({
      startDictation: () => {
        status = "recording";
        calls.push("start");
      },
      stopDictation: () => {
        status = "idle";
        calls.push("stop");
      },
      cancelDictation: () => {
        status = "idle";
        calls.push("cancel");
      },
      startMeeting: () => calls.push("start-meeting"),
      stopMeeting: () => calls.push("stop-meeting"),
      toggleMeetingRecording: () => calls.push("toggle-meeting-recording"),
      getStatus: () => status,
    });

    const [first, second] = await Promise.all([service.start(), service.start()]);
    assert.equal(first, true);
    assert.equal(second, true);
    assert.equal(service.isRunning(), true);
    assert.equal(exported.objectPath, "/com/openwhispr/App");
    assert.equal(exported.iface.name, "com.openwhispr.App");
    assert.deepEqual(exported.iface.methods.GetStatus, ["", "s"]);

    exported.methods.Toggle();
    exported.methods.ToggleDictation();
    exported.methods.Start();
    assert.equal(exported.methods.GetStatus(), "recording");
    exported.methods.StopDictation();
    assert.equal(exported.methods.GetStatus(), "idle");
    exported.methods.CancelDictation();
    exported.methods.PttDown();
    exported.methods.PttUp();
    exported.methods.ToggleMeeting();
    exported.methods.StartMeeting();
    exported.methods.StopMeeting();
    exported.methods.ToggleMeetingRecording();
    exported.methods.ToggleVoiceAgent();
    exported.methods.ToggleTranslation();

    assert.deepEqual(calls, [
      "dictation:tap",
      "dictation:tap",
      "start",
      "stop",
      "cancel",
      "dictation:down",
      "dictation:up",
      "meeting",
      "start-meeting",
      "stop-meeting",
      "toggle-meeting-recording",
      "voiceAgent",
      "translation",
    ]);
    assert.ok(events.includes("dictation:press"));
    assert.ok(events.includes("dictation:start"));
    assert.ok(events.includes("dictation:stop"));
    assert.ok(events.includes("dictation:cancel"));

    service.close();
    assert.equal(ended, true);
    assert.equal(service.isRunning(), false);
  });
});

test("LinuxDbusService bounds dead-socket hangs with nameRequestTimeoutMs and cleans up", async () => {
  let ended = false;
  const connection = new EventEmitter();
  connection.end = () => {
    ended = true;
  };

  const hangingDbus = {
    sessionBus() {
      return {
        connection,
        requestName() {
          // Never invokes callback
        },
        exportInterface() {},
      };
    },
  };

  await withMockDbus(hangingDbus, async (LinuxDbusService) => {
    const service = new LinuxDbusService({ nameRequestTimeoutMs: 25 });
    const ok = await service.start();
    assert.equal(ok, false);
    assert.equal(ended, true);
    assert.equal(service.isRunning(), false);
  });
});
