const { CALENDAR_LOOKBACK_MS } = require("./calendarCacheWindow");
const { CALENDAR_SCHEMA, migrateCalendarCache } = require("./calendarCacheSchema");
const Database = require("better-sqlite3");
const { dictionaryWordKey } = require("../utils/dictionaryWordKey");
const {
  NOTE_TEXT_FIELDS,
  SUMMARY_CLEARED_METADATA,
  SUMMARY_METADATA,
  clearedNoteFields,
  cloudTextUpdates,
  hasNoteRevision,
  hasPendingNoteClear,
} = require("./noteFieldSync");
const path = require("path");
const fs = require("fs");
const { randomUUID } = require("crypto");
const { isDeepStrictEqual } = require("util");
const noteUndo = require("./noteUndo");
const debugLogger = require("./debugLogger");
const { buildNoteSearchQuery } = require("./noteSearch");
const { normalizeStoredSpeakerCount } = require("./speakerCount");
const { parseEventTime } = require("./calendarAvailability");
const { mobileGoogleEventId } = require("./calendarNoteLink");
const { isCloudEntryNewer } = require("./cloudSyncGuards");
// An explicit zone marks an instant this app captured at dictation time. A
// naive timestamp may instead be a sync artifact: upsertTranscriptionFromCloud
// keeps the cloud created_at but lets timestamp default to the local pull, so
// a naive value must never outrank created_at when dating a historical row.
const { hasExplicitTimeZone, parseDbTimestamp, toDbTimestamp } = require("./dbTimestamp");
const {
  BUILTIN_ACTIONS,
  GENERATE_NOTES_KEY,
  LEGACY_DETAILED_NOTES,
  NOTE_ACTION_LIMITS,
} = require("./builtinActions");
const { normalizeSections } = require("./templatePrompts");
const {
  ANALYTICS_COUNTER_VERSION,
  ANALYTICS_HISTORY_BACKFILL_VERSION,
  ANALYTICS_HISTORICAL_COUNTER_VERSION,
  countSpokenWords,
  inferHistoricalAnalyticsMode,
  localDateKey,
  summarizeAnalyticsDays,
} = require("./analytics");
const { EMBEDDING_VERSION } = require("../constants/speakerDetection.json");
const { bufferToFloat32, normalizeEmbedding } = require("./speakerEmbeddings");
const { app } = require("electron");

const float32ToBuffer = (vec) => Buffer.from(vec.buffer, vec.byteOffset, vec.byteLength);

// Server-enforced trigger cap (openwhispr-api); enforced here so one oversized
// trigger can't 400 the whole sync batch.
const MAX_SNIPPET_TRIGGER_LENGTH = 100;
// Skill changes are stamped to the millisecond: a pull compares them with the server's own.
const SKILL_NOW = "strftime('%Y-%m-%d %H:%M:%f', 'now')";
// A skill state write that changes something Cloud backup carries (or brings a removed name
// back). SQLite evaluates it against the row as it was before the update.
const SKILL_CHANGED =
  "(deleted_at IS NOT NULL OR (@enabled IS NOT NULL AND enabled IS NOT @enabled) OR " +
  "(@contentHash IS NOT NULL AND content_hash IS NOT @contentHash))";

const SHARED_DICTIONARY_TABLES = [
  "shared_dictionary_entries",
  "shared_dictionary_hides",
  "shared_dictionary_meta",
];
// Personal tables whose rows are unique per account by a case-insensitive key.
const PERSONAL_ROW_KEYS = { custom_dictionary: "word", snippets: "trigger" };
const PERSONAL_ROW_TABLES = [
  "transcriptions",
  "agent_conversations",
  "custom_dictionary",
  "snippets",
];
// Tables whose rows name the account they belong to.
const ACCOUNT_OWNED_TABLES = [
  "notes",
  "folders",
  ...PERSONAL_ROW_TABLES,
  "analytics_events",
  "space_accounts",
];
// A word or trigger's case-insensitive key. SQLite's lower() folds only ASCII,
// so SQL compares keys through fold_key (registered per connection by
// _registerKeyFolding) and JS through this, and both agree on "École".
function foldKey(value) {
  return typeof value === "string" ? value.toLowerCase() : value;
}

// One row per folded key from rows that may hold several casings of it: the
// account's own row over an unattributed one, a live row over a tombstone.
function rowsByFoldedKey(rows, key) {
  const rank = (row) => (row.account_id ? 2 : 0) + (row.deleted_at ? 0 : 1);
  const byKey = new Map();
  for (const row of rows) {
    const folded = foldKey(row[key]);
    const current = byKey.get(folded);
    if (!current || rank(row) > rank(current)) byKey.set(folded, row);
  }
  return byKey;
}

// legacy_unattributed: 0 is a row written since attribution; the others are from
// before it, so nobody knows whose they are. A row this device uploaded for
// whichever account synced first has a cloud id that says nothing about that.
const LEGACY_UNATTRIBUTED = 1;
const LEGACY_UPLOADED_HERE = 2;

// Text a local writer creates is the user's: recording it as a set lets
// conflict Keep tell it from text this device merely pulled. A blank stays
// unmarked, as it never clears anything.
function typedTextOperation(text) {
  return typeof text === "string" && text.trim() ? "set" : null;
}

const NOTE_FOLDER_DELETE_PENDING_SQL = `EXISTS (
  SELECT 1 FROM optimistic_folder_delete_rows r
  WHERE r.entity_type = 'note' AND r.entity_id = n.id
) AS folder_delete_pending`;

// Every local field a note create (POST) carries; the acknowledgement compares
// these atomically against the pushed snapshot. Must mirror NotePushSnapshot
// in src/types/electron.ts.
const NOTE_CREATE_ACK_FIELDS = [
  "client_note_id",
  "title",
  "content",
  "enhanced_content",
  "content_sync_operation",
  "enhanced_content_sync_operation",
  "content_edit_generation",
  "enhanced_content_edit_generation",
  "enhancement_prompt",
  "enhancement_template_id",
  "enhanced_at_content_hash",
  "note_type",
  "source_file",
  "audio_duration_seconds",
  "folder_id",
  "space_id",
  "transcript",
  "calendar_event_id",
  "participants",
  "diarization_enabled",
  "expected_speaker_count",
  "created_at",
  "updated_at",
  "sync_status",
  "deleted_at",
];
// A PATCH additionally pins the server base and any pending scope retraction.
const NOTE_PATCH_ACK_FIELDS = [
  ...NOTE_CREATE_ACK_FIELDS,
  "cloud_updated_at",
  "cloud_revision",
  "left_team",
];
// What a pulled delete decided from. Every local write moves sync_status or
// updated_at (or deleted_at, or the identity), so a row that still matches
// holds nothing written after the pull read it. Must mirror
// NoteDeleteExpectation in src/types/electron.ts.
const NOTE_PULLED_DELETE_FIELDS = [
  "client_note_id",
  "cloud_id",
  "sync_status",
  "deleted_at",
  "updated_at",
];
// Must mirror FolderPushSnapshot in src/types/electron.ts.
const FOLDER_ACK_FIELDS = [
  "client_folder_id",
  "name",
  "is_default",
  "sort_order",
  "space_id",
  "parent_folder_id",
  "created_at",
  "updated_at",
  "sync_status",
  "deleted_at",
  "left_team",
];
const DEFAULT_FOLDER_NAMES = ["Personal", "Meetings", "Videos"];
// Note-create outcomes that leave the row bound to a cloud row.
const CLOUD_BOUND_ACK_OUTCOMES = new Set(["synced", "pending", "awaiting-cloud"]);

// A cloud-backed note whose only unsent change is the link to a folder that just
// got its first cloud id. Any local edit overwrites this with 'pending', so a row
// holding it has nothing a newer cloud copy could conflict with.
const FOLDER_LINK_PENDING = "folder_link_pending";
// updateNote's refusal of a write into a deleted note.
const NOTE_DELETED = "note_deleted";

// Notes holding work the server may not have: the private fork of a removed or
// revoked container keeps these and nothing else.
const NOTE_HAS_UNSENT_WORK = `deleted_at IS NULL AND (sync_status NOT IN ('synced', '${FOLDER_LINK_PENDING}') OR cloud_id IS NULL)`;

// Validates and normalizes the editable fields of a note template or action.
function resolveActionFields(kind, fields) {
  const name = (fields.name || "").trim();
  const description = (fields.description || "").trim();
  const prompt = (fields.prompt || "").trim();
  const sections = kind === "template" ? normalizeSections(fields.sections) : [];
  const output = kind === "action" ? fields.output || "chat" : null;
  if (!name) return { error: "Name is required" };
  if (kind === "action" && !prompt) return { error: "Action prompt is required" };
  if (kind === "template" && !prompt && sections.length === 0) {
    return { error: "A template needs instructions or a section" };
  }
  if (output !== null && output !== "summary" && output !== "chat") {
    return { error: "Unknown action output" };
  }
  const limits = NOTE_ACTION_LIMITS;
  if (
    name.length > limits.name ||
    description.length > limits.description ||
    prompt.length > limits.prompt ||
    sections.length > limits.sections ||
    sections.some(
      (section) =>
        section.heading.length > limits.heading || section.instruction.length > limits.instruction
    )
  ) {
    return { error: "Too long" };
  }
  return {
    name,
    description,
    prompt,
    sections: sections.length > 0 ? JSON.stringify(sections) : null,
    output,
  };
}

function toActionItem(row) {
  if (!row) return null;
  let sections;
  try {
    sections = row.sections ? JSON.parse(row.sections) : null;
  } catch {
    sections = null;
  }
  // Destinations are fixed by built-in identity, never by editable copy or stored output.
  const builtin = BUILTIN_ACTIONS.find((action) => action.translationKey === row.translation_key);
  const output =
    row.kind === "template" ? null : builtin?.output === "summary" ? "summary" : "chat";
  return { ...row, sections, output };
}

function rowMatchesSnapshot(row, snapshot, fields) {
  return fields.every((field) => {
    const fallback = field.endsWith("_edit_generation") ? 0 : null;
    const expected = snapshot[field] === undefined ? fallback : snapshot[field];
    return row[field] === expected;
  });
}

function noteTextMatchesSnapshot(row, snapshot, field) {
  return rowMatchesSnapshot(row, snapshot, [
    field,
    `${field}_sync_operation`,
    `${field}_edit_generation`,
    ...(field === "enhanced_content" ? SUMMARY_METADATA : []),
  ]);
}

// An applied create acknowledges the submitted sets, even if the server kept
// a clear instead. Later edits and undelivered clears still belong to this device.
function acknowledgedCreateTextUpdates(current, snapshot, cloudNote) {
  const fields = NOTE_TEXT_FIELDS.filter(
    (field) =>
      snapshot[`${field}_sync_operation`] !== "clear" &&
      noteTextMatchesSnapshot(current, snapshot, field)
  );
  return {
    ...cloudTextUpdates(current, cloudNote, fields),
    ...Object.fromEntries(fields.map((field) => [`${field}_sync_operation`, null])),
  };
}

// An optimistically deleted folder still holds its server-side name until the
// DELETE is confirmed, so it must keep blocking reuse of that name.
const FOLDER_NAME_TAKEN_FILTER = "deleted_at IS NULL";

// A space's container chats: its root chats, plus every chat in a folder it
// holds now. Folder chats match only through their folder, because a folder
// moved to another space (locally before its chats followed it, or by a pull)
// leaves a stale space_id on them, and container chats never sync, so
// retiring one by that stale space deletes it for good. Binds the space twice.
const SPACE_CONTAINER_CONVERSATION_FILTER = `((space_id = ? AND folder_id IS NULL)
  OR folder_id IN (SELECT id FROM folders WHERE space_id = ?))`;

// A folder's notes, including its subfolders' notes. Binds the folder twice.
const FOLDER_SUBTREE_NOTE_FILTER = `(folder_id = ?
  OR folder_id IN (SELECT id FROM folders WHERE parent_folder_id = ?))`;

// Shared personal notes sync independently of Backup consent. A cloud identity
// distinguishes an existing share from a new private copy.
const LEGACY_SHARED_PRIVATE_NOTE_SQL =
  "(s.kind = 'private' AND n.is_shared = 1 AND n.cloud_id IS NOT NULL)";

// D31: a team row the cloud already holds never becomes private by a move, which would keep its
// cloud identity in a Private. Copy to Private makes a private copy instead. Forks drop the cloud
// link in the same write and aren't moves.
function teamRowSyncedRefusal() {
  return {
    success: false,
    code: "team_row_synced",
    error: "A teamspace note or folder the cloud already has can't move to Private",
  };
}

function reservedSubfolderNameRefusal(name) {
  return {
    success: false,
    code: "reserved_folder_name",
    error: `Subfolders in Private can't use a default folder's name (${DEFAULT_FOLDER_NAMES.join(", ")})`,
    reservedName: name,
  };
}

// The default folders a private space gets the first time a note needs one.
const PRIVATE_DEFAULT_FOLDERS = [
  { name: "Personal", sortOrder: 0 },
  { name: "Meetings", sortOrder: 1 },
];

function workspaceIdOrNull(value) {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : null;
}

// A meeting synced by both a REST provider (Google/Microsoft) and Apple
// (Calendar.app mirrors the same accounts) would double-fire reminders and
// duplicate UI rows; suppress the Apple copy when a REST row occupies the same
// time slot + title (REST rows have richer conference data). datetime()
// normalizes the providers' timestamp formats (Google stores offset-form
// RFC3339, Apple/Microsoft store UTC "Z" form). All-day rows pair by local
// days instead: REST providers store plain dates (the end exclusive) while the
// Apple helper writes local instants, ending at either the next midnight or
// the last second of the final day — one second later is the exclusive end
// day in both cases. Distinct provider IDs are never collapsed — Google and Microsoft are
// never mirrors of each other.
const ALL_DAY_FIRST_DAY = `CASE WHEN length(start_time) = 10 THEN start_time
  ELSE date(start_time, 'localtime') END`;
const ALL_DAY_END_DAY = `CASE WHEN length(end_time) = 10 THEN end_time
  ELSE date(end_time, '+1 second', 'localtime') END`;
const MIRROR_SLOT = `CASE WHEN is_all_day THEN 'day:' || ${ALL_DAY_FIRST_DAY} || '|' || ${ALL_DAY_END_DAY}
  ELSE datetime(start_time) || '|' || datetime(end_time) END`;

// Several visible logins or calendars can carry the same invitation. Use
// one predictable copy for lists, reminders and existing ID-only note links.
const EVENT_COPY_ORDER = `(status = 'cancelled'), (calendar_id = account_email) DESC, (self_response_status = 'declined'),
  attendees_omitted, account_email, calendar_id`;

function dedupedEventsQuery(where) {
  return `SELECT * FROM (
    SELECT *, MAX(provider != 'apple') OVER (
      PARTITION BY ${MIRROR_SLOT}, COALESCE(summary, '')
    ) AS has_synced
    FROM (
      SELECT *, ROW_NUMBER() OVER (
        PARTITION BY provider, id ORDER BY ${EVENT_COPY_ORDER}
      ) AS copy_rank FROM calendar_events WHERE ${where}
    ) WHERE copy_rank = 1
  ) WHERE provider != 'apple' OR has_synced = 0 ORDER BY datetime(start_time) ASC`;
}

function stripDedupeColumn({ has_synced: _hasSynced, copy_rank: _copyRank, ...event }) {
  return event;
}

// Whitelist for provider-scoped SQL against the per-provider calendars tables.
const CALENDARS_TABLE_BY_PROVIDER = {
  google: "google_calendars",
  microsoft: "microsoft_calendars",
};
const CALENDAR_TOKEN_TABLES = ["google_calendar_tokens", "microsoft_calendar_tokens"];

const AVAILABILITY_PROVIDERS = new Set(["google", "microsoft", "apple"]);
const SELECTED_CALENDAR_EVENT_FILTER = `(
  (provider = 'google' AND EXISTS (
    SELECT 1 FROM google_calendars WHERE google_calendars.id = calendar_events.calendar_id
      AND google_calendars.account_email = calendar_events.account_email
      AND google_calendars.is_selected = 1
  )) OR
  (provider = 'microsoft' AND EXISTS (
    SELECT 1 FROM microsoft_calendars WHERE microsoft_calendars.id = calendar_events.calendar_id
      AND microsoft_calendars.account_email = calendar_events.account_email
      AND microsoft_calendars.is_selected = 1 AND microsoft_calendars.kept_for_notes = 0
  )) OR
  (provider = 'apple' AND EXISTS (
    SELECT 1 FROM apple_calendars WHERE apple_calendars.id = calendar_events.calendar_id
  ))
)`;

// A contacts row's source: "google:<account email>", "microsoft:<account
// email>", "apple", or "manual" (added by hand to a note).
function contactSource(provider, accountEmail = null) {
  return accountEmail ? `${provider}:${accountEmail}` : provider;
}

// Limits a note query to a list of space ids (the spaces the active workspace
// shows). Without a list nothing is filtered; an empty list matches nothing.
function noteSpaceListCondition(column, spaceIds) {
  if (!Array.isArray(spaceIds)) return null;
  const ids = spaceIds.filter((id) => Number.isInteger(id));
  return {
    sql: `${column} IN (SELECT value FROM json_each(?))`,
    param: JSON.stringify(ids),
  };
}

class DatabaseManager {
  constructor() {
    this.db = null;
this.mergedNotes=[];
    this.mergedNotes = [];
    this.initDatabase();
  }


  _calendarLoginScope(alias) {
    return {sql: `${alias}.legacy_unattributed = 0`, params: []};
  }



  // (or none recorded) is in nobody's scope.
  _calendarScope(provider, alias = CALENDARS_TABLE_BY_PROVIDER[provider]) {
    if (!CALENDARS_TABLE_BY_PROVIDER[provider]) {
      throw new Error(`Unknown calendar provider: ${provider}`);
    }
    const login = this._calendarLoginScope("login");
    return {
      sql: `${alias}.account_email IN (
        SELECT login.${provider}_email FROM ${provider}_calendar_tokens login WHERE ${login.sql}
      )`,
      params: login.params,
    };
  }

  // system's own store, which has no OpenWhispr login to own, so its events
  // stay device-wide.
  _calendarEventScope(alias = "calendar_events") {
    const google = this._calendarScope("google", "cal");
    const microsoft = this._calendarScope("microsoft", "cal");
    return {
      sql: `(${alias}.provider = 'apple'
        OR (${alias}.provider = 'google' AND (${alias}.calendar_id, ${alias}.account_email) IN (
          SELECT cal.id, cal.account_email FROM google_calendars cal WHERE ${google.sql}))
        OR (${alias}.provider = 'microsoft' AND (${alias}.calendar_id, ${alias}.account_email) IN (
          SELECT cal.id, cal.account_email FROM microsoft_calendars cal WHERE ${microsoft.sql})))`,
      params: [...google.params, ...microsoft.params],
    };
  }

  // The REST logins in scope, as contact sources name them.
  _calendarAccountsInScope() {
    const google = this._calendarLoginScope("login");
    const microsoft = this._calendarLoginScope("login");
    return this.db
      .prepare(
        `SELECT 'google' AS provider, login.google_email AS account_email
           FROM google_calendar_tokens login WHERE ${google.sql}
         UNION
         SELECT 'microsoft', login.microsoft_email
           FROM microsoft_calendar_tokens login WHERE ${microsoft.sql}`
      )
      .all(...google.params, ...microsoft.params);
  }

  // Apple Calendar's attendees (both device-wide), and the attendees its own
  // calendar logins synced.
  _contactSourcesInScope(accounts = this._calendarAccountsInScope()) {
    const appleConnected = Boolean(this.db.prepare("SELECT 1 FROM apple_calendars").get());
    return [
      contactSource("manual"),
      ...(appleConnected ? [contactSource("apple")] : []),
      ...accounts.map((row) => contactSource(row.provider, row.account_email)),
    ];
  }

  // only on a device nobody else has used: on a shared one it may be anyone's,

  _deleteCalendarLogin(provider, email) {
    this.db
      .prepare("DELETE FROM calendar_events WHERE provider = ? AND account_email = ?")
      .run(provider, email);
    this.db
      .prepare(`DELETE FROM ${CALENDARS_TABLE_BY_PROVIDER[provider]} WHERE account_email = ?`)
      .run(email);
    this.db
      .prepare(`DELETE FROM ${provider}_calendar_tokens WHERE ${provider}_email = ?`)
      .run(email);
    this._removeContactSources("source = ?", contactSource(provider, email));
  }

  // next full sync refetches its window, but a meeting a note of the
  // calendar's row stay. The calendar may belong to the address's previous
  // listed or read for contacts until the provider lists it again. Another
  // The cursors, the other events and calendars, and the contacts go.
  _resetUnverifiedMicrosoftLogin(email) {
    
    this.db
      .prepare(
        `DELETE FROM calendar_events
          WHERE provider = 'microsoft' AND account_email = ?
            AND id NOT IN (SELECT calendar_event_id FROM notes
                            WHERE calendar_event_id IS NOT NULL AND deleted_at IS NULL
                             )`
      )
      .run(email, );
    this.db
      .prepare(
        `DELETE FROM microsoft_calendars
          WHERE account_email = ?
            AND id NOT IN (SELECT calendar_id FROM calendar_events
                            WHERE provider = 'microsoft' AND account_email = ?)`
      )
      .run(email, email);
    this.db
      .prepare(
        `UPDATE microsoft_calendars SET sync_token = NULL, sync_token_expires_at = NULL,
           is_primary = 0, kept_for_notes = 1
          WHERE account_email = ?`
      )
      .run(email);
    this.db.prepare("DELETE FROM microsoft_calendar_tokens WHERE microsoft_email = ?").run(email);
    this._removeContactSources("source = ?", contactSource("microsoft", email));
  }

  // recorded their account. With one account ever recorded here they are its;
  // could be anyone's and stay hidden until the user connects them again.

  _registerKeyFolding() {
    this.db.function("fold_key", { deterministic: true }, foldKey);
  }

  // signed-out copy of that key with it. Otherwise the copy would surface as
  // account's cloud. Only a copy no cloud has ever held goes.
  _dropHiddenDuplicates(tableName, keyValue) {
    const accountId = null;
    if (!accountId) return;
    const key = PERSONAL_ROW_KEYS[tableName];
    this.db
      .prepare(
        `DELETE FROM ${tableName}
         WHERE account_id IS NULL AND cloud_id IS NULL AND fold_key(${key}) = fold_key(?)
           AND ${this._ownedDuplicateSql(tableName)}`
      )
      .run(keyValue, accountId);
  }

  // may hold can't be dropped, so a tombstone that nothing pushes keeps hiding
  // removed, so one re-added since is left to surface.
  _hardDeleteKeyedRow(tableName, id, row) {
    const key = PERSONAL_ROW_KEYS[tableName];
    if (!row.deleted_at) this._dropHiddenDuplicates(tableName, row[key]);
    const hiddenCopy =
      row.account_id &&
      this.db
        .prepare(
          `SELECT 1 FROM ${tableName} WHERE account_id IS NULL AND cloud_id IS NOT NULL AND fold_key(${key}) = fold_key(?) LIMIT 1`
        )
        .get(row[key]);
    if (hiddenCopy) {
      this.db
        .prepare(
          `UPDATE ${tableName} SET deleted_at = COALESCE(deleted_at, datetime('now')), sync_status = 'synced' WHERE id = ?`
        )
        .run(id);
    } else {
      this.db.prepare(`DELETE FROM ${tableName} WHERE id = ?`).run(id);
    }
  }

  // only merge into an unattributed row nobody has synced yet. One with a cloud
  // would move it into this one.
  _mergeableByKeySql(tableName) {
    // Signed out, a merge can only join two unattributed rows.
    if (!null) return "1";
    return `(${tableName}.account_id IS NOT NULL OR (${tableName}.cloud_id IS NULL AND ${tableName}.legacy_unattributed = 0))`;
  }

  // syncs. Uploading a row from before attribution proves nothing about whose
  // own cloud already holds it (`proven`: matched by client or cloud id). A
  // duplicate of the account's own word or snippet stays unattributed.
  _claimUnattributedSql(tableName, { proven = false, accountId = null } = {}) {
    const legacy = proven
      ? ` AND ${tableName}.legacy_unattributed != ${LEGACY_UPLOADED_HERE}`
      : ` AND ${tableName}.legacy_unattributed = 0`;
    const duplicate = PERSONAL_ROW_KEYS[tableName]
      ? ` AND NOT ${this._ownedDuplicateSql(tableName)}`
      : "";
    // A push's ack is what makes a legacy row's first cloud id, so a later pull
    // matching that id proves nothing. An older cloud id still does.
    const uploaded = proven
      ? ""
      : `, legacy_unattributed = CASE WHEN ${tableName}.account_id IS NULL AND ${tableName}.legacy_unattributed = ${LEGACY_UNATTRIBUTED} AND ${tableName}.cloud_id IS NULL THEN ${LEGACY_UPLOADED_HERE} ELSE ${tableName}.legacy_unattributed END`;
    return {
      sql: `account_id = CASE WHEN ${tableName}.account_id IS NULL${legacy}${duplicate} THEN ? ELSE ${tableName}.account_id END${uploaded}`,
      params: PERSONAL_ROW_KEYS[tableName] ? [accountId, accountId] : [accountId],
    };
  }

  // anything here.

  _initPersonalRowAccounts() {
    for (const table of PERSONAL_ROW_TABLES) {
      try {
        this.db.exec(`ALTER TABLE ${table} ADD COLUMN account_id TEXT`);
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        // One step: a column added without its backfill is never backfilled,
        // since the next launch sees it and moves on.
        this.db.transaction(() => {
          this.db.exec(
            `ALTER TABLE ${table} ADD COLUMN legacy_unattributed INTEGER NOT NULL DEFAULT 0`
          );
          // Every row already here predates attribution, so its owner is unknown.
          this.db.exec(
            `UPDATE ${table} SET legacy_unattributed = ${LEGACY_UNATTRIBUTED} WHERE account_id IS NULL`
          );
        })();
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
    }

    // custom_dictionary was created with a column-level UNIQUE(word), which
    // SQLite can only drop by rebuilding the table. Every later column was
    // appended to the stored CREATE statement, so the copy keeps all of them.
    const autoIndex = this.db
      .prepare(
        "SELECT 1 FROM sqlite_master WHERE type = 'index' AND tbl_name = 'custom_dictionary' AND name LIKE 'sqlite_autoindex_custom_dictionary%'"
      )
      .get();
    if (autoIndex) {
      const { sql } = this.db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'custom_dictionary'"
        )
        .get();
      const rebuiltSql = sql
        .replace(/\bword\s+TEXT\s+NOT\s+NULL\s+UNIQUE\b/i, "word TEXT NOT NULL")
        .replace(
          /CREATE TABLE\s+(IF NOT EXISTS\s+)?"?custom_dictionary"?/i,
          "CREATE TABLE custom_dictionary_rebuild"
        );
      // An unrecognized schema keeps the device-wide UNIQUE(word) rather than
      // failing the database open; two accounts then can't share a word.
      if (rebuiltSql === sql || /\bUNIQUE\b/i.test(rebuiltSql)) {
        debugLogger.error(
          "custom_dictionary has an unexpected schema; keeping UNIQUE(word)",
          {},
          "database"
        );
      } else {
        this._rebuildDictionaryWithoutWordUnique(rebuiltSql);
      }
    }
    for (const table of PERSONAL_ROW_TABLES) {
      this.db.exec(`CREATE INDEX IF NOT EXISTS idx_${table}_account_id ON ${table}(account_id)`);
    }
    // Every list read checks each unattributed row against the account's own.
    for (const [table, key] of Object.entries(PERSONAL_ROW_KEYS)) {
      this.db.exec(
        `CREATE INDEX IF NOT EXISTS idx_${table}_account_lower_${key} ON ${table}(account_id, lower(${key}))`
      );
    }
    this.db.exec(
      "CREATE UNIQUE INDEX IF NOT EXISTS idx_custom_dictionary_account_word ON custom_dictionary(COALESCE(account_id, ''), word)"
    );
  }

  // recreate them right after.
  _rebuildDictionaryWithoutWordUnique(rebuiltSql) {
    const sequence = this.db
      .prepare("SELECT seq FROM sqlite_sequence WHERE name = 'custom_dictionary'")
      .get();
    this.db.transaction(() => {
      this.db.exec(rebuiltSql);
      this.db.exec("INSERT INTO custom_dictionary_rebuild SELECT * FROM custom_dictionary");
      this.db.exec("DROP TABLE custom_dictionary");
      this.db.exec("ALTER TABLE custom_dictionary_rebuild RENAME TO custom_dictionary");
      // Keep AUTOINCREMENT from reusing the ids of words deleted before.
      if (sequence) {
        this.db.prepare("DELETE FROM sqlite_sequence WHERE name = 'custom_dictionary'").run();
        this.db
          .prepare(
            "INSERT INTO sqlite_sequence (name, seq) VALUES ('custom_dictionary', MAX(?, (SELECT COALESCE(MAX(id), 0) FROM custom_dictionary)))"
          )
          .run(sequence.seq);
      }
    })();
  }

  // Deleted here, with the DELETE still on its way (or held by a parent's).
_folderDeletePending(folder){return Boolean(folder.deleted_at);}
_getFolder(id){return this.db.prepare("SELECT * FROM folders WHERE id=?").get(id) || null;}

  // the user isn't looking; the UI says where. Released desktops collapse two
  // same-named folders in a space into one row, so this rule protects them too.
  _folderNameTaken(existing) {
    return {
      success: false,
      error: "A folder with that name already exists",
      takenName: existing.name,
      takenInFolderId: existing.parent_folder_id,
    };
  }

  // takes a default's name: it would keep the default from being made, here and on
  // teamspace has no defaults. Names compare as the uniqueness check compares them.
  _isReservedSubfolderName(spaceId, name) {
    return (
      DEFAULT_FOLDER_NAMES.includes(name) &&
      this.db.prepare("SELECT kind FROM spaces WHERE id = ?").get(spaceId)?.kind === "private"
    );
  }

  // same space, and the folder being nested is neither a default nor a parent.
  _folderParentError(folder, parentFolderId, spaceId) {
    const parent = this._getFolder(parentFolderId);
    if (!parent || parent.deleted_at || parent.space_id !== spaceId || parent.id === folder?.id) {
      return "Parent folder not found";
    }
    if (parent.parent_folder_id != null) return "Subfolders cannot contain folders";
    if (!folder) return null;
    if (folder.is_default) return "Cannot nest default folders";
    return this.getSubfolders(folder.id).length
      ? "Folders that contain subfolders cannot be nested"
      : null;
  }

  // scope, so a folder removal must release them to the space root — never
  // with the folder. Run this before any statement that targets the folder's

