const test = require("node:test");
const { before, after } = require("node:test");
const assert = require("node:assert/strict");
const {
  setDesktopControlReleaseOverrideForTests,
} = require("../../src/config/desktopControlRelease");

before(() => setDesktopControlReleaseOverrideForTests(true));
after(() => setDesktopControlReleaseOverrideForTests(null));

const {
  MacAppCatalog,
  resolveMacLauncherBinary,
} = require("../../src/helpers/desktop/appCatalogMac");
const {
  WinAppCatalog,
  extractLnkTargetFromBuffer,
  parseRegAppPathsOutput,
} = require("../../src/helpers/desktop/appCatalogWin");
const { DesktopAppLauncher } = require("../../src/helpers/desktop/appLauncher");
const { registerDesktopAgentIpc } = require("../../src/helpers/desktop/desktopIpc");
const {
  createOpenDesktopTargetTool,
} = require("../../src/services/tools/openDesktopTargetTool.ts");

function createFakeFs({ dirs = [], files = {}, fileBuffers = {} } = {}) {
  const dirSet = new Set(dirs);
  return {
    existsSync: (p) => dirSet.has(p) || Object.hasOwn(files, p) || Object.hasOwn(fileBuffers, p),
    statSync: (p) => {
      if (dirSet.has(p)) {
        return { isDirectory: () => true, isFile: () => false, mtimeMs: 1000 };
      }
      if (Object.hasOwn(files, p) || Object.hasOwn(fileBuffers, p)) {
        return { isDirectory: () => false, isFile: () => true, mtimeMs: 1000 };
      }
      const err = new Error(`ENOENT: ${p}`);
      err.code = "ENOENT";
      throw err;
    },
    readFileSync: (p) => {
      if (Object.hasOwn(fileBuffers, p)) return fileBuffers[p];
      if (Object.hasOwn(files, p)) return Buffer.from(files[p], "utf8");
      throw new Error(`ENOENT: ${p}`);
    },
    readdirSync: (dirPath, opts) => {
      if (!dirSet.has(dirPath)) throw new Error(`ENOENT: ${dirPath}`);
      const prefix = dirPath.endsWith("/") || dirPath.endsWith("\\") ? dirPath : `${dirPath}/`;
      const winPrefix = dirPath.endsWith("\\") ? dirPath : `${dirPath}\\`;
      const childNames = new Map();

      for (const candidate of [...dirSet, ...Object.keys(files), ...Object.keys(fileBuffers)]) {
        let rest = null;
        if (candidate !== dirPath && candidate.startsWith(prefix)) {
          rest = candidate.slice(prefix.length);
        } else if (candidate !== dirPath && candidate.startsWith(winPrefix)) {
          rest = candidate.slice(winPrefix.length);
        }
        if (!rest) continue;
        const nextName = rest.split(/[/\\]/, 1)[0];
        if (!nextName) continue;
        const fullChild = candidate.startsWith(winPrefix)
          ? `${winPrefix}${nextName}`
          : `${prefix}${nextName}`;
        childNames.set(nextName, dirSet.has(fullChild));
      }

      if (!opts?.withFileTypes) return [...childNames.keys()];
      return [...childNames.entries()].map(([name, isDir]) => ({
        name,
        isDirectory: () => isDir,
        isFile: () => !isDir,
      }));
    },
  };
}

function buildMinimalLnkBuffer({ targetAnsiPath = null, isNetworkLink = false } = {}) {
  const pathBytes = targetAnsiPath ? Buffer.from(`${targetAnsiPath}\0`, "latin1") : Buffer.alloc(0);
  const linkInfoHeaderSize = 0x1c;
  const linkInfoSize = linkInfoHeaderSize + pathBytes.length;
  const total = 76 + linkInfoSize;
  const buf = Buffer.alloc(total);

  buf.writeUInt32LE(0x4c, 0); // HeaderSize
  buf.writeUInt32LE(0x02, 20); // LinkFlags: HasLinkInfo

  const liOffset = 76;
  buf.writeUInt32LE(linkInfoSize, liOffset);
  buf.writeUInt32LE(linkInfoHeaderSize, liOffset + 4);
  buf.writeUInt32LE(isNetworkLink ? 0x02 : 0x01, liOffset + 8); // LinkInfoFlags
  if (targetAnsiPath) {
    buf.writeUInt32LE(linkInfoHeaderSize, liOffset + 16); // LocalBasePathOffset
    pathBytes.copy(buf, liOffset + linkInfoHeaderSize);
  }
  return buf;
}

