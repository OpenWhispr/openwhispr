const path = require("path");
const fs = require("fs");
const fsPromises = require("fs/promises");
const { app } = require("electron");
const debugLogger = require("./debugLogger");
const { normalizeUiLanguage } = require("./i18nMain");
const secretCrypto = require("./secretCrypto");
const { BYOK_API_KEYS, SECRET_STORE_KEYS_BY_ENV } = require("../config/secretKeys");
const { broadcastToWindows } = require("./windowBroadcast");
const { isValidTransformId } = require("./transformSlots");

const SECRET_KEYS = Object.keys(SECRET_STORE_KEYS_BY_ENV);

const SECRET_KEY_SET = new Set(SECRET_KEYS);

const PERSISTED_KEYS = [
  ...SECRET_KEYS,
  "LOCAL_TRANSCRIPTION_PROVIDER",
  "PARAKEET_MODEL",
  "DICTATION_LANGUAGE",
  "LOCAL_WHISPER_MODEL",
  "CLEANUP_PROVIDER",
  "LOCAL_CLEANUP_MODEL",
  "DICTATION_AGENT_PROVIDER",
  "LOCAL_DICTATION_AGENT_MODEL",
  "LLAMA_GPU_BACKEND",
  "LLAMA_VULKAN_ENABLED",
  "LLAMA_GPU_FAILED",
  "LLAMA_GPU_FAILED_REASON",
  "DICTATION_KEY",
  "VOICE_AGENT_KEY",
  "TRANSLATION_KEY",
  "TRANSFORM_HOTKEYS",
  "MEETING_KEY",
  "ANNOTATE_KEY",
  "ACTIVATION_MODE",
  "VOICE_AGENT_ACTIVATION_MODE",
  "FLOATING_ICON_AUTO_HIDE",
  "PANEL_START_POSITION",
  "START_MINIMIZED",
  "UI_LANGUAGE",
  "WHISPER_CUDA_ENABLED",
  "WHISPER_VULKAN_ENABLED",
  "WHISPER_VULKAN_DEVICE",
  "WHISPER_GPU_FAILED",
  "WHISPER_GPU_FAILED_REASON_CUDA",
  "WHISPER_GPU_FAILED_REASON_VULKAN",
  "WHISPER_THREADS",
  "WHISPER_UNLOAD_WHEN_IDLE",
  "TRANSCRIPTION_GPU_UUID",
  "INTELLIGENCE_GPU_UUID",
  "BEDROCK_REGION",
  "BEDROCK_PROFILE",
  "AZURE_OPENAI_ENDPOINT",
  "AZURE_OPENAI_DEPLOYMENT",
  "AZURE_OPENAI_API_VERSION",
  "VERTEX_PROJECT",
  "VERTEX_LOCATION",
  // Written by the Settings debug toggle (set-debug-logging)
  "OPENWHISPR_LOG_LEVEL",
  // "bundled" turns off model catalog updates (Settings privacy toggle, or managed installs)
  "OPENWHISPR_MODEL_REGISTRY_MODE",
];

// .env holds one KEY=value line per setting. dotenv starts a new line at CR,
// LF, U+2028 and U+2029, so a value holding one would add variables of its
// sender's choosing; NUL can't be held by an environment variable at all.
const ENV_UNSAFE_VALUE = /[\r\n\u2028\u2029\0]/;

// Module-level so writes are serialized across all instances — hotkeyManager
// creates its own EnvironmentManager alongside the main.js singleton.
let envWriteQueue = Promise.resolve();
const secretWriteQueues = new Map();
const secretVersions = new Map();
const failedPersistKeys = new Set();

class EnvironmentManager {
  constructor() {
    this.loadEnvironmentVariables();
  }

