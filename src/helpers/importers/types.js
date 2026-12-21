/**
 * Canonical importer types, source catalog, and bundle construction helpers.
 * Pure module (safe for both main process and renderer/tests).
 */

/**
 * @typedef {"wispr-flow" | "superwhisper" | "voiceink" | "aqua-voice" | "macos-text-replacements" | "macwhisper" | "dragon" | "gboard" | "notion" | "apple-notes" | "granola" | "fireflies" | "otter" | "google-keep" | "google-docs" | "markdown-folder" | "generic"} ImportSourceId
 */

/**
 * @typedef {"dictation" | "notes"} ImportSourceCategory
 */

/**
 * @typedef {{
 *   source: ImportSourceId,
 *   folderName?: string,
 *   dictionary: string[],
 *   snippets: Array<{ trigger: string, replacement: string }>,
 *   transcriptions: Array<{
 *     clientTranscriptionId: string,
 *     text: string,
 *     rawText: string | null,
 *     audioDurationMs: number | null,
 *     provider: string,
 *     model: string | null,
 *     timestamp: string | null,
 *   }>,
 *   notes: Array<{
 *     clientNoteId: string,
 *     sourceFile: string,
 *     title: string,
 *     content: string,
 *     noteType?: "personal" | "meeting",
 *     folderName?: string,
 *     subfolderName?: string | null,
 *     transcript: string | null,
 *     participants: string | null,
 *     createdAt: string | null,
 *   }>,
 *   appRules: Array<{
 *     id: string,
 *     enabled: boolean,
 *     name: string,
 *     match: { kind: "app" | "site", appId?: string, appName?: string, urlHost?: string },
 *     style: { mode: "inherit" } | { mode: "preset", tone: string } | { mode: "custom", instruction: string } | { mode: "raw" },
 *     overrides?: { language?: string, translationTarget?: string, autoPaste?: boolean, keepInClipboard?: boolean },
 *   }>,
 *   customTransforms: Array<{
 *     id: string,
 *     name: string,
 *     instructions: string,
 *     respectToneStyle?: boolean,
 *   }>,
 *   warnings: Array<{ code: string, detail?: string }>,
 * }} ImportBundle
 */

/**
 * @param {ImportSourceId} source
 * @param {Partial<ImportBundle>} [overrides]
 * @returns {ImportBundle}
 */
export function createEmptyImportBundle(source, overrides = {}) {
  return {
    source,
    dictionary: [],
    snippets: [],
    transcriptions: [],
    notes: [],
    appRules: [],
    customTransforms: [],
    warnings: [],
    ...overrides,
  };
}

export function isBundleEmpty(bundle) {
  if (!bundle) return true;
  return (
    (bundle.dictionary?.length ?? 0) === 0 &&
    (bundle.snippets?.length ?? 0) === 0 &&
    (bundle.transcriptions?.length ?? 0) === 0 &&
    (bundle.notes?.length ?? 0) === 0 &&
    (bundle.appRules?.length ?? 0) === 0 &&
    (bundle.customTransforms?.length ?? 0) === 0
  );
}

/**
 * Metadata for every supported import source used by both main-process file
 * pickers and the renderer Import Hub UI.
 */
