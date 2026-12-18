const fs = require("fs");
const path = require("path");
const { randomUUID } = require("crypto");
const debugLogger = require("./debugLogger");
const { EMBEDDING_VERSION } = require("../constants/speakerDetection.json");
const {
  isEpoch,
  lineEpochRange,
  manifestForLine,
  trackRange,
} = require("./meetingRecordingTimeline");
const { cosine, normalizeVoice, scorePersonVoice } = require("./voiceMatcher");

const MIN_CLIP_MS = 1500;
const MAX_CLEAN_LINE_MS = 20000;
const MAX_CLIP_MS = 10000;
const MAX_SPEAKER_CLIPS = 3;
const SPREAD_MS = 30000;
const MIN_CLIP_RMS = 0.004;
const MAX_SPEAKER_CANDIDATES = 6;
const SAME_VOICE_FLOOR = 0.3;

const float32ToBuffer = (vector) =>
  Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);

function overlaps(a, b) {
  return a.start < b.end && b.start < a.end;
}

function talkedOver(line, other) {
  if (!overlaps(line, other)) return false;
  return other.source === line.source || line.source === "mic";
}

function selectCleanLines(candidates, others = [], { max = MAX_SPEAKER_CLIPS } = {}) {
  const clean = candidates.filter((line) => {
    const duration = line.end - line.start;
    if (!(duration >= MIN_CLIP_MS) || duration > MAX_CLEAN_LINE_MS) return false;
    return !others.some((other) => talkedOver(line, other));
  });
  const ranked = clean
    .map((line) => ({ line, quality: Math.min(line.end - line.start, 8000) }))
    .sort((a, b) => b.quality - a.quality || a.line.start - b.line.start)
    .map((entry) => entry.line);
  const picked = [];
  for (const line of ranked) {
    if (picked.length >= max) break;
    if (picked.every((other) => Math.abs(other.start - line.start) >= SPREAD_MS)) picked.push(line);
  }
  for (const line of ranked) {
    if (picked.length >= max) break;
    if (!picked.includes(line)) picked.push(line);
  }
  return picked.sort((a, b) => a.start - b.start);
}

function clipWindow(range) {
  const duration = range.end - range.start;
  if (duration <= MAX_CLIP_MS) return range;
  const middle = (range.start + range.end) / 2;
  return { start: middle - MAX_CLIP_MS / 2, end: middle + MAX_CLIP_MS / 2 };
}

function rms(samples) {
  if (!samples?.length) return 0;
  let sum = 0;
  for (let i = 0; i < samples.length; i++) sum += samples[i] * samples[i];
  return Math.sqrt(sum / samples.length);
}

class VoiceClipService {
  constructor({ database, recordings, embedder, clipsDir, version = EMBEDDING_VERSION }) {
    this.database = database;
    this.recordings = recordings;
    this.embedder = embedder;
    this.clipsDir = clipsDir;
    this.version = version;
    this._queues = new Map();
  }

  get voice() {
    return this.database.voice;
  }

  _manifestFor(noteId, line) {
    if (line.recordingId) return this.recordings.getManifest(noteId, line.recordingId);
    return manifestForLine(this.recordings.listForNote(noteId), line);
  }

  _withRanges(noteId, lines) {
    const bySource = new Map();
    for (const [index, line] of lines.entries()) {
      const list = bySource.get(line.source) ?? [];
      list.push({ ...line, _index: index });
      bySource.set(line.source, list);
    }
    const resolved = new Array(lines.length).fill(null);
    for (const list of bySource.values()) {
      const withManifest = list
        .map((line) => ({ line, manifest: this._manifestFor(noteId, line) }))
        .filter((entry) => entry.manifest);
      const timed = withManifest
        .map((entry) => ({
          ...entry,
          at: isEpoch(entry.line.timestamp)
            ? entry.line.timestamp
            : (entry.manifest.startMs ?? 0) + entry.line.timestamp * 1000,
        }))
        .sort((a, b) => a.at - b.at);
      timed.forEach((entry, index) => {
        const next = timed[index + 1];
        const nextStart =
          next && next.manifest.id === entry.manifest.id ? next.line.timestamp : null;
        const range = Number.isFinite(entry.line.end)
          ? {
              start: entry.at,
              end: isEpoch(entry.line.end)
                ? entry.line.end
                : (entry.manifest.startMs ?? 0) + entry.line.end * 1000,
            }
          : lineEpochRange(entry.manifest, entry.line, nextStart);
        if (range) {
          const { _index, ...line } = entry.line;
          resolved[_index] = { ...line, ...range, manifest: entry.manifest };
        }
      });
    }
    return resolved;
  }

