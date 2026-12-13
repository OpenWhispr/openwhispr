const test = require("node:test");
const assert = require("node:assert/strict");

const {
  classifyTransientNetworkCode,
  closedBeforeReady,
  connectTimeoutError,
  tagWebSocketError,
} = require("../../src/helpers/streamingCloseError");

test("classifyTransientNetworkCode does not retry MEETING_GEMINI_* HTTP 503 refusals", () => {
  for (const code of ["MEETING_GEMINI_UNAVAILABLE", "MEETING_GEMINI_DISABLED"]) {
    const err = Object.assign(new Error("Gemini meeting unavailable"), { status: 503, code });
    assert.equal(classifyTransientNetworkCode(err), null, code);
  }
  for (const code of ["POLICY_BLOCKED", "DEVICE_POLICY_DENIED", "AUTH_EXPIRED"]) {
    const err = Object.assign(new Error("Refused"), { status: 503, code });
    assert.equal(classifyTransientNetworkCode(err), null, code);
  }
  assert.equal(
    classifyTransientNetworkCode(
      Object.assign(new Error("Gateway overloaded"), { status: 503, code: "SERVER_BUSY" })
    ),
    "UPSTREAM_UNAVAILABLE"
  );
  assert.equal(
    classifyTransientNetworkCode(Object.assign(new Error("Bad gateway"), { status: 502 })),
    "UPSTREAM_UNAVAILABLE"
  );
});

test("connectTimeoutError, closedBeforeReady, and tagWebSocketError attach transient networkCode", () => {
  const timeoutErr = connectTimeoutError("Gemini Live connection timeout");
  assert.equal(timeoutErr.networkCode, "ETIMEDOUT");
  assert.equal(classifyTransientNetworkCode(timeoutErr), "ETIMEDOUT");

  assert.equal(closedBeforeReady("closed 1006", 1006).networkCode, "ECONNRESET");
  assert.equal(closedBeforeReady("closed 1012", 1012).networkCode, "UPSTREAM_UNAVAILABLE");
  assert.equal(closedBeforeReady("closed 1013", 1013).networkCode, "UPSTREAM_UNAVAILABLE");
  assert.equal(closedBeforeReady("closed 1008", 1008).networkCode, undefined);

  const wsErr = tagWebSocketError(new Error("Unexpected server response: 503"));
  assert.equal(wsErr.networkCode, "UPSTREAM_UNAVAILABLE");
  const wsNonTransient = tagWebSocketError(new Error("Unexpected server response: 403"));
  assert.equal(wsNonTransient.networkCode, undefined);
});
