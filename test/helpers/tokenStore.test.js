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
