const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const tokenStorePath = require.resolve("../../src/helpers/tokenStore");
const secretCryptoPath = require.resolve("../../src/helpers/secretCrypto");
const originalLoad = Module._load;
const TOKEN = "session-token.abc%3D";

// Each launch is a fresh start of the app over the same userData folder, with the real
// secretCrypto over a keychain that is there or not.
function setup(t) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-token-store-"));
  const file = path.join(userData, "auth-token.bin");
  let storedKey = null;
  const forget = () => {
    delete require.cache[tokenStorePath];
    delete require.cache[secretCryptoPath];
  };
  t.after(() => {
    Module._load = originalLoad;
    forget();
    fs.rmSync(userData, { recursive: true, force: true });
  });
  const launch = ({ keychain }) => {
    forget();
    Module._load = function loadWithStubs(request, parent, isMain) {
      if (parent?.filename === tokenStorePath || parent?.filename === secretCryptoPath) {
        if (request === "electron") {
          return {
            app: { getPath: () => userData },
            safeStorage: { isEncryptionAvailable: () => false },
          };
        }
        if (request === "./debugLogger") return { error() {}, warn() {}, info() {} };
        if (request === "@napi-rs/keyring") {
          if (!keychain) throw new Error("keychain unavailable");
          return {
            Entry: class {
              getPassword = () => storedKey;
              setPassword = (value) => (storedKey = value);
            },
          };
        }
      }
      return originalLoad.call(this, request, parent, isMain);
    };
    return require(tokenStorePath);
  };
  return { file, launch, replaceKey: () => (storedKey = null) };
}

test("a sign-in saved without encryption survives the keychain coming back", (t) => {
  const { file, launch } = setup(t);
  assert.equal(launch({ keychain: false }).set(TOKEN).success, true);
  assert.equal(fs.readFileSync(file, "utf8"), TOKEN);

  assert.equal(launch({ keychain: true }).get(), TOKEN);
  assert.equal(fs.readFileSync(file).includes(TOKEN), false, "the saved copy is encrypted again");
  assert.equal(launch({ keychain: true }).get(), TOKEN);
});

test("a sign-in that can't be encrypted again is still used", (t) => {
  const { file, launch } = setup(t);
  launch({ keychain: false }).set(TOKEN);
  const store = launch({ keychain: true });
  t.mock.method(fs, "writeFileSync", () => {
    throw new Error("disk full");
  });
  assert.equal(store.get(), TOKEN);
  assert.equal(fs.readFileSync(file, "utf8"), TOKEN);
});

test("a sign-in encrypted with a key that is gone reads as signed out and is left alone", (t) => {
  const { file, launch, replaceKey } = setup(t);
  launch({ keychain: true }).set(TOKEN);
  const saved = fs.readFileSync(file);
  replaceKey();
  assert.equal(launch({ keychain: true }).get(), null);
  assert.deepEqual(fs.readFileSync(file), saved);
});

// While the keychain is locked, the encrypted token stays untouched on disk and is reported as
// locked (never exposed as raw binary ciphertext in Authorization headers).
test("an encrypted sign-in is neither dropped, rewritten, nor exposed as binary while the keychain is away", (t) => {
  const { file, launch } = setup(t);
  launch({ keychain: true }).set(TOKEN);
  const saved = fs.readFileSync(file);
  const lockedStore = launch({ keychain: false });
  assert.equal(lockedStore.get(), null);
  assert.equal(lockedStore.getState().locked, true);
  assert.equal(lockedStore.beginDeviceErase(lockedStore.getState().generation), false);
  assert.deepEqual(fs.readFileSync(file), saved);
  const unlockedStore = launch({ keychain: true });
  assert.equal(unlockedStore.get(), TOKEN);
  assert.equal(unlockedStore.getState().locked, undefined);
});

