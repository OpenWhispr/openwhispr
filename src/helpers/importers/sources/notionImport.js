import path from "node:path";
import { createEmptyImportBundle } from "../types.js";
import { normalizeDate, parseAttendees, parseCsv } from "../shared/csv.js";
import { deterministicUuid, shortHash } from "../shared/deterministicId.js";
import { parseMarkdownDocument, splitMeetingSummaryAndTranscript } from "../shared/markdown.js";
import { flattenFolderPath } from "../shared/sanitize.js";
import { loadSelectedEntries } from "../shared/zip.js";

// Notion appends a space + 32-hex-char page/database ID to exported files and folders.
const NOTION_ID_SUFFIX_RE = /\s+([0-9a-f]{32})$/i;
const NOTION_MD_LINK_ID_RE = /%20[0-9a-f]{32}(\.md)?/gi;
const NOTION_WRAPPER_SEGMENT_RE = /^Export(?:Block)?-[a-z0-9-]+$/i;

/**
 * Strip Notion's trailing 32-hex-char ID from a filename or folder segment,
 * returning both the clean display name and the extracted ID (if present).
 */
export function stripNotionId(rawSegment) {
  const withoutExt = String(rawSegment ?? "")
    .replace(/\.(md|markdown|csv)$/i, "")
    .replace(/_all$/i, "");
  const match = withoutExt.match(NOTION_ID_SUFFIX_RE);
  if (!match) {
    return { cleanName: withoutExt.trim(), notionId: null };
  }
  return {
    cleanName: withoutExt.slice(0, match.index).trim(),
    notionId: match[1].toLowerCase(),
  };
}

function cleanNotionMarkdown(body) {
  return String(body ?? "")
    .replace(NOTION_MD_LINK_ID_RE, "$1")
    .trim();
}

const normalizeKey = (value) =>
  String(value ?? "")
    .toLowerCase()
    .replace(/[^a-z0-9]/g, "");

/**
 * Index Notion database `.csv` rows keyed strictly by `<dbDir>|<dbFolderName>|<title>`
 * so sibling `.md` page bodies inherit database Date and Attendees without ever
 * leaking metadata across unrelated pages in other folders.
 */
function buildDatabaseCsvMetadata(entries) {
  const index = new Map();

  for (const [rel, buf] of entries.entries()) {
    const lower = rel.toLowerCase();
    if (!lower.endsWith(".csv")) continue;
    // Prefer "_all.csv" (unfiltered full database rows/properties) over the default view CSV.
    if (!lower.endsWith("_all.csv")) {
      const fullCsv = rel.replace(/\.csv$/i, "_all.csv");
      if (entries.has(fullCsv)) continue;
    }

    const { rows } = parseCsv(buf.toString("utf8"));
    if (rows.length < 2) continue;

    const headers = rows[0].map(normalizeKey);
    const titleIdx = headers.findIndex((h) =>
      ["name", "title", "meeting", "meetingname", "page", "document"].includes(h)
    );
    if (titleIdx === -1) continue;

    const dateIdx = headers.findIndex((h) =>
      ["date", "created", "createdtime", "createdat", "meetingdate", "eventtime"].includes(h)
    );
    const attendeeIdx = headers.findIndex((h) =>
      ["attendees", "participants", "people", "guests", "owner", "assignee"].includes(h)
    );

    const dbDir = path.posix.dirname(rel);
    const dbBase = stripNotionId(path.posix.basename(rel)).cleanName.toLowerCase();

    for (let i = 1; i < rows.length; i += 1) {
      const row = rows[i];
      const rawTitle = (row[titleIdx] ?? "").trim();
      if (!rawTitle) continue;

      const createdAt = dateIdx >= 0 ? normalizeDate(row[dateIdx]) : null;
      const attendees = attendeeIdx >= 0 ? parseAttendees(row[attendeeIdx]) : [];
      if (!createdAt && attendees.length === 0) continue;

      const key = `${dbDir}|${dbBase}|${rawTitle.toLowerCase()}`;
      if (!index.has(key)) {
        index.set(key, { createdAt, attendees });
      }
    }
  }

  return index;
}

