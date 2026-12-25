const test = require("node:test");
const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const userData = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-secret-crypto-"));
const modulePath = require.resolve("../../src/helpers/secretCrypto");
const originalLoad = Module._load;
let storedPassword = null;

function loadSecretCrypto(
  t,
  { keychainAvailable = true, keychain = null, safeStorage = null, dataDir = userData } = {}
) {
  delete require.cache[modulePath];
  Module._load = function loadWithStubs(request, parent, isMain) {
    if (parent?.filename === modulePath) {
      if (request === "electron") {
        return {
          app: { getPath: () => dataDir },
          safeStorage: safeStorage || { isEncryptionAvailable: () => false },
        };
      }
      if (request === "@napi-rs/keyring") {
        if (!keychainAvailable) throw new Error("keychain unavailable");
        return {
          Entry: class {
            getPassword() {
              return keychain ? keychain.getPassword() : storedPassword;
            }
            setPassword(value) {
              if (keychain) keychain.setPassword(value);
              else storedPassword = value;
            }
          },
        };
      }
      if (request === "./debugLogger") return new Proxy({}, { get: () => () => {} });
    }
    return originalLoad.call(this, request, parent, isMain);
  };
  t.after(() => {
    Module._load = originalLoad;
    delete require.cache[modulePath];
  });
  return require(modulePath);
}

test.after(() => fs.rmSync(userData, { recursive: true, force: true }));

test("keychain secrets round-trip, multi-byte text included", (t) => {
  const secretCrypto = loadSecretCrypto(t);
  for (const plaintext of ["sk-test-123", "ключ-密钥-🔑".repeat(50)]) {
    const blob = secretCrypto.encrypt(plaintext);
    assert.deepEqual(secretCrypto.decrypt(blob), { value: plaintext, needsReencrypt: false });
  }
});

test("a tampered keychain blob is refused rather than decoded", (t) => {
  const secretCrypto = loadSecretCrypto(t);
  const blob = secretCrypto.encrypt("sk-test-456");
  blob[blob.length - 1] ^= 0xff;
  assert.throws(() => secretCrypto.decrypt(blob), /decryption failed/);
});

test("decoded master keys live in unpooled buffers for keychain and backup loads", (t) => {
  const keyBase64 = crypto.randomBytes(32).toString("base64");
  const seenKeys = [];
  const originalCreateCipheriv = crypto.createCipheriv;
  t.mock.method(crypto, "createCipheriv", (algo, key, iv) => {
    seenKeys.push(key);
    return originalCreateCipheriv.call(crypto, algo, key, iv);
  });

  storedPassword = keyBase64;
  const fromKeychain = loadSecretCrypto(t);
  const blob1 = fromKeychain.encrypt("secret-from-keychain");
  assert.deepEqual(fromKeychain.decrypt(blob1), {
    value: "secret-from-keychain",
    needsReencrypt: false,
  });

  const backupFile = path.join(userData, "secure-keys", "master-key-backup.enc");
  fs.mkdirSync(path.dirname(backupFile), { recursive: true });
  fs.writeFileSync(backupFile, Buffer.from(keyBase64, "utf8"));
  const fromBackup = loadSecretCrypto(t, {
    keychainAvailable: false,
    safeStorage: {
      isEncryptionAvailable: () => true,
      decryptString: (buf) => buf.toString("utf8"),
      encryptString: (str) => Buffer.from(str, "utf8"),
    },
  });
  const blob2 = fromBackup.encrypt("secret-from-backup");
  assert.deepEqual(fromBackup.decrypt(blob2), {
    value: "secret-from-backup",
    needsReencrypt: false,
  });

  assert.equal(seenKeys.length, 2);
  for (const key of seenKeys) {
    assert.equal(key.byteLength, 32);
    assert.equal(key.buffer.byteLength, 32, "masterKey must not sit in Node's shared Buffer pool");
  }
});

// Reads as @napi-rs/keyring 2.x does: null for a missing entry, a throw for a
// keychain that is locked or refuses. 1.x answered null for both.
function fakeKeychain(value = null) {
  return {
    value,
    readError: null,
    writes: 0,
    getPassword() {
      if (this.readError) throw this.readError;
      return this.value;
    },
    setPassword(next) {
      this.writes += 1;
      this.value = next;
    },
  };
}

const deniedError = () =>
  Object.assign(new Error("Platform failure: User interaction is not allowed."), {
    code: "PlatformFailure",
  });

function fakeSafeStorage({ available = true } = {}) {
  return {
    isEncryptionAvailable: () => available,
    encryptString: (text) => Buffer.from(`enc:${text}`, "utf8"),
    decryptString: (blob) => {
      const text = blob.toString("utf8");
      if (!text.startsWith("enc:")) throw new Error("not a safeStorage blob");
      return text.slice(4);
    },
  };
}

function createInstall(t, { keychain = fakeKeychain(), backup = null } = {}) {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-secret-install-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));
  const backupFile = path.join(dataDir, "secure-keys", "master-key-backup.enc");
  if (backup) {
    fs.mkdirSync(path.dirname(backupFile), { recursive: true });
    fs.writeFileSync(backupFile, backup);
  }
  return {
    keychain,
    backupFile,
    launch: (safeStorage = fakeSafeStorage()) =>
      loadSecretCrypto(t, { dataDir, keychain, safeStorage }),
  };
}

