const assert = require("node:assert/strict");
const test = require("node:test");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");

function load({ platform = "darwin", binary = "/bin/macos-window-bounds", execFile } = {}) {
  const calls = [];
  const resolves = [];
  const module = { exports: {} };
  vm.runInNewContext(
    fs.readFileSync(path.join(__dirname, "../../src/helpers/settingsWindowState.js"), "utf8"),
    {
      module,
      exports: module.exports,
      process: { platform, pid: 4242 },
      require: (name) => {
        if (name === "child_process")
          return {
            execFile: (command, args, options, callback) => {
              calls.push({ command, args, options });
              execFile(callback);
            },
          };
        if (name === "./binaryResolver")
          return {
            resolveBundledBinary: () => {
              resolves.push(binary);
              return binary;
            },
          };
        return require(name);
      },
    }
  );
  return { ...module.exports, calls, resolves };
}

const succeed = (stdout) => (callback) => callback(null, stdout, "");
const report = (value) => succeed(JSON.stringify(value));

test("reads the System Settings window bounds", async () => {
  const { readSettingsWindowState } = load({
    execFile: report({ settings: { x: 232, y: 232, width: 723, height: 804 }, authPrompt: false }),
  });

  const state = await readSettingsWindowState();

  assert.deepEqual({ ...state.settings }, { x: 232, y: 232, width: 723, height: 804 });
  assert.equal(state.authPrompt, false);
});

test("unreadable output is reported as unknown, not as a closed window", async () => {
  // A parse failure must not read as "settings closed", which would close the
  // overlay out from under the user.
  const { readSettingsWindowState } = load({ execFile: succeed("not json\n") });

  assert.equal(await readSettingsWindowState(), null);
});

test("a helper that cannot run is unknown rather than closed", async () => {
  const { readSettingsWindowState } = load({
    execFile: (callback) => callback(Object.assign(new Error("boom"), { code: 1 }), "", ""),
  });

  assert.equal(await readSettingsWindowState(), null);
});

test("never blocks the guide: the helper runs under a timeout", async () => {
  const { readSettingsWindowState, calls } = load({
    execFile: report({ settings: null, authPrompt: false }),
  });

  await readSettingsWindowState();

  assert.ok(calls[0].options.timeout > 0);
});

test("is macOS only, and never spawns anything elsewhere", async () => {
  const { readSettingsWindowState, calls } = load({
    platform: "win32",
    execFile: report({ settings: null, authPrompt: false }),
  });

  assert.equal(await readSettingsWindowState(), null);
  assert.equal(calls.length, 0);
});

test("reports nothing when the helper binary is missing from the bundle", async () => {
  const { readSettingsWindowState, calls } = load({
    binary: null,
    execFile: report({ settings: null, authPrompt: false }),
  });

  assert.equal(await readSettingsWindowState(), null);
  assert.equal(calls.length, 0);
});

test("hands the helper the app's own pid so it can tell self from other apps", async () => {
  // Window owner names are localized ("Systemeinstellungen" on a German Mac), so
  // the helper classifies by process instead; it needs to know which one we are.
  const { readSettingsWindowState, calls } = load({
    execFile: report({ settings: null, authPrompt: false, frontmost: "self" }),
  });

  await readSettingsWindowState();

  // The args array is built inside the vm context, so compare contents only.
  assert.deepEqual([...calls[0].args], ["4242"]);
});

test("resolves the helper binary once, not on every poll", async () => {
  // The resolver logs each lookup; at two polls a second that is 120 log lines
  // a minute for the whole time the overlay is open.
  const { readSettingsWindowState, resolves } = load({
    execFile: report({ settings: null, authPrompt: false }),
  });

  await readSettingsWindowState();
  await readSettingsWindowState();

  assert.equal(resolves.length, 1);
});

test("reports whether the helper is available so the guide can fall back up front", () => {
  assert.equal(load({ execFile: report({}) }).isSettingsWindowStateAvailable(), true);
  assert.equal(
    load({ binary: null, execFile: report({}) }).isSettingsWindowStateAvailable(),
    false
  );
  assert.equal(
    load({ platform: "win32", execFile: report({}) }).isSettingsWindowStateAvailable(),
    false
  );
});

test("post-event preflight is quiet and only accepts an explicit grant from the helper", async () => {
  const granted = load({ execFile: succeed("POST_EVENT_ALLOWED\n") });
  assert.equal(await granted.queryPostEventAccess(false), true);
  assert.deepEqual([...granted.calls[0].args], ["--check-post-event-access"]);

  const denied = load({ execFile: succeed("") });
  assert.equal(await denied.queryPostEventAccess(true), false);
  assert.deepEqual([...denied.calls[0].args], ["--request-post-event-access"]);

  const olderHelper = load({ execFile: report({ settings: null }) });
  assert.equal(await olderHelper.queryPostEventAccess(false), false);
});

test("a post-event helper that cannot answer reports unknown, not denied", async () => {
  const timedOut = load({
    execFile: (callback) => callback(new Error("timed out"), "POST_EVENT_ALLOWED\n", ""),
  });
  assert.equal(await timedOut.queryPostEventAccess(false), null);
  assert.ok(timedOut.calls[0].options.timeout < 1000);

  const missing = load({ binary: null, execFile: succeed("POST_EVENT_ALLOWED\n") });
  assert.equal(await missing.queryPostEventAccess(true), null);
  assert.equal(missing.calls.length, 0);
});

test("app-control preflight distinguishes global and per-app grants and passes remembered targets", async () => {
  const scoped = load({
    execFile: succeed("POST_EVENT_ALLOWED_SCOPED com.microsoft.Word com.apple.Safari\n"),
  });
  const scopedResult = await scoped.queryAppControlAccess({
    request: false,
    targetBundleIds: ["com.microsoft.Word", "com.microsoft.Word", "", "com.apple.TextEdit"],
  });
  assert.deepEqual(
    { scope: scopedResult.scope, authorizedBundleIds: [...scopedResult.authorizedBundleIds] },
    { scope: "per-app", authorizedBundleIds: ["com.microsoft.Word", "com.apple.Safari"] }
  );
  assert.deepEqual(
    [...scoped.calls[0].args],
    [
      "--check-post-event-access",
      "--target",
      "com.microsoft.Word",
      "--target",
      "com.apple.TextEdit",
    ]
  );
  assert.equal(await scoped.queryPostEventAccess(false), true);

  const globalGrant = load({ execFile: succeed("POST_EVENT_ALLOWED\n") });
  const globalResult = await globalGrant.queryAppControlAccess({ request: false });
  assert.deepEqual(
    { scope: globalResult.scope, authorizedBundleIds: [...globalResult.authorizedBundleIds] },
    { scope: "global", authorizedBundleIds: [] }
  );

  const denied = load({ execFile: succeed("") });
  const deniedResult = await denied.queryAppControlAccess({
    request: true,
    targetBundleIds: ["com.apple.Safari"],
  });
  assert.deepEqual(
    { scope: deniedResult.scope, authorizedBundleIds: [...deniedResult.authorizedBundleIds] },
    { scope: "none", authorizedBundleIds: [] }
  );
  // Request mode never forwards --target flags.
  assert.deepEqual([...denied.calls[0].args], ["--request-post-event-access"]);
});
