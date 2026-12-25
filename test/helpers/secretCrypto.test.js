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

function loadSecretCrypto(t, { keychainAvailable = true, safeStorage = null } = {}) {
  delete require.cache[modulePath];
  Module._load = function loadWithStubs(request, parent, isMain) {
    if (parent?.filename === modulePath) {
      if (request === "electron") {
        return {
          app: { getPath: () => userData },
          safeStorage: safeStorage || { isEncryptionAvailable: () => false },
        };
      }
      if (request === "@napi-rs/keyring") {
        if (!keychainAvailable) throw new Error("keychain unavailable");
        return {
          Entry: class {
            getPassword() {
              return storedPassword;
            }
            setPassword(value) {
              storedPassword = value;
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

function loadIsolatedSecretCrypto(
  t,
  { dataDir, getPassword, setPassword, safeStorage = null } = {}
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
        return {
          Entry: class {
            getPassword() {
              return getPassword();
            }
            setPassword(value) {
              return setPassword(value);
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

test("keychain ACL error preserves master-key-backup.enc and recovers via safeStorage backup", (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-secret-acl-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const originalKey = crypto.randomBytes(32).toString("base64");
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (str) => Buffer.from(`enc:${str}`, "utf8"),
    decryptString: (buf) => {
      const text = buf.toString("utf8");
      if (!text.startsWith("enc:")) throw new Error("not a safeStorage blob");
      return text.slice(4);
    },
  };

  let keychainValue = originalKey;
  const firstRun = loadIsolatedSecretCrypto(t, {
    dataDir,
    getPassword: () => keychainValue,
    setPassword: (v) => {
      keychainValue = v;
    },
    safeStorage,
  });
  const ciphertext = firstRun.encrypt("session-bearer-token");
  const backupFile = path.join(dataDir, "secure-keys", "master-key-backup.enc");
  fs.mkdirSync(path.dirname(backupFile), { recursive: true });
  fs.writeFileSync(backupFile, safeStorage.encryptString(originalKey));
  const backupBefore = fs.readFileSync(backupFile);

  let setCalls = 0;
  const afterUpdate = loadIsolatedSecretCrypto(t, {
    dataDir,
    getPassword: () => {
      throw new Error("PlatformFailure: User interaction is not allowed");
    },
    setPassword: () => {
      setCalls += 1;
    },
    safeStorage,
  });

  assert.deepEqual(afterUpdate.decrypt(ciphertext), {
    value: "session-bearer-token",
    needsReencrypt: false,
  });
  assert.equal(afterUpdate.isKeychainLocked(), false);
  assert.equal(setCalls, 0, "ACL error must never overwrite the OS keychain entry");
  assert.deepEqual(
    fs.readFileSync(backupFile),
    backupBefore,
    "ACL error must never overwrite master-key-backup.enc"
  );
});

test("keychain ACL error with unreadable backup refuses to overwrite and marks keychain locked", (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-secret-locked-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const backupFile = path.join(dataDir, "secure-keys", "master-key-backup.enc");
  fs.mkdirSync(path.dirname(backupFile), { recursive: true });
  const backupBytes = Buffer.from("encrypted-backup-payload");
  fs.writeFileSync(backupFile, backupBytes);

  let setCalls = 0;
  const locked = loadIsolatedSecretCrypto(t, {
    dataDir,
    getPassword: () => {
      throw new Error("NoStorageAccess: keychain is locked");
    },
    setPassword: () => {
      setCalls += 1;
    },
    safeStorage: {
      isEncryptionAvailable: () => true,
      encryptString: (str) => Buffer.from(str, "utf8"),
      decryptString: () => {
        throw new Error("safeStorage locked");
      },
    },
  });

  assert.equal(locked.isKeychainLocked(), true);
  assert.equal(setCalls, 0, "must never overwrite keychain entry when locked");
  assert.deepEqual(
    fs.readFileSync(backupFile),
    backupBytes,
    "must never overwrite master-key-backup.enc when locked"
  );
});

test("genuine NoEntry on fresh install creates and backs up master key normally", (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-secret-fresh-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  let savedKey = null;
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (str) => Buffer.from(`enc:${str}`, "utf8"),
    decryptString: (buf) => buf.toString("utf8").slice(4),
  };

  const fresh = loadIsolatedSecretCrypto(t, {
    dataDir,
    getPassword: () => {
      throw Object.assign(new Error("No matching entry found in secure storage"), {
        code: "NoEntry",
      });
    },
    setPassword: (value) => {
      savedKey = value;
    },
    safeStorage,
  });

  const blob = fresh.encrypt("fresh-secret");
  assert.equal(fresh.isKeychainLocked(), false);
  assert.ok(savedKey, "fresh install writes generated key to keychain");
  assert.equal(Buffer.byteLength(savedKey, "base64"), 32);
  assert.deepEqual(fresh.decrypt(blob), { value: "fresh-secret", needsReencrypt: false });
  const backupFile = path.join(dataDir, "secure-keys", "master-key-backup.enc");
  assert.equal(fs.existsSync(backupFile), true);
  assert.equal(safeStorage.decryptString(fs.readFileSync(backupFile)), savedKey);
});

test("missing keychain entry with existing backup recovers without overwriting backup", (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-secret-backup-recover-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const originalKey = crypto.randomBytes(32).toString("base64");
  const safeStorage = {
    isEncryptionAvailable: () => true,
    encryptString: (str) => Buffer.from(`enc:${str}`, "utf8"),
    decryptString: (buf) => buf.toString("utf8").slice(4),
  };
  const backupFile = path.join(dataDir, "secure-keys", "master-key-backup.enc");
  fs.mkdirSync(path.dirname(backupFile), { recursive: true });
  fs.writeFileSync(backupFile, safeStorage.encryptString(originalKey));
  const backupBefore = fs.readFileSync(backupFile);

  let restoredKey = null;
  const recovered = loadIsolatedSecretCrypto(t, {
    dataDir,
    getPassword: () => null,
    setPassword: (value) => {
      restoredKey = value;
    },
    safeStorage,
  });

  const blob = recovered.encrypt("kept-secret");
  assert.equal(restoredKey, originalKey, "restores original key instead of generating a new one");
  assert.deepEqual(fs.readFileSync(backupFile), backupBefore);
  assert.deepEqual(recovered.decrypt(blob), { value: "kept-secret", needsReencrypt: false });
});

test("missing keychain entry with unreadable backup refuses to overwrite", (t) => {
  const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-secret-backup-locked-"));
  t.after(() => fs.rmSync(dataDir, { recursive: true, force: true }));

  const backupFile = path.join(dataDir, "secure-keys", "master-key-backup.enc");
  fs.mkdirSync(path.dirname(backupFile), { recursive: true });
  const backupBefore = Buffer.from("undecryptable-backup");
  fs.writeFileSync(backupFile, backupBefore);

  let setCalls = 0;
  const instance = loadIsolatedSecretCrypto(t, {
    dataDir,
    getPassword: () => null,
    setPassword: () => {
      setCalls += 1;
    },
    safeStorage: { isEncryptionAvailable: () => false },
  });

  assert.equal(instance.isKeychainLocked(), true);
  assert.equal(setCalls, 0);
  assert.deepEqual(fs.readFileSync(backupFile), backupBefore);
});
