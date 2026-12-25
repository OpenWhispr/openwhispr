const test = require("node:test");
const assert = require("node:assert/strict");

const {
  CLIENT_CAPABILITIES,
  POLICY_CAPABILITY_VERSION,
  WORKSPACE_ID_HEADER,
  WORKSPACE_REMOVAL_CAPABILITY,
  withPolicyRequestHeaders,
  withWorkspaceHeader,
} = require("../../src/helpers/policyRequestHeaders");

const WORKSPACE_ID = "6f0c1d9e-2b7a-4c1e-9f3d-8a5b4c3d2e1f";

test("adds the exact policy capability, canonical app version and client capability headers", () => {
  assert.equal(POLICY_CAPABILITY_VERSION, "1");
  assert.equal(
    CLIENT_CAPABILITIES,
    "orukeet,orukeet-pipeline-v2,orukeet-language-routing,enterprise-audio-v1,private-workspace-placement,managed-anthropic,gemini-gateway-v1,participant-notice-v1,meeting-gemini-v1"
  );
  assert.deepEqual(withPolicyRequestHeaders({ Authorization: "Bearer token" }, "1.8.1"), {
    Authorization: "Bearer token",
    "x-openwhispr-policy-version": "1",
    "x-openwhispr-version": "1.8.1",
    "x-openwhispr-capabilities":
      "orukeet,orukeet-pipeline-v2,orukeet-language-routing,enterprise-audio-v1,private-workspace-placement,managed-anthropic,gemini-gateway-v1,participant-notice-v1,meeting-gemini-v1",
  });
});

test("does not allow callers to override desktop policy capability headers", () => {
  assert.deepEqual(
    withPolicyRequestHeaders(
      {
        "x-openwhispr-policy-version": "2",
        "x-openwhispr-version": "0.0.1",
        "x-openwhispr-capabilities": "",
      },
      "1.8.1"
    ),
    {
      "x-openwhispr-policy-version": "1",
      "x-openwhispr-version": "1.8.1",
      "x-openwhispr-capabilities":
        "orukeet,orukeet-pipeline-v2,orukeet-language-routing,enterprise-audio-v1,private-workspace-placement,managed-anthropic,gemini-gateway-v1,participant-notice-v1,meeting-gemini-v1",
    }
  );
});

test("rejects a non-canonical app version instead of advertising a malformed client", () => {
  assert.throws(() => withPolicyRequestHeaders({}, "1.8"), /canonical app version/i);
  assert.throws(() => withPolicyRequestHeaders({}, "1.8.1-beta.1"), /canonical app version/i);
});

test("names the active workspace, so the API checks that workspace's plan", () => {
  assert.equal(WORKSPACE_ID_HEADER, "x-openwhispr-workspace-id");
  assert.deepEqual(
    withPolicyRequestHeaders({ Authorization: "Bearer token" }, "1.8.1", WORKSPACE_ID),
    {
      Authorization: "Bearer token",
      "x-openwhispr-policy-version": "1",
      "x-openwhispr-version": "1.8.1",
      "x-openwhispr-capabilities": CLIENT_CAPABILITIES,
      "x-openwhispr-workspace-id": WORKSPACE_ID,
    }
  );
});

test("without an active workspace no workspace header is sent", () => {
  for (const workspaceId of [undefined, null, ""]) {
    const headers = withPolicyRequestHeaders({}, "1.8.1", workspaceId);
    assert.equal(WORKSPACE_ID_HEADER in headers, false, String(workspaceId));
  }
  assert.deepEqual(withWorkspaceHeader({ Authorization: "Bearer token" }, null), {
    Authorization: "Bearer token",
  });
});

test("the usage request takes the workspace header without the policy headers", () => {
  assert.deepEqual(withWorkspaceHeader({ Authorization: "Bearer token" }, WORKSPACE_ID), {
    Authorization: "Bearer token",
    "x-openwhispr-workspace-id": WORKSPACE_ID,
  });
});

test("extra capabilities append to x-openwhispr-capabilities without mutating defaults", () => {
  const headers = withPolicyRequestHeaders({}, "1.12.7", null, [WORKSPACE_REMOVAL_CAPABILITY]);
  assert.equal(
    headers["x-openwhispr-capabilities"],
    `${CLIENT_CAPABILITIES},${WORKSPACE_REMOVAL_CAPABILITY}`
  );
  assert.equal(
    withPolicyRequestHeaders({}, "1.12.7")["x-openwhispr-capabilities"],
    CLIENT_CAPABILITIES
  );
});
