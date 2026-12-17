const test = require("node:test");
const assert = require("node:assert/strict");
const WhisperManager = require("../../src/helpers/whisper");
const ParakeetManager = require("../../src/helpers/parakeet");
const WhisperServer = require("../../src/helpers/whisperServer");
const ParakeetWsServer = require("../../src/helpers/parakeetWsServer");
const LlamaServer = require("../../src/helpers/llamaServer");

test("a server stopped before its request answers not running", async () => {
  const whisperServer = new WhisperServer();
  const parakeetServer = new ParakeetWsServer();
  const llamaServer = new LlamaServer();
  await assert.rejects(whisperServer.transcribe(Buffer.alloc(1)), (error) => {
    assert.equal(error.code, undefined);
    assert.match(error.message, /not running/);
    return true;
  });
  await assert.rejects(parakeetServer.transcribe(Buffer.alloc(1), 16000), (error) => {
    assert.equal(error.code, undefined);
    assert.match(error.message, /not running/);
    return true;
  });
  await assert.rejects(llamaServer.inference([]), (error) => {
    assert.equal(error.code, undefined);
    assert.match(error.message, /not running/);
    return true;
  });
});

test("a blank speech model reaches the engine default", async (t) => {
  const os = require("node:os");
  const path = require("node:path");
  const fs = require("node:fs");
  const modelsDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "blank-model-"));
  t.after(() => fs.rmSync(modelsDirectory, { recursive: true, force: true }));

  const whisper = new WhisperManager();
  whisper.getModelsDir = () => modelsDirectory;
  fs.writeFileSync(whisper.getModelPath("base"), "weights");
  whisper.serverManager.isAvailable = () => true;
  let whisperModel;
  whisper.transcribeViaServer = async (_audio, model) => {
    whisperModel = model;
    return { success: true, text: "" };
  };
  await whisper.transcribeLocalWhisper(Buffer.alloc(1), {});
  assert.equal(whisperModel, "base");

  const parakeet = new ParakeetManager();
  parakeet.serverManager.isAvailable = () => true;
  let checkedModel;
  parakeet.serverManager.isModelDownloaded = (model) => {
    checkedModel = model;
    return false;
  };
  await assert.rejects(parakeet.transcribeLocalParakeet(Buffer.alloc(1), {}), /not downloaded/);
  assert.equal(checkedModel, "parakeet-tdt-0.6b-v3");
});
