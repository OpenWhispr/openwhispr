const { spawn } = require("child_process");
const fs = require("fs");
const path = require("path");
const debugLogger = require("./debugLogger");
const { createAbortError } = require("./abortError");

let cachedFFmpegPath = null;

function getFFmpegPath() {
  if (cachedFFmpegPath) return cachedFFmpegPath;

  try {
    let ffmpegPath = require("ffmpeg-static");
    ffmpegPath = path.normalize(ffmpegPath);

    if (process.platform === "win32" && !ffmpegPath.endsWith(".exe")) {
      ffmpegPath += ".exe";
    }

    // Try unpacked ASAR path first (production builds unpack ffmpeg-static)
    const unpackedPath = ffmpegPath.includes("app.asar")
      ? ffmpegPath.replace(/app\.asar([/\\])/, "app.asar.unpacked$1")
      : null;

    if (unpackedPath && fs.existsSync(unpackedPath)) {
      if (process.platform !== "win32") {
        try {
          fs.accessSync(unpackedPath, fs.constants.X_OK);
        } catch {
          try {
            fs.chmodSync(unpackedPath, 0o755);
          } catch (chmodErr) {
            debugLogger.warn("Failed to chmod FFmpeg", { error: chmodErr.message });
          }
        }
      }
      cachedFFmpegPath = unpackedPath;
      return unpackedPath;
    }

    // Try original path (development or if not in ASAR). An in-asar path passes
    // existsSync but can never be spawned, so fall through to system FFmpeg instead.
    if (!unpackedPath && fs.existsSync(ffmpegPath)) {
      if (process.platform !== "win32") {
        try {
          fs.accessSync(ffmpegPath, fs.constants.X_OK);
        } catch {
          debugLogger.debug("FFmpeg exists but not executable", { ffmpegPath });
          throw new Error("Not executable");
        }
      }
      cachedFFmpegPath = ffmpegPath;
      return ffmpegPath;
    }
  } catch (err) {
    debugLogger.debug("Bundled FFmpeg not available", { error: err.message });
  }

  const systemCandidates =
    process.platform === "darwin"
      ? ["/opt/homebrew/bin/ffmpeg", "/usr/local/bin/ffmpeg"]
      : process.platform === "win32"
        ? ["C:\\ffmpeg\\bin\\ffmpeg.exe"]
        : ["/usr/bin/ffmpeg", "/usr/local/bin/ffmpeg"];

  for (const candidate of systemCandidates) {
    if (fs.existsSync(candidate)) {
      cachedFFmpegPath = candidate;
      return candidate;
    }
  }

  const pathEnv = process.env.PATH || "";
  const pathSep = process.platform === "win32" ? ";" : ":";
  const pathDirs = pathEnv.split(pathSep).map((entry) => entry.replace(/^"|"$/g, ""));
  const pathBinary = process.platform === "win32" ? "ffmpeg.exe" : "ffmpeg";

  for (const dir of pathDirs) {
    if (!dir) continue;
    const candidate = path.join(dir, pathBinary);
    if (!fs.existsSync(candidate)) continue;
    if (process.platform !== "win32") {
      try {
        fs.accessSync(candidate, fs.constants.X_OK);
      } catch {
        continue;
      }
    }
    cachedFFmpegPath = candidate;
    return candidate;
  }

  debugLogger.debug("FFmpeg not found");
  return null;
}

function isWavFormat(buffer) {
  if (!buffer || buffer.length < 12) return false;

  return (
    buffer[0] === 0x52 && // R
    buffer[1] === 0x49 && // I
    buffer[2] === 0x46 && // F
    buffer[3] === 0x46 && // F
    buffer[8] === 0x57 && // W
    buffer[9] === 0x41 && // A
    buffer[10] === 0x56 && // V
    buffer[11] === 0x45 // E
  );
}