  initDatabase() {
    try {
      const dbFileName =
        process.env.NODE_ENV === "development" ? "transcriptions-dev.db" : "transcriptions.db";

      const dbPath = path.join(app.getPath("userData"), dbFileName);

      this.db = new Database(dbPath);
      this._registerKeyFolding();
      this.db.function("mobile_google_event_id", { deterministic: true }, mobileGoogleEventId);
      this.db.pragma("journal_mode = WAL");

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS transcriptions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          text TEXT NOT NULL,
          timestamp DATETIME DEFAULT CURRENT_TIMESTAMP,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);

      // Audio retention columns
      try {
        this.db.exec("ALTER TABLE transcriptions ADD COLUMN raw_text TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE transcriptions ADD COLUMN has_audio INTEGER NOT NULL DEFAULT 0");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE transcriptions ADD COLUMN audio_duration_ms INTEGER");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE transcriptions ADD COLUMN provider TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE transcriptions ADD COLUMN model TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec(
          "ALTER TABLE transcriptions ADD COLUMN status TEXT NOT NULL DEFAULT 'completed'"
        );
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE transcriptions ADD COLUMN error_message TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE transcriptions ADD COLUMN error_code TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      // Records the dictation intent (e.g. "translation") so retry/recover re-runs the same route.
      try {
        this.db.exec("ALTER TABLE transcriptions ADD COLUMN route_kind TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      // The app rule a dictation ran with, for the same reason. Local only.
      try {
        this.db.exec("ALTER TABLE transcriptions ADD COLUMN app_rule_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS custom_dictionary (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          word TEXT NOT NULL,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS snippets (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          trigger TEXT NOT NULL,
          replacement TEXT NOT NULL,
          client_snippet_id TEXT,
          cloud_id TEXT,
          sync_status TEXT DEFAULT 'pending',
          deleted_at TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);

      // A skill's content is its folder under userData/skills; this keeps its on/off state.
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS skills (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL UNIQUE,
          enabled INTEGER NOT NULL DEFAULT 1,
          content_hash TEXT,
          last_used_at DATETIME,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS notes (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          title TEXT NOT NULL DEFAULT 'Untitled Note',
          content TEXT NOT NULL DEFAULT '',
          note_type TEXT NOT NULL DEFAULT 'personal',
          source_file TEXT,
          audio_duration_seconds REAL,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);

      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN enhanced_content TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN enhancement_prompt TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN enhanced_at_content_hash TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN enhancement_template_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      let addedSyncOperations = false;
      for (const definition of [
        "cloud_revision INTEGER",
        "cloud_create_rejected INTEGER NOT NULL DEFAULT 0",
        "cloud_create_pending TEXT",
        "content_sync_operation TEXT",
        "enhanced_content_sync_operation TEXT",
        "content_edit_generation INTEGER NOT NULL DEFAULT 0",
        "enhanced_content_edit_generation INTEGER NOT NULL DEFAULT 0",
      ]) {
        try {
          this.db.exec(`ALTER TABLE notes ADD COLUMN ${definition}`);
          if (definition.startsWith("content_sync_operation")) addedSyncOperations = true;
        } catch (err) {
          if (!err.message.includes("duplicate column")) throw err;
        }
      }
      if (addedSyncOperations) this._markUnsyncedNoteTextAsSet();
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN cloud_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      this.db.exec(`
        CREATE VIRTUAL TABLE IF NOT EXISTS notes_fts USING fts5(
          title,
          content,
          enhanced_content,
          content='notes',
          content_rowid='id'
        )
      `);

      this.db.exec(`
        CREATE TRIGGER IF NOT EXISTS notes_fts_insert AFTER INSERT ON notes BEGIN
          INSERT INTO notes_fts(rowid, title, content, enhanced_content)
          VALUES (new.id, new.title, new.content, new.enhanced_content);
        END
      `);

      this.db.exec(`
        CREATE TRIGGER IF NOT EXISTS notes_fts_update AFTER UPDATE ON notes BEGIN
          INSERT INTO notes_fts(notes_fts, rowid, title, content, enhanced_content)
          VALUES ('delete', old.id, old.title, old.content, old.enhanced_content);
          INSERT INTO notes_fts(rowid, title, content, enhanced_content)
          VALUES (new.id, new.title, new.content, new.enhanced_content);
        END
      `);

      this.db.exec(`
        CREATE TRIGGER IF NOT EXISTS notes_fts_delete AFTER DELETE ON notes BEGIN
          INSERT INTO notes_fts(notes_fts, rowid, title, content, enhanced_content)
          VALUES ('delete', old.id, old.title, old.content, old.enhanced_content);
        END
      `);

      this.db
        .prepare(
          `
        INSERT OR IGNORE INTO notes_fts(rowid, title, content, enhanced_content)
        SELECT id, COALESCE(title, ''), COALESCE(content, ''), COALESCE(enhanced_content, '')
        FROM notes
      `
        )
        .run();

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS folders (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL UNIQUE,
          is_default INTEGER NOT NULL DEFAULT 0,
          sort_order INTEGER NOT NULL DEFAULT 0,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);

      const folderCount = this.db.prepare("SELECT COUNT(*) as count FROM folders").get();
      if (folderCount.count === 0) {
        const seedFolder = this.db.prepare(
          "INSERT INTO folders (name, is_default, sort_order) VALUES (?, 1, ?)"
        );
        DEFAULT_FOLDER_NAMES.forEach((name, sortOrder) => seedFolder.run(name, sortOrder));
      }

      // Backfill folder_id only when the column is first added: on later
      // launches a NULL folder_id is a legitimate space-root note, not a
      // pre-folders row.
      let folderColumnAdded = true;
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN folder_id INTEGER REFERENCES folders(id)");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
        folderColumnAdded = false;
      }

      if (folderColumnAdded) {
        const personalFolder = this.db
          .prepare("SELECT id FROM folders WHERE name = 'Personal' AND is_default = 1")
          .get();
        if (personalFolder) {
          this.db
            .prepare("UPDATE notes SET folder_id = ? WHERE folder_id IS NULL")
            .run(personalFolder.id);
        }
      }

      // One-time seed (user_version 1): a pre-existing user-created "Videos"
      // folder stays untouched (never promoted to default); URL downloads route
      // to it by name. Guarded so a later delete/rename doesn't resurrect it as
      // an undeletable default on the next launch.
      if (this.db.pragma("user_version", { simple: true }) < 1) {
        const videosFolder = this.db.prepare("SELECT id FROM folders WHERE name = 'Videos'").get();
        if (!videosFolder) {
          const maxOrder = this.db.prepare("SELECT MAX(sort_order) as m FROM folders").get();
          this.db
            .prepare(
              "INSERT OR IGNORE INTO folders (name, is_default, sort_order) VALUES ('Videos', 1, ?)"
            )
            .run((maxOrder?.m ?? 1) + 1);
        }
        this.db.pragma("user_version = 1");
      }

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS actions (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          name TEXT NOT NULL,
          description TEXT NOT NULL DEFAULT '',
          prompt TEXT NOT NULL,
          icon TEXT NOT NULL DEFAULT 'sparkles',
          is_builtin INTEGER NOT NULL DEFAULT 0,
          sort_order INTEGER NOT NULL DEFAULT 0,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);

      try {
        this.db.exec("ALTER TABLE actions ADD COLUMN translation_key TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      // Every row before these columns rewrote the AI summary from the note's
      // material, which is what a template does, so 'template' is the default.
      for (const column of [
        "client_id TEXT",
        "kind TEXT NOT NULL DEFAULT 'template'",
        "sections TEXT",
        "output TEXT",
      ]) {
        try {
          this.db.exec(`ALTER TABLE actions ADD COLUMN ${column}`);
        } catch (err) {
          if (!err.message.includes("duplicate column")) throw err;
        }
      }

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS agent_conversations (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          title TEXT NOT NULL DEFAULT 'Untitled',
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS agent_messages (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          conversation_id INTEGER NOT NULL REFERENCES agent_conversations(id) ON DELETE CASCADE,
          role TEXT NOT NULL CHECK(role IN ('user', 'assistant', 'system')),
          content TEXT NOT NULL,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);

      this.db.exec(
        "CREATE INDEX IF NOT EXISTS idx_agent_messages_conversation ON agent_messages(conversation_id)"
      );

      try {
        this.db.exec("ALTER TABLE agent_messages ADD COLUMN metadata TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE agent_conversations ADD COLUMN archived_at DATETIME");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      // Receipts for agent connector actions. Never holds message content:
      // destination labels, states and result links only.
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS connector_actions (
          id TEXT PRIMARY KEY,
          account_id TEXT,
          connector TEXT NOT NULL,
          action TEXT NOT NULL,
          kind TEXT NOT NULL,
          destination_label TEXT,
          state TEXT NOT NULL,
          result_url TEXT,
          error_code TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);
      this.db.exec(
        "CREATE INDEX IF NOT EXISTS idx_connector_actions_connector ON connector_actions(connector, created_at)"
      );
      // Destination labels name channels and people in someone's workspace,
      // so a receipt belongs to the OpenWhispr account that made it. Tables
      // created before the column existed gain it here.
      try {
        this.db.exec("ALTER TABLE connector_actions ADD COLUMN account_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      this.db.exec(
        "CREATE INDEX IF NOT EXISTS idx_connector_actions_account ON connector_actions(account_id, connector, created_at)"
      );
      try {
        this.db.exec("ALTER TABLE agent_conversations ADD COLUMN cloud_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE agent_conversations ADD COLUMN note_id INTEGER");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      this.db.exec(
        "CREATE INDEX IF NOT EXISTS idx_agent_conversations_note ON agent_conversations(note_id)"
      );
      try {
        this.db.exec("ALTER TABLE agent_conversations ADD COLUMN space_id INTEGER");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE agent_conversations ADD COLUMN folder_id INTEGER");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      this.db.exec(
        "CREATE INDEX IF NOT EXISTS idx_agent_conversations_container ON agent_conversations(space_id, folder_id)"
      );
      // A fork records the chat it was copied from, here and by the client id
      // every device shares, how many of its first messages it copied and the
      // text it was forked with. All but the local parent id sync.
      for (const column of [
        "parent_conversation_id INTEGER",
        "parent_client_conversation_id TEXT",
        "fork_message_count INTEGER",
        "fork_context TEXT",
      ]) {
        try {
          this.db.exec(`ALTER TABLE agent_conversations ADD COLUMN ${column}`);
        } catch (err) {
          if (!err.message.includes("duplicate column")) throw err;
        }
      }
      const builtinKeys = [
        ...BUILTIN_ACTIONS.map((action) => action.translationKey),
        LEGACY_DETAILED_NOTES.translationKey,
      ];
      this.db.transaction(() => {
        // Older builds rename unfamiliar keys. Recover even the retired key
        // before the unknown-key fallback can turn it into a second AI Summary.
        this.db
          .prepare(
            `UPDATE actions SET translation_key = client_id WHERE is_builtin = 1 AND client_id IN (${builtinKeys.map(() => "?").join(", ")}) AND translation_key IS NOT client_id`
          )
          .run(...builtinKeys);

        const hasStockContent = (row, action) => {
          if (row.sections === null) return action.previousPrompts.includes(row.prompt);
          if (row.prompt !== action.prompt) return false;
          try {
            return isDeepStrictEqual(JSON.parse(row.sections), action.sections);
          } catch {
            // Unrecognized data may be a customization; keep it.
            return false;
          }
        };
        // A customized AI Summary isn't the detailed template, so Detailed Notes stays.
        const summaryRow = this.db
          .prepare(
            "SELECT prompt, sections FROM actions WHERE is_builtin = 1 AND translation_key = ?"
          )
          .get(GENERATE_NOTES_KEY);
        const summaryIsStock =
          !summaryRow ||
          hasStockContent(
            summaryRow,
            BUILTIN_ACTIONS.find((action) => action.translationKey === GENERATE_NOTES_KEY)
          );

        const legacyRows = this.db
          .prepare("SELECT * FROM actions WHERE is_builtin = 1 AND translation_key = ?")
          .all(LEGACY_DETAILED_NOTES.translationKey);
        const deleteLegacy = this.db.prepare("DELETE FROM actions WHERE id = ?");
        const settleLegacy = this.db.prepare(
          "UPDATE OR IGNORE actions SET client_id = COALESCE(client_id, ?), sort_order = ?, prompt = ?, sections = ? WHERE id = ?"
        );
        for (const row of legacyRows) {
          const stockContent = hasStockContent(row, LEGACY_DETAILED_NOTES);
          if (
            summaryIsStock &&
            stockContent &&
            row.name === LEGACY_DETAILED_NOTES.name &&
            row.description === LEGACY_DETAILED_NOTES.description &&
            row.icon === LEGACY_DETAILED_NOTES.icon
          ) {
            deleteLegacy.run(row.id);
          } else {
            // A previous flat default still moves to sections, keeping the user's name.
            const upgradesPrompt = stockContent && row.sections === null;
            settleLegacy.run(
              LEGACY_DETAILED_NOTES.translationKey,
              LEGACY_DETAILED_NOTES.sortOrder,
              upgradesPrompt ? LEGACY_DETAILED_NOTES.prompt : row.prompt,
              upgradesPrompt ? JSON.stringify(LEGACY_DETAILED_NOTES.sections) : row.sections,
              row.id
            );
          }
        }

        // Pre-2026 installs carry the default under an older key.
        this.db
          .prepare(
            `UPDATE actions SET translation_key = ? WHERE is_builtin = 1 AND (translation_key IS NULL OR translation_key NOT IN (${builtinKeys.map(() => "?").join(", ")}))`
          )
          .run(GENERATE_NOTES_KEY, ...builtinKeys);
      })();

      // Built-ins: insert any that are missing, and roll a new default out to rows
      // that are still a previous flat default (never a user edit). A built-in's
      // kind and destination are fixed, regardless of prompt edits.
      const selectBuiltin = this.db.prepare(
        "SELECT id, name, description, prompt, sections FROM actions WHERE is_builtin = 1 AND translation_key = ?"
      );
      const insertBuiltin = this.db.prepare(
        "INSERT INTO actions (name, description, prompt, icon, is_builtin, sort_order, translation_key, client_id, kind, sections, output) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?)"
      );
      const upgradeBuiltin = this.db.prepare(
        "UPDATE actions SET prompt = ?, sections = ? WHERE id = ?"
      );
      const settleBuiltin = this.db.prepare(
        "UPDATE actions SET client_id = ?, kind = ?, sort_order = ?, output = ?, name = ?, description = ?, icon = ? WHERE id = ?"
      );
      for (const action of BUILTIN_ACTIONS) {
        const sections = action.sections ? JSON.stringify(action.sections) : null;
        const existing = selectBuiltin.get(action.translationKey);
        if (!existing) {
          insertBuiltin.run(
            action.name,
            action.description,
            action.prompt,
            action.icon,
            action.sortOrder,
            action.translationKey,
            action.translationKey,
            action.kind,
            sections,
            action.output
          );
          continue;
        }
        const upgradesPrompt =
          existing.sections === null && action.previousPrompts.includes(existing.prompt);
        if (upgradesPrompt) {
          upgradeBuiltin.run(action.prompt, sections, existing.id);
        }
        settleBuiltin.run(
          action.translationKey,
          action.kind,
          action.sortOrder,
          action.output,
          action.previousNames?.includes(existing.name) ? action.name : existing.name,
          (
            action.previousDescriptions?.length
              ? action.previousDescriptions.includes(existing.description)
              : upgradesPrompt
          )
            ? action.description
            : existing.description,
          action.icon,
          existing.id
        );
      }

      const actionsWithoutClientId = this.db
        .prepare("SELECT id FROM actions WHERE client_id IS NULL")
        .all();
      const setActionClientId = this.db.prepare("UPDATE actions SET client_id = ? WHERE id = ?");
      for (const row of actionsWithoutClientId) setActionClientId.run(randomUUID(), row.id);
      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_actions_client_id ON actions(client_id) WHERE client_id IS NOT NULL"
      );

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS google_calendar_tokens (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          google_email TEXT NOT NULL UNIQUE,
          access_token TEXT NOT NULL,
          refresh_token TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          scope TEXT NOT NULL,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);

      // Migration: add UNIQUE constraint to google_email if table already existed without it
      try {
        const tableInfo = this.db.pragma("index_list('google_calendar_tokens')");
        const hasUniqueEmail = tableInfo.some((idx) => {
          if (!idx.unique) return false;
          const cols = this.db.pragma(`index_info('${idx.name}')`);
          return cols.length === 1 && cols[0].name === "google_email";
        });
        if (!hasUniqueEmail) {
          this.db.exec(
            "CREATE UNIQUE INDEX IF NOT EXISTS idx_google_calendar_tokens_email ON google_calendar_tokens(google_email)"
          );
        }
      } catch (err) {
        debugLogger.error(
          "Migration: google_email unique index",
          { error: err.message },
          "database"
        );
      }

      this.db.exec(CALENDAR_SCHEMA.google_calendars);

      try {
        this.db.exec("ALTER TABLE google_calendars ADD COLUMN account_email TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      try {
        this.db.exec("ALTER TABLE google_calendars ADD COLUMN sync_token_expires_at INTEGER");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      try {
        this.db.exec(
          "ALTER TABLE google_calendars ADD COLUMN is_primary INTEGER NOT NULL DEFAULT 0"
        );
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS microsoft_calendar_tokens (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          microsoft_email TEXT NOT NULL UNIQUE,
          access_token TEXT NOT NULL,
          refresh_token TEXT NOT NULL,
          expires_at INTEGER NOT NULL,
          scope TEXT NOT NULL,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);

      const microsoftColumns = this.db.pragma("table_info(microsoft_calendar_tokens)");
      for (const column of ["tenant_id", "object_id", "own_addresses"]) {
        if (!microsoftColumns.some(({ name }) => name === column)) {
          this.db.exec(`ALTER TABLE microsoft_calendar_tokens ADD COLUMN ${column} TEXT`);
        }
      }

      // A calendar login belongs to the OpenWhispr account that connected it
      // (account_id; NULL when it was connected signed out). Logins stored
      // before that was recorded are marked legacy here and shown to nobody
      // until the user_version 7 step attributes them (see
      // _attributeLegacyCalendarLogins), so a device whose v6 split keeps
      // failing never shows them to the wrong account.
      this.db.transaction(() => {
        for (const table of CALENDAR_TOKEN_TABLES) {
          const columns = this.db.pragma(`table_info(${table})`);
          if (!columns.some((column) => column.name === "account_id")) {
            this.db.exec(`ALTER TABLE ${table} ADD COLUMN account_id TEXT`);
          }
          if (!columns.some((column) => column.name === "legacy_unattributed")) {
            this.db.exec(
              `ALTER TABLE ${table} ADD COLUMN legacy_unattributed INTEGER NOT NULL DEFAULT 0`
            );
            this.db.exec(`UPDATE ${table} SET legacy_unattributed = 1`);
          }
        }
      })();

      this.db.exec(CALENDAR_SCHEMA.microsoft_calendars);
      // A calendar kept only for meetings notes link to (see
      // _resetUnverifiedMicrosoftLogin) until the provider lists it again.
      try {
        this.db.exec(
          "ALTER TABLE microsoft_calendars ADD COLUMN kept_for_notes INTEGER NOT NULL DEFAULT 0"
        );
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      // One-time reset (user_version 2): pre-fix builds stored recurring
      // occurrences untitled when the series-master fetch failed, and delta
      // never re-delivers them; a forced full sync re-fetches them fixed.
      if (this.db.pragma("user_version", { simple: true }) < 2) {
        this.db.exec(
          "UPDATE microsoft_calendars SET sync_token = NULL, sync_token_expires_at = NULL"
        );
        this.db.pragma("user_version = 2");
      }

      // One-time reset (user_version 3): older builds stored rooms without a
      // resource flag, and incremental syncs never resend unchanged events; a
      // forced full sync stores them flagged, purges the rooms those builds
      // wrote to contacts and tags the contacts it sees with their source.
      if (this.db.pragma("user_version", { simple: true }) < 3) {
        this.db.exec("UPDATE google_calendars SET sync_token = NULL, sync_token_expires_at = NULL");
        this.db.exec(
          "UPDATE microsoft_calendars SET sync_token = NULL, sync_token_expires_at = NULL"
        );
        this.db.pragma("user_version = 3");
      }

      this.db.exec(CALENDAR_SCHEMA.calendar_events);

      try {
        this.db.exec(
          "ALTER TABLE calendar_events ADD COLUMN provider TEXT NOT NULL DEFAULT 'google'"
        );
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      let availabilitySchemaChanged = false;
      for (const column of ["availability_status", "self_response_status"]) {
        try {
          this.db.exec(
            `ALTER TABLE calendar_events ADD COLUMN ${column} TEXT NOT NULL DEFAULT 'unknown'`
          );
          availabilitySchemaChanged = true;
        } catch (err) {
          if (!err.message.includes("duplicate column")) throw err;
        }
      }
      if (availabilitySchemaChanged) {
        // Existing incremental tokens will not resend unchanged free/declined
        // events, so rebuild both REST caches once with the new semantics.
        this.db
          .prepare("UPDATE google_calendars SET sync_token = NULL, sync_token_expires_at = NULL")
          .run();
        this.db
          .prepare("UPDATE microsoft_calendars SET sync_token = NULL, sync_token_expires_at = NULL")
          .run();
      }

      // One-time reset (user_version 4): older builds took a shared Google
      // calendar owner's RSVP as the connected user's; clear those cached
      // responses and force a full sync of those calendars.
      if (this.db.pragma("user_version", { simple: true }) < 4) {
        this.db.exec(`
          UPDATE calendar_events SET self_response_status = 'unknown'
          WHERE provider = 'google' AND NOT EXISTS (
            SELECT 1 FROM google_calendars c
            WHERE c.id = calendar_events.calendar_id
              AND (c.is_primary = 1 OR c.id = c.account_email)
          );
          UPDATE google_calendars SET sync_token = NULL, sync_token_expires_at = NULL
          WHERE is_primary = 0 AND (account_email IS NULL OR id != account_email);
        `);
        this.db.pragma("user_version = 4");
      }

      // One-time reset (user_version 5): the stored lookback widened to
      // CALENDAR_LOOKBACK_DAYS so notes can link recent past events, and REST
      // sync tokens pin the window they were created with. The full sync also
      // fills calendar_events.web_link.
      if (this.db.pragma("user_version", { simple: true }) < 5) {
        this.db.exec(`
          UPDATE google_calendars SET sync_token = NULL, sync_token_expires_at = NULL;
          UPDATE microsoft_calendars SET sync_token = NULL, sync_token_expires_at = NULL;
        `);
        this.db.pragma("user_version = 5");
      }

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS apple_calendars (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          color TEXT,
          source_name TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);

      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN transcript TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN calendar_event_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      try {
        this.db.exec("ALTER TABLE calendar_events ADD COLUMN attendees TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      this.db.transaction(() => {
        const columns = this.db.pragma("table_info(calendar_events)");
        // Older caches discarded provider visibility flags. A full sync replaces
        // these provisional rows as soon as each provider can supply a roster.
        if (!columns.some((column) => column.name === "attendees_omitted")) {
          this.db.exec(`
            ALTER TABLE calendar_events ADD COLUMN attendees_omitted INTEGER NOT NULL DEFAULT 0;
            UPDATE calendar_events SET attendees_omitted = 1;
            UPDATE google_calendars SET sync_token = NULL, sync_token_expires_at = NULL;
            UPDATE microsoft_calendars SET sync_token = NULL, sync_token_expires_at = NULL;
          `);
        }
        // Apple previously discarded the host address when the user organized
        // the event. The next EventKit snapshot restores it.
        if (!columns.some((column) => column.name === "organizer_self")) {
          this.db.exec(`
            ALTER TABLE calendar_events ADD COLUMN organizer_self INTEGER NOT NULL DEFAULT 0;
            UPDATE calendar_events SET attendees_omitted = 1 WHERE provider = 'apple';
          `);
        }
      })();
      // The event's page in Google Calendar or Outlook on the web; Apple has
      // none. The user_version 5 full sync fills it for rows in the sync window.
      try {
        this.db.exec("ALTER TABLE calendar_events ADD COLUMN web_link TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      migrateCalendarCache(this.db);
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN participants TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN diarization_enabled INTEGER");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN expected_speaker_count INTEGER");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS contacts (
          email TEXT PRIMARY KEY,
          display_name TEXT,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);

      // Every source (see contactSource) that has seen a contact, so a
      // disconnect only removes people no other source still has. Rows older
      // builds stored have none.
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS contact_sources (
          email TEXT NOT NULL REFERENCES contacts(email) ON DELETE CASCADE,
          source TEXT NOT NULL,
          PRIMARY KEY (email, source)
        )
      `);
      this.db.transaction(() => {
        const columns = this.db.pragma("table_info(contact_sources)");
        if (!columns.some((column) => column.name === "display_name")) {
          this.db.exec(`
            ALTER TABLE contact_sources ADD COLUMN display_name TEXT;
            ALTER TABLE contact_sources ADD COLUMN created_at DATETIME;
            ALTER TABLE contact_sources ADD COLUMN updated_at DATETIME;
          `);
          // The old name was overwritten by whichever login synced last. Only
          // copy it when its source is unambiguous. A later sync fills in names
          // for shared addresses independently for each login.
          this.db.exec(`
            UPDATE contact_sources SET
              display_name = CASE WHEN NOT EXISTS (
                SELECT 1 FROM contact_sources AS other
                 WHERE other.email = contact_sources.email AND other.source != contact_sources.source
              ) THEN contacts.display_name END,
              created_at = contacts.created_at, updated_at = contacts.updated_at
            FROM contacts WHERE contacts.email = contact_sources.email;
            UPDATE contacts SET display_name = NULL WHERE email IN (SELECT email FROM contact_sources);
          `);
        }
        // Pre-release builds kept a single source in contacts.source.
        if (this.db.pragma("table_info(contacts)").some((column) => column.name === "source")) {
          this.db.exec(`
            INSERT OR IGNORE INTO contact_sources (email, source, display_name, created_at, updated_at)
            SELECT email, source, display_name, created_at, updated_at FROM contacts WHERE source IS NOT NULL;
            UPDATE contacts SET source = NULL, display_name = NULL WHERE source IS NOT NULL;
          `);
        }
      })();

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS speaker_profiles (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          display_name TEXT NOT NULL,
          email TEXT,
          embedding BLOB NOT NULL,
          embedding_version INTEGER,
          sample_count INTEGER DEFAULT 1,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);

      this.db.exec(
        "CREATE INDEX IF NOT EXISTS idx_speaker_profiles_email_lower ON speaker_profiles(lower(email))"
      );

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS speaker_mappings (
          note_id INTEGER NOT NULL,
          speaker_id TEXT NOT NULL,
          profile_id INTEGER,
          display_name TEXT NOT NULL,
          PRIMARY KEY (note_id, speaker_id),
          FOREIGN KEY (note_id) REFERENCES notes(id) ON DELETE CASCADE,
          FOREIGN KEY (profile_id) REFERENCES speaker_profiles(id) ON DELETE SET NULL
        )
      `);

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS note_speaker_embeddings (
          note_id INTEGER NOT NULL,
          speaker_id TEXT NOT NULL,
          embedding BLOB NOT NULL,
          embedding_version INTEGER,
          PRIMARY KEY (note_id, speaker_id),
          FOREIGN KEY (note_id) REFERENCES notes(id) ON DELETE CASCADE
        )
      `);

      // A cloud folder delete is optimistic until the API answers. Keep the
      // exact pre-delete row state in a durable journal so a permission denial
      // can revive the same folder, notes, speakers, and conversations even
      // after an app restart. Content stays in its owning tables; the journal
      // contains only identity and sync metadata.
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS optimistic_folder_delete_rows (
          folder_id INTEGER NOT NULL,
          entity_type TEXT NOT NULL,
          entity_id INTEGER NOT NULL,
          original_sync_status TEXT,
          original_deleted_at TEXT,
          original_updated_at TEXT,
          PRIMARY KEY (folder_id, entity_type, entity_id)
        )
      `);
      this.db.exec(
        "CREATE INDEX IF NOT EXISTS idx_optimistic_folder_delete_entity ON optimistic_folder_delete_rows(entity_type, entity_id)"
      );

      // Sync columns for notes
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN client_note_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN sync_status TEXT DEFAULT 'pending'");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN deleted_at TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN is_shared INTEGER NOT NULL DEFAULT 0");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN share_token TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      // Sync columns for folders
      try {
        this.db.exec("ALTER TABLE folders ADD COLUMN client_folder_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE folders ADD COLUMN cloud_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE folders ADD COLUMN sync_status TEXT DEFAULT 'pending'");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE folders ADD COLUMN deleted_at TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE folders ADD COLUMN updated_at DATETIME");
        this.db.exec("UPDATE folders SET updated_at = created_at WHERE updated_at IS NULL");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      // Sync columns for agent_conversations
      try {
        this.db.exec("ALTER TABLE agent_conversations ADD COLUMN client_conversation_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec(
          "ALTER TABLE agent_conversations ADD COLUMN sync_status TEXT DEFAULT 'pending'"
        );
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE agent_conversations ADD COLUMN deleted_at TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      // Set just before a create request is sent, so a create whose reply never
      // arrives still counts as one the server may hold. A create that failed
      // before this column existed counts too.
      let addedCreateAttempts = false;
      for (const table of ["notes", "agent_conversations"]) {
        try {
          this.db.exec(
            `ALTER TABLE ${table} ADD COLUMN cloud_create_attempted INTEGER NOT NULL DEFAULT 0`
          );
          addedCreateAttempts = true;
        } catch (err) {
          if (!err.message.includes("duplicate column")) throw err;
        }
      }
      if (addedCreateAttempts) {
        this.db.exec(
          "UPDATE notes SET cloud_create_attempted = 1 WHERE cloud_id IS NULL AND sync_status = 'error'"
        );
        this._removeNeverSyncedTombstones();
      }

      // Sync columns for transcriptions
      try {
        this.db.exec("ALTER TABLE transcriptions ADD COLUMN client_transcription_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE transcriptions ADD COLUMN cloud_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE transcriptions ADD COLUMN sync_status TEXT DEFAULT 'pending'");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE transcriptions ADD COLUMN deleted_at TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      // Sync columns for custom_dictionary
      try {
        this.db.exec("ALTER TABLE custom_dictionary ADD COLUMN client_dict_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE custom_dictionary ADD COLUMN cloud_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec(
          "ALTER TABLE custom_dictionary ADD COLUMN source TEXT NOT NULL DEFAULT 'manual'"
        );
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE custom_dictionary ADD COLUMN sync_status TEXT DEFAULT 'pending'");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE custom_dictionary ADD COLUMN deleted_at TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE custom_dictionary ADD COLUMN updated_at DATETIME");
        this.db.exec(
          "UPDATE custom_dictionary SET updated_at = created_at WHERE updated_at IS NULL"
        );
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      // Set when the word was shared into a team list. The row stays live as
      // the sharer's own fallback, so sharing can never lose a word.
      try {
        this.db.exec("ALTER TABLE custom_dictionary ADD COLUMN shared_at TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      // 1 while a local set or clear of shared_at awaits its push. Only then
      // does the push send shared_at: another device may have set it meanwhile.
      try {
        this.db.exec(
          "ALTER TABLE custom_dictionary ADD COLUMN shared_at_dirty INTEGER NOT NULL DEFAULT 0"
        );
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      // 1 on a moved word's tombstone written because its shared copy went
      // (retireMovedDictionaryWords), so a restore or un-hide can revive it.
      try {
        this.db.exec(
          "ALTER TABLE custom_dictionary ADD COLUMN fallback_retired INTEGER NOT NULL DEFAULT 0"
        );
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }



      // Every file the note-file mirror wrote, with a hash of what it wrote, so it
      // only ever replaces or removes its own unchanged files. Kept per base path,
      // since the mirror's location can change.
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS note_mirror_files (
          base_path TEXT NOT NULL,
          rel_path TEXT NOT NULL,
          owner_id INTEGER,
          kind TEXT NOT NULL CHECK (kind IN ('note', 'transcript', 'dir')),
          content_hash TEXT,
          PRIMARY KEY (base_path, rel_path)
        )
      `);
      this.db.exec(
        "CREATE INDEX IF NOT EXISTS idx_note_mirror_files_owner ON note_mirror_files(base_path, owner_id)"
      );



      // Sync columns for skills (Cloud backup)
      for (const column of [
        "client_skill_id TEXT",
        "cloud_id TEXT",
        "sync_status TEXT DEFAULT 'pending'",
        "deleted_at TEXT",
        // The content hash the cloud last held, so a switch-only change sends no files.
        "synced_hash TEXT",
      ]) {
        try {
          this.db.exec(`ALTER TABLE skills ADD COLUMN ${column}`);
        } catch (err) {
          if (!err.message.includes("duplicate column")) throw err;
        }
      }

      // Backfill client IDs for existing rows
      const syncTables = [
        { table: "notes", col: "client_note_id" },
        { table: "folders", col: "client_folder_id" },
        { table: "agent_conversations", col: "client_conversation_id" },
        { table: "transcriptions", col: "client_transcription_id" },
        { table: "custom_dictionary", col: "client_dict_id" },
        { table: "snippets", col: "client_snippet_id" },
        { table: "skills", col: "client_skill_id" },
      ];
      for (const { table, col } of syncTables) {
        const rows = this.db.prepare(`SELECT id FROM ${table} WHERE ${col} IS NULL`).all();
        const stmt = this.db.prepare(`UPDATE ${table} SET ${col} = ? WHERE id = ?`);
        for (const row of rows) {
          stmt.run(randomUUID(), row.id);
        }
      }

      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_notes_client_note_id ON notes(client_note_id)"
      );
      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_folders_client_folder_id ON folders(client_folder_id)"
      );
      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_conversations_client_id ON agent_conversations(client_conversation_id)"
      );
      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_transcriptions_client_id ON transcriptions(client_transcription_id)"
      );
      this.db.exec(
        "CREATE INDEX IF NOT EXISTS idx_transcriptions_cloud_id ON transcriptions(cloud_id)"
      );

      this.db.exec(`
        CREATE TABLE IF NOT EXISTS analytics_events (
          event_id TEXT PRIMARY KEY,
          account_id TEXT,
          occurred_at TEXT NOT NULL,
          local_date TEXT NOT NULL,
          word_count INTEGER NOT NULL CHECK (word_count > 0),
          spoken_duration_ms INTEGER,
          mode TEXT NOT NULL,
          provider TEXT,
          model TEXT,
          counter_version INTEGER NOT NULL DEFAULT 1,
          sync_status TEXT NOT NULL DEFAULT 'pending',
          deleted_at TEXT,
          created_at TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP
        );
        CREATE INDEX IF NOT EXISTS idx_analytics_events_account_date
          ON analytics_events(account_id, local_date);
        CREATE TABLE IF NOT EXISTS analytics_clear_requests (
          account_id TEXT PRIMARY KEY,
          cleared_through TEXT NOT NULL,
          synced INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS analytics_device_clear_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          cleared_through TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS analytics_account_clear_state (
          account_scope TEXT PRIMARY KEY,
          cleared_through TEXT NOT NULL
        );
        CREATE TABLE IF NOT EXISTS analytics_history_backfill_state (
          id INTEGER PRIMARY KEY CHECK (id = 1),
          version INTEGER NOT NULL,
          scanned_through_transcription_id INTEGER NOT NULL DEFAULT 0
            CHECK (scanned_through_transcription_id >= 0)
        );
      `);
      // Repair databases created before analytics deletion tombstones were
      // introduced. SQLite has no ADD COLUMN IF NOT EXISTS syntax.
      try {
        this.db.exec("ALTER TABLE analytics_events ADD COLUMN deleted_at TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      this._initPersonalRowAccounts();

      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_custom_dictionary_client_id ON custom_dictionary(client_dict_id)"
      );
      // Cloud batch-create matches responses by client_dict_id, so a row
      // without one can never be marked synced and re-uploads every pass. Rows
      // written straight to SQLite don't set it (#1295), so the schema does.
      this.db.exec(`
        CREATE TRIGGER IF NOT EXISTS custom_dictionary_client_id_default
        AFTER INSERT ON custom_dictionary
        WHEN new.client_dict_id IS NULL
        BEGIN
          UPDATE custom_dictionary SET client_dict_id =
            lower(hex(randomblob(4))) || '-' || lower(hex(randomblob(2))) || '-4' ||
            substr(lower(hex(randomblob(2))), 2) || '-' ||
            substr('89ab', abs(random()) % 4 + 1, 1) || substr(lower(hex(randomblob(2))), 2) ||
            '-' || lower(hex(randomblob(6)))
          WHERE id = new.id;
        END
      `);
      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_snippets_client_id ON snippets(client_snippet_id) WHERE client_snippet_id IS NOT NULL"
      );
      // An active trigger is unique per account, not per device: two accounts
      // on one machine may each keep their own "addr". The index keeps its
      // device-wide name so an older build's CREATE UNIQUE INDEX IF NOT EXISTS
      // finds it and skips, instead of failing to open the database.
      const triggerIndex = this.db
        .prepare(
          "SELECT sql FROM sqlite_master WHERE type = 'index' AND name = 'idx_snippets_trigger_lower_active'"
        )
        .get();
      if (triggerIndex && !triggerIndex.sql.includes("account_id")) {
        this.db.exec("DROP INDEX idx_snippets_trigger_lower_active");
      }
      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_snippets_trigger_lower_active ON snippets(COALESCE(account_id, ''), lower(trigger)) WHERE deleted_at IS NULL"
      );
      this.db.exec(
        "CREATE INDEX IF NOT EXISTS idx_snippets_pending_sync ON snippets(sync_status) WHERE sync_status = 'pending'"
      );
      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_skills_client_id ON skills(client_skill_id) WHERE client_skill_id IS NOT NULL"
      );
      this.db.exec(
        "CREATE INDEX IF NOT EXISTS idx_skills_pending_sync ON skills(sync_status) WHERE sync_status = 'pending'"
      );

      // A team space mirrors a cloud space. A private space has no cloud row
      // (its notes back up with their workspace as placement): there is one
      // per account and workspace (account_id and workspace_id, added below).
      // The private row with neither is the signed-out stand-in; an account's
      // row with no workspace holds its notes until its default workspace is
      // known.
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS spaces (
          id              INTEGER PRIMARY KEY AUTOINCREMENT,
          client_space_id TEXT,
          cloud_team_id   TEXT,
          workspace_id    TEXT,
          kind            TEXT NOT NULL DEFAULT 'team' CHECK (kind IN ('private','team')),
          name            TEXT NOT NULL,
          emoji           TEXT,
          sort_order      INTEGER NOT NULL DEFAULT 0,
          my_role         TEXT,
          member_count    INTEGER,
          sync_status     TEXT NOT NULL DEFAULT 'pending',
          deleted_at      TEXT,
          created_at      DATETIME DEFAULT CURRENT_TIMESTAMP,
          updated_at      DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);
      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_spaces_client_space_id ON spaces(client_space_id)"
      );
      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_spaces_cloud_team_id ON spaces(cloud_team_id) WHERE cloud_team_id IS NOT NULL"
      );

      // First-class spaces: a space mirrors a cloud space with one or more
      // assigned teams. cloud_team_id survives only so pre-spaces rows can be
      // adopted by upsertSpaceFromCloud (matched via the space's single
      // backfilled team).
      try {
        this.db.exec("ALTER TABLE spaces ADD COLUMN cloud_space_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        // JSON array of { id, name, my_role } mirrored from GET /api/me/spaces.
        this.db.exec("ALTER TABLE spaces ADD COLUMN teams TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        // Direct space_members grant ('admin' | 'member'), distinct from the
        // effective my_role: it decides whether the user can leave the space.
        this.db.exec("ALTER TABLE spaces ADD COLUMN my_direct_role TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        // JSON object of server-computed capabilities (edit_notes, manage_members,
        // manage_settings, leave) mirrored from GET /api/me/spaces; NULL from
        // an older API, so callers fall back to the role.
        this.db.exec("ALTER TABLE spaces ADD COLUMN capabilities TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_spaces_cloud_space_id ON spaces(cloud_space_id) WHERE cloud_space_id IS NOT NULL"
      );
      try {
        this.db.exec("ALTER TABLE spaces ADD COLUMN account_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_spaces_private_identity ON spaces(COALESCE(account_id, ''), COALESCE(workspace_id, '')) WHERE kind = 'private' AND deleted_at IS NULL"
      );
      try {
        // Marks the account's default private space once its default workspace
        // is bound, so it is found again after the account changes, before the
        // renderer names the workspace.
        this.db.exec("ALTER TABLE spaces ADD COLUMN is_default_private INTEGER NOT NULL DEFAULT 0");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_spaces_private_default ON spaces(account_id) WHERE kind = 'private' AND is_default_private = 1 AND deleted_at IS NULL"
      );

      if (this.getPrivateSpaceId() == null) {
        this.db
          .prepare(
            "INSERT INTO spaces (client_space_id, kind, name, sort_order, sync_status) VALUES (?, 'private', 'Personal', 0, 'synced')"
          )
          .run(randomUUID());
      }

      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN space_id INTEGER");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE folders ADD COLUMN space_id INTEGER");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      // Rebuild folders to drop the table-level UNIQUE(name); per-space name
      // uniqueness is enforced by idx_folders_space_legacy_name and
      // idx_folders_space_account_name below.
      // better-sqlite3 enables foreign_keys by default, so DROP TABLE folders
      // would fail while notes.folder_id rows reference it; the pragma is a
      // no-op inside a transaction, so toggle it around the rebuild.
      const foldersTable = this.db
        .prepare("SELECT sql FROM sqlite_master WHERE type = 'table' AND name = 'folders'")
        .get();
      if (foldersTable?.sql.includes("UNIQUE")) {
        const foreignKeysWereOn = this.db.pragma("foreign_keys", { simple: true }) === 1;
        this.db.pragma("foreign_keys = OFF");
        try {
          this.db.transaction(() => {
            this.db.exec(`
            CREATE TABLE folders_new (
              id INTEGER PRIMARY KEY AUTOINCREMENT,
              name TEXT NOT NULL,
              is_default INTEGER NOT NULL DEFAULT 0,
              sort_order INTEGER NOT NULL DEFAULT 0,
              created_at DATETIME DEFAULT CURRENT_TIMESTAMP,
              updated_at DATETIME DEFAULT CURRENT_TIMESTAMP,
              client_folder_id TEXT,
              cloud_id TEXT,
              sync_status TEXT DEFAULT 'pending',
              deleted_at TEXT,
              space_id INTEGER
            )
          `);
            this.db.exec(`
            INSERT INTO folders_new (id, name, is_default, sort_order, created_at, updated_at,
              client_folder_id, cloud_id, sync_status, deleted_at, space_id)
            SELECT id, name, is_default, sort_order, created_at, updated_at,
              client_folder_id, cloud_id, sync_status, deleted_at, space_id
            FROM folders
          `);
            this.db.exec("DROP TABLE folders");
            this.db.exec("ALTER TABLE folders_new RENAME TO folders");
            this.db.exec(
              "CREATE UNIQUE INDEX IF NOT EXISTS idx_folders_client_folder_id ON folders(client_folder_id)"
            );
          })();
        } finally {
          if (foreignKeysWereOn) this.db.pragma("foreign_keys = ON");
        }
      }
      const standInId = this.getPrivateSpaceId();
      this.db.prepare("UPDATE folders SET space_id = ? WHERE space_id IS NULL").run(standInId);
      this.db.prepare("UPDATE notes SET space_id = ? WHERE space_id IS NULL").run(standInId);

      this.db.exec("CREATE INDEX IF NOT EXISTS idx_notes_folder_id ON notes(folder_id)");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_notes_updated_at ON notes(updated_at)");
      this.db.exec(
        "CREATE INDEX IF NOT EXISTS idx_notes_space_updated ON notes(space_id, updated_at)"
      );
      this.db.exec(
        "CREATE INDEX IF NOT EXISTS idx_folders_space_sort ON folders(space_id, sort_order)"
      );

      // Account attribution is intentionally nullable. Existing rows remain
      // device-owned legacy content; workspace rows are never attributed to a
      // personal account and therefore cannot be erased with that account.
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN account_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE folders ADD COLUMN account_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_notes_account_id ON notes(account_id)");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_notes_cloud_id ON notes(cloud_id)");
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_folders_account_id ON folders(account_id)");
      // Builds before per-account folders kept names unique per space alone,
      // which fails once two accounts' default folders share a space; never
      // re-create it, or launch fails on such a database.
      this.db.exec("DROP INDEX IF EXISTS idx_folders_space_name");
      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_folders_space_legacy_name ON folders(space_id, name) WHERE deleted_at IS NULL AND account_id IS NULL"
      );
      this.db.exec(
        "CREATE UNIQUE INDEX IF NOT EXISTS idx_folders_space_account_name ON folders(space_id, account_id, name) WHERE deleted_at IS NULL AND account_id IS NOT NULL"
      );


      // Cloud-backed rows that just LEFT a team must keep pushing their scope
      // retraction (D6) even in the backup-off team-only pass, where the
      // pending queues otherwise filter on the row's CURRENT space kind.
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN left_team INTEGER NOT NULL DEFAULT 0");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE folders ADD COLUMN left_team INTEGER NOT NULL DEFAULT 0");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      // One level of subfolders: a subfolder's parent is always a top-level
      // folder in the same space.
      try {
        this.db.exec(
          "ALTER TABLE folders ADD COLUMN parent_folder_id INTEGER REFERENCES folders(id) ON DELETE SET NULL"
        );
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      this.db.exec("CREATE INDEX IF NOT EXISTS idx_folders_parent ON folders(parent_folder_id)");

      // Set on a note tombstone that holds text its cloud copy lacks (a
      // recording's transcript kept after the delete): a denied delete brings
      // it back pending, so that text is pushed rather than replaced by the
      // server's copy. Local only; never sent or pulled.
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN restore_pending INTEGER NOT NULL DEFAULT 0");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      // Last cloud editor (CloudNote.updated_by_user_id); only populated on
      // cloud pull — local edits don't set it. Resolved to a display name via
      // the team roster when rendering note authorship.
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN updated_by_user_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      // Server updated_at this device last acked (push response or pull),
      // echoed verbatim as base_updated_at on the next PATCH so the server can
      // 409 a stale overwrite. Local edits never touch it; NULL means the note
      // predates the guard and pushes last-write-wins once.
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN cloud_updated_at TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      // The note's owner (CloudNote.user_id) — who created it, not who last
      // edited it (updated_by_user_id). Drives the client-side delete/scope
      // permission checks; NULL until a cloud pull or push response fills it.
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN owner_user_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE notes ADD COLUMN created_by_user_id TEXT");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }



      // Speaker-embedding schema version. Rows written before this column existed
      // predate the Kaldi/CMN fbank fix, so their embeddings live in an
      // incompatible space; leaving the column NULL marks them stale so matching
      // skips them until the speaker is re-enrolled (see EMBEDDING_VERSION).
      try {
        this.db.exec("ALTER TABLE speaker_profiles ADD COLUMN embedding_version INTEGER");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }
      try {
        this.db.exec("ALTER TABLE note_speaker_embeddings ADD COLUMN embedding_version INTEGER");
      } catch (err) {
        if (!err.message.includes("duplicate column")) throw err;
      }

      // Space vector purges owed to Qdrant while the sidecar was down/booting;
      // drained on the next semantic search activation.
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS pending_vector_purges (
          space_id   INTEGER PRIMARY KEY,
          created_at DATETIME DEFAULT CURRENT_TIMESTAMP
        )
      `);
      this._initVectorChangeJournal();
      try {
        noteUndo.initializeNoteUndo(this.db);
        this.noteUndoReady = true;
      } catch (error) {
        // Undo is a convenience: it must never keep the notes database from
        // opening. Without it, assistant edits save as plain updates.
        debugLogger.error("Assistant note Undo unavailable", { error: error.message }, "database");
      }
if (this.db.pragma("user_version",{simple:true}) < 8) {
        this.db.transaction(()=>this._foldLocalData())();
      }
      return true;
    } catch (error) {
      debugLogger.error("Database initialization failed", { error: error.message }, "database");
      throw error;
    }
  }

  saveTranscription(
    text,
    rawText = null,
    {
      status = "completed",
      errorMessage = null,
      errorCode = null,
      routeKind = null,
      appRuleId = null,
      clientTranscriptionId = randomUUID(),
      analyticsOccurredAt = null,
    } = {}
  ) {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      // With an occurrence time this column carries when the dictation was
      // spoken rather than when the row was written -- earlier by the length
      // of the recording plus transcription. History reads it through
      // normalizeDbDate, which already branches on a trailing zone.
      // Keep the existing SQLite-friendly separator so mixed old/new rows
      // continue to sort chronologically, while the trailing Z marks this as
      // an exact client-captured instant for clear-state reconciliation.
      const occurredAt = toDbTimestamp(analyticsOccurredAt);
      const spokenUnder = null;
      const stmt = this.db.prepare(
        `INSERT INTO transcriptions (
           text, raw_text, status, error_message, error_code, route_kind, app_rule_id,
           client_transcription_id, timestamp, account_id
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, COALESCE(?, CURRENT_TIMESTAMP), ?)`
      );
      const result = stmt.run(
        text,
        rawText,
        status,
        errorMessage,
        errorCode,
        routeKind,
        appRuleId,
        clientTranscriptionId,
        occurredAt,
        spokenUnder
      );
      // Spoken signed out, landing after a sign-in: the sign-in's claim has already run, and
      // set-active-account-scope doesn't run it again for the same account.
      if (spokenUnder === null && null) this.claimSignedOutLocalRows();

      const fetchStmt = this.db.prepare("SELECT * FROM transcriptions WHERE id = ?");
      const transcription = fetchStmt.get(result.lastInsertRowid);

      return { id: result.lastInsertRowid, success: true, transcription };
    } catch (error) {
      debugLogger.error("Error saving transcription", { error: error.message }, "database");
      throw error;
    }
  }

  // cloud leaves blank for uploads and older clients, so every full pull stored
  // tells it apart from the one kept: same cloud row, text and status, no audio,
  // delete is pushed by cloud id and would take the dictation itself. The copy
  // other copies' history counters leaves the dictation counted once here.
  // counters itself and may have kept any copy's, so a pushed delete could
  // earliest timestamp, since a copy pulled by an older build is dated to the

  _ensureAnalyticsHistoryBackfillState(version) {
    this.db
      .prepare(
        `INSERT INTO analytics_history_backfill_state (
           id, version, scanned_through_transcription_id
         ) VALUES (1, ?, 0)
         ON CONFLICT(id) DO UPDATE SET
           version = excluded.version,
           scanned_through_transcription_id = 0
         WHERE analytics_history_backfill_state.version <> excluded.version`
      )
      .run(version);
    return this.db
      .prepare(
        `SELECT version, scanned_through_transcription_id
         FROM analytics_history_backfill_state WHERE id = 1`
      )
      .get();
  }

  getAnalyticsHistoryBackfillState(version = ANALYTICS_HISTORY_BACKFILL_VERSION) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const safeVersion = Math.max(1, Math.trunc(Number(version)) || 1);
      return this.db.transaction(() => {
        const state = this._ensureAnalyticsHistoryBackfillState(safeVersion);
        const target = this.db
          .prepare("SELECT COALESCE(MAX(id), 0) AS id FROM transcriptions")
          .get();
        return {
          version: safeVersion,
          scannedThroughId: Number(state.scanned_through_transcription_id),
          targetId: Number(target.id),
        };
      })();
    } catch (error) {
      debugLogger.error(
        "Error reading analytics history backfill state",
        { error: error.message },
        "database"
      );
      throw error;
    }
  }

  _invalidateAnalyticsHistoryFromTranscription(id) {
    const resumeBeforeId = Math.max(0, Math.trunc(Number(id)) - 1);
    this.db
      .prepare(
        `INSERT INTO analytics_history_backfill_state (
           id, version, scanned_through_transcription_id
         ) VALUES (1, ?, 0)
         ON CONFLICT(id) DO UPDATE SET
           version = excluded.version,
           scanned_through_transcription_id = CASE
             WHEN analytics_history_backfill_state.version = excluded.version
             THEN MIN(
               analytics_history_backfill_state.scanned_through_transcription_id,
               ?
             )
             ELSE 0
           END`
      )
      .run(ANALYTICS_HISTORY_BACKFILL_VERSION, resumeBeforeId);
  }

  backfillAnalyticsHistoryBatch({
    afterId = 0,
    throughId = null,
    checkpointVersion = null,
    limit = 250,
  } = {}) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const safeLimit = Math.max(1, Math.min(Math.trunc(Number(limit)) || 250, 1_000));
      const safeAfterId = Math.max(0, Math.trunc(Number(afterId)) || 0);
      const safeThroughId =
        throughId === null || throughId === undefined
          ? null
          : Math.max(0, Math.trunc(Number(throughId)) || 0);
      const safeCheckpointVersion =
        checkpointVersion === null || checkpointVersion === undefined
          ? null
          : Math.max(1, Math.trunc(Number(checkpointVersion)) || 1);

      return this.db.transaction(() => {
        const checkpoint =
          safeCheckpointVersion === null
            ? null
            : this._ensureAnalyticsHistoryBackfillState(safeCheckpointVersion);
        const effectiveAfterId = checkpoint
          ? Number(checkpoint.scanned_through_transcription_id)
          : safeAfterId;
        if (safeThroughId !== null && effectiveAfterId >= safeThroughId) {
          return {
            complete: true,
            nextCursor: effectiveAfterId,
            scanned: 0,
            inserted: 0,
            skipped: 0,
          };
        }

        // The latest Clear history covering the row: the account's own, or the
        // device-wide one older builds recorded.
        const clearedThroughSql = `NULLIF(MAX(
          COALESCE(device_clear.cleared_through, ''),
          COALESCE(account_clear.cleared_through, '')
        ), '')`;
        // Legacy SQLite timestamps are completion times without an offset. Once
        // the user has cleared Insights, only a client-captured occurrence time
        // can prove that a historical row happened afterward, so an ambiguous
        // legacy row stays out rather than reviving a cleared counter. That is
        // the eligibility rule below; the boundary on the instant actually
        // written is enforced in the loop, where the chosen value is known.
        const rows = this.db
          .prepare(
            `SELECT transcription.id, transcription.client_transcription_id,
                    transcription.text, transcription.raw_text, transcription.timestamp,
                    transcription.created_at, transcription.account_id,
                    audio_duration_ms, provider, model,
                    ${clearedThroughSql} AS cleared_through
             FROM transcriptions transcription
             LEFT JOIN analytics_device_clear_state device_clear ON device_clear.id = 1
             LEFT JOIN analytics_account_clear_state account_clear
               ON account_clear.account_scope = COALESCE(transcription.account_id, '')
             WHERE transcription.id > ?
               AND (? IS NULL OR transcription.id <= ?)
               AND transcription.deleted_at IS NULL
               AND transcription.status = 'completed'
               AND TRIM(COALESCE(NULLIF(TRIM(transcription.raw_text), ''), transcription.text, '')) != ''
               AND NOT EXISTS (
                 SELECT 1 FROM analytics_events event
                 WHERE event.event_id = TRIM(transcription.client_transcription_id)
               )
               AND (
                 ${clearedThroughSql} IS NULL
                 OR (
                   (TRIM(transcription.timestamp) LIKE '%Z'
                    OR SUBSTR(TRIM(transcription.timestamp), -6, 1) IN ('+', '-'))
                   AND JULIANDAY(transcription.timestamp) > JULIANDAY(${clearedThroughSql})
                 )
               )
             ORDER BY transcription.id ASC
             LIMIT ?`
          )
          .all(effectiveAfterId, safeThroughId, safeThroughId, safeLimit);

        let inserted = 0;
        let skipped = 0;
        const insert = this.db.prepare(
          `INSERT INTO analytics_events (
             event_id, account_id, occurred_at, local_date, word_count,
             spoken_duration_ms, mode, provider, model, counter_version, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, DATETIME(?))
           ON CONFLICT(event_id) DO NOTHING`
        );
        const assignClientId = this.db.prepare(
          `UPDATE transcriptions SET client_transcription_id = ?
           WHERE id = ? AND (client_transcription_id IS NULL OR TRIM(client_transcription_id) = '')`
        );

        for (const row of rows) {
          const sourceText = row.raw_text?.trim() ? row.raw_text : row.text;
          const wordCount = countSpokenWords(sourceText);
          if (wordCount === 0) {
            skipped += 1;
            continue;
          }

          const createdAt = parseDbTimestamp(row.created_at);
          // A naive timestamp can be a sync artifact rather than an occurrence
          // time, so it is never the answer: created_at carries the cloud row's
          // own instant, while timestamp defaulted to the moment of the pull.
          const occurredAt =
            (hasExplicitTimeZone(row.timestamp) ? parseDbTimestamp(row.timestamp) : null) ??
            createdAt;
          // Guessing a date would put an old dictation on today, inflating
          // today's counters and manufacturing a current streak out of a row
          // whose age we could not read. It stays out instead.
          if (!occurredAt) {
            skipped += 1;
            continue;
          }
          // Not a restatement of the query's clear filter: that one decides
          // eligibility from transcription.timestamp, while this guards the
          // instant actually chosen, which may be created_at. It also catches
          // what the SQL shape test cannot -- a bare YYYY-MM-DD reads as zoned
          // there, its day hyphen sitting six characters from the end.
          if (row.cleared_through && occurredAt.getTime() <= Date.parse(row.cleared_through)) {
            skipped += 1;
            continue;
          }

          const eventId = row.client_transcription_id?.trim() || randomUUID();
          if (!row.client_transcription_id?.trim()) assignClientId.run(eventId, row.id);
          // A counter belongs to whoever dictated it: a claim must never hand
          // another account's history to the one signed in.
          const result = insert.run(
            eventId,
            row.account_id ?? null,
            occurredAt.toISOString(),
            localDateKey(occurredAt),
            wordCount,
            Number(row.audio_duration_ms) > 0 ? Number(row.audio_duration_ms) : null,
            inferHistoricalAnalyticsMode(row.provider),
            row.provider || null,
            row.model || null,
            ANALYTICS_HISTORICAL_COUNTER_VERSION,
            (createdAt ?? occurredAt).toISOString()
          );
          if (result.changes > 0) inserted += 1;
          else skipped += 1;
        }

        const complete = rows.length < safeLimit;
        const lastCandidateId =
          rows.length > 0 ? Number(rows[rows.length - 1].id) : effectiveAfterId;
        const nextCursor = complete && safeThroughId !== null ? safeThroughId : lastCandidateId;
        if (checkpoint) {
          this.db
            .prepare(
              `UPDATE analytics_history_backfill_state
               SET scanned_through_transcription_id = ?
               WHERE id = 1 AND version = ?`
            )
            .run(nextCursor, safeCheckpointVersion);
        }

        return {
          complete,
          nextCursor,
          scanned: rows.length,
          inserted,
          skipped,
        };
      })();
    } catch (error) {
      debugLogger.error(
        "Error backfilling analytics history",
        { error: error.message },
        "database"
      );
      throw error;
    }
  }

  recordAnalyticsEvent({
    eventId,
    wordCount,
    occurredAt,
    localDate,
    spokenDurationMs = null,
    mode = "unknown",
    provider = null,
    model = null,
  }) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (wordCount === 0) return { success: true, ignored: true };
      // A recording in flight when any account cleared its history stays
      // cleared, even if the account changes before this late write lands.
      const cleared = this.db
        .prepare(
          `SELECT 1 FROM (
             SELECT cleared_through FROM analytics_device_clear_state
             UNION ALL
             SELECT cleared_through FROM analytics_account_clear_state
           ) WHERE ? <= cleared_through`
        )
        .get(occurredAt);
      if (cleared) return { success: true, ignored: true };
      this.db
        .prepare(
          `INSERT INTO analytics_events (
             event_id, account_id, occurred_at, local_date, word_count,
             spoken_duration_ms, mode, provider, model, counter_version
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT(event_id) DO UPDATE SET
             account_id = COALESCE(analytics_events.account_id, excluded.account_id),
             occurred_at = excluded.occurred_at,
             local_date = excluded.local_date,
             word_count = excluded.word_count,
             spoken_duration_ms = COALESCE(
               excluded.spoken_duration_ms,
               analytics_events.spoken_duration_ms
             ),
             mode = excluded.mode,
             provider = COALESCE(excluded.provider, analytics_events.provider),
             model = COALESCE(excluded.model, analytics_events.model),
             counter_version = excluded.counter_version,
             sync_status = 'pending'
           WHERE analytics_events.deleted_at IS NULL`
        )
        .run(
          eventId,
          null,
          occurredAt,
          localDate,
          wordCount,
          Number(spokenDurationMs) > 0 ? Number(spokenDurationMs) : null,
          mode,
          provider,
          model,
          ANALYTICS_COUNTER_VERSION
        );
      return { success: true, eventId };
    } catch (error) {
      debugLogger.error("Error recording analytics event", { error: error.message }, "database");
      throw error;
    }
  }

  getAnalyticsSummary() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      // Grouped in SQL so the row count is bounded by distinct days rather than
      // by dictations; summarizeAnalyticsDays still owns every derived figure.
      // Whatever the history above it can show: the active account's and
      // unattributed counters, and signed out only the unattributed ones.
      const accountFilter = null
        ? "AND (account_id IS NULL OR account_id = ?)"
        : "AND account_id IS NULL";
      const days = this.db
        .prepare(
          `SELECT local_date AS date,
                  SUM(word_count) AS words,
                  COUNT(*) AS dictations,
                  SUM(CASE WHEN spoken_duration_ms > 0 THEN spoken_duration_ms ELSE 0 END)
                    AS spokenDurationMs,
                  SUM(CASE WHEN spoken_duration_ms > 0 THEN word_count ELSE 0 END)
                    AS coveredWords
           FROM analytics_events
           WHERE deleted_at IS NULL ${accountFilter}
           GROUP BY local_date`
        )
        .all(...(null ? [null] : []));
      return summarizeAnalyticsDays(days);
    } catch (error) {
      debugLogger.error("Error reading analytics summary", { error: error.message }, "database");
      throw error;
    }
  }


  getTranscriptions(limit = 50, { includeDiscarded = false } = {}) {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      const statusFilter = includeDiscarded ? "" : " AND status != 'discarded'";
      const scope = { sql: "1", params: [] };
      const stmt = this.db.prepare(
        `SELECT * FROM transcriptions WHERE deleted_at IS NULL${statusFilter} AND ${scope.sql} ORDER BY timestamp DESC LIMIT ?`
      );
      const transcriptions = stmt.all(...scope.params, limit);
      return transcriptions;
    } catch (error) {
      debugLogger.error("Error getting transcriptions", { error: error.message }, "database");
      throw error;
    }
  }

  clearTranscriptions() {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      // Clear history clears the active account's history. Another account's
      // rows, and the cloud copies only its token can delete, stay.
      const scope = { sql: "1", params: [] };
      const clearedIds = this.db.prepare(
        `SELECT id FROM transcriptions WHERE deleted_at IS NULL AND ${scope.sql}`
      );
      // A tombstone is the clearing account's to push. Its token can only delete
      // its own cloud's copy, so a legacy row's copy in another account's stays.
      const tombstone = this.db.prepare(
        `UPDATE transcriptions SET deleted_at = datetime('now'), sync_status = 'pending', account_id = COALESCE(account_id, ?) WHERE cloud_id IS NOT NULL AND deleted_at IS NULL AND ${scope.sql}`
      );
      const hardDelete = this.db.prepare(
        `DELETE FROM transcriptions WHERE cloud_id IS NULL AND ${scope.sql}`
      );
      // One rule decides every row: a counter the cloud never received is
      // erased outright, and only a counter it did receive leaves a tombstone
      // behind for the delete pusher.
      //
      // It matters in both directions. Tombstoning a row that was never
      // uploaded sent its event id to the server on the next pass — for an
      // account that never turned Insights sync on, that was the only
      // analytics traffic it ever produced, and the server stores a row per id
      // it is asked to delete. Hard-deleting a row that *was* uploaded stranded
      // it in the cloud with nothing left on the device to erase it, which is
      // what signing out before clearing used to do.
      //
      // Like the history itself, only the active account's counters (and
      // unattributed ones) are cleared; another account's stay with its history.
      const hardDeleteLocalAnalytics = this.db.prepare(
        `DELETE FROM analytics_events
         WHERE account_id IS NULL
            OR (account_id = ? AND sync_status <> 'synced' AND deleted_at IS NULL)`
      );
      const tombstoneSyncedAnalytics = this.db.prepare(
        `UPDATE analytics_events
         SET deleted_at = ?, sync_status = 'pending'
         WHERE account_id = ? AND sync_status = 'synced' AND deleted_at IS NULL`
      );
      const countSyncedAnalytics = this.db.prepare(
        "SELECT COUNT(*) AS count FROM analytics_events WHERE account_id = ? AND sync_status = 'synced'"
      );
      const queueAnalyticsClear = this.db.prepare(
        `INSERT INTO analytics_clear_requests (account_id, cleared_through, synced)
         VALUES (?, ?, 0)
         ON CONFLICT(account_id) DO UPDATE SET
           cleared_through = MAX(analytics_clear_requests.cleared_through, excluded.cleared_through),
           synced = 0`
      );
      // The cutoff keeps the history backfill from rebuilding cleared counters.
      // Unattributed rows were cleared too, so they get one of their own.
      const updateClearState = this.db.prepare(
        `INSERT INTO analytics_account_clear_state (account_scope, cleared_through)
         VALUES (?, ?)
         ON CONFLICT(account_scope) DO UPDATE SET
           cleared_through = MAX(analytics_account_clear_state.cleared_through, excluded.cleared_through)`
      );
      const clearedThrough = new Date().toISOString();
      const clearAll = this.db.transaction(() => {
        const ids = clearedIds.all(...scope.params).map((row) => row.id);
        const cleared =
          tombstone.run(null, ...scope.params).changes +
          hardDelete.run(...scope.params).changes;
        updateClearState.run("", clearedThrough);
        if (null) updateClearState.run(null, clearedThrough);
        // The account-wide cutoff is what erases rows this device no longer
        // has — another device's uploads. It is only meaningful once this
        // account has actually put something in the cloud; queueing it for an
        // account that never synced would be a bare request to the analytics
        // API from a user who never opted in.
        const hasSyncedRows =
          null && countSyncedAnalytics.get(null).count > 0;
        tombstoneSyncedAnalytics.run(clearedThrough, null);
        hardDeleteLocalAnalytics.run(null);
        if (hasSyncedRows) {
          queueAnalyticsClear.run(null, clearedThrough);
        }
        return { cleared, ids };
      });
      return { ...clearAll(), success: true };
    } catch (error) {
      debugLogger.error("Error clearing transcriptions", { error: error.message }, "database");
      throw error;
    }
  }

  /** Purges transcriptions and their Insights counters older than the retention window.
   *  Returns the affected transcription ids so callers can drop the matching audio files.
   *  Runs even with no expired transcriptions: counters outlive tombstoned rows. */
  deleteTranscriptionsExpiredBefore(retentionDays) {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      // Resolve the cutoff once so the ids we report are exactly the rows we purge.
      const cutoff = this.db
        .prepare("SELECT datetime('now', ?) AS cutoff")
        .get(`-${retentionDays} days`).cutoff;
      // As with Clear history: another account's rows wait for that account.
      const scope = { sql: "1", params: [] };
      const expired = this.db
        .prepare(
          `SELECT id FROM transcriptions WHERE deleted_at IS NULL AND created_at < ? AND ${scope.sql}`
        )
        .all(cutoff, ...scope.params)
        .map((row) => row.id);

      const tombstone = this.db.prepare(
        `UPDATE transcriptions SET deleted_at = datetime('now'), sync_status = 'pending', account_id = COALESCE(account_id, ?) WHERE cloud_id IS NOT NULL AND deleted_at IS NULL AND created_at < ? AND ${scope.sql}`
      );
      const hardDelete = this.db.prepare(
        `DELETE FROM transcriptions WHERE cloud_id IS NULL AND created_at < ? AND ${scope.sql}`
      );
      // Counters follow the transcripts they describe, on the same cutoff and
      // in the same transaction. Matched on created_at, never occurred_at:
      // created_at uses the same SQLite timestamp format as the cutoff.
      //
      // Same rule as clearTranscriptions: only a row the cloud actually holds
      // leaves a tombstone. Attribution alone is not enough — every dictation
      // made while signed in carries an account_id whether or not Insights
      // sync was ever turned on, so tombstoning on that basis shipped the event
      // ids of a user who never opted in.
      const tombstoneSyncedAnalytics = this.db.prepare(
        `UPDATE analytics_events
         SET deleted_at = datetime('now'), sync_status = 'pending'
         WHERE sync_status = 'synced' AND deleted_at IS NULL AND created_at < ? AND account_id = ?`
      );
      const purgeUnsyncedAnalytics = this.db.prepare(
        `DELETE FROM analytics_events
         WHERE (account_id IS NULL OR (account_id = ? AND sync_status <> 'synced'))
           AND deleted_at IS NULL AND created_at < ?`
      );
      let analyticsPurged = 0;
      this.db.transaction(() => {
        tombstone.run(null, cutoff, ...scope.params);
        hardDelete.run(cutoff, ...scope.params);
        analyticsPurged =
          tombstoneSyncedAnalytics.run(cutoff, null).changes +
          purgeUnsyncedAnalytics.run(null, cutoff).changes;
      })();
      return { ids: expired, analyticsPurged };
    } catch (error) {
      debugLogger.error(
        "Error purging expired transcriptions",
        { error: error.message },
        "database"
      );
      throw error;
    }
  }

  deleteTranscription(id) {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      const scope = { sql: "1", params: [] };
      const row = this.db
        .prepare(`SELECT cloud_id, deleted_at FROM transcriptions WHERE id = ? AND ${scope.sql}`)
        .get(id, ...scope.params);
      if (!row || row.deleted_at) return { success: false, id };
      // As with Clear history, the tombstone is the deleter's to push.
      const result = row.cloud_id
        ? this.db
            .prepare(
              "UPDATE transcriptions SET deleted_at = datetime('now'), sync_status = 'pending', account_id = COALESCE(account_id, ?) WHERE id = ? AND deleted_at IS NULL"
            )
            .run(null, id)
        : this.db.prepare("DELETE FROM transcriptions WHERE id = ?").run(id);
      return { success: result.changes > 0, id };
    } catch (error) {
      debugLogger.error("Error deleting transcription", { error: error.message }, "database");
      throw error;
    }
  }

  updateTranscriptionAudio(id, { hasAudio, audioDurationMs, provider, model }) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const stmt = this.db.prepare(
        "UPDATE transcriptions SET has_audio = ?, audio_duration_ms = ?, provider = ?, model = ? WHERE id = ?"
      );
      stmt.run(hasAudio, audioDurationMs, provider, model, id);
      return { success: true };
    } catch (error) {
      debugLogger.error("Error updating transcription audio", { error: error.message }, "database");
      throw error;
    }
  }

  updateTranscriptionText(id, text, rawText) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const stmt = this.db.prepare("UPDATE transcriptions SET text = ?, raw_text = ? WHERE id = ?");
      this.db.transaction(() => {
        const existing = this.db
          .prepare("SELECT text, raw_text FROM transcriptions WHERE id = ?")
          .get(id);
        if (existing && (existing.text !== text || existing.raw_text !== rawText)) {
          this._invalidateAnalyticsHistoryFromTranscription(id);
        }
        stmt.run(text, rawText, id);
      })();
      return { success: true };
    } catch (error) {
      debugLogger.error("Error updating transcription text", { error: error.message }, "database");
      throw error;
    }
  }

  updateTranscriptionStatus(id, status, errorMessage = null, errorCode = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const stmt = this.db.prepare(
        "UPDATE transcriptions SET status = ?, error_message = ?, error_code = ? WHERE id = ?"
      );
      this.db.transaction(() => {
        const existing = this.db.prepare("SELECT status FROM transcriptions WHERE id = ?").get(id);
        if (existing && existing.status !== status && status === "completed") {
          this._invalidateAnalyticsHistoryFromTranscription(id);
        }
        stmt.run(status, errorMessage, errorCode, id);
      })();
      return { success: true };
    } catch (error) {
      debugLogger.error(
        "Error updating transcription status",
        { error: error.message },
        "database"
      );
      throw error;
    }
  }

  getTranscriptionById(id) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const scope = { sql: "1", params: [] };
      const stmt = this.db.prepare(`SELECT * FROM transcriptions WHERE id = ? AND ${scope.sql}`);
      return stmt.get(id, ...scope.params) || null;
    } catch (error) {
      debugLogger.error("Error getting transcription by id", { error: error.message }, "database");
      throw error;
    }
  }


  getTranscriptionIdsWithAudio() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const scope = { sql: "1", params: [] };
      return this.db
        .prepare(`SELECT id FROM transcriptions WHERE has_audio = 1 AND ${scope.sql}`)
        .all(...scope.params)
        .map((row) => row.id);
    } catch (error) {
      debugLogger.error(
        "Error getting transcription ids with audio",
        { error: error.message },
        "database"
      );
      throw error;
    }
  }

  clearAudioFlags(ids) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!ids || ids.length === 0) return { success: true };
      const transaction = this.db.transaction((idList) => {
        const stmt = this.db.prepare("UPDATE transcriptions SET has_audio = 0 WHERE id = ?");
        for (const id of idList) {
          stmt.run(id);
        }
      });
      transaction(ids);
      return { success: true };
    } catch (error) {
      debugLogger.error("Error clearing audio flags", { error: error.message }, "database");
      throw error;
    }
  }

  getDictionary() {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      const scope = { sql: "1", params: [] };
      const rows = this.db
        .prepare(
          `SELECT word FROM custom_dictionary WHERE deleted_at IS NULL AND ${scope.sql} ORDER BY id ASC`
        )
        .all(...scope.params);
      return rows.map((row) => row.word);
    } catch (error) {
      debugLogger.error("Error getting dictionary", { error: error.message }, "database");
      throw error;
    }
  }

  // delta write paths cannot drift apart.
  _dictionaryWriteStatements() {
    return {
      // The tombstone of an unattributed word is the deleter's to push, as
      // with Clear history: another account's token would delete its own copy.
      tombstone: this.db.prepare(
        "UPDATE custom_dictionary SET deleted_at = datetime('now'), updated_at = datetime('now'), sync_status = 'pending', account_id = COALESCE(account_id, ?) WHERE id = ? AND deleted_at IS NULL"
      ),
      restore: this.db.prepare(
        "UPDATE custom_dictionary SET deleted_at = NULL, shared_at = NULL, shared_at_dirty = 1, fallback_retired = 0, source = CASE WHEN source = 'learned' AND ? = 'manual' THEN 'manual' ELSE source END, word = ?, updated_at = datetime('now'), sync_status = 'pending' WHERE id = ?"
      ),
      // Pending and dirty, so the next push tells the server the word is
      // personal again.
      clearShared: this.db.prepare(
        "UPDATE custom_dictionary SET shared_at = NULL, shared_at_dirty = 1, updated_at = datetime('now'), sync_status = 'pending' WHERE id = ? AND shared_at IS NOT NULL"
      ),
      promoteSource: this.db.prepare(
        "UPDATE custom_dictionary SET word = ?, source = 'manual', updated_at = datetime('now'), sync_status = 'pending' WHERE id = ? AND source = 'learned'"
      ),
      // Guarded on word != ? so an unchanged row keeps its sync_status.
      updateWord: this.db.prepare(
        "UPDATE custom_dictionary SET word = ?, updated_at = datetime('now'), sync_status = 'pending' WHERE id = ? AND word != ?"
      ),
      // INSERT OR IGNORE in case a legacy case-variant row collides on the
      // case-sensitive per-account UNIQUE(word) that the lowercase lookup
      // didn't catch.
      insert: this.db.prepare(
        "INSERT OR IGNORE INTO custom_dictionary (word, source, client_dict_id, sync_status, updated_at, account_id) VALUES (?, ?, ?, 'pending', datetime('now'), ?)"
      ),
    };
  }

  // can present two spellings of the same word to a write loop.
  _normalizeDictionaryWords(words) {
    const byLower = new Map();
    for (const raw of Array.isArray(words) ? words : []) {
      if (typeof raw !== "string") continue;
      const trimmed = raw.trim();
      if (!trimmed) continue;
      const lower = foldKey(trimmed);
      if (!byLower.has(lower)) byLower.set(lower, trimmed);
    }
    return byLower;
  }

  _dictionaryRows() {
    const scope = { sql: "1", params: [] };
    const rows = this.db
      .prepare(
        `SELECT id, word, source, deleted_at, shared_at, cloud_id, account_id FROM custom_dictionary WHERE ${scope.sql}`
      )
      .all(...scope.params);
    return { rows, byLower: rowsByFoldedKey(rows, "word") };
  }

  // words they actually added rather than how many they asked for.
  // Personal. A whole-list write that merely keeps the word isn't one, or
  // every settings write would undo every share.
  _upsertDictionaryWord(stmts, word, existing, source, { isReAdd = false } = {}) {
    if (!existing) {
      return stmts.insert.run(word, source, randomUUID(), null).changes > 0;
    }
    if (existing.deleted_at) {
      stmts.restore.run(source, word, existing.id);
      return true;
    }
    if (source === "manual" && existing.source === "learned") {
      stmts.promoteSource.run(word, existing.id);
    } else {
      stmts.updateWord.run(word, existing.id, word);
    }
    if (isReAdd && existing.shared_at) stmts.clearShared.run(existing.id);
    return false;
  }

  // next push tells the server about the deletion.
  _deleteDictionaryRow(stmts, existing) {
    if (!existing || existing.deleted_at) return false;
    if (existing.cloud_id) {
      this._dropHiddenDuplicates("custom_dictionary", existing.word);
      stmts.tombstone.run(null, existing.id);
    } else {
      this._hardDeleteKeyedRow("custom_dictionary", existing.id, existing);
    }
    return true;
  }

  // Prefer this over setDictionary, which deletes whatever the caller omitted
  // `source` tags additions ('manual' for user-typed, 'learned' for auto-learn).
  applyDictionaryChanges({ add = [], remove = [] } = {}, source = "manual") {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      const additions = this._normalizeDictionaryWords(add);
      const removals = this._normalizeDictionaryWords(remove);
      // A word on both sides is a rename to itself; adding wins.
      for (const lower of additions.keys()) removals.delete(lower);
      if (additions.size === 0 && removals.size === 0) {
        return { success: true, added: 0, removed: 0 };
      }

      const { byLower } = this._dictionaryRows();
      const stmts = this._dictionaryWriteStatements();
      let added = 0;
      let removed = 0;

      this.db.transaction(() => {
        for (const lower of removals.keys()) {
          if (this._deleteDictionaryRow(stmts, byLower.get(lower))) removed += 1;
        }
        for (const [lower, word] of additions) {
          const existing = byLower.get(lower);
          if (this._upsertDictionaryWord(stmts, word, existing, source, { isReAdd: true })) {
            added += 1;
          }
        }
      })();

      return { success: true, added, removed };
    } catch (error) {
      debugLogger.error("Error applying dictionary changes", { error: error.message }, "database");
      throw error;
    }
  }

  // Only for deliberate replace-everything callers (settings restore, clear
  // applyDictionaryChanges.
  // Diff-based so unchanged rows keep their source/created_at/cloud_id.
  setDictionary(words, sourceForNewWords = "manual") {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      const incomingByLower = this._normalizeDictionaryWords(words);
      const { rows, byLower } = this._dictionaryRows();
      const stmts = this._dictionaryWriteStatements();

      this.db.transaction(() => {
        for (const existing of rows) {
          if (incomingByLower.has(foldKey(existing.word))) continue;
          this._deleteDictionaryRow(stmts, existing);
        }
        for (const [lower, word] of incomingByLower) {
          this._upsertDictionaryWord(stmts, word, byLower.get(lower), sourceForNewWords);
        }
      })();

      return { success: true };
    } catch (error) {
      debugLogger.error("Error setting dictionary", { error: error.message }, "database");
      throw error;
    }
  }

  // held one. Once any account has rows here, a cache this scope can't see in
  // SQLite is another scope's, and writing it would copy that list into this one.
  seedDictionary(words) {
    if (!this.db) throw new Error("Database not initialized");
    if (this.db.prepare("SELECT 1 FROM custom_dictionary LIMIT 1").get()) {
      return { success: true, seeded: false };
    }
    return { ...this.setDictionary(words), seeded: true };
  }


  getSnippets() {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      const scope = { sql: "1", params: [] };
      return this.db
        .prepare(
          `SELECT trigger, replacement FROM snippets WHERE deleted_at IS NULL AND ${scope.sql} ORDER BY id ASC`
        )
        .all(...scope.params);
    } catch (error) {
      debugLogger.error("Error getting snippets", { error: error.message }, "database");
      throw error;
    }
  }

  setSnippets(snippets) {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }

      const incomingByLower = new Map();
      for (const raw of Array.isArray(snippets) ? snippets : []) {
        if (!raw || typeof raw !== "object") continue;
        const trigger = typeof raw.trigger === "string" ? raw.trigger.trim() : "";
        const replacement = typeof raw.replacement === "string" ? raw.replacement.trim() : "";
        if (!trigger || !replacement) continue;
        if (trigger.length > MAX_SNIPPET_TRIGGER_LENGTH) continue;
        const lower = foldKey(trigger);
        if (!incomingByLower.has(lower)) incomingByLower.set(lower, { trigger, replacement });
      }
      const cleaned = Array.from(incomingByLower.values());
      const incomingLower = new Set(incomingByLower.keys());

      const scope = { sql: "1", params: [] };
      const existingRows = this.db
        .prepare(`SELECT * FROM snippets WHERE ${scope.sql}`)
        .all(...scope.params);
      const existingByLower = rowsByFoldedKey(existingRows, "trigger");

      // As with dictionary words, the deleter pushes an unattributed tombstone.
      const tombstone = this.db.prepare(
        "UPDATE snippets SET deleted_at = datetime('now'), updated_at = datetime('now'), sync_status = 'pending', account_id = COALESCE(account_id, ?) WHERE id = ? AND deleted_at IS NULL"
      );
      const restore = this.db.prepare(
        "UPDATE snippets SET deleted_at = NULL, trigger = ?, replacement = ?, updated_at = datetime('now'), sync_status = 'pending' WHERE id = ?"
      );
      const updateActive = this.db.prepare(
        "UPDATE snippets SET trigger = ?, replacement = ?, updated_at = datetime('now'), sync_status = 'pending' WHERE id = ? AND (trigger != ? OR replacement != ?)"
      );
      const insert = this.db.prepare(
        "INSERT OR IGNORE INTO snippets (trigger, replacement, client_snippet_id, sync_status, updated_at, account_id) VALUES (?, ?, ?, 'pending', datetime('now'), ?)"
      );

      this.db.transaction(() => {
        for (const existing of existingRows) {
          if (incomingLower.has(foldKey(existing.trigger))) continue;
          if (existing.deleted_at) continue;
          if (existing.cloud_id) {
            this._dropHiddenDuplicates("snippets", existing.trigger);
            tombstone.run(null, existing.id);
          } else {
            this._hardDeleteKeyedRow("snippets", existing.id, existing);
          }
        }

        for (const snippet of cleaned) {
          const existing = existingByLower.get(foldKey(snippet.trigger));
          if (existing) {
            if (existing.deleted_at) {
              restore.run(snippet.trigger, snippet.replacement, existing.id);
            } else {
              updateActive.run(
                snippet.trigger,
                snippet.replacement,
                existing.id,
                snippet.trigger,
                snippet.replacement
              );
            }
            continue;
          }
          insert.run(snippet.trigger, snippet.replacement, randomUUID(), null);
        }
      })();

      return { success: true };
    } catch (error) {
      debugLogger.error("Error setting snippets", { error: error.message }, "database");
      throw error;
    }
  }

  // As seedDictionary.
  seedSnippets(snippets) {
    if (!this.db) throw new Error("Database not initialized");
    if (this.db.prepare("SELECT 1 FROM snippets LIMIT 1").get()) {
      return { success: true, seeded: false };
    }
    return { ...this.setSnippets(snippets), seeded: true };
  }


  getSkillStates() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const toIso = (value) => parseDbTimestamp(value)?.toISOString() ?? null;
      return (
        this.db
          // julianday reads both the local and the cloud's ISO timestamps, which sort apart as text.
          .prepare(
            "SELECT * FROM skills WHERE deleted_at IS NULL ORDER BY julianday(created_at) DESC, id DESC"
          )
          .all()
          .map((row) => ({
            name: row.name,
            enabled: row.enabled === 1,
            contentHash: row.content_hash,
            lastUsedAt: toIso(row.last_used_at),
            createdAt: toIso(row.created_at),
            updatedAt: toIso(row.updated_at),
          }))
      );
    } catch (error) {
      debugLogger.error("Error getting skill states", { error: error.message }, "database");
      throw error;
    }
  }

  // name coming back after an uninstall, stamps updated_at and waits for Cloud backup.
  upsertSkillState(name, { enabled, contentHash } = {}) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      this.db
        .prepare(
          `INSERT INTO skills
             (name, enabled, content_hash, client_skill_id, sync_status, created_at, updated_at)
           VALUES (@name, COALESCE(@enabled, 1), @contentHash, @clientId, 'pending',
             ${SKILL_NOW}, ${SKILL_NOW})
           ON CONFLICT(name) DO UPDATE SET
             enabled = COALESCE(@enabled, enabled),
             content_hash = COALESCE(@contentHash, content_hash),
             sync_status = CASE WHEN ${SKILL_CHANGED} THEN 'pending' ELSE sync_status END,
             updated_at = CASE WHEN ${SKILL_CHANGED} THEN ${SKILL_NOW} ELSE updated_at END,
             cloud_id = CASE WHEN deleted_at IS NOT NULL THEN NULL ELSE cloud_id END,
             client_skill_id = CASE WHEN deleted_at IS NOT NULL THEN @clientId ELSE client_skill_id END,
             created_at = CASE WHEN deleted_at IS NOT NULL THEN ${SKILL_NOW} ELSE created_at END,
             last_used_at = CASE WHEN deleted_at IS NOT NULL THEN NULL ELSE last_used_at END,
             deleted_at = NULL`
        )
        .run({
          name,
          enabled: enabled === undefined ? null : Number(enabled),
          contentHash: contentHash ?? null,
          clientId: randomUUID(),
        });
    } catch (error) {
      debugLogger.error("Error saving skill state", { error: error.message }, "database");
      throw error;
    }
  }

  // Journals need tombstones and sync metadata as well as the visible skill state.
  getSkillStateForRecovery(name) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      return this.db.prepare("SELECT * FROM skills WHERE name = ?").get(name) ?? null;
    } catch (error) {
      debugLogger.error(
        "Error getting skill state for recovery",
        { error: error.message },
        "database"
      );
      throw error;
    }
  }

  // Recovery restores the original timestamps too, without recording a new content change.
  restoreSkillState(name, state) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (state === null) {
        this.db.prepare("DELETE FROM skills WHERE name = ?").run(name);
        return;
      }
      const toSkillTimestamp = (value) => toDbTimestamp(value)?.replace(/(?:\.000)?Z$/, "") ?? null;
      // Older journals stored only the public state; keep their existing sync identity.
      const row = Object.hasOwn(state, "content_hash")
        ? state
        : {
            ...this.getSkillStateForRecovery(name),
            enabled: Number(state.enabled),
            content_hash: state.contentHash,
            last_used_at: toSkillTimestamp(state.lastUsedAt),
            created_at: toSkillTimestamp(state.createdAt),
            updated_at: toSkillTimestamp(state.updatedAt),
          };
      this.db
        .prepare(
          `INSERT INTO skills (id, name, enabled, content_hash, last_used_at, created_at, updated_at,
             client_skill_id, cloud_id, sync_status, deleted_at, synced_hash)
           VALUES (@id, @name, @enabled, @contentHash, @lastUsedAt, @createdAt, @updatedAt,
             @clientId, @cloudId, @syncStatus, @deletedAt, @syncedHash)
           ON CONFLICT(name) DO UPDATE SET
             enabled = excluded.enabled,
             content_hash = excluded.content_hash,
             last_used_at = excluded.last_used_at,
             created_at = excluded.created_at,
             updated_at = excluded.updated_at,
             client_skill_id = excluded.client_skill_id,
             cloud_id = excluded.cloud_id,
             sync_status = excluded.sync_status,
             deleted_at = excluded.deleted_at,
             synced_hash = excluded.synced_hash`
        )
        .run({
          name,
          id: row.id ?? null,
          enabled: row.enabled,
          contentHash: row.content_hash,
          lastUsedAt: row.last_used_at,
          createdAt: row.created_at,
          updatedAt: row.updated_at,
          clientId: Object.hasOwn(row, "client_skill_id") ? row.client_skill_id : randomUUID(),
          cloudId: row.cloud_id ?? null,
          syncStatus: row.sync_status ?? "pending",
          deletedAt: row.deleted_at ?? null,
          syncedHash: row.synced_hash ?? null,
        });
    } catch (error) {
      debugLogger.error("Error restoring skill state", { error: error.message }, "database");
      throw error;
    }
  }

  setSkillEnabled(name, enabled) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const result = this.db
        .prepare(
          `UPDATE skills SET
             sync_status = CASE WHEN enabled IS NOT @enabled THEN 'pending' ELSE sync_status END,
             updated_at = CASE WHEN enabled IS NOT @enabled THEN ${SKILL_NOW} ELSE updated_at END,
             enabled = @enabled
           WHERE name = @name AND deleted_at IS NULL`
        )
        .run({ name, enabled: Number(enabled) });
      return result.changes > 0;
    } catch (error) {
      debugLogger.error("Error switching skill", { error: error.message }, "database");
      throw error;
    }
  }

  markSkillUsed(name) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      this.db.prepare("UPDATE skills SET last_used_at = datetime('now') WHERE name = ?").run(name);
    } catch (error) {
      debugLogger.error("Error marking skill used", { error: error.message }, "database");
      throw error;
    }
  }

  // A skill Cloud backup holds stays as a tombstone until its delete is pushed.
  deleteSkillState(name) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      this.db
        .prepare(
          `UPDATE skills SET deleted_at = ${SKILL_NOW}, updated_at = ${SKILL_NOW},
             sync_status = 'pending'
           WHERE name = ? AND cloud_id IS NOT NULL AND deleted_at IS NULL`
        )
        .run(name);
      this.db.prepare("DELETE FROM skills WHERE name = ? AND cloud_id IS NULL").run(name);
    } catch (error) {
      debugLogger.error("Error deleting skill state", { error: error.message }, "database");
      throw error;
    }
  }

  // cloud id as a tombstone before making another network request, so a failed delete retries.

  matchesNoteDestination(spaceId, folder, destination) {
    if (destination.teamName != null) {
      const space = this.getSpace(spaceId);
      if (space?.kind !== "team" || space.name !== destination.teamName) return false;
    }
    const expected = destination.folder;
    if (!expected) return true;
    if (!folder || folder.name !== expected.name || folder.parent_folder_id !== expected.parentId)
      return false;
    if (expected.parentId == null) return true;
    const parent = this._getFolder(expected.parentId);
    return (
      parent?.space_id === spaceId &&
      parent.name === expected.parentName &&
      parent.parent_folder_id == null &&
      !this._folderDeletePending(parent)
    );
  }

  saveNote(
    title,
    content,
    noteType = "personal",
    sourceFile = null,
    audioDuration = null,
    folderId = null,
    spaceId = null,
    transcript = null,
    writeGuard
  ) {
    const pinDestination = writeGuard && spaceId != null;
    const insert = () => {
      let folderFallback = null;
      const folder = folderId ? this._getFolder(folderId) : null;
      if (
        writeGuard?.destination &&
        !this.matchesNoteDestination(spaceId, folder, writeGuard.destination)
      ) {
        return { success: false, error: "Note destination changed" };
      }
      if (folderId) {
        // D2: a note's space always follows its folder's space.
        if (pinDestination && folder?.space_id !== spaceId) {
          return { success: false, error: "Note destination changed" };
        }
        if (!folder) throw new Error("Folder not found in the active account scope");
        spaceId = folder.space_id;
        // A folder whose delete is pending would take the note with it when the
        // delete lands, so a recording or upload finishing there goes to the top
        // of the folder's space instead.
        // An approved teamspace create refuses instead, since the card named the folder;
        // an unapproved guarded create (the assistant's Private notes) keeps the fallback.
        if (this._folderDeletePending(folder)) {
          if (writeGuard?.destination) {
            return { success: false, error: "Note destination changed" };
          }
          folderFallback = { reason: "folder_deleted", folderId };
          folderId = null;
        }
      } else {
        if (spaceId == null) spaceId = this.getPrivateSpaceId();
        const space = this.getSpace(spaceId);
        if (!space) throw new Error("Space not found in the active account scope");
        const defaultFolderName = noteType === "meeting" ? "Meetings" : "Personal";
        if (space.kind === "private") {
          folderId = this._privateDefaultFolderId(spaceId, space.account_id, defaultFolderName);
        } else {
          
          const defaultFolder = this.db
            .prepare(
              `SELECT id FROM folders
               WHERE name = ? AND is_default = 1 AND space_id = ?`
            )
            .get(defaultFolderName, spaceId, );
          folderId = defaultFolder?.id || null;
        }
      }
      const clientNoteId = randomUUID();
      const accountId = null;
      const stmt = this.db.prepare(
        "INSERT INTO notes (title, content, content_sync_operation, note_type, source_file, audio_duration_seconds, folder_id, space_id, client_note_id, account_id, transcript) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)"
      );
      const result = stmt.run(
        title,
        content,
        typedTextOperation(content),
        noteType,
        sourceFile,
        audioDuration,
        folderId,
        spaceId,
        clientNoteId,
        accountId,
        transcript
      );

      const fetchStmt = this.db.prepare("SELECT * FROM notes WHERE id = ?");
      const note = fetchStmt.get(result.lastInsertRowid);

      return { success: true, note, ...(folderFallback && { folderFallback }) };
    };
    try {
      if (!this.db) throw new Error("Database not initialized");
      // A guarded create must still go to the selected space when its folder is resolved.
      return pinDestination ? this.db.transaction(insert).immediate() : insert();
    } catch (error) {
      debugLogger.error("Error saving note", { error: error.message }, "notes");
      throw error;
    }
  }

  /**
   * Bulk-insert externally imported notes (e.g. a Granola CSV export).
   * Unlike saveNote, rows carry their own client_note_id and original
   * created_at/updated_at; the UNIQUE client_note_id index makes re-imports
   * idempotent (duplicates are skipped, never overwritten).
   */
  importNotes(rows, { noteType = "meeting", folderName = "Imported" } = {}) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const spaceId = this.getPrivateSpaceId();
      const accountId = null;

      let folderId = null;
      try {
        
        // A subfolder of that name is the user's own and takes no imports.
        const existing = this.db
          .prepare(
            `SELECT id FROM folders
             WHERE name = ? AND space_id = ? AND parent_folder_id IS NULL AND deleted_at IS NULL
              `
          )
          .get(folderName, spaceId, );
        folderId = existing?.id ?? this.createFolder(folderName, spaceId)?.folder?.id ?? null;
      } catch (folderError) {
        debugLogger.error(
          "Import folder resolution failed; importing without a folder",
          { error: folderError.message },
          "notes"
        );
      }

      const insert = this.db.prepare(`
        INSERT INTO notes (client_note_id, title, content, content_sync_operation, note_type, source_file,
          folder_id, space_id, account_id, transcript, participants, sync_status, created_at, updated_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending',
          COALESCE(?, datetime('now')), COALESCE(?, datetime('now')))
        ON CONFLICT(client_note_id) DO NOTHING
      `);

      // A note that moved into a teamspace took a new client id (D39), so
      // the source key it stored is what still recognises it.
      const importedSources = this._storedNoteValues(
        "source_file",
        rows.map((row) => row.sourceFile).filter(Boolean)
      );

      let imported = 0;
      let skipped = 0;
      const noteIds = [];
      const errors = [];
      this.db.transaction(() => {
        for (const row of rows) {
          try {
            if (row.sourceFile && importedSources.has(row.sourceFile)) {
              skipped++;
              continue;
            }
            const result = insert.run(
              row.clientNoteId,
              row.title,
              row.content,
              typedTextOperation(row.content),
              noteType,
              row.sourceFile,
              folderId,
              spaceId,
              accountId,
              row.transcript,
              row.participants,
              row.createdAt,
              row.createdAt
            );
            if (result.changes === 1) {
              imported++;
              noteIds.push(Number(result.lastInsertRowid));
              if (row.sourceFile) importedSources.add(row.sourceFile);
            } else {
              skipped++;
            }
          } catch (rowError) {
            errors.push({ clientNoteId: row.clientNoteId, error: rowError.message });
          }
        }
      })();

      return { success: true, imported, skipped, folderId, noteIds, errors };
    } catch (error) {
      debugLogger.error("Error importing notes", { error: error.message }, "notes");
      throw error;
    }
  }

  // The values of a notes column already stored, among the ones given.
  _storedNoteValues(column, values) {
    const stored = new Set();
    for (let i = 0; i < values.length; i += 500) {
      const chunk = values.slice(i, i + 500);
      const placeholders = chunk.map(() => "?").join(",");
      for (const value of this.db
        .prepare(`SELECT ${column} FROM notes WHERE ${column} IN (${placeholders})`)
        .pluck()
        .all(...chunk)) {
        stored.add(value);
      }
    }
    return stored;
  }

  // key is already stored. Answers their client ids.
  getImportedClientNoteIds(rows) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const clientIds = this._storedNoteValues(
        "client_note_id",
        rows.map((row) => row.clientNoteId)
      );
      const sources = this._storedNoteValues(
        "source_file",
        rows.map((row) => row.sourceFile).filter(Boolean)
      );
      return rows
        .filter(
          (row) =>
            clientIds.has(row.clientNoteId) || (row.sourceFile && sources.has(row.sourceFile))
        )
        .map((row) => row.clientNoteId);
    } catch (error) {
      debugLogger.error("Error checking imported notes", { error: error.message }, "notes");
      throw error;
    }
  }

  getNote(id) {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      
      const stmt = this.db.prepare(`SELECT * FROM notes WHERE id = ?`);
      return stmt.get(id, ) || null;
    } catch (error) {
      debugLogger.error("Error getting note", { error: error.message }, "notes");
      throw error;
    }
  }


  getNotes(noteType = null, limit = 100, folderId = null, spaceId = null, spaceIds = null) {
    try {
      if (!this.db) {
        throw new Error("Database not initialized");
      }
      const conditions = ["deleted_at IS NULL"];
      const params = [];
      
      params.push();
      if (noteType) {
        conditions.push("note_type = ?");
        params.push(noteType);
      }
      if (folderId != null) {
        conditions.push("folder_id = ?");
        params.push(folderId);
      } else if (spaceId != null) {
        // spaceId without folderId lists a space's root: folderless notes only.
        conditions.push("folder_id IS NULL");
      }
      if (spaceId != null) {
        conditions.push("space_id = ?");
        params.push(spaceId);
      }
      const spaceList = noteSpaceListCondition("space_id", spaceIds);
      if (spaceList) {
        conditions.push(spaceList.sql);
        params.push(spaceList.param);
      }
      const where = `WHERE ${conditions.join(" AND ")}`;
      const stmt = this.db.prepare(`SELECT * FROM notes ${where} ORDER BY updated_at DESC LIMIT ?`);
      params.push(limit);
      return stmt.all(...params);
    } catch (error) {
      debugLogger.error("Error getting notes", { error: error.message }, "notes");
      throw error;
    }
  }

  // lists every note in the space, foldered or not (space overview list).
  getNotesForSpace(spaceId, limit = 50) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      
      return this.db
        .prepare(
          `SELECT * FROM notes
           WHERE space_id = ? AND deleted_at IS NULL
           ORDER BY updated_at DESC LIMIT ?`
        )
        .all(spaceId, limit);
    } catch (error) {
      debugLogger.error("Error getting notes for space", { error: error.message }, "notes");
      throw error;
    }
  }

  getNoteIdsInFolder(folderId) {
    return this.getNoteIdsInScope(null, folderId);
  }

  getSubfolders(folderId) {
    
    return this.db
      .prepare(
        `SELECT * FROM folders
         WHERE parent_folder_id = ? AND deleted_at IS NULL
           AND folders.space_id = (SELECT parent.space_id FROM folders parent WHERE parent.id = ?)`
      )
      .all(folderId, folderId);
  }

  // payload writes are asynchronous/best-effort, so its filters are only an
  // a note moved since it was indexed still carries its old space there.
  getNoteIdsInScope(spaceId = null, folderId = null, candidateIds = null, spaceIds = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (candidateIds && candidateIds.length === 0) return [];
      const conditions = ["deleted_at IS NULL"];
      const params = [];
      
      params.push();
      if (candidateIds) {
        conditions.push(`id IN (${candidateIds.map(() => "?").join(", ")})`);
        params.push(...candidateIds);
      }
      if (spaceId != null) {
        conditions.push("space_id = ?");
        params.push(spaceId);
      }
      if (folderId != null) {
        conditions.push(FOLDER_SUBTREE_NOTE_FILTER);
        params.push(folderId, folderId);
      }
      const spaceList = noteSpaceListCondition("space_id", spaceIds);
      if (spaceList) {
        conditions.push(spaceList.sql);
        params.push(spaceList.param);
      }
      return this.db
        .prepare(`SELECT id FROM notes WHERE ${conditions.join(" AND ")}`)
        .all(...params)
        .map((row) => row.id);
    } catch (error) {
      debugLogger.error("Error getting scoped note ids", { error: error.message }, "notes");
      throw error;
    }
  }

  getNoteUndos() {
    return this.noteUndoReady ? noteUndo.getNoteUndos(this) : [];
  }

  claimNoteUndo(token) {
    return this.noteUndoReady && noteUndo.claimNoteUndo(this, token);
  }

  undoNoteUpdate(token) {
    if (!this.noteUndoReady) return { success: false, error: "note_changed" };
    return noteUndo.undoNoteUpdate(this, token);
  }

  discardNoteUndo(id, token) {
    if (this.noteUndoReady) noteUndo.discardNoteUndo(this, id, token);
  }

  _notifyChangedMeetingInvite(previous, note) {
    if (!previous || (previous.calendar_event_id || null) === (note.calendar_event_id || null))
      return;
    // A cloud sync or undo can wrap this write in another transaction. Read the
    // final link after commit so a rolled-back change cannot end a live meeting.
    if (this.db.inTransaction) queueMicrotask(() => this.onCalendarEventsUpdated?.(note.id));
    else this.onCalendarEventsUpdated?.(note.id);
  }

  updateNote(id, updates, options) {
    if (options?.undoable) {
      return noteUndo.updateNoteWithUndo(this, id, updates, options);
    }
    try {
      if (!this.db) throw new Error("Database not initialized");
      const previous = this.getNote(id);
      if (!previous) return { success: false, error: "Note not found" };
      // A tombstone takes no write but one to its own deleted_at: a late save
      // (a recording's periodic save into a note deleted meanwhile) would queue
      // text nobody will see, and the delete removes it later anyway.
      if (previous.deleted_at && updates?.deleted_at === undefined) {
        return { success: false, error: "Note was deleted", code: NOTE_DELETED };
      }
      updates = { ...updates };
      // An unlink is stored as "" so it syncs: the cloud keeps a NULL as "unchanged".
      if (updates.calendar_event_id === null && previous.calendar_event_id != null) {
        updates.calendar_event_id = "";
      }
      const clears = updates.clear_fields ?? [];
      if (!Array.isArray(clears) || clears.some((field) => !NOTE_TEXT_FIELDS.includes(field))) {
        return { success: false, error: "Invalid note clear fields" };
      }
      for (const field of NOTE_TEXT_FIELDS) {
        delete updates[`${field}_sync_operation`];
        delete updates[`${field}_edit_generation`];
        if (clears.includes(field)) {
          if (
            updates[field] != null &&
            (typeof updates[field] !== "string" || updates[field].trim())
          ) {
            return { success: false, error: "A clear cannot include nonempty text" };
          }
          updates[field] = field === "content" ? "" : null;
          updates[`${field}_sync_operation`] = "clear";
          if (field === "enhanced_content") {
            for (const key of SUMMARY_CLEARED_METADATA) updates[key] = null;
          }
        } else if (
          typeof updates[field] === "string" &&
          updates[field].trim() &&
          updates[field] !== previous[field]
        ) {
          updates[`${field}_sync_operation`] = "set";
        } else if (updates[field] !== undefined && !updates[field]?.trim()) {
          // Preserve the existing local save contract, but never turn an
          // untrusted blank into a sync operation.
          updates[`${field}_sync_operation`] =
            !previous[field]?.trim() && previous[`${field}_sync_operation`] === "clear"
              ? "clear"
              : null;
        }
      }
      if (
        !clears.includes("enhanced_content") &&
        (updates.enhanced_content === undefined || updates.enhanced_content?.trim()) &&
        (updates.enhanced_content ?? previous.enhanced_content)?.trim() &&
        SUMMARY_METADATA.some((key) => updates[key] !== undefined && updates[key] !== previous[key])
      ) {
        updates.enhanced_content_sync_operation = "set";
      }
      delete updates.clear_fields;
      delete updates.account_id;
      delete updates.cloud_revision;
      delete updates.cloud_create_rejected;
      delete updates.cloud_create_pending;
      delete updates.cloud_create_attempted;
      const newIdentity =
        updates.client_note_id && updates.client_note_id !== previous.client_note_id;
      if (updates.cloud_id === null || newIdentity) {
        updates.cloud_revision = null;
        updates.cloud_create_rejected = 0;
        updates.cloud_create_pending = null;
      }
      // A new identity has never been sent. A note that only lost its cloud link
      // keeps its identity, which an earlier create may have stored.
      if (newIdentity) updates.cloud_create_attempted = 0;
      if (updates.folder_id != null) {
        // D2: a note's space always follows its folder's space. A folder whose
        // delete is pending would take the note with it when the delete lands.
        const folder = this._getFolder(updates.folder_id);
        if (folder && !this._folderDeletePending(folder)) {
          updates = { ...updates, space_id: folder.space_id };
        } else return { success: false, error: "Folder not found" };
      }
      if (updates.space_id !== undefined) {
        if (!this.getSpace(updates.space_id)) {
          return { success: false, error: "Space not found" };
        }
      }
      const allowedFields = [
        "content_sync_operation",
        "enhanced_content_sync_operation",
        "cloud_revision",
        "cloud_create_rejected",
        "cloud_create_pending",
        "cloud_create_attempted",
        "title",
        "content",
        "enhanced_content",
        "enhancement_prompt",
        "enhancement_template_id",
        "enhanced_at_content_hash",
        "folder_id",
        "space_id",
        "transcript",
        "calendar_event_id",
        "participants",
        "diarization_enabled",
        "expected_speaker_count",
        "sync_status",
        "deleted_at",
        "client_note_id",
        "cloud_id",
        "cloud_updated_at",
        "owner_user_id",
        "updated_by_user_id",
        "left_team",
        "account_id",
      ];
      const fields = [];
      const values = [];
      for (const [key, value] of Object.entries(updates)) {
        if (allowedFields.includes(key) && value !== undefined) {
          fields.push(`${key} = ?`);
          values.push(value);
        }
      }
      if (fields.length === 0) return { success: false };
      // Undo can return to the submitted text within the same SQLite second.
      // Keep that newer intent distinct from the in-flight request snapshot.
      for (const field of NOTE_TEXT_FIELDS) {
        const keys = [
          field,
          `${field}_sync_operation`,
          ...(field === "enhanced_content" ? SUMMARY_METADATA : []),
        ];
        if (
          clears.includes(field) ||
          keys.some((key) => updates[key] !== undefined && updates[key] !== previous[key])
        ) {
          fields.push(`${field}_edit_generation = ${field}_edit_generation + 1`);
        }
      }
      // Placement changes need Backup just like content edits.
      if (!("sync_status" in updates)) fields.push("sync_status = 'pending'");
      fields.push("updated_at = CURRENT_TIMESTAMP");
      values.push(id);
      
      const stmt = this.db.prepare(
        `UPDATE notes SET ${fields.join(", ")} WHERE id = ?`
      );
      const result = stmt.run(...values, );
      if (result.changes === 0) return { success: false, error: "Note not found" };
      const fetchStmt = this.db.prepare("SELECT * FROM notes WHERE id = ?");
      const note = fetchStmt.get(id);
      this._notifyChangedMeetingInvite(previous, note);
      return { success: true, note };
    } catch (error) {
      debugLogger.error("Error updating note", { error: error.message }, "notes");
      throw error;
    }
  }

  getFolders(spaceId = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const conditions = ["deleted_at IS NULL"];
      const params = [];
      
      params.push();
      // A cloud-bound legacy default cannot represent this account once its
      // own same-named default exists. Keep the raw row for its owner's sync.
      conditions.push(`NOT (
        folders.account_id IS NULL AND folders.cloud_id IS NOT NULL AND folders.is_default = 1
        AND folders.space_id IN (SELECT id FROM spaces WHERE kind = 'private')
        AND EXISTS (
          SELECT 1 FROM folders own
          WHERE own.space_id = folders.space_id AND own.name = folders.name
            AND own.account_id = ? AND own.is_default = 1 AND own.deleted_at IS NULL
        )
      )`);
      params.push(null);
      if (spaceId != null) {
        conditions.push("space_id = ?");
        params.push(spaceId);
      }
      return this.db
        .prepare(
          `SELECT * FROM folders WHERE ${conditions.join(" AND ")} ORDER BY sort_order ASC, created_at ASC`
        )
        .all(...params);
    } catch (error) {
      debugLogger.error("Error getting folders", { error: error.message }, "notes");
      throw error;
    }
  }

  createFolder(name, spaceId = null, parentFolderId = null, destination) {
    const insert = () => {
      const trimmed = (name || "").trim();
      if (!trimmed) return { success: false, error: "Folder name is required" };
      if (spaceId == null) spaceId = this.getPrivateSpaceId();
      if (
        destination &&
        !this.matchesNoteDestination(
          spaceId,
          { name: trimmed, parent_folder_id: parentFolderId },
          destination
        )
      ) {
        return { success: false, error: "Note destination changed" };
      }
      if (!this.getSpace(spaceId)) {
        return { success: false, error: "Space not found" };
      }
      if (parentFolderId != null) {
        const parentError = this._folderParentError(null, parentFolderId, spaceId);
        if (parentError) return { success: false, error: parentError };
        if (this._isReservedSubfolderName(spaceId, trimmed)) {
          return reservedSubfolderNameRefusal(trimmed);
        }
      }
      
      const existing = this.db
        .prepare(
          `SELECT name, parent_folder_id FROM folders
           WHERE name = ? AND space_id = ? AND ${FOLDER_NAME_TAKEN_FILTER}
            `
        )
        .get(trimmed, spaceId, );
      if (existing) return this._folderNameTaken(existing);
      const maxOrder = this.db
        .prepare("SELECT MAX(sort_order) as max_order FROM folders WHERE space_id = ?")
        .get(spaceId);
      const sortOrder = (maxOrder?.max_order ?? 0) + 1;
      const clientFolderId = randomUUID();
      const accountId = null;
      const result = this.db
        .prepare(
          "INSERT INTO folders (name, sort_order, space_id, parent_folder_id, client_folder_id, account_id) VALUES (?, ?, ?, ?, ?, ?)"
        )
        .run(trimmed, sortOrder, spaceId, parentFolderId, clientFolderId, accountId);
      const folder = this.db
        .prepare("SELECT * FROM folders WHERE id = ?")
        .get(result.lastInsertRowid);
      return { success: true, folder };
    };
    try {
      if (!this.db) throw new Error("Database not initialized");
      return destination ? this.db.transaction(insert).immediate() : insert();
    } catch (error) {
      debugLogger.error("Error creating folder", { error: error.message }, "notes");
      throw error;
    }
  }


  deleteFolder(id) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const folder = this._getFolder(id);
      if (folder?.deleted_at) return { success: false, error: "Folder not found" };
      if (!folder) return { success: false, error: "Folder not found" };
      if (folder.is_default) return { success: false, error: "Cannot delete default folders" };
      // Subfolders go first, each with its own delete journal, so a denied or
      // confirmed DELETE settles every folder on its own. A subfolder the server
      // never saw settles with its parent, whose DELETE can still be denied.
      const folders = [...this.getSubfolders(id), folder];
      const noteIds = [];
      const relocatedNotes = [];
      this.db.transaction(() => {
        for (const target of folders) {
          const removed = this._deleteFolderRows(
            target,
            target.id !== id && folder.cloud_id != null
          );
          noteIds.push(...removed.noteIds);
          relocatedNotes.push(...removed.relocatedNotes);
        }
      })();
      return {
        success: true,
        id,
        folderIds: folders.map((target) => target.id),
        noteIds,
        relocatedNotes,
      };
    } catch (error) {
      debugLogger.error("Error deleting folder", { error: error.message }, "notes");
      throw error;
    }
  }

  // Runs inside deleteFolder's transaction.
  _deleteFolderRows(folder, heldByParentDelete) {
    const { id } = folder;
    const allChildNotes = "SELECT id FROM notes WHERE folder_id = ?";
    const childNotes = `${allChildNotes} AND deleted_at IS NULL`;
    
    const noteIds = this.db
      .prepare(`${childNotes}`)
      .all(id, )
      .map((row) => row.id);
const relocatedNotes=[];
      this._hardDeleteConversationsWhere(`note_id IN (${allChildNotes})`, [id], {
        scrubSyncedMessages: true,
      });
      this._deleteSpeakerRowsForNotes(allChildNotes, id);
      this.db.prepare("DELETE FROM notes WHERE folder_id = ?").run(id);
      this._hardDeleteConversationsWhere("folder_id = ?", [id], {
        scrubSyncedMessages: true,
      });
      this.db.prepare("DELETE FROM folders WHERE id = ?").run(id);
      return { noteIds, relocatedNotes };
}
  renameFolder(id, name) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const folder = this._getFolder(id);
      if (folder?.deleted_at) return { success: false, error: "Folder not found" };
      if (!folder) return { success: false, error: "Folder not found" };
      if (folder.is_default) return { success: false, error: "Cannot rename default folders" };
      const trimmed = (name || "").trim();
      if (!trimmed) return { success: false, error: "Folder name is required" };
      if (
        folder.parent_folder_id != null &&
        this._isReservedSubfolderName(folder.space_id, trimmed)
      ) {
        return reservedSubfolderNameRefusal(trimmed);
      }
      
      const existing = this.db
        .prepare(
          `SELECT name, parent_folder_id FROM folders
           WHERE name = ? AND space_id = ? AND id != ? AND ${FOLDER_NAME_TAKEN_FILTER}
            `
        )
        .get(trimmed, folder.space_id, id, );
      if (existing) return this._folderNameTaken(existing);
      this.db
        .prepare(
          "UPDATE folders SET name = ?, sync_status = 'pending', updated_at = datetime('now') WHERE id = ?"
        )
        .run(trimmed, id);
      const updated = this.db.prepare("SELECT * FROM folders WHERE id = ?").get(id);
      return { success: true, folder: updated };
    } catch (error) {
      debugLogger.error("Error renaming folder", { error: error.message }, "notes");
      throw error;
    }
  }


  setFolderParent(id, parentFolderId) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const folder = this._getFolder(id);
      if (!folder || folder.deleted_at) return { success: false, error: "Folder not found" };
      if (parentFolderId != null) {
        const parentError = this._folderParentError(folder, parentFolderId, folder.space_id);
        if (parentError) return { success: false, error: parentError };
        if (this._isReservedSubfolderName(folder.space_id, folder.name)) {
          return reservedSubfolderNameRefusal(folder.name);
        }
      }
      if (folder.parent_folder_id === parentFolderId) return { success: true, folder };
      this.db
        .prepare(
          "UPDATE folders SET parent_folder_id = ?, sync_status = 'pending', updated_at = datetime('now') WHERE id = ?"
        )
        .run(parentFolderId, id);
      const updated = this.db.prepare("SELECT * FROM folders WHERE id = ?").get(id);
      return { success: true, folder: updated };
    } catch (error) {
      debugLogger.error("Error setting folder parent", { error: error.message }, "notes");
      throw error;
    }
  }

  getFolderNoteCounts() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      // folder_id NULL rows are space-root notes; grouping by space_id too
      // attributes them per space so the tree shows true space totals.
      
      return this.db
        .prepare(
          `SELECT space_id, folder_id, COUNT(*) as count
           FROM notes
           WHERE deleted_at IS NULL
           GROUP BY space_id, folder_id`
        )
        .all();
    } catch (error) {
      debugLogger.error("Error getting folder note counts", { error: error.message }, "notes");
      throw error;
    }
  }

  // out, the stand-in. Signed in, the account's own row for the workspace
  // one not known yet, the account's default row. Made the first time.

  _privateFolderNamed(
    spaceId,
    accountId,
    name,
    foreignCloudIds = [],
    { topLevelOnly = false } = {}
  ) {
    return (
      this.db
        .prepare(
          `SELECT id FROM folders
           WHERE space_id = ? AND name = ? AND deleted_at IS NULL
             AND (account_id IS NULL OR account_id IS ?)
             AND NOT (account_id IS NULL AND cloud_id IS NOT NULL
               AND cloud_id IN (SELECT value FROM json_each(?)))
             ${topLevelOnly ? "AND parent_folder_id IS NULL" : ""}
           ORDER BY account_id IS ? DESC, is_default DESC, id LIMIT 1`
        )
        .get(spaceId, name, accountId, JSON.stringify(foreignCloudIds), accountId)?.id ?? null
    );
  }

  // name, made first if it's missing. A subfolder never stands for a default.
  _privateDefaultFolderId(spaceId, accountId, name) {
    this.ensureDefaultFolders(spaceId);
    return this._privateFolderNamed(spaceId, accountId, name, [], { topLevelOnly: true });
  }

  // time a note needs one. A folder already holding the name (a default the
  // subfolder holding it (one an older build made) leaves the default unmade:
  // Empty unlinked defaults need no upload; a contained note queues them
  // (queueUnlinkedPrivateFolders).
  ensureDefaultFolders(spaceId, foreignCloudIds = []) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const space = this.db
        .prepare("SELECT kind, account_id FROM spaces WHERE id = ? AND deleted_at IS NULL")
        .get(spaceId);
      if (space?.kind !== "private") return;
      const insert = this.db.prepare(
        `INSERT INTO folders (name, is_default, sort_order, client_folder_id, sync_status, space_id, account_id)
         VALUES (?, 1, ?, ?, 'synced', ?, ?)`
      );
      for (const { name, sortOrder } of PRIVATE_DEFAULT_FOLDERS) {
        if (this._privateFolderNamed(spaceId, space.account_id, name, foreignCloudIds) != null) {
          continue;
        }
        insert.run(name, sortOrder, randomUUID(), spaceId, space.account_id);
      }
    } catch (error) {
      debugLogger.error("Error ensuring default folders", { error: error.message }, "spaces");
      throw error;
    }
  }

  // it, as a preserved revoked folder is renamed.
  _uniqueFolderName(spaceId, accountId, name, exceptId = null) {
    const taken = this.db.prepare(
      `SELECT 1 FROM folders
       WHERE space_id = ? AND name = ? AND id IS NOT ?
         AND (account_id IS NULL OR account_id IS ?) AND ${FOLDER_NAME_TAKEN_FILTER}`
    );
    let candidate = name;
    for (let n = 2; taken.get(spaceId, candidate, exceptId, accountId); n++) {
      candidate = `${name} (${n})`;
    }
    return candidate;
  }

  // that workspace's. A row made for it meanwhile (the active workspace was
  // The row is marked as the account's default, which it stays across
  // ownership moved on, and the server made a new one) takes the mark; the
  // v8 supersedes the old per-account split. Keep note and conversation ids
  // stable so attachments, links, messages and the file ledger remain valid.
  _foldLocalData() {
    const db = this.db;
    const target = this.getPrivateSpaceId();
    if (!target) throw new Error("Missing local space");
    this._deleteSpeakerRowsForNotes("SELECT id FROM notes WHERE deleted_at IS NOT NULL");
    this._hardDeleteConversationsWhere("deleted_at IS NOT NULL", []);
    db.exec(`
      DROP TRIGGER IF EXISTS private_conversation_after_insert;
      DROP TRIGGER IF EXISTS private_conversation_after_move;
      DROP TRIGGER IF EXISTS private_note_conversations_after_move;
      DROP TRIGGER IF EXISTS private_note_conversations_before_delete;
      UPDATE agent_conversations SET note_id=NULL WHERE note_id IN (SELECT id FROM notes WHERE deleted_at IS NOT NULL);
      DELETE FROM notes WHERE deleted_at IS NOT NULL;
      UPDATE agent_conversations SET folder_id=NULL WHERE folder_id IN (SELECT id FROM folders WHERE deleted_at IS NOT NULL);
      UPDATE notes SET folder_id=NULL WHERE folder_id IN (SELECT id FROM folders WHERE deleted_at IS NOT NULL);
      DELETE FROM folders WHERE deleted_at IS NOT NULL;
      DROP INDEX IF EXISTS idx_folders_space_legacy_name;
      DROP INDEX IF EXISTS idx_folders_space_account_name;
    `);
    const used = new Set(DEFAULT_FOLDER_NAMES);
    const placements = new Map();
    const destinations = new Map();
    function unique(name){
      let next=name;
      for(let n=2;used.has(next);n++) next=name+" ("+n+")";
      used.add(next);
      return next;
    }
    const folders = db.prepare("SELECT * FROM folders ORDER BY parent_folder_id IS NOT NULL, space_id IS NOT ?, id").all(target);
    for(const folder of folders){
      const parent = destinations.get(folder.parent_folder_id) ?? null;
      const key = JSON.stringify([parent,folder.name]);
      const existing = placements.get(key);
      if(existing){
        for(const table of ["notes","agent_conversations"]) db.prepare(`UPDATE ${table} SET folder_id=? WHERE folder_id=?`).run(existing,folder.id);
        db.prepare("UPDATE folders SET parent_folder_id=? WHERE parent_folder_id=?").run(existing,folder.id);
        db.prepare("DELETE FROM folders WHERE id=?").run(folder.id);
      }else{
        const reserved = parent===null && DEFAULT_FOLDER_NAMES.includes(folder.name);
        db.prepare("UPDATE folders SET space_id=?,account_id=NULL,parent_folder_id=?,name=?,is_default=?,cloud_id=NULL WHERE id=?").run(target,parent,reserved ? folder.name : unique(folder.name),Number(reserved),folder.id);
        placements.set(key,folder.id);
      }
      destinations.set(folder.id,existing ?? folder.id);
    }
    for(const space of db.prepare("SELECT id,name FROM spaces WHERE kind='team'").all()){
      if(!db.prepare("SELECT 1 FROM notes WHERE space_id=? AND folder_id IS NULL UNION ALL SELECT 1 FROM agent_conversations WHERE space_id=? AND folder_id IS NULL LIMIT 1").get(space.id,space.id))continue;
      const landing = db.prepare("INSERT INTO folders(name,client_folder_id,space_id) VALUES(?,?,?)").run(unique(space.name || "Imported"),randomUUID(),target).lastInsertRowid;
      for(const table of ["notes","agent_conversations"]) db.prepare(`UPDATE ${table} SET folder_id=? WHERE space_id=? AND folder_id IS NULL`).run(landing,space.id);
    }
    db.prepare("UPDATE notes SET space_id=?,account_id=NULL,is_shared=0,share_token=NULL,cloud_id=NULL,owner_user_id=NULL,updated_by_user_id=NULL,created_by_user_id=NULL").run(target);
    db.prepare("UPDATE agent_conversations SET space_id=CASE WHEN space_id IS NULL THEN NULL ELSE ? END,account_id=NULL,cloud_id=NULL").run(target);
    db.exec(`
     CREATE UNIQUE INDEX idx_folders_space_legacy_name ON folders(space_id,name) WHERE deleted_at IS NULL;
     DROP TABLE IF EXISTS space_accounts;
     DROP TABLE IF EXISTS account_workspace_scopes;
     DROP TABLE IF EXISTS workspace_names;
     DROP TABLE IF EXISTS stand_in_ownership_checks;
     DROP TABLE IF EXISTS shared_dictionary_entries;
     DROP TABLE IF EXISTS shared_dictionary_hides;
     DROP TABLE IF EXISTS shared_dictionary_meta;
     DROP TABLE IF EXISTS device_accounts;
     UPDATE google_calendar_tokens SET account_id=NULL,legacy_unattributed=0;
     UPDATE microsoft_calendar_tokens SET account_id=NULL,legacy_unattributed=0;
     UPDATE transcriptions SET account_id=NULL;
    `);
    db.prepare("DELETE FROM spaces WHERE id<>?").run(target);
    this.ensureDefaultFolders(target);
    db.pragma("user_version = 8");
  }

  getPrivateSpaceId() {
    return (
      this.db
        .prepare(
          `SELECT id FROM spaces
           WHERE kind = 'private' AND account_id IS NULL AND workspace_id IS NULL
             AND deleted_at IS NULL
           ORDER BY id LIMIT 1`
        )
        .get()?.id ?? null
    );
  }

  getMirrorContainers() {
    if (!this.db) throw new Error("Database not initialized");

    return {
      spaces: this.db
        .prepare("SELECT id, kind, name, workspace_id FROM spaces WHERE deleted_at IS NULL")
        .all(),
      folders: this.db
        .prepare(
          "SELECT id, name, space_id, account_id, parent_folder_id FROM folders WHERE deleted_at IS NULL"
        )
        .all(),

    };
  }


  getMirrorFiles(basePath, ownerId = undefined) {
    if (!this.db) throw new Error("Database not initialized");
    const columns =
      "rel_path AS relPath, owner_id AS ownerId, kind, content_hash AS hash FROM note_mirror_files";
    return ownerId === undefined
      ? this.db.prepare(`SELECT ${columns} WHERE base_path = ?`).all(basePath)
      : this.db
          .prepare(`SELECT ${columns} WHERE base_path = ? AND owner_id = ?`)
          .all(basePath, ownerId);
  }

  recordMirrorFile(basePath, { relPath, ownerId, kind, hash }) {
    if (!this.db) throw new Error("Database not initialized");
    this.db
      .prepare(
        `INSERT INTO note_mirror_files (base_path, rel_path, owner_id, kind, content_hash)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(base_path, rel_path) DO UPDATE SET
           owner_id = excluded.owner_id, kind = excluded.kind, content_hash = excluded.content_hash`
      )
      .run(basePath, relPath, ownerId ?? null, kind, hash ?? null);
  }

  forgetMirrorFile(basePath, relPath) {
    if (!this.db) throw new Error("Database not initialized");
    this.db
      .prepare("DELETE FROM note_mirror_files WHERE base_path = ? AND rel_path = ?")
      .run(basePath, relPath);
  }

  // Any account's: only a note gone from the database entirely loses its files.
  getExistingNoteIds(noteIds) {
    if (!this.db) throw new Error("Database not initialized");
    return this.db
      .prepare("SELECT id FROM notes WHERE id IN (SELECT value FROM json_each(?))")
      .all(JSON.stringify(noteIds))
      .map((row) => row.id);
  }

  // without loading every note's content and transcript.
  getMirrorNoteSummaries() {
    if (!this.db) throw new Error("Database not initialized");
    
    // SQLite trims only spaces by default; match the mirror's String.trim().
    const trimCharacters =
      "\t\n\v\f\r \u00a0\u1680\u2000\u2001\u2002\u2003\u2004\u2005\u2006\u2007\u2008\u2009\u200a\u2028\u2029\u202f\u205f\u3000\ufeff";
    return this.db
      .prepare(
        `SELECT id, title, folder_id, space_id,
           CASE WHEN json_valid(transcript) AND json_type(transcript) = 'array'
             AND json_array_length(transcript) > 0 THEN 1 ELSE 0 END AS has_transcript,
           CASE WHEN note_type = 'upload'
             AND trim(COALESCE(content, ''), ?) = ''
             AND trim(COALESCE(enhanced_content, ''), ?) = ''
             AND EXISTS (
               SELECT 1 FROM json_each(
                 CASE WHEN json_valid(transcript) AND json_type(transcript) = 'array'
                   THEN transcript ELSE '[]' END
               ) AS segment
               WHERE CASE WHEN segment.type = 'object' THEN
                 json_type(segment.value, '$.text') = 'text'
                 AND trim(json_extract(segment.value, '$.text'), ?) <> ''
                 ELSE 0 END
             ) THEN 1 ELSE 0 END AS is_transcript_only_upload
         FROM notes WHERE deleted_at IS NULL`
      )
      .all(trimCharacters, trimCharacters, trimCharacters, );
  }

  // account's notes aren't returned, so their files are left alone.
  getNotesForMirror(noteIds) {
    if (!this.db) throw new Error("Database not initialized");
    
    return this.db
      .prepare(
        `SELECT * FROM notes
         WHERE id IN (SELECT value FROM json_each(?))`
      )
      .all(JSON.stringify(noteIds), );
  }

  // Soft-deleted folders can still contain files from before an upgrade.
  getLegacyMirrorFolderNames() {
    if (!this.db) throw new Error("Database not initialized");
    return this.db.prepare("SELECT DISTINCT name FROM folders").pluck().all();
  }

  // Snapshot only affected, authorized rows while hard deletes still have bodies.
  getNotesForMirrorDeletion(filter) {
    if (!this.db) throw new Error("Database not initialized");
    const field = ["folder_id", "space_id", "account_id"].find((key) => key in filter);
    if (!field) throw new Error("Missing note deletion scope");
    
    return this.db
      .prepare(`SELECT notes.* FROM notes WHERE notes.${field} = ?`)
      .all(filter[field], );
  }

