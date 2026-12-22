import { execFile } from "node:child_process";
import path from "node:path";
import { promisify } from "node:util";
import { createEmptyImportBundle } from "../types.js";
import {
  durationToMs,
  isPlausibleSpeakerLabel,
  normalizeDate,
  parseAttendees,
  parseCsv,
  parseJsonText,
  parseTranscriptToSegments,
  stripBom,
} from "../shared/csv.js";
import { deterministicUuid, shortHash } from "../shared/deterministicId.js";
import {
  buildTranscriptNoteRow,
  extractDocxToMarkdown,
  htmlToMarkdown,
  parseClockTimeMs,
  parseMarkdownDocument,
  splitMeetingSummaryAndTranscript,
} from "../shared/markdown.js";
import {
  flattenFolderPath,
  isLikelyDictionaryTerm,
  mergeImportBundles,
  sanitizeDictionaryWords,
  sanitizeSnippets,
} from "../shared/sanitize.js";
import { loadSelectedEntries } from "../shared/zip.js";

const execFileAsync = promisify(execFile);

// ─── 1. Apple Notes (macOS 1-click JXA + .md/.html folder fallback) ─────────

// Localized "Recently Deleted" folder names across macOS system languages.
const RECENTLY_DELETED_FOLDERS = new Set([
  "recently deleted",
  "eliminados recientemente",
  "zuletzt gelöscht",
  "supprimés récemment",
  "eliminati di recente",
  "最近削除した項目",
  "最近删除",
  "最近刪除",
  "apagados recentemente",
  "недавно удаленные",
  "нещодавно видалені",
  "المحذوفة مؤخرًا",
  "المحذوفة مؤخرا",
]);

// Uses JXA batch property access per folder (5 Apple Events per folder instead
// of 5 per note) and strips inline base64 <img> tags inside JXA so photo-heavy
// note libraries never blow past maxBuffer or time out.
const APPLE_NOTES_JXA = `
const Notes = Application("Notes");
const out = [];
for (const folder of Notes.folders()) {
  let folderName = "";
  try { folderName = String(folder.name() || ""); } catch (_) { continue; }
  let ids = [], names = [], bodies = [], dates = [], locked = [];
  try {
    ids = folder.notes.id();
    names = folder.notes.name();
    bodies = folder.notes.body();
    dates = folder.notes.creationDate();
    locked = folder.notes.passwordProtected();
  } catch (_) {
    for (const note of folder.notes()) {
      try {
        if (note.passwordProtected()) continue;
        ids.push(note.id());
        names.push(note.name());
        bodies.push(note.body());
        dates.push(note.creationDate());
        locked.push(false);
      } catch (__) {}
    }
  }
  for (let i = 0; i < ids.length; i++) {
    if (locked[i]) continue;
    const rawBody = String(bodies[i] || "").replace(/<img\\b[^>]*>/gi, "");
    let createdAt = null;
    try {
      if (dates[i] && typeof dates[i].toISOString === "function") {
        createdAt = dates[i].toISOString();
      }
    } catch (_) {}
    out.push({
      id: String(ids[i] || ""),
      title: String(names[i] || ""),
      body: rawBody,
      createdAt,
      folderName
    });
  }
}
JSON.stringify(out);
`;

export function parseAppleNotesRecords(records) {
  const bundle = createEmptyImportBundle("apple-notes", { folderName: "Apple Notes" });
  const seenIds = new Set();

  for (const item of records ?? []) {
    if (!item || typeof item !== "object") continue;
    const rawFolder = String(item.folderName ?? "").trim();
    if (RECENTLY_DELETED_FOLDERS.has(rawFolder.toLowerCase())) continue;

    const rawBody = String(item.body ?? "");
    const { title: htmlTitle, markdown } = htmlToMarkdown(rawBody);
    const content = markdown.trim();
    if (!content) continue;

    const title = String(item.title ?? "").trim() || htmlTitle || "Untitled Note";
    const createdAt = normalizeDate(item.createdAt ?? null);
    const subfolderSegments = rawFolder && rawFolder.toLowerCase() !== "notes" ? [rawFolder] : [];
    const { folderName, subfolderName } = flattenFolderPath(subfolderSegments, "Apple Notes");

    const stableKey =
      (item.id && String(item.id).trim()) ||
      shortHash(`${rawFolder}|${title}|${createdAt ?? ""}|${content.slice(0, 120)}`);
    const clientNoteId = deterministicUuid("openwhispr-apple-notes", stableKey);
    if (seenIds.has(clientNoteId)) continue;
    seenIds.add(clientNoteId);

    bundle.notes.push({
      clientNoteId,
      sourceFile: `apple-notes:${shortHash(stableKey)}`,
      title,
      content,
      noteType: "personal",
      folderName,
      subfolderName,
      transcript: null,
      participants: null,
      createdAt,
    });
  }

  return bundle;
}