  needsRecording(noteId, lines) {
    return lines.some((line) => !this._manifestFor(noteId, line));
  }

  _resolveProfile(person) {
    if (person.profileId != null) {
      const row = this.database.db
        .prepare("SELECT * FROM speaker_profiles WHERE id = ?")
        .get(person.profileId);
      if (row) return row;
    }
    if (person.isSelf) return this.voice.getSelfProfile();
    if (!person.displayName) return null;
    return this.database._findSpeakerProfile(person.displayName, person.email, null) || null;
  }

  _createProfile(person, embedding) {
    const buffer = float32ToBuffer(embedding);
    if (person.isSelf) {
      return this.voice.ensureSelfProfile(buffer, {
        email: person.email || null,
        version: this.version,
      });
    }
    return this.database.upsertSpeakerProfile(
      person.displayName,
      person.email || null,
      buffer,
      null
    );
  }

  async _cutClip(noteId, line) {
    const window = clipWindow(line);
    if (window.end - window.start < MIN_CLIP_MS) return null;
    const range = trackRange(line.manifest, line.source, window.start, window.end);
    if (!range || range.durationMs < MIN_CLIP_MS) return null;
    const samples = await this.recordings.readRange(
      noteId,
      line.manifest.id,
      line.source,
      range.offsetMs,
      range.durationMs,
      { format: "f32" }
    );
    if (!samples || rms(samples) < MIN_CLIP_RMS) return null;
    const embedding = normalizeVoice(
      await this.embedder.extractEmbeddingFromSamples(samples, { minSeconds: MIN_CLIP_MS / 1000 })
    );
    if (!embedding) return null;
    return { window, range, embedding };
  }

  async _saveClip(noteId, profile, line, cut, origin) {
    const filePath = path.join(this.clipsDir, String(profile.id), `${randomUUID()}.ogg`);
    const written = await this.recordings.writeClip(
      noteId,
      line.manifest.id,
      line.source,
      cut.range.offsetMs,
      cut.range.durationMs,
      filePath
    );
    if (!written) return null;
    return this.voice.addClip({
      profileId: profile.id,
      noteId,
      recordingId: line.manifest.id,
      source: line.source,
      startMs: cut.window.start,
      endMs: cut.window.end,
      text: typeof line.text === "string" ? line.text.slice(0, 500) : null,
      filePath,
      embedding: float32ToBuffer(cut.embedding),
      embeddingVersion: this.version,
      origin,
    });
  }

  confirm(request) {
    const key = String(request?.noteId);
    const previous = this._queues.get(key) ?? Promise.resolve();
    const run = previous.then(() => this._confirm(request));
    const settled = run.catch(() => {});
    this._queues.set(key, settled);
    void settled.then(() => {
      if (this._queues.get(key) === settled) this._queues.delete(key);
    });
    return run;
  }

  _dropOtherPeoplesClips(noteId, lines, profileId) {
    const removed = [];
    for (const line of lines) {
      for (const clip of this.voice.clipsCovering(
        noteId,
        line.manifest.id,
        line.source,
        line.start,
        line.end
      )) {
        if (clip.profile_id === profileId || removed.includes(clip.id)) continue;
        if (this.removeClip(clip.id)) removed.push(clip.id);
      }
    }
    return removed;
  }

