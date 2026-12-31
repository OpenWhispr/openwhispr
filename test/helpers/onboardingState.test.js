const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const modulePath = require.resolve("../../src/helpers/onboardingState");
const originalLoad = Module._load;

function createInstall(t) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-onboarding-state-"));
  delete require.cache[modulePath];
  Module._load = function loadWithStubs(request, parent, isMain) {
    if (parent?.filename === modulePath) {
      if (request === "electron") return { app: { getPath: () => userData } };
      if (request === "./debugLogger") return new Proxy({}, { get: () => () => {} });
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  t.after(() => {
    Module._load = originalLoad;
    delete require.cache[modulePath];
    fs.rmSync(userData, { recursive: true, force: true });
  });
  const file = (name) => path.join(userData, name);
  return { state: require(modulePath), file, userData };
}

const NOT_COMPLETED = { completed: false, authSkipped: false };

test("a first launch's own files don't count as a finished onboarding", (t) => {
  const { state, file } = createInstall(t);
  assert.deepEqual(state.getOnboardingState(), NOT_COMPLETED);

  // The database opens before any window, and registering the default hotkey
  // writes .env, both while the user is still looking at the first step.
  fs.writeFileSync(file("transcriptions.db"), "");
  fs.writeFileSync(file(".env"), "DICTATION_KEY=GLOBE\n");
  assert.deepEqual(state.getOnboardingState(), NOT_COMPLETED);
});

test("the completion marker keeps whether sign-in was skipped", (t) => {
  const { state, userData } = createInstall(t);

  state.markOnboardingCompleted({ authSkipped: true });
  assert.deepEqual(state.getOnboardingState(), { completed: true, authSkipped: true });
  state.markOnboardingCompleted({ authSkipped: false });
  assert.deepEqual(state.getOnboardingState(), { completed: true, authSkipped: false });
  assert.deepEqual(fs.readdirSync(userData), [".onboarding-completed"]);
});

test("a damaged completion marker still counts, and the next route repairs it", (t) => {
  const { state, file } = createInstall(t);
  fs.writeFileSync(file(".onboarding-completed"), "");
  assert.deepEqual(state.getOnboardingState(), { completed: true, authSkipped: false });

  state.markOnboardingCompleted({ authSkipped: true });
  assert.deepEqual(state.getOnboardingState(), { completed: true, authSkipped: true });
});

test("an onboarding finished by an older build is recognized", (t) => {
  const { state, file } = createInstall(t);
  fs.writeFileSync(file(".bundle-migrated"), "");
  assert.deepEqual(state.getOnboardingState(), { completed: true, authSkipped: false });
});

test("the file read for older builds is the one finishing onboarding writes", (t) => {
  const { state, userData } = createInstall(t);
  const detectorPath = require.resolve("../../src/helpers/postMigrationDetector");
  const loadStubbed = Module._load;
  delete require.cache[detectorPath];
  Module._load = function loadWithStubs(request, parent, isMain) {
    if (parent?.filename === detectorPath) {
      if (request === "electron") return { app: { getPath: () => userData } };
      if (request === "./debugLogger") return new Proxy({}, { get: () => () => {} });
    }
    return loadStubbed.call(this, request, parent, isMain);
  };
  t.after(() => delete require.cache[detectorPath]);

  require(detectorPath).markBundleMigrated();
  assert.equal(state.getOnboardingState().completed, true);
});

test("clearing forgets both the marker and the older build's file", (t) => {
  const { state, file, userData } = createInstall(t);
  state.markOnboardingCompleted({ authSkipped: true });
  fs.writeFileSync(file(".onboarding-completed.tmp"), "");
  fs.writeFileSync(file(".bundle-migrated"), "");

  state.clearOnboardingCompleted();
  assert.deepEqual(state.getOnboardingState(), NOT_COMPLETED);
  assert.deepEqual(fs.readdirSync(userData), []);
  state.clearOnboardingCompleted();
});

test("a marker that can't be saved doesn't get in the user's way", (t) => {
  const { state, userData } = createInstall(t);
  fs.rmSync(userData, { recursive: true });
  state.markOnboardingCompleted({ authSkipped: true });
  assert.deepEqual(state.getOnboardingState(), NOT_COMPLETED);
});