const kept = (value) => ({ value, needsReencrypt: false });

test("the keyring dependency is one that reports a failed read", () => {
  const { dependencies } = require("../../package.json");
  const lock = require("../../package-lock.json");
  assert.match(dependencies["@napi-rs/keyring"], /^\^2\./);
  assert.match(lock.packages["node_modules/@napi-rs/keyring"].version, /^2\./);
});

test("a first launch creates the master key and backs it up", (t) => {
  const { keychain, backupFile, launch } = createInstall(t);
  const blob = launch().encrypt("fresh-secret");

  assert.equal(Buffer.byteLength(keychain.value, "base64"), 32);
  assert.equal(fs.readFileSync(backupFile, "utf8"), `enc:${keychain.value}`);

  const secondLaunch = launch();
  assert.deepEqual(secondLaunch.decrypt(blob), kept("fresh-secret"));
  assert.equal(secondLaunch.isKeychainLocked(), false);
  assert.equal(keychain.writes, 1);
});

test("a denied keychain read uses the backup and changes nothing", (t) => {
  const { keychain, backupFile, launch } = createInstall(t);
  const blob = launch().encrypt("session-token");
  const backup = fs.readFileSync(backupFile);

  keychain.readError = deniedError();
  const denied = launch();
  assert.deepEqual(denied.decrypt(blob), kept("session-token"));
  assert.equal(denied.isKeychainLocked(), false);
  assert.equal(keychain.writes, 1);
  assert.deepEqual(fs.readFileSync(backupFile), backup);
});

test("a denied keychain read with no backup keeps the key for the next launch", (t) => {
  const { keychain, backupFile, launch } = createInstall(t);
  const blob = launch().encrypt("byok-key");
  const key = keychain.value;
  fs.rmSync(backupFile);

  keychain.readError = deniedError();
  const denied = launch();
  assert.equal(denied.isKeychainLocked(), true);
  assert.throws(() => denied.decrypt(blob));
  assert.equal(fs.existsSync(backupFile), false);

  keychain.readError = null;
  assert.equal(keychain.value, key);
  assert.deepEqual(launch().decrypt(blob), kept("byok-key"));
});

test("a missing keychain entry is restored from the backup", (t) => {
  const { keychain, backupFile, launch } = createInstall(t);
  const blob = launch().encrypt("kept-secret");
  const key = keychain.value;
  const backup = fs.readFileSync(backupFile);

  keychain.value = null;
  assert.deepEqual(launch().decrypt(blob), kept("kept-secret"));
  assert.equal(keychain.value, key);
  assert.deepEqual(fs.readFileSync(backupFile), backup);
});

test("a restored key still works when the keychain won't take it back", (t) => {
  const { keychain, launch } = createInstall(t);
  const blob = launch().encrypt("kept-secret");

  keychain.value = null;
  keychain.setPassword = () => {
    throw deniedError();
  };
  const restored = launch();
  assert.deepEqual(restored.decrypt(blob), kept("kept-secret"));
  assert.equal(restored.isKeychainLocked(), false);
});

// Linux: the entry is in Secret Service, which isn't up yet.
test("a backup that can't be read yet is never replaced by a new key", (t) => {
  const { keychain, backupFile, launch } = createInstall(t);
  const blob = launch().encrypt("kept-secret");
  const key = keychain.value;
  const backup = fs.readFileSync(backupFile);

  keychain.value = null;
  const early = launch(fakeSafeStorage({ available: false }));
  assert.equal(early.isKeychainLocked(), true);
  assert.equal(keychain.value, null);
  assert.deepEqual(fs.readFileSync(backupFile), backup);

  keychain.value = key;
  assert.deepEqual(launch().decrypt(blob), kept("kept-secret"));
});

// Linux without Secret Service: the kernel keyring is emptied by a reboot and
// no backup was ever written, so secrets must stay possible to save.
test("a lost entry with no backup gets a new key", (t) => {
  const { keychain, launch } = createInstall(t);
  const unavailable = fakeSafeStorage({ available: false });
  launch(unavailable).encrypt("lost-secret");

  keychain.value = null;
  const afterReboot = launch(unavailable);
  assert.equal(afterReboot.isAvailable(), true);
  assert.equal(afterReboot.isKeychainLocked(), false);
  assert.deepEqual(afterReboot.decrypt(afterReboot.encrypt("new-secret")), kept("new-secret"));
});

test("a lost entry whose backup is damaged gets a new key and backup", (t) => {
  const { keychain, backupFile, launch } = createInstall(t, { backup: "damaged" });
  const secretCrypto = launch();
  assert.deepEqual(secretCrypto.decrypt(secretCrypto.encrypt("new-secret")), kept("new-secret"));
  assert.equal(secretCrypto.isKeychainLocked(), false);
  assert.equal(fs.readFileSync(backupFile, "utf8"), `enc:${keychain.value}`);
});
