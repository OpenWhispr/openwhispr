const fs = require("fs");
const path = require("path");

// Main's side of the accounts switch (src/config/accounts.ts explains it). main.js
// configures it before anything reads a credential: on only when
// OPENWHISPR_ACCOUNTS=on. Main has loaded the repository's .env into process.env
// by then in development; a packaged app reads the value its renderer was built
// with from runtime-env.json (src/vite.config.mjs writes it), so main and the
// renderer agree. With accounts off, tokenStore holds no OpenWhispr session, so
// nothing main does carries one to OpenWhispr's servers.
//
// On until configured, so code that never runs main.js (tests, tools) behaves
// as upstream.
const RUNTIME_ENV = path.join(__dirname, "..", "dist", "runtime-env.json");

function readBuiltValue() {
  try {
    return JSON.parse(fs.readFileSync(RUNTIME_ENV, "utf8")).OPENWHISPR_ACCOUNTS ?? null;
  } catch {
    return null;
  }
}

function readConfiguredAccounts({ env = process.env, readBuilt = readBuiltValue } = {}) {
  return (env.OPENWHISPR_ACCOUNTS ?? readBuilt()) === "on";
}

let enabled = true;

function configureAccounts(value = readConfiguredAccounts()) {
  enabled = value === true;
  return enabled;
}

function accountsEnabled() {
  return enabled;
}

module.exports = { accountsEnabled, configureAccounts, readConfiguredAccounts };
