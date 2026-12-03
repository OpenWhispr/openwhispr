const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const userData = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-secret-crypto-"));
const modulePath = require.resolve("../../src/helpers/secretCrypto");
const originalLoad = Module._load;
let storedPassword = null;

function loadSecretCrypto(t) {
  delete require.cache[modulePath];
  Module._load = function loadWithStubs(request, parent, isMain) {
    if (parent?.filename === modulePath) {
      if (request === "electron") {
        return {
          app: { getPath: () => userData },
          safeStorage: { isEncryptionAvailable: () => false },
        };
      }
      if (request === "@napi-rs/keyring") {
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