  loadEnvironmentVariables() {
    // App config (.env in userData) takes precedence over system env vars,
    // so keys saved by the user in Settings always win.
    const userDataEnv = path.join(app.getPath("userData"), ".env");
    try {
      if (fs.existsSync(userDataEnv)) {
        require("dotenv").config({ path: userDataEnv, override: true });
      }
    } catch {}

    const fallbackPaths = [
      path.join(__dirname, "..", "..", ".env"), // Development
      path.join(process.resourcesPath, ".env"),
      path.join(process.resourcesPath, "app.asar.unpacked", ".env"),
      path.join(process.resourcesPath, "app", ".env"), // Legacy
    ];

    for (const envPath of fallbackPaths) {
      try {
        if (fs.existsSync(envPath)) {
          require("dotenv").config({ path: envPath });
        }
      } catch {}
    }
  }

  // Encryption initializes lazily. Probing it eagerly would touch the macOS
  // Keychain before any window is visible. Migration and _loadAllSecrets are
  // both no-ops on fresh installs, so neither path triggers Keychain until
  // the user actually saves their first secret.
  async init() {
    if (!fs.existsSync(this._getMigrationSentinelPath())) {
      await this._migrateToSecureStorage();
    }
    await this._loadAllSecrets();
  }

  _getMigrationSentinelPath() {
    return path.join(this._getSecureKeysDir(), ".migrated");
  }

  _encryptionAvailable() {
    try {
      return secretCrypto.isAvailable();
    } catch {
      return false;
    }
  }

  _getSecureKeysDir() {
    return path.join(app.getPath("userData"), "secure-keys");
  }

  _getSecretFilePath(envVarName) {
    return path.join(this._getSecureKeysDir(), `${envVarName}.enc`);
  }

  async _loadAllSecrets() {
    await Promise.all(SECRET_KEYS.map((name) => this._loadSecretKey(name)));
  }

  async _loadSecretKey(envVarName) {
    const filePath = this._getSecretFilePath(envVarName);
    try {
      const buffer = await fsPromises.readFile(filePath);
      const { value, needsReencrypt } = secretCrypto.decrypt(buffer);
      process.env[envVarName] = value;
      if (needsReencrypt) await this._saveSecretKey(envVarName, value);
    } catch (error) {
      if (error.code === "ENOENT") return;
      debugLogger.error(
        "Failed to decrypt secret — user must re-enter",
        { key: envVarName, code: error.code, error: error.message },
        "environment"
      );
    }
  }

  async _saveSecretKey(envVarName, value) {
    if (!value) {
      await this._deleteSecretKey(envVarName);
      return;
    }

    const dir = this._getSecureKeysDir();
    await fsPromises.mkdir(dir, { recursive: true });

    const filePath = this._getSecretFilePath(envVarName);
    const tmpPath = `${filePath}.tmp`;
    const encrypted = secretCrypto.encrypt(value);

    await fsPromises.writeFile(tmpPath, encrypted);
    await fsPromises.rename(tmpPath, filePath);
  }

  async _deleteSecretKey(envVarName) {
    try {
      await fsPromises.unlink(this._getSecretFilePath(envVarName));
    } catch (error) {
      if (error.code !== "ENOENT") throw error;
    }
  }

  async _migrateToSecureStorage() {
    const dir = this._getSecureKeysDir();
    await fsPromises.mkdir(dir, { recursive: true });

    // Adopt renamed key so the value survives migration. Old releases stored
    // it under CUSTOM_REASONING_API_KEY; new code only encrypts CUSTOM_CLEANUP_API_KEY.
    if (process.env.CUSTOM_REASONING_API_KEY && !process.env.CUSTOM_CLEANUP_API_KEY) {
      process.env.CUSTOM_CLEANUP_API_KEY = process.env.CUSTOM_REASONING_API_KEY;
    }
    delete process.env.CUSTOM_REASONING_API_KEY;

    const migrated = [];
    try {
      for (const name of SECRET_KEYS) {
        const value = process.env[name];
        if (!value) continue;
        await this._saveSecretKey(name, value);
        // Round-trip verify before stripping plaintext .env.
        const buffer = await fsPromises.readFile(this._getSecretFilePath(name));
        if (secretCrypto.decrypt(buffer).value !== value) {
          throw new Error(`round-trip verification failed for ${name}`);
        }
        migrated.push(name);
      }
    } catch (error) {
      debugLogger.error(
        "Secret migration aborted — plaintext .env preserved",
        { error: error.message, migrated },
        "environment"
      );
      return;
    }

    // Write sentinel before stripping plaintext from .env so a crash mid-rewrite is recoverable.
    await fsPromises.writeFile(this._getMigrationSentinelPath(), "");
    const envPath = path.join(app.getPath("userData"), ".env");
    if (fs.existsSync(envPath)) await this._writeEnvFileAtomic(envPath);
    debugLogger.info(
      "Migrated secrets to encrypted storage",
      { count: migrated.length },
      "environment"
    );
  }

