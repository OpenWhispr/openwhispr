const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const debugLogger = require("./debugLogger");
const { convertToMp3, convertToWav: convertFileToWav } = require("./ffmpegUtils");
const { getSafeTempDir } = require("./safeTempDir");

// Containers every transcription provider we post to accepts as-is. Anything
// else the upload picker admits is re-encoded to MP3 before it leaves the app,
// so a .mov or .aiff upload never reaches a provider that would reject it.
const AUDIO_MIME_TYPES = {
  mp3: "audio/mpeg",
  wav: "audio/wav",
  m4a: "audio/mp4",
  webm: "audio/webm",
  ogg: "audio/ogg",
  oga: "audio/ogg",
  flac: "audio/flac",
  aac: "audio/aac",
  opus: "audio/ogg",
};

// Subset accepted natively by WAV/MP3/FLAC-only servers (e.g. llama-server).
// Containers outside this set (.webm, .ogg, .m4a, .aac, .mov, etc.) convert to
// 16 kHz mono WAV when WAV compatibility mode is enabled. Keep in sync with
// ACCEPTED_CONTAINERS in src/utils/audioContainer.ts.
const WAV_COMPATIBLE_EXTENSIONS = new Set(["wav", "mp3", "flac"]);

function uploadExtension(filePath) {
  return path.extname(filePath).slice(1).toLowerCase();
}

function providerContentType(filePath) {
  return AUDIO_MIME_TYPES[uploadExtension(filePath)] || "audio/mpeg";
}

async function transcodeToTempFile(sourcePath, targetExt, transcodeFn, signal) {
  const tempPath = path.join(
    getSafeTempDir(),
    `ow-upload-${Date.now()}-${crypto.randomBytes(4).toString("hex")}.${targetExt}`
  );
  try {
    await transcodeFn(sourcePath, tempPath, signal);
  } catch (error) {
    try {
      fs.rmSync(tempPath, { force: true });
    } catch {}
    throw error;
  }
  return {
    path: tempPath,
    cleanup() {
      try {
        fs.rmSync(tempPath, { force: true });
      } catch {}
    },
  };
}

// Resolves to the path to upload plus a cleanup for any temp file it created.
async function prepareProviderUpload(
  sourcePath,
  { signal, convertToWav = false, sizeCapBytes = null } = {}
) {
  const ext = uploadExtension(sourcePath);
  const nativeContainer = Object.hasOwn(AUDIO_MIME_TYPES, ext);
  if (convertToWav) {
    if (WAV_COMPATIBLE_EXTENSIONS.has(ext)) {
      return { path: sourcePath, cleanup() {} };
    }
    try {
      const wavUpload = await transcodeToTempFile(
        sourcePath,
        "wav",
        (input, output, abortSignal) =>
          convertFileToWav(input, output, { sampleRate: 16000, channels: 1, signal: abortSignal }),
        signal
      );
      if (sizeCapBytes != null && fs.statSync(wavUpload.path).size > sizeCapBytes) {
        wavUpload.cleanup();
        debugLogger.warn("WAV upload exceeded size cap; falling back to compressed container", {
          ext,
          sizeCapBytes,
        });
        if (nativeContainer) {
          return { path: sourcePath, cleanup() {} };
        }
        // Non-native media (e.g. .mov/.mp4) cannot be sent raw; MP3 is accepted
        // by WAV/MP3/FLAC-only endpoints and stays ~4x smaller than 16 kHz WAV.
        return transcodeToTempFile(
          sourcePath,
          "mp3",
          (input, output, abortSignal) => convertToMp3(input, output, { signal: abortSignal }),
          signal
        );
      }
      return wavUpload;
    } catch (error) {
      // Fail open on already-uploadable containers (matching live dictation and
      // retry) unless the caller cancelled, while still failing loudly for
      // non-native media like .mov that providers cannot ingest raw.
      if (nativeContainer && !signal?.aborted && error?.name !== "AbortError") {
        debugLogger.warn("WAV re-encode failed on upload; uploading original container", {
          ext,
          error: error?.message,
        });
        return { path: sourcePath, cleanup() {} };
      }
      throw error;
    }
  }

  if (nativeContainer) {
    return { path: sourcePath, cleanup() {} };
  }

  return transcodeToTempFile(
    sourcePath,
    "mp3",
    (input, output, abortSignal) => convertToMp3(input, output, { signal: abortSignal }),
    signal
  );
}

module.exports = { AUDIO_MIME_TYPES, providerContentType, prepareProviderUpload };