function lookupDatabaseMetadata(csvMeta, relPath, cleanTitle) {
  const parts = relPath.split("/");
  if (parts.length < 2) return null;
  const parentName = stripNotionId(parts[parts.length - 2]).cleanName.toLowerCase();
  const grandParentDir = parts.length >= 3 ? parts.slice(0, -2).join("/") : ".";
  return csvMeta.get(`${grandParentDir}|${parentName}|${cleanTitle.toLowerCase()}`) ?? null;
}

function stripExportWrappers(segments, stripSingleRoot) {
  let effective = stripSingleRoot ? segments.slice(1) : [...segments];
  while (effective.length > 1 && NOTION_WRAPPER_SEGMENT_RE.test(effective[0])) {
    effective = effective.slice(1);
  }
  return effective;
}

/**
 * Parse a Notion Markdown & CSV export (from a ZIP or unzipped directory) into
 * an `ImportBundle`. Pure module (no fs).
 */
export function parseNotionEntries(entries) {
  const bundle = createEmptyImportBundle("notion", { folderName: "Notion" });
  const csvMeta = buildDatabaseCsvMetadata(entries);
  const seenIds = new Set();

  const allPaths = [...entries.keys()];
  const firstSegments = new Set(allPaths.map((p) => p.split("/")[0]));
  const singleRoot = firstSegments.size === 1 ? [...firstSegments][0] : "";
  const hasWrapperRoot =
    firstSegments.size === 1 &&
    allPaths.every((p) => p.includes("/")) &&
    (NOTION_WRAPPER_SEGMENT_RE.test(singleRoot) || NOTION_ID_SUFFIX_RE.test(singleRoot));

  for (const [rel, buf] of entries.entries()) {
    if (!/\.(md|markdown)$/i.test(rel)) continue;

    const rawText = buf.toString("utf8");
    const { frontmatter, titleFromHeading, body } = parseMarkdownDocument(rawText);
    const cleanedBody = cleanNotionMarkdown(body);
    if (!cleanedBody) continue;

    const effectiveSegments = stripExportWrappers(rel.split("/"), hasWrapperRoot);
    const fileName = effectiveSegments[effectiveSegments.length - 1];
    const dirSegments = effectiveSegments
      .slice(0, -1)
      .map((seg) => stripNotionId(seg).cleanName)
      .filter(Boolean);

    const { cleanName, notionId } = stripNotionId(fileName);
    const title =
      (typeof frontmatter.title === "string" && frontmatter.title.trim()) ||
      titleFromHeading ||
      cleanName ||
      "Untitled";

    const dbMeta =
      lookupDatabaseMetadata(csvMeta, rel, title) ||
      (cleanName && cleanName.toLowerCase() !== title.toLowerCase()
        ? lookupDatabaseMetadata(csvMeta, rel, cleanName)
        : null);
    const createdAt =
      normalizeDate(
        frontmatter.created ??
          frontmatter.created_at ??
          frontmatter.date ??
          dbMeta?.createdAt ??
          null
      ) ?? null;

    const anchorMs = createdAt ? Date.parse(`${createdAt.replace(" ", "T")}Z`) : 0;
    const { isMeeting, content, transcriptSegments } = splitMeetingSummaryAndTranscript(
      cleanedBody,
      anchorMs
    );
    const { folderName, subfolderName } = flattenFolderPath(dirSegments, "Notion");

    const stableKey = notionId || shortHash(`${effectiveSegments.join("/")}|${title}`);
    const clientNoteId = deterministicUuid("openwhispr-notion", stableKey);
    if (seenIds.has(clientNoteId)) continue;
    seenIds.add(clientNoteId);

    bundle.notes.push({
      clientNoteId,
      sourceFile: `notion:${stableKey}`,
      title,
      content,
      noteType: isMeeting ? "meeting" : "personal",
      folderName,
      subfolderName,
      transcript: transcriptSegments.length > 0 ? JSON.stringify(transcriptSegments) : null,
      participants: dbMeta && dbMeta.attendees.length > 0 ? JSON.stringify(dbMeta.attendees) : null,
      createdAt,
    });
  }

  return bundle;
}

export async function importNotionPaths(selectedPaths) {
  const { entries, warnings } = await loadSelectedEntries(selectedPaths, {
    expandNestedZips: true,
    filter: (rel) => /\.(md|markdown|csv)$/i.test(rel),
  });
  const bundle = parseNotionEntries(entries);
  bundle.warnings.push(...warnings);
  return bundle;
}