  _writeEnvFileAtomic(envPath, uiLanguage) {
    // Concurrent write+rename pairs share the same .env.tmp path, and the
    // loser's rename throws ENOENT (#903).
    envWriteQueue = envWriteQueue
      .catch(() => {})
      .then(async () => {
        await this._writeEnvFile(envPath, uiLanguage);
        if (uiLanguage) process.env.UI_LANGUAGE = uiLanguage;
      });
    return envWriteQueue;
  }

  async _writeEnvFile(envPath, uiLanguage) {
    // Only strip plaintext secrets once migration has fully completed —
    // otherwise a partial-migration recovery can lose unencrypted secrets.
    const stripSecrets =
      this._encryptionAvailable() && fs.existsSync(this._getMigrationSentinelPath());
    let envContent = "# OpenWhispr Environment Variables\n";
    for (const key of PERSISTED_KEYS) {
      if (stripSecrets && SECRET_KEY_SET.has(key)) continue;
      let value = key === "UI_LANGUAGE" ? (uiLanguage ?? process.env[key]) : process.env[key];
      if (!value) continue;
      if (
        (key === "SELF_HOSTED_STT_HEADERS" || key === "TRANSFORM_HOTKEYS") &&
        !value.startsWith("base64:")
      ) {
        value = `base64:${Buffer.from(value, "utf8").toString("base64")}`;
      }
      // A trailing line break (a pasted key) was always dropped when read back.
      value = value.replace(/[\r\n]+$/, "");
      if (!value) continue;
      if (ENV_UNSAFE_VALUE.test(value)) {
        debugLogger.warn("Not persisting a .env value with a line break", { key }, "environment");
        continue;
      }
      envContent += `${key}=${value}\n`;
    }
    const tmpPath = `${envPath}.tmp`;
    await fsPromises.writeFile(tmpPath, envContent, "utf8");
    await fsPromises.rename(tmpPath, envPath);
  }

  _getKey(envVarName) {
    return process.env[envVarName] || "";
  }