// Shared spawn/abort/exit handling for the one-shot conversions below. Resolves
// once ffmpeg exits cleanly and has written a non-empty output file.
function runFFmpegConversion(args, outputPath, { signal } = {}) {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }

    const ffmpegPath = getFFmpegPath();
    if (!ffmpegPath) {
      reject(
        new Error(
          "FFmpeg not found - the bundled FFmpeg is missing from this install and no system FFmpeg was found on PATH; reinstalling OpenWhispr should fix this"
        )
      );
      return;
    }

    const proc = spawn(ffmpegPath, [...args, "-y", outputPath], {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let stderr = "";

    const onAbort = () => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // an uncaught throw here would escape the abort dispatch
      }
      reject(createAbortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    proc.stderr.on("data", (data) => {
      stderr += data.toString();
    });

    proc.on("error", (error) => {
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) return;
      reject(new Error(`FFmpeg process error: ${error.message}`));
    });

    proc.on("close", (code) => {
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) return;
      if (code !== 0) {
        const stderrPreview = stderr.slice(-500).trim();
        debugLogger.debug("FFmpeg conversion failed", { code, stderr: stderrPreview });
        reject(
          new Error(`FFmpeg exited with code ${code}${stderrPreview ? `: ${stderrPreview}` : ""}`)
        );
        return;
      }

      if (!fs.existsSync(outputPath)) {
        reject(new Error("FFmpeg conversion produced no output file"));
        return;
      }

      const stats = fs.statSync(outputPath);
      if (stats.size === 0) {
        reject(
          Object.assign(new Error("FFmpeg conversion produced empty output file"), {
            code: "FFMPEG_EMPTY_OUTPUT",
          })
        );
        return;
      }

      debugLogger.debug("FFmpeg conversion complete", { outputSize: stats.size });
      resolve();
    });
  });
}

// Exact sample counts for duration-limited STT requests, including headerless WebM.
function convertToPcm16(inputPath, outputPath, options = {}) {
  return runFFmpegConversion(
    // Only self-contained media: a playlist disguised as audio must never load another file.
    [
      "-protocol_whitelist",
      "file",
      "-format_whitelist",
      "wav,w64,mp3,aac,ac3,aiff,au,ogg,flac,wv,ape,mov,matroska,webm,amr,asf,caf,avi,mpeg,mpegts",
      "-i",
      inputPath,
      // Use the default audio track, as convertToWav does for speaker detection.
      "-vn",
      "-ar",
      "16000",
      "-ac",
      "1",
      "-f",
      "s16le",
    ],
    outputPath,
    options
  );
}

function convertToWav(inputPath, outputPath, options = {}) {
  const { sampleRate = 16000, channels = 1, signal } = options;

  debugLogger.debug("Converting audio with FFmpeg", {
    input: inputPath,
    output: outputPath,
    sampleRate,
    channels,
  });

  return runFFmpegConversion(
    ["-i", inputPath, "-ar", String(sampleRate), "-ac", String(channels), "-c:a", "pcm_s16le"],
    outputPath,
    { signal }
  );
}

// Mono 16 kHz MP3 with any video stream dropped: the same shape as the cloud
// chunks, accepted by every provider, and small enough for their upload caps.
function convertToMp3(inputPath, outputPath, options = {}) {
  const { audioBitrate = "64k", minimumDurationSeconds, signal } = options;

  debugLogger.debug("Re-encoding audio to MP3 with FFmpeg", {
    input: inputPath,
    output: outputPath,
    audioBitrate,
  });

  return runFFmpegConversion(
    [
      "-i",
      inputPath,
      "-vn",
      ...(minimumDurationSeconds ? ["-af", `apad=whole_dur=${minimumDurationSeconds}`] : []),
      "-c:a",
      "libmp3lame",
      "-b:a",
      audioBitrate,
      "-ar",
      "16000",
      "-ac",
      "1",
    ],
    outputPath,
    { signal }
  );
}