export function parseAppleNotesEntries(entries) {
  const bundle = createEmptyImportBundle("apple-notes", { folderName: "Apple Notes" });
  const seenIds = new Set();

  for (const [rel, buf] of entries.entries()) {
    const ext = path.posix.extname(rel).toLowerCase();
    if (![".md", ".markdown", ".html", ".htm", ".txt"].includes(ext)) continue;

    const raw = buf.toString("utf8");
    let title = null;
    let content = "";
    let createdAt = null;

    if (ext === ".html" || ext === ".htm") {
      const converted = htmlToMarkdown(raw);
      title = converted.title;
      content = converted.markdown;
    } else {
      const parsed = parseMarkdownDocument(raw);
      title =
        (typeof parsed.frontmatter.title === "string" && parsed.frontmatter.title.trim()) ||
        parsed.titleFromHeading;
      createdAt = normalizeDate(
        parsed.frontmatter.created ?? parsed.frontmatter.created_at ?? parsed.frontmatter.date
      );
      content = parsed.body;
    }

    if (!content.trim()) continue;
    const fileBase = path.posix.basename(rel, ext).trim();
    const finalTitle = title || fileBase || "Untitled Note";
    const dirSegments = rel.split("/").slice(0, -1).filter(Boolean);
    const { folderName, subfolderName } = flattenFolderPath(dirSegments, "Apple Notes");

    const key = shortHash(`${rel}|${finalTitle}`);
    const clientNoteId = deterministicUuid("openwhispr-apple-notes", key);
    if (seenIds.has(clientNoteId)) continue;
    seenIds.add(clientNoteId);

    bundle.notes.push({
      clientNoteId,
      sourceFile: `apple-notes:${key}`,
      title: finalTitle,
      content: content.trim(),
      noteType: "personal",
      folderName,
      subfolderName,
      transcript: null,
      participants: null,
      createdAt,
    });
  }

  return bundle;
}

export async function importAppleNotesDirect() {
  if (process.platform !== "darwin") {
    throw Object.assign(new Error("Apple Notes direct import is macOS-only"), {
      code: "EACCES",
    });
  }
  try {
    const { stdout } = await execFileAsync(
      "osascript",
      ["-l", "JavaScript", "-e", APPLE_NOTES_JXA],
      { maxBuffer: 50 * 1024 * 1024, timeout: 60_000 }
    );
    const records = parseJsonText(stdout.trim() || "[]");
    return parseAppleNotesRecords(records);
  } catch (error) {
    const msg = String(error?.stderr || error?.message || "");
    if (
      msg.includes("-1743") ||
      msg.includes("-1744") ||
      /not authorized|user canceled/i.test(msg) ||
      error?.killed === true
    ) {
      throw Object.assign(new Error("Apple Notes direct access unavailable"), {
        code: "EACCES",
      });
    }
    throw error;
  }
}

export async function importAppleNotesPaths(selectedPaths) {
  const { entries, warnings } = await loadSelectedEntries(selectedPaths, {
    filter: (rel) => /\.(md|markdown|html|htm|txt)$/i.test(rel),
  });
  const bundle = parseAppleNotesEntries(entries);
  bundle.warnings.push(...warnings);
  return bundle;
}

// ─── 2. Aqua Voice (CLI auto-import + JSON/CSV files) ───────────────────────

