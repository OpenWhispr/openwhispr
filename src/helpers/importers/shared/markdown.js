import { load as loadYaml } from "js-yaml";
import { isPlausibleSpeakerLabel, parseTranscriptToSegments, stripBom } from "./csv.js";
import { deterministicUuid, shortHash } from "./deterministicId.js";
import { HTML_ENTITIES } from "./htmlEntities.js";
import { readZipEntries } from "./zip.js";

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;
const H1_RE = /^\s*#\s+(.+?)\s*$/m;

// Names accepted in any case. All others are case-sensitive: `&Eacute;` is not `&eacute;`.
const ANY_CASE_ENTITY_RE =
  /^(?:amp|lt|gt|quot|apos|nbsp|rsquo|lsquo|rdquo|ldquo|mdash|ndash|hellip)$/i;

export function decodeHtmlEntities(value) {
  return String(value ?? "").replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]*);/gi, (_m, ref) => {
    if (ref[0] !== "#") {
      const name = ANY_CASE_ENTITY_RE.test(ref) ? ref.toLowerCase() : ref;
      return HTML_ENTITIES.get(name) ?? _m;
    }
    const code =
      ref[1] === "x" || ref[1] === "X" ? parseInt(ref.slice(2), 16) : parseInt(ref.slice(1), 10);
    // Reject NUL, lone surrogates, and out-of-range code points.
    if (
      !Number.isFinite(code) ||
      code <= 0 ||
      code > 0x10ffff ||
      (code >= 0xd800 && code <= 0xdfff)
    ) {
      return "";
    }
    return String.fromCodePoint(code);
  });
}

/**
 * Parse a Markdown file with optional YAML frontmatter (`js-yaml`).
 */
export function parseMarkdownDocument(rawText) {
  let text = stripBom(rawText);

  let frontmatter = {};
  const match = text.match(FRONTMATTER_RE);
  if (match) {
    try {
      const parsed = loadYaml(match[1]);
      if (parsed && typeof parsed === "object" && !Array.isArray(parsed)) {
        frontmatter = parsed;
      }
    } catch {
      // Malformed frontmatter is kept out of metadata rather than aborting the note.
    }
    text = text.slice(match[0].length);
  }

  const h1Match = text.match(H1_RE);
  const titleFromHeading = h1Match ? h1Match[1].trim() : null;
  return { frontmatter, titleFromHeading, body: text.trim() };
}

const BLOCK_ELEMENT_RE = /<(script|style|noscript|svg|object)(?:\s[^>]*)?>[\s\S]*?<\/\1>/gi;
const VOID_ELEMENT_RE = /<(?:img|link|meta|input|source|embed|object|svg)\b[^>]*\/?>/gi;
const ANY_HTML_TAG_RE = /<[^>]*>/g;

function stripPatternIteratively(value, pattern) {
  let out = String(value ?? "");
  let prev;
  do {
    prev = out;
    out = out.replace(pattern, "");
  } while (out !== prev);
  return out;
}

function stripHtmlTags(value) {
  return stripPatternIteratively(value, ANY_HTML_TAG_RE).replace(/[<>]/g, "");
}

/**
 * Lightweight zero-dependency HTML -> Markdown conversion for Apple Notes,
 * Google Keep, and Google Docs HTML exports. Strips block/void media tags
 * iteratively and anchors tag names so `<img>`/`<blockquote>`/`<link>` never
 * match `<i>`/`<b>`/`<li>`.
 */
export function htmlToMarkdown(html) {
  const src = stripBom(html);
  const titleMatch = src.match(/<title(?:\s[^>]*)?>([^<]*)<\/title>/i);
  const title = titleMatch ? decodeHtmlEntities(titleMatch[1]).trim() || null : null;

  const bodyMatch = src.match(/<body(?:\s[^>]*)?>([\s\S]*?)<\/body>/i);
  let out = bodyMatch ? bodyMatch[1] : src;

  // Strip non-text / void tags iteratively before inline formatting so tag prefixes never collide.
  out = stripPatternIteratively(out, BLOCK_ELEMENT_RE);
  out = stripPatternIteratively(out, VOID_ELEMENT_RE);
  out = out
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<hr\s*\/?>/gi, "\n---\n")
    .replace(/<h([1-6])(?:\s[^>]*)?>([\s\S]*?)<\/h\1>/gi, (_m, level, inner) => {
      return `\n${"#".repeat(Number(level))} ${inner.trim()}\n\n`;
    })
    .replace(/<a(?:\s[^>]*)?\shref=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi, (_m, href, label) => {
      const cleanLabel = stripHtmlTags(label).trim();
      if (!cleanLabel) return "";
      const safeHref = href.trim();
      const isSafeScheme =
        /^(?:https?:|mailto:|#)/i.test(safeHref) || !/^[a-z][a-z0-9+.-]*:/i.test(safeHref);
      return isSafeScheme ? `[${cleanLabel}](${safeHref})` : cleanLabel;
    })
    .replace(/<(strong|b)(?:\s[^>]*)?>([^<]*(?:<(?!\/\1>)[^<]*)*)<\/\1>/gi, "**$2**")
    .replace(/<(em|i)(?:\s[^>]*)?>([^<]*(?:<(?!\/\1>)[^<]*)*)<\/\1>/gi, "*$2*")
    .replace(/<code(?:\s[^>]*)?>([^<]*(?:<(?!\/code>)[^<]*)*)<\/code>/gi, "`$1`")
    .replace(/<li(?:\s[^>]*)?>([\s\S]*?)<\/li>/gi, (_m, inner) => `- ${inner.trim()}\n`)
    .replace(/<\/(p|div|section|article|blockquote|ul|ol|tr)>/gi, "\n\n");
  out = stripHtmlTags(out);

  const markdown = decodeHtmlEntities(out)
    .replace(/\r\n?/g, "\n")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();

  return { title, markdown };
}

