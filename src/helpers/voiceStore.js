const { meanVoice, reviewScore, toFloat32, voiceState } = require("./voiceMatcher");

const float32ToBuffer = (vector) =>
  Buffer.from(vector.buffer, vector.byteOffset, vector.byteLength);

function addColumn(db, sql) {
  try {
    db.exec(sql);
  } catch (error) {
    if (!/duplicate column/i.test(error.message)) throw error;
  }
}

function ensureVoiceSchema(db) {
  addColumn(db, "ALTER TABLE speaker_profiles ADD COLUMN is_self INTEGER NOT NULL DEFAULT 0");
  db.exec(`
    CREATE TABLE IF NOT EXISTS voice_clips (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      profile_id INTEGER NOT NULL,
      note_id INTEGER,
      recording_id TEXT,
      source TEXT,
      start_ms INTEGER,
      end_ms INTEGER,
      text TEXT,
      file_path TEXT NOT NULL,
      embedding BLOB,
      embedding_version INTEGER,
      origin TEXT NOT NULL DEFAULT 'line',
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  db.exec("CREATE INDEX IF NOT EXISTS idx_voice_clips_profile ON voice_clips(profile_id)");
  db.exec(`
    CREATE TABLE IF NOT EXISTS voice_rejections (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      person_key TEXT NOT NULL,
      profile_id INTEGER,
      note_id INTEGER,
      line_key TEXT,
      speaker_id TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  db.exec(
    "CREATE INDEX IF NOT EXISTS idx_voice_rejections_person ON voice_rejections(person_key, note_id)"
  );
  db.exec(`
    CREATE TABLE IF NOT EXISTS voice_reviews (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      note_id INTEGER NOT NULL,
      line_key TEXT NOT NULL,
      app_profile_id INTEGER,
      app_label TEXT,
      app_confidence REAL,
      answer_profile_id INTEGER,
      answer_label TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
  db.exec(
    "CREATE UNIQUE INDEX IF NOT EXISTS idx_voice_reviews_line ON voice_reviews(note_id, line_key)"
  );
  db.exec(`
    CREATE TABLE IF NOT EXISTS voice_pending_confirmations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      note_id INTEGER NOT NULL,
      profile_id INTEGER,
      person TEXT,
      scope TEXT NOT NULL,
      lines TEXT NOT NULL,
      other_lines TEXT,
      created_at DATETIME DEFAULT CURRENT_TIMESTAMP
    )
  `);
}

class VoiceStore {
  constructor(db) {
    this.db = db;
  }

  addClip({
    profileId,
    noteId = null,
    recordingId = null,
    source = null,
    startMs = null,
    endMs = null,
    text = null,
    filePath,
    embedding = null,
    embeddingVersion = null,
    origin = "line",
  }) {
    const info = this.db
      .prepare(
        `INSERT INTO voice_clips
           (profile_id, note_id, recording_id, source, start_ms, end_ms, text, file_path,
            embedding, embedding_version, origin)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        profileId,
        noteId,
        recordingId,
        source,
        startMs == null ? null : Math.round(startMs),
        endMs == null ? null : Math.round(endMs),
        text,
        filePath,
        embedding,
        embeddingVersion,
        origin
      );
    return this.getClip(Number(info.lastInsertRowid));
  }

  getClip(id) {
    return this.db.prepare("SELECT * FROM voice_clips WHERE id = ?").get(id) || null;
  }

  listClips(profileId) {
    return this.db
      .prepare("SELECT * FROM voice_clips WHERE profile_id = ? ORDER BY created_at DESC, id DESC")
      .all(profileId);
  }

  allClips() {
    return this.db
      .prepare(
        "SELECT id, profile_id, note_id, recording_id, source, start_ms, end_ms, text, file_path, embedding_version, origin, created_at FROM voice_clips"
      )
      .all();
  }

  hasClipFor(profileId, noteId, recordingId, source, startMs, endMs) {
    const rows = this.db
      .prepare(
        "SELECT start_ms, end_ms FROM voice_clips WHERE (? IS NULL OR profile_id = ?) AND note_id IS ? AND recording_id IS ? AND source IS ?"
      )
      .all(profileId ?? null, profileId ?? null, noteId, recordingId, source);
    return rows.some((row) => row.start_ms < endMs && row.end_ms > startMs);
  }

  clipEmbeddings(profileId, version) {
    return this.db
      .prepare(
        "SELECT embedding FROM voice_clips WHERE profile_id = ? AND embedding_version = ? AND embedding IS NOT NULL"
      )
      .all(profileId, version)
      .map((row) => toFloat32(row.embedding))
      .filter(Boolean);
  }

  clipEmbeddingsByProfile(version) {
    const byProfile = new Map();
    const rows = this.db
      .prepare(
        "SELECT profile_id, embedding FROM voice_clips WHERE embedding_version = ? AND embedding IS NOT NULL"
      )
      .all(version);
    for (const row of rows) {
      const vector = toFloat32(row.embedding);
      if (!vector) continue;
      const list = byProfile.get(row.profile_id) ?? [];
      list.push(vector);
      byProfile.set(row.profile_id, list);
    }
    return byProfile;
  }

  voiceStates(version) {
    const clipStats = new Map(
      this.db
        .prepare(
          "SELECT profile_id, COUNT(*) AS clips, COUNT(DISTINCT note_id) AS meetings FROM voice_clips WHERE embedding_version = ? GROUP BY profile_id"
        )
        .all(version)
        .map((row) => [row.profile_id, row])
    );
    const reviews = this.allReviews();
    const states = new Map();
    for (const profile of this.db
      .prepare("SELECT id, embedding_version FROM speaker_profiles")
      .all()) {
      const stats = clipStats.get(profile.id);
      const review = reviewScore(reviews, profile.id);
      const clipCount = stats?.clips ?? 0;
      const clipMeetingCount = stats?.meetings ?? 0;
      states.set(profile.id, {
        state: voiceState({
          clipCount,
          clipMeetingCount,
          hasLegacyVoice: profile.embedding_version === version,
          review,
        }),
        clipCount,
        clipMeetingCount,
        review,
      });
    }
    return states;
  }

  clipsCovering(noteId, recordingId, source, startMs, endMs) {
    return this.db
      .prepare(
        "SELECT id, profile_id, start_ms, end_ms FROM voice_clips WHERE note_id IS ? AND recording_id IS ? AND source IS ? AND start_ms < ? AND end_ms > ?"
      )
      .all(noteId, recordingId, source, endMs, startMs)
      .filter((row) => {
        const covered = Math.min(row.end_ms, endMs) - Math.max(row.start_ms, startMs);
        return covered * 2 >= row.end_ms - row.start_ms;
      });
  }

  updateClipEmbedding(id, embedding, version) {
    this.db
      .prepare("UPDATE voice_clips SET embedding = ?, embedding_version = ? WHERE id = ?")
      .run(embedding, version, id);
  }

  deleteClip(id) {
    const clip = this.getClip(id);
    if (!clip) return null;
    this.db.prepare("DELETE FROM voice_clips WHERE id = ?").run(id);
    return clip;
  }

  deleteClipsForProfile(profileId) {
    const clips = this.listClips(profileId);
    this.db.prepare("DELETE FROM voice_clips WHERE profile_id = ?").run(profileId);
    this.db
      .prepare("DELETE FROM voice_rejections WHERE profile_id = ? OR person_key = ?")
      .run(profileId, `p:${profileId}`);
    this.db.prepare("DELETE FROM voice_pending_confirmations WHERE profile_id = ?").run(profileId);
    this.db
      .prepare(
        "UPDATE voice_reviews SET app_profile_id = CASE WHEN app_profile_id = ? THEN NULL ELSE app_profile_id END, answer_profile_id = CASE WHEN answer_profile_id = ? THEN NULL ELSE answer_profile_id END WHERE app_profile_id = ? OR answer_profile_id = ?"
      )
      .run(profileId, profileId, profileId, profileId);
    return clips;
  }

  moveProfileData(fromProfileId, toProfileId) {
    this.db
      .prepare("UPDATE voice_clips SET profile_id = ? WHERE profile_id = ?")
      .run(toProfileId, fromProfileId);
    this.db
      .prepare(
        "UPDATE voice_rejections SET profile_id = ?, person_key = ? WHERE profile_id = ? OR person_key = ?"
      )
      .run(toProfileId, `p:${toProfileId}`, fromProfileId, `p:${fromProfileId}`);
    this.db
      .prepare("UPDATE voice_pending_confirmations SET profile_id = ? WHERE profile_id = ?")
      .run(toProfileId, fromProfileId);
    this.db
      .prepare("UPDATE voice_reviews SET app_profile_id = ? WHERE app_profile_id = ?")
      .run(toProfileId, fromProfileId);
    this.db
      .prepare("UPDATE voice_reviews SET answer_profile_id = ? WHERE answer_profile_id = ?")
      .run(toProfileId, fromProfileId);
  }

  forgetProfileVoice(profileId) {
    this.db
      .prepare(
        "UPDATE speaker_profiles SET embedding_version = 0, sample_count = 0, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
      )
      .run(profileId);
  }

  recomputeProfileVoice(profileId, version) {
    const voice = meanVoice(this.clipEmbeddings(profileId, version));
    if (!voice) return false;
    const count = this.db
      .prepare(
        "SELECT COUNT(*) AS n FROM voice_clips WHERE profile_id = ? AND embedding_version = ?"
      )
      .get(profileId, version).n;
    this.db
      .prepare(
        "UPDATE speaker_profiles SET embedding = ?, embedding_version = ?, sample_count = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
      )
      .run(float32ToBuffer(voice), version, count, profileId);
    return true;
  }

  addRejection({ personKey, profileId = null, noteId = null, lineKey = null, speakerId = null }) {
    const key = personKey ?? (profileId != null ? `p:${profileId}` : null);
    if (!key) return;
    if (this.isRejected([key], noteId, { lineKey, speakerId, exact: true })) return;
    this.db
      .prepare(
        "INSERT INTO voice_rejections (person_key, profile_id, note_id, line_key, speaker_id) VALUES (?, ?, ?, ?, ?)"
      )
      .run(key, profileId, noteId, lineKey, speakerId);
  }

  isRejected(personKeys, noteId, { lineKey = null, speakerId = null, exact = false } = {}) {
    const keys = (Array.isArray(personKeys) ? personKeys : [personKeys]).filter(Boolean);
    if (keys.length === 0) return false;
    const rows = this.db
      .prepare(
        `SELECT line_key, speaker_id FROM voice_rejections WHERE note_id IS ? AND person_key IN (${keys
          .map(() => "?")
          .join(", ")})`
      )
      .all(noteId, ...keys);
    return rows.some((row) => {
      if (exact) return row.line_key === lineKey && row.speaker_id === speakerId;
      if (lineKey && row.line_key === lineKey) return true;
      return Boolean(speakerId && row.speaker_id === speakerId && !row.line_key);
    });
  }

  rejectionsFor(personKeys) {
    const keys = (Array.isArray(personKeys) ? personKeys : [personKeys]).filter(Boolean);
    if (keys.length === 0) return [];
    return this.db
      .prepare(
        `SELECT * FROM voice_rejections WHERE person_key IN (${keys.map(() => "?").join(", ")})`
      )
      .all(...keys);
  }

  claimEmailRejections(email, profileId) {
    if (!email || profileId == null) return;
    this.db
      .prepare("UPDATE voice_rejections SET person_key = ?, profile_id = ? WHERE person_key = ?")
      .run(`p:${profileId}`, profileId, `e:${String(email).trim().toLowerCase()}`);
  }

  allRejections() {
    return this.db.prepare("SELECT * FROM voice_rejections").all();
  }

  addReview({
    noteId,
    lineKey,
    appProfileId = null,
    appLabel = null,
    appConfidence = null,
    answerProfileId = null,
    answerLabel = null,
  }) {
    this.db.transaction(() => {
      this.db
        .prepare("DELETE FROM voice_reviews WHERE note_id = ? AND line_key = ?")
        .run(noteId, lineKey);
      this.db
        .prepare(
          `INSERT INTO voice_reviews
             (note_id, line_key, app_profile_id, app_label, app_confidence, answer_profile_id, answer_label)
           VALUES (?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          noteId,
          lineKey,
          appProfileId,
          appLabel,
          Number.isFinite(appConfidence) ? appConfidence : null,
          answerProfileId,
          answerLabel
        );
    })();
  }

  reviewsFor(profileId) {
    return this.db
      .prepare(
        "SELECT * FROM voice_reviews WHERE app_profile_id = ? OR answer_profile_id = ? ORDER BY created_at"
      )
      .all(profileId, profileId);
  }

  allReviews() {
    return this.db.prepare("SELECT * FROM voice_reviews ORDER BY created_at").all();
  }

  reviewedLineKeys(noteId) {
    return new Set(
      this.db
        .prepare("SELECT line_key FROM voice_reviews WHERE note_id = ?")
        .all(noteId)
        .map((row) => row.line_key)
    );
  }

  queueConfirmation({ noteId, person = {}, scope, lines, otherLines = [] }) {
    const info = this.db
      .prepare(
        "INSERT INTO voice_pending_confirmations (note_id, profile_id, person, scope, lines, other_lines) VALUES (?, ?, ?, ?, ?, ?)"
      )
      .run(
        noteId,
        person.profileId ?? null,
        JSON.stringify(person),
        scope,
        JSON.stringify(lines || []),
        JSON.stringify(otherLines || [])
      );
    return Number(info.lastInsertRowid);
  }

  pendingConfirmations(noteId) {
    return this.db
      .prepare("SELECT * FROM voice_pending_confirmations WHERE note_id = ? ORDER BY id")
      .all(noteId)
      .map((row) => ({
        id: row.id,
        noteId: row.note_id,
        person: { ...safeParseObject(row.person), profileId: row.profile_id ?? null },
        scope: row.scope,
        lines: safeParse(row.lines),
        otherLines: safeParse(row.other_lines),
        createdAt: row.created_at,
      }));
  }

  finishConfirmation(id) {
    this.db.prepare("DELETE FROM voice_pending_confirmations WHERE id = ?").run(id);
  }

  setConfirmationProfile(noteId, profileId, matches) {
    for (const pending of this.pendingConfirmations(noteId)) {
      if (pending.person.profileId != null || !matches(pending.person)) continue;
      this.db
        .prepare("UPDATE voice_pending_confirmations SET profile_id = ? WHERE id = ?")
        .run(profileId, pending.id);
    }
  }

  dropConfirmationsForNote(noteId) {
    this.db.prepare("DELETE FROM voice_pending_confirmations WHERE note_id = ?").run(noteId);
  }

  getSelfProfile() {
    return (
      this.db
        .prepare("SELECT * FROM speaker_profiles WHERE is_self = 1 ORDER BY id LIMIT 1")
        .get() || null
    );
  }

  ensureSelfProfile(embedding, { email = null, displayName = "You", version = null } = {}) {
    const existing = this.getSelfProfile();
    if (existing) {
      if (email && !existing.email) {
        this.db
          .prepare("UPDATE speaker_profiles SET email = ? WHERE id = ?")
          .run(email.trim().toLowerCase(), existing.id);
        return this.db.prepare("SELECT * FROM speaker_profiles WHERE id = ?").get(existing.id);
      }
      return existing;
    }
    const info = this.db
      .prepare(
        "INSERT INTO speaker_profiles (display_name, email, embedding, embedding_version, sample_count, is_self) VALUES (?, ?, ?, ?, 0, 1)"
      )
      .run(displayName, email ? email.trim().toLowerCase() : null, embedding, version);
    return this.db
      .prepare("SELECT * FROM speaker_profiles WHERE id = ?")
      .get(Number(info.lastInsertRowid));
  }

  setSelf(profileId) {
    this.db.transaction(() => {
      this.db.prepare("UPDATE speaker_profiles SET is_self = 0 WHERE is_self = 1").run();
      this.db.prepare("UPDATE speaker_profiles SET is_self = 1 WHERE id = ?").run(profileId);
    })();
  }
}

function safeParseObject(value) {
  try {
    const parsed = JSON.parse(value || "{}");
    return parsed && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : {};
  } catch {
    return {};
  }
}

function safeParse(value) {
  try {
    const parsed = JSON.parse(value || "[]");
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

module.exports = { VoiceStore, ensureVoiceSchema };
