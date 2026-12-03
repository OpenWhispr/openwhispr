const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const DiarizationManager = require("../../src/helpers/diarization");

function fixture(t, base64) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diarization-extract-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const archivePath = path.join(dir, "segmentation.tar.bz2");
  fs.writeFileSync(archivePath, Buffer.from(base64, "base64"));
  const manager = new DiarizationManager();
  manager._runSystemTar = async () => {
    throw new Error("Native tar unavailable");
  };
  return { dir, archivePath, manager };
}

test("the JavaScript fallback extracts the segmentation archive when system tar fails", async (t) => {
  const { dir, archivePath, manager } = fixture(
    t,
    require("../fixtures/model-archives.json").valid
  );
  await manager._extractTarBz2(archivePath, dir);
  assert.equal(fs.statSync(path.join(dir, "root/encoder.onnx")).size, 5);
});

test("the JavaScript fallback rejects a corrupt archive", async (t) => {
  const { dir, archivePath, manager } = fixture(t, Buffer.from("not bzip2").toString("base64"));
  await assert.rejects(manager._extractTarBz2(archivePath, dir));
});