export function parseAquaVoiceText(fileName, text) {
  const bundle = createEmptyImportBundle("aqua-voice", { folderName: "Aqua Voice" });
  const ext = path.extname(fileName).toLowerCase();
  const rawWords = [];
  const rawSnippets = [];

  if (ext === ".csv") {
    const { rows, warnings } = parseCsv(text);
    bundle.warnings.push(...warnings);
    if (rows.length === 0) return bundle;
    const h0 = (rows[0][0] ?? "").trim().toLowerCase();
    const startRow = ["word", "from", "trigger", "term", "phrase"].includes(h0) ? 1 : 0;
    for (let i = startRow; i < rows.length; i += 1) {
      const col0 = (rows[i][0] ?? "").trim();
      const col1 = (rows[i][1] ?? "").trim();
      if (col0 && col1) {
        rawSnippets.push({ trigger: col0, replacement: col1 });
        if (isLikelyDictionaryTerm(col1)) rawWords.push(col1);
      } else if (col0) {
        rawWords.push(col0);
      }
    }
    bundle.dictionary = sanitizeDictionaryWords(rawWords).words;
    bundle.snippets = sanitizeSnippets(rawSnippets).snippets;
    return bundle;
  }

  if (ext === ".txt") {
    for (const line of stripBom(text).split(/\r?\n/)) {
      const trimmed = line.trim();
      if (trimmed && !trimmed.startsWith("#")) rawWords.push(trimmed);
    }
    bundle.dictionary = sanitizeDictionaryWords(rawWords).words;
    return bundle;
  }

  let parsed;
  try {
    parsed = parseJsonText(text);
  } catch {
    throw Object.assign(new Error("Invalid JSON file"), { code: "INVALID_JSON" });
  }

  const seenTx = new Set();
  const processArray = (arr) => {
    for (const item of arr) {
      if (typeof item === "string") {
        rawWords.push(item);
        continue;
      }
      if (!item || typeof item !== "object") continue;

      const snippetTrigger =
        item.from ?? item.trigger ?? item.spoken ?? item.find ?? item.original ?? item.shortcut;
      const snippetReplacement =
        item.to ?? item.replacement ?? item.written ?? item.replace ?? item.expansion;
      if (snippetTrigger !== undefined && snippetReplacement !== undefined) {
        const trigger = String(snippetTrigger ?? "").trim();
        const replacement = String(snippetReplacement ?? "").trim();
        if (trigger && replacement) rawSnippets.push({ trigger, replacement });
        continue;
      }
      if (item.word !== undefined || item.term !== undefined) {
        rawWords.push(item.word ?? item.term);
        continue;
      }
      if (
        item.text !== undefined ||
        item.formatted_text !== undefined ||
        item.transcript !== undefined
      ) {
        const cleaned = String(item.formatted_text ?? item.text ?? item.transcript ?? "").trim();
        const raw = String(item.raw_text ?? item.rawText ?? "").trim();
        if (!cleaned) continue;
        const timestamp = normalizeDate(
          item.timestamp ?? item.created_at ?? item.createdAt ?? null
        );
        const itemId = String(item.id ?? "").trim();
        const key = itemId || shortHash(`${timestamp ?? ""}|${cleaned}`);
        const clientTranscriptionId = deterministicUuid("openwhispr-aqua-voice-tx", key);
        if (seenTx.has(clientTranscriptionId)) continue;
        seenTx.add(clientTranscriptionId);

        const audioDurationMs =
          item.duration_ms != null || item.durationMs != null
            ? durationToMs(item.duration_ms ?? item.durationMs, "ms")
            : durationToMs(item.duration);

        bundle.transcriptions.push({
          clientTranscriptionId,
          text: cleaned,
          rawText: raw && raw !== cleaned ? raw : null,
          audioDurationMs,
          provider: "import:aqua-voice",
          model: item.model ? String(item.model) : null,
          timestamp,
        });
      }
    }
  };

  if (Array.isArray(parsed)) {
    processArray(parsed);
  } else if (parsed && typeof parsed === "object") {
    const hasKnownArray =
      Array.isArray(parsed.dictionary) ||
      Array.isArray(parsed.words) ||
      Array.isArray(parsed.replacements) ||
      Array.isArray(parsed.snippets) ||
      Array.isArray(parsed.history) ||
      Array.isArray(parsed.items);

    if (hasKnownArray) {
      if (Array.isArray(parsed.dictionary)) processArray(parsed.dictionary);
      if (Array.isArray(parsed.words)) processArray(parsed.words);
      if (Array.isArray(parsed.replacements)) processArray(parsed.replacements);
      if (Array.isArray(parsed.snippets)) processArray(parsed.snippets);
      if (Array.isArray(parsed.history)) processArray(parsed.history);
      if (Array.isArray(parsed.items)) processArray(parsed.items);
    } else {
      for (const [trigger, replacement] of Object.entries(parsed)) {
        if (typeof replacement === "string" && trigger.trim() && replacement.trim()) {
          rawSnippets.push({ trigger, replacement });
        }
      }
    }
  }

  bundle.dictionary = sanitizeDictionaryWords(rawWords).words;
  bundle.snippets = sanitizeSnippets(rawSnippets).snippets;
  return bundle;
}

