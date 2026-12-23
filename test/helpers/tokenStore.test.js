const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const tokenStorePath = require.resolve("../../src/helpers/tokenStore");
const originalLoad = Module._load;

// Each call is a fresh app launch over the same userData folder.
function setup(t) {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-token-store-"));
  const file = path.join(userData, "auth-token.bin");
  t.after(() => {
    Module._load = originalLoad;
    delete require.cache[tokenStorePath];
    fs.rmSync(userData, { recursive: true, force: true });
  });
  const launch = ({ encrypted }) => {
    delete require.cache[tokenStorePath];
    Module._load = function loadWithStubs(request, parent, isMain) {
      if (parent?.filename === tokenStorePath) {
        if (request === "electron") return { app: { getPath: () => userData } };
        if (request === "./debugLogger") return { error() {} };
        if (request === "./secretCrypto") {
          return {
            isAvailable: () => encrypted,
            encrypt: (text) => Buffer.from([0xff, ...Buffer.from(text)]),
            decrypt: (blob) => {
              if (blob[0] !== 0xff) throw new Error("Ciphertext does not appear to be encrypted.");
              return { value: blob.subarray(1).toString("utf8"), needsReencrypt: false };
            },
          };
        }
      }
      return originalLoad.call(this, request, parent, isMain);
    };
    return require(tokenStorePath);
  };
  return { file, launch };
}

test("a sign-in saved without encryption survives encryption coming back", (t) => {
  const { file, launch } = setup(t);
  assert.equal(launch({ encrypted: false }).set("session-token.abc%3D").success, true);
  assert.equal(fs.readFileSync(file, "utf8"), "session-token.abc%3D");

  assert.equal(launch({ encrypted: true }).get(), "session-token.abc%3D");
  assert.equal(fs.readFileSync(file)[0], 0xff, "the saved copy is encrypted again");
  assert.equal(launch({ encrypted: true }).get(), "session-token.abc%3D");
});

test("an encrypted sign-in is never read as text while encryption is unavailable", (t) => {
  const { file, launch } = setup(t);
  launch({ encrypted: true }).set("session-token");
  const saved = fs.readFileSync(file);

  assert.equal(launch({ encrypted: false }).get(), null);
  assert.deepEqual(fs.readFileSync(file), saved);
  assert.equal(launch({ encrypted: true }).get(), "session-token");
});

test("an unreadable saved sign-in reads as signed out", (t) => {
  const { file, launch } = setup(t);
  fs.writeFileSync(file, Buffer.from([0x01, 0x80, 0x02]));
  assert.equal(launch({ encrypted: true }).get(), null);
});