export const IMPORT_SOURCES = Object.freeze([
  Object.freeze({
    id: "wispr-flow",
    category: "dictation",
    supportsAutoDetect: true,
    pickerMode: "multiFile",
    extensions: ["sqlite", "sqlite3", "db", "csv", "json"],
    defaultFolderName: "Wispr Flow",
    entities: ["dictionary", "snippets", "transcriptions", "notes"],
  }),
  Object.freeze({
    id: "superwhisper",
    category: "dictation",
    supportsAutoDetect: true,
    pickerMode: "directory",
    extensions: [],
    defaultFolderName: "Superwhisper",
    entities: ["dictionary", "snippets", "appRules", "customTransforms", "transcriptions"],
  }),
  Object.freeze({
    id: "voiceink",
    category: "dictation",
    supportsAutoDetect: true,
    pickerMode: "fileOrDir",
    extensions: ["store", "sqlite", "db", "json", "csv"],
    defaultFolderName: "VoiceInk",
    entities: ["dictionary", "snippets", "transcriptions"],
  }),
  Object.freeze({
    id: "aqua-voice",
    category: "dictation",
    supportsAutoDetect: true,
    pickerMode: "multiFile",
    extensions: ["json", "csv", "txt"],
    defaultFolderName: "Aqua Voice",
    entities: ["dictionary", "snippets", "transcriptions"],
  }),
  Object.freeze({
    id: "macos-text-replacements",
    category: "dictation",
    supportsAutoDetect: true,
    platforms: ["darwin"],
    pickerMode: "file",
    extensions: ["plist", "db", "sqlite"],
    defaultFolderName: "Imported",
    entities: ["snippets"],
  }),
  Object.freeze({
    id: "macwhisper",
    category: "dictation",
    supportsAutoDetect: false,
    pickerMode: "multiFile",
    extensions: ["json", "srt", "vtt", "md", "csv", "txt"],
    defaultFolderName: "MacWhisper",
    entities: ["dictionary", "snippets", "notes"],
  }),
  Object.freeze({
    id: "dragon",
    category: "dictation",
    supportsAutoDetect: false,
    pickerMode: "file",
    extensions: ["txt", "xml"],
    defaultFolderName: "Imported",
    entities: ["dictionary"],
  }),
  Object.freeze({
    id: "gboard",
    category: "dictation",
    supportsAutoDetect: false,
    pickerMode: "file",
    extensions: ["zip", "txt", "tsv"],
    defaultFolderName: "Imported",
    entities: ["dictionary", "snippets"],
  }),
  Object.freeze({
    id: "notion",
    category: "notes",
    supportsAutoDetect: false,
    pickerMode: "fileOrDir",
    extensions: ["zip", "md", "csv"],
    defaultFolderName: "Notion",
    entities: ["notes"],
  }),
  Object.freeze({
    id: "apple-notes",
    category: "notes",
    supportsAutoDetect: false,
    directAutoImport: true,
    platforms: ["darwin"],
    pickerMode: "fileOrDir",
    extensions: ["md", "markdown", "html", "htm", "txt"],
    defaultFolderName: "Apple Notes",
    entities: ["notes"],
  }),
  Object.freeze({
    id: "granola",
    category: "notes",
    supportsAutoDetect: false,
    pickerMode: "multiFile",
    extensions: ["csv"],
    defaultFolderName: "Imported",
    entities: ["notes"],
  }),
  Object.freeze({
    id: "fireflies",
    category: "notes",
    supportsAutoDetect: false,
    pickerMode: "multiFile",
    extensions: ["json", "md", "markdown", "docx", "csv", "srt", "vtt", "zip"],
    defaultFolderName: "Fireflies",
    entities: ["notes"],
  }),
  Object.freeze({
    id: "otter",
    category: "notes",
    supportsAutoDetect: false,
    pickerMode: "multiFile",
    extensions: ["txt", "docx", "srt", "vtt", "md", "zip"],
    defaultFolderName: "Otter",
    entities: ["notes"],
  }),
  Object.freeze({
    id: "google-keep",
    category: "notes",
    supportsAutoDetect: false,
    pickerMode: "fileOrDir",
    extensions: ["zip", "json", "html", "htm"],
    defaultFolderName: "Google Keep",
    entities: ["notes"],
  }),
  Object.freeze({
    id: "google-docs",
    category: "notes",
    supportsAutoDetect: false,
    pickerMode: "fileOrDir",
    extensions: ["zip", "docx", "md", "markdown", "html", "htm"],
    defaultFolderName: "Google Docs",
    entities: ["notes"],
  }),
  Object.freeze({
    id: "markdown-folder",
    category: "notes",
    supportsAutoDetect: false,
    pickerMode: "fileOrDir",
    preferFolderOnDesktop: true,
    extensions: ["md", "markdown", "txt"],
    defaultFolderName: "Markdown",
    entities: ["notes"],
  }),
  Object.freeze({
    id: "generic",
    category: "dictation",
    supportsAutoDetect: false,
    pickerMode: "multiFile",
    extensions: ["csv", "json", "yml", "yaml", "txt", "md", "srt", "vtt"],
    defaultFolderName: "Imported",
    entities: ["dictionary", "snippets", "notes"],
  }),
]);

export function getImportSourceMeta(sourceId) {
  return IMPORT_SOURCES.find((source) => source.id === sourceId) ?? null;
}
