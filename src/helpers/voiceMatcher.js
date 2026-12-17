const TOP_CLIPS = 3;
const CONFIDENT_MIN_MEETINGS = 3;
const CONFIDENT_MIN_SCORE = 0.9;
const CONFIDENT_MIN_LINES = 10;
const REVIEW_MEETINGS = 3;
const SELF_CLUSTER_MIN_SIMILARITY = 0.6;
const SELF_CLUSTER_MARGIN = 0.03;

function toFloat32(value) {
  if (!value) return null;
  if (value instanceof Float32Array) return value;
  if (Array.isArray(value)) return new Float32Array(value);
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    if (value.byteLength === 0 || value.byteLength % 4 !== 0) return null;
    const copy = new Uint8Array(value.byteLength);
    copy.set(value);
    return new Float32Array(copy.buffer);
  }
  return null;
}

function normalizeVoice(vector) {
  const values = toFloat32(vector);
  if (!values || values.length === 0) return null;
  let norm = 0;
  for (let i = 0; i < values.length; i++) {
    if (!Number.isFinite(values[i])) return null;
    norm += values[i] * values[i];
  }
  norm = Math.sqrt(norm);
  if (!(norm > 0)) return null;
  const out = new Float32Array(values.length);
  for (let i = 0; i < values.length; i++) out[i] = values[i] / norm;
  return out;
}

function meanVoice(vectors) {
  const usable = (vectors || []).map(normalizeVoice).filter(Boolean);
  if (usable.length === 0) return null;
  const dim = usable[0].length;
  const sum = new Float32Array(dim);
  let count = 0;
  for (const vector of usable) {
    if (vector.length !== dim) continue;
    for (let i = 0; i < dim; i++) sum[i] += vector[i];
    count += 1;
  }
  return count > 0 ? normalizeVoice(sum) : null;
}

function cosine(a, b) {
  const x = toFloat32(a);
  const y = toFloat32(b);
  if (!x || !y || x.length !== y.length || x.length === 0) return 0;
  let dot = 0;
  let nx = 0;
  let ny = 0;
  for (let i = 0; i < x.length; i++) {
    dot += x[i] * y[i];
    nx += x[i] * x[i];
    ny += y[i] * y[i];
  }
  const denom = Math.sqrt(nx) * Math.sqrt(ny);
  return denom > 0 ? dot / denom : 0;
}

function scorePersonVoice(voice, person, similarity = cosine) {
  if (!voice || !person) return 0;
  const clips = Array.isArray(person.clipEmbeddings) ? person.clipEmbeddings : [];
  if (clips.length > 0) {
    const scores = clips
      .map((clip) => similarity(voice, clip))
      .filter((value) => Number.isFinite(value))
      .sort((a, b) => b - a)
      .slice(0, TOP_CLIPS);
    if (scores.length > 0) return scores.reduce((sum, value) => sum + value, 0) / scores.length;
  }
  const fallback = person.voice ?? person.embedding;
  if (!fallback) return 0;
  const score = similarity(voice, fallback);
  return Number.isFinite(score) ? score : 0;
}

function reviewOutcome(review, profileId) {
  if (!review || profileId == null) return null;
  const app = review.app_profile_id ?? review.appProfileId ?? null;
  const answer = review.answer_profile_id ?? review.answerProfileId ?? null;
  if (app === profileId && answer === profileId) return "right";
  if (app === profileId && answer !== profileId) return "wrong";
  if (app !== profileId && answer === profileId) return "wrong";
  return null;
}

function reviewScore(reviews, profileId, { meetings = REVIEW_MEETINGS } = {}) {
  const byNote = new Map();
  for (const review of reviews || []) {
    const outcome = reviewOutcome(review, profileId);
    if (!outcome) continue;
    const noteId = review.note_id ?? review.noteId ?? null;
    const at = String(review.created_at ?? review.createdAt ?? "");
    const entry = byNote.get(noteId) ?? { noteId, latest: "", right: 0, wrong: 0 };
    if (at > entry.latest) entry.latest = at;
    entry[outcome] += 1;
    byNote.set(noteId, entry);
  }
  const recent = [...byNote.values()]
    .sort((a, b) => b.latest.localeCompare(a.latest))
    .slice(0, meetings);
  const right = recent.reduce((sum, entry) => sum + entry.right, 0);
  const wrong = recent.reduce((sum, entry) => sum + entry.wrong, 0);
  const lines = right + wrong;
  return {
    right,
    wrong,
    lines,
    meetings: recent.length,
    score: lines > 0 ? right / lines : null,
  };
}

function voiceState({ clipCount = 0, clipMeetingCount = 0, hasLegacyVoice = false, review } = {}) {
  if (clipCount <= 0) return hasLegacyVoice ? "learning" : "none";
  if (
    clipMeetingCount >= CONFIDENT_MIN_MEETINGS &&
    review &&
    review.lines >= CONFIDENT_MIN_LINES &&
    review.score != null &&
    review.score >= CONFIDENT_MIN_SCORE
  ) {
    return "confident";
  }
  return "learning";
}

function pickSelfCluster(clusterVoices, selfPerson, similarity = cosine) {
  if (!selfPerson) return null;
  const scored = [];
  for (const [speakerId, voice] of clusterVoices instanceof Map
    ? clusterVoices
    : Object.entries(clusterVoices || {})) {
    if (!voice) continue;
    scored.push({ speakerId, score: scorePersonVoice(voice, selfPerson, similarity) });
  }
  scored.sort((a, b) => b.score - a.score);
  const [best, second] = scored;
  if (!best || best.score < SELF_CLUSTER_MIN_SIMILARITY) return null;
  if (second && best.score - second.score < SELF_CLUSTER_MARGIN) return null;
  return best;
}

module.exports = {
  CONFIDENT_MIN_LINES,
  CONFIDENT_MIN_MEETINGS,
  CONFIDENT_MIN_SCORE,
  REVIEW_MEETINGS,
  SELF_CLUSTER_MARGIN,
  SELF_CLUSTER_MIN_SIMILARITY,
  TOP_CLIPS,
  cosine,
  meanVoice,
  normalizeVoice,
  pickSelfCluster,
  reviewOutcome,
  reviewScore,
  scorePersonVoice,
  toFloat32,
  voiceState,
};
