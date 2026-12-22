const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");

const source = fs.readFileSync(
  require.resolve("../../scripts/download-meeting-aec-helper"),
  "utf8"
);
const binary = "meeting-aec-helper-win32-x64.exe";
const archive = "meeting-aec-helper-win32-x64.zip";

async function runDownloader(t, cached, isAll = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), "meeting-aec-"));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const bin = path.join(root, "resources", "bin");
  fs.mkdirSync(bin, { recursive: true });
  for (const name of cached) fs.writeFileSync(path.join(bin, name), "cached");

  const log = t.mock.fn();
  const fetchLatestRelease = t.mock.fn(async () => ({ assets: [{ name: archive, url: archive }] }));
  const downloadFile = t.mock.fn(async (url, dest) => fs.writeFileSync(dest, url));
  await vm.runInNewContext(source, {
    __dirname: path.join(root, "scripts"),
    process: { env: {} },
    console: {
      log,
      error: (...args) => assert.fail(args.join(" ")),
      warn: (message) => assert.fail(message),
    },
    require(name) {
      if (name !== "./lib/download-utils") return require(name);
      return {
        parseArgs: () => ({
          targetPlatform: isAll ? "linux" : "win32",
          targetArch: "x64",
          isAll,
        }),
        fetchLatestRelease,
        downloadFile,
        extractArchive: (file, dir) => fs.copyFileSync(file, path.join(dir, binary)),
        setExecutable() {},
      };
    },
  });
  return { bin, log, fetchLatestRelease, downloadFile };
}

test("a cached meeting AEC executable skips release lookup and logs its filename", async (t) => {
  const { log, fetchLatestRelease } = await runDownloader(t, [binary]);
  assert.equal(fetchLatestRelease.mock.callCount(), 0);
  assert.equal(log.mock.calls[0].arguments[0], `[meeting-aec-helper] ${binary} already exists`);
});

test("an empty meeting AEC cache triggers a download", async (t) => {
  const { bin } = await runDownloader(t, []);
  assert.equal(fs.readFileSync(path.join(bin, binary), "utf8"), archive);
});

test("--all downloads only the missing meeting AEC helper", async (t) => {
  const cached = ["darwin-arm64", "darwin-x64", "linux-x64"].map(
    (id) => `meeting-aec-helper-${id}`
  );
  const { bin, downloadFile } = await runDownloader(t, cached, true);
  assert.equal(downloadFile.mock.callCount(), 1);
  assert.equal(fs.readFileSync(path.join(bin, binary), "utf8"), archive);
  for (const name of cached) assert.equal(fs.readFileSync(path.join(bin, name), "utf8"), "cached");
});