export async function importAquaVoiceCli(cliPath) {
  const bundles = [];
  const commandGroups = [
    [
      ["dict", "export", "--format", "json"],
      ["dict", "export"],
    ],
    [
      ["replacements", "export", "--format", "json"],
      ["replacements", "export"],
    ],
    [["history", "list", "--json"]],
  ];

  for (const variants of commandGroups) {
    for (const args of variants) {
      try {
        const { stdout } = await execFileAsync(cliPath, args, {
          maxBuffer: 25 * 1024 * 1024,
          timeout: 10_000,
        });
        const trimmed = stdout.trim();
        if (!trimmed) continue;
        const looksJson = trimmed.startsWith("{") || trimmed.startsWith("[");
        const pseudoName = looksJson
          ? `${args[0]}.json`
          : trimmed.includes(",")
            ? `${args[0]}.csv`
            : `${args[0]}.txt`;
        bundles.push(parseAquaVoiceText(pseudoName, trimmed));
        break;
      } catch {
        // Try next flag variant or skip unauthenticated/unsupported subcommand cleanly.
      }
    }
  }

  if (bundles.length === 0) {
    throw Object.assign(new Error("Aqua CLI returned no data"), { code: "EACCES" });
  }
  return mergeImportBundles("aqua-voice", bundles, "Aqua Voice");
}

export async function importAquaVoicePaths(selectedPaths) {
  const { entries, warnings } = await loadSelectedEntries(selectedPaths, {
    filter: (rel) => /\.(json|csv|txt)$/i.test(rel),
  });
  const bundles = [];
  for (const [rel, buf] of entries.entries()) {
    bundles.push(parseAquaVoiceText(path.posix.basename(rel), buf.toString("utf8")));
  }
  const merged = mergeImportBundles("aqua-voice", bundles, "Aqua Voice");
  merged.warnings.push(...warnings);
  return merged;
}

// ─── 3. Fireflies.ai (JSON, MD, DOCX, CSV, SRT, ZIP) ────────────────────────

function firefliesSentenceTimeMs(raw) {
  if (raw == null || raw === "") return null;
  if (typeof raw === "string" && raw.includes(":")) {
    return parseClockTimeMs(raw);
  }
  const num = Number(raw);
  if (!Number.isFinite(num) || num < 0) return null;
  return num > 28_800 ? Math.round(num) : Math.round(num * 1000);
}

function formatActionItem(item) {
  if (typeof item === "string") return item.trim();
  if (item && typeof item === "object") {
    return String(item.text ?? item.content ?? item.description ?? item.task ?? "").trim();
  }
  return "";
}

function formatFirefliesSummary(meeting) {
  const summary = meeting?.summary;
  if (typeof summary === "string" && summary.trim()) return summary.trim();
  if (!summary || typeof summary !== "object") return "";

  const sections = [];
  const overview = String(summary.overview ?? summary.short_summary ?? "").trim();
  if (overview) sections.push(`## Summary\n\n${overview}`);

  const rawBullets = summary.shorthand_bullet ?? summary.bullet_gist;
  const bullets = Array.isArray(rawBullets)
    ? rawBullets
        .map((b) => String(b ?? "").trim())
        .filter(Boolean)
        .map((b) => (b.startsWith("-") ? b : `- ${b}`))
        .join("\n")
    : String(rawBullets ?? "").trim();
  if (bullets && bullets !== overview) sections.push(`## Key Points\n\n${bullets}`);

  const actionItems = Array.isArray(summary.action_items)
    ? summary.action_items
        .map(formatActionItem)
        .filter(Boolean)
        .map((a) => `- ${a}`)
        .join("\n")
    : String(summary.action_items ?? "").trim();
  if (actionItems) sections.push(`## Action Items\n\n${actionItems}`);

  if (Array.isArray(summary.keywords) && summary.keywords.length > 0) {
    sections.push(`**Keywords:** ${summary.keywords.join(", ")}`);
  }
  return sections.join("\n\n").trim();
}

