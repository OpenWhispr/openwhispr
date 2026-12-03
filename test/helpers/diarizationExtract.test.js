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
  assert.deepEqual(fs.readdirSync(dir), ["segmentation.tar.bz2"], "no extract folder left");
});

test("retry reclaims old extraction folders even when models are already installed", async (t) => {
  const { dir, manager } = fixture(t, "");
  manager.getModelsDir = () => dir;
  manager.isModelDownloaded = manager.isVadModelDownloaded = () => true;
  const stale = fs.mkdtempSync(path.join(dir, "temp-extract-"));
  const active = fs.mkdtempSync(path.join(dir, "temp-extract-"));
  const unrelated = path.join(dir, "temp-extract-backup-model");
  fs.mkdirSync(unrelated);
  fs.writeFileSync(path.join(active, "model.onnx"), "recent");
  const old = new Date(Date.now() - 48 * 60 * 60 * 1000);
  for (const folder of [stale, active, unrelated]) fs.utimesSync(folder, old, old);
  assert.equal((await manager.downloadModels()).success, true);
  assert.ok(!fs.existsSync(stale));
  assert.ok(fs.existsSync(active));
  assert.ok(fs.existsSync(unrelated));
});

test("retry removes the archive left after moving the segmentation model into place", async (t) => {
  const { dir, manager } = fixture(t, "");
  manager.getModelsDir = () => dir;
  const segmentation = path.join(dir, "sherpa-onnx-pyannote-segmentation-3-0");
  const archive = `${segmentation}.tar.bz2`;
  fs.mkdirSync(segmentation);
  fs.writeFileSync(path.join(segmentation, "model.onnx"), "model");
  fs.writeFileSync(archive, "archive");
  const { EMBEDDING_MODEL_FILE } = require("../../src/constants/speakerDetection.json");
  fs.writeFileSync(path.join(dir, EMBEDDING_MODEL_FILE), "embedding");
  fs.writeFileSync(manager.getVadModelPath(), "vad");

  assert.equal((await manager.downloadModels()).success, true);
  assert.ok(!fs.existsSync(archive));
  assert.ok(manager.isModelDownloaded() && manager.isVadModelDownloaded());
});

// System tar follows a link it finds on disk, so it never runs over the models folder
// itself or over what an earlier run left behind.
test("system tar unpacks into a new, empty folder whose contents are moved into place", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "diarization-extract-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const outside = fs.mkdtempSync(path.join(os.tmpdir(), "diarization-outside-"));
  t.after(() => fs.rmSync(outside, { recursive: true, force: true }));
  // What an earlier run could leave in the models folder: a link out of it.
  fs.symlinkSync(outside, path.join(dir, "keep"));
  fs.writeFileSync(path.join(dir, "embedding.onnx"), "kept");

  const manager = new DiarizationManager();
  const seen = [];
  manager._runSystemTar = async (_archivePath, destDir) => {
    seen.push({ destDir, entries: fs.readdirSync(destDir) });
    fs.mkdirSync(path.join(destDir, "root"));
    fs.writeFileSync(path.join(destDir, "root", "model.onnx"), "model");
  };

  await manager._extractTarBz2(path.join(dir, "segmentation.tar.bz2"), dir);

  assert.equal(seen.length, 1);
  assert.notEqual(seen[0].destDir, dir);
  assert.equal(path.dirname(seen[0].destDir), dir);
  assert.deepEqual(seen[0].entries, []);
  assert.equal(fs.readFileSync(path.join(dir, "root", "model.onnx"), "utf8"), "model");
  assert.equal(fs.readFileSync(path.join(dir, "embedding.onnx"), "utf8"), "kept");
  assert.deepEqual(fs.readdirSync(outside), []);
  assert.deepEqual(fs.readdirSync(dir).sort(), ["embedding.onnx", "keep", "root"]);
});
