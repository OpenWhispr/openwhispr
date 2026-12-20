const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");

const modulePath = require.resolve("../../src/helpers/meetingCaptureApps");

function loadWithProcessLists(lists) {
  delete require.cache[modulePath];
  const fetches = [];
  const originalLoad = Module._load;
  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === "./processListCache") {
      return {
        getProcesses: async () => {
          fetches.push("fetch");
          return lists.shift() ?? [];
        },
        invalidate: () => fetches.push("invalidate"),
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    return { ...require(modulePath), fetches };
  } finally {
    Module._load = originalLoad;
  }
}

test("a macOS helper process is named after the app bundle it lives in", () => {
  const { captureAppFromProcess } = loadWithProcessLists([]);
  assert.deepEqual(
    captureAppFromProcess({
      name: "Orca Helper",
      path: "/Applications/Orca.app/Contents/Frameworks/Orca Helper.app/Contents/MacOS/Orca Helper",
    }),
    { id: "orca", name: "Orca" }
  );
  // ps-list gives up on a path with this many spaces: no `path`, the whole path as `name`.
  assert.deepEqual(
    captureAppFromProcess({
      name: "/Applications/Google Chrome.app/Contents/Frameworks/Google Chrome Framework.framework/Versions/131.0.6778.86/Helpers/Google Chrome Helper.app/Contents/MacOS/Google Chrome Helper",
      path: "",
    }),
    { id: "google chrome", name: "Google Chrome" }
  );
  assert.deepEqual(captureAppFromProcess({ name: "sox", path: "/opt/homebrew/bin/sox" }), {
    id: "sox",
    name: "sox",
  });
});

test("a capture missing from the cached process list is looked up in a fresh one", async () => {
  const { resolveCaptureApps, fetches } = loadWithProcessLists([
    [{ pid: 1, name: "other" }],
    [
      { pid: 1, name: "other" },
      { pid: 42, name: "orca" },
    ],
  ]);
  const apps = await resolveCaptureApps([42]);
  assert.deepEqual(fetches, ["fetch", "invalidate", "fetch"]);
  assert.deepEqual([...apps], [[42, { id: "orca", name: "orca" }]]);
});

test("a pid of 0 is never named", async () => {
  const { resolveCaptureApps, fetches } = loadWithProcessLists([
    [
      { pid: 0, name: "kernel_task" },
      { pid: 42, name: "orca" },
    ],
  ]);
  assert.deepEqual([...(await resolveCaptureApps([0]))], []);
  assert.deepEqual(fetches, [], "pid 0 alone needs no process listing");
  const apps = await resolveCaptureApps([0, 42]);
  assert.deepEqual([...apps.keys()], [42]);
});

test("browsers and calling apps can't be ignored, since their next capture may be a meeting", () => {
  const { isIgnorableCaptureApp } = loadWithProcessLists([]);
  for (const id of [
    "google chrome",
    "chrome.exe",
    "msedge.exe",
    "firefox",
    "safari",
    "arc",
    "brave browser",
    "com.apple.webkit.gpu",
    "zoom.us",
    "cpthost.exe",
    "microsoft teams",
    "ms-teams.exe",
    "ms-teams_modulehost.exe",
    "webexmeetingsapp.exe",
    "facetime",
    "avconferenced",
    "slack",
    "discord.exe",
  ]) {
    assert.equal(isIgnorableCaptureApp({ id }), false, id);
  }
  for (const id of ["orca", "orca.exe", "wispr flow", "superwhisper", "pacat", "sox"]) {
    assert.equal(isIgnorableCaptureApp({ id }), true, id);
  }
});
