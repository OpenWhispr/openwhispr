const { shell } = require("electron");

async function openExternalUrl(url) {
  new URL(url);
  return shell.openExternal(url);
}

module.exports = { openExternalUrl };