  _saveKey(envVarName, key) {
    if (typeof key !== "string") return { success: false, code: "INVALID_SECRET" };
    const changed = this._getKey(envVarName) !== key;
    // Publish in-memory truth synchronously; queued disk writes must never restore old values.
    if (key) process.env[envVarName] = key;
    else delete process.env[envVarName];
    if (!SECRET_KEY_SET.has(envVarName)) return { success: true };

    if (!changed && !failedPersistKeys.has(envVarName)) {
      const version = secretVersions.get(envVarName) ?? 0;
      const pending = secretWriteQueues.get(envVarName);
      if (!pending) return Promise.resolve({ success: true, version });
      return pending.then(
        () => ({ success: true, version }),
        () => ({ success: false, code: "SECRET_PERSIST_FAILED", version })
      );
    }

    const version = changed
      ? (secretVersions.get(envVarName) ?? 0) + 1
      : (secretVersions.get(envVarName) ?? 0);
    if (changed) {
      secretVersions.set(envVarName, version);
      try {
        broadcastToWindows("secret-key-changed", {
          key: SECRET_STORE_KEYS_BY_ENV[envVarName],
          version,
        });
      } catch {
        debugLogger.warn(
          "Failed to publish credential metadata",
          { key: envVarName },
          "environment"
        );
      }
    }
    const persist = (secretWriteQueues.get(envVarName) ?? Promise.resolve())
      .catch(() => {})
      .then(() =>
        this._encryptionAvailable()
          ? this._saveSecretKey(envVarName, key)
          : this._writeEnvFileAtomic(path.join(app.getPath("userData"), ".env"))
      );
    secretWriteQueues.set(envVarName, persist);
    return persist.then(
      () => {
        if (secretWriteQueues.get(envVarName) === persist) {
          secretWriteQueues.delete(envVarName);
          failedPersistKeys.delete(envVarName);
        }
        return { success: true, version };
      },
      (error) => {
        if (secretWriteQueues.get(envVarName) === persist) {
          secretWriteQueues.delete(envVarName);
          failedPersistKeys.add(envVarName);
        }
        debugLogger.error(
          "Failed to persist secret",
          { key: envVarName, error: error.message },
          "environment"
        );
        return { success: false, code: "SECRET_PERSIST_FAILED", version };
      }
    );
  }

  getCortiClientId() {
    return this._getKey("CORTI_CLIENT_ID");
  }

  saveCortiClientId(key) {
    return this._saveKey("CORTI_CLIENT_ID", key);
  }

  getCortiClientSecret() {
    return this._getKey("CORTI_CLIENT_SECRET");
  }

  saveCortiClientSecret(key) {
    return this._saveKey("CORTI_CLIENT_SECRET", key);
  }

  getSelfHostedSttHeaders() {
    const value = this._getKey("SELF_HOSTED_STT_HEADERS");
    return value.startsWith("base64:")
      ? Buffer.from(value.slice(7), "base64").toString("utf8")
      : value;
  }

  saveSelfHostedSttHeaders(value) {
    return this._saveKey("SELF_HOSTED_STT_HEADERS", value);
  }

  getCustomTranscriptionKey() {
    return this._getKey("CUSTOM_TRANSCRIPTION_API_KEY");
  }

  saveCustomTranscriptionKey(key) {
    return this._saveKey("CUSTOM_TRANSCRIPTION_API_KEY", key);
  }

  getCleanupCustomKey() {
    // TODO: drop CUSTOM_REASONING_API_KEY fallback after 2 releases.
    return this._getKey("CUSTOM_CLEANUP_API_KEY") || this._getKey("CUSTOM_REASONING_API_KEY");
  }

  saveCleanupCustomKey(key) {
    delete process.env.CUSTOM_REASONING_API_KEY;
    return this._saveKey("CUSTOM_CLEANUP_API_KEY", key);
  }

  // Enterprise providers — AWS Bedrock
  getBedrockRegion() {
    return this._getKey("BEDROCK_REGION");
  }
  saveBedrockRegion(value) {
    return this._saveKey("BEDROCK_REGION", value);
  }
  getBedrockProfile() {
    return this._getKey("BEDROCK_PROFILE");
  }
  saveBedrockProfile(value) {
    return this._saveKey("BEDROCK_PROFILE", value);
  }
  getBedrockAccessKeyId() {
    return this._getKey("BEDROCK_ACCESS_KEY_ID");
  }
  saveBedrockAccessKeyId(key) {
    return this._saveKey("BEDROCK_ACCESS_KEY_ID", key);
  }
  getBedrockSecretAccessKey() {
    return this._getKey("BEDROCK_SECRET_ACCESS_KEY");
  }
  saveBedrockSecretAccessKey(key) {
    return this._saveKey("BEDROCK_SECRET_ACCESS_KEY", key);
  }
  getBedrockSessionToken() {
    return this._getKey("BEDROCK_SESSION_TOKEN");
  }
  saveBedrockSessionToken(key) {
    return this._saveKey("BEDROCK_SESSION_TOKEN", key);
  }