getSpaces(){return [this.getSpace(this.getPrivateSpaceId())];}
getSpace(id){return this.db.prepare("SELECT * FROM spaces WHERE id=? AND deleted_at IS NULL").get(id) || null;}
  _deleteSpeakerRowsForNotes(noteIdSubquery, ...params) {
    this.db.prepare(`DELETE FROM speaker_mappings WHERE note_id IN (${noteIdSubquery})`).run(...params);
    this.db
      .prepare(`DELETE FROM note_speaker_embeddings WHERE note_id IN (${noteIdSubquery})`)
      .run(...params);
  }

  // as global chats. Synced rows tombstone (like deleteAgentConversation) so
  // next pull resurrect the conversation. Irreversible purge/revocation
  // retains synced messages until the server accepts it. A row whose create
  // links it to a cloud delete. Rows no create request has carried
  // linger forever (getPendingConversationDeletes requires a cloud_id).

  _hardDeleteConversationsWhere(filter, params) {
    this.db
      .prepare(
        `DELETE FROM agent_messages WHERE conversation_id IN (SELECT id FROM agent_conversations WHERE ${filter})`
      )
      .run(...params);
    return {success:this.db.prepare(`DELETE FROM agent_conversations WHERE ${filter}`).run(...params).changes > 0};
  }


  _initVectorChangeJournal() {
    this.db.transaction(() => {
      const journalExists = this.db
        .prepare(
          "SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'pending_vector_changes'"
        )
        .get();
      // AUTOINCREMENT keeps acknowledgements unique even after the queue is
      // emptied or a deleted note id is reused while indexing is in flight.
      this.db.exec(`
        CREATE TABLE IF NOT EXISTS pending_vector_changes (
          revision INTEGER PRIMARY KEY AUTOINCREMENT,
          note_id INTEGER NOT NULL UNIQUE
        );
        CREATE TRIGGER IF NOT EXISTS notes_vector_insert AFTER INSERT ON notes BEGIN
          INSERT INTO pending_vector_changes (note_id) VALUES (NEW.id)
          ON CONFLICT(note_id) DO UPDATE SET revision = excluded.revision;
        END;
        CREATE TRIGGER IF NOT EXISTS notes_vector_update
        AFTER UPDATE OF title, content, enhanced_content, space_id, folder_id, deleted_at ON notes
        WHEN OLD.title IS NOT NEW.title OR OLD.content IS NOT NEW.content
          OR OLD.enhanced_content IS NOT NEW.enhanced_content
          OR OLD.space_id IS NOT NEW.space_id OR OLD.folder_id IS NOT NEW.folder_id
          OR OLD.deleted_at IS NOT NEW.deleted_at
        BEGIN
          INSERT INTO pending_vector_changes (note_id) VALUES (NEW.id)
          ON CONFLICT(note_id) DO UPDATE SET revision = excluded.revision;
        END;
        CREATE TRIGGER IF NOT EXISTS notes_vector_delete AFTER DELETE ON notes BEGIN
          INSERT INTO pending_vector_changes (note_id) VALUES (OLD.id)
          ON CONFLICT(note_id) DO UPDATE SET revision = excluded.revision;
        END;
      `);
      if (!journalExists) this.enqueueAllVectorChanges();
    })();
  }

  getPendingVectorChanges(limit = 50, afterRevision = 0) {
    if (!this.db) throw new Error("Database not initialized");
    return this.db
      .prepare(
        "SELECT note_id, revision FROM pending_vector_changes WHERE revision > ? ORDER BY revision LIMIT ?"
      )
      .all(afterRevision, limit);
  }

  clearPendingVectorChange(noteId, revision) {
    if (!this.db) throw new Error("Database not initialized");
    const result = this.db
      .prepare("DELETE FROM pending_vector_changes WHERE note_id = ? AND revision = ?")
      .run(noteId, revision);
    return { success: true, changes: result.changes };
  }

  enqueueAllVectorChanges() {
    if (!this.db) throw new Error("Database not initialized");
    this.db.exec(`
      INSERT INTO pending_vector_changes (note_id) SELECT id FROM notes WHERE TRUE
      ON CONFLICT(note_id) DO UPDATE SET revision = excluded.revision
    `);
    return { success: true };
  }

  getNoteForVectorIndex(noteId) {
    if (!this.db) throw new Error("Database not initialized");
    // The durable index spans accounts; renderer/search reads still use the
    // scoped getNote API before exposing any indexed result.
    return this.db.prepare("SELECT * FROM notes WHERE id = ?").get(noteId) || null;
  }

  addPendingVectorPurge(spaceId) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      this.db
        .prepare("INSERT OR IGNORE INTO pending_vector_purges (space_id) VALUES (?)")
        .run(spaceId);
      return { success: true };
    } catch (error) {
      debugLogger.error("Error adding pending vector purge", { error: error.message }, "spaces");
      throw error;
    }
  }

  getPendingVectorPurges() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      return this.db.prepare("SELECT space_id FROM pending_vector_purges").all();
    } catch (error) {
      debugLogger.error("Error getting pending vector purges", { error: error.message }, "spaces");
      throw error;
    }
  }

  clearPendingVectorPurge(spaceId) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      this.db.prepare("DELETE FROM pending_vector_purges WHERE space_id = ?").run(spaceId);
      return { success: true };
    } catch (error) {
      debugLogger.error("Error clearing pending vector purge", { error: error.message }, "spaces");
      throw error;
    }
  }

  getActions() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      return this.db
        .prepare("SELECT * FROM actions ORDER BY sort_order ASC, created_at ASC")
        .all()
        .map(toActionItem);
    } catch (error) {
      debugLogger.error("Error getting actions", { error: error.message }, "notes");
      throw error;
    }
  }

  getAction(id) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      return toActionItem(this.db.prepare("SELECT * FROM actions WHERE id = ?").get(id));
    } catch (error) {
      debugLogger.error("Error getting action", { error: error.message }, "notes");
      throw error;
    }
  }

  createAction(
    name,
    description,
    prompt,
    icon = "sparkles",
    { kind = "template", sections, output } = {}
  ) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (kind !== "template" && kind !== "action") {
        return { success: false, error: "Unknown action kind" };
      }
      const fields = resolveActionFields(kind, { name, description, prompt, sections, output });
      if (fields.error) return { success: false, error: fields.error };
      const maxOrder = this.db.prepare("SELECT MAX(sort_order) as max_order FROM actions").get();
      const sortOrder = (maxOrder?.max_order ?? 0) + 1;
      const result = this.db
        .prepare(
          "INSERT INTO actions (name, description, prompt, icon, sort_order, client_id, kind, sections, output) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)"
        )
        .run(
          fields.name,
          fields.description,
          fields.prompt,
          icon || "sparkles",
          sortOrder,
          randomUUID(),
          kind,
          fields.sections,
          fields.output
        );
      const action = toActionItem(
        this.db.prepare("SELECT * FROM actions WHERE id = ?").get(result.lastInsertRowid)
      );
      return { success: true, action };
    } catch (error) {
      debugLogger.error("Error creating action", { error: error.message }, "notes");
      throw error;
    }
  }

  // the update or kept, then validated as a whole.
  updateAction(id, updates) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const current = this.getAction(id);
      if (!current) return { success: false, error: "Action not found" };
      const merged = { ...current };
      for (const key of [
        "name",
        "description",
        "prompt",
        "icon",
        "sort_order",
        "sections",
        "output",
      ]) {
        if (updates[key] !== undefined) merged[key] = updates[key];
      }
      const fields = resolveActionFields(current.kind, merged);
      if (fields.error) return { success: false, error: fields.error };
      this.db
        .prepare(
          "UPDATE actions SET name = ?, description = ?, prompt = ?, icon = ?, sort_order = ?, sections = ?, output = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
        )
        .run(
          fields.name,
          fields.description,
          fields.prompt,
          merged.icon,
          merged.sort_order,
          fields.sections,
          fields.output,
          id
        );
      return { success: true, action: this.getAction(id) };
    } catch (error) {
      debugLogger.error("Error updating action", { error: error.message }, "notes");
      throw error;
    }
  }

  deleteAction(id) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const action = this.db.prepare("SELECT * FROM actions WHERE id = ?").get(id);
      if (!action) return { success: false, error: "Action not found" };
      if (action.is_builtin) return { success: false, error: "Cannot delete built-in actions" };
      this.db.prepare("DELETE FROM actions WHERE id = ?").run(id);
      return { success: true, id };
    } catch (error) {
      debugLogger.error("Error deleting action", { error: error.message }, "notes");
      throw error;
    }
  }

