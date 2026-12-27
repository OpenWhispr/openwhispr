const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");
const { readSource } = require("./harness/sourceText");

const sandbox = require("../../src/helpers/windowsSandboxStartup");
const { SANDBOX_REPAIRED_FLAG, HIDDEN_LAUNCH_FLAG } = require("../../src/helpers/autoStartPolicy");

// #2555: on Windows, Chromium's sandboxed processes can die before the first
// window loads, and startup failed with a bare ERR_FAILED (-2). The installer
// now grants the sandbox read access to the install folder, and a failed launch
// explains itself and can apply the same grant.

const ROOT = path.resolve(__dirname, "../..");
const ENV = {
  SystemRoot: "C:\\Windows",
  USERPROFILE: "C:\\Users\\Ada",
  LOCALAPPDATA: "C:\\Users\\Ada\\AppData\\Local",
  APPDATA: "C:\\Users\\Ada\\AppData\\Roaming",
  ProgramFiles: "C:\\Program Files",
  "ProgramFiles(x86)": "C:\\Program Files (x86)",
  ProgramW6432: "C:\\Program Files",
};
const INSTALL_DIR = "C:\\Users\\Ada\\AppData\\Local\\Programs\\OpenWhispr";
// What Electron's loadFile() rejects with when loading stops before the page
// ever committed (the issue's message, path and all).
function loadError(errno = -2) {
  const error = new Error(
    `ERR_FAILED (${errno}) loading 'file:///${INSTALL_DIR}\\resources\\app.asar\\src\\dist\\index.html'`
  );
  error.errno = errno;
  error.code = errno === -2 ? "ERR_FAILED" : "ERR_FILE_NOT_FOUND";
  error.startupStage = sandbox.MAIN_WINDOW_LOAD_STAGE;
  return error;
}
const GPU_CRASH = { type: "GPU", reason: "crashed", exitCode: -2147483645 };
const RENDERER_CRASH = { type: "Renderer", reason: "crashed", exitCode: -2147483645 };

// Renders keys with their options so a test can see what reached the dialog.
const t = (key, options) => (options ? `${key} ${JSON.stringify(options)}` : key);

test("the recorder keeps how each process ended and skips clean exits", () => {
  const recorded = [];
  const recorder = sandbox.createProcessExitRecorder({ onRecord: (exit) => recorded.push(exit) });
  recorder.record({ ...GPU_CRASH, extra: "dropped" });
  recorder.record({ type: "Utility", reason: "clean-exit", exitCode: 0 });
  recorder.record({
    type: "Utility",
    reason: "crashed",
    exitCode: -1073741819,
    name: "Network Service",
    serviceName: "network.mojom.NetworkService",
  });

  assert.deepEqual(recorder.list(), [
    GPU_CRASH,
    {
      type: "Utility",
      reason: "crashed",
      exitCode: -1073741819,
      name: "Network Service",
      serviceName: "network.mojom.NetworkService",
    },
  ]);
  assert.equal(recorded.length, 2);
});

test("the recorder stops at its limit and after close", () => {
  const recorder = sandbox.createProcessExitRecorder();
  for (let i = 0; i < sandbox.MAX_RECORDED_EXITS + 5; i += 1) recorder.record(GPU_CRASH);
  assert.equal(recorder.list().length, sandbox.MAX_RECORDED_EXITS);

  const closed = sandbox.createProcessExitRecorder();
  closed.close();
  closed.record(GPU_CRASH);
  assert.deepEqual(closed.list(), []);
});

test("a throwing onRecord doesn't stop recording", () => {
  const recorder = sandbox.createProcessExitRecorder({
    onRecord: () => {
      throw new Error("log unwritable");
    },
  });
  assert.doesNotThrow(() => recorder.record(GPU_CRASH));
  assert.equal(recorder.list().length, 1);
});

