#!/usr/bin/env node

// Build the platform-specific meeting chat helper binary.
// macOS uses a native Swift binary compiled from resources/macos-meeting-chat.swift.
// Windows uses a native C binary compiled from resources/windows-meeting-chat.c.

const { spawnSync } = require("child_process");
const path = require("path");

const PLATFORM_SCRIPTS = {
  darwin: "build-macos-meeting-chat.js",
  win32: "build-windows-meeting-chat.js",
};

const scriptName = PLATFORM_SCRIPTS[process.platform];
if (!scriptName) {
  process.exit(0);
}

const scriptPath = path.join(__dirname, scriptName);
const result = spawnSync(process.execPath, [scriptPath, ...process.argv.slice(2)], {
  stdio: "inherit",
});

process.exit(result.status ?? 1);