deleteNote(id){return this.hardDeleteNote(id);}
  _getOwnedConversation(id) {
    const scope = { sql: "1", params: [] };
    return (
      this.db
        .prepare(
          `SELECT * FROM agent_conversations WHERE id = ? AND deleted_at IS NULL AND ${scope.sql}`
        )
        .get(id, ...scope.params) || null
    );
  }

  createAgentConversation(title = "Untitled", noteId = null, spaceId = null, folderId = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      return this.db.transaction(() => {
        let note = null;
        let folder = null;

        if (noteId != null) {
          note = this.getNote(noteId);
          if (!note || note.deleted_at) return null;
          if (note.folder_id != null) {
            const noteFolder = this._getFolder(note.folder_id);
            if (!noteFolder || noteFolder.deleted_at || noteFolder.space_id !== note.space_id) {
              return null;
            }
          }
        }
        if (spaceId != null && !this.getSpace(spaceId)) return null;
        if (folderId != null) {
          folder = this._getFolder(folderId);
          if (!folder || folder.deleted_at || !this.getSpace(folder.space_id)) return null;
        }
        if (folder && spaceId != null && folder.space_id !== spaceId) return null;
        if (note && spaceId != null && note.space_id !== spaceId) return null;
        if (note && folderId != null && note.folder_id !== folderId) return null;

        const clientConversationId = randomUUID();
        const result = this.db
          .prepare(
            "INSERT INTO agent_conversations (title, note_id, space_id, folder_id, client_conversation_id, account_id) VALUES (?, ?, ?, ?, ?, ?)"
          )
          .run(title, noteId, spaceId, folderId, clientConversationId, null);
        return this.db
          .prepare("SELECT * FROM agent_conversations WHERE id = ?")
          .get(result.lastInsertRowid);
      })();
    } catch (error) {
      debugLogger.error("Error creating agent conversation", { error: error.message }, "database");
      throw error;
    }
  }

  getConversationsForNote(noteId, limit = 20) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this.getNote(noteId)) return [];
      // A team note is shared, but each member sees only their own chats about
      // it. Its delete retires all of them, as it does arriving by pull on each
      // member's own device, and each tombstone waits for its owner's token.
      const scope = { sql: "1", params: [] };
      return this.db
        .prepare(
          `SELECT c.id, c.title, c.created_at, c.updated_at,
            COUNT(m.id) AS message_count
          FROM agent_conversations c
          LEFT JOIN agent_messages m ON m.conversation_id = c.id
          WHERE c.note_id = ? AND c.deleted_at IS NULL AND ${scope.sql}
          GROUP BY c.id
          ORDER BY datetime(c.updated_at) DESC
          LIMIT ?`
        )
        .all(noteId, ...scope.params, limit);
    } catch (error) {
      debugLogger.error(
        "Error getting conversations for note",
        { error: error.message },
        "database"
      );
      throw error;
    }
  }

  // conversations — each container surfaces only its own chats.
  getConversationsForContainer(spaceId, folderId = null, limit = 20) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (folderId != null) {
        const folder = this._getFolder(folderId);
        if (!folder || folder.deleted_at) return [];
      } else if (!this.getSpace(spaceId)) {
        return [];
      }
      // A chat with no owner is device-owned (a guest's, or one from before
      // chats carried an account) and stays visible to everyone.
      const scopeFilter =
        folderId != null ? "c.folder_id = ?" : "c.space_id = ? AND c.folder_id IS NULL";
      
      const params = [folderId != null ? folderId : spaceId, limit];
      return this.db
        .prepare(
          `SELECT c.id, c.title, c.created_at, c.updated_at,
            COUNT(m.id) AS message_count
          FROM agent_conversations c
          LEFT JOIN agent_messages m ON m.conversation_id = c.id
          WHERE ${scopeFilter} AND c.deleted_at IS NULL
          GROUP BY c.id
          ORDER BY datetime(c.updated_at) DESC
          LIMIT ?`
        )
        .all(...params);
    } catch (error) {
      debugLogger.error(
        "Error getting conversations for container",
        { error: error.message },
        "database"
      );
      throw error;
    }
  }

  getAgentConversations(limit = 50) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const scope = { sql: "1", params: [] };
      return this.db
        .prepare(
          `SELECT * FROM agent_conversations WHERE deleted_at IS NULL AND space_id IS NULL AND folder_id IS NULL AND ${scope.sql} ORDER BY datetime(updated_at) DESC LIMIT ?`
        )
        .all(...scope.params, limit);
    } catch (error) {
      debugLogger.error("Error getting agent conversations", { error: error.message }, "database");
      throw error;
    }
  }

  getAgentConversation(id) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      // A fork names its parent only to an account that can open the parent.
      const scope = { sql: "1", params: [] };
      
      
      const conversation = this.db
        .prepare(
          `SELECT c.*, p.title AS parent_title, n.space_id AS note_space_id, n.deleted_at AS note_deleted_at
           FROM agent_conversations c
           LEFT JOIN agent_conversations p
             ON p.id = c.parent_conversation_id AND p.deleted_at IS NULL
           LEFT JOIN notes n ON n.id = c.note_id
           WHERE c.id = ? AND c.deleted_at IS NULL AND ${scope.sql}`
        )
        .get( id, ...scope.params);
      if (!conversation) return null;
      // In the order they were saved. Their times can't order them: a pulled
      // message's is ISO ("…T…Z") and a local one's SQLite's ("… …"), so as text
      // a local message sorts before every pulled one of its day.
      const messages = this.db
        .prepare("SELECT * FROM agent_messages WHERE conversation_id = ? ORDER BY id ASC")
        .all(id);
      return { ...conversation, messages };
    } catch (error) {
      debugLogger.error("Error getting agent conversation", { error: error.message }, "database");
      throw error;
    }
  }

