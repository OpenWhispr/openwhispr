const assert = require("node:assert/strict");
const test = require("node:test");
const { installBrowserGlobals } = require("../lib/rendererTestHarness");

const load = () => import("../../src/utils/permissions.ts");

test("markAccessibilitySkipped and clearAccessibilitySkipped manage skipped and notice flags", async (t) => {
  const { storage } = installBrowserGlobals(t);
  const {
    clearAccessibilitySkipped,
    dismissPastePermissionNotice,
    isAccessibilitySkipped,
    isPastePermissionNoticeDismissed,
    markAccessibilitySkipped,
  } = await load();

  assert.equal(isAccessibilitySkipped(), false);
  assert.equal(isPastePermissionNoticeDismissed(), false);

  markAccessibilitySkipped();
  dismissPastePermissionNotice();
  assert.equal(isAccessibilitySkipped(), true);
  assert.equal(isPastePermissionNoticeDismissed(), true);

  clearAccessibilitySkipped();
  assert.equal(isAccessibilitySkipped(), false);
  assert.equal(isPastePermissionNoticeDismissed(), false);
  assert.equal(storage.getItem("accessibilitySkipped"), null);
  assert.equal(storage.getItem("pastePermissionNoticeDismissed"), null);
});

test("markAccessibilitySkipped and clearAccessibilitySkipped tolerate missing window and storage errors", async (t) => {
  const { clearAccessibilitySkipped, markAccessibilitySkipped } = await load();

  const originalWindow = globalThis.window;
  delete globalThis.window;
  t.after(() => {
    if (originalWindow === undefined) delete globalThis.window;
    else globalThis.window = originalWindow;
  });

  assert.doesNotThrow(() => markAccessibilitySkipped());
  assert.doesNotThrow(() => clearAccessibilitySkipped());

  const { storage } = installBrowserGlobals(t);
  storage.setItem = () => {
    throw new Error("SecurityError");
  };
  storage.removeItem = () => {
    throw new Error("SecurityError");
  };

  assert.doesNotThrow(() => markAccessibilitySkipped());
  assert.doesNotThrow(() => clearAccessibilitySkipped());
});

test("reconcileAccessibilitySkippedOnContinue resolves checked and unchecked macOS states", async (t) => {
  const { storage } = installBrowserGlobals(t, {
    initialStorage: {
      accessibilitySkipped: "true",
      pastePermissionNoticeDismissed: "true",
    },
  });
  const { reconcileAccessibilitySkippedOnContinue } = await load();

  // Checked and granted: clears stale skipped + dismissed flags without re-querying.
  let liveChecks = 0;
  await reconcileAccessibilitySkippedOnContinue({
    platform: "darwin",
    accessibilityChecked: true,
    accessibilityPermissionGranted: true,
    checkAccessibilityPermission: async () => {
      liveChecks += 1;
      return false;
    },
  });
  assert.equal(liveChecks, 0);
  assert.equal(storage.getItem("accessibilitySkipped"), null);
  assert.equal(storage.getItem("pastePermissionNoticeDismissed"), null);

  // Unchecked with stale cached true, but live OS check returns false: marks skipped and updates state.
  let updatedState = null;
  await reconcileAccessibilitySkippedOnContinue({
    platform: "darwin",
    accessibilityChecked: false,
    accessibilityPermissionGranted: true,
    checkAccessibilityPermission: async () => {
      liveChecks += 1;
      return false;
    },
    setAccessibilityPermissionGranted: (value) => {
      updatedState = value;
    },
  });
  assert.equal(liveChecks, 1);
  assert.equal(updatedState, false);
  assert.equal(storage.getItem("accessibilitySkipped"), "true");

  // Unchecked with stale cached false, but live OS check returns true: clears skipped and updates state.
  storage.setItem("pastePermissionNoticeDismissed", "true");
  await reconcileAccessibilitySkippedOnContinue({
    platform: "darwin",
    accessibilityChecked: false,
    accessibilityPermissionGranted: false,
    checkAccessibilityPermission: async () => {
      liveChecks += 1;
      return true;
    },
    setAccessibilityPermissionGranted: (value) => {
      updatedState = value;
    },
  });
  assert.equal(liveChecks, 2);
  assert.equal(updatedState, true);
  assert.equal(storage.getItem("accessibilitySkipped"), null);
  assert.equal(storage.getItem("pastePermissionNoticeDismissed"), null);

  // Unchecked when live check throws: falls back to cached permission state.
  await reconcileAccessibilitySkippedOnContinue({
    platform: "darwin",
    accessibilityChecked: false,
    accessibilityPermissionGranted: false,
    checkAccessibilityPermission: async () => {
      throw new Error("IPC unavailable");
    },
  });
  assert.equal(storage.getItem("accessibilitySkipped"), "true");

  // Non-macOS platforms are no-ops and never query or mutate storage.
  for (const platform of ["win32", "linux"]) {
    await reconcileAccessibilitySkippedOnContinue({
      platform,
      accessibilityChecked: false,
      accessibilityPermissionGranted: true,
      checkAccessibilityPermission: async () => {
        assert.fail(`${platform} should not query macOS accessibility`);
      },
    });
    assert.equal(storage.getItem("accessibilitySkipped"), "true");
  }
});
