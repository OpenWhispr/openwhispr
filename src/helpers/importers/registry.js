import fs from "node:fs";
import { createEmptyImportBundle } from "./types.js";
import { createGranolaNoteKeyAllocator, parseGranolaCsv } from "../granolaImport.js";
import { decodeDragonExport, parseDragonWordList } from "../dragonImport.js";
import { importWisprFlowFiles } from "./sources/wisprFlowImport.js";
import { importSuperwhisperFolder } from "./sources/superwhisperImport.js";
import { importNotionPaths } from "./sources/notionImport.js";
import {
  importGboardPaths,
  importGoogleDocsPaths,
  importGoogleKeepPaths,
} from "./sources/googleImport.js";
import {
  importGenericFiles,
  importMacosTextReplacementsPaths,
  importMacWhisperFiles,
  importMarkdownFolderPaths,
  importVoiceInkPaths,
} from "./sources/companionImporters.js";
import {
  importAppleNotesDirect,
  importAppleNotesPaths,
  importAquaVoiceCli,
  importAquaVoicePaths,
  importFirefliesPaths,
  importOtterPaths,
} from "./sources/additionalImporters.js";

const MAX_SINGLE_FILE_BYTES = 250 * 1024 * 1024;

async function importGranolaAdapter(filePaths) {
  const bundle = createEmptyImportBundle("granola", { folderName: "Imported" });
  const allocateNoteKey = createGranolaNoteKeyAllocator();
  const seenIds = new Set();

  for (const filePath of [...filePaths].sort()) {
    if (fs.statSync(filePath).size > MAX_SINGLE_FILE_BYTES) {
      throw Object.assign(new Error("File too large"), { code: "FILE_TOO_LARGE" });
    }
    const parsed = parseGranolaCsv(fs.readFileSync(filePath, "utf8"), { allocateNoteKey });
    if (!parsed.ok) {
      throw Object.assign(new Error(parsed.error.code), { code: parsed.error.code });
    }
    for (const warning of parsed.warnings) {
      if (warning.row != null) bundle.warnings.push(warning);
    }
    for (const note of parsed.notes) {
      if (!seenIds.has(note.clientNoteId)) {
        seenIds.add(note.clientNoteId);
        bundle.notes.push({
          ...note,
          noteType: "meeting",
          folderName: "Imported",
          subfolderName: null,
        });
      }
    }
  }
  return bundle;
}

async function importDragonAdapter(filePaths) {
  const bundle = createEmptyImportBundle("dragon");
  const [filePath] = filePaths;
  if (!filePath) return bundle;
  if (fs.statSync(filePath).size > 10 * 1024 * 1024) {
    throw Object.assign(new Error("File too large"), { code: "FILE_TOO_LARGE" });
  }
  const bytes = fs.readFileSync(filePath);
  const parsed = parseDragonWordList(decodeDragonExport(bytes).text);
  if (!parsed.ok) {
    throw Object.assign(new Error(parsed.error.code), { code: parsed.error.code });
  }
  bundle.dictionary = parsed.words;
  bundle.warnings.push(...parsed.warnings);
  return bundle;
}

/**
 * Parse one or more local files/folders for a given competitor source into a
 * normalized `ImportBundle`.
 *
 * @param {import("./types.js").ImportSourceId} sourceId
 * @param {string[]} selectedPaths
 * @returns {Promise<import("./types.js").ImportBundle>}
 */
export async function runImporterForPaths(sourceId, selectedPaths) {
  const paths = [...selectedPaths].filter(Boolean);
  if (paths.length === 0) {
    throw Object.assign(new Error("No files selected"), { code: "EMPTY_FILE" });
  }

  switch (sourceId) {
    case "wispr-flow":
      return importWisprFlowFiles(paths);
    case "superwhisper":
      return importSuperwhisperFolder(paths[0]);
    case "notion":
      return importNotionPaths(paths);
    case "google-keep":
      return importGoogleKeepPaths(paths);
    case "google-docs":
      return importGoogleDocsPaths(paths);
    case "gboard":
      return importGboardPaths(paths);
    case "voiceink":
      return importVoiceInkPaths(paths);
    case "aqua-voice":
      return importAquaVoicePaths(paths);
    case "macwhisper":
      return importMacWhisperFiles(paths);
    case "macos-text-replacements":
      return importMacosTextReplacementsPaths(paths);
    case "apple-notes":
      return importAppleNotesPaths(paths);
    case "fireflies":
      return importFirefliesPaths(paths);
    case "otter":
      return importOtterPaths(paths);
    case "markdown-folder":
      return importMarkdownFolderPaths(paths);
    case "granola":
      return importGranolaAdapter(paths);
    case "dragon":
      return importDragonAdapter(paths);
    case "generic":
      return importGenericFiles(paths);
    default:
      throw Object.assign(new Error(`Unknown import source: ${sourceId}`), {
        code: "UNSUPPORTED_SOURCE",
      });
  }
}

/**
 * Execute 1-click auto-import for sources that support direct app/CLI extraction
 * (Apple Notes JXA, Aqua Voice CLI) or auto-detected local paths.
 *
 * @param {import("./types.js").ImportSourceId} sourceId
 * @param {string | null} detectedPath
 * @returns {Promise<import("./types.js").ImportBundle>}
 */
export async function runAutoImporter(sourceId, detectedPath) {
  if (sourceId === "apple-notes") {
    return importAppleNotesDirect();
  }
  if (sourceId === "aqua-voice" && detectedPath) {
    return importAquaVoiceCli(detectedPath);
  }
  if (!detectedPath) {
    throw Object.assign(new Error("No detected path"), { code: "NOT_DETECTED" });
  }
  return runImporterForPaths(sourceId, [detectedPath]);
}
