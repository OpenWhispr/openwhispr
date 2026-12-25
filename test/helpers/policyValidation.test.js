const test = require("node:test");
const assert = require("node:assert/strict");

const { isValidPolicyShape } = require("../../src/helpers/policyValidation");

const validPolicy = () => ({
  version: 1,
  transcription: {
    allowedModes: ["openwhispr", "local"],
    allowedByokProviders: [],
  },
  llm: {
    allowedModes: ["openwhispr"],
    allowedByokProviders: ["openai"],
    allowedEnterpriseProviders: ["bedrock"],
  },
  features: { agentEnabled: true, webSearchEnabled: false },
  sharing: { externalLinkSharing: "allowed" },
  dataRetention: {
    audioRetentionMaxDays: null,
    localHistoryMode: "user_choice",
    cloudBackupAllowed: true,
  },
  minAppVersion: null,
});

test("accepts a well-formed policy", () => {
  assert.equal(isValidPolicyShape(validPolicy()), true);
});

test("meeting start validates shape while accepting future string modes", () => {
  for (const meetings of [
    undefined,
    {},
    { transcriptionStart: "automatic" },
    { transcriptionStart: "manual" },
    { transcriptionStart: "future" },
  ]) {
    assert.equal(isValidPolicyShape({ ...validPolicy(), meetings }), true);
  }
  for (const meetings of [
    null,
    [],
    true,
    "manual",
    { transcriptionStart: null },
    { transcriptionStart: 42 },
  ]) {
    assert.equal(isValidPolicyShape({ ...validPolicy(), meetings }), false);
  }
});

test("accepts special providers from the API policy contract", () => {
  const policy = validPolicy();
  policy.transcription.allowedByokProviders = ["custom"];
  policy.llm.allowedByokProviders = ["custom", "openrouter"];

  assert.equal(isValidPolicyShape(policy), true);
});

test("ignores stale additive analytics metadata", () => {
  const policy = validPolicy();
  policy.analytics = {
    enabled: false,
    provider: "legacy-server-field",
  };

  assert.equal(isValidPolicyShape(policy), true);
});

test("personal API access accepts an optional boolean", () => {
  for (const value of [undefined, true, false, null, 0, "false"]) {
    const policy = validPolicy();
    policy.features.apiAccessEnabled = value;
    assert.equal(isValidPolicyShape(policy), value === undefined || typeof value === "boolean");
  }
});

test("accepts screenContextEnabled as an optional boolean", () => {
  for (const value of [true, false]) {
    const policy = validPolicy();
    policy.features.screenContextEnabled = value;
    assert.equal(isValidPolicyShape(policy), true, String(value));
  }

  // Servers that predate the field omit it — the old-server contract.
  assert.equal(isValidPolicyShape(validPolicy()), true);
});

test("rejects a malformed screenContextEnabled", () => {
  for (const value of [null, "off", 1]) {
    const policy = validPolicy();
    policy.features.screenContextEnabled = value;
    assert.equal(isValidPolicyShape(policy), false, String(value));
  }
});

test("accepts desktopControlEnabled as an optional boolean and rejects malformed values", () => {
  for (const value of [undefined, true, false, null, "off", 1]) {
    const policy = validPolicy();
    policy.features.desktopControlEnabled = value;
    assert.equal(
      isValidPolicyShape(policy),
      value === undefined || typeof value === "boolean",
      String(value)
    );
  }
});

test("accepts requiredLocalModels as an optional string list", () => {
  for (const value of [[], ["base"], ["base", "parakeet-tdt-0.6b-v3"]]) {
    const policy = validPolicy();
    policy.requiredLocalModels = value;
    assert.equal(isValidPolicyShape(policy), true, JSON.stringify(value));
  }

  // Servers that predate the field omit it — the old-server contract.
  assert.equal(isValidPolicyShape(validPolicy()), true);
});

test("accepts unknown-but-string required model ids — shape-only forward compat", () => {
  // A future model id added server-side must not make this build discard the
  // entire managed policy; enforcement filters unknown ids instead.
  const policy = validPolicy();
  policy.requiredLocalModels = ["a-model-from-the-future"];
  assert.equal(isValidPolicyShape(policy), true);
});