function parseFirefliesMeetingObject(meeting, fallbackTitle, seenIds) {
  if (!meeting || typeof meeting !== "object") return null;
  const title = String(
    meeting.title ?? meeting.name ?? fallbackTitle ?? "Fireflies Meeting"
  ).trim();
  const createdAt = normalizeDate(
    meeting.dateString ?? meeting.date ?? meeting.created_at ?? meeting.createdAt ?? null
  );
  const anchorMs = createdAt ? Date.parse(`${createdAt.replace(" ", "T")}Z`) : Date.now();

  let segments = [];
  if (Array.isArray(meeting.sentences) && meeting.sentences.length > 0) {
    segments = meeting.sentences
      .filter((s) => s && typeof s.text === "string" && s.text.trim())
      .map((s, idx) => {
        const startMs = firefliesSentenceTimeMs(s.start_time ?? s.startTime);
        const endMs = firefliesSentenceTimeMs(s.end_time ?? s.endTime);
        const speakerName = String(s.speaker_name ?? s.speakerName ?? "").trim();
        return {
          text: s.text.trim(),
          source: "system",
          timestamp: anchorMs + (startMs ?? idx),
          ...(endMs != null && startMs != null && endMs > startMs
            ? { endTimestamp: anchorMs + endMs }
            : {}),
          ...(idx === 0 && startMs != null && startMs > 0
            ? { recordingStartTimestamp: anchorMs }
            : {}),
          ...(speakerName ? { speakerName, speakerLocked: true, speakerLockSource: "user" } : {}),
        };
      });
  } else if (typeof meeting.transcript === "string" && meeting.transcript.trim()) {
    segments = parseTranscriptToSegments(meeting.transcript, anchorMs);
  }

  const summaryMd = formatFirefliesSummary(meeting);
  const fallbackBody = segments
    .map((s) => (s.speakerName ? `**${s.speakerName}:** ${s.text}` : s.text))
    .join("\n\n");
  const content = summaryMd || fallbackBody;
  if (!content) return null;

  let participants = [];
  if (Array.isArray(meeting.meeting_attendees)) {
    participants = meeting.meeting_attendees
      .filter((a) => a && typeof a.email === "string" && a.email.includes("@"))
      .map((a) => ({
        displayName: String(a.displayName ?? a.name ?? a.email).trim(),
        email: a.email.trim(),
      }));
  }
  if (participants.length === 0 && meeting.participants) {
    if (Array.isArray(meeting.participants)) {
      const normalized = meeting.participants
        .map((p) => {
          if (typeof p === "string") return p;
          if (p && typeof p === "object") {
            const name = String(p.displayName ?? p.name ?? "").trim();
            const email = String(p.email ?? "").trim();
            return name && email ? `${name} <${email}>` : email || name;
          }
          return "";
        })
        .filter(Boolean);
      participants = parseAttendees(normalized.join(","));
    } else {
      participants = parseAttendees(meeting.participants);
    }
  }

  const meetingId = String(meeting.id ?? "").trim();
  const key = meetingId || shortHash(`${title}|${createdAt ?? ""}|${content.slice(0, 120)}`);
  const clientNoteId = deterministicUuid("openwhispr-fireflies", key);
  if (seenIds.has(clientNoteId)) return null;
  seenIds.add(clientNoteId);

  return {
    clientNoteId,
    sourceFile: `fireflies:${key}`,
    title,
    content,
    noteType: "meeting",
    folderName: "Fireflies",
    subfolderName: null,
    transcript: segments.length > 0 ? JSON.stringify(segments) : null,
    participants: participants.length > 0 ? JSON.stringify(participants) : null,
    createdAt,
  };
}

