#!/usr/bin/env node
/**
 * Runs electron-builder with a per-build version stamp so every local build
 * is distinguishable (installer filename, About dialog, app.getVersion()).
 *
 * The base version from package.json gets a `-local.<yyyymmddHHMM>` semver
 * prerelease suffix computed at build time. package.json itself is never
 * modified — the version is injected via electron-builder's extraMetadata.
 *
 * Usage: node scripts/build-local.js --win   (extra args pass through)
 */

const { execSync } = require("child_process");
const pkg = require("../package.json");

const baseVersion = pkg.version.split("-")[0];
const now = new Date();
const pad = (n) => String(n).padStart(2, "0");
// Single numeric identifier (no leading zero) to stay valid semver.
const stamp = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}${pad(
  now.getHours()
)}${pad(now.getMinutes())}`;
const version = `${baseVersion}-local.${stamp}`;

const passThroughArgs = process.argv.slice(2).join(" ");
const command = `npx electron-builder ${passThroughArgs} -c.extraMetadata.version=${version}`;

console.log(`Building with version ${version}`);
execSync(command, { stdio: "inherit" });