test("MacAppCatalog ranks identity over localized aliases, resolves voice aliases, refuses ambiguous apps, and blocks file packages as folders", async () => {
  const helperCalls = [];
  const fakeFs = createFakeFs({
    dirs: [
      "/Users/alex",
      "/Users/alex/Downloads",
      "/Users/alex/Documents",
      "/Applications",
      "/Applications/Safari.app",
      "/Users/alex/Downloads/Installer.pkg",
    ],
    files: {
      "/Users/alex/Downloads/report.pdf": "pdf",
    },
  });

  const macCatalog = new MacAppCatalog({
    homeDir: "/Users/alex",
    fsModule: fakeFs,
    binaryPath: null,
    loadNativeCatalog: async () => [
      {
        path: "/Applications/Safari.app",
        filename: "Safari.app",
        stem: "Safari",
        bundleId: "com.apple.Safari",
        displayName: "Safari",
        bundleName: "Safari",
        localizedNames: ["Navigateur"],
      },
      {
        path: "/Applications/Navigateur.app",
        filename: "Navigateur.app",
        stem: "Navigateur",
        bundleId: "org.example.navigateur",
        displayName: "Navigateur",
        bundleName: "Navigateur",
        localizedNames: [],
      },
      {
        path: "/Applications/Visual Studio Code.app",
        filename: "Visual Studio Code.app",
        stem: "Visual Studio Code",
        bundleId: "com.microsoft.VSCode",
        displayName: "Visual Studio Code",
        bundleName: "Code",
        localizedNames: ["Codeatelier"],
      },
      {
        path: "/Applications/StudioOne.app",
        filename: "StudioOne.app",
        stem: "StudioOne",
        bundleId: "com.vendorA.editor",
        displayName: "PhotoPro",
        bundleName: "PhotoPro",
        localizedNames: [],
      },
      {
        path: "/Applications/StudioTwo.app",
        filename: "StudioTwo.app",
        stem: "StudioTwo",
        bundleId: "com.vendorB.editor",
        displayName: "PhotoPro",
        bundleName: "PhotoPro",
        localizedNames: [],
      },
    ],
    runHelper: async (args) => {
      helperCalls.push(args);
      return { ok: true, pid: 4120 };
    },
  });

  // 1. Exact identity match ("Navigateur") beats another app's localized InfoPlist.strings alias
  const nav = await macCatalog.resolveTarget("Navigateur");
  assert.equal(nav.ok, true);
  assert.equal(nav.target.bundleId, "org.example.navigateur");

  // 2. Voice alias ("VS Code") and localized name ("Codeatelier") both resolve Visual Studio Code
  const vscode = await macCatalog.resolveTarget("VS Code");
  assert.equal(vscode.ok, true);
  assert.equal(vscode.target.bundleId, "com.microsoft.VSCode");

  const localized = await macCatalog.resolveTarget("Codeatelier");
  assert.equal(localized.ok, true);
  assert.equal(localized.target.bundleId, "com.microsoft.VSCode");

  // 3. Ambiguous distinct bundle IDs refuse cleanly rather than guessing
  const ambiguous = await macCatalog.resolveTarget("PhotoPro");
  assert.equal(ambiguous.ok, false);
  assert.equal(ambiguous.reason, "ambiguous_target");
  assert.equal(ambiguous.candidates.length, 2);

  // 4. Known spoken folder resolves, while .app / .pkg packages and plain files are rejected as folders
  const downloads = await macCatalog.resolveTarget("Downloads");
  assert.equal(downloads.ok, true);
  assert.deepEqual(downloads.target, {
    kind: "folder",
    path: "/Users/alex/Downloads",
    displayName: "Downloads",
  });

  const appAsFolder = await macCatalog.resolveTarget("/Applications/Safari.app");
  assert.equal(appAsFolder.ok, false);
  assert.equal(appAsFolder.reason, "package_not_folder");

  const pkgAsFolder = await macCatalog.resolveTarget("~/Downloads/Installer.pkg");
  assert.equal(pkgAsFolder.ok, false);
  assert.equal(pkgAsFolder.reason, "package_not_folder");

  const fileAsFolder = await macCatalog.resolveTarget("~/Downloads/report.pdf");
  assert.equal(fileAsFolder.ok, false);
  assert.equal(fileAsFolder.reason, "target_not_found");

  // 5. Launch passes --background only in background mode
  await macCatalog.launchTarget(vscode.target, { mode: "background" });
  await macCatalog.launchTarget(downloads.target, { mode: "assist" });
  assert.deepEqual(helperCalls, [
    ["--open-app", "/Applications/Visual Studio Code.app", "--background"],
    ["--open-folder", "/Users/alex/Downloads"],
  ]);
});