test("waiting for the renderer ends early once its exit arrives, else at the timeout", async () => {
  const recorder = sandbox.createProcessExitRecorder();
  const started = Date.now();
  const waiting = recorder.waitForRenderer(5_000);
  setTimeout(() => recorder.record(RENDERER_CRASH), 10);
  await waiting;
  assert.ok(Date.now() - started < 2_000, "the renderer's exit ends the wait");

  const again = Date.now();
  await recorder.waitForRenderer(5_000);
  assert.ok(Date.now() - again < 100, "an exit already recorded ends the wait at once");

  const quiet = sandbox.createProcessExitRecorder();
  const quietStart = Date.now();
  await quiet.waitForRenderer(30);
  assert.ok(Date.now() - quietStart >= 25, "nothing arrives: the timeout ends it");
});

test("process exits read as Windows reports them", () => {
  assert.deepEqual(sandbox.describeProcessExit(GPU_CRASH), {
    process: "GPU",
    reason: "crashed",
    exitCode: "0x80000003",
  });
  assert.deepEqual(
    sandbox.describeProcessExit({
      type: "Utility",
      reason: "crashed",
      exitCode: -1073741819,
      name: "Network Service",
    }),
    { process: "Utility (Network Service)", reason: "crashed", exitCode: "0xC0000005" }
  );
  assert.deepEqual(sandbox.describeProcessExit({ type: "Renderer", reason: "oom", exitCode: 1 }), {
    process: "Renderer",
    reason: "oom",
    exitCode: "1",
  });
  assert.deepEqual(sandbox.describeProcessExit({ type: "GPU", name: "GPU" }), {
    process: "GPU",
    reason: "unknown",
    exitCode: "?",
  });
});

test("a failed first load on Windows is a sandbox failure, with or without exits", () => {
  assert.deepEqual(
    sandbox.classifyStartupFailure({ platform: "win32", error: loadError(), exits: [] }),
    { exits: [] }
  );
  assert.deepEqual(
    sandbox.classifyStartupFailure({ platform: "win32", error: loadError(), exits: [GPU_CRASH] }),
    { exits: [GPU_CRASH] }
  );
  for (const errno of [-3, -6]) {
    assert.equal(
      sandbox.classifyStartupFailure({
        platform: "win32",
        error: loadError(errno),
        exits: [GPU_CRASH],
      }),
      null
    );
  }
});

test("only a GPU or renderer breakpoint offers permission repair", () => {
  const options = { t, error: loadError(), canRepair: true };
  for (const exits of [
    [],
    [{ ...GPU_CRASH, type: "Utility" }],
    [{ ...RENDERER_CRASH, reason: "oom" }],
    [{ ...GPU_CRASH, exitCode: 1 }],
  ]) {
    const dialog = sandbox.buildSandboxFailureDialog({ ...options, exits });
    assert.deepEqual(dialog.actions, ["help", "quit"]);
    assert.equal(dialog.options.message, "startup.error.title");
    assert.doesNotMatch(dialog.options.detail, /cause|repairHint|reinstallHint/);
  }
  for (const exit of [GPU_CRASH, { ...RENDERER_CRASH, exitCode: 0x80000003 }]) {
    assert.equal(
      sandbox.buildSandboxFailureDialog({ ...options, exits: [exit] }).actions[0],
      "repair"
    );
  }
});

test("other failures keep the generic startup error", () => {
  for (const platform of ["darwin", "linux"]) {
    assert.equal(
      sandbox.classifyStartupFailure({ platform, error: loadError(), exits: [GPU_CRASH] }),
      null
    );
  }
  const otherStep = loadError();
  delete otherStep.startupStage;
  assert.equal(
    sandbox.classifyStartupFailure({ platform: "win32", error: otherStep, exits: [GPU_CRASH] }),
    null
  );
  // windowManager's own "HTML file not found" check carries no errno.
  const missingFile = Object.assign(new Error("HTML file not found: C:\\x\\index.html"), {
    startupStage: sandbox.MAIN_WINDOW_LOAD_STAGE,
  });
  assert.equal(
    sandbox.classifyStartupFailure({ platform: "win32", error: missingFile, exits: [GPU_CRASH] }),
    null
  );
  assert.equal(
    sandbox.classifyStartupFailure({ platform: "win32", error: null, exits: [GPU_CRASH] }),
    null
  );
});