  // Enterprise providers — Azure OpenAI
  getAzureEndpoint() {
    return this._getKey("AZURE_OPENAI_ENDPOINT");
  }
  saveAzureEndpoint(value) {
    return this._saveKey("AZURE_OPENAI_ENDPOINT", value);
  }
  getAzureApiKey() {
    return this._getKey("AZURE_OPENAI_API_KEY");
  }
  saveAzureApiKey(key) {
    return this._saveKey("AZURE_OPENAI_API_KEY", key);
  }
  getAzureDeployment() {
    return this._getKey("AZURE_OPENAI_DEPLOYMENT");
  }
  saveAzureDeployment(value) {
    return this._saveKey("AZURE_OPENAI_DEPLOYMENT", value);
  }
  getAzureApiVersion() {
    return this._getKey("AZURE_OPENAI_API_VERSION");
  }
  saveAzureApiVersion(value) {
    return this._saveKey("AZURE_OPENAI_API_VERSION", value);
  }

  // Enterprise providers — GCP Vertex AI
  getVertexProject() {
    return this._getKey("VERTEX_PROJECT");
  }
  saveVertexProject(value) {
    return this._saveKey("VERTEX_PROJECT", value);
  }
  getVertexLocation() {
    return this._getKey("VERTEX_LOCATION");
  }
  saveVertexLocation(value) {
    return this._saveKey("VERTEX_LOCATION", value);
  }
  getVertexApiKey() {
    return this._getKey("VERTEX_API_KEY");
  }
  saveVertexApiKey(key) {
    return this._saveKey("VERTEX_API_KEY", key);
  }

  getDictationKey() {
    return this._getKey("DICTATION_KEY");
  }

  saveDictationKey(key) {
    const result = this._saveKey("DICTATION_KEY", key);
    this.saveAllKeysToEnvFile().catch(() => {});
    return result;
  }

  getVoiceAgentKey() {
    const key = this._getKey("VOICE_AGENT_KEY");
    if (key) return key;
    // The chat-agent window is gone; its hotkey now opens the assistant by voice.
    const legacy = this._getKey("CHAT_AGENT_KEY");
    if (legacy) {
      this.saveVoiceAgentKey(legacy);
      delete process.env.CHAT_AGENT_KEY;
    }
    return legacy;
  }

  saveVoiceAgentKey(key) {
    const result = this._saveKey("VOICE_AGENT_KEY", key);
    this.saveAllKeysToEnvFile().catch(() => {});
    return result;
  }

  getTranslationKey() {
    return this._getKey("TRANSLATION_KEY");
  }

  saveTranslationKey(key) {
    const result = this._saveKey("TRANSLATION_KEY", key);
    this.saveAllKeysToEnvFile().catch(() => {});
    return result;
  }

  getTransformHotkeys() {
    let raw = this._getKey("TRANSFORM_HOTKEYS");
    if (!raw) return {};
    if (raw.startsWith("base64:")) {
      try {
        raw = Buffer.from(raw.slice("base64:".length), "base64").toString("utf8");
      } catch {
        return {};
      }
    }
    try {
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return {};
      const result = {};
      for (const [id, hotkey] of Object.entries(parsed)) {
        if (!isValidTransformId(id) || typeof hotkey !== "string") continue;
        const trimmed = hotkey.trim();
        if (trimmed) result[id] = trimmed;
      }
      return result;
    } catch {
      return {};
    }
  }

  saveTransformHotkeys(map) {
    const cleaned = {};
    if (map && typeof map === "object" && !Array.isArray(map)) {
      for (const [id, hotkey] of Object.entries(map)) {
        if (!isValidTransformId(id) || typeof hotkey !== "string") continue;
        const trimmed = hotkey.trim();
        if (trimmed) cleaned[id] = trimmed;
      }
    }
    const serialized = Object.keys(cleaned).length > 0 ? JSON.stringify(cleaned) : "";
    const result = this._saveKey("TRANSFORM_HOTKEYS", serialized);
    this.saveAllKeysToEnvFile().catch(() => {});
    return result;
  }

