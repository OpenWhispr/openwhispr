const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const modulePath = require.resolve("../../src/helpers/onboardingState");
const originalLoad = Module._load;

function loadOnboardingState(t, userData) {
  delete require.cache[modulePath];
  Module._load = function loadWithStubs(request, parent, isMain) {
    if (parent?.filename === modulePath) {
      if (request === "electron") {
        return { app: { getPath: () => userData } };
      }
      if (request === "./debugLogger") return new Proxy({}, { get: () => () => {} });
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  t.after(() => {
    Module._load = originalLoad;
    delete require.cache[modulePath];
  });
  return require(modulePath);
}

test("fresh install reports onboarding incomplete", (t) => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-onboarding-state-"));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  const state = loadOnboardingState(t, userData);

  assert.deepEqual(state.getOnboardingState(), { completed: false, authSkipped: false });

  // Having only a DB (created on startup before onboarding finishes) is not enough.
  fs.writeFileSync(path.join(userData, "transcriptions.db"), "");
  assert.deepEqual(state.getOnboardingState(), { completed: false, authSkipped: false });
});

test("markOnboardingCompleted persists and clearOnboardingCompleted removes the disk marker", (t) => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-onboarding-state-"));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  const state = loadOnboardingState(t, userData);

  assert.equal(state.markOnboardingCompleted({ authSkipped: true }), true);
  assert.deepEqual(state.getOnboardingState(), { completed: true, authSkipped: true });

  assert.equal(state.markOnboardingCompleted({ authSkipped: false }), true);
  assert.deepEqual(state.getOnboardingState(), { completed: true, authSkipped: false });

  state.clearOnboardingCompleted();
  assert.deepEqual(state.getOnboardingState(), { completed: false, authSkipped: false });
});

test("legacy existing installs with DB and .env are recognized without a sentinel file", (t) => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-onboarding-legacy-"));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  const state = loadOnboardingState(t, userData);

  fs.writeFileSync(path.join(userData, "transcriptions.db"), "");
  fs.writeFileSync(path.join(userData, ".env"), "DICTATION_KEY=GLOBE\n");
  assert.deepEqual(state.getOnboardingState(), { completed: true, authSkipped: true });

  fs.writeFileSync(path.join(userData, "auth-token.bin"), Buffer.from([1, 2, 3]));
  assert.deepEqual(state.getOnboardingState(), { completed: true, authSkipped: false });
});