test("Smart App Control blocks are told apart from the folder's permissions", () => {
  assert.equal(sandbox.hasCodeIntegrityExit([GPU_CRASH]), false);
  assert.equal(
    sandbox.hasCodeIntegrityExit([{ type: "GPU", reason: "integrity-failure", exitCode: 1 }]),
    true
  );
  // 0xC0E90002, as Electron reports it.
  assert.equal(
    sandbox.hasCodeIntegrityExit([{ type: "GPU", reason: "crashed", exitCode: -1058471934 }]),
    true
  );
});

test("Program Files installs aren't offered the repair", () => {
  assert.equal(sandbox.isUnderProgramFiles("C:\\Program Files\\OpenWhispr", ENV), true);
  assert.equal(sandbox.isUnderProgramFiles("c:\\program files\\OpenWhispr\\", ENV), true);
  assert.equal(sandbox.isUnderProgramFiles("C:\\Program Files (x86)\\OpenWhispr", ENV), true);
  assert.equal(sandbox.isUnderProgramFiles(INSTALL_DIR, ENV), false);
  assert.equal(sandbox.isUnderProgramFiles("C:\\Program Files Extra\\OpenWhispr", ENV), false);
  assert.equal(sandbox.isUnderProgramFiles("C:\\Program Files\\OpenWhispr", {}), false);
});

test("user folders are shown as their variables", () => {
  assert.equal(
    sandbox.redactUserPaths(`loading 'file:///${INSTALL_DIR}\\resources\\app.asar'`, ENV),
    "loading 'file:///%LOCALAPPDATA%\\Programs\\OpenWhispr\\resources\\app.asar'"
  );
  assert.equal(
    sandbox.redactUserPaths(
      "C:/Users/Ada/AppData/Roaming/OpenWhispr/logs/startup-failure.log",
      ENV
    ),
    "%APPDATA%/OpenWhispr/logs/startup-failure.log"
  );
  assert.equal(sandbox.redactUserPaths("c:\\users\\ada\\Desktop", ENV), "%USERPROFILE%\\Desktop");
  // Another user whose name starts the same is left alone.
  assert.equal(sandbox.redactUserPaths("C:\\Users\\Adam\\x", ENV), "C:\\Users\\Adam\\x");
});

test("a name Chromium percent-encodes in a file URL is hidden too", () => {
  const env = {
    USERPROFILE: "C:\\Users\\Ada Lovelace",
    LOCALAPPDATA: "C:\\Users\\Ada Lovelace\\AppData\\Local",
  };
  assert.equal(
    sandbox.redactUserPaths(
      "ERR_FILE_NOT_FOUND (-6) loading 'file:///C:/Users/Ada%20Lovelace/AppData/Local/Programs/OpenWhispr/index.html'",
      env
    ),
    "ERR_FILE_NOT_FOUND (-6) loading 'file:///%LOCALAPPDATA%/Programs/OpenWhispr/index.html'"
  );
  assert.equal(
    sandbox.redactUserPaths("file:///c:/users/%d0%be%d0%bb%d0%b5%d0%b3/Desktop", {
      USERPROFILE: "C:\\Users\\олег",
    }),
    "file:///%USERPROFILE%/Desktop"
  );
});

