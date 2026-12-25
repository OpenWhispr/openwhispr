const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { app, safeStorage } = require("electron");
const debugLogger = require("./debugLogger");

const SERVICE = "OpenWhispr";
const ACCOUNT = "secrets-master-key";
const ALGO = "aes-256-gcm";
const IV_LEN = 12;
const TAG_LEN = 16;
const KEY_LEN = 32;
const BACKUP_FILE = "master-key-backup.enc";

let mode = null;
let masterKey = null;
let keychainLocked = false;

function _backupPath() {
  return path.join(app.getPath("userData"), "secure-keys", BACKUP_FILE);
}

function _tokenPath() {
  return path.join(app.getPath("userData"), "auth-token.bin");
}

function _isNoEntryError(error) {
  const code = String(error?.code || "");
  const message = String(error?.message || "");
  return (
    code === "NoEntry" ||
    code === "PasswordNotFound" ||
    /\bnoentry\b|no matching entry|passwordnotfound|specified item could not be found in the keychain/i.test(
      message
    )
  );
}

function _isPlainToken(buf) {
  return buf.length > 0 && /^[\x21-\x7e]+$/.test(buf.toString("latin1"));
}

function _hasExistingEncryptedData() {
  if (fs.existsSync(_backupPath())) return true;
  try {
    const tokenBuf = fs.readFileSync(_tokenPath());
    if (tokenBuf.length > 0 && !_isPlainToken(tokenBuf)) return true;
  } catch {
    // Missing or unreadable token file.
  }
  return false;
}

function _saveMasterKeyBackup() {
  if (!masterKey || !safeStorage.isEncryptionAvailable()) return;
  const target = _backupPath();
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const encrypted = safeStorage.encryptString(masterKey.toString("base64"));
    const tmp = target + ".tmp";
    fs.writeFileSync(tmp, encrypted, { mode: 0o600 });
    fs.renameSync(tmp, target);
  } catch (error) {
    debugLogger.warn("failed to save master key backup", { error: error?.message }, "secretCrypto");
  }
}

function _decodeMasterKey(encoded) {
  if (typeof encoded !== "string" || Buffer.byteLength(encoded, "base64") !== KEY_LEN) {
    return null;
  }
  const key = Buffer.allocUnsafeSlow(KEY_LEN);
  const written = key.write(encoded, 0, KEY_LEN, "base64");
  if (written !== KEY_LEN) {
    key.fill(0);
    return null;
  }
  return key;
}

function _loadMasterKeyBackup() {
  if (!safeStorage.isEncryptionAvailable()) return false;
  try {
    const buf = fs.readFileSync(_backupPath());
    const b64 = safeStorage.decryptString(buf);
    const key = _decodeMasterKey(b64);
    if (!key) return false;
    masterKey = key;
    return true;
  } catch {
    return false;
  }
}

function _initKeychain() {
  let Entry;
  try {
    ({ Entry } = require("@napi-rs/keyring"));
  } catch (error) {
    debugLogger.warn("@napi-rs/keyring failed to load", { error: error?.message }, "secretCrypto");
    return false;
  }

  try {
    const entry = new Entry(SERVICE, ACCOUNT);
    let stored = null;
    try {
      stored = entry.getPassword();
    } catch (error) {
      if (!_isNoEntryError(error)) {
        keychainLocked = true;
        debugLogger.warn(
          "OS keychain read failed — preserving existing master key and backup",
          { error: error?.message, code: error?.code, platform: process.platform },
          "secretCrypto"
        );
        return false;
      }
    }
    if (stored) {
      const key = _decodeMasterKey(stored);
      if (!key) throw new Error("stored key length invalid");
      masterKey = key;
    } else if (_loadMasterKeyBackup()) {
      debugLogger.info(
        "recovered master key from safeStorage backup after missing keychain entry",
        {},
        "secretCrypto"
      );
      try {
        entry.setPassword(masterKey.toString("base64"));
      } catch (error) {
        debugLogger.warn(
          "failed to restore master key to OS keychain",
          { error: error?.message },
          "secretCrypto"
        );
      }
    } else if (_hasExistingEncryptedData()) {
      keychainLocked = true;
      debugLogger.warn(
        "OS keychain entry missing with existing encrypted data — refusing to overwrite master key",
        { platform: process.platform },
        "secretCrypto"
      );
      return false;
    } else {
      const candidate = crypto.randomBytes(KEY_LEN);
      try {
        entry.setPassword(candidate.toString("base64"));
      } catch (error) {
        candidate.fill(0);
        throw error;
      }
      masterKey = candidate;
      // Write the safeStorage backup only when the key is first generated.
      // Re-writing on every launch invokes a second Keychain backend on macOS.
      _saveMasterKeyBackup();
    }
    return true;
  } catch (error) {
    keychainLocked = true;
    debugLogger.warn(
      "OS keychain unavailable — falling back to safeStorage",
      { error: error?.message, platform: process.platform },
      "secretCrypto"
    );
    return false;
  }
}

function _ensureInit() {
  if (mode) return;
  keychainLocked = false;
  if (_initKeychain()) {
    mode = "keychain";
    return;
  }
  if (_loadMasterKeyBackup()) {
    keychainLocked = false;
    mode = "keychain";
    debugLogger.info("recovered master key from safeStorage backup", {}, "secretCrypto");
    return;
  }
  mode = safeStorage.isEncryptionAvailable() ? "safeStorage" : "unavailable";
}

function isAvailable() {
  _ensureInit();
  return mode !== "unavailable";
}

function isKeychainLocked() {
  _ensureInit();
  return keychainLocked;
}

function encrypt(plaintext) {
  _ensureInit();
  if (mode === "keychain") {
    const iv = crypto.randomBytes(IV_LEN);
    const cipher = crypto.createCipheriv(ALGO, masterKey, iv);
    const ct = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), ct]);
  }
  if (mode === "safeStorage") return safeStorage.encryptString(plaintext);
  throw new Error("no encryption backend available");
}

function decrypt(blob) {
  _ensureInit();
  if (mode === "keychain" && blob.length > IV_LEN + TAG_LEN) {
    try {
      const iv = blob.subarray(0, IV_LEN);
      const tag = blob.subarray(IV_LEN, IV_LEN + TAG_LEN);
      const ct = blob.subarray(IV_LEN + TAG_LEN);
      const decipher = crypto.createDecipheriv(ALGO, masterKey, iv);
      decipher.setAuthTag(tag);
      // Decoded straight to a string: Buffer.concat would leave a copy of the
      // plaintext in Node's shared Buffer pool.
      const value = decipher.update(ct, undefined, "utf8") + decipher.final("utf8");
      return { value, needsReencrypt: false };
    } catch {
      // Legacy safeStorage blob — handled by the fallback below.
    }
  }
  if (safeStorage.isEncryptionAvailable()) {
    return {
      value: safeStorage.decryptString(blob),
      needsReencrypt: mode === "keychain",
    };
  }
  throw new Error("decryption failed: no backend available");
}

// Erasing local data deletes every secret this key encrypted, so a missing
// keyring backend protects nothing; log and continue.
function deleteMasterKey() {
  mode = null;
  keychainLocked = false;
  masterKey?.fill(0);
  masterKey = null;
  try {
    const { Entry } = require("@napi-rs/keyring");
    new Entry(SERVICE, ACCOUNT).deleteCredential();
  } catch (error) {
    debugLogger.warn("master key not deleted", { error: error?.message }, "secretCrypto");
  }
}

module.exports = { encrypt, decrypt, isAvailable, isKeychainLocked, deleteMasterKey };
