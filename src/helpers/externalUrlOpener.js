const { shell } = require("electron");

// The one entry point for opening URLs in the user's default handler.
async function openExternalUrl(url) {
  new URL(url);
  return shell.openExternal(url);
}

module.exports = { openExternalUrl };
