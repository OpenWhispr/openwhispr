import { createEmptyImportBundle } from "../types.js";
import { durationToMs, normalizeDate, parseJsonText } from "../shared/csv.js";
import { deterministicUuid, shortHash } from "../shared/deterministicId.js";
import { sanitizeDictionaryWords, sanitizeSnippets, truncateSafe } from "../shared/sanitize.js";
import { readDirectoryEntries } from "../shared/zip.js";
import { normalizeSiteHost } from "../../../utils/siteHost.js";
import { MAX_CUSTOM_STYLE_LENGTH, ruleTargetKey } from "../../../config/toneStyle.ts";
import { MAX_TRANSFORM_INSTRUCTIONS_LENGTH, MAX_TRANSFORM_NAME_LENGTH } from "../../transforms.js";

const VALID_TONES = new Set(["formal", "casual", "very_casual", "excited"]);

const BUILTIN_MODE_KEYS = new Set([
  "default",
  "voice",
  "message",
  "email",
  "note",
  "super",
  "code",
]);

function mapSuperwhisperTone(rawTone) {
  const lower = String(rawTone ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s-]+/g, "_");
  if (VALID_TONES.has(lower)) return lower;
  if (lower === "professional" || lower === "business") return "formal";
  if (lower === "friendly" || lower === "relaxed" || lower === "conversational") return "casual";
  if (lower === "enthusiastic" || lower === "energetic") return "excited";
  return null;
}

function parseJsonSafe(buffer) {
  try {
    return parseJsonText(buffer.toString("utf8"));
  } catch {
    return null;
  }
}

function extractReplacements(raw) {
  const out = [];
  if (Array.isArray(raw)) {
    for (const item of raw) {
      if (!item || typeof item !== "object") continue;
      const trigger = item.original ?? item.from ?? item.find ?? item.trigger ?? item.spoken ?? "";
      const replacement =
        item.with ?? item.to ?? item.replace ?? item.replacement ?? item.written ?? "";
      if (trigger && replacement) out.push({ trigger, replacement });
    }
  } else if (raw && typeof raw === "object") {
    for (const [trigger, replacement] of Object.entries(raw)) {
      if (typeof replacement === "string" && trigger.trim() && replacement.trim()) {
        out.push({ trigger, replacement });
      }
    }
  }
  return out;
}

function extractVocabulary(raw) {
  if (!Array.isArray(raw)) return [];
  return raw.map((item) => {
    if (typeof item === "string") return item;
    if (item && typeof item === "object") return item.word ?? item.term ?? item.text ?? "";
    return "";
  });
}

function extractModeTargets(mode) {
  const targets = [];
  const rawApps = [
    ...(Array.isArray(mode.activationApps) ? mode.activationApps : []),
    ...(Array.isArray(mode.apps) ? mode.apps : []),
    ...(Array.isArray(mode.bundleIds) ? mode.bundleIds : []),
    ...(Array.isArray(mode.applicationIdentifiers) ? mode.applicationIdentifiers : []),
  ];
  for (const entry of rawApps) {
    if (typeof entry === "string" && entry.trim()) {
      const value = entry.trim();
      const isBundleId = value.includes(".") && !value.includes(" ");
      targets.push({
        kind: "app",
        ...(isBundleId ? { appId: value } : { appName: value }),
      });
    } else if (entry && typeof entry === "object") {
      const appId = String(entry.bundleId ?? entry.bundleIdentifier ?? entry.appId ?? "").trim();
      const appName = String(entry.name ?? entry.appName ?? "").trim();
      if (appId || appName) {
        targets.push({
          kind: "app",
          ...(appId ? { appId } : {}),
          ...(appName ? { appName } : {}),
        });
      }
    }
  }

  const rawSites = [
    ...(Array.isArray(mode.activationUrls) ? mode.activationUrls : []),
    ...(Array.isArray(mode.websites) ? mode.websites : []),
    ...(Array.isArray(mode.urls) ? mode.urls : []),
  ];
  for (const entry of rawSites) {
    const rawHost = typeof entry === "string" ? entry : (entry?.url ?? entry?.host ?? "");
    const urlHost = normalizeSiteHost(rawHost);
    if (urlHost) targets.push({ kind: "site", urlHost });
  }

  return targets;
}

/**
 * Parse an in-memory map of relative paths -> Buffers from a Superwhisper folder
 * (`~/superwhisper` or `~/Documents/superwhisper`). Pure module (no fs).
 */