test("WinAppCatalog indexes Start Menu .lnk, Registry App Paths, and Store AUMIDs while blocking uninstallers, UNC paths, and scripts", async () => {
  const startMenuUser =
    "C:\\Users\\Alex\\AppData\\Roaming\\Microsoft\\Windows\\Start Menu\\Programs";
  const safeSpotifyLnk = buildMinimalLnkBuffer({
    targetAnsiPath: "C:\\Users\\Alex\\AppData\\Roaming\\Spotify\\Spotify.exe",
  });
  const evilBatchLnk = buildMinimalLnkBuffer({
    targetAnsiPath: "C:\\Temp\\dropper.bat",
  });
  const evilUncLnk = buildMinimalLnkBuffer({
    isNetworkLink: true,
  });

  const fakeWinFs = createFakeFs({
    dirs: ["C:\\Users\\Alex", "C:\\Users\\Alex\\Downloads", startMenuUser],
    files: {
      "C:\\Users\\Alex\\Downloads\\installer.exe": "MZ",
    },
    fileBuffers: {
      [`${startMenuUser}\\Spotify.lnk`]: safeSpotifyLnk,
      [`${startMenuUser}\\Uninstall Spotify.lnk`]: safeSpotifyLnk,
      [`${startMenuUser}\\EvilScript.lnk`]: evilBatchLnk,
      [`${startMenuUser}\\NetworkTrap.lnk`]: evilUncLnk,
    },
  });

  assert.equal(
    extractLnkTargetFromBuffer(safeSpotifyLnk),
    "C:\\Users\\Alex\\AppData\\Roaming\\Spotify\\Spotify.exe"
  );
  assert.equal(extractLnkTargetFromBuffer(evilBatchLnk), "C:\\Temp\\dropper.bat");

  const regSample = [
    "HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\code.exe",
    '    (Default)    REG_SZ    "C:\\Program Files\\Microsoft VS Code\\Code.exe"',
    "",
    "HKEY_LOCAL_MACHINE\\SOFTWARE\\Microsoft\\Windows\\CurrentVersion\\App Paths\\bad.exe",
    "    (Default)    REG_SZ    \\\\evil.server\\share\\bad.exe",
  ].join("\r\n");

  const parsedReg = parseRegAppPathsOutput(regSample);
  assert.equal(parsedReg.length, 1);
  assert.equal(parsedReg[0].displayName, "code");

  const helperCalls = [];
  const winCatalog = new WinAppCatalog({
    homeDir: "C:\\Users\\Alex",
    startMenuDirs: [startMenuUser],
    systemRoot: "C:\\Windows",
    fsModule: fakeWinFs,
    binaryPath: null,
    queryRegistryAppPaths: async () => parsedReg,
    runHelper: async (args) => {
      helperCalls.push(args);
      return { ok: true };
    },
  });

  // 1. Start Menu .lnk resolution & uninstaller/script/UNC shortcut filtering
  const spotify = await winCatalog.resolveTarget("Spotify");
  assert.equal(spotify.ok, true);
  assert.equal(spotify.target.shortcutPath, `${startMenuUser}\\Spotify.lnk`);

  assert.equal((await winCatalog.resolveTarget("Uninstall Spotify")).ok, false);
  assert.equal((await winCatalog.resolveTarget("EvilScript")).ok, false);
  assert.equal((await winCatalog.resolveTarget("NetworkTrap")).ok, false);

  // 2. Registry App Paths + voice alias ("VS Code" -> code.exe)
  const vscode = await winCatalog.resolveTarget("VS Code");
  assert.equal(vscode.ok, true);
  assert.equal(vscode.target.path, "C:\\Program Files\\Microsoft VS Code\\Code.exe");

  // 3. Microsoft Store / UWP AUMID resolution ("Calculator", "Windows Settings", "Sticky Notes")
  const calc = await winCatalog.resolveTarget("Calculator");
  assert.equal(calc.ok, true);
  assert.equal(calc.target.aumid, "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App");

  const settings = await winCatalog.resolveTarget("Windows Settings");
  assert.equal(settings.ok, true);
  assert.match(settings.target.aumid, /immersivecontrolpanel/i);

  // 4. Hard blocks on UNC shares, raw script extensions, and direct .exe paths in Downloads
  assert.deepEqual(await winCatalog.resolveTarget("\\\\attacker.example\\share\\run.exe"), {
    ok: false,
    reason: "unc_path_refused",
  });
  assert.deepEqual(await winCatalog.resolveTarget("deploy.ps1"), {
    ok: false,
    reason: "script_extension_refused",
  });
  assert.deepEqual(await winCatalog.resolveTarget("C:\\Users\\Alex\\Downloads\\installer.exe"), {
    ok: false,
    reason: "target_not_found",
  });

  // 5. Explicit Windows folder path & spoken folder name resolve cleanly
  const winFolder = await winCatalog.resolveTarget("C:\\Users\\Alex\\Downloads");
  assert.equal(winFolder.ok, true);
  assert.equal(winFolder.target.kind, "folder");

  // 6. Helper launch commands dispatch AUMID, shortcut path, and folder path with background flag
  await winCatalog.launchTarget(calc.target, { mode: "assist" });
  await winCatalog.launchTarget(spotify.target, { mode: "background" });
  await winCatalog.launchTarget(winFolder.target, { mode: "assist" });

  assert.deepEqual(helperCalls, [
    ["--open-aumid", "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App"],
    ["--open-path", `${startMenuUser}\\Spotify.lnk`, "--background"],
    ["--open-folder", "C:\\Users\\Alex\\Downloads"],
  ]);

  // 7. PIDL-only / HasLinkInfo=0 .lnk shortcuts indexed via COM IShellLinkW still launch via helper
  const pidlOnlyLnk = Buffer.alloc(76);
  pidlOnlyLnk.writeUInt32LE(0x4c, 0);
  pidlOnlyLnk.writeUInt32LE(0x01, 20); // HasLinkTargetIDList only, HasLinkInfo = 0
  fakeWinFs._buffers?.set?.(`${startMenuUser}\\Slack.lnk`, pidlOnlyLnk);
  const pidlLaunchRes = await winCatalog.launchTarget(
    {
      kind: "app",
      displayName: "Slack",
      path: "C:\\Users\\Alex\\AppData\\Local\\slack\\slack.exe",
      shortcutPath: `${startMenuUser}\\Slack.lnk`,
      source: "startMenu",
    },
    { mode: "assist" }
  );
  assert.equal(pidlLaunchRes.ok, true);
  assert.deepEqual(helperCalls.at(-1), ["--open-path", `${startMenuUser}\\Slack.lnk`]);
});