test("a zero-byte auth-token.bin reads cleanly as signed out without decrypting", (t) => {
  const { file, launch } = setup(t);
  fs.writeFileSync(file, Buffer.alloc(0));
  const store = launch({ keychain: true });
  assert.equal(store.get(), null);
  assert.equal(store.getState().locked, undefined);
});

test("keychain ACL error with safeStorage fallback reports locked without overwriting key or token", (t) => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-token-store-acl-"));
  const file = path.join(userData, "auth-token.bin");
  let storedKey = null;
  let setPasswordCalls = 0;
  const forget = () => {
    delete require.cache[tokenStorePath];
    delete require.cache[secretCryptoPath];
  };
  t.after(() => {
    Module._load = originalLoad;
    forget();
    fs.rmSync(userData, { recursive: true, force: true });
  });

  const launch = ({ aclError = false, safeStorageDecryptFails = false } = {}) => {
    forget();
    Module._load = function loadWithStubs(request, parent, isMain) {
      if (parent?.filename === tokenStorePath || parent?.filename === secretCryptoPath) {
        if (request === "electron") {
          return {
            app: { getPath: () => userData },
            safeStorage: {
              isEncryptionAvailable: () => true,
              encryptString: (str) => Buffer.from(`ss:${str}`, "utf8"),
              decryptString: (buf) => {
                if (safeStorageDecryptFails) throw new Error("safeStorage locked");
                const text = buf.toString("utf8");
                if (!text.startsWith("ss:")) throw new Error("not a safeStorage blob");
                return text.slice(3);
              },
            },
          };
        }
        if (request === "./debugLogger") return { error() {}, warn() {}, info() {} };
        if (request === "@napi-rs/keyring") {
          return {
            Entry: class {
              getPassword = () => {
                if (aclError) throw new Error("PlatformFailure: User interaction is not allowed");
                return storedKey;
              };
              setPassword = (value) => {
                setPasswordCalls += 1;
                storedKey = value;
              };
            },
          };
        }
      }
      return originalLoad.call(this, request, parent, isMain);
    };
    return require(tokenStorePath);
  };

  // Normal sign-in creates keychain master key + safeStorage backup + encrypted token.
  assert.equal(launch().set(TOKEN).success, true);
  const originalKey = storedKey;
  const savedToken = fs.readFileSync(file);
  const backupFile = path.join(userData, "secure-keys", "master-key-backup.enc");
  const savedBackup = fs.readFileSync(backupFile);
  assert.equal(setPasswordCalls, 1);

  // Update triggers ACL error on keychain while safeStorage backup is also locked:
  // must NOT overwrite key/backup, must report locked, and must block device erase.
  const lockedStore = launch({ aclError: true, safeStorageDecryptFails: true });
  assert.equal(lockedStore.get(), null);
  assert.equal(lockedStore.getState().locked, true);
  assert.equal(lockedStore.beginDeviceErase(lockedStore.getState().generation), false);
  assert.equal(setPasswordCalls, 1);
  assert.equal(storedKey, originalKey);
  assert.deepEqual(fs.readFileSync(file), savedToken);
  assert.deepEqual(fs.readFileSync(backupFile), savedBackup);

  // When safeStorage backup is readable, ACL error on keychain recovers seamlessly.
  const backupRecoveredStore = launch({ aclError: true, safeStorageDecryptFails: false });
  assert.equal(backupRecoveredStore.get(), TOKEN);
  assert.equal(backupRecoveredStore.getState().locked, undefined);
  assert.equal(setPasswordCalls, 1);

  // When keychain ACL is restored, token decrypts with the preserved original key.
  const unlockedStore = launch({ aclError: false });
  assert.equal(unlockedStore.get(), TOKEN);
  assert.equal(unlockedStore.getState().locked, undefined);

  // A damaged token under a healthy keychain is a sign-out, not a locked keychain.
  fs.writeFileSync(file, Buffer.alloc(savedToken.length, 1));
  const damagedStore = launch();
  assert.equal(damagedStore.get(), null);
  assert.equal(damagedStore.getState().locked, undefined);
});