test("the dialog explains the failure, lists the processes and offers the repair", () => {
  const { options, actions } = sandbox.buildSandboxFailureDialog({
    t,
    error: loadError(),
    exits: [GPU_CRASH, RENDERER_CRASH],
    logPath: "C:\\Users\\Ada\\AppData\\Roaming\\OpenWhispr\\logs\\startup-failure.log",
    canRepair: true,
    env: ENV,
  });

  assert.deepEqual(actions, ["repair", "help", "quit"]);
  assert.deepEqual(options.buttons, [
    "startup.sandboxError.buttons.repair",
    "startup.sandboxError.buttons.help",
    "startup.sandboxError.buttons.quit",
  ]);
  assert.equal(options.type, "error");
  assert.equal(options.title, "startup.sandboxError.title");
  assert.equal(options.message, "startup.sandboxError.message");
  assert.equal(options.defaultId, 0);
  assert.equal(options.cancelId, 2, "Esc and the close box quit, never repair");
  assert.equal(options.noLink, true);
  assert.match(options.detail, /startup\.sandboxError\.cause startup\.sandboxError\.repairHint/);
  assert.match(options.detail, /startup\.sandboxError\.processes\n/);
  assert.match(options.detail, /"process":"GPU","reason":"crashed","exitCode":"0x80000003"/);
  assert.match(options.detail, /"process":"Renderer"/);
  assert.match(options.detail, /ERR_FAILED \(-2\) loading 'file:\/\/\/%LOCALAPPDATA%\\\\Programs/);
  assert.match(options.detail, /"path":"%APPDATA%\\\\OpenWhispr\\\\logs\\\\startup-failure\.log"/);
  assert.doesNotMatch(options.detail, /Ada/);
});

test("without the repair, the dialog says what else helps", () => {
  const base = { t, error: loadError(), exits: [], logPath: null, env: ENV };

  const unrepairable = sandbox.buildSandboxFailureDialog({
    ...base,
    exits: [GPU_CRASH],
    canRepair: false,
  });
  assert.deepEqual(unrepairable.actions, ["help", "quit"]);
  assert.equal(unrepairable.options.cancelId, 1);
  assert.match(
    unrepairable.options.detail,
    /startup\.sandboxError\.cause startup\.sandboxError\.reinstallHint/
  );
  assert.match(unrepairable.options.detail, /startup\.sandboxError\.processes/);
  assert.doesNotMatch(unrepairable.options.detail, /logPath/);

  // Program Files already grants the permission, so neither the folder nor a
  // reinstall is offered as the cause or the fix.
  const programFiles = sandbox.buildSandboxFailureDialog({
    ...base,
    canRepair: false,
    programFiles: true,
  });
  assert.deepEqual(programFiles.actions, ["help", "quit"]);
  assert.match(programFiles.options.detail, /^startup\.sandboxError\.programFilesHint\n\n/);
  assert.doesNotMatch(programFiles.options.detail, /cause|reinstallHint|repairHint/);

  // Smart App Control is the more specific explanation, wherever it's installed.
  const blockedInProgramFiles = sandbox.buildSandboxFailureDialog({
    ...base,
    canRepair: false,
    programFiles: true,
    codeIntegrity: true,
  });
  assert.match(blockedInProgramFiles.options.detail, /^startup\.sandboxError\.codeIntegrityHint/);
  assert.doesNotMatch(blockedInProgramFiles.options.detail, /programFilesHint/);

  const repaired = sandbox.buildSandboxFailureDialog({
    ...base,
    canRepair: false,
    afterRepair: true,
  });
  assert.equal(repaired.options.message, "startup.sandboxError.afterRepair.message");
  assert.match(repaired.options.detail, /startup\.sandboxError\.afterRepair\.detail/);
  assert.doesNotMatch(repaired.options.detail, /cause|codeIntegrityHint/);

  // A repair can't fix what Smart App Control blocks, so the hint stays.
  const blockedAfterRepair = sandbox.buildSandboxFailureDialog({
    ...base,
    canRepair: false,
    afterRepair: true,
    codeIntegrity: true,
  });
  assert.match(
    blockedAfterRepair.options.detail,
    /afterRepair\.detail startup\.sandboxError\.codeIntegrityHint/
  );

  const blocked = sandbox.buildSandboxFailureDialog({
    ...base,
    canRepair: false,
    codeIntegrity: true,
  });
  assert.match(blocked.options.detail, /startup\.sandboxError\.codeIntegrityHint/);
  assert.doesNotMatch(blocked.options.detail, /reinstallHint|cause/);
});

test("a failed repair shows the command to run and why it failed", () => {
  const command = sandbox.manualRepairCommand("%LOCALAPPDATA%\\Programs\\OpenWhispr");
  assert.equal(
    command,
    'icacls "%LOCALAPPDATA%\\Programs\\OpenWhispr" /grant "*S-1-15-2-2:(OI)(CI)(RX)"'
  );
  const { options, actions } = sandbox.buildRepairFailedDialog({
    t,
    command,
    reason: sandbox.describeRepairFailure(t, { kind: "accessDenied", exitCode: 5 }),
  });
  assert.deepEqual(actions, ["copy", "help", "quit"]);
  assert.equal(options.cancelId, 2);
  assert.equal(options.noLink, true);
  assert.equal(options.message, "startup.sandboxError.repairFailed.message");
  assert.ok(options.detail.includes(`startup.sandboxError.repairFailed.detail\n\n${command}`));
  assert.match(options.detail, /repairFailed\.reinstall/);
  assert.match(
    options.detail,
    /repairFailed\.reason \{"reason":"startup\.sandboxError\.repairFailed\.reasons\.accessDenied"\}/
  );
});

test("each kind of repair failure is put in the user's language", () => {
  const reasons = "startup.sandboxError.repairFailed.reasons";
  assert.equal(sandbox.describeRepairFailure(t, { kind: "timedOut" }), `${reasons}.timedOut`);
  assert.equal(
    sandbox.describeRepairFailure(t, { kind: "couldNotRun", code: "ENOENT" }),
    `${reasons}.couldNotRun {"code":"ENOENT"}`
  );
  assert.equal(
    sandbox.describeRepairFailure(t, { kind: "exitCode", exitCode: 1332 }),
    `${reasons}.exitCode {"exitCode":1332}`
  );
  assert.equal(sandbox.describeRepairFailure(t, undefined), null);
  // No reason line when nothing is known.
  const { options } = sandbox.buildRepairFailedDialog({ t, command: "icacls", reason: null });
  assert.doesNotMatch(options.detail, /repairFailed\.reason /);
});

test("the repair runs System32's icacls with the installer's grant", () => {
  assert.equal(sandbox.icaclsPath(ENV), "C:\\Windows\\System32\\icacls.exe");
  assert.equal(sandbox.icaclsPath({ SystemRoot: "D:\\WINNT" }), "D:\\WINNT\\System32\\icacls.exe");
  assert.equal(sandbox.icaclsPath({}), "C:\\Windows\\System32\\icacls.exe");
  assert.deepEqual(sandbox.icaclsGrantArgs(INSTALL_DIR), [
    INSTALL_DIR,
    "/grant",
    "*S-1-15-2-2:(OI)(CI)(RX)",
    "/Q",
  ]);

  const calls = [];
  const result = sandbox.repairInstallFolderPermissions({
    installDir: INSTALL_DIR,
    env: ENV,
    execFileSyncImpl: (file, args, options) => calls.push({ file, args, options }),
  });
  assert.deepEqual(result, { ok: true });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, "C:\\Windows\\System32\\icacls.exe");
  assert.deepEqual(calls[0].args, sandbox.icaclsGrantArgs(INSTALL_DIR));
  assert.equal(calls[0].options.timeout, sandbox.ICACLS_TIMEOUT_MS);
  assert.equal(calls[0].options.windowsHide, true);
  // Piped icacls output is in the console's OEM code page, not UTF-8.
  assert.equal(calls[0].options.encoding, undefined);
});