test("rejects a malformed requiredLocalModels", () => {
  for (const value of ["base", [42], [null], [{ id: "base" }], {}]) {
    const policy = validPolicy();
    policy.requiredLocalModels = value;
    assert.equal(isValidPolicyShape(policy), false, JSON.stringify(value));
  }
});

test("tolerates the retired memoryEnabled flag", () => {
  // Older API versions still send it after memory was removed
  // (openwhispr-api#243); the app ignores it, so it must not invalidate a policy.
  for (const value of [true, false]) {
    const policy = validPolicy();
    policy.features.memoryEnabled = value;
    assert.equal(isValidPolicyShape(policy), true, String(value));
  }
});

test("requires the supported policy schema version", () => {
  for (const version of [undefined, null, 0, 2, "1"]) {
    const policy = validPolicy();
    policy.version = version;
    assert.equal(isValidPolicyShape(policy), false, String(version));
  }
});

test("accepts empty allowlists", () => {
  const policy = validPolicy();
  policy.transcription.allowedModes = [];
  policy.llm.allowedModes = [];
  policy.llm.allowedEnterpriseProviders = [];
  assert.equal(isValidPolicyShape(policy), true);
});

test("rejects unknown modes and enterprise providers", () => {
  const cases = [
    [
      "transcription.allowedModes",
      (policy) => policy.transcription.allowedModes.push("future-mode"),
    ],
    ["llm.allowedModes", (policy) => policy.llm.allowedModes.push("future-mode")],
    [
      "transcription.allowedEnterpriseProviders",
      (policy) => (policy.transcription.allowedEnterpriseProviders = ["bedrock"]),
    ],
    [
      "llm.allowedEnterpriseProviders",
      (policy) => policy.llm.allowedEnterpriseProviders.push("future-enterprise"),
    ],
  ];

  for (const [label, mutate] of cases) {
    const policy = validPolicy();
    mutate(policy);
    assert.equal(isValidPolicyShape(policy), false, label);
  }
});

test("enterprise transcription is additive within policy v1", () => {
  const withEnterprise = validPolicy();
  withEnterprise.transcription.allowedModes.push("enterprise");
  withEnterprise.transcription.allowedEnterpriseProviders = ["azure"];
  assert.equal(isValidPolicyShape(withEnterprise), true);

  // Absent on older servers; absent means none.
  const withoutField = validPolicy();
  delete withoutField.transcription.allowedEnterpriseProviders;
  assert.equal(isValidPolicyShape(withoutField), true);
});

test("accepts unknown BYOK provider ids — shape-only forward compat", () => {
  // The server enum can only grow once desktops in the field tolerate ids they
  // do not know; discarding the whole policy here would fail cloud
  // transcription closed for every managed user on the older build.
  const policy = validPolicy();
  policy.transcription.allowedByokProviders = ["openai", "future-stt"];
  policy.llm.allowedByokProviders = ["future-llm"];
  assert.equal(isValidPolicyShape(policy), true);
});

test("rejects malformed BYOK provider lists", () => {
  for (const value of ["openai", [42], [null], [""], [{ id: "openai" }], {}]) {
    for (const scope of ["transcription", "llm"]) {
      const policy = validPolicy();
      policy[scope].allowedByokProviders = value;
      assert.equal(isValidPolicyShape(policy), false, `${scope}: ${JSON.stringify(value)}`);
    }
  }
});

test("rejects a missing or non-object policy", () => {
  assert.equal(isValidPolicyShape(undefined), false);
  assert.equal(isValidPolicyShape(null), false);
  assert.equal(isValidPolicyShape("managed"), false);
  assert.equal(isValidPolicyShape(42), false);
});

test("rejects a policy missing a scope", () => {
  for (const scope of ["transcription", "llm"]) {
    const policy = validPolicy();
    delete policy[scope];
    assert.equal(isValidPolicyShape(policy), false, `missing ${scope}`);
  }
});

test("rejects non-array allowlists the renderer dereferences", () => {
  for (const [scope, field] of [
    ["transcription", "allowedModes"],
    ["transcription", "allowedByokProviders"],
    ["llm", "allowedModes"],
    ["llm", "allowedByokProviders"],
    ["llm", "allowedEnterpriseProviders"],
  ]) {
    const policy = validPolicy();
    policy[scope][field] = "openwhispr";
    assert.equal(isValidPolicyShape(policy), false, `${scope}.${field} as string`);
    delete policy[scope][field];
    assert.equal(isValidPolicyShape(policy), false, `${scope}.${field} missing`);
  }
});

