const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { Readable } = require("node:stream");
const tar = require("tar");
const { readBzip2Tar } = require("../../src/helpers/bzip2Tar");
const { valid } = require("../fixtures/model-archives.json");

test("archive verification rejects a source close error after tar finishes listing", async (t) => {
  const listed = Promise.withResolvers();
  const closeError = Object.assign(new Error("Could not close archive"), { code: "EIO" });
  const source = Readable.from([Buffer.from(valid, "base64")], {
    destroy(error, callback) {
      listed.promise.then(() => callback(error || closeError));
    },
  });
  t.mock.method(fs, "createReadStream", () => source);

  const verification = readBzip2Tar("model.tar.bz2", async (input) => {
    try {
      await tar.list({ input, strict: true });
    } finally {
      listed.resolve();
    }
  });
  await assert.rejects(verification, (error) => error === closeError);
});
