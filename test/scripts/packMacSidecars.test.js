const test = require("node:test");
const assert = require("node:assert/strict");
const childProcess = require("node:child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { packMacSidecars } = require("../../scripts/lib/pack-mac-sidecars");
const { unpackQdrant } = require("../../src/helpers/packedQdrant");
const { version } = require("../../package.json");

function fixture(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-packed-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const app = path.join(dir, "OpenWhispr.app");
  const resources = path.join(dir, "Resources");
  const name = "qdrant-darwin-arm64";
  const source = path.join(app, "Contents", "Resources", "bin", name);
  const output = path.join(resources, "bin", name);
  for (const file of [source, output]) fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(source, "signed helper");
  fs.writeFileSync(output, "ordinary helper");
  const env = { OPENWHISPR_MAC_PROFILE: "lean", OPENWHISPR_SIGNED_MAC_APP: app };
  return { app, resources, source, output, env, cache: path.join(dir, "cache") };
}

test("full profile leaves helpers alone and lean fails closed on signing or version errors", async (t) => {
  const { resources, output, env } = fixture(t);
  const exec = t.mock.method(childProcess, "execFileSync", () => {
    throw new Error("untrusted helper");
  });
  await packMacSidecars(resources, "arm64", {});
  assert.equal(exec.mock.callCount(), 0);
  await assert.rejects(packMacSidecars(resources, "arm64", env), /untrusted helper/);
  exec.mock.mockImplementation(() => "wrong version");
  await assert.rejects(packMacSidecars(resources, "arm64", env), /same full app version/);
  assert.equal(fs.readFileSync(output, "utf8"), "ordinary helper");
  assert.ok(!fs.existsSync(`${output}.zst`));
});

test(
  "lean checks both signatures, caches verified bytes and replaces a modified copy",
  {
    skip: process.platform === "win32",
  },
  async (t) => {
    const { app, resources, output, source, cache, env } = fixture(t);
    const checked = [];
    t.mock.method(childProcess, "execFileSync", (program, args) => {
      if (program === "/usr/bin/codesign") {
        assert.ok(args.includes("--strict"));
        assert.match(args.at(-2), /anchor apple generic .*certificate leaf\[subject.OU\]/);
        checked.push(args.at(-1));
      }
      return version;
    });
    await packMacSidecars(resources, "arm64", env);
    assert.deepEqual(checked, [app, source]);
    assert.ok(!fs.existsSync(output));
    assert.ok(!fs.existsSync(cache));
    const file = await unpackQdrant(output, cache);
    assert.equal(fs.readFileSync(file, "utf8"), "signed helper");
    const inode = fs.statSync(file).ino;
    await unpackQdrant(output, cache);
    assert.equal(fs.statSync(file).ino, inode);
    fs.writeFileSync(file, "edited helper");
    await unpackQdrant(output, cache);
    assert.equal(fs.readFileSync(file, "utf8"), "signed helper");
    fs.rmSync(file);
    fs.symlinkSync(source, file);
    await unpackQdrant(output, cache);
    assert.equal(fs.lstatSync(file).isFile(), true);
    fs.rmSync(file);
    fs.writeFileSync(`${output}.sha256`, "0".repeat(64));
    await assert.rejects(unpackQdrant(output, cache), /checksum mismatch/);
    assert.deepEqual(fs.readdirSync(cache), []);
  }
);
