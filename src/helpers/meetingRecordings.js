const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const { randomBytes } = require("crypto");
const debugLogger = require("./debugLogger");
const { recordingExpiresAt } = require("./meetingRecordingTimeline");

const MANIFEST = "manifest.json";
const CAPTURE_RATE = 24000;
const CAPTURE_BYTES_PER_MS = 48;
const READ_RATE = 16000;
const TRACK_SOURCES = ["system", "mic"];

const safeId = (value) => /^[A-Za-z0-9_-]{1,80}$/.test(String(value ?? ""));

function runFfmpeg(ffmpegPath, args, { collect = false, signal } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, args, { stdio: ["ignore", "pipe", "pipe"], windowsHide: true });
    const chunks = [];
    let stderr = "";
    const onAbort = () => child.kill("SIGKILL");
    signal?.addEventListener?.("abort", onAbort, { once: true });
    child.stdout.on("data", (chunk) => {
      if (collect) chunks.push(chunk);
    });
    child.stderr.on("data", (chunk) => {
      stderr = (stderr + chunk.toString()).slice(-2000);
    });
    child.on("error", reject);
    child.on("close", (code) => {
      signal?.removeEventListener?.("abort", onAbort);
      if (code === 0) resolve(collect ? Buffer.concat(chunks) : null);
      else reject(new Error(`ffmpeg exited with ${code}: ${stderr.trim().split("\n").pop()}`));
    });
  });
}

function pcm16ToFloat32(buffer) {
  const count = Math.floor(buffer.length / 2);
  const out = new Float32Array(count);
  for (let i = 0; i < count; i++) out[i] = buffer.readInt16LE(i * 2) / 32768;
  return out;
}

class MeetingRecordings {
  constructor({ rootDir, ffmpegPath, now = () => Date.now() }) {
    this.rootDir = rootDir;
    this.ffmpegPath = ffmpegPath;
    this.now = now;
    this.pending = new Map();
  }

  _ffmpeg() {
    return typeof this.ffmpegPath === "function" ? this.ffmpegPath() : this.ffmpegPath;
  }

  _noteDir(noteId) {
    return path.join(this.rootDir, String(noteId));
  }

  _dir(noteId, recordingId) {
    return path.join(this._noteDir(noteId), String(recordingId));
  }

  _writeManifest(manifest) {
    const dir = this._dir(manifest.noteId, manifest.id);
    fs.mkdirSync(dir, { recursive: true });
    const target = path.join(dir, MANIFEST);
    const temp = `${target}.${process.pid}.tmp`;
    fs.writeFileSync(temp, JSON.stringify(manifest));
    fs.renameSync(temp, target);
  }

  _readManifest(noteId, recordingId) {
    if (!safeId(noteId) || !safeId(recordingId)) return null;
    try {
      const raw = fs.readFileSync(path.join(this._dir(noteId, recordingId), MANIFEST), "utf8");
      const manifest = JSON.parse(raw);
      return manifest && manifest.id === String(recordingId) ? manifest : null;
    } catch {
      return null;
    }
  }

  stage({ noteId, sessionId = null, tracks = [] }) {
    if (noteId == null || !safeId(noteId)) return null;
    const usable = tracks.filter((track) => {
      if (!TRACK_SOURCES.includes(track?.source) || !track.pcmPath) return false;
      try {
        return fs.statSync(track.pcmPath).size > 0;
      } catch {
        return false;
      }
    });
    if (usable.length === 0) return null;
    const recordingId = `${this.now()}-${randomBytes(3).toString("hex")}`;
    const dir = this._dir(noteId, recordingId);
    fs.mkdirSync(dir, { recursive: true });
    const manifest = {
      version: 1,
      id: recordingId,
      noteId: Number(noteId),
      sessionId,
      createdAt: this.now(),
      status: "staged",
      startMs: null,
      lineRanges: {},
      tracks: {},
    };
    for (const track of usable) {
      const staged = path.join(dir, `${track.source}.pcm`);
      try {
        fs.linkSync(track.pcmPath, staged);
      } catch {
        fs.copyFileSync(track.pcmPath, staged);
      }
      const snapshot = track.clock?.snapshot?.() ?? {};
      const firstSampleAt = snapshot.firstSampleAt ?? track.startedAt ?? null;
      manifest.tracks[track.source] = {
        file: `${track.source}.ogg`,
        firstSampleAt: Number.isFinite(firstSampleAt) ? firstSampleAt : null,
        gaps: Array.isArray(snapshot.gaps) ? snapshot.gaps : [],
        durationMs: Math.floor(fs.statSync(staged).size / CAPTURE_BYTES_PER_MS),
      };
    }
    this._writeManifest(manifest);
    this.pending.set(recordingId, { manifest, ready: null });
    return recordingId;
  }