// AAC in an MP4 container, mono 16 kHz at 32 kbps: about 4 KB per second, so a
// two-hour recording fits well inside a 50 MB encoded request body.
function convertToM4a(inputPath, outputPath, options = {}) {
  const { audioBitrate = "32k", signal } = options;

  debugLogger.debug("Re-encoding audio to AAC m4a with FFmpeg", {
    input: inputPath,
    output: outputPath,
    audioBitrate,
  });

  return runFFmpegConversion(
    [
      "-i",
      inputPath,
      "-vn",
      "-c:a",
      "aac",
      "-b:a",
      audioBitrate,
      "-ar",
      "16000",
      "-ac",
      "1",
      "-f",
      "mp4",
    ],
    outputPath,
    { signal }
  );
}

let reencodeSequence = 0;

// Buffer in, buffer out. convertToWav works on paths, but retry paths hold
// recordings in memory and should not repeat the temp-file handling.
async function convertBufferToWav(audioBuffer, options = {}) {
  const { getSafeTempDir } = require("./safeTempDir");
  const tempDir = getSafeTempDir();
  // process.pid is constant within a process and Date.now() only has
  // millisecond resolution, so concurrent retries need a sequence suffix.
  const stamp = `${Date.now()}-${process.pid}-${++reencodeSequence}`;
  const inputPath = path.join(tempDir, `ow-reencode-${stamp}.input`);
  const outputPath = path.join(tempDir, `ow-reencode-${stamp}.wav`);

  try {
    fs.writeFileSync(inputPath, audioBuffer, { mode: 0o600 });
    await convertToWav(inputPath, outputPath, { sampleRate: 16000, channels: 1, ...options });
    return fs.readFileSync(outputPath);
  } finally {
    for (const filePath of [inputPath, outputPath]) {
      try {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      } catch {
        // A stale temp file should not hide the transcription result or error.
      }
    }
  }
}

function parseWavFormat(wavBuffer) {
  if (!isWavFormat(wavBuffer)) return null;

  let offset = 12; // Skip RIFF header (4) + size (4) + WAVE (4)
  while (offset < wavBuffer.length - 8) {
    const chunkId = wavBuffer.toString("ascii", offset, offset + 4);
    const chunkSize = wavBuffer.readUInt32LE(offset + 4);

    if (chunkId === "fmt ") {
      return {
        audioFormat: wavBuffer.readUInt16LE(offset + 8),
        channels: wavBuffer.readUInt16LE(offset + 10),
        sampleRate: wavBuffer.readUInt32LE(offset + 12),
        bitsPerSample: wavBuffer.readUInt16LE(offset + 22),
      };
    }

    // RIFF chunks are word-aligned; chunkSize excludes the padding byte.
    offset += 8 + chunkSize + (chunkSize % 2);
  }

  return null;
}

// Local engines take 16 kHz mono PCM16 WAV as-is; anything else goes through FFmpeg.
function isPcm16Mono16kWav(buffer) {
  const format = parseWavFormat(buffer);
  return (
    format?.audioFormat === 1 &&
    format.channels === 1 &&
    format.sampleRate === 16000 &&
    format.bitsPerSample === 16
  );
}

function wavToFloat32Samples(wavBuffer) {
  if (!isWavFormat(wavBuffer)) {
    throw new Error("Buffer is not a valid WAV file");
  }

  // Parse WAV header to find data chunk
  let offset = 12; // Skip RIFF header (4) + size (4) + WAVE (4)
  let dataOffset = -1;
  let dataSize = 0;
  let bitsPerSample = 16;

  while (offset < wavBuffer.length - 8) {
    const chunkId = wavBuffer.toString("ascii", offset, offset + 4);
    const chunkSize = wavBuffer.readUInt32LE(offset + 4);

    if (chunkId === "fmt ") {
      bitsPerSample = wavBuffer.readUInt16LE(offset + 22);
    } else if (chunkId === "data") {
      dataOffset = offset + 8;
      dataSize = chunkSize;
      break;
    }

    // RIFF chunks are word-aligned; chunkSize excludes the padding byte.
    offset += 8 + chunkSize + (chunkSize % 2);
  }

  if (dataOffset < 0) {
    throw new Error("WAV data chunk not found");
  }

  const bytesPerSample = bitsPerSample / 8;
  const numSamples = Math.floor(dataSize / bytesPerSample);
  const float32 = Buffer.alloc(numSamples * 4);

  for (let i = 0; i < numSamples; i++) {
    const sampleOffset = dataOffset + i * bytesPerSample;
    const intVal =
      bitsPerSample === 16 ? wavBuffer.readInt16LE(sampleOffset) : wavBuffer.readInt8(sampleOffset);
    const maxVal = bitsPerSample === 16 ? 32768 : 128;
    float32.writeFloatLE(intVal / maxVal, i * 4);
  }

  return float32;
}