export async function parseFirefliesEntries(entries) {
  const bundle = createEmptyImportBundle("fireflies", { folderName: "Fireflies" });
  const seenIds = new Set();

  for (const [rel, buf] of entries.entries()) {
    const ext = path.posix.extname(rel).toLowerCase();
    const fileBase = path.posix.basename(rel, ext).trim();

    if (ext === ".json") {
      let parsed;
      try {
        parsed = parseJsonText(buf.toString("utf8"));
      } catch {
        bundle.warnings.push({ code: "INVALID_JSON", detail: rel });
        continue;
      }
      const list = Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.transcripts)
          ? parsed.transcripts
          : Array.isArray(parsed?.meetings)
            ? parsed.meetings
            : Array.isArray(parsed?.data?.transcripts)
              ? parsed.data.transcripts
              : parsed?.data?.transcript
                ? [parsed.data.transcript]
                : [parsed];

      for (const meeting of list) {
        const note = parseFirefliesMeetingObject(meeting, fileBase, seenIds);
        if (note) bundle.notes.push(note);
      }
    } else if (ext === ".csv") {
      const { rows } = parseCsv(buf.toString("utf8"));
      if (rows.length < 2) continue;
      const headers = rows[0].map((h) =>
        h
          .trim()
          .toLowerCase()
          .replace(/[^a-z0-9]/g, "")
      );
      const titleIdx = headers.findIndex((h) =>
        ["title", "meeting", "meetingtitle", "name"].includes(h)
      );
      const summaryIdx = headers.findIndex((h) => ["summary", "overview", "notes"].includes(h));
      const dateIdx = headers.findIndex((h) =>
        ["date", "datestring", "createdat", "created"].includes(h)
      );
      const speakerIdx = headers.findIndex((h) => ["speaker", "speakername"].includes(h));
      const textIdx = headers.findIndex((h) => ["text", "sentence", "transcript"].includes(h));
      const startIdx = headers.findIndex((h) => ["starttime", "start", "timestamp"].includes(h));

      // Multi-meeting summary/transcript CSV (one meeting per row) vs single-meeting sentence CSV.
      if (titleIdx >= 0 && speakerIdx === -1 && (summaryIdx >= 0 || textIdx >= 0)) {
        for (let i = 1; i < rows.length; i += 1) {
          const row = rows[i];
          const note = parseFirefliesMeetingObject(
            {
              title: (row[titleIdx] ?? "").trim() || `${fileBase} (${i})`,
              date: dateIdx >= 0 ? row[dateIdx] : null,
              summary: summaryIdx >= 0 ? row[summaryIdx] : "",
              transcript: textIdx >= 0 ? row[textIdx] : "",
            },
            fileBase,
            seenIds
          );
          if (note) bundle.notes.push(note);
        }
      } else if (textIdx >= 0) {
        const anchorMs = Date.now();
        const segments = [];
        for (let i = 1; i < rows.length; i += 1) {
          const text = (rows[i][textIdx] ?? "").trim();
          if (!text) continue;
          const speakerName = speakerIdx >= 0 ? (rows[i][speakerIdx] ?? "").trim() : "";
          const startMs = startIdx >= 0 ? firefliesSentenceTimeMs(rows[i][startIdx]) : null;
          segments.push({
            text,
            source: "system",
            timestamp: anchorMs + (startMs ?? i),
            ...(speakerName ? { speakerName, speakerLocked: true, speakerLockSource: "user" } : {}),
          });
        }
        if (segments.length > 0) {
          const content = segments
            .map((s) => (s.speakerName ? `**${s.speakerName}:** ${s.text}` : s.text))
            .join("\n\n");
          const key = shortHash(`${rel}|${content.slice(0, 120)}`);
          const clientNoteId = deterministicUuid("openwhispr-fireflies", key);
          if (!seenIds.has(clientNoteId)) {
            seenIds.add(clientNoteId);
            bundle.notes.push({
              clientNoteId,
              sourceFile: `fireflies:${key}`,
              title: fileBase || "Fireflies Meeting",
              content,
              noteType: "meeting",
              folderName: "Fireflies",
              subfolderName: null,
              transcript: JSON.stringify(segments),
              participants: null,
              createdAt: null,
            });
          }
        }
      }
    } else if (ext === ".srt" || ext === ".vtt") {
      const note = buildTranscriptNoteRow({
        sourceId: "fireflies",
        folderName: "Fireflies",
        fileName: path.posix.basename(rel),
        sourceKey: rel,
        rawText: buf.toString("utf8"),
      });
      if (note && !seenIds.has(note.clientNoteId)) {
        seenIds.add(note.clientNoteId);
        bundle.notes.push(note);
      }
    } else if (ext === ".docx" || ext === ".md" || ext === ".markdown") {
      let markdown = "";
      let title = fileBase;
      let createdAt = null;
      try {
        if (ext === ".docx") {
          markdown = await extractDocxToMarkdown(buf);
        } else {
          const parsed = parseMarkdownDocument(buf.toString("utf8"));
          title =
            (typeof parsed.frontmatter.title === "string" && parsed.frontmatter.title.trim()) ||
            parsed.titleFromHeading ||
            fileBase;
          createdAt = normalizeDate(
            parsed.frontmatter.date ?? parsed.frontmatter.created ?? parsed.frontmatter.created_at
          );
          markdown = parsed.body;
        }
      } catch {
        bundle.warnings.push({ code: "DOC_PARSE_FAILED", detail: rel });
        continue;
      }
      if (!markdown.trim()) continue;
      const anchorMs = createdAt ? Date.parse(`${createdAt.replace(" ", "T")}Z`) : 0;
      const { content, transcriptSegments } = splitMeetingSummaryAndTranscript(markdown, anchorMs);
      const key = shortHash(`${rel}|${title}`);
      const clientNoteId = deterministicUuid("openwhispr-fireflies", key);
      if (!seenIds.has(clientNoteId)) {
        seenIds.add(clientNoteId);
        bundle.notes.push({
          clientNoteId,
          sourceFile: `fireflies:${key}`,
          title: title || "Fireflies Meeting",
          content,
          noteType: "meeting",
          folderName: "Fireflies",
          subfolderName: null,
          transcript: transcriptSegments.length > 0 ? JSON.stringify(transcriptSegments) : null,
          participants: null,
          createdAt,
        });
      }
    }
  }

  return bundle;
}