  setTimeline(recordingId, { startMs = null, lineRanges = {} } = {}) {
    const entry = this.pending.get(recordingId);
    const manifest = entry?.manifest ?? this._findManifest(recordingId);
    if (!manifest) return false;
    manifest.startMs = Number.isFinite(startMs) ? startMs : manifest.startMs;
    manifest.lineRanges = { ...(manifest.lineRanges || {}), ...(lineRanges || {}) };
    this._writeManifest(manifest);
    return true;
  }

  _findManifest(recordingId) {
    if (!safeId(recordingId)) return null;
    for (const noteId of this._noteIds()) {
      const manifest = this._readManifest(noteId, recordingId);
      if (manifest) return manifest;
    }
    return null;
  }

  _noteIds() {
    try {
      return fs
        .readdirSync(this.rootDir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory() && safeId(entry.name))
        .map((entry) => entry.name);
    } catch {
      return [];
    }
  }

  finalize(recordingId) {
    const entry = this.pending.get(recordingId);
    if (entry?.ready) return entry.ready;
    const manifest = entry?.manifest ?? this._findManifest(recordingId);
    if (!manifest) return Promise.resolve(null);
    const ready = this._encode(manifest).finally(() => this.pending.delete(recordingId));
    this.pending.set(recordingId, { manifest, ready });
    return ready;
  }

  async _encode(manifest) {
    const dir = this._dir(manifest.noteId, manifest.id);
    for (const [source, track] of Object.entries(manifest.tracks)) {
      const pcm = path.join(dir, `${source}.pcm`);
      const out = path.join(dir, track.file);
      if (!fs.existsSync(pcm)) continue;
      try {
        await runFfmpeg(this._ffmpeg(), [
          "-hide_banner",
          "-loglevel",
          "error",
          "-y",
          "-f",
          "s16le",
          "-ar",
          String(CAPTURE_RATE),
          "-ac",
          "1",
          "-i",
          pcm,
          "-c:a",
          "libopus",
          "-b:a",
          "24k",
          "-application",
          "voip",
          out,
        ]);
      } catch (error) {
        debugLogger.warn(
          "Meeting recording encode failed",
          { source, error: error.message },
          "meeting"
        );
        fs.rmSync(out, { force: true });
        delete manifest.tracks[source];
      }
      try {
        fs.rmSync(pcm, { force: true });
      } catch (error) {
        debugLogger.warn(
          "Meeting recording capture file could not be removed",
          { source, error: error.message },
          "meeting"
        );
      }
    }
    if (!this._exists(manifest.noteId, manifest.id)) return null;
    if (Object.keys(manifest.tracks).length === 0) {
      fs.rmSync(dir, { recursive: true, force: true });
      return null;
    }
    manifest.status = "ready";
    this._writeManifest(manifest);
    return manifest;
  }

  _exists(noteId, recordingId) {
    return fs.existsSync(this._dir(noteId, recordingId));
  }

  async whenReady(recordingId) {
    const entry = this.pending.get(recordingId);
    if (entry?.ready) return entry.ready;
    const manifest = entry?.manifest ?? this._findManifest(recordingId);
    if (!manifest) return null;
    if (manifest.status === "ready") return manifest;
    return this.finalize(recordingId);
  }

  getManifest(noteId, recordingId) {
    const entry = this.pending.get(recordingId);
    if (entry && String(entry.manifest.noteId) === String(noteId)) return entry.manifest;
    return this._readManifest(noteId, recordingId);
  }

  listForNote(noteId) {
    if (!safeId(noteId)) return [];
    let names = [];
    try {
      names = fs.readdirSync(this._noteDir(noteId));
    } catch {
      return [];
    }
    return names
      .map((name) => this.getManifest(noteId, name))
      .filter(Boolean)
      .sort((a, b) => a.createdAt - b.createdAt);
  }

  listAll() {
    return this._noteIds().flatMap((noteId) => this.listForNote(noteId));
  }

  async readRange(noteId, recordingId, source, offsetMs, durationMs, { format = "wav" } = {}) {
    const manifest = this.getManifest(noteId, recordingId);
    const track = manifest?.tracks?.[source];
    if (!track || !(durationMs > 0)) return null;
    const startSec = Math.max(0, offsetMs) / 1000;
    const durationSec = durationMs / 1000;
    const output =
      format === "f32"
        ? ["-f", "s16le", "-acodec", "pcm_s16le"]
        : ["-f", "wav", "-acodec", "pcm_s16le"];
    const result = await this._runOnTrack(
      manifest,
      source,
      (input) => [
        "-hide_banner",
        "-loglevel",
        "error",
        "-ss",
        startSec.toFixed(3),
        "-t",
        durationSec.toFixed(3),
        ...input,
        "-ac",
        "1",
        "-ar",
        String(READ_RATE),
        ...output,
        "pipe:1",
      ],
      { collect: true }
    );
    if (!result) return null;
    return format === "f32" ? pcm16ToFloat32(result.output) : result.output;
  }