  _sameVoice(cuts, profile) {
    const clipEmbeddings = profile ? this.voice.clipEmbeddings(profile.id, this.version) : [];
    if (clipEmbeddings.length > 0) {
      return cuts.filter(
        (entry) => scorePersonVoice(entry.cut.embedding, { clipEmbeddings }) >= SAME_VOICE_FLOOR
      );
    }
    if (cuts.length <= 1) return cuts;
    return cuts.filter((entry) => {
      const agreeing = cuts.filter(
        (other) =>
          other !== entry && cosine(entry.cut.embedding, other.cut.embedding) >= SAME_VOICE_FLOOR
      ).length;
      return agreeing * 2 >= cuts.length - 1;
    });
  }

  async _speakerCuts(noteId, ranged, others, profile) {
    const preferred = selectCleanLines(ranged, others);
    const pool = [
      ...preferred,
      ...selectCleanLines(ranged, others, { max: MAX_SPEAKER_CANDIDATES }).filter(
        (line) => !preferred.includes(line)
      ),
    ];
    const cuts = [];
    for (const line of pool) {
      if (
        profile &&
        this.voice.hasClipFor(
          profile.id,
          noteId,
          line.manifest.id,
          line.source,
          line.start,
          line.end
        )
      ) {
        continue;
      }
      try {
        const cut = await this._cutClip(noteId, line);
        if (cut) cuts.push({ line, cut });
      } catch (error) {
        debugLogger.warn("Voice clip failed", { error: error.message }, "speaker");
      }
    }
    return this._sameVoice(cuts, profile)
      .slice(0, MAX_SPEAKER_CLIPS)
      .sort((a, b) => a.line.start - b.line.start);
  }

  async _lineCuts(noteId, ranged, others, profile) {
    const line = ranged[0];
    if (!line || others.some((other) => talkedOver(line, other))) return [];
    if (
      profile &&
      this.voice.hasClipFor(profile.id, noteId, line.manifest.id, line.source, line.start, line.end)
    ) {
      return [];
    }
    try {
      const cut = await this._cutClip(noteId, line);
      return cut ? [{ line, cut }] : [];
    } catch (error) {
      debugLogger.warn("Voice clip failed", { error: error.message }, "speaker");
      return [];
    }
  }

  async _confirm({
    noteId,
    person,
    scope = "line",
    lines = [],
    otherLines = [],
    queueIfMissing = false,
  }) {
    const result = {
      profileId: person?.profileId ?? null,
      clipIds: [],
      removedClipIds: [],
      queued: false,
    };
    if (noteId == null || !person || (!person.displayName && !person.isSelf && !person.profileId)) {
      return result;
    }
    const usable = lines.filter((line) => line && Number.isFinite(line.timestamp) && line.source);
    if (usable.length === 0) return result;

    if (queueIfMissing && this.needsRecording(noteId, usable)) {
      const profile = this._resolveProfile(person);
      this.voice.queueConfirmation({
        noteId,
        person: { ...person, profileId: profile?.id ?? person.profileId ?? null },
        scope,
        lines: usable,
        otherLines,
      });
      return { ...result, profileId: profile?.id ?? result.profileId, queued: true };
    }

    const context = otherLines.filter(
      (line) => line && Number.isFinite(line.timestamp) && line.source
    );
    const all = this._withRanges(noteId, [...usable, ...context]);
    const ranged = all.slice(0, usable.length).filter(Boolean);
    const others = all.slice(usable.length).filter(Boolean);

    let profile = this._resolveProfile(person);
    result.removedClipIds = this._dropOtherPeoplesClips(
      noteId,
      scope === "speaker" ? ranged : ranged.slice(0, 1),
      profile?.id ?? null
    );
    const cuts =
      scope === "speaker"
        ? await this._speakerCuts(noteId, ranged, others, profile)
        : await this._lineCuts(noteId, ranged, others, profile);
    for (const { line, cut } of cuts) {
      try {
        if (!profile) profile = this._createProfile(person, cut.embedding);
        if (!profile) break;
        const clip = await this._saveClip(noteId, profile, line, cut, scope);
        if (clip) result.clipIds.push(clip.id);
      } catch (error) {
        debugLogger.warn("Voice clip failed", { error: error.message }, "speaker");
      }
    }
    if (profile) {
      result.profileId = profile.id;
      if (result.clipIds.length > 0) this.voice.recomputeProfileVoice(profile.id, this.version);
    }
    return result;
  }