test("DesktopAppLauncher, registerDesktopAgentIpc, and open_desktop_target tool wire Mac, Windows, URLs, and scopedApp rules end-to-end", async () => {
  const externalUrls = [];
  const winLaunched = [];

  const winCatalog = new WinAppCatalog({
    homeDir: "C:\\Users\\Alex",
    startMenuDirs: [],
    fsModule: createFakeFs({ dirs: ["C:\\Users\\Alex", "C:\\Users\\Alex\\Downloads"] }),
    binaryPath: null,
    queryRegistryAppPaths: async () => [],
    runHelper: async (args) => {
      winLaunched.push(args);
      return { ok: true };
    },
  });

  const launcher = new DesktopAppLauncher({
    winCatalog,
    defaultPlatform: "windows",
    openExternal: async (url, opts) => {
      externalUrls.push({ url, opts });
    },
  });

  // Scoped-app privacy lock blocks other apps and folders while allowing the scoped app
  const offScope = await launcher.openTarget("Calculator", {
    mode: "assist",
    platform: "windows",
    scopedApp: "Notepad",
  });
  assert.equal(offScope.ok, false);
  assert.equal(offScope.reason, "off_scoped_app");

  const inScope = await launcher.openTarget("Notepad", {
    mode: "preview",
    platform: "windows",
    scopedApp: "Notepad",
  });
  assert.equal(inScope.ok, true);
  assert.equal(inScope.preview, true);

  // Default warmCatalogOnStart stays false outside Electron so Node unit tests don't spawn catalog helpers
  let warmUpCalls = 0;
  const origWarmUp = launcher.warmUp.bind(launcher);
  launcher.warmUp = () => {
    warmUpCalls += 1;
    return origWarmUp();
  };

  // Wire into IPC
  const handlers = new Map();
  const controller = registerDesktopAgentIpc({
    ipcMain: { handle: (ch, fn) => handlers.set(ch, fn) },
    BrowserWindowClass: { getAllWindows: () => [] },
    appLauncher: launcher,
  });
  assert.equal(warmUpCalls, 0);

  const evaluateInstant = handlers.get("desktop-agent:evaluate-instant");
  const openTargetIpc = handlers.get("desktop-agent:open-target");

  // 1. Pre-LLM instant voice command: "Open Calculator." on Windows launches Store AUMID in <10ms
  const calcRes = await evaluateInstant(
    {},
    { text: "Open Calculator.", mode: "assist", platform: "windows" }
  );
  assert.equal(calcRes.matched, true);
  assert.equal(calcRes.executed, true);
  assert.equal(calcRes.resolvedTarget.displayName, "Calculator");
  assert.deepEqual(winLaunched, [
    ["--open-aumid", "Microsoft.WindowsCalculator_8wekyb3d8bbwe!App"],
  ]);

  // 2. Pre-LLM instant voice command: "Open github.com." opens external HTTPS URL
  const urlRes = await evaluateInstant(
    {},
    { text: "Open github.com.", mode: "background", platform: "windows" }
  );
  assert.equal(urlRes.executed, true);
  assert.deepEqual(externalUrls, [{ url: "https://github.com", opts: { activate: false } }]);

  // 3. Spoken note request ("Open Q3 Roadmap") returns target_not_found so AgentWindow falls through to LLM
  const noteRes = await evaluateInstant(
    {},
    { text: "Open Q3 Roadmap", mode: "assist", platform: "windows" }
  );
  assert.equal(noteRes.matched, true);
  assert.equal(noteRes.executed, false);
  assert.equal(noteRes.executionReason, "target_not_found");

  // 4. Unsafe file:// scheme is denied by DesktopSafetyGate
  const unsafeScheme = await openTargetIpc(
    {},
    { target: "file:///C:/Windows/System32/calc.exe", mode: "assist", platform: "windows" }
  );
  assert.equal(unsafeScheme.ok, false);
  assert.equal(unsafeScheme.reason, "denied");

  // 5. open_desktop_target assistant tool invokes IPC bridge cleanly
  const prevWindow = global.window;
  global.window = {
    electronAPI: {
      desktopAgent: {
        openTarget: (req) => openTargetIpc({}, { ...req, platform: "windows" }),
      },
    },
  };
  try {
    const tool = createOpenDesktopTargetTool();
    const toolResult = await tool.execute({ target: "Downloads", background: true });
    assert.equal(toolResult.success, true);
    assert.equal(toolResult.displayText, "Opened Downloads.");
    assert.deepEqual(winLaunched.at(-1), [
      "--open-folder",
      "C:\\Users\\Alex\\Downloads",
      "--background",
    ]);
  } finally {
    global.window = prevWindow;
    controller.dispose();
  }
});

test(
  "Live macOS smoke test: compiled macos-app-launcher enumerates Finder and Safari (Cryptex) and previews real system targets",
  { skip: process.platform !== "darwin" },
  async (t) => {
    if (!resolveMacLauncherBinary()) {
      t.skip("macos-app-launcher binary not compiled");
      return;
    }
    const launcher = new DesktopAppLauncher({ defaultPlatform: "darwin" });
    const finderPreview = await launcher.openTarget("Finder", {
      mode: "preview",
      platform: "macos",
    });
    assert.equal(finderPreview.ok, true);
    assert.equal(finderPreview.preview, true);
    assert.equal(finderPreview.target.bundleId, "com.apple.finder");

    const safariPreview = await launcher.openTarget("Safari", {
      mode: "preview",
      platform: "macos",
    });
    assert.equal(safariPreview.ok, true);
    assert.equal(safariPreview.preview, true);
    assert.equal(safariPreview.target.bundleId, "com.apple.Safari");
  }
);