  async _runOnTrack(manifest, source, buildArgs, options) {
    const input = this._inputArgs(manifest, source);
    if (!input) return null;
    try {
      return { output: await runFfmpeg(this._ffmpeg(), buildArgs(input), options) };
    } catch (error) {
      const retry = this._inputArgs(manifest, source);
      if (!retry || retry.join(" ") === input.join(" ")) throw error;
      return { output: await runFfmpeg(this._ffmpeg(), buildArgs(retry), options) };
    }
  }

  _inputArgs(manifest, source) {
    const track = manifest?.tracks?.[source];
    if (!track) return null;
    const dir = this._dir(manifest.noteId, manifest.id);
    const raw = path.join(dir, `${source}.pcm`);
    if (fs.existsSync(raw)) {
      return ["-f", "s16le", "-ar", String(CAPTURE_RATE), "-ac", "1", "-i", raw];
    }
    const encoded = path.join(dir, track.file);
    return fs.existsSync(encoded) ? ["-i", encoded] : null;
  }

  async writeClip(noteId, recordingId, source, offsetMs, durationMs, outPath) {
    const manifest = this.getManifest(noteId, recordingId);
    if (!this._inputArgs(manifest, source)) return false;
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const result = await this._runOnTrack(manifest, source, (input) => [
      "-hide_banner",
      "-loglevel",
      "error",
      "-y",
      "-ss",
      (Math.max(0, offsetMs) / 1000).toFixed(3),
      "-t",
      (durationMs / 1000).toFixed(3),
      ...input,
      "-ac",
      "1",
      "-c:a",
      "libopus",
      "-b:a",
      "24k",
      "-application",
      "voip",
      outPath,
    ]);
    return Boolean(result);
  }

  deleteNote(noteId) {
    if (!safeId(noteId)) return;
    for (const [recordingId, entry] of this.pending) {
      if (String(entry.manifest.noteId) === String(noteId)) this.pending.delete(recordingId);
    }
    fs.rmSync(this._noteDir(noteId), { recursive: true, force: true });
  }

  deleteRecording(noteId, recordingId) {
    if (!safeId(noteId) || !safeId(recordingId)) return;
    this.pending.delete(recordingId);
    fs.rmSync(this._dir(noteId, recordingId), { recursive: true, force: true });
  }

  expiresAt(manifest, retentionDays) {
    return recordingExpiresAt(manifest?.createdAt, retentionDays);
  }

  sweep(retentionDays, now = this.now()) {
    let deleted = 0;
    for (const noteId of this._noteIds()) {
      let names = [];
      try {
        names = fs.readdirSync(this._noteDir(noteId));
      } catch {
        continue;
      }
      for (const name of names) {
        if (this.pending.has(name)) continue;
        const manifest = this._readManifest(noteId, name);
        const dir = path.join(this._noteDir(noteId), name);
        if (!manifest) {
          if (safeId(name)) {
            try {
              const stat = fs.statSync(dir);
              if (stat.isDirectory() && now - stat.mtimeMs > 24 * 60 * 60 * 1000) {
                fs.rmSync(dir, { recursive: true, force: true });
              }
            } catch {}
          }
          continue;
        }
        const expiresAt = recordingExpiresAt(manifest.createdAt, retentionDays);
        if (expiresAt != null && expiresAt <= now) {
          fs.rmSync(dir, { recursive: true, force: true });
          deleted += 1;
        }
      }
      try {
        if (fs.readdirSync(this._noteDir(noteId)).length === 0) {
          fs.rmdirSync(this._noteDir(noteId));
        }
      } catch {}
    }
    return deleted;
  }

  deleteOrphans(liveNoteIds) {
    const keep = new Set([...liveNoteIds].map(String));
    let removed = 0;
    for (const noteId of this._noteIds()) {
      if (keep.has(noteId)) continue;
      this.deleteNote(noteId);
      removed += 1;
    }
    return removed;
  }

  async recover() {
    const staged = this.listAll().filter((manifest) => manifest.status === "staged");
    for (const manifest of staged) {
      if (this.pending.has(manifest.id)) continue;
      await this.finalize(manifest.id).catch((error) =>
        debugLogger.warn("Meeting recording recovery failed", { error: error.message }, "meeting")
      );
    }
    return staged.length;
  }
}

module.exports = { MeetingRecordings, pcm16ToFloat32, runFfmpeg, CAPTURE_BYTES_PER_MS };
