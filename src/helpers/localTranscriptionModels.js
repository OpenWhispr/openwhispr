const fs = require("node:fs");
const { registryData, listRunnableLocalModels } = require("../models/registryData.js");
const { getModelType, isCohereModelType } = require("./parakeetModelInfo");

function failedStatus(model, error) {
  return { model, success: false, downloaded: false, error: error.message, code: error.code };
}

// Exact probes throw when storage cannot be read. An inventory retains that
// failure on the affected row so other models can still be selected.
async function listSpeechModelInventory(manager, modelNames) {
  const models = [];
  for (const model of modelNames) {
    try {
      models.push(await manager.checkModelStatus(model));
    } catch (error) {
      const row = failedStatus(model, error);
      // A failed read can still leave a model the user can delete. Check its
      // own path independently; a catalog or storage failure proves no presence.
      try {
        if (fs.existsSync(manager.getModelPath(model))) row.filesPresent = true;
      } catch {}
      models.push(row);
    }
  }
  return { models, cache_dir: manager.getModelsDir(), success: true };
}

// The CLI's default comes from the pre-warming settings that main owns.
function listLocalTranscriptionModels({ whisperManager, parakeetManager, env = process.env }) {
  const configuredProvider = env.LOCAL_TRANSCRIPTION_PROVIDER || "";
  const configuredModel =
    configuredProvider === "whisper" ? env.LOCAL_WHISPER_MODEL || "" : env.PARAKEET_MODEL || "";
  const models = [];
  for (const [section, manager] of [
    ["whisperModels", whisperManager],
    ["parakeetModels", parakeetManager],
  ]) {
    for (const [model] of listRunnableLocalModels(section)) {
      const provider =
        section === "whisperModels"
          ? "whisper"
          : isCohereModelType(getModelType(model))
            ? "cohere"
            : "nvidia";
      const row = {
        provider,
        model,
        default: provider === configuredProvider && model === configuredModel,
      };
      try {
        const downloaded = manager.isModelDownloaded(model);
        // A retired model is offered by the CLI only while its files remain.
        if (downloaded || Object.hasOwn(registryData[section], model))
          models.push({ ...row, downloaded });
      } catch (error) {
        models.push({ ...row, ...failedStatus(model, error) });
      }
    }
  }
  return models;
}

module.exports = { listLocalTranscriptionModels, listSpeechModelInventory };