test("a repair that fails says why, without the user's name", () => {
  const failWith = (error) =>
    sandbox.repairInstallFolderPermissions({
      installDir: INSTALL_DIR,
      env: ENV,
      execFileSyncImpl: () => {
        throw error;
      },
    });

  const icaclsError = (status, stderr) =>
    Object.assign(new Error("Command failed"), {
      status,
      stdout: Buffer.alloc(0),
      stderr: Buffer.from(stderr, "latin1"),
    });

  assert.deepEqual(
    failWith(
      icaclsError(
        5,
        `${INSTALL_DIR}: Access is denied.\r\nSuccessfully processed 0 files; Failed processing 1 files\r\n`
      )
    ),
    {
      ok: false,
      failure: { kind: "accessDenied", exitCode: 5 },
      reason: "exit code 5: Access is denied.",
    }
  );
  // German Windows in CP850: "C:\Users\Jörg\…: Zugriff verweigert." The
  // folder is cut off at its ": ", so the name never reaches the log.
  assert.deepEqual(
    failWith(
      icaclsError(
        5,
        "C:\\Users\\J\x94rg\\AppData\\Local\\Programs\\OpenWhispr: Zugriff verweigert."
      )
    ),
    {
      ok: false,
      failure: { kind: "accessDenied", exitCode: 5 },
      reason: "exit code 5: Zugriff verweigert.",
    }
  );
  // French "Accès refusé." in CP850 can't be read back, so only the code is kept.
  assert.deepEqual(failWith(icaclsError(5, `${INSTALL_DIR}: Acc\x8as refus\x82.`)), {
    ok: false,
    failure: { kind: "accessDenied", exitCode: 5 },
    reason: "exit code 5",
  });
  assert.deepEqual(failWith(icaclsError(1332, "")), {
    ok: false,
    failure: { kind: "exitCode", exitCode: 1332 },
    reason: "exit code 1332",
  });
  assert.deepEqual(
    failWith(Object.assign(new Error("spawnSync icacls ETIMEDOUT"), { code: "ETIMEDOUT" })),
    { ok: false, failure: { kind: "timedOut" }, reason: "timed out" }
  );
  assert.deepEqual(
    failWith(Object.assign(new Error("spawnSync icacls ENOENT"), { code: "ENOENT" })),
    {
      ok: false,
      failure: { kind: "couldNotRun", code: "ENOENT" },
      reason: "could not run icacls (ENOENT)",
    }
  );
  assert.deepEqual(failWith(new Error("boom")), {
    ok: false,
    failure: { kind: "couldNotRun", code: "unknown" },
    reason: "could not run icacls (unknown)",
  });
});