  saveTransformHotkey(transformId, hotkey) {
    if (!isValidTransformId(transformId)) return { success: false };
    const next = this.getTransformHotkeys();
    const trimmed = typeof hotkey === "string" ? hotkey.trim() : "";
    if (trimmed) {
      next[transformId] = trimmed;
    } else {
      delete next[transformId];
    }
    return this.saveTransformHotkeys(next);
  }

  getMeetingKey() {
    return this._getKey("MEETING_KEY");
  }

  saveMeetingKey(key) {
    const result = this._saveKey("MEETING_KEY", key);
    this.saveAllKeysToEnvFile().catch(() => {});
    return result;
  }

  getAnnotateKey() {
    return this._getKey("ANNOTATE_KEY");
  }

  saveAnnotateKey(key) {
    const result = this._saveKey("ANNOTATE_KEY", key);
    this.saveAllKeysToEnvFile().catch(() => {});
    return result;
  }

  getActivationMode() {
    const mode = this._getKey("ACTIVATION_MODE");
    return mode === "push" ? "push" : "tap";
  }

  saveActivationMode(mode) {
    const validMode = mode === "push" ? "push" : "tap";
    const result = this._saveKey("ACTIVATION_MODE", validMode);
    this.saveAllKeysToEnvFile().catch(() => {});
    return result;
  }

  getVoiceAgentActivationMode() {
    const mode = this._getKey("VOICE_AGENT_ACTIVATION_MODE");
    return mode === "push" ? "push" : "tap";
  }

  saveVoiceAgentActivationMode(mode) {
    const validMode = mode === "push" ? "push" : "tap";
    const result = this._saveKey("VOICE_AGENT_ACTIVATION_MODE", validMode);
    this.saveAllKeysToEnvFile().catch(() => {});
    return result;
  }

  getFloatingIconAutoHide() {
    return this._getKey("FLOATING_ICON_AUTO_HIDE") === "true";
  }

  saveFloatingIconAutoHide(enabled) {
    const result = this._saveKey("FLOATING_ICON_AUTO_HIDE", String(enabled === true));
    this.saveAllKeysToEnvFile().catch(() => {});
    return result;
  }

  getStartMinimized() {
    return this._getKey("START_MINIMIZED") === "true";
  }

  saveStartMinimized(enabled) {
    const result = this._saveKey("START_MINIMIZED", String(enabled === true));
    this.saveAllKeysToEnvFile().catch(() => {});
    return result;
  }

  getPanelStartPosition() {
    const v = this._getKey("PANEL_START_POSITION");
    if (v === "bottom-right" || v === "center" || v === "bottom-left") return v;
    return "bottom-right";
  }

  savePanelStartPosition(position) {
    const valid = ["bottom-right", "center", "bottom-left"].includes(position)
      ? position
      : "bottom-right";
    const result = this._saveKey("PANEL_START_POSITION", valid);
    this.saveAllKeysToEnvFile().catch(() => {});
    return result;
  }

  getUiLanguage(fallbackLanguage = "") {
    const language = this._getKey("UI_LANGUAGE") || fallbackLanguage;
    return language ? normalizeUiLanguage(language) : "";
  }

  async saveUiLanguage(language) {
    const normalized = normalizeUiLanguage(language);
    try {
      await this._writeEnvFileAtomic(path.join(app.getPath("userData"), ".env"), normalized);
      return { success: true, language: normalized };
    } catch (error) {
      debugLogger.warn("Failed to save UI language", { error }, "environment");
      return { success: false, language: normalized };
    }
  }

  async saveAllKeysToEnvFile() {
    const envPath = path.join(app.getPath("userData"), ".env");
    await this._writeEnvFileAtomic(envPath);
    require("dotenv").config({ path: envPath });
    return { success: true, path: envPath };
  }

