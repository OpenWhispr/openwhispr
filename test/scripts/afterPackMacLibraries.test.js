const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { linkDuplicateLibraries } = require("../../scripts/afterPack");

test(
  "Mac dylib aliases stay local and preserve distinct builds",
  { skip: process.platform === "win32" },
  (t) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "dylibs-"));
    t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
    const file = (name) => path.join(dir, name);
    for (const name of [
      "libtest.1.3.0.dylib",
      "libtest.1.dylib",
      "libtest.dylib",
      "libother.dylib",
    ]) {
      fs.writeFileSync(file(name), "same");
    }
    fs.writeFileSync(file("libtest.2.dylib"), "diff");
    fs.symlinkSync("libtest.2.dylib", file("libtest.3.dylib"));
    assert.equal(linkDuplicateLibraries(dir), 8);
    assert.equal(fs.readlinkSync(file("libtest.1.dylib")), "libtest.1.3.0.dylib");
    assert.equal(fs.readlinkSync(file("libtest.dylib")), "libtest.1.3.0.dylib");
    assert.equal(fs.readFileSync(file("libtest.3.dylib"), "utf8"), "diff");
    assert.ok(fs.lstatSync(file("libother.dylib")).isFile());
    assert.equal(linkDuplicateLibraries(dir), 0);
  }
);
