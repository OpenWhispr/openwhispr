const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const tokenStorePath = require.resolve("../../src/helpers/tokenStore.js");
const switchPath = require.resolve("../../src/helpers/accountsSwitch.js");

function loadTokenStore(userData) {
  const originalLoad = Module._load;
  Module._load = function load(request, parent, isMain) {
    if (request === "electron") return { app: { getPath: () => userData } };
    if (request === "./secretCrypto") return { isAvailable: () => false };
    if (request === "./debugLogger") return { error() {}, warn() {}, debug() {} };
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    delete require.cache[tokenStorePath];
    return require(tokenStorePath);
  } finally {
    Module._load = originalLoad;
  }
}

test("with accounts off main holds no OpenWhispr session and takes no new one", (t) => {
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), "token-store-"));
  t.after(() => fs.rmSync(userData, { recursive: true, force: true }));
  fs.writeFileSync(path.join(userData, "auth-token.bin"), "saved-before");

  const accountsSwitch = require(switchPath);
  accountsSwitch.configureAccounts(false);
  t.after(() => accountsSwitch.configureAccounts(true));
  const tokenStore = loadTokenStore(userData);

  assert.equal(tokenStore.accountsDisabled(), true);
  assert.equal(tokenStore.get(), null);
  assert.equal(tokenStore.getState().token, null);
  const result = tokenStore.set("new-token");
  assert.equal(result.success, false);
  assert.equal(result.code, "ACCOUNTS_DISABLED");
  // The session saved earlier stays on disk for turning accounts back on.
  assert.equal(fs.readFileSync(path.join(userData, "auth-token.bin"), "utf8"), "saved-before");

  accountsSwitch.configureAccounts(true);
  assert.equal(tokenStore.accountsDisabled(), false);
  assert.equal(tokenStore.get(), "saved-before");
});
