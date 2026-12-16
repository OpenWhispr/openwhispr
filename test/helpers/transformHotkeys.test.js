const test = require("node:test");
const assert = require("node:assert/strict");

const LinuxDbusService = require("../../src/helpers/linuxDbusService");

test("LinuxDbusService builds parameterized RunTransform commands for GNOME/Hyprland and COSMIC", () => {
  assert.equal(
    LinuxDbusService.buildToggleCommand("transform:polish"),
    "dbus-send --session --type=method_call --dest=com.openwhispr.App /com/openwhispr/App com.openwhispr.App.RunTransform string:polish"
  );
  assert.equal(
    LinuxDbusService.buildToggleCommand("transform:custom_1"),
    "dbus-send --session --type=method_call --dest=com.openwhispr.App /com/openwhispr/App com.openwhispr.App.RunTransform string:custom_1"
  );
  const cosmicCmd = LinuxDbusService.buildCosmicToggleCommand("transform:prompt-engineer");
  assert.match(cosmicCmd, /RunTransform string:prompt-engineer/);
  assert.match(cosmicCmd, /busctl --user --expect-reply=no call .* RunTransform s prompt-engineer/);
});

test("LinuxDbusService accepts dynamic transform slot callbacks", () => {
  const service = new LinuxDbusService();
  let called = 0;
  service.setSlotCallback("transform:custom_1", () => {
    called += 1;
  });
  assert.equal(typeof service.callbacks["transform:custom_1"], "function");
  service.callbacks["transform:custom_1"]();
  assert.equal(called, 1);

  service.setSlotCallback("transform:../bad", () => {});
  assert.equal(service.callbacks["transform:../bad"], undefined);
});
