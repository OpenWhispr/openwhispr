const fs = require("fs");
const path = require("path");
const {
  EMBEDDING_MODEL_FILE,
  SEGMENTATION_MODEL_FILE,
  SILERO_VAD_MODEL_FILE,
} = require("../constants/speakerDetection.json");

const REQUIRED_DIARIZATION_MODEL_FILES = [
  SEGMENTATION_MODEL_FILE,
  EMBEDDING_MODEL_FILE,
  SILERO_VAD_MODEL_FILE,
];

function hasCompleteDiarizationModels(dir, fsImpl = fs) {
  if (!dir) return false;
  return REQUIRED_DIARIZATION_MODEL_FILES.every((relPath) =>
    fsImpl.existsSync(path.join(dir, ...relPath.split("/")))
  );
}

function getDevDiarizationModelsDir() {
  return path.resolve(__dirname, "..", "..", "resources", "bin", "diarization-models");
}

module.exports = {
  REQUIRED_DIARIZATION_MODEL_FILES,
  hasCompleteDiarizationModels,
  getDevDiarizationModelsDir,
};
