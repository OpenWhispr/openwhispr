// Single source of truth for the uniform BYOK cloud-LLM API-key secrets:
// environment.js, ipcHandlers.js and the settings store all derive their
// per-key plumbing from this list, so adding a provider is one entry.
// CommonJS + pure data so both the main process and the Vite renderer share it.
// `base` yields the IPC channels `get-<base>-key` / `save-<base>-key`.
// preload.js can't require local modules under sandbox, so it mirrors the
// {base, get, save} tuples inline — keep BYOK_KEY_BRIDGES there in sync
// (guarded by test/helpers/secretKeys.test.js).
const BYOK_API_KEYS = [
  {
    base: "fonadalabs",
    env: "FONADALABS_API_KEY",
    get: "getFonadalabsKey",
    save: "saveFonadalabsKey",
    storeKey: "fonadalabsApiKey",
  },
  {
    base: "openai",
    env: "OPENAI_API_KEY",
    get: "getOpenAIKey",
    save: "saveOpenAIKey",
    storeKey: "openaiApiKey",
  },
  {
    base: "anthropic",
    env: "ANTHROPIC_API_KEY",
    get: "getAnthropicKey",
    save: "saveAnthropicKey",
    storeKey: "anthropicApiKey",
  },
  {
    base: "gemini",
    env: "GEMINI_API_KEY",
    get: "getGeminiKey",
    save: "saveGeminiKey",
    storeKey: "geminiApiKey",
  },
  {
    base: "groq",
    env: "GROQ_API_KEY",
    get: "getGroqKey",
    save: "saveGroqKey",
    storeKey: "groqApiKey",
  },
  { base: "xai", env: "XAI_API_KEY", get: "getXaiKey", save: "saveXaiKey", storeKey: "xaiApiKey" },
  {
    base: "sarvam",
    env: "SARVAM_API_KEY",
    get: "getSarvamKey",
    save: "saveSarvamKey",
    storeKey: "sarvamApiKey",
  },
  {
    base: "mistral",
    env: "MISTRAL_API_KEY",
    get: "getMistralKey",
    save: "saveMistralKey",
    storeKey: "mistralApiKey",
  },
  {
    base: "openrouter",
    env: "OPENROUTER_API_KEY",
    get: "getOpenrouterKey",
    save: "saveOpenrouterKey",
    storeKey: "openrouterApiKey",
  },
  {
    base: "tinfoil",
    env: "TINFOIL_API_KEY",
    get: "getTinfoilKey",
    save: "saveTinfoilKey",
    storeKey: "tinfoilApiKey",
  },
  {
    base: "corti",
    env: "CORTI_API_KEY",
    get: "getCortiKey",
    save: "saveCortiKey",
    storeKey: "cortiApiKey",
  },
  // `get`/`save` are taken verbatim, never derived from `base`, so these keep
  // the capitalisation realtimeTokenProviders.js already calls them by.
  {
    base: "deepgram",
    env: "DEEPGRAM_API_KEY",
    get: "getDeepgramKey",
    save: "saveDeepgramKey",
    storeKey: "deepgramApiKey",
  },
  {
    base: "assemblyai",
    env: "ASSEMBLYAI_API_KEY",
    get: "getAssemblyAIKey",
    save: "saveAssemblyAIKey",
    storeKey: "assemblyaiApiKey",
  },
  {
    base: "zoom-scribe",
    env: "ZOOM_SCRIBE_API_KEY",
    get: "getZoomScribeKey",
    save: "saveZoomScribeKey",
    storeKey: "zoomScribeApiKey",
  },
  {
    base: "elevenlabs",
    env: "ELEVENLABS_API_KEY",
    get: "getElevenlabsKey",
    save: "saveElevenlabsKey",
    storeKey: "elevenlabsApiKey",
  },
  {
    base: "cohere",
    env: "COHERE_API_KEY",
    get: "getCohereKey",
    save: "saveCohereKey",
    storeKey: "cohereApiKey",
  },
  // Per-scope Custom-endpoint keys. Dictation cleanup's counterpart predates
  // this manifest and keeps its bespoke accessors (CUSTOM_CLEANUP_API_KEY).
  {
    base: "note-formatting-custom",
    env: "NOTE_FORMATTING_CUSTOM_API_KEY",
    get: "getNoteFormattingCustomKey",
    save: "saveNoteFormattingCustomKey",
    storeKey: "noteFormattingCustomApiKey",
  },
  {
    base: "translation-custom",
    env: "TRANSLATION_CUSTOM_API_KEY",
    get: "getTranslationCustomKey",
    save: "saveTranslationCustomKey",
    storeKey: "translationCustomApiKey",
  },
  {
    base: "dictation-agent-custom",
    env: "DICTATION_AGENT_CUSTOM_API_KEY",
    get: "getDictationAgentCustomKey",
    save: "saveDictationAgentCustomKey",
    storeKey: "dictationAgentCustomApiKey",
  },
  {
    base: "dictation-agent-vision-custom",
    env: "DICTATION_AGENT_VISION_CUSTOM_API_KEY",
    get: "getDictationAgentVisionCustomKey",
    save: "saveDictationAgentVisionCustomKey",
    storeKey: "dictationAgentVisionCustomApiKey",
  },
  {
    base: "chat-agent-custom",
    env: "CHAT_AGENT_CUSTOM_API_KEY",
    get: "getChatAgentCustomKey",
    save: "saveChatAgentCustomKey",
    storeKey: "chatAgentCustomApiKey",
  },
];

// Metadata only: events identify the changed renderer field, never its value.
const SECRET_STORE_KEYS_BY_ENV = {
  ...Object.fromEntries(BYOK_API_KEYS.map((key) => [key.env, key.storeKey])),
  CORTI_CLIENT_ID: "cortiClientId",
  CORTI_CLIENT_SECRET: "cortiClientSecret",
  CUSTOM_TRANSCRIPTION_API_KEY: "customTranscriptionApiKey",
  SELF_HOSTED_STT_HEADERS: "selfHostedSttHeaders",
  CUSTOM_CLEANUP_API_KEY: "cleanupCustomApiKey",
  BEDROCK_ACCESS_KEY_ID: "bedrockAccessKeyId",
  BEDROCK_SECRET_ACCESS_KEY: "bedrockSecretAccessKey",
  BEDROCK_SESSION_TOKEN: "bedrockSessionToken",
  AZURE_OPENAI_API_KEY: "azureApiKey",
  VERTEX_API_KEY: "vertexApiKey",
};

module.exports = { BYOK_API_KEYS, SECRET_STORE_KEYS_BY_ENV };