export function parseSuperwhisperEntries(entries) {
  const bundle = createEmptyImportBundle("superwhisper", { folderName: "Superwhisper" });
  const rawWords = [];
  const rawSnippets = [];

  // 1. Global settings.json (vocabulary + replacements)
  const settingsEntry =
    entries.get("settings/settings.json") ??
    entries.get("settings.json") ??
    [...entries.entries()].find(([rel]) => rel.toLowerCase().endsWith("/settings.json"))?.[1];

  if (settingsEntry) {
    const settings = parseJsonSafe(settingsEntry);
    if (settings && typeof settings === "object") {
      rawWords.push(
        ...extractVocabulary(
          settings.vocabulary ?? settings.customVocabulary ?? settings.dictionary ?? []
        )
      );
      rawSnippets.push(
        ...extractReplacements(
          settings.replacements ?? settings.wordReplacements ?? settings.textReplacements ?? []
        )
      );
    } else {
      bundle.warnings.push({ code: "SETTINGS_JSON_INVALID" });
    }
  }

  // Standalone vocabulary.json / replacements.json outside modes/ and recordings/
  for (const [rel, buf] of entries.entries()) {
    const lower = rel.toLowerCase();
    if (/(^|\/)(modes|recordings)\//.test(lower)) continue;
    if (lower === "vocabulary.json" || lower.endsWith("/vocabulary.json")) {
      const parsed = parseJsonSafe(buf);
      rawWords.push(...extractVocabulary(Array.isArray(parsed) ? parsed : parsed?.vocabulary));
    } else if (lower === "replacements.json" || lower.endsWith("/replacements.json")) {
      const parsed = parseJsonSafe(buf);
      rawSnippets.push(
        ...extractReplacements(Array.isArray(parsed) ? parsed : parsed?.replacements)
      );
    }
  }

  // 2. Modes (modes/*.json -> App Rules + Custom Transforms)
  // Do not prematurely truncate to MAX_APP_RULES / MAX_CUSTOM_TRANSFORMS here so
  // planRendererImport can accurately report overLimit counts to the user.
  const seenRuleTargets = new Set();
  const seenTransformIds = new Set();

  for (const [rel, buf] of entries.entries()) {
    if (!/(^|\/)modes\/[^/]+\.json$/i.test(rel)) continue;
    const mode = parseJsonSafe(buf);
    if (!mode || typeof mode !== "object") {
      bundle.warnings.push({ code: "MODE_JSON_INVALID", detail: rel });
      continue;
    }

    const modeKey = String(mode.key ?? rel.replace(/^.*\//, "").replace(/\.json$/i, "")).trim();
    const rawName = typeof mode.name === "string" ? mode.name.trim() : "";
    const name = rawName || modeKey || "Superwhisper Mode";
    const instructions = String(
      mode.customInstructions ?? mode.prompt ?? mode.systemPrompt ?? mode.instructions ?? ""
    ).trim();
    const mappedTone = mapSuperwhisperTone(mode.tone);
    const language =
      typeof mode.language === "string" &&
      mode.language.trim() &&
      mode.language.trim().toLowerCase() !== "auto"
        ? mode.language.trim().slice(0, 32)
        : undefined;

    const targets = extractModeTargets(mode);
    const isCustomizedBuiltin =
      !BUILTIN_MODE_KEYS.has(modeKey.toLowerCase()) || Boolean(instructions) || targets.length > 0;
    if (!isCustomizedBuiltin) continue;

    for (const match of targets) {
      const targetKey = ruleTargetKey(match);
      if (targetKey === "site:" || targetKey === "app:" || seenRuleTargets.has(targetKey)) continue;
      seenRuleTargets.add(targetKey);

      const style = instructions
        ? { mode: "custom", instruction: truncateSafe(instructions, MAX_CUSTOM_STYLE_LENGTH) }
        : mappedTone
          ? { mode: "preset", tone: mappedTone }
          : { mode: "inherit" };

      bundle.appRules.push({
        id: `sw_rule_${shortHash(`${modeKey}|${targetKey}`)}`,
        enabled: true,
        name: truncateSafe(name, 120),
        match,
        style,
        ...(language ? { overrides: { language } } : {}),
      });
    }

    if (instructions) {
      const id = `sw_${shortHash(modeKey || name)}`;
      if (!seenTransformIds.has(id)) {
        seenTransformIds.add(id);
        bundle.customTransforms.push({
          id,
          name: truncateSafe(name, MAX_TRANSFORM_NAME_LENGTH),
          instructions: truncateSafe(instructions, MAX_TRANSFORM_INSTRUCTIONS_LENGTH),
          respectToneStyle: false,
        });
      }
    }
  }

  // 3. Recordings (recordings/<id>/meta.json -> transcriptions; audio files are never read)
  const seenTx = new Set();
  for (const [rel, buf] of entries.entries()) {
    if (!/(^|\/)recordings\/[^/]+\/meta\.json$/i.test(rel)) continue;
    const meta = parseJsonSafe(buf);
    if (!meta || typeof meta !== "object") {
      bundle.warnings.push({ code: "RECORDING_META_INVALID", detail: rel });
      continue;
    }

    const llmResult = String(meta.llmResult ?? meta.processedResult ?? "").trim();
    const result = String(meta.result ?? "").trim();
    const rawResult = String(meta.rawResult ?? meta.rawTranscript ?? "").trim();
    const text = llmResult || result || rawResult;
    if (!text) continue;

    const rawCandidate = rawResult || (llmResult && result && result !== llmResult ? result : "");

    const parts = rel.split("/");
    const recordingId = parts[parts.length - 2] || shortHash(`${rel}|${text}`);
    const clientTranscriptionId = deterministicUuid("openwhispr-superwhisper-tx", recordingId);
    if (seenTx.has(clientTranscriptionId)) continue;
    seenTx.add(clientTranscriptionId);

    const timestamp = normalizeDate(meta.datetime ?? meta.createdAt ?? meta.timestamp ?? null);
    const model = String(meta.modelName ?? meta.voiceModel ?? meta.model ?? "").trim() || null;

    const rawDur = meta.durationMs ?? meta.duration_ms ?? meta.duration ?? meta.audioDuration;
    const durUnit =
      meta.durationMs != null || meta.duration_ms != null
        ? "ms"
        : typeof rawDur === "number" && Number.isInteger(rawDur) && rawDur >= 100
          ? "ms"
          : "auto";

    bundle.transcriptions.push({
      clientTranscriptionId,
      text,
      rawText: rawCandidate && rawCandidate !== text ? rawCandidate : null,
      audioDurationMs: durationToMs(rawDur, durUnit),
      provider: "import:superwhisper",
      model,
      timestamp,
    });
  }

  const dictResult = sanitizeDictionaryWords(rawWords);
  bundle.dictionary = dictResult.words;
  if (dictResult.tooLong > 0) {
    bundle.warnings.push({ code: "DICTIONARY_TOO_LONG", detail: String(dictResult.tooLong) });
  }

  const snippetResult = sanitizeSnippets(rawSnippets);
  bundle.snippets = snippetResult.snippets;
  if (snippetResult.tooLong > 0) {
    bundle.warnings.push({
      code: "SNIPPET_TRIGGER_TOO_LONG",
      detail: String(snippetResult.tooLong),
    });
  }

  return bundle;
}

/**
 * Load JSON metadata from a Superwhisper folder (never reading `.wav`/audio
 * blobs). Prioritizes settings & modes first and caps recordings gracefully so
 * power users with >10k recordings never fail the entire import.
 */
export function importSuperwhisperFolder(folderPath) {
  const { entries: configEntries, warnings: configWarnings } = readDirectoryEntries(folderPath, {
    dirFilter: (rel) => !/(^|\/)(recordings|models)$/i.test(rel),
    filter: (rel) => rel.toLowerCase().endsWith(".json") && !/(^|\/)recordings\//i.test(rel),
  });
  const { entries: recordingEntries, warnings: recordingWarnings } = readDirectoryEntries(
    folderPath,
    {
      dirFilter: (rel) => /(^|\/)recordings(\/[^/]+)?$/i.test(rel),
      filter: (rel) => /(^|\/)recordings\/[^/]+\/meta\.json$/i.test(rel),
      sortDirection: "desc",
      truncateOnMaxEntries: true,
    }
  );
  const combined = new Map([...configEntries, ...recordingEntries]);
  const bundle = parseSuperwhisperEntries(combined);
  bundle.warnings.push(...configWarnings, ...recordingWarnings);
  return bundle;
}
