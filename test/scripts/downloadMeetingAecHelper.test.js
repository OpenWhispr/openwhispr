const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const vm = require("node:vm");
const { createRequire } = require("node:module");

const script = require.resolve("../../scripts/download-meeting-aec-helper");
const requireFromScript = createRequire(script);

for (const target of ["darwin-arm64", "darwin-x64", "linux-x64", "win32-x64"]) {
  test(`meeting AEC installs and reuses the ${target} helper`, async (t) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "meeting-aec-"));
    t.after(() => fs.rmSync(root, { recursive: true, force: true }));
    const [targetPlatform, targetArch] = target.split("-");
    const name = `meeting-aec-helper-${target}`;
    const windows = targetPlatform === "win32";
    const binary = name + (windows ? ".exe" : "");
    const archive = name + (windows ? ".zip" : ".tar.gz");
    let lookups = 0;
    const utils = {
      ...requireFromScript("./lib/download-utils"),
      parseArgs: () => ({ targetPlatform, targetArch, platformArch: target, shouldCleanup: true }),
      fetchLatestRelease: async () => {
        lookups++;
        return { assets: [{ name: archive, url: "fixture" }] };
      },
      downloadFile: async (url, file) => fs.writeFileSync(file, url),
      extractArchive: async (file, dir) => fs.copyFileSync(file, path.join(dir, binary)),
    };
    const run = () =>
      vm.runInNewContext(fs.readFileSync(script, "utf8"), {
        __dirname: path.join(root, "scripts"),
        process: { env: {} },
        console: { log() {}, error: (...args) => assert.fail(args.join(" ")), warn: assert.fail },
        require: (key) => (key === "./lib/download-utils" ? utils : requireFromScript(key)),
      });
    await run();
    assert.equal(fs.readFileSync(path.join(root, "resources", "bin", binary), "utf8"), "fixture");
    await run();
    assert.equal(lookups, 1);
  });
}
