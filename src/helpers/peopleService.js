const { EMBEDDING_VERSION } = require("../constants/speakerDetection.json");
const {
  SELF_KEY,
  buildPeople,
  lineKey,
  normalizeEmail,
  personVoice,
  prepareNote,
  profileKey,
  sortPeople,
  suggestionsFor,
} = require("./peopleDirectory");
const { cosine, toFloat32 } = require("./voiceMatcher");
const {
  lineEpochRange,
  manifestForLine,
  toEpoch,
  trackRange,
} = require("./meetingRecordingTimeline");

const LINE_MARGIN_MS = 250;
const MAX_LINE_AUDIO_MS = 60000;
const YOU = "You";

const sameName = (a, b) =>
  Boolean(a && b) && String(a).trim().toLowerCase() === String(b).trim().toLowerCase();

function parseSegments(transcript) {
  if (typeof transcript !== "string" || !transcript.startsWith("[")) return null;
  try {
    const parsed = JSON.parse(transcript);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function lockToName(segment, name) {
  const next = {
    ...segment,
    speakerName: name,
    speakerNameFromUser: true,
    speakerIsPlaceholder: false,
    speakerLocked: true,
    speakerLockSource: "user",
    speakerStatus: "locked",
  };
  delete next.suggestedName;
  delete next.suggestedProfileId;
  return next;
}

function personError(code) {
  const error = new Error(code);
  error.code = code;
  return error;
}

class PeopleService {
  constructor({
    database,
    recordings,
    voiceClips,
    getRetentionDays = () => 30,
    isNoteRecording = () => false,
    onNoteChanged = () => {},
    similarity = cosine,
  }) {
    this.database = database;
    this.recordings = recordings;
    this.voiceClips = voiceClips;
    this.getRetentionDays = getRetentionDays;
    this.isNoteRecording = isNoteRecording;
    this.onNoteChanged = onNoteChanged;
    this.similarity = similarity;
  }

  get db() {
    return this.database.db;
  }

  get voice() {
    return this.database.voice;
  }

  _context() {
    const voice = this.voice;
    const clipsByProfile = voice.clipEmbeddingsByProfile(EMBEDDING_VERSION);
    const profiles = this.db
      .prepare(
        "SELECT id, display_name, email, embedding, embedding_version, is_self FROM speaker_profiles"
      )
      .all()
      .map((profile) => ({
        id: profile.id,
        display_name: profile.display_name,
        email: profile.email,
        is_self: profile.is_self,
        voice:
          profile.embedding_version === EMBEDDING_VERSION ? toFloat32(profile.embedding) : null,
        clipEmbeddings: clipsByProfile.get(profile.id) ?? [],
      }));
    const notes = this.db
      .prepare(
        "SELECT id, title, created_at, participants, transcript, folder_id, space_id FROM notes WHERE deleted_at IS NULL AND transcript IS NOT NULL AND transcript != '' ORDER BY created_at DESC"
      )
      .all()
      .map(prepareNote);
    const mappingsByNote = new Map();
    for (const row of this.db
      .prepare("SELECT note_id, speaker_id, profile_id, display_name FROM speaker_mappings")
      .all()) {
      if (!mappingsByNote.has(row.note_id)) mappingsByNote.set(row.note_id, new Map());
      mappingsByNote.get(row.note_id).set(row.speaker_id, row);
    }
    const manifestsByNote = new Map();
    for (const manifest of this.recordings.listAll()) {
      if (!manifestsByNote.has(manifest.noteId)) manifestsByNote.set(manifest.noteId, []);
      manifestsByNote.get(manifest.noteId).push(manifest);
    }
    const embeddingsByNote = new Map();
    for (const row of this.db
      .prepare(
        "SELECT note_id, speaker_id, embedding FROM note_speaker_embeddings WHERE embedding_version = ?"
      )
      .all(EMBEDDING_VERSION)) {
      const embedding = toFloat32(row.embedding);
      if (!embedding) continue;
      if (!embeddingsByNote.has(row.note_id)) embeddingsByNote.set(row.note_id, new Map());
      embeddingsByNote.get(row.note_id).set(row.speaker_id, embedding);
    }
    const people = sortPeople(
      buildPeople({
        profiles,
        states: voice.voiceStates(EMBEDDING_VERSION),
        notes,
        mappingsByNote,
        manifestsByNote,
        retentionDays: this.getRetentionDays(),
      })
    );
    const profileById = new Map(profiles.map((profile) => [profile.id, profile]));
    for (const person of people) {
      const profile = person.profileId != null ? profileById.get(person.profileId) : null;
      person.voice = profile?.voice ?? null;
      person.clipEmbeddings = profile?.clipEmbeddings ?? [];
    }
    const reviewedByNote = new Map();
    return {
      people,
      notes,
      noteById: new Map(notes.map((note) => [note.id, note])),
      suggestionContext: {
        notes,
        mappingsByNote,
        manifestsByNote,
        embeddingsByNote,
        similarity: this.similarity,
        isRejected: (keys, noteId, options) => voice.isRejected(keys, noteId, options),
        reviewedKeys: (noteId) => {
          if (!reviewedByNote.has(noteId))
            reviewedByNote.set(noteId, voice.reviewedLineKeys(noteId));
          return reviewedByNote.get(noteId);
        },
        hasClip: (noteId, recordingId, source, start, end) =>
          voice.hasClipFor(null, noteId, recordingId, source, start, end),
        voices: people.map((person) => ({ key: person.key, voice: personVoice(person) })),
      },
    };
  }

  _summary(person, suggestions) {
    return {
      key: person.key,
      profileId: person.profileId,
      name: person.name,
      email: person.email,
      isSelf: person.isSelf,
      state: person.state,
      clipCount: person.clipCount,
      clipMeetings: person.clipMeetings,
      review: person.review,
      meetingCount: person.meetingCount,
      lastMetAt: person.lastMetAt,
      suggestionCount: suggestions.length,
    };
  }

  list() {
    const ctx = this._context();
    return ctx.people.map((person) =>
      this._summary(person, suggestionsFor(person, ctx.suggestionContext))
    );
  }

  get(key) {
    const ctx = this._context();
    const person = ctx.people.find((entry) => entry.key === key);
    if (!person) return null;
    const suggestions = suggestionsFor(person, ctx.suggestionContext);
    const clips =
      person.profileId == null
        ? []
        : this.voice.listClips(person.profileId).map((clip) => ({
            id: clip.id,
            noteId: clip.note_id,
            noteTitle: ctx.noteById.get(clip.note_id)?.title ?? null,
            text: clip.text || "",
            source: clip.source,
            durationMs:
              Number.isFinite(clip.end_ms) && Number.isFinite(clip.start_ms)
                ? clip.end_ms - clip.start_ms
                : null,
            createdAt: clip.created_at,
          }));
    return {
      ...this._summary(person, suggestions),
      meetings: person.meetings,
      clips,
      suggestions,
    };
  }

  _readTranscript(noteId) {
    const note = this.database.getNote(noteId);
    if (!note) throw personError("note_not_found");
    const segments = parseSegments(note.transcript);
    if (!segments) throw personError("line_not_found");
    return { note, segments };
  }

  _writeTranscript(noteId, segments) {
    const result = this.database.updateNote(noteId, { transcript: JSON.stringify(segments) });
    if (result?.success === false) throw personError(result.error || "note_not_saved");
    this.onNoteChanged(noteId, result?.note ?? this.database.getNote(noteId));
  }

  _resolveTarget(person, answer) {
    if (answer === "yes") {
      return {
        profileId: person.profileId,
        name: person.isSelf ? YOU : person.name,
        email: person.email,
        isSelf: person.isSelf,
      };
    }
    if (answer && typeof answer === "object") {
      const isSelf = Boolean(answer.isSelf);
      const name = isSelf ? YOU : String(answer.name || "").trim();
      if (!name) throw personError("missing_name");
      return {
        profileId: Number.isInteger(answer.profileId) ? answer.profileId : null,
        name,
        email: normalizeEmail(answer.email),
        isSelf,
      };
    }
    return null;
  }

  _existingProfileId(target) {
    if (target.isSelf) return this.voice.getSelfProfile()?.id ?? null;
    if (target.profileId != null) return target.profileId;
    return this.database.linkSpeakerProfile(target.name, target.email, null)?.id ?? null;
  }

  async answer({ key, suggestion, answer }) {
    if (!suggestion || !Number.isInteger(suggestion.noteId)) throw personError("bad_suggestion");
    const ctx = this._context();
    const person = ctx.people.find((entry) => entry.key === key);
    if (!person) throw personError("person_not_found");
    const noteId = suggestion.noteId;
    if (this.isNoteRecording(noteId)) throw personError("recording");
    const { segments } = this._readTranscript(noteId);

    if (answer === "not") {
      if (suggestion.kind === "speaker") {
        this.voice.addRejection({
          personKey: person.key,
          profileId: person.profileId,
          noteId,
          speakerId: suggestion.speakerId,
        });
        return { success: true };
      }
      const segment = segments.find((entry) => lineKey(entry) === suggestion.lineKey);
      if (!segment) throw personError("line_not_found");
      this.voice.addRejection({
        personKey: person.key,
        profileId: person.profileId,
        noteId,
        lineKey: suggestion.lineKey,
      });
      const appWasPerson =
        (person.profileId != null && suggestion.appProfileId === person.profileId) ||
        sameName(suggestion.appLabel, person.isSelf ? YOU : person.name);
      if (appWasPerson && person.profileId != null) {
        this.voice.addReview({
          noteId,
          lineKey: suggestion.lineKey,
          appProfileId: person.profileId,
          appLabel: suggestion.appLabel ?? null,
          appConfidence: suggestion.certainty,
        });
      }
      return { success: true };
    }

    const target = this._resolveTarget(person, answer);
    if (!target) throw personError("bad_answer");
    const otherLines = (speakerId) =>
      segments
        .filter((entry) => !speakerId || entry.speaker !== speakerId)
        .map(({ source, timestamp, endTimestamp, text, recordingId }) => ({
          source,
          timestamp,
          ...(Number.isFinite(endTimestamp) ? { end: endTimestamp } : {}),
          text,
          recordingId,
        }));
    const asLine = (entry) => ({
      source: entry.source,
      timestamp: entry.timestamp,
      ...(Number.isFinite(entry.endTimestamp) ? { end: entry.endTimestamp } : {}),
      text: entry.text,
      recordingId: entry.recordingId,
    });

    if (suggestion.kind === "speaker") {
      const speakerId = suggestion.speakerId;
      if (!speakerId || !segments.some((entry) => entry.speaker === speakerId)) {
        throw personError("line_not_found");
      }
      const existingProfileId = this._existingProfileId(target);
      this.database.setSpeakerMapping(
        noteId,
        speakerId,
        target.isSelf ? null : existingProfileId,
        target.name
      );
      const lockedElsewhere = (entry) =>
        Boolean(
          (entry.speakerLocked || entry.speakerLockSource === "user") &&
          entry.speakerName &&
          !sameName(entry.speakerName, target.name)
        );
      const named = segments.filter(
        (entry) => entry.speaker === speakerId && !lockedElsewhere(entry)
      );
      const next = segments.map((entry) =>
        named.includes(entry) ? lockToName(entry, target.name) : entry
      );
      this._writeTranscript(noteId, next);
      const result = await this.voiceClips.confirm({
        noteId,
        person: { ...target, displayName: target.name, profileId: existingProfileId },
        scope: "speaker",
        lines: named.map(asLine),
        otherLines: [
          ...otherLines(speakerId),
          ...segments
            .filter((entry) => entry.speaker === speakerId && lockedElsewhere(entry))
            .map(asLine),
        ],
      });
      const profileId = result?.profileId ?? existingProfileId;
      if (profileId != null && !target.isSelf && existingProfileId == null) {
        this.database.setSpeakerMapping(noteId, speakerId, profileId, target.name);
      }
      if (profileId != null && person.email) {
        this.voice.claimEmailRejections(person.email, profileId);
      }
      return { success: true, profileId, clipIds: result?.clipIds ?? [] };
    }

    const index = segments.findIndex((entry) => lineKey(entry) === suggestion.lineKey);
    if (index < 0) throw personError("line_not_found");
    const segment = segments[index];
    const next = [...segments];
    next[index] = { ...lockToName(segment, target.name), speakerReviewed: true };
    this._writeTranscript(noteId, next);
    const existingProfileId = this._existingProfileId(target);
    const result = await this.voiceClips.confirm({
      noteId,
      person: { ...target, displayName: target.name, profileId: existingProfileId },
      scope: "line",
      lines: [asLine(segment)],
      otherLines: otherLines(null).filter((_, position) => position !== index),
    });
    const profileId = result?.profileId ?? existingProfileId;
    const appProfileId =
      suggestion.appProfileId ??
      (sameName(suggestion.appLabel, target.name) && profileId != null ? profileId : null);
    this.voice.addReview({
      noteId,
      lineKey: suggestion.lineKey,
      appProfileId,
      appLabel: suggestion.appLabel ?? null,
      appConfidence: suggestion.certainty,
      answerProfileId: profileId,
      answerLabel: target.name,
    });
    if (profileId != null && answer === "yes" && person.email) {
      this.voice.claimEmailRejections(person.email, profileId);
    }
    return { success: true, profileId, clipIds: result?.clipIds ?? [] };
  }

  _profileIdForLabel(label) {
    const name = String(label || "").trim();
    if (!name) return null;
    if (sameName(name, YOU)) return this.voice.getSelfProfile()?.id ?? null;
    return this.database._findSpeakerProfile(name, null, null)?.id ?? null;
  }

  recordReview({
    noteId,
    line,
    appProfileId = null,
    appLabel = null,
    appConfidence = null,
    answer,
  }) {
    if (!Number.isInteger(noteId) || !line) return { success: false };
    const target = answer?.isSelf
      ? { isSelf: true, name: YOU }
      : { name: String(answer?.name || "").trim(), email: normalizeEmail(answer?.email) };
    const answerProfileId = target.isSelf
      ? (this.voice.getSelfProfile()?.id ?? null)
      : Number.isInteger(answer?.profileId)
        ? answer.profileId
        : target.name
          ? (this.database.linkSpeakerProfile(target.name, target.email, null)?.id ?? null)
          : null;
    const resolvedAppProfileId =
      appProfileId ??
      (target.isSelf && sameName(appLabel, YOU) ? answerProfileId : null) ??
      (sameName(appLabel, target.name) ? answerProfileId : null) ??
      this._profileIdForLabel(appLabel);
    this.voice.addReview({
      noteId,
      lineKey: lineKey(line),
      appProfileId: resolvedAppProfileId,
      appLabel,
      appConfidence,
      answerProfileId,
      answerLabel: target.name || null,
    });
    return { success: true };
  }

  removeClip(clipId) {
    const clip = this.voiceClips.removeClip(clipId);
    return { success: Boolean(clip) };
  }

  readClip(clipId) {
    const result = this.voiceClips.readClip(clipId);
    if (!result) return null;
    return { mimeType: "audio/ogg", data: result.data };
  }

  deletePerson(key) {
    const ctx = this._context();
    const person = ctx.people.find((entry) => entry.key === key);
    if (!person || person.profileId == null) return { success: false, error: "person_not_found" };
    const notes = this.db
      .prepare("SELECT DISTINCT note_id FROM speaker_mappings WHERE profile_id = ?")
      .all(person.profileId)
      .map((row) => row.note_id);
    const result = this.database.deleteSpeakerProfile(person.profileId);
    this.voiceClips.removeFiles(result?.clipFiles ?? []);
    for (const noteId of notes) this.onNoteChanged(noteId, this.database.getNote(noteId));
    return { success: Boolean(result?.deleted) };
  }

  merge(fromKey, intoKey) {
    const ctx = this._context();
    const from = ctx.people.find((entry) => entry.key === fromKey);
    const into = ctx.people.find((entry) => entry.key === intoKey);
    if (!from || !into || from.key === into.key)
      return { success: false, error: "person_not_found" };
    if (from.profileId == null || into.profileId == null) {
      return { success: false, error: "no_voice" };
    }
    const profile = this.database.mergeSpeakerProfilesById(into.profileId, from.profileId);
    return { success: true, profileId: profile?.id ?? into.profileId };
  }

  recordingInfo(noteId) {
    const retentionDays = this.getRetentionDays();
    const recordings = this.recordings.listForNote(noteId).map((manifest) => ({
      id: manifest.id,
      createdAt: manifest.createdAt,
      status: manifest.status,
      expiresAt: this.recordings.expiresAt(manifest, retentionDays),
      sources: Object.keys(manifest.tracks || {}),
    }));
    return { retentionDays, recordings };
  }

  async lineAudio(noteId, line, nextLine = null) {
    if (!Number.isInteger(noteId) || !line || !line.source) return null;
    const manifests = this.recordings.listForNote(noteId);
    const manifest = manifestForLine(manifests, line);
    if (!manifest || !manifest.tracks?.[line.source]) return null;
    const nextStart =
      nextLine &&
      nextLine.source === line.source &&
      manifestForLine(manifests, nextLine) === manifest
        ? nextLine.timestamp
        : null;
    const startEpoch = toEpoch(manifest, line.timestamp);
    const endEpoch = toEpoch(manifest, line.end);
    const range =
      startEpoch != null && endEpoch != null && endEpoch > startEpoch
        ? { start: startEpoch, end: endEpoch }
        : lineEpochRange(manifest, line, nextStart);
    if (!range) return null;
    const start = range.start - LINE_MARGIN_MS;
    const end = Math.min(range.end + LINE_MARGIN_MS, range.start + MAX_LINE_AUDIO_MS);
    const window = trackRange(manifest, line.source, start, end);
    if (!window) return null;
    const data = await this.recordings.readRange(
      noteId,
      manifest.id,
      line.source,
      window.offsetMs,
      window.durationMs,
      { format: "wav" }
    );
    if (!data || data.length === 0) return null;
    return { mimeType: "audio/wav", data, durationMs: window.durationMs };
  }
}

module.exports = { PeopleService, SELF_KEY, profileKey };
