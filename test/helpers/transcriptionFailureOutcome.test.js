const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../src/helpers/transcriptionFailureOutcome.js");

test("a classified provider failure keeps its fields", async () => {
  const { transcriptionFailureOutcome } = await load();
  const error = Object.assign(new Error("Mistral rejected your API key."), {
    code: "PROVIDER_AUTH_FAILED",
    messageKey: "providerErrors.authFailed",
    messageParams: { provider: "Mistral" },
    settingsTarget: "speechToText",
    technicalDetails: { status: 401 },
    surface: "transcription",
  });
  const { report, keepAudio } = transcriptionFailureOutcome(error);
  assert.equal(keepAudio, true);
  assert.equal(report.code, "PROVIDER_AUTH_FAILED");
  assert.deepEqual(report.messageParams, { provider: "Mistral" });
  assert.equal(report.settingsTarget, "speechToText");
  assert.deepEqual(report.technicalDetails, { status: 401 });
  assert.equal(report.surface, "transcription");
});

test("an unclassified failure keeps today's description", async () => {
  const { transcriptionFailureOutcome } = await load();
  const { report } = transcriptionFailureOutcome(new Error("boom"));
  assert.equal(report.description, "Transcription failed: boom");
  assert.equal(report.title, "Transcription Error");
});

test("a transcript that outlived the failure reaches the pill", async () => {
  const { transcriptionFailureOutcome } = await load();
  const error = Object.assign(new Error("Selection edit failed"), {
    selectionEditFatal: true,
    code: "SELECTION_EDIT_CAPTURE_FAILED",
  });
  assert.equal("transcript" in transcriptionFailureOutcome(error).report, false);
  Object.defineProperty(error, "transcript", { value: "kept text" });
  assert.equal(transcriptionFailureOutcome(error).report.transcript, "kept text");
});

test("a policy refusal reads as its own message, without the failure prefix", async () => {
  const { transcriptionFailureOutcome } = await load();
  const error = Object.assign(new Error("Your organization does not approve this local model."), {
    code: "POLICY_MODEL_BLOCKED",
    settingsTarget: "speechToText",
  });
  const { report, keepAudio } = transcriptionFailureOutcome(error);
  assert.equal(keepAudio, true);
  assert.equal(report.description, error.message);
  assert.equal(report.code, "POLICY_MODEL_BLOCKED");
});

test("a lost connection is reported in words, not as the network name", async () => {
  const { transcriptionFailureOutcome } = await load();
  for (const message of [
    "net::ERR_NAME_NOT_RESOLVED",
    "Error invoking remote method 'cloud-transcribe': Error: net::ERR_INTERNET_DISCONNECTED",
    "getaddrinfo ENOTFOUND api.openwhispr.com",
    "Failed to fetch",
  ]) {
    const { report, keepAudio } = transcriptionFailureOutcome(new Error(message));
    assert.equal(keepAudio, true);
    assert.equal(report.code, "OFFLINE", message);
    assert.equal(report.messageKey, "hooks.audioRecording.errorDescriptions.connectionLost");
  }
});

test("cancellations, certificate errors and classified failures stay as they are", async () => {
  const { transcriptionFailureOutcome } = await load();
  for (const message of ["net::ERR_ABORTED", "net::ERR_CERT_AUTHORITY_INVALID"]) {
    const { report } = transcriptionFailureOutcome(new Error(message));
    assert.equal(report.code, undefined, message);
    assert.equal(report.messageKey, undefined, message);
  }
  const classified = Object.assign(new Error("net::ERR_NAME_NOT_RESOLVED"), {
    code: "PROVIDER_UNREACHABLE",
    messageKey: "providerErrors.unreachable",
  });
  const { report } = transcriptionFailureOutcome(classified);
  assert.equal(report.code, "PROVIDER_UNREACHABLE");
  assert.equal(report.messageKey, "providerErrors.unreachable");
});