function computeFloat32RMS(float32Buffer) {
  const numSamples = float32Buffer.length / 4;
  if (numSamples === 0) return 0;

  let sumSquares = 0;
  for (let i = 0; i < numSamples; i++) {
    const val = float32Buffer.readFloatLE(i * 4);
    sumSquares += val * val;
  }

  return Math.sqrt(sumSquares / numSamples);
}

function parseFfmpegDuration(stderr) {
  const match = stderr?.match(/Duration:\s*(\d+):([0-5]\d):([0-5]\d(?:\.\d+)?)/);
  if (!match) return null;
  return Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
}

function splitAudioFile(inputPath, outputDir, options = {}) {
  // audioOnly drops any video track and the file's tags. Without it ffmpeg
  // keeps the video stream, turns every frame into a PNG and embeds one in the
  // first piece, which costs minutes on a long screen recording, and copies the
  // tags (titles, comments, a phone video's location) into every piece. Off by
  // default so the Cloud upload path keeps its current behaviour.
  const { segmentDuration = 600, audioBitrate = "128k", signal, audioOnly = false } = options;

  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(createAbortError());
      return;
    }

    const ffmpegPath = getFFmpegPath();
    if (!ffmpegPath) {
      reject(new Error("FFmpeg not found - required for audio splitting"));
      return;
    }

    const outputPattern = path.join(outputDir, "chunk-%03d.mp3");

    const args = [
      "-i",
      inputPath,
      ...(audioOnly ? ["-vn", "-map_metadata", "-1"] : []),
      "-f",
      "segment",
      "-segment_time",
      String(segmentDuration),
      "-c:a",
      "libmp3lame",
      "-b:a",
      audioBitrate,
      "-ar",
      "16000",
      "-ac",
      "1",
      "-y",
      outputPattern,
    ];

    debugLogger.debug("Splitting audio with FFmpeg", {
      input: inputPath,
      outputDir,
      segmentDuration,
      audioBitrate,
    });

    const proc = spawn(ffmpegPath, args, {
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });

    let stderr = "";

    const onAbort = () => {
      try {
        proc.kill("SIGKILL");
      } catch {
        // an uncaught throw here would escape the abort dispatch
      }
      reject(createAbortError());
    };
    signal?.addEventListener("abort", onAbort, { once: true });

    proc.stderr.on("data", (data) => {
      stderr += data.toString();
    });

    proc.on("error", (error) => {
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) return;
      reject(new Error(`FFmpeg split error: ${error.message}`));
    });

    // The kill lands here as a non-zero exit; returning early keeps a cancel
    // from being logged and reported as an ffmpeg failure.
    proc.on("close", (code) => {
      signal?.removeEventListener("abort", onAbort);
      if (signal?.aborted) return;
      if (code !== 0) {
        const stderrPreview = stderr.slice(-500).trim();
        debugLogger.debug("FFmpeg split failed", { code, stderr: stderrPreview });
        reject(
          new Error(
            `FFmpeg split exited with code ${code}${stderrPreview ? `: ${stderrPreview}` : ""}`
          )
        );
        return;
      }

      const chunks = fs
        .readdirSync(outputDir)
        .filter((f) => f.startsWith("chunk-") && f.endsWith(".mp3"))
        .sort()
        .map((f) => path.join(outputDir, f));

      if (chunks.length === 0) {
        reject(new Error("FFmpeg split produced no output files"));
        return;
      }

      const durationSeconds = parseFfmpegDuration(stderr);
      debugLogger.debug("FFmpeg split complete", { chunkCount: chunks.length, durationSeconds });
      resolve({ chunkPaths: chunks, durationSeconds });
    });
  });
}