  saveDebugLogging(enabled) {
    const logLevel = enabled ? "debug" : "info";
    const envPath = path.join(app.getPath("userData"), ".env");
    // Queue the entire read-modify-write so other saves cannot restore a stale level.
    envWriteQueue = envWriteQueue
      .catch(() => {})
      .then(async () => {
        let content = "";
        try {
          content = await fsPromises.readFile(envPath, "utf8");
        } catch (error) {
          if (error.code !== "ENOENT") throw error;
        }

        const lines = content.split("\n");
        const logLevelIndex = lines.findIndex((line) =>
          line.trim().startsWith("OPENWHISPR_LOG_LEVEL=")
        );
        const logLevelLine = `OPENWHISPR_LOG_LEVEL=${logLevel}`;
        if (logLevelIndex !== -1) {
          lines[logLevelIndex] = logLevelLine;
        } else {
          if (lines[lines.length - 1] !== "") lines.push("");
          lines.push(logLevelLine);
        }

        const tmpPath = `${envPath}.tmp`;
        await fsPromises.writeFile(tmpPath, lines.join("\n"), "utf8");
        await fsPromises.rename(tmpPath, envPath);
        process.env.OPENWHISPR_LOG_LEVEL = logLevel;
      });
    return envWriteQueue;
  }

  // Off keeps the app on its bundled model catalog: no cached update, no network check.
  saveModelRegistryUpdates(enabled) {
    if (enabled) {
      delete process.env.OPENWHISPR_MODEL_REGISTRY_MODE;
      return this.removeKeyFromEnvFile("OPENWHISPR_MODEL_REGISTRY_MODE");
    }
    process.env.OPENWHISPR_MODEL_REGISTRY_MODE = "bundled";
    return this._writeEnvFileAtomic(path.join(app.getPath("userData"), ".env"));
  }

  async clearAllPersistedData() {
    await Promise.allSettled([...secretWriteQueues.values(), envWriteQueue]);
    failedPersistKeys.clear();
    for (const envVarName of PERSISTED_KEYS) {
      delete process.env[envVarName];
    }
    delete process.env.CUSTOM_REASONING_API_KEY;

    await Promise.all([
      fsPromises.rm(path.join(app.getPath("userData"), ".env"), { force: true }),
      fsPromises.rm(this._getSecureKeysDir(), { recursive: true, force: true }),
    ]);
    return { success: true };
  }

  // Removes a single key's line from .env, preserving every other line
  // verbatim. saveAllKeysToEnvFile() would instead regenerate the file from
  // PERSISTED_KEYS, dropping hand-added lines and materializing session/shell
  // env values into the file.
  removeKeyFromEnvFile(key) {
    const envPath = path.join(app.getPath("userData"), ".env");
    envWriteQueue = envWriteQueue.catch(() => {}).then(() => this._removeKeyLine(envPath, key));
    return envWriteQueue;
  }

  async _removeKeyLine(envPath, key) {
    let content;
    try {
      content = await fsPromises.readFile(envPath, "utf8");
    } catch {
      return; // No .env — nothing to remove.
    }
    const keyLine = new RegExp(`^\\s*(?:export\\s+)?${key}\\s*=`);
    const lines = content.split("\n");
    const kept = lines.filter((line) => !keyLine.test(line));
    if (kept.length === lines.length) return;
    const tmpPath = `${envPath}.tmp`;
    await fsPromises.writeFile(tmpPath, kept.join("\n"), "utf8");
    await fsPromises.rename(tmpPath, envPath);
  }
}

// Generate the uniform BYOK key accessors (getOpenAIKey/saveOpenAIKey/…) from
// the shared manifest so each provider is defined in exactly one place.
for (const k of BYOK_API_KEYS) {
  EnvironmentManager.prototype[k.get] = function () {
    return this._getKey(k.env);
  };
  EnvironmentManager.prototype[k.save] = function (key) {
    return this._saveKey(k.env, key);
  };
}

module.exports = EnvironmentManager;
module.exports.SECRET_KEYS = SECRET_KEYS;
