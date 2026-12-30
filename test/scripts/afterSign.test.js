const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { Arch } = require("app-builder-lib");
const { VmManager } = require("app-builder-lib/out/vm/vm");

const config = require("../../electron-builder.json");
const afterPack = require("../../scripts/afterPack").default;
const afterSign = require("../../scripts/afterSign").default;
const { buildPeImage } = require("../helpers/harness/peFixture");
const { WINDOWS_MSVC_RUNTIME_LIBRARIES } = require("../../src/helpers/whisperCppRelease");

const appPublisher = config.win.azureSignOptions.publisherName;
const microsoft =
  "CN=Microsoft Corporation, O=Microsoft Corporation, L=Redmond, S=Washington, C=US";

function buildContext(
  results,
  {
    platform = "win32",
    forceCodeSigning = true,
    appOutDir = path.resolve("fixture's unpacked app"),
  } = {}
) {
  const signed = [];
  const commands = [];
  const context = {
    electronPlatformName: platform,
    arch: Arch.x64,
    appOutDir,
    packager: {
      forceCodeSigning,
      platformSpecificBuildOptions: config.win,
      vm: {
        value: Promise.resolve({
          powershellCommand: { value: Promise.resolve("powershell.exe") },
          exec: async (_file, args) => {
            commands.push(args.at(-1));
            return JSON.stringify(results);
          },
          toVmFile: (file) => file,
        }),
      },
      signIf: async (file) => {
        signed.push(path.relative(context.appOutDir, file));
        return true;
      },
    },
  };
  return { context, signed, commands };
}

function expectedFilesArg(files, mapFile = (file) => file) {
  return `-Files '${files.map(mapFile).join(",").replace(/'/g, "''")}'`;
}