test("the relaunch after a repair carries its flag once and drops the launch's own", () => {
  assert.deepEqual(
    sandbox.relaunchArgsAfterRepair({
      argv: [
        "OpenWhispr.exe",
        HIDDEN_LAUNCH_FLAG,
        "openwhispr://auth/callback?code=x",
        SANDBOX_REPAIRED_FLAG,
        "--log-level=debug",
      ],
      protocol: "openwhispr",
    }),
    ["--log-level=debug", SANDBOX_REPAIRED_FLAG]
  );
});

function scriptedFlow(responses, overrides = {}) {
  const shown = [];
  const effects = [];
  const outcome = sandbox.runSandboxFailureFlow({
    t,
    error: loadError(),
    exits: [GPU_CRASH],
    logPath: null,
    canRepair: true,
    installDir: INSTALL_DIR,
    env: ENV,
    showMessageBoxSync: (options) => {
      shown.push(options);
      return responses.shift();
    },
    openHelp: () => effects.push("help"),
    writeClipboard: (text) => effects.push(["copy", text]),
    repair: () => {
      effects.push("repair");
      return { ok: true };
    },
    onRepairResult: (result) => effects.push(["result", result]),
    ...overrides,
  });
  return { outcome, shown, effects };
}

test("Get help keeps the dialog up, and a working repair relaunches", () => {
  const { outcome, shown, effects } = scriptedFlow([1, 0]);
  assert.equal(outcome, "relaunch");
  assert.equal(shown.length, 2);
  assert.deepEqual(effects, ["help", "repair", ["result", { ok: true }]]);
});

test("a failed repair offers the command, and Quit quits", () => {
  const failed = {
    ok: false,
    failure: { kind: "accessDenied", exitCode: 5 },
    reason: "exit code 5: Access is denied.",
  };
  const { outcome, shown, effects } = scriptedFlow([0, 0, 2], { repair: () => failed });
  assert.equal(outcome, "quit");
  assert.equal(shown.length, 3);
  assert.equal(shown[1].message, "startup.sandboxError.repairFailed.message");
  // The dialog hides the user's name; the copied command is the real path, so
  // it also runs in PowerShell, which doesn't expand %LOCALAPPDATA%.
  assert.match(shown[1].detail, /icacls "%LOCALAPPDATA%\\Programs\\OpenWhispr"/);
  assert.match(shown[1].detail, /repairFailed\.reasons\.accessDenied/);
  assert.deepEqual(effects, [
    ["result", failed],
    ["copy", `icacls "${INSTALL_DIR}" /grant "*S-1-15-2-2:(OI)(CI)(RX)"`],
  ]);
});