/**
 * Extract Markdown text from a `.docx` buffer by reading `word/document.xml`
 * directly via `unzipper`. Preserves Heading1–6, list bullets, and paragraphs.
 */
export async function extractDocxToMarkdown(buffer) {
  const { entries } = await readZipEntries(buffer, {
    filter: (rel) => rel === "word/document.xml",
  });
  const xmlBuf = entries.get("word/document.xml");
  if (!xmlBuf) return "";

  const xml = xmlBuf.toString("utf8");
  // Match non-self-closing <w:p> elements only.
  const paragraphs = xml.match(/<w:p(?:\s[^>]*)?(?<!\/)>[\s\S]*?<\/w:p>/g) ?? [];
  const lines = [];

  for (const para of paragraphs) {
    const styleMatch = para.match(/<w:pStyle\b[^>]*w:val="([^"]+)"/);
    const style = styleMatch ? styleMatch[1] : "";
    const isListItem = /<w:numPr\b/.test(para);

    const textParts = [];
    // Exclude self-closing <w:t/> so raw OOXML between tokens is never consumed.
    const tokenRe = /<w:t(?:\s[^>]*)?(?<!\/)>([\s\S]*?)<\/w:t>|<w:tab\b[^>]*\/>|<w:br\b[^>]*\/>/g;
    let token;
    while ((token = tokenRe.exec(para)) !== null) {
      if (token[1] !== undefined) {
        textParts.push(decodeHtmlEntities(token[1]));
      } else if (token[0].startsWith("<w:tab")) {
        textParts.push("\t");
      } else {
        textParts.push("\n");
      }
    }

    const line = textParts.join("").trim();
    if (!line) continue;

    const headingMatch = style.match(/^Heading([1-6])$/i);
    if (headingMatch) {
      lines.push(`${"#".repeat(Number(headingMatch[1]))} ${line}`);
    } else if (/^Title$/i.test(style)) {
      lines.push(`# ${line}`);
    } else if (isListItem) {
      lines.push(`- ${line}`);
    } else {
      lines.push(line);
    }
  }

  return lines.join("\n\n").trim();
}

const NOTION_TRANSCRIPT_TAG_RE =
  /<meeting-notes-section-transcript[^>]*>([\s\S]*?)<\/meeting-notes-section-transcript>/i;
