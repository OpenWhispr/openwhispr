const { app } = require("electron");
const fs = require("fs");
const path = require("path");
const debugLogger = require("./debugLogger");
const secretCrypto = require("./secretCrypto");

const tokenFile = () => path.join(app.getPath("userData"), "auth-token.bin");

let cached = null;
let locked = false;
let generation = 0;
let erasingDevice = false;
const listeners = new Set();

function state() {
  const token = get();
  return locked ? { token, generation, locked: true } : { token, generation };
}

function publish() {
  const next = state();
  for (const listener of listeners) {
    try {
      listener(next);
    } catch (err) {
      debugLogger.error("tokenStore listener failed", { error: err?.message });
    }
  }
  return next;
}

function persist(token) {
  const file = tokenFile();
  const data = secretCrypto.isAvailable()
    ? secretCrypto.encrypt(token)
    : Buffer.from(token, "utf8");
  fs.writeFileSync(file, data, { mode: 0o600 });
}

// persist() saves the bare token when no encryption is available. Tokens are printable
// ASCII, which an encrypted file never is.
function isPlainToken(buf) {
  return /^[\x21-\x7e]+$/.test(buf.toString("latin1"));
}

function get() {
  if (cached !== null) return cached || null;
  try {
    const file = tokenFile();
    if (!fs.existsSync(file)) {
      locked = false;
      cached = "";
      return null;
    }
    const buf = fs.readFileSync(file);
    if (buf.length === 0) {
      locked = false;
      cached = "";
      return null;
    }
    if (!secretCrypto.isAvailable()) {
      if (isPlainToken(buf)) {
        locked = false;
        cached = buf.toString("utf8");
        return cached || null;
      }
      // Encrypted file while the keychain is locked: leave it untouched on disk and
      // report locked state rather than exposing raw ciphertext as a bearer token.
      locked = true;
      cached = "";
      return null;
    }
    locked = false;
    const { value, needsReencrypt } = isPlainToken(buf)
      ? { value: buf.toString("utf8"), needsReencrypt: true }
      : secretCrypto.decrypt(buf);
    cached = value;
    if (needsReencrypt) {
      try {
        persist(value);
      } catch (err) {
        // Re-encryption is maintenance, not an authentication boundary. Keep
        // the successfully decrypted credential for this process.
        debugLogger.error("tokenStore re-encryption failed", { error: err?.message });
      }
    }
    return cached || null;
  } catch (err) {
    debugLogger.error("tokenStore.get failed", { error: err?.message });
    locked = Boolean(secretCrypto.isKeychainLocked?.());
    cached = "";
    return null;
  }
}

function set(token) {
  if (erasingDevice) return { success: false, code: "AUTH_CONTEXT_CHANGED", ...state() };
  if (typeof token !== "string" || !token) return { success: false, ...state() };
  const current = get();
  if (current === token) return { success: true, ...state() };
  try {
    persist(token);
    cached = token;
    locked = false;
    generation += 1;
    return { success: true, ...publish() };
  } catch (err) {
    debugLogger.error("tokenStore.set failed", { error: err?.message });
    return { success: false, ...state() };
  }
}

// Device erase closes SQLite and requires a relaunch. A sign-in (including
// an OAuth callback) can't land midway through erasing the signed-out device.
function beginDeviceErase(expectedGeneration) {
  const current = get();
  if (erasingDevice || locked || generation !== expectedGeneration || current) return false;
  erasingDevice = true;
  return true;
}

function setIfGeneration(token, expectedGeneration) {
  if (!Number.isSafeInteger(expectedGeneration) || expectedGeneration !== generation) {
    return {
      success: false,
      code: "AUTH_CONTEXT_CHANGED",
      ...state(),
    };
  }
  return set(token);
}

function clear() {
  cached = "";
  locked = false;
  let success = true;
  try {
    fs.rmSync(tokenFile(), { force: true });
  } catch (err) {
    debugLogger.error("tokenStore.clear failed", { error: err?.message });
    try {
      // A valid encrypted empty value prevents the old bearer resurfacing on
      // restart when unlinking is temporarily unavailable.
      persist("");
    } catch (persistError) {
      success = false;
      debugLogger.error("tokenStore clear fallback failed", {
        error: persistError?.message,
      });
    }
  }
  // Clearing is an explicit credential boundary even when no bearer was
  // cached (a window may still have an in-flight cookie-era request).
  generation += 1;
  return { success, ...publish() };
}

function getState() {
  return state();
}

function subscribe(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

module.exports = { get, getState, set, setIfGeneration, beginDeviceErase, clear, subscribe };