export async function importFirefliesPaths(selectedPaths) {
  const { entries, warnings } = await loadSelectedEntries(selectedPaths, {
    filter: (rel) => /\.(json|md|markdown|docx|csv|srt|vtt)$/i.test(rel),
  });
  const bundle = await parseFirefliesEntries(entries);
  bundle.warnings.push(...warnings);
  return bundle;
}

// ─── 4. Otter.ai (TXT speaker+timestamp, DOCX, MD, SRT, VTT, ZIP) ───────────

// Matches "Speaker Name  0:05" (canonical 2+ spaces/tab) and single-space "Speaker Name 0:05".
const OTTER_SPEAKER_HEADER_RE = /^([^\n\r]{1,60}?)([ \t]+)(\d{1,2}:\d{2}(?::\d{2})?)$/;
const OTTER_FOOTER_RE = /^\s*Transcribed by https?:\/\/otter\.ai\s*$/gim;

function matchOtterSpeakerHeader(trimmed) {
  const match = trimmed.match(OTTER_SPEAKER_HEADER_RE);
  if (!match) return null;
  const speakerName = match[1].trim();
  if (!isPlausibleSpeakerLabel(speakerName)) return null;
  // Avoid matching prose or headings ending in a clock time like "Meeting starts at 10:00" or "Kickoff call 10:00".
  if (
    /\b(?:at|by|until|from|to|around|before|after|call|meeting|session|standup|sync)$/i.test(
      speakerName
    )
  ) {
    return null;
  }
  const offsetMs = parseClockTimeMs(match[3]);
  if (offsetMs === null) return null;
  return { speakerName, offsetMs };
}

/**
 * Parse Otter.ai `.txt` transcript exports with `"Speaker Name  MM:SS"` turn
 * headers into timestamped, speaker-locked segments while preserving any
 * pre-transcript SUMMARY / KEYWORDS / ACTION ITEMS blocks as note content.
 */