test("rejects missing or mistyped feature flags", () => {
  for (const field of ["agentEnabled", "webSearchEnabled"]) {
    const policy = validPolicy();
    policy.features[field] = "true";
    assert.equal(isValidPolicyShape(policy), false, `features.${field} as string`);
    delete policy.features[field];
    assert.equal(isValidPolicyShape(policy), false, `features.${field} missing`);
  }
  const policy = validPolicy();
  delete policy.features;
  assert.equal(isValidPolicyShape(policy), false, "features missing");
});

test("rejects unknown sharing and local-history modes", () => {
  const badSharing = validPolicy();
  badSharing.sharing.externalLinkSharing = "everyone";
  assert.equal(isValidPolicyShape(badSharing), false);

  const noSharing = validPolicy();
  delete noSharing.sharing;
  assert.equal(isValidPolicyShape(noSharing), false);

  const badHistory = validPolicy();
  badHistory.dataRetention.localHistoryMode = "sometimes";
  assert.equal(isValidPolicyShape(badHistory), false);
});

test("rejects mistyped retention fields", () => {
  const badBackup = validPolicy();
  badBackup.dataRetention.cloudBackupAllowed = "no";
  assert.equal(isValidPolicyShape(badBackup), false);

  const badDays = validPolicy();
  badDays.dataRetention.audioRetentionMaxDays = "30";
  assert.equal(isValidPolicyShape(badDays), false);

  const cappedDays = validPolicy();
  cappedDays.dataRetention.audioRetentionMaxDays = 30;
  assert.equal(isValidPolicyShape(cappedDays), true);

  for (const value of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    const policy = validPolicy();
    policy.dataRetention.audioRetentionMaxDays = value;
    assert.equal(isValidPolicyShape(policy), false, String(value));
  }
});

test("accepts null or canonical minAppVersion, rejects malformed versions", () => {
  const versioned = validPolicy();
  versioned.minAppVersion = "1.8.0";
  assert.equal(isValidPolicyShape(versioned), true);

  const badVersion = validPolicy();
  badVersion.minAppVersion = 1.8;
  assert.equal(isValidPolicyShape(badVersion), false);

  for (const value of ["1.8", "01.8.1", "1.8.1-beta.1", "required"]) {
    const policy = validPolicy();
    policy.minAppVersion = value;
    assert.equal(isValidPolicyShape(policy), false, value);
  }

  const noVersion = validPolicy();
  delete noVersion.minAppVersion;
  assert.equal(isValidPolicyShape(noVersion), false);
});

test("meeting and upload controls are optional booleans for backward compatibility", () => {
  for (const key of ["meetingRecordingEnabled", "audioUploadEnabled"]) {
    for (const value of [true, false]) {
      const policy = validPolicy();
      policy.features[key] = value;
      assert.equal(isValidPolicyShape(policy), true);
    }
    for (const value of ["false", 0, null]) {
      const policy = validPolicy();
      policy.features[key] = value;
      assert.equal(isValidPolicyShape(policy), false);
    }
  }
});

test("update policy is additive and future string modes do not invalidate managed policy", () => {
  for (const updates of [
    undefined,
    {},
    { mode: "user_choice" },
    { mode: "always_on" },
    { mode: "it_managed" },
    { mode: "future_mode" },
  ]) {
    assert.equal(isValidPolicyShape({ ...validPolicy(), updates }), true);
  }
  for (const updates of [null, [], "it_managed", { mode: 1 }, { mode: null }]) {
    assert.equal(isValidPolicyShape({ ...validPolicy(), updates }), false);
  }
});

test("meeting attendee policy accepts additive string fields and rejects invalid shapes", () => {
  for (const meetings of [
    {},
    { externalAttendees: "future" },
    { participantNotification: "future" },
    { internalDomains: [] },
    { externalAttendees: "blocked", internalDomains: ["example.com"] },
  ])
    assert.equal(isValidPolicyShape({ ...validPolicy(), meetings }), true);
  for (const meetings of [
    { externalAttendees: false },
    { participantNotification: false },
    { participantNotification: null },
    { internalDomains: "example.com" },
    { internalDomains: [null] },
  ])
    assert.equal(isValidPolicyShape({ ...validPolicy(), meetings }), false);
});