const TRANSCRIPT_HEADING_RE = /^(#{1,3})\s+(?:full\s+)?transcript\s*$/im;

/**
 * Split a Markdown document into summary content and optional structured
 * transcript segments when it matches Notion AI Meeting Notes or Google Meet
 * "Notes by Gemini" structure.
 */
export function splitMeetingSummaryAndTranscript(markdown, anchorMs = 0) {
  const src = String(markdown ?? "").trim();
  if (!src) return { isMeeting: false, content: "", transcriptSegments: [] };

  const tagMatch = src.match(NOTION_TRANSCRIPT_TAG_RE);
  if (tagMatch) {
    const rawTranscript = tagMatch[1].trim();
    const cleanedContent = src
      .replace(NOTION_TRANSCRIPT_TAG_RE, "")
      .replace(/<\/?meeting-notes[^>]*>/gi, "")
      .trim();
    return {
      isMeeting: true,
      content: cleanedContent || rawTranscript,
      transcriptSegments: parseTranscriptToSegments(rawTranscript, anchorMs),
    };
  }

  const headingMatch = src.match(TRANSCRIPT_HEADING_RE);
  if (headingMatch && headingMatch.index != null) {
    const level = headingMatch[1].length;
    const before = src.slice(0, headingMatch.index).trim();
    const afterHeading = src.slice(headingMatch.index + headingMatch[0].length).trim();
    const sameOrHigherRe = new RegExp(`\\n#{1,${level}}\\s+\\S`);
    const nextHeading = afterHeading.match(sameOrHigherRe);
    const rawTranscript = nextHeading
      ? afterHeading.slice(0, nextHeading.index).trim()
      : afterHeading;
    const trailing = nextHeading ? afterHeading.slice(nextHeading.index).trim() : "";
    const segments = parseTranscriptToSegments(rawTranscript, anchorMs);
    if (segments.length > 0) {
      const content = [before, trailing].filter(Boolean).join("\n\n").trim() || rawTranscript;
      return { isMeeting: true, content, transcriptSegments: segments };
    }
  }

  const looksLikeGeminiNotes =
    /\bNotes by Gemini\b/i.test(src) ||
    (/^#{1,3}\s+Summary\b/im.test(src) && /^#{1,3}\s+Suggested next steps\b/im.test(src));

  return { isMeeting: looksLikeGeminiNotes, content: src, transcriptSegments: [] };
}

export function parseClockTimeMs(raw) {
  const parts = String(raw ?? "")
    .trim()
    .replace(",", ".")
    .split(":")
    .map((p) => Number(p));
  if (parts.length < 2 || parts.length > 3 || parts.some((n) => !Number.isFinite(n) || n < 0)) {
    return null;
  }
  if (parts.length === 3) return Math.round((parts[0] * 3600 + parts[1] * 60 + parts[2]) * 1000);
  return Math.round((parts[0] * 60 + parts[1]) * 1000);
}

const CUE_TIME_RE =
  /^(\d{1,2}:\d{2}(?::\d{2})?[.,]\d{3})\s*-->\s*(\d{1,2}:\d{2}(?::\d{2})?[.,]\d{3})/;
const VTT_VOICE_TAG_RE = /^<v(?:\.[^>.\s]+)*[ \t]+([^>]+)>([\s\S]*?)(?:<\/v>)?$/i;

/**
 * Parse `.srt` or `.vtt` caption files into OpenWhispr `notes.transcript` segments
 * with preserved relative timestamps and WebVTT `<v Speaker>` support.
 */
export function parseSrtOrVtt(rawText, anchorMs = Date.now()) {
  const src = stripBom(rawText)
    .replace(/\r\n?/g, "\n")
    .replace(/^WEBVTT[^\n]*\n+/i, "");
  const blocks = src.split(/\n{2,}/);
  const segments = [];

  for (const block of blocks) {
    const lines = block
      .split("\n")
      .map((line) => line.trim())
      .filter(Boolean);
    if (lines.length === 0 || lines[0].startsWith("NOTE")) continue;

    const timeIndex = lines.findIndex((line) => CUE_TIME_RE.test(line));
    if (timeIndex === -1) continue;
    const timeMatch = lines[timeIndex].match(CUE_TIME_RE);
    const startMs = parseClockTimeMs(timeMatch[1]);
    const endMs = parseClockTimeMs(timeMatch[2]);
    if (startMs === null) continue;

    const rawCue = lines
      .slice(timeIndex + 1)
      .join(" ")
      .trim();
    if (!rawCue) continue;

    let speakerName = null;
    let cueText = rawCue;
    const vttVoice = rawCue.match(VTT_VOICE_TAG_RE);
    if (vttVoice) {
      speakerName = decodeHtmlEntities(vttVoice[1]).trim();
      cueText = decodeHtmlEntities(stripHtmlTags(vttVoice[2])).trim();
    } else {
      cueText = decodeHtmlEntities(stripHtmlTags(rawCue)).trim();
      const speakerMatch = cueText.match(/^([^:\n]{1,40}):\s+(\S.*)$/);
      if (speakerMatch && isPlausibleSpeakerLabel(speakerMatch[1])) {
        speakerName = speakerMatch[1].trim();
        cueText = speakerMatch[2].trim();
      }
    }
    if (!cueText) continue;

    segments.push({
      text: cueText,
      source: "system",
      timestamp: anchorMs + startMs,
      ...(endMs !== null && endMs > startMs ? { endTimestamp: anchorMs + endMs } : {}),
      ...(segments.length === 0 && startMs > 0 ? { recordingStartTimestamp: anchorMs } : {}),
      ...(speakerName
        ? {
            speakerName,
            speakerLocked: true,
            speakerLockSource: "user",
          }
        : {}),
    });
  }

  return segments;
}

/**
 * Shared builder for `.srt`/`.vtt` transcript files into a meeting note row.
 */
export function buildTranscriptNoteRow({ sourceId, folderName, fileName, sourceKey, rawText }) {
  const segments = parseSrtOrVtt(rawText, Date.now());
  if (segments.length === 0) return null;
  const title = fileName.replace(/\.(srt|vtt)$/i, "").trim() || "Transcript";
  const content = segments
    .map((s) => (s.speakerName ? `**${s.speakerName}:** ${s.text}` : s.text))
    .join("\n\n");
  const key = shortHash(`${sourceKey || fileName}|${content.slice(0, 120)}`);
  return {
    clientNoteId: deterministicUuid(`openwhispr-${sourceId}`, key),
    sourceFile: `${sourceId}:${key}`,
    title,
    content,
    noteType: "meeting",
    folderName,
    subfolderName: null,
    transcript: JSON.stringify(segments),
    participants: null,
    createdAt: null,
  };
}