  async processPending(noteId) {
    let processed = 0;
    for (const pending of this.voice.pendingConfirmations(noteId)) {
      if (this.needsRecording(noteId, pending.lines)) continue;
      try {
        await this.confirm({
          noteId,
          person: pending.person,
          scope: pending.scope,
          lines: pending.lines,
          otherLines: pending.otherLines,
        });
        processed += 1;
      } catch (error) {
        debugLogger.warn("Queued voice confirmation failed", { error: error.message }, "speaker");
      }
      this.voice.finishConfirmation(pending.id);
    }
    return processed;
  }

  dropPending(noteId) {
    this.voice.dropConfirmationsForNote(noteId);
  }

  removeFiles(paths) {
    for (const filePath of paths || []) {
      if (!filePath || !this._insideClipsDir(filePath)) continue;
      fs.rmSync(filePath, { force: true });
    }
  }

  _insideClipsDir(filePath) {
    const relative = path.relative(this.clipsDir, filePath);
    return relative && !relative.startsWith("..") && !path.isAbsolute(relative);
  }

  removeClip(clipId) {
    const clip = this.voice.deleteClip(clipId);
    if (!clip) return null;
    this.removeFiles([clip.file_path]);
    const recomputed = this.voice.recomputeProfileVoice(clip.profile_id, this.version);
    if (!recomputed && this.voice.listClips(clip.profile_id).length === 0) {
      this.voice.forgetProfileVoice(clip.profile_id);
    }
    return clip;
  }

  readClip(clipId) {
    const clip = this.voice.getClip(clipId);
    if (!clip || !this._insideClipsDir(clip.file_path)) return null;
    try {
      return { clip, data: fs.readFileSync(clip.file_path) };
    } catch {
      return null;
    }
  }

  async rebuildEmbeddings() {
    const stale = this.voice
      .allClips()
      .filter(
        (clip) => clip.embedding_version !== this.version && this._insideClipsDir(clip.file_path)
      );
    const touched = new Set();
    for (const clip of stale) {
      try {
        const samples = await this._decodeClip(clip.file_path);
        const embedding = normalizeVoice(
          await this.embedder.extractEmbeddingFromSamples(samples, {
            minSeconds: MIN_CLIP_MS / 1000,
          })
        );
        if (!embedding) continue;
        this.voice.updateClipEmbedding(clip.id, float32ToBuffer(embedding), this.version);
        touched.add(clip.profile_id);
      } catch (error) {
        debugLogger.warn("Voice clip re-embedding failed", { error: error.message }, "speaker");
      }
    }
    for (const profileId of touched) this.voice.recomputeProfileVoice(profileId, this.version);
    return touched.size;
  }

  async _decodeClip(filePath) {
    const { runFfmpeg, pcm16ToFloat32 } = require("./meetingRecordings");
    const ffmpeg =
      typeof this.recordings.ffmpegPath === "function"
        ? this.recordings.ffmpegPath()
        : this.recordings.ffmpegPath;
    const buffer = await runFfmpeg(
      ffmpeg,
      [
        "-hide_banner",
        "-loglevel",
        "error",
        "-i",
        filePath,
        "-ac",
        "1",
        "-ar",
        "16000",
        "-f",
        "s16le",
        "pipe:1",
      ],
      { collect: true }
    );
    return pcm16ToFloat32(buffer);
  }
}

module.exports = {
  MAX_CLIP_MS,
  MIN_CLIP_MS,
  VoiceClipService,
  clipWindow,
  selectCleanLines,
};