export function parseOtterTxt(rawText, anchorMs = Date.now()) {
  const cleaned = stripBom(rawText).replace(OTTER_FOOTER_RE, "").replace(/\r\n?/g, "\n").trim();
  if (!cleaned) return { content: "", segments: [] };

  const lines = cleaned.split("\n");
  const preambleLines = [];
  const segments = [];
  let current = null;

  const flush = () => {
    if (!current) return;
    const text = current.lines.join("\n").trim();
    if (text) {
      segments.push({
        text,
        source: "system",
        timestamp: anchorMs + current.offsetMs,
        ...(segments.length === 0 && current.offsetMs > 0
          ? { recordingStartTimestamp: anchorMs }
          : {}),
        speakerName: current.speakerName,
        speakerLocked: true,
        speakerLockSource: "user",
      });
    }
    current = null;
  };

  for (const rawLine of lines) {
    const trimmed = rawLine.trim();
    const header = matchOtterSpeakerHeader(trimmed);
    if (header) {
      flush();
      current = {
        speakerName: header.speakerName,
        offsetMs: header.offsetMs,
        lines: [],
      };
    } else if (current) {
      if (trimmed) current.lines.push(trimmed);
    } else if (trimmed) {
      preambleLines.push(trimmed);
    }
  }
  flush();

  if (segments.length > 0) {
    const preamble = preambleLines.join("\n").trim();
    const formattedTranscript = segments.map((s) => `**${s.speakerName}:** ${s.text}`).join("\n\n");
    return {
      content: preamble || formattedTranscript,
      segments,
    };
  }

  const fallbackSegments = parseTranscriptToSegments(cleaned, anchorMs);
  return { content: cleaned, segments: fallbackSegments };
}

export async function parseOtterEntries(entries) {
  const bundle = createEmptyImportBundle("otter", { folderName: "Otter" });
  const seenIds = new Set();

  for (const [rel, buf] of entries.entries()) {
    const ext = path.posix.extname(rel).toLowerCase();
    if (![".txt", ".docx", ".srt", ".vtt", ".md", ".markdown"].includes(ext)) continue;

    const fileBase = path.posix
      .basename(rel, ext)
      .replace(/_otter_ai$/i, "")
      .trim();
    let title = fileBase || "Otter Meeting";
    let createdAt = null;
    let content = "";
    let segments = [];

    if (ext === ".srt" || ext === ".vtt") {
      const note = buildTranscriptNoteRow({
        sourceId: "otter",
        folderName: "Otter",
        fileName: `${title}${ext}`,
        sourceKey: rel,
        rawText: buf.toString("utf8"),
      });
      if (note && !seenIds.has(note.clientNoteId)) {
        seenIds.add(note.clientNoteId);
        bundle.notes.push(note);
      }
      continue;
    }

    try {
      if (ext === ".docx") {
        const md = await extractDocxToMarkdown(buf);
        const parsed = parseOtterTxt(md, Date.now());
        content = parsed.content;
        segments = parsed.segments;
      } else if (ext === ".md" || ext === ".markdown") {
        const doc = parseMarkdownDocument(buf.toString("utf8"));
        title =
          (typeof doc.frontmatter.title === "string" && doc.frontmatter.title.trim()) ||
          doc.titleFromHeading ||
          title;
        createdAt = normalizeDate(
          doc.frontmatter.date ?? doc.frontmatter.created ?? doc.frontmatter.created_at
        );
        const anchorMs = createdAt ? Date.parse(`${createdAt.replace(" ", "T")}Z`) : Date.now();
        const split = splitMeetingSummaryAndTranscript(doc.body, anchorMs);
        if (split.transcriptSegments.length > 0) {
          content = split.content;
          segments = split.transcriptSegments;
        } else {
          const parsed = parseOtterTxt(doc.body, anchorMs);
          content = parsed.content;
          segments = parsed.segments;
        }
      } else {
        const parsed = parseOtterTxt(buf.toString("utf8"), Date.now());
        content = parsed.content;
        segments = parsed.segments;
      }
    } catch {
      bundle.warnings.push({ code: "DOC_PARSE_FAILED", detail: rel });
      continue;
    }

    if (!content.trim()) continue;
    const key = shortHash(`${rel}|${title}|${content.slice(0, 120)}`);
    const clientNoteId = deterministicUuid("openwhispr-otter", key);
    if (seenIds.has(clientNoteId)) continue;
    seenIds.add(clientNoteId);

    bundle.notes.push({
      clientNoteId,
      sourceFile: `otter:${key}`,
      title,
      content,
      noteType: "meeting",
      folderName: "Otter",
      subfolderName: null,
      transcript: segments.length > 0 ? JSON.stringify(segments) : null,
      participants: null,
      createdAt,
    });
  }

  return bundle;
}

export async function importOtterPaths(selectedPaths) {
  const { entries, warnings } = await loadSelectedEntries(selectedPaths, {
    filter: (rel) => /\.(txt|docx|srt|vtt|md|markdown)$/i.test(rel),
  });
  const bundle = await parseOtterEntries(entries);
  bundle.warnings.push(...warnings);
  return bundle;
}
