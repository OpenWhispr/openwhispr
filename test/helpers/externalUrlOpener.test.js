const test = require("node:test");
const { afterEach } = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const childProcess = require("node:child_process");

const openerModulePath = require.resolve("../../src/helpers/externalUrlOpener");
const originalLoad = Module._load;
const originalPlatform = process.platform;

function setPlatform(platform) {
  Object.defineProperty(process, "platform", { value: platform, configurable: true });
}

function loadOpener() {
  delete require.cache[openerModulePath];
  const spawnCalls = [];
  const openExternalCalls = [];

  Module._load = function loadWithMocks(request, parent, isMain) {
    if (request === "electron") {
      return {
        shell: {
          openExternal: (url) => {
            openExternalCalls.push(url);
            return Promise.resolve();
          },
        },
      };
    }
    if (request === "child_process") {
      return { ...childProcess, spawn: (...args) => spawnCalls.push(args) };
    }
    return originalLoad(request, parent, isMain);
  };

  try {
    const { openExternalUrl } = require(openerModulePath);
    return { openExternalUrl, spawnCalls, openExternalCalls };
  } finally {
    Module._load = originalLoad;
  }
}

afterEach(() => {
  Module._load = originalLoad;
  setPlatform(originalPlatform);
});

for (const platform of ["win32", "darwin", "linux"]) {
  test(`${platform} opens URLs through shell.openExternal`, async () => {
    setPlatform(platform);
    const { openExternalUrl, spawnCalls, openExternalCalls } = loadOpener();
    const urls = [
      "https://example.com/meeting",
      "https://zoom.us/j/123?pwd=abc",
      "https://teams.microsoft.com/l/meetup-join/19%3a#fragment",
      "msteams:/l/meetup-join/19",
    ];

    for (const url of urls) await openExternalUrl(url);

    assert.deepEqual(openExternalCalls, urls);
    assert.equal(spawnCalls.length, 0);
  });
}

test("invalid URLs reject without launching anything", async () => {
  const { openExternalUrl, spawnCalls, openExternalCalls } = loadOpener();

  for (const invalid of ["not a url", "\\\\attacker.example\\share\\payload.exe", ""]) {
    await assert.rejects(openExternalUrl(invalid), TypeError);
  }

  assert.equal(spawnCalls.length, 0);
  assert.equal(openExternalCalls.length, 0);
});
