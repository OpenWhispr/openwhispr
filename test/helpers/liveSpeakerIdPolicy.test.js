const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../src/helpers/liveSpeakerIdPolicy.js");

test("native system audio (macOS tap) supports live speaker identification", async () => {
  const { supportsLiveSpeakerIdentification } = await load();

  assert.equal(supportsLiveSpeakerIdentification("native"), true);
});

test("loopback system audio does not identify speakers", async () => {
  const { supportsLiveSpeakerIdentification } = await load();

  assert.equal(supportsLiveSpeakerIdentification("loopback"), false);
});

test("unsupported mode never identifies speakers", async () => {
  const { supportsLiveSpeakerIdentification } = await load();

  assert.equal(supportsLiveSpeakerIdentification("unsupported"), false);
});

test("missing mode never identifies speakers", async () => {
  const { supportsLiveSpeakerIdentification } = await load();

  assert.equal(supportsLiveSpeakerIdentification(undefined), false);
  assert.equal(supportsLiveSpeakerIdentification(null), false);
});
