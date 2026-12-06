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
