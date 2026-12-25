const test = require("node:test");
const assert = require("node:assert/strict");
const { isWebSearchAllowed } = require("../../src/stores/policyRules.ts");

const managed = (allowedModes, allowedEnterpriseProviders) => ({
  status: "managed",
  appVersion: "1.12.3",
  policy: {
    llm: { allowedModes, allowedByokProviders: [], allowedEnterpriseProviders },
    features: { agentEnabled: true, webSearchEnabled: true, screenContextEnabled: true },
  },
});

test("web search is off when Anthropic is allowed and OpenWhispr's hosted processing isn't", () => {
  assert.equal(isWebSearchAllowed(managed(["enterprise"], ["anthropic"])), false);
  assert.equal(isWebSearchAllowed(managed(["enterprise", "local"], ["anthropic"])), false);
  assert.equal(
    isWebSearchAllowed(managed(["enterprise", "providers"], ["anthropic", "bedrock"])),
    false
  );
});

test("web search stays on for workspaces without that restriction", () => {
  assert.equal(isWebSearchAllowed(managed(["enterprise"], ["bedrock"])), true);
  assert.equal(isWebSearchAllowed(managed(["local"], [])), true);
  assert.equal(isWebSearchAllowed(managed(["local"], ["anthropic"])), true);
  assert.equal(isWebSearchAllowed(managed(["openwhispr", "enterprise"], ["anthropic"])), true);
  assert.equal(isWebSearchAllowed({ status: "unmanaged", policy: null, appVersion: null }), true);
});