async function mergeAudioSegments(segments) {
  if (!Array.isArray(segments) || segments.length === 0) {
    throw new Error("At least one audio segment is required");
  }
  if (segments.length === 1) return Buffer.from(segments[0].buffer);

  const ffmpegPath = getFFmpegPath();
  if (!ffmpegPath) throw new Error("FFmpeg not found - required for audio segment recovery");

  const { getSafeTempDir } = require("./safeTempDir");
  const tempDir = fs.mkdtempSync(path.join(getSafeTempDir(), "openwhispr-audio-merge-"));
  const outputPath = path.join(tempDir, "merged.webm");
  try {
    const inputPaths = segments.map((segment, index) => {
      const mimeType = segment.mimeType || "audio/webm";
      const extension = mimeType.includes("ogg")
        ? "ogg"
        : mimeType.includes("mp4")
          ? "m4a"
          : "webm";
      const inputPath = path.join(tempDir, `segment-${index}.${extension}`);
      fs.writeFileSync(inputPath, Buffer.from(segment.buffer), { mode: 0o600 });
      return inputPath;
    });

    const filters = inputPaths.map(
      (_, index) =>
        `[${index}:a]aresample=16000,aformat=sample_fmts=fltp:channel_layouts=mono[s${index}]`
    );
    filters.push(
      `${inputPaths.map((_, index) => `[s${index}]`).join("")}concat=n=${inputPaths.length}:v=0:a=1[out]`
    );

    await new Promise((resolve, reject) => {
      const args = inputPaths.flatMap((inputPath) => ["-i", inputPath]);
      args.push(
        "-filter_complex",
        filters.join(";"),
        "-map",
        "[out]",
        "-c:a",
        "libopus",
        "-b:a",
        "64k",
        "-y",
        outputPath
      );
      const proc = spawn(ffmpegPath, args, {
        stdio: ["ignore", "pipe", "pipe"],
        windowsHide: true,
      });
      let stderr = "";
      proc.stderr.on("data", (data) => {
        stderr += data.toString();
      });
      proc.on("error", (error) => reject(new Error(`FFmpeg process error: ${error.message}`)));
      proc.on("close", (code) => {
        if (code !== 0) {
          const preview = stderr.slice(-500).trim();
          reject(
            new Error(`FFmpeg audio merge exited with code ${code}${preview ? `: ${preview}` : ""}`)
          );
          return;
        }
        resolve();
      });
    });

    return fs.readFileSync(outputPath);
  } finally {
    fs.rmSync(tempDir, { recursive: true, force: true });
  }
}

function clearCache() {
  cachedFFmpegPath = null;
}

// Buffer in, buffer out, for the Zoom Scribe transcode fallback.
async function convertBufferToM4a(audioBuffer, options = {}) {
  const { getSafeTempDir } = require("./safeTempDir");
  const tempDir = getSafeTempDir();
  const stamp = `${Date.now()}-${process.pid}-${++reencodeSequence}`;
  const inputPath = path.join(tempDir, `ow-reencode-${stamp}.input`);
  const outputPath = path.join(tempDir, `ow-reencode-${stamp}.m4a`);

  try {
    fs.writeFileSync(inputPath, audioBuffer);
    await convertToM4a(inputPath, outputPath, options);
    return fs.readFileSync(outputPath);
  } finally {
    for (const filePath of [inputPath, outputPath]) {
      try {
        if (fs.existsSync(filePath)) fs.unlinkSync(filePath);
      } catch {
        // A stale temp file should not hide the transcription result or error.
      }
    }
  }
}

module.exports = {
  getFFmpegPath,
  isWavFormat,
  parseWavFormat,
  isPcm16Mono16kWav,
  convertToWav,
  convertToPcm16,
  convertBufferToWav,
  convertToMp3,
  convertToM4a,
  convertBufferToM4a,
  splitAudioFile,
  parseFfmpegDuration,
  wavToFloat32Samples,
  computeFloat32RMS,
  mergeAudioSegments,
  clearCache,
};
