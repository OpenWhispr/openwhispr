const test = require("node:test");
const assert = require("node:assert/strict");

const {
  accountsEnabled,
  configureAccounts,
  readConfiguredAccounts,
} = require("../../src/helpers/accountsSwitch");

test("OpenWhispr accounts are off unless OPENWHISPR_ACCOUNTS is on", () => {
  const none = () => null;
  assert.equal(readConfiguredAccounts({ env: {}, readBuilt: none }), false);
  assert.equal(
    readConfiguredAccounts({ env: { OPENWHISPR_ACCOUNTS: "" }, readBuilt: none }),
    false
  );
  assert.equal(
    readConfiguredAccounts({ env: { OPENWHISPR_ACCOUNTS: "true" }, readBuilt: none }),
    false
  );
  assert.equal(
    readConfiguredAccounts({ env: { OPENWHISPR_ACCOUNTS: "on" }, readBuilt: none }),
    true
  );
});

test("a packaged app follows the value its renderer was built with", () => {
  assert.equal(readConfiguredAccounts({ env: {}, readBuilt: () => "on" }), true);
  assert.equal(readConfiguredAccounts({ env: {}, readBuilt: () => "off" }), false);
  // The environment wins over the build, as it does for the renderer's dev server.
  assert.equal(
    readConfiguredAccounts({ env: { OPENWHISPR_ACCOUNTS: "off" }, readBuilt: () => "on" }),
    false
  );
});

test("main's switch stays on until main.js configures it", () => {
  assert.equal(accountsEnabled(), true);
  try {
    assert.equal(configureAccounts(false), false);
    assert.equal(accountsEnabled(), false);
  } finally {
    configureAccounts(true);
  }
  assert.equal(accountsEnabled(), true);
});