test("Esc, an unexpected answer or a throwing repair never relaunches", () => {
  assert.equal(scriptedFlow([2]).outcome, "quit");
  assert.equal(scriptedFlow([-1]).outcome, "quit");
  assert.equal(scriptedFlow([99]).outcome, "quit");

  const throwing = scriptedFlow([0, 2], {
    repair: () => {
      throw new Error("spawn failed");
    },
  });
  assert.equal(throwing.outcome, "quit");
  assert.equal(throwing.shown[1].message, "startup.sandboxError.repairFailed.message");
});

test("help and copy failures don't break the dialog", () => {
  const { outcome, shown } = scriptedFlow([1, 2], {
    openHelp: () => Promise.reject(new Error("no browser")),
  });
  assert.equal(outcome, "quit");
  assert.equal(shown.length, 2);

  const copy = scriptedFlow([0, 0, 2], {
    repair: () => ({ ok: false, reason: "x" }),
    writeClipboard: () => {
      throw new Error("clipboard busy");
    },
  });
  assert.equal(copy.outcome, "quit");
});

test("without the repair the flow only offers help and quit", () => {
  const { outcome, shown, effects } = scriptedFlow([0, 1], { canRepair: false });
  assert.equal(outcome, "quit");
  assert.deepEqual(shown[0].buttons, [
    "startup.sandboxError.buttons.help",
    "startup.sandboxError.buttons.quit",
  ]);
  assert.deepEqual(effects, ["help"]);

  const programFiles = scriptedFlow([1], { canRepair: false, programFiles: true });
  assert.equal(programFiles.outcome, "quit");
  assert.match(programFiles.shown[0].detail, /^startup\.sandboxError\.programFilesHint/);
});

test("the help link points at the troubleshooting section", () => {
  const anchor = new URL(sandbox.SANDBOX_HELP_URL).hash.slice(1);
  const slugs = fs
    .readFileSync(path.join(ROOT, "TROUBLESHOOTING.md"), "utf8")
    .split("\n")
    .filter((line) => /^#{2,4} /.test(line))
    .map((line) =>
      line
        .replace(/^#+ /, "")
        .trim()
        .toLowerCase()
        .replace(/[^\w\s-]/g, "")
        .replace(/\s/g, "-")
    );
  assert.ok(slugs.includes(anchor), `TROUBLESHOOTING.md has no heading for #${anchor}`);
});

test("the installer adds the same grant on every install and update", () => {
  const nsh = fs.readFileSync(path.join(ROOT, "resources/nsis/installer.nsh"), "utf8");
  const define = nsh.match(/^!define OW_RESTRICTED_APP_PACKAGES_GRANT "([^"]+)"$/m);
  assert.ok(define, "installer.nsh defines the grant");
  assert.equal(define[1], sandbox.RESTRICTED_APP_PACKAGES_GRANT);

  const customInstall = nsh.slice(
    nsh.indexOf("!macro customInstall"),
    nsh.indexOf("!macroend", nsh.indexOf("!macro customInstall"))
  );
  assert.match(
    customInstall,
    /nsExec::ExecToLog '"\$SYSDIR\\icacls\.exe" "\$INSTDIR" \/grant "\$\{OW_RESTRICTED_APP_PACKAGES_GRANT\}" \/Q'/
  );
  // An update deletes and recreates $INSTDIR, so the grant can't wait for a
  // fresh install.
  assert.doesNotMatch(customInstall, /isUpdated/);
});

test("startup never falls back to running without the sandbox", () => {
  for (const file of [
    "src/helpers/windowsSandboxStartup.js",
    "main.js",
    "resources/nsis/installer.nsh",
  ]) {
    const source = fs.readFileSync(path.join(ROOT, file), "utf8");
    // Covers the switches written whole ("--no-sandbox") and a feature name
    // passed to appendSwitch("disable-features", …) on its own.
    assert.doesNotMatch(source, /no-sandbox|disable-gpu-sandbox|RendererAppContainer/, file);
  }
});

test(
  "icacls grants ALL RESTRICTED APPLICATION PACKAGES read access that files inherit",
  { skip: process.platform !== "win32" },
  (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-sandbox-acl-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = path.join(dir, "index.html");
    fs.writeFileSync(file, "<!doctype html>");

    assert.deepEqual(
      sandbox.repairInstallFolderPermissions({ installDir: dir, execFileSyncImpl: execFileSync }),
      { ok: true }
    );

    // .NET rather than Get-Acl: under PowerShell 7, as CI's steps run, the
    // powershell.exe started here can't autoload Microsoft.PowerShell.Security.
    const inspectAcl = `
$ErrorActionPreference = 'Stop'
$sid = [System.Security.Principal.SecurityIdentifier]
$target = [System.Security.Principal.SecurityIdentifier]::new('S-1-15-2-2')
$read = [System.Security.AccessControl.FileSystemRights]::ReadAndExecute
$dir = [System.IO.DirectoryInfo]::new($env:OW_TEST_DIR)
$rules = @($dir.GetAccessControl().GetAccessRules($true, $false, $sid) | Where-Object {
  $_.IdentityReference -eq $target -and $_.AccessControlType -eq 'Allow' -and
  ($_.FileSystemRights -band $read) -eq $read -and
  $_.InheritanceFlags -eq 'ContainerInherit, ObjectInherit'
})
if ($rules.Count -lt 1) { exit 1 }
$file = [System.IO.FileInfo]::new($env:OW_TEST_FILE)
$inherited = @($file.GetAccessControl().GetAccessRules($false, $true, $sid) | Where-Object {
  $_.IdentityReference -eq $target -and $_.AccessControlType -eq 'Allow' -and
  ($_.FileSystemRights -band $read) -eq $read
})
if ($inherited.Count -lt 1) { exit 2 }
`;
    execFileSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-EncodedCommand",
        Buffer.from(inspectAcl, "utf16le").toString("base64"),
      ],
      { env: { ...process.env, OW_TEST_DIR: dir, OW_TEST_FILE: file }, windowsHide: true }
    );
  }
);