deleteAgentConversation(id){return this.db.transaction(()=>this._hardDeleteConversationsWhere("id = ?",[id]))();}
  updateAgentConversationTitle(id, title) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const scope = { sql: "1", params: [] };
      const result = this.db
        .prepare(
          `UPDATE agent_conversations SET title = ?, updated_at = CURRENT_TIMESTAMP, sync_status = 'pending' WHERE id = ? AND deleted_at IS NULL AND ${scope.sql}`
        )
        .run(title, id, ...scope.params);
      return { success: result.changes > 0 };
    } catch (error) {
      debugLogger.error(
        "Error updating agent conversation title",
        { error: error.message },
        "database"
      );
      throw error;
    }
  }

  // signed in when the connect started (null signed out). Connecting an
  // Google user just proved it is theirs.
  saveGoogleTokens(tokens) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const stmt = this.db.prepare(
        `INSERT INTO google_calendar_tokens
           (google_email, access_token, refresh_token, expires_at, scope, account_id, legacy_unattributed)
         VALUES (?, ?, ?, ?, ?, ?, 0)
         ON CONFLICT(google_email) DO UPDATE SET
           id = excluded.id,
           access_token = excluded.access_token,
           refresh_token = excluded.refresh_token,
           expires_at = excluded.expires_at,
           scope = excluded.scope,
           account_id = excluded.account_id,
           legacy_unattributed = 0,
           updated_at = CURRENT_TIMESTAMP`
      );
      stmt.run(
        tokens.google_email,
        tokens.access_token,
        tokens.refresh_token,
        tokens.expires_at,
        tokens.scope,
        tokens.account_id ?? null
      );
      return { success: true };
    } catch (error) {
      debugLogger.error("Error saving Google tokens", { error: error.message }, "gcal");
      throw error;
    }
  }

  // A late refresh can update its original login after a switch or claim, but
  // never a replacement.
  updateGoogleTokens(loginId, { access_token, refresh_token, expires_at, scope }) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const { changes } = this.db
        .prepare(
          `UPDATE google_calendar_tokens
              SET access_token = ?, refresh_token = ?, expires_at = ?, scope = ?,
                  updated_at = CURRENT_TIMESTAMP
            WHERE id = ?`
        )
        .run(access_token, refresh_token, expires_at, scope, loginId);
      return { success: changes > 0 };
    } catch (error) {
      debugLogger.error("Error updating Google tokens", { error: error.message }, "gcal");
      throw error;
    }
  }

  getGoogleTokens() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const login = this._calendarLoginScope("login");
      return (
        this.db
          .prepare(
            `SELECT * FROM google_calendar_tokens login WHERE ${login.sql} ORDER BY created_at ASC LIMIT 1`
          )
          .get(...login.params) || null
      );
    } catch (error) {
      debugLogger.error("Error getting Google tokens", { error: error.message }, "gcal");
      throw error;
    }
  }

  getGoogleTokensByEmail(email) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const login = this._calendarLoginScope("login");
      return (
        this.db
          .prepare(
            `SELECT * FROM google_calendar_tokens login WHERE google_email = ? AND ${login.sql}`
          )
          .get(email, ...login.params) || null
      );
    } catch (error) {
      debugLogger.error("Error getting Google tokens by email", { error: error.message }, "gcal");
      throw error;
    }
  }

  addAgentMessage(conversationId, role, content, metadata) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      return this.db.transaction(() => {
        const conversation = this._getOwnedConversation(conversationId);
        if (!conversation) return null;

        const metadataStr = metadata ? JSON.stringify(metadata) : null;
        const result = this.db
          .prepare(
            "INSERT INTO agent_messages (conversation_id, role, content, metadata) VALUES (?, ?, ?, ?)"
          )
          .run(conversationId, role, content, metadataStr);
        // Pending again, even after the chat synced: the next push sends the
        // cloud what it is missing (SyncService's pushPendingConversations).
        this.db
          .prepare(
            "UPDATE agent_conversations SET updated_at = CURRENT_TIMESTAMP, sync_status = 'pending' WHERE id = ? AND deleted_at IS NULL"
          )
          .run(conversationId);
        return this.db
          .prepare("SELECT * FROM agent_messages WHERE id = ?")
          .get(result.lastInsertRowid);
      })();
    } catch (error) {
      debugLogger.error("Error adding agent message", { error: error.message }, "database");
      throw error;
    }
  }

  // A reply saved while it waited on the user is completed in place.
  updateAgentMessage(id, content, metadata) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const scope = { sql: "1", params: [] };
      return this.db.transaction(() => {
        const message = this.db
          .prepare(
            `SELECT m.conversation_id FROM agent_messages m
             JOIN agent_conversations c ON c.id = m.conversation_id
             WHERE m.id = ? AND c.deleted_at IS NULL AND ${scope.sql}`
          )
          .get(id, ...scope.params);
        if (!message) return null;

        this.db
          .prepare("UPDATE agent_messages SET content = ?, metadata = ? WHERE id = ?")
          .run(content, metadata ? JSON.stringify(metadata) : null, id);
        // A reply the push skipped while it had no text goes up once it has some.
        this.db
          .prepare(
            "UPDATE agent_conversations SET updated_at = CURRENT_TIMESTAMP, sync_status = 'pending' WHERE id = ?"
          )
          .run(message.conversation_id);
        return this.db.prepare("SELECT * FROM agent_messages WHERE id = ?").get(id);
      })();
    } catch (error) {
      debugLogger.error("Error updating agent message", { error: error.message }, "database");
      throw error;
    }
  }

  // with its metadata. The original is never modified. The fork is the forking
  // account's, like any chat it creates.
  forkAgentConversation(conversationId, throughMessageId, forkContext = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const forkId = this.db.transaction(() => {
        const source = this._getOwnedConversation(conversationId);
        const through = this.db
          .prepare(
            `SELECT (SELECT COUNT(*) FROM agent_messages
                      WHERE conversation_id = m.conversation_id AND id <= m.id) AS position
             FROM agent_messages m WHERE m.id = ? AND m.conversation_id = ?`
          )
          .get(throughMessageId, conversationId);
        if (!source || !through) return null;

        const result = this.db
          .prepare(
            `INSERT INTO agent_conversations
               (title, note_id, space_id, folder_id, client_conversation_id,
                parent_conversation_id, parent_client_conversation_id,
                fork_message_count, fork_context, account_id, device_only)
             VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
          )
          .run(
            source.title,
            source.note_id,
            source.space_id,
            source.folder_id,
            randomUUID(),
            conversationId,
            source.client_conversation_id,
            through.position,
            forkContext || null,
            // A fork copies its source's messages, so it stays with the source's
            // account: signed out, an unattributed copy would show them to the
            // next account to sign in.
            source.account_id ?? null,
            source.device_only
          );
        this.db
          .prepare(
            `INSERT INTO agent_messages (conversation_id, role, content, metadata, created_at)
             SELECT ?, role, content, metadata, created_at FROM agent_messages
             WHERE conversation_id = ? AND id <= ? ORDER BY id`
          )
          .run(result.lastInsertRowid, conversationId, throughMessageId);
        return result.lastInsertRowid;
      })();
      return forkId == null ? null : this.getAgentConversation(forkId);
    } catch (error) {
      debugLogger.error("Error forking agent conversation", { error: error.message }, "database");
      throw error;
    }
  }

  // Gmail's shared-grant check read these, since a grant is the Google user's.
  getAllGoogleTokens() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      return this.db.prepare("SELECT * FROM google_calendar_tokens").all();
    } catch (error) {
      debugLogger.error("Error getting all Google tokens", { error: error.message }, "gcal");
      throw error;
    }
  }

  getGoogleAccounts() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const login = this._calendarLoginScope("login");
      return this.db
        .prepare(
          `SELECT google_email AS email FROM google_calendar_tokens login
            WHERE ${login.sql} ORDER BY created_at ASC`
        )
        .all(...login.params);
    } catch (error) {
      debugLogger.error("Error getting Google accounts", { error: error.message }, "gcal");
      throw error;
    }
  }

  // disconnected by naming its address.
  removeGoogleAccount(email) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this.getGoogleTokensByEmail(email)) return { success: false, error: "not_found" };
      const transaction = this.db.transaction(() => {
        this._deleteCalendarLogin("google", email);
      });
      transaction();
      this.onCalendarEventsUpdated?.();
      return { success: true };
    } catch (error) {
      debugLogger.error("Error removing Google account", { error: error.message }, "gcal");
      throw error;
    }
  }

  deleteGoogleTokens() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      this.db.prepare("DELETE FROM google_calendar_tokens").run();
      return { success: true };
    } catch (error) {
      debugLogger.error("Error deleting Google tokens", { error: error.message }, "gcal");
      throw error;
    }
  }

  saveGoogleCalendars(calendars, accountEmail = null, primaryOnly = false) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const stmt = this.db.prepare(
        `INSERT INTO google_calendars (id, summary, description, background_color, account_email, is_primary, is_selected)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id, account_email) DO UPDATE SET
           summary = excluded.summary,
           description = excluded.description,
           background_color = excluded.background_color,
           is_primary = excluded.is_primary`
      );
      for (const cal of calendars) {
        stmt.run(
          cal.id,
          cal.summary,
          cal.description || null,
          cal.background_color || null,
          accountEmail ?? "",
          cal.is_primary ? 1 : 0,
          primaryOnly && !cal.is_primary ? 0 : 1
        );
      }
      return { success: true };
    } catch (error) {
      debugLogger.error("Error saving Google calendars", { error: error.message }, "gcal");
      throw error;
    }
  }

  applyPrimaryOnlyToSelection(primaryOnly) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const scope = this._calendarScope("google");
      this.db
        .prepare(
          `UPDATE google_calendars SET is_selected = CASE WHEN ? = 1 THEN is_primary ELSE 1 END
            WHERE ${scope.sql}`
        )
        .run(primaryOnly ? 1 : 0, ...scope.params);
      return { success: true };
    } catch (error) {
      debugLogger.error("Error applying primary-only selection", { error: error.message }, "gcal");
      throw error;
    }
  }

  getGoogleCalendars(accountEmail = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const scope = this._calendarScope("google");
      if (accountEmail) {
        return this.db
          .prepare(`SELECT * FROM google_calendars WHERE account_email = ? AND ${scope.sql}`)
          .all(accountEmail, ...scope.params);
      }
      return this.db
        .prepare(`SELECT * FROM google_calendars WHERE ${scope.sql}`)
        .all(...scope.params);
    } catch (error) {
      debugLogger.error("Error getting Google calendars", { error: error.message }, "gcal");
      throw error;
    }
  }

  updateCalendarSelection(calendarId, isSelected) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const scope = this._calendarScope("google");
      this.db
        .prepare(`UPDATE google_calendars SET is_selected = ? WHERE id = ? AND ${scope.sql}`)
        .run(isSelected ? 1 : 0, calendarId, ...scope.params);
      return { success: true };
    } catch (error) {
      debugLogger.error("Error updating calendar selection", { error: error.message }, "gcal");
      throw error;
    }
  }

  getAgentMessages(conversationId) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      // Tombstoned chats keep their messages until the delete is final, so
      // only ownership is checked here, not liveness.
      const scope = { sql: "1", params: [] };
      const owned = this.db
        .prepare(`SELECT 1 FROM agent_conversations WHERE id = ? AND ${scope.sql}`)
        .get(conversationId, ...scope.params);
      if (!owned) return [];
      return this.db
        .prepare("SELECT * FROM agent_messages WHERE conversation_id = ? ORDER BY id ASC")
        .all(conversationId);
    } catch (error) {
      debugLogger.error("Error getting agent messages", { error: error.message }, "database");
      throw error;
    }
  }

  getSelectedCalendars(accountEmail = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const scope = this._calendarScope("google");
      if (accountEmail) {
        return this.db
          .prepare(
            `SELECT * FROM google_calendars WHERE is_selected = 1 AND account_email = ? AND ${scope.sql}`
          )
          .all(accountEmail, ...scope.params);
      }
      return this.db
        .prepare(`SELECT * FROM google_calendars WHERE is_selected = 1 AND ${scope.sql}`)
        .all(...scope.params);
    } catch (error) {
      debugLogger.error("Error getting selected calendars", { error: error.message }, "gcal");
      throw error;
    }
  }

  // visible login. Never guess which copy to mutate for a shared calendar.
  _calendarEmail(provider, calendarId) {
    if (provider === "apple") return "";
    const scope = this._calendarScope(provider);
    const rows = this.db
      .prepare(
        `SELECT account_email FROM ${CALENDARS_TABLE_BY_PROVIDER[provider]} WHERE id = ? AND ${scope.sql} LIMIT 2`
      )
      .all(calendarId, ...scope.params);
    if (rows.length > 1) throw new Error("Calendar login required for a shared calendar");
    return rows[0]?.account_email ?? "";
  }

  upsertCalendarEvents(events, accountEmail) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const transaction = this.db.transaction((eventList) => {
        const stmt = this.db.prepare(
          "INSERT OR REPLACE INTO calendar_events (id, calendar_id, account_email, provider, summary, start_time, end_time, is_all_day, status, availability_status, self_response_status, hangout_link, conference_data, organizer_email, attendees_count, attendees, web_link, attendees_omitted, organizer_self, synced_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, CURRENT_TIMESTAMP)"
        );
        for (const e of eventList) {
          stmt.run(
            e.id,
            e.calendar_id,
            accountEmail ??
              e.account_email ??
              this._calendarEmail(e.provider || "google", e.calendar_id),
            e.provider || "google",
            e.summary || null,
            e.start_time,
            e.end_time,
            e.is_all_day ? 1 : 0,
            e.status || "confirmed",
            e.availability_status || "unknown",
            e.self_response_status || "unknown",
            e.hangout_link || null,
            e.conference_data || null,
            e.organizer_email || null,
            e.attendees_count || 0,
            e.attendees || null,
            e.web_link || null,
            e.attendees_omitted ? 1 : 0,
            e.organizer_self ? 1 : 0
          );
        }
      });
      transaction(events);
      // Apple replaces its snapshot in an outer transaction and notifies on commit.
      if (!this.db.inTransaction) this.onCalendarEventsUpdated?.();
      return { success: true };
    } catch (error) {
      debugLogger.error("Error upserting calendar events", { error: error.message }, "gcal");
      throw error;
    }
  }

  getActiveEvents() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const scope = this._calendarEventScope();
      return this.db
        .prepare(
          dedupedEventsQuery(
            `datetime(start_time) <= datetime('now') AND datetime(end_time) > datetime('now') AND is_all_day = 0 AND status IN ('confirmed', 'tentative') AND ${scope.sql}`
          )
        )
        .all(...scope.params)
        .filter((event) => event.self_response_status !== "declined")
        .map(stripDedupeColumn);
    } catch (error) {
      debugLogger.error("Error getting active events", { error: error.message }, "gcal");
      throw error;
    }
  }

  searchNotes(query, limit = 50, spaceId = null, folderId = null, spaceIds = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const ftsQuery = buildNoteSearchQuery(query);
      if (!ftsQuery) return [];
      
      const params = [ftsQuery, ];
      let scopeFilter = "";
      if (spaceId != null) {
        scopeFilter += " AND n.space_id = ?";
        params.push(spaceId);
      }
      if (folderId != null) {
        scopeFilter += ` AND ${FOLDER_SUBTREE_NOTE_FILTER}`;
        params.push(folderId, folderId);
      }
      const spaceList = noteSpaceListCondition("n.space_id", spaceIds);
      if (spaceList) {
        scopeFilter += ` AND ${spaceList.sql}`;
        params.push(spaceList.param);
      }
      params.push(limit);
      return this.db
        .prepare(
          `
        SELECT n.*
        FROM notes n
        JOIN notes_fts ON notes_fts.rowid = n.id
        WHERE notes_fts MATCH ? AND n.deleted_at IS NULL${scopeFilter}
        ORDER BY notes_fts.rank
        LIMIT ?
      `
        )
        .all(...params);
    } catch (error) {
      debugLogger.error("Error searching notes", { error: error.message }, "database");
      throw error;
    }
  }

  // ends in, not that day itself: the assistant's calendar tool ends each
  // meeting list skip all-day events).
  getUpcomingEvents(windowMinutes = 1440, { includeAllDay = false } = {}) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const timed =
        "((datetime(start_time) > datetime('now') AND datetime(start_time) <= datetime('now', '+' || ? || ' minutes')) OR (datetime(start_time) <= datetime('now') AND datetime(end_time) > datetime('now'))) AND is_all_day = 0";
      const allDay = `is_all_day = 1 AND ${ALL_DAY_FIRST_DAY} < date('now', '+' || ? || ' minutes', 'localtime') AND ${ALL_DAY_END_DAY} > date('now', 'localtime')`;
      const scope = this._calendarEventScope();
      return this.db
        .prepare(
          dedupedEventsQuery(
            `(${includeAllDay ? `(${timed}) OR (${allDay})` : timed}) AND status IN ('confirmed', 'tentative') AND ${scope.sql}`
          )
        )
        .all(...(includeAllDay ? [windowMinutes, windowMinutes] : [windowMinutes]), ...scope.params)
        .filter((event) => event.self_response_status !== "declined")
        .map(stripDedupeColumn);
    } catch (error) {
      debugLogger.error("Error getting upcoming events", { error: error.message }, "gcal");
      throw error;
    }
  }

  getCalendarEventsInRange(start, end, providers) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const rangeStart = Date.parse(start);
      const rangeEnd = Date.parse(end);
      if (!Number.isFinite(rangeStart) || !Number.isFinite(rangeEnd) || rangeEnd <= rangeStart) {
        throw new RangeError("Invalid calendar event range");
      }

      const selectedProviders = [...new Set(providers)].filter((provider) =>
        AVAILABILITY_PROVIDERS.has(provider)
      );
      if (selectedProviders.length === 0) return [];
      const placeholders = selectedProviders.map(() => "?").join(", ");
      const scope = this._calendarEventScope();
      const events = this.db
        .prepare(
          dedupedEventsQuery(
            `provider IN (${placeholders}) AND status IN ('confirmed', 'tentative') AND ${SELECTED_CALENDAR_EVENT_FILTER} AND ${scope.sql}`
          )
        )
        .all(...selectedProviders, ...scope.params)
        .map(stripDedupeColumn);

      return events.filter((event) => {
        const isAllDay = event.is_all_day === true || event.is_all_day === 1;
        const eventStart = parseEventTime(event.start_time, isAllDay);
        const eventEnd = parseEventTime(event.end_time, isAllDay);
        return (
          Number.isFinite(eventStart) &&
          Number.isFinite(eventEnd) &&
          eventStart < rangeEnd &&
          eventEnd > rangeStart
        );
      });
    } catch (error) {
      debugLogger.error(
        "Error getting calendar events in range",
        { error: error.message },
        "calendar"
      );
      throw error;
    }
  }

  // to (not cancelled or declined), with its calendar's colour for the picker.
  // which would otherwise grow with every linked note.
  getLinkableCalendarEvents({ endsAfter = null } = {}) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const colors = new Map(
        this.db
          .prepare(
            `SELECT 'google' AS provider, account_email, id, background_color AS color FROM google_calendars
             UNION ALL
             SELECT 'microsoft', account_email, id, background_color FROM microsoft_calendars
             UNION ALL
             SELECT 'apple', '', id, color FROM apple_calendars`
          )
          .all()
          .map((row) => [`${row.provider}:${row.account_email}:${row.id}`, row.color])
      );
      const scope = this._calendarEventScope();
      return this.db
        .prepare(
          dedupedEventsQuery(
            `status IN ('confirmed', 'tentative') AND ${SELECTED_CALENDAR_EVENT_FILTER}
             AND (? IS NULL OR datetime(end_time) > datetime(?)) AND ${scope.sql}`
          )
        )
        .all(endsAfter, endsAfter, ...scope.params)
        .filter((event) => event.self_response_status !== "declined")
        .map((row) => {
          const event = stripDedupeColumn(row);
          const color = colors.get(`${event.provider}:${event.account_email}:${event.calendar_id}`);
          return {
            ...event,
            calendar_color: /^#[0-9a-f]{6}$/i.test(color ?? "") ? color : null,
          };
        });
    } catch (error) {
      debugLogger.error(
        "Error getting linkable calendar events",
        { error: error.message },
        "calendar"
      );
      throw error;
    }
  }

  getCalendarEventById(eventId, copy) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const mobileId = mobileGoogleEventId(eventId);
      const scope = this._calendarEventScope();
      return (
        this.db
          .prepare(
            `SELECT * FROM calendar_events WHERE id = ? AND ${scope.sql}
            ${mobileId ? "AND provider = 'google'" : ""}
            ${copy ? "AND provider = ? AND calendar_id = ? AND account_email = ?" : ""}
            ORDER BY ${EVENT_COPY_ORDER} LIMIT 1`
          )
          .get(
            mobileId ?? eventId,
            ...scope.params,
            ...(copy ? [copy.provider, copy.id, copy.account_email] : [])
          ) || null
      );
    } catch (error) {
      debugLogger.error("Error getting calendar event by id", { error: error.message }, "gcal");
      return null;
    }
  }

  // credential by the connector IPC), not null, which lags a
  // sign-in or account switch.
  insertConnectorAction({
    id,
    accountId = null,
    connector,
    action,
    kind,
    destinationLabel = null,
    state,
    resultUrl = null,
    errorCode = null,
  }) {
    if (!this.db) throw new Error("Database not initialized");
    this.db
      .prepare(
        `INSERT INTO connector_actions
           (id, account_id, connector, action, kind, destination_label, state, result_url, error_code)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(id, accountId, connector, action, kind, destinationLabel, state, resultUrl, errorCode);
  }

  // a durable transition (1 row) from a missing or already-moved row (0).
  updateConnectorActionState(
    id,
    { state, destinationLabel = null, resultUrl = null, errorCode = null },
    fromState = null
  ) {
    if (!this.db) throw new Error("Database not initialized");
    const guard = fromState === null ? "" : " AND state = ?";
    const params = [
      state,
      destinationLabel,
      resultUrl,
      errorCode,
      id,
      ...(fromState === null ? [] : [fromState]),
    ];
    return this.db
      .prepare(
        `UPDATE connector_actions
           SET state = ?,
               destination_label = COALESCE(?, destination_label),
               result_url = COALESCE(?, result_url),
               error_code = COALESCE(?, error_code),
               updated_at = CURRENT_TIMESTAMP
         WHERE id = ?${guard}`
      )
      .run(...params).changes;
  }

  // the action sees them.
  listRecentConnectorActions(connector, limit = 10, accountId = null) {
    if (!this.db) throw new Error("Database not initialized");
    if (!accountId) return [];
    return this.db
      .prepare(
        `SELECT id, connector, action, kind,
                destination_label AS destinationLabel, state,
                result_url AS resultUrl, error_code AS errorCode,
                created_at AS createdAt
           FROM connector_actions
          WHERE connector = ? AND account_id = ?
          ORDER BY created_at DESC, rowid DESC
          LIMIT ?`
      )
      .all(connector, accountId, limit);
  }

  // become unknown; pending rows were never sent. Rows without an account
  // deletion reaches them, so they are deleted.
  reconcileInterruptedConnectorActions() {
    if (!this.db) throw new Error("Database not initialized");
    const unknown = this.db
      .prepare(
        "UPDATE connector_actions SET state = 'unknown', error_code = 'app_quit', updated_at = CURRENT_TIMESTAMP WHERE state = 'committing'"
      )
      .run().changes;
    const cancelled = this.db
      .prepare(
        "UPDATE connector_actions SET state = 'cancelled', error_code = 'app_quit', updated_at = CURRENT_TIMESTAMP WHERE state = 'pending'"
      )
      .run().changes;
    const orphaned = this.db
      .prepare("DELETE FROM connector_actions WHERE account_id IS NULL")
      .run().changes;
    return { unknown, cancelled, orphaned };
  }

  // (about three days back to a month ahead), so the meetings nearest to now go
  // source is disconnected) covers older ones, most recently seen first. Only
  // colleague's shared Google calendar (whose people still come through
  // accounts; rows older builds stored have no source and are left out.
  // plus every address an event in scope flags as a room or resource.
  getContactLookupSources(meetingLimit = 1000) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const eventScope = this._calendarEventScope();
      const meetings = this.db
        .prepare(
          `SELECT start_time, is_all_day, organizer_email, attendees
             FROM calendar_events
            WHERE (attendees IS NOT NULL OR (organizer_email IS NOT NULL AND organizer_self = 0))
              AND status IN ('confirmed', 'tentative')
              AND self_response_status != 'declined'
              AND ${SELECTED_CALENDAR_EVENT_FILTER}
              AND ${eventScope.sql}
              AND (provider != 'google' OR EXISTS (
                SELECT 1 FROM google_calendars
                 WHERE google_calendars.id = calendar_events.calendar_id
                   AND google_calendars.account_email = calendar_events.account_email
                   AND (google_calendars.is_primary = 1 OR google_calendars.id = google_calendars.account_email)
              ))
            ORDER BY ABS(julianday(start_time) - julianday('now')) IS NULL,
                     ABS(julianday(start_time) - julianday('now'))
            LIMIT ?`
        )
        .all(...eventScope.params, meetingLimit);
      const accounts = this._calendarAccountsInScope();
      const sources = this._contactSourcesInScope(accounts);
      const contacts = this.db
        .prepare(
          `SELECT email, display_name FROM (${this._visibleContactsQuery(sources)})
            ORDER BY updated_at DESC, email`
        )
        .all(...sources);
      const microsoftLogin = this._calendarLoginScope("login");
      const microsoftAliases = this.db
        .prepare(
          `SELECT own_addresses FROM microsoft_calendar_tokens login
            WHERE own_addresses IS NOT NULL AND ${microsoftLogin.sql}`
        )
        .all(...microsoftLogin.params)
        .flatMap((row) => JSON.parse(row.own_addresses));
      const excludedCalendarAddresses = this.db
        .prepare(
          `SELECT attendee.value ->> '$.email' AS email
             FROM calendar_events, json_each(calendar_events.attendees) AS attendee
            WHERE json_valid(calendar_events.attendees)
              AND ${eventScope.sql}
              AND attendee.value ->> '$.resource' = 1
            UNION
           SELECT organizer_email AS email FROM calendar_events
            WHERE organizer_self = 1 AND organizer_email IS NOT NULL AND ${eventScope.sql}`
        )
        .all(...eventScope.params, ...eventScope.params)
        .map((row) => row.email);
      const excludedEmails = [
        ...accounts.map((row) => row.account_email),
        ...microsoftAliases,
        ...excludedCalendarAddresses,
      ];
      return { meetings, contacts, excludedEmails };
    } catch (error) {
      debugLogger.error("Error reading contact lookup sources", { error: error.message });
      return { meetings: [], contacts: [], excludedEmails: [] };
    }
  }

  // event the same id, so a teammate's synced note for the meeting must never
  // spacePermissions.ts, plus Personal rows synced before owners were recorded.
  getOwnNoteByCalendarEventId(eventId, { throwOnError = false, provider = null } = {}) {
    // An unlinked note stores "", which must never match.
    if (!eventId) return null;
    try {
      if (!this.db) throw new Error("Database not initialized");
      
      let matchSql;
      let matchParams;
      if (provider === "google") {
        matchSql =
          "(notes.calendar_event_id = ? OR mobile_google_event_id(notes.calendar_event_id) = ?)";
        matchParams = [eventId, eventId];
      } else if (provider) {
        matchSql = "notes.calendar_event_id = ?";
        matchParams = [eventId];
      } else {
        const events = this._calendarEventScope();
        matchSql = `(notes.calendar_event_id = ? OR
                 (mobile_google_event_id(notes.calendar_event_id) = ?
                   AND NOT EXISTS (SELECT 1 FROM calendar_events WHERE id = ? AND provider != 'google' AND ${events.sql})))`;
        matchParams = [eventId, eventId, eventId, ...events.params];
      }
      return (
        this.db
          .prepare(
            `SELECT notes.* FROM notes
             JOIN spaces ON spaces.id = notes.space_id
             WHERE notes.deleted_at IS NULL AND notes.calendar_event_id IS NOT NULL
               AND ${matchSql}
              
               AND (notes.cloud_id IS NULL OR notes.owner_user_id = ?
                 OR (notes.owner_user_id IS NULL AND spaces.kind = 'private'))
             ORDER BY datetime(notes.created_at) DESC, notes.id DESC
             LIMIT 1`
          )
          .get(...matchParams, null) || null
      );
    } catch (error) {
      debugLogger.error(
        "Error getting note by calendar event id",
        { error: error.message },
        "notes"
      );
      if (throwOnError) throw error;
      return null;
    }
  }

  createMeetingNoteForNotification({
    title,
    folderId,
    spaceId,
    eventId,
    provider = null,
    participants,
  }) {
    return this.db.transaction(() => {
      const existing = eventId
        ? this.getOwnNoteByCalendarEventId(eventId, { throwOnError: true, provider })
        : null;
      if (existing) return { created: false, note: existing };
      const { note } = this.saveNote(title, "", "meeting", null, null, folderId, spaceId);
      if (!note) throw new Error("Meeting note not saved");
      if (!eventId) return { created: true, note };
      const result = this.updateNote(note.id, {
        calendar_event_id: eventId,
        ...(participants ? { participants } : {}),
      });
      if (!result.success || !result.note) throw new Error("Meeting metadata not saved");
      return { created: true, note: result.note };
    })();
  }

  // from a login outside the current scope, even when this sync has no name.
  upsertContacts(contacts, source = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const transaction = this.db.transaction((list) => {
        const upsert = this.db.prepare(
          `INSERT INTO contacts (email, display_name) VALUES (?, ?)
           ON CONFLICT(email) DO UPDATE SET display_name = excluded.display_name,
             updated_at = CURRENT_TIMESTAMP`
        );
        const addSource = this.db.prepare(
          `INSERT INTO contact_sources (email, source, display_name, created_at, updated_at)
           VALUES (?, ?, ?, CURRENT_TIMESTAMP, strftime('%Y-%m-%d %H:%M:%f', 'now'))
           ON CONFLICT(email, source) DO UPDATE SET
             display_name = COALESCE(excluded.display_name, contact_sources.display_name),
             updated_at = excluded.updated_at`
        );
        for (const c of list) {
          if (!c.email) continue;
          const email = c.email.toLowerCase().trim();
          const name = c.displayName || null;
          upsert.run(email, source ? null : name);
          if (source) addSource.run(email, source, name);
        }
      });
      transaction(contacts);
      return { success: true };
    } catch (error) {
      debugLogger.error("Error upserting contacts", { error: error.message }, "database");
      throw error;
    }
  }

  _legacyContactsVisible() {
    return true;
  }

  // scope. Only autocomplete includes contacts from before sources existed.
  _visibleContactsQuery(sources, includeLegacy = false) {
    const legacy = includeLegacy
      ? `UNION ALL SELECT email, display_name, created_at, updated_at FROM contacts
           WHERE email NOT IN (SELECT email FROM contact_sources)`
      : "";
    return `SELECT email, display_name, created_at, updated_at FROM (
              SELECT email, display_name,
                     MIN(created_at) OVER (PARTITION BY email) AS created_at,
                     MAX(updated_at) OVER (PARTITION BY email) AS updated_at,
                     ROW_NUMBER() OVER (
                       PARTITION BY email ORDER BY display_name IS NULL, updated_at DESC, source
                     ) AS preference
                FROM contact_sources WHERE source IN (${sources.map(() => "?").join(", ")})
            ) WHERE preference = 1 ${legacy}`;
  }

  // address stored only by another account is a new manual entry here.
  addManualContact(contact) {
    if (!this.db) throw new Error("Database not initialized");
    const email = contact.email?.toLowerCase().trim();
    if (!email) return { success: true };
    const sources = this._contactSourcesInScope();
    const visible = this._visibleContactsQuery(sources, this._legacyContactsVisible());
    if (this.db.prepare(`SELECT 1 FROM (${visible}) WHERE email = ?`).get(...sources, email)) {
      return { success: true };
    }
    return this.upsertContacts([contact], contactSource("manual"));
  }

  // login's contacts. Unsourced legacy rows can only be pruned in scope.
  removeContacts(emails, source) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const removeSource = this.db.prepare(
        "DELETE FROM contact_sources WHERE email = ? AND source = ?"
      );
      const removeOrphan = this.db.prepare(
        `DELETE FROM contacts WHERE email = ? AND NOT EXISTS (
           SELECT 1 FROM contact_sources WHERE contact_sources.email = contacts.email
         )`
      );
      const includeLegacy = this._legacyContactsVisible();
      const transaction = this.db.transaction((list) => {
        for (const email of new Set(list.map((item) => item.toLowerCase().trim()))) {
          const removed = removeSource.run(email, source);
          if (removed.changes || includeLegacy) removeOrphan.run(email);
        }
      });
      transaction(emails);
      return { success: true };
    } catch (error) {
      debugLogger.error("Error removing contacts", { error: error.message }, "database");
      throw error;
    }
  }

  // has. Rows older builds stored have no sources and stay.
  _removeContactSources(match, value) {
    this.db
      .prepare(
        `DELETE FROM contacts
          WHERE email IN (SELECT email FROM contact_sources WHERE ${match})
            AND email NOT IN (SELECT email FROM contact_sources WHERE NOT (${match}))`
      )
      .run(value, value);
    this.db.prepare(`DELETE FROM contact_sources WHERE ${match}`).run(value);
  }

  // deleted rather than stored: older builds stored them, and nothing else
  // prunes this table.
  syncCalendarContacts(provider, accountEmail, contacts, notContacts) {
    const source = contactSource(provider, accountEmail);
    if (contacts.length > 0) this.upsertContacts(contacts, source);
    if (notContacts.length > 0) this.removeContacts(notContacts, source);
  }

  searchContacts(query) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const pattern = `%${query || ""}%`;
      // Only people a source in the active account's scope has seen. Rows
      // older builds stored without a source may be any account's calendar
      // attendees, so they're offered only where nobody else could have
      // synced them: to the device's only account, or signed out on a device
      // no account has used.
      const sources = this._contactSourcesInScope();
      const visible = this._visibleContactsQuery(sources, this._legacyContactsVisible());
      return this.db
        .prepare(
          `SELECT * FROM (${visible})
            WHERE email LIKE ? OR display_name LIKE ?
            ORDER BY display_name ASC, email ASC LIMIT 20`
        )
        .all(...sources, pattern, pattern);
    } catch (error) {
      debugLogger.error("Error searching contacts", { error: error.message }, "database");
      throw error;
    }
  }

  clearGoogleCalendarData() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const transaction = this.db.transaction(() => {
        this.db.prepare("DELETE FROM calendar_events WHERE provider = 'google'").run();
        this.db.prepare("DELETE FROM google_calendars").run();
        this.db.prepare("DELETE FROM google_calendar_tokens").run();
        this._removeContactSources("source LIKE ?", contactSource("google", "%"));
      });
      transaction();
      this.onCalendarEventsUpdated?.();
      return { success: true };
    } catch (error) {
      debugLogger.error("Error clearing calendar data", { error: error.message }, "gcal");
      throw error;
    }
  }

  updateCalendarSyncToken(calendarId, syncToken, expiresAt, accountEmail) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      this.db
        .prepare(
          "UPDATE google_calendars SET sync_token = ?, sync_token_expires_at = ? WHERE id = ? AND account_email = ?"
        )
        .run(
          syncToken,
          expiresAt,
          calendarId,
          accountEmail ?? this._calendarEmail("google", calendarId)
        );
      return { success: true };
    } catch (error) {
      debugLogger.error("Error updating sync token", { error: error.message }, "gcal");
      throw error;
    }
  }

  removeCalendarEvents(eventIds, provider, calendarId, accountEmail) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const placeholders = eventIds.map(() => "?").join(", ");
      const scope = provider
        ? {
            sql: "provider = ? AND calendar_id = ? AND account_email = ?",
            params: [provider, calendarId, accountEmail],
          }
        : this._calendarEventScope();
      this.db
        .prepare(`DELETE FROM calendar_events WHERE id IN (${placeholders}) AND ${scope.sql}`)
        .run(...eventIds, ...scope.params);
      this.onCalendarEventsUpdated?.();
      return { success: true };
    } catch (error) {
      debugLogger.error("Error removing calendar events", { error: error.message }, "gcal");
      throw error;
    }
  }

  // window: rows the provider no longer returns were deleted while no valid
  // would otherwise linger and fire reminders for cancelled meetings. Rows
  // referenced by meeting notes are kept so notes retain calendar metadata.
  removeStaleCalendarEvents(provider, calendarId, freshEventIds, accountEmail) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const placeholders = freshEventIds.map(() => "?").join(", ");
      const freshFilter = freshEventIds.length > 0 ? `AND id NOT IN (${placeholders})` : "";
      const stale = `provider = ? AND calendar_id = ? AND account_email = ? ${freshFilter}`;
      
      // A verified login can move between OpenWhispr accounts. Outside
      // the provider window a linked copy cannot be fetched again when
      // the login returns. Inside it, only this account can pin a copy.
      const oldest = new Date(Date.now() - CALENDAR_LOOKBACK_MS).toISOString();
      const linkedId =
        provider === "google"
          ? "COALESCE(mobile_google_event_id(calendar_event_id), calendar_event_id)"
          : "calendar_event_id";
      const linked = `SELECT ${linkedId} FROM notes
        WHERE calendar_event_id IS NOT NULL AND deleted_at IS NULL`;
      const params = [
        provider,
        calendarId,
        accountEmail ?? this._calendarEmail(provider, calendarId),
        ...freshEventIds,
      ];
      this.db.transaction(() => {
        this.db
          .prepare(
            `DELETE FROM calendar_events
           WHERE ${stale}
             AND CASE WHEN datetime(end_time) < datetime(?)
               THEN id NOT IN (${linked})
               ELSE id NOT IN (${linked})
             END`
          )
          .run(...params, oldest, );
        // Preserve linked metadata without treating a meeting missing from
        // the full snapshot as upcoming. A later upsert restores its status.
        const upcoming = "datetime(end_time) > datetime('now')";
        this.db
          .prepare(
            `UPDATE calendar_events SET attendees_omitted = 1,
               status = CASE WHEN ${upcoming} THEN 'cancelled' ELSE status END
             WHERE ${stale} AND (attendees_omitted = 0 OR (${upcoming} AND status != 'cancelled'))`
          )
          .run(...params);
      })();
      this.onCalendarEventsUpdated?.();
      return { success: true };
    } catch (error) {
      debugLogger.error(
        "Error removing stale calendar events",
        { error: error.message },
        provider === "microsoft" ? "mcal" : "gcal"
      );
      throw error;
    }
  }

  removeEventsFromDeselectedCalendars(provider) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const calendarsTable = CALENDARS_TABLE_BY_PROVIDER[provider];
      const scope = this._calendarScope(provider);
      this.db.transaction(() => {
        this.db
          .prepare(
            `DELETE FROM calendar_events WHERE provider = ? AND (calendar_id, account_email) IN (
             SELECT id, account_email FROM ${calendarsTable} WHERE is_selected = 0 AND ${scope.sql}
           )`
          )
          .run(provider, ...scope.params);
        // Reselecting a pruned calendar needs a full snapshot.
        this.db
          .prepare(
            `UPDATE ${calendarsTable} SET sync_token = NULL, sync_token_expires_at = NULL
             WHERE is_selected = 0 AND ${scope.sql}`
          )
          .run(...scope.params);
      })();
      this.onCalendarEventsUpdated?.();
      return { success: true };
    } catch (error) {
      debugLogger.error(
        "Error removing events from deselected calendars",
        { error: error.message },
        provider === "microsoft" ? "mcal" : "gcal"
      );
      throw error;
    }
  }

  saveMicrosoftTokens(tokens) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      return this.db.transaction(() => {
        const email = tokens.microsoft_email;
        const previous = this.db
          .prepare(
            "SELECT tenant_id, object_id FROM microsoft_calendar_tokens WHERE microsoft_email = ?"
          )
          .get(email);
        // Work and personal Microsoft accounts can share an address, and a
        // work address can be reassigned within a tenant.
        if (
          (previous?.tenant_id && previous.tenant_id !== tokens.tenant_id) ||
          (previous?.object_id && previous.object_id !== tokens.object_id)
        ) {
          return { success: false, error: "microsoft_identity_conflict" };
        }
        // Legacy logins may lack either claim. Reconnect from a fresh
        // snapshot without carrying over unverified events, cursors or
        // contacts, keeping only meetings this account's notes link to.
        if (previous && (!previous.tenant_id || !previous.object_id)) {
          this._resetUnverifiedMicrosoftLogin(email);
        }
        this.db
          .prepare(
            `INSERT INTO microsoft_calendar_tokens
             (microsoft_email, access_token, refresh_token, expires_at, scope, tenant_id, object_id, account_id, legacy_unattributed)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0)
           ON CONFLICT(microsoft_email) DO UPDATE SET
             id = excluded.id,
             access_token = excluded.access_token,
             refresh_token = excluded.refresh_token,
             expires_at = excluded.expires_at,
             scope = excluded.scope,
             account_id = excluded.account_id,
             legacy_unattributed = 0,
             updated_at = CURRENT_TIMESTAMP`
          )
          .run(
            email,
            tokens.access_token,
            tokens.refresh_token,
            tokens.expires_at,
            tokens.scope,
            tokens.tenant_id ?? null,
            tokens.object_id ?? null,
            tokens.account_id ?? null
          );
        return { success: true };
      })();
    } catch (error) {
      debugLogger.error("Error saving Microsoft tokens", { error: error.message }, "mcal");
      throw error;
    }
  }

  // As for Google, persist the rotation only for the login that requested it.
  updateMicrosoftTokens(
    loginId,
    { access_token, refresh_token, expires_at, scope, tenant_id, object_id }
  ) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const { changes } = this.db
        .prepare(
          `UPDATE microsoft_calendar_tokens
              SET access_token = @access_token, refresh_token = @refresh_token,
                  expires_at = @expires_at, scope = @scope, updated_at = CURRENT_TIMESTAMP,
                  tenant_id = COALESCE(@tenant_id, tenant_id), object_id = COALESCE(@object_id, object_id)
            WHERE id = @loginId
              AND (@tenant_id IS NULL OR tenant_id IS NULL OR tenant_id = @tenant_id)
              AND (@object_id IS NULL OR object_id IS NULL OR object_id = @object_id)`
        )
        .run({
          loginId,
          access_token,
          refresh_token,
          expires_at,
          scope,
          tenant_id: tenant_id ?? null,
          object_id: object_id ?? null,
        });
      return { success: changes > 0 };
    } catch (error) {
      debugLogger.error("Error updating Microsoft tokens", { error: error.message }, "mcal");
      throw error;
    }
  }

  getMicrosoftTokensByEmail(email) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const login = this._calendarLoginScope("login");
      return (
        this.db
          .prepare(
            `SELECT * FROM microsoft_calendar_tokens login WHERE microsoft_email = ? AND ${login.sql}`
          )
          .get(email, ...login.params) || null
      );
    } catch (error) {
      debugLogger.error(
        "Error getting Microsoft tokens by email",
        { error: error.message },
        "mcal"
      );
      throw error;
    }
  }

  getMicrosoftAccounts() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const login = this._calendarLoginScope("login");
      return this.db
        .prepare(
          `SELECT microsoft_email AS email, tenant_id AS tenantId FROM microsoft_calendar_tokens login
            WHERE ${login.sql} ORDER BY created_at ASC`
        )
        .all(...login.params);
    } catch (error) {
      debugLogger.error("Error getting Microsoft accounts", { error: error.message }, "mcal");
      throw error;
    }
  }

  // attendee lists use instead of the sign-in name.
  saveMicrosoftOwnAddresses(email, addresses) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      this.db
        .prepare("UPDATE microsoft_calendar_tokens SET own_addresses = ? WHERE microsoft_email = ?")
        .run(JSON.stringify(addresses), email);
      return { success: true };
    } catch (error) {
      debugLogger.error("Error saving Microsoft addresses", { error: error.message }, "mcal");
      throw error;
    }
  }

  getMicrosoftOwnAddresses(email) {
    const row = this.getMicrosoftTokensByEmail(email);
    return row?.own_addresses ? JSON.parse(row.own_addresses) : [];
  }

  // Only a login in the active account's scope, as for Google.
  removeMicrosoftAccount(email) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this.getMicrosoftTokensByEmail(email)) return { success: false, error: "not_found" };
      const transaction = this.db.transaction(() => {
        this._deleteCalendarLogin("microsoft", email);
      });
      transaction();
      this.onCalendarEventsUpdated?.();
      return { success: true };
    } catch (error) {
      debugLogger.error("Error removing Microsoft account", { error: error.message }, "mcal");
      throw error;
    }
  }

  saveMicrosoftCalendars(calendars, accountEmail, primaryOnly = false) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const stmt = this.db.prepare(
        `INSERT INTO microsoft_calendars (id, summary, background_color, account_email, is_primary, is_selected)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id, account_email) DO UPDATE SET
           summary = excluded.summary,
           background_color = excluded.background_color,
           is_primary = excluded.is_primary,
           kept_for_notes = 0`
      );
      for (const cal of calendars) {
        stmt.run(
          cal.id,
          cal.summary,
          cal.background_color || null,
          accountEmail ?? "",
          cal.is_primary ? 1 : 0,
          primaryOnly && !cal.is_primary ? 0 : 1
        );
      }
      return { success: true };
    } catch (error) {
      debugLogger.error("Error saving Microsoft calendars", { error: error.message }, "mcal");
      throw error;
    }
  }

  applyMicrosoftPrimaryOnlyToSelection(primaryOnly) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const scope = this._calendarScope("microsoft");
      this.db
        .prepare(
          `UPDATE microsoft_calendars SET is_selected = CASE WHEN ? = 1 THEN is_primary ELSE 1 END
            WHERE kept_for_notes = 0 AND ${scope.sql}`
        )
        .run(primaryOnly ? 1 : 0, ...scope.params);
      return { success: true };
    } catch (error) {
      debugLogger.error("Error applying primary-only selection", { error: error.message }, "mcal");
      throw error;
    }
  }

  getSelectedMicrosoftCalendars() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const scope = this._calendarScope("microsoft");
      return this.db
        .prepare(
          `SELECT * FROM microsoft_calendars
            WHERE is_selected = 1 AND kept_for_notes = 0 AND ${scope.sql}`
        )
        .all(...scope.params);
    } catch (error) {
      debugLogger.error(
        "Error getting selected Microsoft calendars",
        { error: error.message },
        "mcal"
      );
      throw error;
    }
  }

  updateMicrosoftCalendarSyncToken(calendarId, syncToken, expiresAt, accountEmail) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      this.db
        .prepare(
          "UPDATE microsoft_calendars SET sync_token = ?, sync_token_expires_at = ? WHERE id = ? AND account_email = ?"
        )
        .run(
          syncToken,
          expiresAt,
          calendarId,
          accountEmail ?? this._calendarEmail("microsoft", calendarId)
        );
      return { success: true };
    } catch (error) {
      debugLogger.error("Error updating sync token", { error: error.message }, "mcal");
      throw error;
    }
  }

  clearMicrosoftCalendarData() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const transaction = this.db.transaction(() => {
        this.db.prepare("DELETE FROM calendar_events WHERE provider = 'microsoft'").run();
        this.db.prepare("DELETE FROM microsoft_calendars").run();
        this.db.prepare("DELETE FROM microsoft_calendar_tokens").run();
        this._removeContactSources("source LIKE ?", contactSource("microsoft", "%"));
      });
      transaction();
      this.onCalendarEventsUpdated?.();
      return { success: true };
    } catch (error) {
      debugLogger.error("Error clearing calendar data", { error: error.message }, "mcal");
      throw error;
    }
  }

  saveAppleCalendars(calendars) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const transaction = this.db.transaction((list) => {
        // Snapshots are complete: prune calendars removed from Calendar.app,
        // upsert the rest so created_at survives.
        if (list.length === 0) {
          this.db.prepare("DELETE FROM apple_calendars").run();
          return;
        }
        const placeholders = list.map(() => "?").join(", ");
        this.db
          .prepare(`DELETE FROM apple_calendars WHERE id NOT IN (${placeholders})`)
          .run(...list.map((cal) => cal.id));

        const stmt = this.db.prepare(
          `INSERT INTO apple_calendars (id, title, color, source_name)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(id) DO UPDATE SET
             title = excluded.title,
             color = excluded.color,
             source_name = excluded.source_name`
        );
        for (const cal of list) {
          stmt.run(cal.id, cal.title, cal.color || null, cal.source_name || null);
        }
      });
      transaction(calendars);
      return { success: true };
    } catch (error) {
      debugLogger.error("Error saving Apple calendars", { error: error.message }, "acal");
      throw error;
    }
  }

  getAppleCalendars() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      return this.db.prepare("SELECT * FROM apple_calendars").all();
    } catch (error) {
      debugLogger.error("Error getting Apple calendars", { error: error.message }, "acal");
      throw error;
    }
  }

  // be removed while note-linked history is retained.
  replaceAppleCalendarEvents(events) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const transaction = this.db.transaction((list) => {
        // The helper snapshot only covers the lookback window and the future.
        // Keep older or rescheduled rows that are still referenced by meeting
        // notes so those notes retain their calendar metadata.
        this.db
          .prepare(
            `DELETE FROM calendar_events
             WHERE provider = 'apple'
               AND id NOT IN (
                 SELECT calendar_event_id
                 FROM notes
                 WHERE calendar_event_id IS NOT NULL AND deleted_at IS NULL
               )`
          )
          .run();
        this.db
          .prepare(
            "UPDATE calendar_events SET attendees_omitted = 1 WHERE provider = 'apple' AND attendees_omitted = 0"
          )
          .run();
        if (list.length > 0) this.upsertCalendarEvents(list);
      });
      transaction(events);
      this.onCalendarEventsUpdated?.();
      return { success: true };
    } catch (error) {
      debugLogger.error("Error replacing Apple calendar events", { error: error.message }, "acal");
      throw error;
    }
  }

  clearAppleCalendarData() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const transaction = this.db.transaction(() => {
        this.db.prepare("DELETE FROM calendar_events WHERE provider = 'apple'").run();
        this.db.prepare("DELETE FROM apple_calendars").run();
        this._removeContactSources("source = ?", contactSource("apple"));
      });
      transaction();
      this.onCalendarEventsUpdated?.();
      return { success: true };
    } catch (error) {
      debugLogger.error("Error clearing Apple calendar data", { error: error.message }, "acal");
      throw error;
    }
  }

  getMeetingsFolder(spaceId = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const targetId = spaceId ?? this.getPrivateSpaceId();
      const space = this.getSpace(targetId);
      if (!space) return null;
      if (space.kind === "private") {
        const id = this._privateDefaultFolderId(targetId, space.account_id, "Meetings");
        return id == null ? null : { id };
      }
      
      return (
        this.db
          .prepare(
            `SELECT id FROM folders
             WHERE name = 'Meetings' AND is_default = 1 AND space_id = ?
              
             ORDER BY account_id IS ? DESC, id`
          )
          .get(targetId, null) || null
      );
    } catch (error) {
      debugLogger.error("Error getting meetings folder", { error: error.message }, "gcal");
      throw error;
    }
  }


  cleanup() {
    try {
      if (this.db) {
        try {
          this.db.close();
        } catch (closeError) {
          debugLogger.error("Error closing database", { error: closeError.message }, "database");
        }
        this.db = null;
      }
      const dbPath = path.join(
        app.getPath("userData"),
        process.env.NODE_ENV === "development" ? "transcriptions-dev.db" : "transcriptions.db"
      );
      if (fs.existsSync(dbPath)) {
        fs.unlinkSync(dbPath);
      }
    } catch (error) {
      debugLogger.error("Error deleting database file", { error: error.message }, "database");
    }
  }
  _conversationNoteScope(spaceIds) {
    const list = noteSpaceListCondition("n.space_id", spaceIds);
    return list
      ? { sql: `(n.space_id IS NULL OR ${list.sql})`, params: [list.param] }
      : { sql: "1 = 1", params: [] };
  }

  getConversationIdsInScope(spaceIds = null) {
    try {
      const scope = { sql: "1", params: [] };
      
      const list = this._conversationNoteScope(spaceIds);
      return this.db
        .prepare(
          `SELECT c.id FROM agent_conversations c
        LEFT JOIN notes n ON n.id = c.note_id
        WHERE c.deleted_at IS NULL AND c.archived_at IS NULL
          AND c.space_id IS NULL AND c.folder_id IS NULL AND ${scope.sql} AND ${list.sql}`
        )
        .all( ...scope.params, ...list.params)
        .map((row) => row.id);
    } catch (error) {
      debugLogger.error(
        "Error getting conversation ids in scope",
        { error: error.message },
        "database"
      );
      throw error;
    }
  }

  getAgentConversationsWithPreview(
    limit = 50,
    offset = 0,
    includeArchived = false,
    spaceIds = null
  ) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const scope = { sql: "1", params: [] };
      const archiveFilter = includeArchived
        ? `WHERE c.archived_at IS NOT NULL AND c.deleted_at IS NULL AND c.space_id IS NULL AND c.folder_id IS NULL AND ${scope.sql}`
        : `WHERE c.archived_at IS NULL AND c.deleted_at IS NULL AND c.space_id IS NULL AND c.folder_id IS NULL AND ${scope.sql}`;
      // Only a note the active account can open names a chat's source.
      
      const list = this._conversationNoteScope(spaceIds);
      return this.db
        .prepare(
          `SELECT c.id, c.title, c.created_at, c.updated_at, c.archived_at, c.cloud_id,
            c.parent_conversation_id,
            c.note_id, n.title AS note_title, n.deleted_at AS note_deleted_at,
            n.space_id AS note_space_id,
            COUNT(m.id) AS message_count,
            (SELECT content FROM agent_messages WHERE conversation_id = c.id ORDER BY id DESC LIMIT 1) AS last_message,
            (SELECT role FROM agent_messages WHERE conversation_id = c.id ORDER BY id DESC LIMIT 1) AS last_message_role
          FROM agent_conversations c
          LEFT JOIN agent_messages m ON m.conversation_id = c.id
          LEFT JOIN notes n ON n.id = c.note_id
          ${archiveFilter} AND ${list.sql}
          GROUP BY c.id
          ORDER BY datetime(c.updated_at) DESC
          LIMIT ? OFFSET ?`
        )
        .all( ...scope.params, ...list.params, limit, offset);
    } catch (error) {
      debugLogger.error(
        "Error getting agent conversations with preview",
        { error: error.message },
        "database"
      );
      throw error;
    }
  }

  searchAgentConversations(query, limit = 20, spaceIds = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const pattern = `%${query}%`;
      const scope = { sql: "1", params: [] };
      
      const list = this._conversationNoteScope(spaceIds);
      return this.db
        .prepare(
          `SELECT DISTINCT c.id, c.title, c.created_at, c.updated_at, c.archived_at, c.cloud_id,
            c.parent_conversation_id,
            c.note_id, n.title AS note_title, n.deleted_at AS note_deleted_at,
            n.space_id AS note_space_id,
            COUNT(m.id) AS message_count,
            (SELECT content FROM agent_messages WHERE conversation_id = c.id ORDER BY id DESC LIMIT 1) AS last_message,
            (SELECT role FROM agent_messages WHERE conversation_id = c.id ORDER BY id DESC LIMIT 1) AS last_message_role
          FROM agent_conversations c
          LEFT JOIN agent_messages m ON m.conversation_id = c.id
          LEFT JOIN agent_messages ms ON ms.conversation_id = c.id
          LEFT JOIN notes n ON n.id = c.note_id
          WHERE c.archived_at IS NULL AND c.deleted_at IS NULL
            AND c.space_id IS NULL AND c.folder_id IS NULL
            AND ${scope.sql} AND ${list.sql}
            AND (c.title LIKE ? OR ms.content LIKE ?)
          GROUP BY c.id
          ORDER BY datetime(c.updated_at) DESC
          LIMIT ?`
        )
        .all( ...scope.params, ...list.params, pattern, pattern, limit);
    } catch (error) {
      debugLogger.error(
        "Error searching agent conversations",
        { error: error.message },
        "database"
      );
      throw error;
    }
  }

  archiveAgentConversation(id) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const scope = { sql: "1", params: [] };
      const result = this.db
        .prepare(
          `UPDATE agent_conversations SET archived_at = CURRENT_TIMESTAMP WHERE id = ? AND deleted_at IS NULL AND ${scope.sql}`
        )
        .run(id, ...scope.params);
      return { success: result.changes > 0 };
    } catch (error) {
      debugLogger.error("Error archiving agent conversation", { error: error.message }, "database");
      throw error;
    }
  }

  unarchiveAgentConversation(id) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const scope = { sql: "1", params: [] };
      const result = this.db
        .prepare(
          `UPDATE agent_conversations SET archived_at = NULL WHERE id = ? AND deleted_at IS NULL AND ${scope.sql}`
        )
        .run(id, ...scope.params);
      return { success: result.changes > 0 };
    } catch (error) {
      debugLogger.error(
        "Error unarchiving agent conversation",
        { error: error.message },
        "database"
      );
      throw error;
    }
  }


  _normalizeEmail(email) {
    const trimmed = (email || "").trim().toLowerCase();
    return trimmed || null;
  }

  _findProfileByEmail(email) {
    const normalized = this._normalizeEmail(email);
    if (!normalized) return null;
    return this.db.prepare("SELECT * FROM speaker_profiles WHERE lower(email) = ?").get(normalized);
  }

  _findSpeakerProfile(name, email, profileId) {
    if (profileId) {
      const byId = this.db.prepare("SELECT * FROM speaker_profiles WHERE id = ?").get(profileId);
      if (byId) return byId;
    }
    const normalizedEmail = this._normalizeEmail(email);
    if (normalizedEmail) {
      return (
        this._findProfileByEmail(normalizedEmail) ||
        this.db
          .prepare("SELECT * FROM speaker_profiles WHERE display_name = ? AND email IS NULL")
          .get(name) ||
        null
      );
    }
    const withoutEmail = this.db
      .prepare("SELECT * FROM speaker_profiles WHERE display_name = ? AND email IS NULL")
      .get(name);
    if (withoutEmail) return withoutEmail;
    const matches = this.db
      .prepare("SELECT * FROM speaker_profiles WHERE display_name = ?")
      .all(name);
    return matches.length === 1 ? matches[0] : null;
  }

  // embeddings, or was never diarized) can't create a profile, which needs an
  // embedding. It still links the one the person has and gives it the email.
  linkSpeakerProfile(name, email, profileId = null) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const existing = this._findSpeakerProfile(name, email, profileId);
      const normalizedEmail = this._normalizeEmail(email);
      if (
        !existing ||
        !normalizedEmail ||
        normalizedEmail === this._normalizeEmail(existing.email)
      ) {
        return existing;
      }
      return this.attachEmailToProfile(existing.id, normalizedEmail);
    } catch (error) {
      debugLogger.error("Error linking speaker profile", { error: error.message }, "database");
      throw error;
    }
  }

  takeLastUpdatedProfileNoteIds() {
    const ids = this._lastUpdatedProfileNoteIds || [];
    this._lastUpdatedProfileNoteIds = [];
    return ids;
  }

  _updateProfileMappingNames(profileId, displayName, previousNames = []) {
    
    // Query prior display_name values BEFORE updating speaker_mappings so per-note
    // transcript rewrites recognize each mapping's previous name.
    const mappedRows = this.db
      .prepare(
        `SELECT note_id, speaker_id, display_name
         FROM speaker_mappings
         WHERE profile_id = ?
           AND note_id IN (SELECT notes.id FROM notes WHERE 1)`
      )
      .all(profileId, );

    this.db
      .prepare(
        `UPDATE speaker_mappings
         SET display_name = ?
         WHERE profile_id = ?
           AND note_id IN (SELECT notes.id FROM notes WHERE 1)`
      )
      .run(displayName, profileId, );

    const updatedNoteIds = [];
    if (mappedRows.length > 0) {
      const noteColumns = new Set(
        this.db
          .prepare("PRAGMA table_info(notes)")
          .all()
          .map((col) => col.name)
      );
      if (!noteColumns.has("transcript")) {
        return updatedNoteIds;
      }

      const selectCols = ["id", "transcript"];
      if (noteColumns.has("deleted_at")) selectCols.push("deleted_at");
      const selectNoteStmt = this.db.prepare(
        `SELECT ${selectCols.join(", ")} FROM notes WHERE id = ?`
      );

      const setClauses = ["transcript = ?"];
      if (noteColumns.has("sync_status")) setClauses.push("sync_status = 'pending'");
      if (noteColumns.has("updated_at")) setClauses.push("updated_at = CURRENT_TIMESTAMP");
      const updateNoteStmt = this.db.prepare(
        `UPDATE notes SET ${setClauses.join(", ")} WHERE id = ?`
      );

      const baseOldNames = new Set(previousNames.filter(Boolean));
      const byNote = new Map();
      for (const row of mappedRows) {
        let entry = byNote.get(row.note_id);
        if (!entry) {
          entry = { speakerIds: new Set(), allowedOldNames: new Set(baseOldNames) };
          byNote.set(row.note_id, entry);
        }
        entry.speakerIds.add(row.speaker_id);
        if (row.display_name) entry.allowedOldNames.add(row.display_name);
      }

      for (const [noteId, { speakerIds, allowedOldNames }] of byNote) {
        const note = selectNoteStmt.get(noteId);
        if (!note || note.deleted_at || typeof note.transcript !== "string" || !note.transcript) {
          continue;
        }
        try {
          const segments = JSON.parse(note.transcript);
          if (!Array.isArray(segments)) continue;
          let changed = false;
          for (const seg of segments) {
            if (!seg || !speakerIds.has(seg.speaker)) continue;
            if (seg.speakerName && !allowedOldNames.has(seg.speakerName)) continue;
            const wasUnnamed = !seg.speakerName;
            if (!wasUnnamed && seg.speakerName === displayName) continue;
            seg.speakerName = displayName;
            if (wasUnnamed) {
              seg.speakerIsPlaceholder = false;
              delete seg.suggestedName;
              delete seg.suggestedProfileId;
              if (!seg.speakerLocked && seg.speakerStatus !== "locked") {
                seg.speakerStatus = "confirmed";
              }
            }
            changed = true;
          }
          if (changed) {
            updateNoteStmt.run(JSON.stringify(segments), noteId);
            updatedNoteIds.push(noteId);
          }
        } catch (err) {
          debugLogger.warn(
            "Failed to parse note transcript during speaker profile update",
            { noteId, error: err?.message },
            "database"
          );
        }
      }
    }
    return updatedNoteIds;
  }

  upsertSpeakerProfile(name, email, embeddingBuffer, profileId = null, options = {}) {
    try {
      const { allowOutlierOverride = false } = options || {};
      if (!this.db) throw new Error("Database not initialized");
      const trimmedName = String(name || "").trim();
      const normalizedEmail = this._normalizeEmail(email);
      const unitIncoming = normalizeEmbedding(bufferToFloat32(embeddingBuffer));

      const tx = this.db.transaction(() => {
        const existing = this._findSpeakerProfile(trimmedName, normalizedEmail, profileId);
        if (existing) {
          let updatedBuf = existing.embedding;
          let updatedVersion = existing.embedding_version;
          let sampleCountExpr = "sample_count";

          if (!unitIncoming) {
            debugLogger.warn(
              "Rejected invalid embedding update for speaker profile",
              { profileId: existing.id },
              "database"
            );
          } else {
            // A stored embedding from an older feature-extraction version lives in an
            // incompatible space, so blending it with a current one is meaningless.
            // Re-enroll by replacing it outright and restarting the running average.
            const unitStored = existing.embedding
              ? normalizeEmbedding(bufferToFloat32(existing.embedding))
              : null;
            const staleSpace =
              existing.embedding_version !== EMBEDDING_VERSION ||
              !unitStored ||
              unitStored.length !== unitIncoming.length;

            if (staleSpace) {
              updatedBuf = float32ToBuffer(unitIncoming);
              updatedVersion = EMBEDDING_VERSION;
              sampleCountExpr = "1";
            } else {
              const sampleCount = Math.max(1, Number(existing.sample_count) || 1);
              let similarity = 0;
              for (let i = 0; i < unitStored.length; i += 1) {
                similarity += unitStored[i] * unitIncoming[i];
              }

              if (!allowOutlierOverride && sampleCount >= 2 && similarity < 0.45) {
                debugLogger.warn(
                  "Rejected outlier embedding update for speaker profile",
                  {
                    profileId: existing.id,
                    sampleCount,
                    similarity: Number(similarity.toFixed(3)),
                  },
                  "database"
                );
                updatedBuf = existing.embedding;
                updatedVersion = EMBEDDING_VERSION;
                sampleCountExpr = "sample_count";
              } else {
                const alpha =
                  allowOutlierOverride && similarity < 0.45
                    ? 0.5
                    : Math.max(0.08, 1 / (sampleCount + 1));
                const updated = new Float32Array(unitStored.length);
                for (let i = 0; i < unitStored.length; i += 1) {
                  updated[i] = alpha * unitIncoming[i] + (1 - alpha) * unitStored[i];
                }
                const normalized = normalizeEmbedding(updated);
                if (!normalized) {
                  debugLogger.warn(
                    "Kept existing speaker embedding after near-zero EMA cancellation",
                    { profileId: existing.id, sampleCount },
                    "database"
                  );
                  updatedBuf = existing.embedding;
                  updatedVersion = EMBEDDING_VERSION;
                  sampleCountExpr = "sample_count";
                } else {
                  updatedBuf = float32ToBuffer(normalized);
                  updatedVersion = EMBEDDING_VERSION;
                  sampleCountExpr = "sample_count + 1";
                }
              }
            }
          }

          const finalEmail = normalizedEmail || existing.email || null;
          this.db
            .prepare(
              `UPDATE speaker_profiles SET display_name = ?, email = ?, embedding = ?, embedding_version = ?, sample_count = ${sampleCountExpr}, updated_at = CURRENT_TIMESTAMP WHERE id = ?`
            )
            .run(trimmedName, finalEmail, updatedBuf, updatedVersion, existing.id);
          const resolved = this.db
            .prepare("SELECT * FROM speaker_profiles WHERE id = ?")
            .get(existing.id);
          if (normalizedEmail) {
            const collision = this.db
              .prepare("SELECT * FROM speaker_profiles WHERE lower(email) = ? AND id != ?")
              .get(normalizedEmail, existing.id);
            if (collision) {
              return this._mergeSpeakerProfilesInTx(resolved, collision);
            }
          }
          return { profile: resolved, updatedNoteIds: [] };
        }

        if (!unitIncoming) {
          debugLogger.warn(
            "Rejected invalid embedding for new speaker profile",
            { hasEmail: Boolean(normalizedEmail) },
            "database"
          );
          throw new Error("Invalid speaker embedding");
        }

        const result = this.db
          .prepare(
            "INSERT INTO speaker_profiles (display_name, email, embedding, embedding_version) VALUES (?, ?, ?, ?)"
          )
          .run(trimmedName, normalizedEmail, float32ToBuffer(unitIncoming), EMBEDDING_VERSION);
        return {
          profile: this.db
            .prepare("SELECT * FROM speaker_profiles WHERE id = ?")
            .get(result.lastInsertRowid),
          updatedNoteIds: [],
        };
      });

      const { profile, updatedNoteIds } = tx();
      this._lastUpdatedProfileNoteIds = updatedNoteIds;
      return profile;
    } catch (error) {
      debugLogger.error("Error upserting speaker profile", { error: error.message }, "database");
      throw error;
    }
  }

  attachEmailToProfile(profileId, email) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const normalizedEmail = this._normalizeEmail(email);
      const profile = this.db.prepare("SELECT * FROM speaker_profiles WHERE id = ?").get(profileId);
      if (!profile) throw new Error(`Speaker profile ${profileId} not found`);

      if (!normalizedEmail) {
        this.db
          .prepare(
            "UPDATE speaker_profiles SET email = NULL, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
          )
          .run(profileId);
        return this.db.prepare("SELECT * FROM speaker_profiles WHERE id = ?").get(profileId);
      }

      const collision = this._findProfileByEmail(normalizedEmail);
      if (collision && collision.id !== profileId) {
        return this.mergeSpeakerProfiles(collision, profile);
      }

      this.db
        .prepare(
          "UPDATE speaker_profiles SET email = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
        )
        .run(normalizedEmail, profileId);
      return this.db.prepare("SELECT * FROM speaker_profiles WHERE id = ?").get(profileId);
    } catch (error) {
      debugLogger.error(
        "Error attaching email to speaker profile",
        { error: error.message },
        "database"
      );
      throw error;
    }
  }

  _mergeSpeakerProfilesInTx(a, b, options = {}) {
    const winner = (a.sample_count || 0) >= (b.sample_count || 0) ? a : b;
    const loser = winner === a ? b : a;

    const wSamples = winner.sample_count || 1;
    const lSamples = loser.sample_count || 1;
    const total = wSamples + lSamples;

    const winnerCurrent = winner.embedding_version === EMBEDDING_VERSION;
    const loserCurrent = loser.embedding_version === EMBEDDING_VERSION;

    // Identity (name/email/mappings) always merges; the embedding must never be
    // blended across feature-extraction versions, so only combine same-space
    // vectors and otherwise keep whichever one is current.
    let finalEmbeddingBuf;
    let finalVersion;
    let finalSampleCount;
    if (winnerCurrent && loserCurrent) {
      const winnerEmb = normalizeEmbedding(bufferToFloat32(winner.embedding));
      const loserEmb = normalizeEmbedding(bufferToFloat32(loser.embedding));
      if (winnerEmb && loserEmb && winnerEmb.length === loserEmb.length) {
        const blended = new Float32Array(winnerEmb.length);
        for (let i = 0; i < winnerEmb.length; i++) {
          blended[i] = (winnerEmb[i] * wSamples + loserEmb[i] * lSamples) / total;
        }
        const normalized = normalizeEmbedding(blended) || winnerEmb;
        finalEmbeddingBuf = float32ToBuffer(normalized);
      } else if (winnerEmb) {
        finalEmbeddingBuf = float32ToBuffer(winnerEmb);
      } else if (loserEmb) {
        finalEmbeddingBuf = float32ToBuffer(loserEmb);
      } else {
        finalEmbeddingBuf = winner.embedding;
      }
      finalVersion = EMBEDDING_VERSION;
      finalSampleCount = total;
    } else if (winnerCurrent || loserCurrent) {
      const keep = winnerCurrent ? winner : loser;
      const keepEmb = normalizeEmbedding(bufferToFloat32(keep.embedding));
      finalEmbeddingBuf = keepEmb ? float32ToBuffer(keepEmb) : keep.embedding;
      finalVersion = EMBEDDING_VERSION;
      finalSampleCount = keep.sample_count || 1;
    } else {
      // Both stale: keep a valid blob but leave it marked stale for re-enrollment.
      finalEmbeddingBuf = winner.embedding;
      finalVersion = winner.embedding_version ?? null;
      finalSampleCount = total;
    }

    const finalEmail =
      options.preferredEmail !== undefined
        ? options.preferredEmail
        : winner.email || loser.email || null;
    const finalName = options.preferredName || winner.display_name || loser.display_name;

    this.db
      .prepare(
        "UPDATE speaker_profiles SET display_name = ?, email = ?, embedding = ?, embedding_version = ?, sample_count = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
      )
      .run(finalName, finalEmail, finalEmbeddingBuf, finalVersion, finalSampleCount, winner.id);

    // Scope profile_id reassignment to the active account's notes and detach other
    // accounts' mappings from the deleted loser profile so foreign notes keep their
    // own display_name instead of pointing to winner.id with a stale label.
    
    this.db
      .prepare(
        `UPDATE speaker_mappings
         SET profile_id = ?
         WHERE profile_id = ?
           AND note_id IN (SELECT notes.id FROM notes WHERE 1)`
      )
      .run(winner.id, loser.id, );
    this.db
      .prepare("UPDATE speaker_mappings SET profile_id = NULL WHERE profile_id = ?")
      .run(loser.id);

    const updatedNoteIds = this._updateProfileMappingNames(winner.id, finalName, [
      winner.display_name,
      loser.display_name,
    ]);
    this.db.prepare("DELETE FROM speaker_profiles WHERE id = ?").run(loser.id);

    const profile = this.db.prepare("SELECT * FROM speaker_profiles WHERE id = ?").get(winner.id);
    return { profile, updatedNoteIds };
  }

  mergeSpeakerProfiles(a, b, options = {}) {
    const tx = this.db.transaction(() => this._mergeSpeakerProfilesInTx(a, b, options));
    const { profile, updatedNoteIds } = tx();
    this._lastUpdatedProfileNoteIds = updatedNoteIds;
    return profile;
  }

  mergeSpeakerProfilesById(targetProfileId, sourceProfileId) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (targetProfileId === sourceProfileId) {
        throw new Error("Cannot merge a speaker profile with itself");
      }
      const target = this.db
        .prepare("SELECT * FROM speaker_profiles WHERE id = ?")
        .get(targetProfileId);
      const source = this.db
        .prepare("SELECT * FROM speaker_profiles WHERE id = ?")
        .get(sourceProfileId);
      if (!target) throw new Error(`Speaker profile ${targetProfileId} not found`);
      if (!source) throw new Error(`Speaker profile ${sourceProfileId} not found`);
      return this.mergeSpeakerProfiles(target, source, {
        preferredName: target.display_name,
        preferredEmail: target.email || source.email || null,
      });
    } catch (error) {
      debugLogger.error("Error merging speaker profiles", { error: error.message }, "database");
      throw error;
    }
  }

  mergeNoteSpeakers(
    noteId,
    sourceSpeakerId,
    targetSpeakerId,
    targetDisplayName = null,
    targetProfileId = null
  ) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this.getNote(noteId)) return { success: false, error: "Note not found" };
      if (!sourceSpeakerId || !targetSpeakerId || sourceSpeakerId === targetSpeakerId) {
        return { success: false, error: "Invalid speaker IDs" };
      }

      const embeddings = this.getNoteSpeakerEmbeddings(noteId);
      const sourceEmbRow = embeddings.find((e) => e.speaker_id === sourceSpeakerId);
      const targetEmbRow = embeddings.find((e) => e.speaker_id === targetSpeakerId);

      const normTarget = targetEmbRow?.embedding
        ? normalizeEmbedding(bufferToFloat32(targetEmbRow.embedding))
        : null;
      const normSource = sourceEmbRow?.embedding
        ? normalizeEmbedding(bufferToFloat32(sourceEmbRow.embedding))
        : null;

      let mergedEmbeddingBuf = null;
      if (normTarget && normSource && normTarget.length === normSource.length) {
        const blended = new Float32Array(normTarget.length);
        for (let i = 0; i < normTarget.length; i++) {
          blended[i] = 0.5 * normTarget[i] + 0.5 * normSource[i];
        }
        const normalized = normalizeEmbedding(blended) || normTarget;
        mergedEmbeddingBuf = float32ToBuffer(normalized);
      } else if (normTarget) {
        mergedEmbeddingBuf = float32ToBuffer(normTarget);
      } else if (normSource) {
        mergedEmbeddingBuf = float32ToBuffer(normSource);
      }

      const mappings = this.getSpeakerMappings(noteId);
      const sourceMapping = mappings.find((m) => m.speaker_id === sourceSpeakerId);
      const targetMapping = mappings.find((m) => m.speaker_id === targetSpeakerId);

      let resolvedProfileId = targetProfileId ?? targetMapping?.profile_id ?? null;
      let resolvedProfile = null;
      const finalName = targetDisplayName || targetMapping?.display_name || null;

      const tx = this.db.transaction(() => {
        if (mergedEmbeddingBuf) {
          this.db
            .prepare(
              "INSERT OR REPLACE INTO note_speaker_embeddings (note_id, speaker_id, embedding, embedding_version) VALUES (?, ?, ?, ?)"
            )
            .run(noteId, targetSpeakerId, mergedEmbeddingBuf, EMBEDDING_VERSION);
        }
        this.db
          .prepare("DELETE FROM note_speaker_embeddings WHERE note_id = ? AND speaker_id = ?")
          .run(noteId, sourceSpeakerId);
        this.removeSpeakerMapping(noteId, sourceSpeakerId);

        // Merging two clusters within a single note must NOT silently merge two
        // distinct global voice profiles across every other note.
        if (finalName) {
          if (!resolvedProfileId && mergedEmbeddingBuf) {
            resolvedProfile = this.upsertSpeakerProfile(finalName, null, mergedEmbeddingBuf, null, {
              allowOutlierOverride: true,
            });
            resolvedProfileId = resolvedProfile.id;
          } else if (resolvedProfileId && normSource && !sourceMapping?.profile_id) {
            resolvedProfile = this.upsertSpeakerProfile(
              finalName,
              null,
              float32ToBuffer(normSource),
              resolvedProfileId,
              { allowOutlierOverride: true }
            );
            resolvedProfileId = resolvedProfile.id;
          }
          this.setSpeakerMapping(noteId, targetSpeakerId, resolvedProfileId, finalName);
        }
      });
      tx();

      return { success: true, profileId: resolvedProfileId, profile: resolvedProfile };
    } catch (error) {
      debugLogger.error("Error merging note speakers", { error: error.message }, "database");
      throw error;
    }
  }

  renameSpeakerProfile(profileId, displayName, email = undefined) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      const trimmedName = typeof displayName === "string" ? displayName.trim() : "";
      if (!trimmedName) throw new Error("Display name is required");
      const profile = this.db.prepare("SELECT * FROM speaker_profiles WHERE id = ?").get(profileId);
      if (!profile) throw new Error(`Speaker profile ${profileId} not found`);

      const normalizedEmail = email !== undefined ? this._normalizeEmail(email) : undefined;
      if (normalizedEmail) {
        const collision = this._findProfileByEmail(normalizedEmail);
        if (collision && collision.id !== profileId) {
          return this.mergeSpeakerProfiles(profile, collision, {
            preferredName: trimmedName,
            preferredEmail: normalizedEmail,
          });
        }
      }

      let updatedNoteIds = [];
      const tx = this.db.transaction(() => {
        if (normalizedEmail !== undefined) {
          this.db
            .prepare(
              "UPDATE speaker_profiles SET display_name = ?, email = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
            )
            .run(trimmedName, normalizedEmail, profileId);
        } else {
          this.db
            .prepare(
              "UPDATE speaker_profiles SET display_name = ?, updated_at = CURRENT_TIMESTAMP WHERE id = ?"
            )
            .run(trimmedName, profileId);
        }
        if (trimmedName !== profile.display_name) {
          updatedNoteIds = this._updateProfileMappingNames(profileId, trimmedName, [
            profile.display_name,
          ]);
        }
      });
      tx();
      this._lastUpdatedProfileNoteIds = updatedNoteIds;

      return this.db.prepare("SELECT * FROM speaker_profiles WHERE id = ?").get(profileId);
    } catch (error) {
      debugLogger.error("Error renaming speaker profile", { error: error.message }, "database");
      throw error;
    }
  }

  deleteSpeakerProfile(profileId) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      let changes = 0;
      const tx = this.db.transaction(() => {
        this.db
          .prepare("UPDATE speaker_mappings SET profile_id = NULL WHERE profile_id = ?")
          .run(profileId);
        const info = this.db.prepare("DELETE FROM speaker_profiles WHERE id = ?").run(profileId);
        changes = info.changes;
      });
      tx();
      return { success: true, deleted: changes > 0 };
    } catch (error) {
      debugLogger.error("Error deleting speaker profile", { error: error.message }, "database");
      throw error;
    }
  }

  getSpeakerProfiles(includeEmbedding = false) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      // Embeddings are only returned for auto-matching, so restrict them to the
      // current feature-extraction version. Legacy-space embeddings would produce
      // meaningless cosine scores; the profile survives (name/email) and is matched
      // again once re-enrolled. The name-only listing keeps every profile.
      const query = includeEmbedding
        ? "SELECT * FROM speaker_profiles WHERE embedding_version = ?"
        : `SELECT id, display_name, email, sample_count, created_at, updated_at
           FROM speaker_profiles`;
      const stmt = this.db.prepare(query);
      return includeEmbedding ? stmt.all(EMBEDDING_VERSION) : stmt.all();
    } catch (error) {
      debugLogger.error("Error getting speaker profiles", { error: error.message }, "database");
      throw error;
    }
  }

  setSpeakerMapping(noteId, speakerId, profileId, displayName) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this.getNote(noteId)) return { success: false, error: "Note not found" };
      this.db
        .prepare(
          "INSERT OR REPLACE INTO speaker_mappings (note_id, speaker_id, profile_id, display_name) VALUES (?, ?, ?, ?)"
        )
        .run(noteId, speakerId, profileId, displayName);
      return { success: true };
    } catch (error) {
      debugLogger.error("Error setting speaker mapping", { error: error.message }, "database");
      throw error;
    }
  }

  remapSpeakers(noteId, changes) {
    // Live and offline clusters share ids. Remove all old keys before writing
    // destinations so swaps and longer cycles survive reconciliation.
    this.db.transaction(() => {
      for (const { previousId, speakerId } of changes) {
        if (previousId !== speakerId) this.removeSpeakerMapping(noteId, previousId);
      }
      for (const { speakerId, profileId, displayName } of changes) {
        this.setSpeakerMapping(noteId, speakerId, profileId, displayName);
      }
    })();
  }

  getSpeakerMappings(noteId) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this.getNote(noteId)) return [];
      return this.db.prepare("SELECT * FROM speaker_mappings WHERE note_id = ?").all(noteId);
    } catch (error) {
      debugLogger.error("Error getting speaker mappings", { error: error.message }, "database");
      throw error;
    }
  }

  saveNoteSpeakerEmbeddings(noteId, embeddings) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this.getNote(noteId)) return { success: false, error: "Note not found" };
      const transaction = this.db.transaction((entries) => {
        const stmt = this.db.prepare(
          "INSERT OR REPLACE INTO note_speaker_embeddings (note_id, speaker_id, embedding, embedding_version) VALUES (?, ?, ?, ?)"
        );
        for (const [speakerId, buffer] of entries) {
          stmt.run(noteId, speakerId, buffer, EMBEDDING_VERSION);
        }
      });
      transaction(Object.entries(embeddings));
      return { success: true };
    } catch (error) {
      debugLogger.error(
        "Error saving note speaker embeddings",
        { error: error.message },
        "database"
      );
      throw error;
    }
  }

  getNoteSpeakerEmbeddings(noteId) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this.getNote(noteId)) return [];
      // Only expose embeddings from the current feature-extraction version; older
      // ones live in an incompatible space and must not seed profiles or matches.
      return this.db
        .prepare(
          "SELECT * FROM note_speaker_embeddings WHERE note_id = ? AND embedding_version = ?"
        )
        .all(noteId, EMBEDDING_VERSION);
    } catch (error) {
      debugLogger.error(
        "Error getting note speaker embeddings",
        { error: error.message },
        "database"
      );
      throw error;
    }
  }

  // just LEFT a team (D6), which SyncService now detaches rather than retracts,
  // when Backup is off; no argument includes ordinary personal Backup rows.

  _markUnsyncedNoteTextAsSet() {
    const hasSyncStatus = this.db
      .prepare("PRAGMA table_info(notes)")
      .all()
      .some((column) => column.name === "sync_status");
    const rows = this.db
      .prepare(
        `SELECT id, content, enhanced_content FROM notes
         ${hasSyncStatus ? "WHERE sync_status IS NOT 'synced'" : ""}`
      )
      .all();
    const mark = this.db.prepare(
      `UPDATE notes SET content_sync_operation = ?, enhanced_content_sync_operation = ?
       WHERE id = ?`
    );
    this.db.transaction(() => {
      for (const row of rows) {
        const content = typedTextOperation(row.content);
        const summary = typedTextOperation(row.enhanced_content);
        if (content || summary) mark.run(content, summary, row.id);
      }
    })();
  }

  // only marked a deleted note or chat as deleted, so one that never synced
  // messages. Rows a pending folder delete holds stay, so a refused folder
  // delete can still restore them, and so do live chats about a removed note.
  _removeNeverSyncedTombstones() {
    const neverSynced = `deleted_at IS NOT NULL AND cloud_id IS NULL AND cloud_create_attempted = 0
      AND id NOT IN (SELECT entity_id FROM optimistic_folder_delete_rows WHERE entity_type = ?)`;
    const notes = `SELECT id FROM notes WHERE ${neverSynced}`;
    this.db.transaction(() => {
      this._deleteSpeakerRowsForNotes(notes, "note");
      this.db.prepare(`DELETE FROM notes WHERE id IN (${notes})`).run("note");
      this._hardDeleteConversationsWhere(neverSynced, ["conversation"]);
    })();
  }

  // updated_at or sync_status. Keys come from that fixed set, never input.

  hardDeleteNote(id, { expected } = {}) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this.getNote(id)) return { success: false, id, error: "Note not found" };
      const result = this.db.transaction(() => {
        if (expected) {
          const current = this.db.prepare("SELECT * FROM notes WHERE id = ?").get(id);
          if (!rowMatchesSnapshot(current, expected, NOTE_PULLED_DELETE_FIELDS)) {
            return { changed: true };
          }
        }
        this._hardDeleteConversationsWhere("note_id = ?", [id], {
          scrubSyncedMessages: true,
        });
        this._deleteSpeakerRowsForNotes("SELECT id FROM notes WHERE id = ?", id);
        return this.db.prepare("DELETE FROM notes WHERE id = ?").run(id);
      })();
      if (result.changed) return { success: false, id, code: "note_changed" };
      return { success: result.changes > 0, id };
    } catch (error) {
      debugLogger.error("Error hard deleting note", { error: error.message }, "database");
      throw error;
    }
  }


  getNotesWithUnmappedSpeakers() {
    try {
      if (!this.db) throw new Error("Database not initialized");
      
      return this.db
        .prepare(
          `SELECT DISTINCT nse.note_id
          FROM note_speaker_embeddings nse
          JOIN notes ON notes.id = nse.note_id
          LEFT JOIN speaker_mappings sm ON nse.note_id = sm.note_id AND nse.speaker_id = sm.speaker_id
          WHERE sm.note_id IS NULL`
        )
        .all()
        .map((row) => row.note_id);
    } catch (error) {
      debugLogger.error(
        "Error getting notes with unmapped speakers",
        { error: error.message },
        "database"
      );
      throw error;
    }
  }

  removeSpeakerMapping(noteId, speakerId) {
    try {
      if (!this.db) throw new Error("Database not initialized");
      if (!this.getNote(noteId)) return { success: false };
      this.db
        .prepare("DELETE FROM speaker_mappings WHERE note_id = ? AND speaker_id = ?")
        .run(noteId, speakerId);
      return { success: true };
    } catch (error) {
      debugLogger.error("Error removing speaker mapping", { error: error.message }, "database");
      throw error;
    }
  }
}

module.exports = DatabaseManager;