test("signs unsigned native modules and preserves valid Microsoft signatures", async () => {
  const { signWindowsNativeModules } = require("../../scripts/lib/windows-signatures");
  const { context, signed, commands } = buildContext([
    { file: "resources\\app.asar.unpacked\\better_sqlite3.node", error: "No signature found" },
    { file: "resources\\bin\\ow-onnxrt.dll", error: "Hash mismatch" },
    { file: "DirectML.dll", publisher: microsoft },
    {
      file: "d3dcompiler_47.dll",
      publisher: microsoft.replace("CN=Microsoft Corporation", "CN=Microsoft Windows"),
    },
    { file: "resources\\bin\\already-signed.dll", publisher: appPublisher },
    { file: "resources\\bin\\other.dll", publisher: "CN=Other Publisher, O=Other Publisher, C=US" },
  ]);

  await signWindowsNativeModules(context);

  // First unsigned module primes electron-builder's signer; remaining modules
  // are batch-signed in a single Invoke-TrustedSigning PowerShell call.
  assert.deepEqual(signed, [path.join("resources", "app.asar.unpacked", "better_sqlite3.node")]);
  assert.equal(commands.length, 2);
  assert.match(commands[0], /fixture''s unpacked app/);
  assert.match(commands[0], /\$extensions = '\.dll', '\.node';/);
  assert.match(commands[0], /verify \/pa \/tw /);
  const expectedFiles = expectedFilesArg([
    path.join(context.appOutDir, "resources", "bin", "ow-onnxrt.dll"),
    path.join(context.appOutDir, "resources", "bin", "other.dll"),
  ]);
  assert.match(commands[1], /Invoke-TrustedSigning/);
  assert.match(commands[1], /-Endpoint 'https:\/\/eus\.codesigning\.azure\.net\/'/);
  assert.match(commands[1], /-CertificateProfileName 'openwhispr-release'/);
  assert.match(commands[1], /-CodeSigningAccountName 'OpenWhispr'/);
  assert.ok(commands[1].includes(expectedFiles));
  assert.doesNotMatch(commands[1], /@\(/);
  assert.doesNotMatch(commands[1], /DirectML\.dll|already-signed\.dll|better_sqlite3\.node/);
  assert.equal(config.win.signExts, undefined);
});

test("batchSignWithAzure chunks files by AZURE_SIGN_BATCH_SIZE with comma-separated -Files strings", async () => {
  const {
    AZURE_SIGN_BATCH_SIZE,
    batchSignWithAzure,
  } = require("../../scripts/lib/windows-signatures");
  const { context, commands } = buildContext([]);
  const vm = await context.packager.vm.value;
  vm.toVmFile = (file) => `Z:${file}`;
  const files = Array.from({ length: AZURE_SIGN_BATCH_SIZE + 1 }, (_, index) =>
    path.join(context.appOutDir, "resources", "bin", `module-${index}.dll`)
  );

  await batchSignWithAzure(context, files);

  assert.equal(commands.length, 2);
  assert.ok(
    commands[0].includes(expectedFilesArg(files.slice(0, AZURE_SIGN_BATCH_SIZE), vm.toVmFile))
  );
  assert.ok(
    commands[1].includes(expectedFilesArg(files.slice(AZURE_SIGN_BATCH_SIZE), vm.toVmFile))
  );
  assert.doesNotMatch(commands[0], /@\(/);
  assert.doesNotMatch(commands[1], /@\(/);
});

test("batchSignWithAzure skips PowerShell when no files are provided", async () => {
  const { batchSignWithAzure } = require("../../scripts/lib/windows-signatures");
  const { context, commands } = buildContext([]);

  await batchSignWithAzure(context, []);

  assert.deepEqual(commands, []);
});

test("falls back to sequential signIf when Azure Trusted Signing is not configured", async () => {
  const { signWindowsNativeModules } = require("../../scripts/lib/windows-signatures");
  const { context, signed, commands } = buildContext([
    { file: "resources\\app.asar.unpacked\\better_sqlite3.node", error: "No signature found" },
    { file: "resources\\bin\\ow-onnxrt.dll", error: "Hash mismatch" },
  ]);
  context.packager.platformSpecificBuildOptions = {
    ...config.win,
    azureSignOptions: null,
    signtoolOptions: { publisherName: appPublisher },
  };

  await signWindowsNativeModules(context);

  assert.deepEqual(signed, [
    path.join("resources", "app.asar.unpacked", "better_sqlite3.node"),
    path.join("resources", "bin", "ow-onnxrt.dll"),
  ]);
  assert.equal(commands.length, 1);
});

// The files afterPack checks for in a packaged Windows app
function packagedWindowsApp(t, { add = [], omit = [] } = {}) {
  const appOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-afterpack-"));
  t.after(() => fs.rmSync(appOutDir, { recursive: true, force: true }));
  const unpacked = path.join("resources", "app.asar.unpacked");
  const bin = path.join("resources", "bin");
  const files = [
    path.join(unpacked, "node_modules", "ffmpeg-static", "ffmpeg.exe"),
    path.join(unpacked, "node_modules", "ps-list", "vendor", "fastlist-0.3.0-x64.exe"),
    path.join(unpacked, "src", "workers", "onnxWorker.js"),
    path.join(bin, "ow-onnxrt.dll"),
    path.join(bin, "windows-key-listener.exe"),
    path.join(bin, "windows-fast-paste.exe"),
    path.join(bin, "windows-app-launcher.exe"),
    path.join(bin, "windows-desktop-agent.exe"),
    ...WINDOWS_MSVC_RUNTIME_LIBRARIES.map((library) => path.join(bin, "llama", library)),
    ...add,
  ].filter((file) => !omit.includes(file));
  for (const file of files) {
    fs.mkdirSync(path.dirname(path.join(appOutDir, file)), { recursive: true });
    fs.writeFileSync(path.join(appOutDir, file), "");
  }
  // The voice runtime afterPack checks and makes private on Windows.
  const ortBinding = path.join(
    appOutDir,
    unpacked,
    "node_modules",
    "onnxruntime-node",
    "bin",
    "napi-v6",
    "win32",
    "x64"
  );
  fs.mkdirSync(ortBinding, { recursive: true });
  fs.writeFileSync(
    path.join(ortBinding, "onnxruntime.dll"),
    buildPeImage({ imports: ["KERNEL32.dll"] })
  );
  fs.writeFileSync(
    path.join(ortBinding, "onnxruntime_binding.node"),
    buildPeImage({ imports: ["KERNEL32.dll", "onnxruntime.dll"] })
  );
  const ortWeb = path.join(appOutDir, unpacked, "node_modules", "onnxruntime-web", "dist");
  fs.mkdirSync(ortWeb, { recursive: true });
  for (const file of [
    "ort.node.min.js",
    "ort-wasm-simd-threaded.mjs",
    "ort-wasm-simd-threaded.wasm",
  ]) {
    fs.writeFileSync(path.join(ortWeb, file), "");
  }
  t.mock.method(console, "log", () => {});
  t.mock.method(console, "warn", () => {});
  return appOutDir;
}

test("afterPack signs native modules in the packaged Windows app", async (t) => {
  const appOutDir = packagedWindowsApp(t);
  const { context, signed, commands } = buildContext(
    [{ file: "resources\\app.asar.unpacked\\better_sqlite3.node", error: "No signature found" }],
    { appOutDir }
  );

  await afterPack(context);

  assert.deepEqual(signed, [path.join("resources", "app.asar.unpacked", "better_sqlite3.node")]);
  assert.match(commands[0], /\$extensions = '\.dll', '\.node';/);
});

// whisper-server loads every ggml library beside it, and llama.cpp's crashed it
// at startup in 1.12.1 on Windows
test("afterPack fails a package with a ggml library beside whisper-server", async (t) => {
  const appOutDir = packagedWindowsApp(t, {
    add: [path.join("resources", "bin", "ggml-base.dll")],
  });
  const { context, signed } = buildContext([], { appOutDir });

  await assert.rejects(afterPack(context), /ggml-base\.dll must not ship/);
  assert.deepEqual(signed, []);
});

test("afterPack fails a Windows package without the MSVC runtime beside llama-server", async (t) => {
  const appOutDir = packagedWindowsApp(t, {
    omit: [path.join("resources", "bin", "llama", WINDOWS_MSVC_RUNTIME_LIBRARIES[0])],
  });
  const { context, signed } = buildContext([], { appOutDir });

  await assert.rejects(afterPack(context), (error) =>
    error.message.includes(`${WINDOWS_MSVC_RUNTIME_LIBRARIES[0]} missing from`)
  );
  assert.deepEqual(signed, []);
});

test("both signing hooks are registered with electron-builder", () => {
  const unsignedConfig = require("../../electron-builder.unsigned-win.json");
  assert.equal(config.afterPack, "scripts/afterPack.js");
  assert.equal(config.afterSign, "scripts/afterSign.js");
  assert.equal(unsignedConfig.extends, "electron-builder.json");
  assert.equal(unsignedConfig.afterPack, undefined);
  assert.equal(unsignedConfig.afterSign, undefined);
});

test("rejects final binaries with invalid signatures, timestamp warnings, or unexpected publishers", async () => {
  const { context, commands } = buildContext([
    { file: "OpenWhispr.exe", publisher: appPublisher },
    { file: "resources\\bin\\DirectML.DLL", publisher: microsoft },
    { file: "resources\\bad.node", error: "Invalid signature" },
    { file: "resources\\no-timestamp.dll", error: "File is not timestamped" },
    { file: "resources\\wrong.exe", publisher: "CN=Other Publisher" },
    // A Microsoft signature only counts on a vendor DLL or addon; every
    // executable we ship must carry the release signature.
    { file: "resources\\bin\\vendor-tool.exe", publisher: microsoft },
  ]);

  await assert.rejects(
    afterSign(context),
    /bad\.node: Invalid signature[\s\S]*no-timestamp\.dll: File is not timestamped[\s\S]*wrong\.exe: unexpected publisher[\s\S]*vendor-tool\.exe: unexpected publisher/
  );
  assert.match(commands[0], /\$extensions = '\.exe', '\.dll', '\.node';/);
  assert.match(commands[0], /verify \/pa \/tw /);
});

test("accepts verified release and approved vendor signatures", async () => {
  const { context } = buildContext([
    {
      file: "OpenWhispr.exe",
      publisher: "C=US, ST=Delaware, L=Wilmington, O=Gizmo Labs Inc., CN=Gizmo Labs Inc.",
    },
    { file: "resources\\bin\\DirectML.DLL", publisher: microsoft },
  ]);
  await assert.doesNotReject(afterSign(context));
});

test("signed builds reject an empty signature report", async () => {
  const { context } = buildContext([]);
  await assert.rejects(afterSign(context), /no Windows binaries/i);
});

test("skips unsigned Windows builds and other platforms", async () => {
  const { signWindowsNativeModules } = require("../../scripts/lib/windows-signatures");
  for (const options of [
    { forceCodeSigning: false },
    { platform: "darwin" },
    { platform: "linux" },
  ]) {
    const { context, commands } = buildContext([], options);
    await signWindowsNativeModules(context);
    await afterSign(context);
    assert.deepEqual(commands, []);
  }
});

test("packaging does not distribute or download NirCmd", () => {
  const pkg = require("../../package.json");
  assert.doesNotMatch(JSON.stringify(config), /nircmd/i);
  assert.doesNotMatch(pkg.scripts["prebuild:win"], /nircmd/i);
});

test(
  "Windows SignTool verifies a vendor DLL and rejects unsigned or modified files",
  {
    skip: process.platform !== "win32",
  },
  async (t) => {
    const { inspectWindowsSignatures } = require("../../scripts/lib/windows-signatures");
    const appOutDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-signatures-"));
    t.after(() => fs.rmSync(appOutDir, { recursive: true, force: true }));
    // Not the binding: download-sherpa-onnx rewrites its imports in node_modules,
    // which breaks its signature.
    const vendorDll = path.join(
      __dirname,
      "../../node_modules/onnxruntime-node/bin/napi-v6/win32/x64/DirectML.dll"
    );
    const signedFile = path.join(appOutDir, "ONNX provider's DirectML.dll");
    fs.copyFileSync(vendorDll, signedFile);
    fs.writeFileSync(path.join(appOutDir, "unsigned.dll"), buildPeImage());
    const modified = fs.readFileSync(signedFile);
    const coffHeader = modified.readUInt32LE(0x3c) + 4;
    const firstSection = coffHeader + 20 + modified.readUInt16LE(coffHeader + 16);
    modified[modified.readUInt32LE(firstSection + 20)] ^= 1;
    fs.writeFileSync(path.join(appOutDir, "modified.dll"), modified);

    const report = await inspectWindowsSignatures({
      appOutDir,
      packager: { vm: { value: Promise.resolve(new VmManager()) } },
    });

    assert.match(
      report.find(({ file }) => file === path.basename(signedFile)).publisher,
      /CN=Microsoft Corporation/
    );
    assert.ok(report.find(({ file }) => file === "unsigned.dll").error);
    assert.ok(report.find(({ file }) => file === "modified.dll").error);
  }
);