test("redaction covers encoded profile names and Unix home directories", () => {
  assert.equal(
    sandbox.redactUserPaths("file:///C:/Users/Ada%23Smith/AppData/Local/app", {
      USERPROFILE: String.raw`C:\Users\Ada#Smith`,
    }),
    "file:///%USERPROFILE%/AppData/Local/app"
  );
  for (const HOME of ["/Users/ada", "/home/ada"]) {
    assert.equal(
      sandbox.redactUserPaths(`HTML file not found: ${HOME}/app`, { HOME }),
      "HTML file not found: %HOME%/app"
    );
  }
});

test("a repair resumes the first validated launch action once, never an OAuth callback", () => {
  const vm = require("node:vm");
  const source = readSource("main.js");
  const context = vm.createContext({
    URL,
    OAUTH_PROTOCOL: "openwhispr",
    require: require("node:module").createRequire(path.join(ROOT, "main.js")),
  });
  for (const name of [
    "canResumeStartupLink",
    "isNoteDeepLink",
    "isInvitationDeepLink",
    "parseNoteCloudId",
  ]) {
    const start = source.indexOf(`function ${name}(`);
    const end = source.indexOf("\n}\n", start);
    assert.ok(start >= 0 && end > start, `Could not extract ${name} from main.js`);
    vm.runInContext(source.slice(start, end + 2), context);
  }
  const resume = (...links) =>
    sandbox.relaunchArgsAfterRepair({
      argv: ["app.exe", ...links],
      protocol: "openwhispr",
      canResumeLink: context.canResumeStartupLink,
    });
  const id = "12345678-1234-1234-1234-123456789abc";
  const note = `openwhispr://notes/${id}`;
  for (const link of [
    note,
    "openwhispr://invitations/token",
    "openwhispr://upgrade-success",
    `openwhispr://enterprise-audio-test?workspaceId=${id}&provider=azure`,
  ]) {
    assert.deepEqual(resume(link, note), [link, SANDBOX_REPAIRED_FLAG]);
  }
  for (const link of [
    "openwhispr://auth/callback?next=upgrade-success",
    "openwhispr://notes/bad",
    "openwhispr://invitations/",
    "openwhispr://unknown",
  ]) {
    assert.deepEqual(resume(link, note), [SANDBOX_REPAIRED_FLAG]);
  }
});
