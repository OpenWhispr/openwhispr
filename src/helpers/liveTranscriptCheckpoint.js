const { createHash } = require("node:crypto");

function revision(transcript) {
  return createHash("sha256").update(transcript).digest("hex");
}

// A delta is only meaningful against the exact JSON previously acknowledged.
// Keep the normal SQLite write (including tombstone and account checks) so
// recovery, sync, and older versions always read a complete transcript.
function saveLiveTranscriptCheckpoint(database, id, { accountId, base, append, segments }) {
  if (accountId !== database.activeAccountId) {
    return { success: false, code: "AUTH_CONTEXT_CHANGED", error: "Account changed" };
  }
  const previous = database.getNote(id);
  if (!previous || previous.deleted_at) {
    return { success: false, code: "NOTE_GONE", error: "Recording note unavailable" };
  }
  const rows = typeof segments === "string" ? JSON.parse(segments) : null;
  if (!Array.isArray(rows) || !rows.length) throw new Error("Expected transcript segments");
  let transcript = segments;
  if (append && !base) throw new Error("Missing transcript revision");
  if (base != null) {
    const saved = previous.transcript;
    if (!saved || !saved.endsWith("]") || revision(saved) !== base) {
      return { success: false, code: "STALE_CHECKPOINT", error: "Transcript changed" };
    }
    if (append) transcript = saved.slice(0, -1) + "," + segments.slice(1);
  }
  if (previous.transcript === transcript) return { success: true, revision: revision(transcript) };
  const result = database.updateNote(id, { transcript });
  return result.success ? { ...result, revision: revision(transcript) } : result;
}

module.exports = { saveLiveTranscriptCheckpoint };
