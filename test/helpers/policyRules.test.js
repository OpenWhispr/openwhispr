const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../src/stores/policyRules.ts");

test("automatic meeting start fails closed until signed-in policy resolves", async () => {
  const { isMeetingAutoTranscriptionAllowed: allowed } = await load();
  for (const [status, isSignedIn, expected] of [
    ["idle", false, true],
    ["idle", true, false],
    ["unmanaged", true, true],
    ["loading", true, false],
    ["error", true, false],
    ["managed", true, false],
  ]) {
    assert.equal(allowed({ status, policy: null, appVersion: null }, isSignedIn), expected);
  }
  for (const [meetings, expected] of [
    [undefined, true],
    [{}, true],
    [{ transcriptionStart: "automatic" }, true],
    [{ transcriptionStart: "manual" }, false],
    [{ transcriptionStart: "future" }, false],
  ]) {
    const snapshot = { status: "managed", policy: { ...policy, meetings }, appVersion: "1.11.1" };
    assert.equal(allowed(snapshot, true), expected);
    for (const appVersion of [null, "1.10.0"]) {
      assert.equal(
        allowed(
          { ...snapshot, appVersion, policy: { ...snapshot.policy, minAppVersion: "1.11.1" } },
          true
        ),
        false
      );
    }
  }
});

const policy = {
  version: 1,
  transcription: {
    allowedModes: ["openwhispr", "local"],
    allowedByokProviders: ["openai"],
  },
  llm: {
    allowedModes: ["openwhispr", "providers"],
    allowedByokProviders: ["openai"],
    allowedEnterpriseProviders: [],
  },
  features: { agentEnabled: true, webSearchEnabled: true },
  sharing: { externalLinkSharing: "allowed" },
  dataRetention: {
    audioRetentionMaxDays: null,
    localHistoryMode: "user_choice",
    cloudBackupAllowed: true,
  },
  minAppVersion: null,
};

test("personal API access names its restriction only once a policy has resolved", async () => {
  const { apiAccessRestriction } = await load();
  // Idle and loading show nothing: the API refuses keys itself while access is off.
  for (const [status, expected] of [
    ["idle", null],
    ["loading", null],
    ["unmanaged", null],
    ["error", "unresolved"],
    ["managed", "unresolved"],
  ]) {
    assert.equal(apiAccessRestriction({ status, policy: null, appVersion: null }), expected);
  }
  for (const [features, expected] of [
    [{}, null],
    [{ apiAccessEnabled: true }, null],
    [{ apiAccessEnabled: false }, "disabled"],
  ]) {
    const managed = {
      ...policy,
      features: { ...policy.features, agentEnabled: false, ...features },
      dataRetention: { ...policy.dataRetention, cloudBackupAllowed: false },
    };
    assert.equal(
      apiAccessRestriction({ status: "managed", policy: managed, appVersion: null }),
      expected
    );
  }
});

test("an org minimum app version restricts personal API access as an update", async () => {
  const { apiAccessRestriction } = await load();
  const withMinimum = (appVersion, features = {}) => ({
    status: "managed",
    policy: { ...policy, features: { ...policy.features, ...features }, minAppVersion: "1.11.1" },
    appVersion,
  });
  assert.equal(apiAccessRestriction(withMinimum("1.10.0")), "versionBlocked");
  assert.equal(apiAccessRestriction(withMinimum("1.11.1")), null);
  // Without a known version nothing says an update would help.
  assert.equal(apiAccessRestriction(withMinimum(null)), "unresolved");
  // Turned off by the organization: updating wouldn't change that.
  assert.equal(
    apiAccessRestriction(withMinimum("1.10.0", { apiAccessEnabled: false })),
    "disabled"
  );
});

test("update-required derives from the org minimum and known app version", async () => {
  const { isUpdateRequiredByOrg } = await load();
  const managedWithMin = (minAppVersion, appVersion) => ({
    status: "managed",
    policy: { ...policy, minAppVersion },
    appVersion,
  });

  assert.equal(isUpdateRequiredByOrg(managedWithMin("2.0.0", "1.8.1")), true);
  assert.equal(isUpdateRequiredByOrg(managedWithMin("1.0.0", "1.8.1")), false);
  assert.equal(isUpdateRequiredByOrg(managedWithMin(null, "1.8.1")), false);
  assert.equal(isUpdateRequiredByOrg(managedWithMin("2.0.0", null)), false);
  assert.equal(
    isUpdateRequiredByOrg({ status: "unmanaged", policy: null, appVersion: "1.8.1" }),
    false
  );
});

test("allows guests and resolved unmanaged accounts", async () => {
  const { isPolicyActionAllowed } = await load();

  assert.equal(isPolicyActionAllowed({ status: "idle", policy: null, appVersion: null }), true);
  assert.equal(
    isPolicyActionAllowed({ status: "unmanaged", policy: null, appVersion: null }),
    true
  );
});

test("blocks authenticated actions while policy is loading or unavailable", async () => {
  const { isPolicyActionAllowed } = await load();

  assert.equal(
    isPolicyActionAllowed({ status: "loading", policy: null, appVersion: "1.8.1" }),
    false
  );
  assert.equal(
    isPolicyActionAllowed({ status: "error", policy: null, appVersion: "1.8.1" }),
    false
  );
});

test("enforces the managed minimum app version", async () => {
  const { isPolicyActionAllowed } = await load();
  const versionedPolicy = { ...policy, minAppVersion: "1.9.0" };

  assert.equal(
    isPolicyActionAllowed({ status: "managed", policy: versionedPolicy, appVersion: "1.8.1" }),
    false
  );
  assert.equal(
    isPolicyActionAllowed({ status: "managed", policy: versionedPolicy, appVersion: "1.9.0" }),
    true
  );
  assert.equal(
    isPolicyActionAllowed({ status: "managed", policy: versionedPolicy, appVersion: null }),
    false
  );
});

test("mode and provider decisions fail closed for empty allowlists", async () => {
  const { isModeAllowedByPolicy, isProviderAllowedByPolicy } = await load();
  const emptyPolicy = {
    ...policy,
    transcription: { allowedModes: [], allowedByokProviders: [] },
  };
  const snapshot = { status: "managed", policy: emptyPolicy, appVersion: "1.8.1" };

  assert.equal(isModeAllowedByPolicy(snapshot, "transcription", "local"), false);
  assert.equal(isProviderAllowedByPolicy(snapshot, "transcription", "openai"), false);
});

test("managed mode lists hide denied options while unmanaged lists remain unchanged", async () => {
  const { filterModeOptionsByPolicy } = await load();
  const options = [
    { id: "openwhispr", label: "Cloud" },
    { id: "providers", label: "Providers" },
    { id: "local", label: "Local" },
    { id: "self-hosted", label: "Self-hosted" },
  ];
  const managed = { status: "managed", policy, appVersion: "1.8.1" };
  const unmanaged = { status: "unmanaged", policy: null, appVersion: "1.8.1" };

  assert.deepEqual(
    filterModeOptionsByPolicy(options, "transcription", managed).map((option) => option.id),
    ["openwhispr", "local"]
  );
  assert.deepEqual(filterModeOptionsByPolicy(options, "transcription", unmanaged), options);
});

test("provider-backed modes are hidden when their provider allowlist is empty", async () => {
  const { filterModeOptionsByPolicy, reconcilePolicyModeSelection } = await load();
  const noProviderPolicy = {
    ...policy,
    transcription: { allowedModes: ["providers", "local"], allowedByokProviders: [] },
    llm: {
      allowedModes: ["enterprise", "local"],
      allowedByokProviders: [],
      allowedEnterpriseProviders: [],
    },
  };
  const managed = { status: "managed", policy: noProviderPolicy, appVersion: "1.8.1" };
  const transcriptionOptions = [{ id: "providers" }, { id: "local" }];
  const llmOptions = [{ id: "enterprise" }, { id: "local" }];

  assert.deepEqual(
    filterModeOptionsByPolicy(transcriptionOptions, "transcription", managed).map(
      (option) => option.id
    ),
    ["local"]
  );
  assert.deepEqual(
    filterModeOptionsByPolicy(llmOptions, "llm", managed).map((option) => option.id),
    ["local"]
  );
  assert.equal(
    reconcilePolicyModeSelection(transcriptionOptions, "transcription", managed, "providers"),
    "local"
  );
});

test("provider-backed modes are hidden when policy providers are unavailable in the surface", async () => {
  const { filterModeOptionsByPolicy, reconcilePolicyModeSelection } = await load();
  const unknownProviderPolicy = {
    ...policy,
    transcription: {
      allowedModes: ["providers", "local"],
      allowedByokProviders: ["server-only-provider"],
    },
  };
  const snapshot = {
    status: "managed",
    policy: unknownProviderPolicy,
    appVersion: "1.8.1",
  };
  const options = [{ id: "providers" }, { id: "local" }];
  const catalog = { byokProviders: ["openai", "custom"] };

  assert.deepEqual(
    filterModeOptionsByPolicy(options, "transcription", snapshot, catalog).map(
      (option) => option.id
    ),
    ["local"]
  );
  assert.equal(
    reconcilePolicyModeSelection(options, "transcription", snapshot, "providers", catalog),
    "local"
  );
});

test("enterprise mode stays hidden when policy allows only unavailable desktop providers", async () => {
  const { filterModeOptionsByPolicy } = await load();
  const unavailableEnterprisePolicy = {
    ...policy,
    llm: {
      allowedModes: ["enterprise"],
      allowedByokProviders: [],
      allowedEnterpriseProviders: ["vertex"],
    },
  };

  assert.deepEqual(
    filterModeOptionsByPolicy([{ id: "enterprise" }], "llm", {
      status: "managed",
      policy: unavailableEnterprisePolicy,
      appVersion: "1.8.1",
    }),
    []
  );
});

test("denied managed modes fall back in visible catalog order", async () => {
  const { reconcilePolicyModeSelection } = await load();
  const options = [
    { id: "openwhispr" },
    { id: "providers" },
    { id: "local" },
    { id: "self-hosted" },
  ];
  const managed = { status: "managed", policy, appVersion: "1.8.1" };

  assert.equal(
    reconcilePolicyModeSelection(options, "transcription", managed, "providers"),
    "openwhispr"
  );
  assert.equal(reconcilePolicyModeSelection(options, "transcription", managed, "local"), null);
});

test("mode fallback skips unavailable choices and never invents an empty-allowlist choice", async () => {
  const { reconcilePolicyModeSelection } = await load();
  const options = [{ id: "openwhispr", disabled: true }, { id: "local" }];
  const managed = { status: "managed", policy, appVersion: "1.8.1" };
  const emptyPolicy = {
    ...policy,
    transcription: { allowedModes: [], allowedByokProviders: [] },
  };

  assert.equal(
    reconcilePolicyModeSelection(options, "transcription", managed, "providers"),
    "local"
  );
  assert.equal(
    reconcilePolicyModeSelection(
      options,
      "transcription",
      { status: "managed", policy: emptyPolicy, appVersion: "1.8.1" },
      "providers"
    ),
    null
  );
});

test("managed provider lists hide denied BYOK and enterprise providers", async () => {
  const { filterByokProviderOptionsByPolicy, filterEnterpriseProviderOptionsByPolicy } =
    await load();
  const byokOptions = [{ id: "openai" }, { id: "groq" }, { id: "custom" }];
  const enterpriseOptions = [{ id: "bedrock" }, { id: "azure" }];
  const managed = { status: "managed", policy, appVersion: "1.8.1" };

  assert.deepEqual(
    filterByokProviderOptionsByPolicy(byokOptions, "llm", managed).map((option) => option.id),
    ["openai"]
  );
  assert.deepEqual(filterEnterpriseProviderOptionsByPolicy(enterpriseOptions, managed), []);
});

test("unknown BYOK provider ids validate through but grant nothing", async () => {
  const {
    isProviderAllowedByPolicy,
    filterByokProviderOptionsByPolicy,
    filterModeOptionsByPolicy,
    resolveEffectivePolicySelection,
  } = await load();
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    const managed = {
      status: "managed",
      appVersion: "1.8.1",
      policy: {
        ...policy,
        transcription: {
          allowedModes: ["providers", "local"],
          allowedByokProviders: ["future-stt", "openai"],
        },
      },
    };

    // Even asked about the unknown id directly — a stale synced selection — the
    // answer is no, so the route resolver's fail-closed floor holds.
    assert.equal(isProviderAllowedByPolicy(managed, "transcription", "future-stt"), false);
    assert.equal(isProviderAllowedByPolicy(managed, "transcription", "openai"), true);
    assert.deepEqual(
      filterByokProviderOptionsByPolicy(
        [{ id: "openai" }, { id: "future-stt" }, { id: "groq" }],
        "transcription",
        managed
      ).map((option) => option.id),
      ["openai"]
    );
    assert.deepEqual(
      resolveEffectivePolicySelection(
        managed,
        "transcription",
        { mode: "providers", provider: "future-stt" },
        { modes: ["providers", "local"], byokProviders: ["openai", "groq"] }
      ),
      { mode: "providers", provider: "openai" }
    );
    assert.ok(
      warnings.some((line) => line.includes("future-stt")),
      "unknown ids are logged once so a newer server is diagnosable"
    );

    // A list made only of unknown ids leaves the BYOK mode with nothing to
    // offer, catalog or not.
    const unknownOnly = {
      ...managed,
      policy: {
        ...managed.policy,
        transcription: {
          allowedModes: ["providers", "local"],
          allowedByokProviders: ["future-stt"],
        },
      },
    };
    assert.deepEqual(
      filterModeOptionsByPolicy(
        [{ id: "providers" }, { id: "local" }],
        "transcription",
        unknownOnly
      ).map((option) => option.id),
      ["local"]
    );
  } finally {
    console.warn = originalWarn;
  }
});

test("provider fallback preserves an allowed selection and chooses the first visible alternative", async () => {
  const { reconcileProviderSelection } = await load();
  const allowedProviders = [{ id: "bedrock" }, { id: "azure", disabled: true }];

  assert.equal(reconcileProviderSelection("bedrock", allowedProviders), null);
  assert.equal(reconcileProviderSelection("vertex", allowedProviders), "bedrock");
  assert.equal(reconcileProviderSelection("vertex", []), null);
});

test("effective managed selections use allowed modes and providers without changing unmanaged choices", async () => {
  const { resolveEffectivePolicySelection } = await load();
  const managed = { status: "managed", policy, appVersion: "1.8.1" };
  const unmanaged = { status: "unmanaged", policy: null, appVersion: "1.8.1" };
  const catalog = {
    modes: ["openwhispr", "providers", "local", "self-hosted"],
    byokProviders: ["openai", "groq", "custom"],
  };

  assert.deepEqual(
    resolveEffectivePolicySelection(
      managed,
      "transcription",
      { mode: "providers", provider: "groq" },
      catalog
    ),
    { mode: "openwhispr", provider: "groq" }
  );
  assert.deepEqual(
    resolveEffectivePolicySelection(
      unmanaged,
      "transcription",
      { mode: "providers", provider: "groq" },
      catalog
    ),
    { mode: "providers", provider: "groq" }
  );
});

test("effective managed provider selection falls back inside an allowed provider mode", async () => {
  const { resolveEffectivePolicySelection } = await load();
  const providersPolicy = {
    ...policy,
    transcription: {
      allowedModes: ["providers"],
      allowedByokProviders: ["openai"],
    },
  };

  assert.deepEqual(
    resolveEffectivePolicySelection(
      { status: "managed", policy: providersPolicy, appVersion: "1.8.1" },
      "transcription",
      { mode: "providers", provider: "groq" },
      {
        modes: ["openwhispr", "providers", "local", "self-hosted"],
        byokProviders: ["openai", "groq", "custom"],
      }
    ),
    { mode: "providers", provider: "openai" }
  );
});

test("a personal Anthropic selection never becomes the managed Anthropic provider", async () => {
  const { resolveEffectivePolicySelection } = await load();
  const enterpriseOnly = {
    ...policy,
    llm: {
      ...policy.llm,
      allowedModes: ["enterprise"],
      allowedEnterpriseProviders: ["bedrock", "anthropic"],
    },
  };
  const state = { status: "managed", policy: enterpriseOnly, appVersion: "1.12.3" };
  const catalog = {
    modes: ["openwhispr", "providers", "local", "self-hosted", "enterprise"],
    byokProviders: ["openai", "anthropic", "custom"],
    enterpriseProviders: ["bedrock", "anthropic"],
  };
  assert.deepEqual(
    resolveEffectivePolicySelection(
      state,
      "llm",
      { mode: "providers", provider: "anthropic" },
      catalog
    ),
    { mode: "enterprise", provider: "bedrock" }
  );
  assert.deepEqual(
    resolveEffectivePolicySelection(
      state,
      "llm",
      { mode: "enterprise", provider: "anthropic" },
      catalog
    ),
    { mode: "enterprise", provider: "anthropic" },
    "an enterprise selection keeps its provider"
  );
});

test("effective selection skips policy providers unavailable to a narrower surface", async () => {
  const { resolveEffectivePolicySelection } = await load();
  const meetingPolicy = {
    ...policy,
    transcription: {
      allowedModes: ["providers", "local"],
      allowedByokProviders: ["groq"],
    },
  };

  assert.deepEqual(
    resolveEffectivePolicySelection(
      { status: "managed", policy: meetingPolicy, appVersion: "1.8.1" },
      "transcription",
      { mode: "providers", provider: "groq" },
      {
        modes: ["openwhispr", "providers", "local", "self-hosted"],
        byokProviders: ["openai", "corti", "tinfoil"],
      }
    ),
    { mode: "local", provider: "groq" }
  );

  assert.deepEqual(
    resolveEffectivePolicySelection(
      { status: "managed", policy: meetingPolicy, appVersion: "1.8.1" },
      "transcription",
      { mode: "self-hosted", provider: "openai" },
      {
        modes: ["openwhispr", "providers", "local"],
        byokProviders: ["openai", "corti", "tinfoil"],
      }
    ),
    { mode: "local", provider: "openai" }
  );
});

test("empty managed scope allowlists make that scope unavailable", async () => {
  const { isLlmSelectionAllowed } = await load();
  const emptyLlmPolicy = {
    ...policy,
    llm: { allowedModes: [], allowedByokProviders: [], allowedEnterpriseProviders: [] },
  };
  const snapshot = { status: "managed", policy: emptyLlmPolicy, appVersion: "1.8.1" };

  assert.equal(isLlmSelectionAllowed(snapshot, { mode: "providers", provider: "openai" }), false);
  assert.equal(
    isLlmSelectionAllowed(
      { status: "unmanaged", policy: null, appVersion: null },
      { mode: "providers", provider: "openai" }
    ),
    true
  );
});

test("LLM dispatch requires an allowed mode and provider", async () => {
  const { isLlmSelectionAllowed } = await load();
  const noProviderPolicy = {
    ...policy,
    llm: {
      allowedModes: ["providers", "local"],
      allowedByokProviders: [],
      allowedEnterpriseProviders: [],
    },
  };
  const snapshot = { status: "managed", policy: noProviderPolicy, appVersion: "1.8.1" };

  assert.equal(isLlmSelectionAllowed(snapshot, { mode: "providers", provider: "openai" }), false);
  assert.equal(
    isLlmSelectionAllowed(snapshot, {
      mode: "local",
      provider: "local",
      model: "qwen3.5-0.8b-q4_k_m",
    }),
    true
  );
  assert.equal(isLlmSelectionAllowed(snapshot, { mode: "enterprise", provider: "bedrock" }), false);
});

test("blocks transcription contexts whose stored mode is disallowed", async () => {
  const { isTranscriptionSelectionAllowed } = await load();
  const snapshot = { status: "managed", policy, appVersion: "1.8.1" };

  assert.equal(
    isTranscriptionSelectionAllowed(snapshot, { mode: "self-hosted", provider: "" }),
    false
  );
  assert.equal(
    isTranscriptionSelectionAllowed(snapshot, { mode: "local", provider: "", model: "base" }),
    true
  );
});

test("blocks BYOK transcription when no provider is allowed", async () => {
  const { isTranscriptionSelectionAllowed } = await load();
  const noProviderPolicy = {
    ...policy,
    transcription: { allowedModes: ["providers"], allowedByokProviders: [] },
  };
  const snapshot = { status: "managed", policy: noProviderPolicy, appVersion: "1.8.1" };

  assert.equal(
    isTranscriptionSelectionAllowed(snapshot, { mode: "providers", provider: "openai" }),
    false
  );
});

test("does not require a BYOK provider for local transcription", async () => {
  const { isTranscriptionSelectionAllowed } = await load();
  const localOnlyPolicy = {
    ...policy,
    transcription: { allowedModes: ["local"], allowedByokProviders: [] },
  };
  const snapshot = { status: "managed", policy: localOnlyPolicy, appVersion: "1.8.1" };

  assert.equal(
    isTranscriptionSelectionAllowed(snapshot, { mode: "local", provider: "openai", model: "base" }),
    true
  );
});

test("domain-only sharing permits only private recovery and domain visibility", async () => {
  const { isShareActionAllowed, isShareVisibilityAllowed } = await load();
  const snapshot = {
    status: "managed",
    policy: {
      ...policy,
      sharing: { externalLinkSharing: "domain_only" },
    },
    appVersion: "1.8.1",
  };

  assert.equal(isShareVisibilityAllowed(snapshot, "private"), true);
  assert.equal(isShareVisibilityAllowed(snapshot, "domain"), true);
  assert.equal(isShareVisibilityAllowed(snapshot, "invited"), false);
  assert.equal(isShareVisibilityAllowed(snapshot, "link"), false);
  assert.equal(isShareActionAllowed(snapshot, "copy-link", "link"), false);
  assert.equal(isShareActionAllowed(snapshot, "rotate-link", "link"), false);
  assert.equal(isShareActionAllowed(snapshot, "invite", "private"), false);
  // A domain share's link stays copyable — it is scoped to the allowed domain.
  assert.equal(isShareActionAllowed(snapshot, "copy-link", "domain"), true);
  assert.equal(isShareActionAllowed(snapshot, "rotate-link", "domain"), true);
  assert.equal(isShareActionAllowed(snapshot, "copy-link", "invited"), false);
});

test("share visibility lists hide policy-denied choices", async () => {
  const { filterShareVisibilityOptions } = await load();
  const options = [{ id: "private" }, { id: "invited" }, { id: "link" }, { id: "domain" }];
  const domainOnlyPolicy = {
    ...policy,
    sharing: { externalLinkSharing: "domain_only" },
  };
  const disabledPolicy = {
    ...policy,
    sharing: { externalLinkSharing: "disabled" },
  };

  assert.deepEqual(
    filterShareVisibilityOptions(options, {
      status: "managed",
      policy: domainOnlyPolicy,
      appVersion: "1.8.1",
    }).map((option) => option.id),
    ["private", "domain"]
  );
  assert.deepEqual(
    filterShareVisibilityOptions(options, {
      status: "managed",
      policy: disabledPolicy,
      appVersion: "1.8.1",
    }).map((option) => option.id),
    ["private"]
  );
});

test("provider fallback persistence is limited to resolved unmanaged and signed-out idle users", async () => {
  const { shouldPersistProviderFallback } = await load();

  assert.equal(
    shouldPersistProviderFallback({ status: "unmanaged", policy: null, appVersion: "1.8.1" }, true),
    true
  );
  assert.equal(
    shouldPersistProviderFallback({ status: "idle", policy: null, appVersion: null }, false),
    true
  );
  assert.equal(
    shouldPersistProviderFallback({ status: "idle", policy: null, appVersion: null }, true),
    false
  );
  assert.equal(
    shouldPersistProviderFallback({ status: "managed", policy, appVersion: "1.8.1" }, true),
    false
  );
});

test("copying an existing share link follows its own visibility", async () => {
  const { isShareActionAllowed } = await load();
  const unmanaged = { status: "unmanaged", policy: null, appVersion: "1.8.1" };
  const allowed = { status: "managed", policy, appVersion: "1.8.1" };

  for (const snapshot of [unmanaged, allowed]) {
    for (const visibility of ["link", "domain", "invited"]) {
      assert.equal(isShareActionAllowed(snapshot, "copy-link", visibility), true);
      assert.equal(isShareActionAllowed(snapshot, "rotate-link", visibility), true);
    }
    // Nothing to copy before a link exists; the dialog asks for create-link.
    assert.equal(isShareActionAllowed(snapshot, "copy-link", "private"), false);
  }
});

test("resending an invitation needs sharing to be on", async () => {
  const { isShareActionAllowed } = await load();
  const unmanaged = { status: "unmanaged", policy: null, appVersion: "1.8.1" };
  const allowed = { status: "managed", policy, appVersion: "1.8.1" };

  for (const snapshot of [unmanaged, allowed]) {
    for (const visibility of ["link", "domain", "invited"]) {
      assert.equal(isShareActionAllowed(snapshot, "resend-invitation", visibility), true);
    }
    // Disabling sharing suspends invitations, so the email could not open the note.
    assert.equal(isShareActionAllowed(snapshot, "resend-invitation", "private"), false);
    assert.equal(isShareActionAllowed(snapshot, "revoke-invitation", "private"), true);
  }
});

test("sharing recovery remains available when exposure-increasing actions are blocked", async () => {
  const { isShareActionAllowed } = await load();
  const blockedSnapshots = [
    { status: "loading", policy: null, appVersion: "1.8.1" },
    {
      status: "managed",
      policy: { ...policy, sharing: { externalLinkSharing: "disabled" } },
      appVersion: "1.8.1",
    },
    {
      status: "managed",
      policy: { ...policy, minAppVersion: "2.0.0" },
      appVersion: "1.8.1",
    },
  ];

  for (const snapshot of blockedSnapshots) {
    assert.equal(isShareActionAllowed(snapshot, "make-private", "link"), true);
    assert.equal(isShareActionAllowed(snapshot, "revoke-invitation", "invited"), true);
    assert.equal(isShareActionAllowed(snapshot, "remove-grant", "invited"), true);
    assert.equal(isShareActionAllowed(snapshot, "create-link", "private"), false);
  }
});

test("derives local history from policy without changing the personal preference", async () => {
  const { effectiveLocalHistoryEnabled } = await load();
  const unmanaged = { status: "unmanaged", policy: null, appVersion: "1.8.1" };
  const alwaysOn = {
    status: "managed",
    policy: {
      ...policy,
      dataRetention: { ...policy.dataRetention, localHistoryMode: "always_on" },
    },
    appVersion: "1.8.1",
  };
  const alwaysOff = {
    status: "managed",
    policy: {
      ...policy,
      dataRetention: { ...policy.dataRetention, localHistoryMode: "always_off" },
    },
    appVersion: "1.8.1",
  };

  assert.equal(effectiveLocalHistoryEnabled(unmanaged, false), false);
  assert.equal(effectiveLocalHistoryEnabled(unmanaged, true), true);
  assert.equal(effectiveLocalHistoryEnabled(alwaysOn, false), true);
  assert.equal(effectiveLocalHistoryEnabled(alwaysOff, true), false);
});

test("caps effective audio retention while preserving disabled and raw values", async () => {
  const { effectiveAudioRetentionDays } = await load();
  const unmanaged = { status: "unmanaged", policy: null, appVersion: "1.8.1" };
  const capped = {
    status: "managed",
    policy: {
      ...policy,
      dataRetention: { ...policy.dataRetention, audioRetentionMaxDays: 7 },
    },
    appVersion: "1.8.1",
  };

  assert.equal(effectiveAudioRetentionDays(unmanaged, 90), 90);
  assert.equal(effectiveAudioRetentionDays(capped, 90), 7);
  assert.equal(effectiveAudioRetentionDays(capped, 3), 3);
  assert.equal(effectiveAudioRetentionDays(capped, 0), 0);
});

test("an enabled cloud-backup preference can always be turned off", async () => {
  const { canChangeCloudBackupPreference } = await load();

  assert.equal(canChangeCloudBackupPreference(false, true), true);
  assert.equal(canChangeCloudBackupPreference(false, false), false);
  assert.equal(canChangeCloudBackupPreference(true, false), true);
});

test("re-entering providers mode replaces a dormant policy-disallowed provider", async () => {
  const { reconcileCloudProviderSelection } = await load();
  const allowedProviders = [
    { id: "openai", models: [{ id: "whisper-1" }] },
    { id: "mistral", models: [{ id: "voxtral-mini" }] },
  ];

  assert.deepEqual(
    reconcileCloudProviderSelection({
      selectedProvider: "groq",
      selectedModel: "whisper-large-v3",
      allowedProviders,
      customAllowed: false,
      hasCustomUrl: false,
    }),
    { provider: "openai", model: "whisper-1" }
  );
  assert.equal(
    reconcileCloudProviderSelection({
      selectedProvider: "mistral",
      selectedModel: "voxtral-mini",
      allowedProviders,
      customAllowed: false,
      hasCustomUrl: false,
    }),
    null
  );

  assert.deepEqual(
    reconcileCloudProviderSelection({
      selectedProvider: "openai",
      selectedModel: "whisper-large-v3",
      allowedProviders,
      customAllowed: false,
      hasCustomUrl: false,
    }),
    { provider: "openai", model: "whisper-1" }
  );

  assert.deepEqual(
    reconcileCloudProviderSelection({
      selectedProvider: "groq",
      selectedModel: "whisper-large-v3",
      allowedProviders: [],
      customAllowed: true,
      hasCustomUrl: false,
    }),
    { provider: "custom", model: "whisper-large-v3" }
  );
});

// The STT picker feeds reconcile the browsed tab (browsedCloudProvider ??
// selectedCloudProvider) while the committed pair stays untouched in the store.
test("a browsed provider resolves for display without leaking the committed model", async () => {
  const { reconcileCloudProviderSelection } = await load();
  const allowedProviders = [
    { id: "openai", models: [{ id: "whisper-1" }] },
    { id: "groq", models: [{ id: "whisper-large-v3" }] },
  ];

  // Browsing an allowed tab: the display lands on the browsed provider with
  // its own default — the committed model (openai's) never leaks into it.
  assert.deepEqual(
    reconcileCloudProviderSelection({
      selectedProvider: "groq",
      selectedModel: "whisper-1",
      allowedProviders,
      customAllowed: false,
      hasCustomUrl: false,
    }),
    { provider: "groq", model: "whisper-large-v3" }
  );

  // Browsing the Custom tab is always a valid input (null = no correction);
  // the caller must echo the browsed input, not the committed pair.
  assert.equal(
    reconcileCloudProviderSelection({
      selectedProvider: "custom",
      selectedModel: "whisper-1",
      allowedProviders,
      customAllowed: true,
      hasCustomUrl: false,
    }),
    null
  );

  // A browsed provider that policy has since disallowed falls back. The
  // component can't browse there directly (handleCloudProviderChange guards
  // providerAllowed); this state is only reachable when policy flips while
  // the tab is already being browsed.
  assert.deepEqual(
    reconcileCloudProviderSelection({
      selectedProvider: "xai",
      selectedModel: "whisper-1",
      allowedProviders,
      customAllowed: false,
      hasCustomUrl: false,
    }),
    { provider: "openai", model: "whisper-1" }
  );
});

test("active control-panel views reroute on their specific policy capability", async () => {
  const { isControlPanelViewAllowed } = await load();

  assert.equal(isControlPanelViewAllowed("chat", false, true), false);
  assert.equal(isControlPanelViewAllowed("chat", true, true), true);
  assert.equal(isControlPanelViewAllowed("upload", true, false), false);
  assert.equal(isControlPanelViewAllowed("upload", false, true), true);
  assert.equal(isControlPanelViewAllowed("home", false, false), true);
});

test("screen context is allowed unless a managed policy turns it off", async () => {
  const { isScreenContextAllowed } = await load();

  assert.equal(isScreenContextAllowed({ status: "idle", policy: null, appVersion: null }), true);
  assert.equal(
    isScreenContextAllowed({ status: "unmanaged", policy: null, appVersion: null }),
    true
  );
  // Fail closed while the managed verdict is unknown.
  assert.equal(
    isScreenContextAllowed({ status: "loading", policy: null, appVersion: null }),
    false
  );
  assert.equal(isScreenContextAllowed({ status: "error", policy: null, appVersion: null }), false);

  // The shared fixture omits the field — the old-server contract: allowed.
  assert.equal(isScreenContextAllowed({ status: "managed", policy, appVersion: null }), true);
  const withFlag = (screenContextEnabled) => ({
    status: "managed",
    policy: { ...policy, features: { ...policy.features, screenContextEnabled } },
    appVersion: null,
  });
  assert.equal(isScreenContextAllowed(withFlag(true)), true);
  assert.equal(isScreenContextAllowed(withFlag(false)), false);

  // An org-required update denies everything, screen context included.
  assert.equal(
    isScreenContextAllowed({
      status: "managed",
      policy: { ...policy, minAppVersion: "9.9.9" },
      appVersion: "1.8.1",
    }),
    false
  );
});

test("isDesktopControlAllowed requires agent and screen context and honors optional desktopControlEnabled", async () => {
  const { isDesktopControlAllowed, isDesktopControlBlockedByOrg } = await load();
  const managed = (features) => ({
    status: "managed",
    policy: { ...policy, features: { ...policy.features, ...features } },
    appVersion: "1.8.1",
  });

  assert.equal(
    isDesktopControlAllowed({ status: "unmanaged", policy: null, appVersion: null }),
    true
  );
  assert.equal(
    isDesktopControlAllowed({ status: "loading", policy: null, appVersion: null }),
    false
  );
  assert.equal(isDesktopControlAllowed(managed({})), true);
  assert.equal(isDesktopControlAllowed(managed({ desktopControlEnabled: true })), true);
  assert.equal(isDesktopControlAllowed(managed({ desktopControlEnabled: false })), false);
  assert.equal(isDesktopControlAllowed(managed({ screenContextEnabled: false })), false);
  assert.equal(isDesktopControlAllowed(managed({ agentEnabled: false })), false);

  assert.equal(isDesktopControlBlockedByOrg(managed({ desktopControlEnabled: false })), true);
  assert.equal(isDesktopControlBlockedByOrg(managed({})), false);
  assert.equal(
    isDesktopControlBlockedByOrg({ status: "loading", policy: null, appVersion: "1.8.1" }),
    false
  );
});

test("only a resolved managed policy reports web search as turned off by the org", async () => {
  const { isWebSearchBlockedByOrg } = await load();
  const managed = (features) => ({
    status: "managed",
    policy: { ...policy, features: { ...policy.features, ...features } },
    appVersion: "1.8.1",
  });

  assert.equal(isWebSearchBlockedByOrg(managed({ webSearchEnabled: false })), true);
  assert.equal(isWebSearchBlockedByOrg(managed({})), false);
  // Still loading, or the fetch failed: web search fails closed, but nothing
  // says an organization turned it off.
  for (const status of ["idle", "loading", "error", "unmanaged"]) {
    assert.equal(
      isWebSearchBlockedByOrg({ status, policy: null, appVersion: "1.8.1" }),
      false,
      status
    );
  }
  // An org that only requires a newer build hasn't turned web search off.
  assert.equal(
    isWebSearchBlockedByOrg({
      status: "managed",
      policy: {
        ...policy,
        minAppVersion: "9.9.9",
        features: { ...policy.features, webSearchEnabled: false },
      },
      appVersion: "1.8.1",
    }),
    false
  );
});

test("cloud-backup resume fires only on a denial-to-grant transition", async () => {
  const { cloudBackupResumed } = await load();
  const unmanaged = { status: "unmanaged", policy: null, appVersion: null };
  const loading = { status: "loading", policy: null, appVersion: null };
  const managedAllowed = { status: "managed", policy, appVersion: null };
  const managedDenied = {
    status: "managed",
    policy: {
      ...policy,
      dataRetention: { ...policy.dataRetention, cloudBackupAllowed: false },
    },
    appVersion: null,
  };

  assert.equal(cloudBackupResumed(managedDenied, managedAllowed), true);
  assert.equal(cloudBackupResumed(loading, unmanaged), true);
  assert.equal(cloudBackupResumed(managedAllowed, managedDenied), false);
  // A periodic refresh that keeps the grant unchanged must not kick a resync.
  assert.equal(cloudBackupResumed(unmanaged, unmanaged), false);
  assert.equal(cloudBackupResumed(managedAllowed, managedAllowed), false);
});

test("required local models resolve only for managed policies", async () => {
  const { requiredLocalModelIds } = await load();
  const required = ["base", "parakeet-tdt-0.6b-v3"];
  const managed = {
    status: "managed",
    policy: { ...policy, requiredLocalModels: required },
    appVersion: "1.9.0",
  };

  assert.deepEqual(requiredLocalModelIds(managed), required);
  for (const status of ["idle", "loading", "unmanaged", "error"]) {
    assert.deepEqual(requiredLocalModelIds({ status, policy: null, appVersion: null }), [], status);
  }
  // Absent field (older server) and empty list both mean nothing is required.
  assert.deepEqual(requiredLocalModelIds({ status: "managed", policy, appVersion: null }), []);
  assert.deepEqual(
    requiredLocalModelIds({
      status: "managed",
      policy: { ...policy, requiredLocalModels: [] },
      appVersion: null,
    }),
    []
  );
});

test("required local models drop ids the registry does not know, with a warning", async () => {
  const { requiredLocalModelIds } = await load();
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args.join(" "));
  try {
    const managed = {
      status: "managed",
      policy: {
        ...policy,
        requiredLocalModels: ["base", "a-model-from-the-future", "turbo", "base"],
      },
      appVersion: null,
    };
    // Unknown ids are filtered (forward compat) and duplicates collapse.
    assert.deepEqual(requiredLocalModelIds(managed), ["base", "turbo"]);
  } finally {
    console.warn = originalWarn;
  }
  assert.equal(
    warnings.some((line) => line.includes("a-model-from-the-future")),
    true
  );
});

test("missing required models is a pure set difference over disk truth", async () => {
  const { missingRequiredLocalModels } = await load();

  assert.deepEqual(missingRequiredLocalModels([], []), []);
  assert.deepEqual(missingRequiredLocalModels(["base"], []), ["base"]);
  assert.deepEqual(missingRequiredLocalModels(["base", "turbo"], ["turbo", "small"]), ["base"]);
  assert.deepEqual(missingRequiredLocalModels(["base"], ["base"]), []);
});

test("enterprise transcription resolves through the transcription policy section", async () => {
  const { resolveEffectivePolicySelection, filterModeOptionsByPolicy } = await load();
  const enterpriseOnly = {
    status: "managed",
    appVersion: "1.10.0",
    policy: {
      ...policy,
      transcription: {
        allowedModes: ["enterprise"],
        allowedByokProviders: [],
        allowedEnterpriseProviders: ["azure"],
      },
    },
  };
  const catalog = {
    modes: ["openwhispr", "providers", "local", "self-hosted", "enterprise"],
    byokProviders: ["openai"],
    enterpriseProviders: ["azure"],
  };
  assert.deepEqual(
    resolveEffectivePolicySelection(
      enterpriseOnly,
      "transcription",
      { mode: "openwhispr", provider: "" },
      catalog
    ),
    { mode: "enterprise", provider: "azure" }
  );
  const options = filterModeOptionsByPolicy(
    catalog.modes.map((id) => ({ id })),
    "transcription",
    enterpriseOnly,
    catalog
  );
  assert.deepEqual(
    options.map((o) => o.id),
    ["enterprise"]
  );
  // The meeting catalog has no enterprise lane, so meetings stay unresolvable (documented).
  const meetingCatalog = { modes: ["openwhispr", "providers", "local"], byokProviders: ["openai"] };
  assert.equal(
    resolveEffectivePolicySelection(
      enterpriseOnly,
      "transcription",
      { mode: "local", provider: "" },
      meetingCatalog
    ),
    null
  );
});

// Mirrors what TranscriptionSection/UploadTranscriptionPanel do: the
// "enterprise" tile is only appended to the raw option list when the policy
// snapshot is managed, before that list is ever handed to
// filterModeOptionsByPolicy. Selecting it with no managed org behind it
// writes a mode with no personal configuration surface and no managed
// resolution, which then fails every dictation/upload closed.
test("the enterprise transcription tile is offered only to a managed policy snapshot", async () => {
  const { isEnterpriseTranscriptionOfferable, filterModeOptionsByPolicy } = await load();
  const baseOptions = [
    { id: "openwhispr" },
    { id: "providers" },
    { id: "local" },
    { id: "self-hosted" },
  ];
  const enterpriseOption = { id: "enterprise" };
  const catalog = { byokProviders: ["openai"], enterpriseProviders: ["azure"] };
  const buildOptions = (state) => [
    ...baseOptions,
    ...(isEnterpriseTranscriptionOfferable(state) ? [enterpriseOption] : []),
  ];

  const idle = { status: "idle", policy: null, appVersion: null };
  const unmanaged = { status: "unmanaged", policy: null, appVersion: "1.10.0" };
  const managedEnterpriseAzure = {
    status: "managed",
    appVersion: "1.10.0",
    policy: {
      ...policy,
      transcription: {
        allowedModes: ["openwhispr", "providers", "local", "self-hosted", "enterprise"],
        allowedByokProviders: ["openai"],
        allowedEnterpriseProviders: ["azure"],
      },
    },
  };

  assert.equal(isEnterpriseTranscriptionOfferable(idle), false);
  assert.equal(isEnterpriseTranscriptionOfferable(unmanaged), false);
  assert.equal(isEnterpriseTranscriptionOfferable(managedEnterpriseAzure), true);

  for (const state of [idle, unmanaged]) {
    const options = filterModeOptionsByPolicy(buildOptions(state), "transcription", state, catalog);
    assert.deepEqual(
      options.map((o) => o.id),
      ["openwhispr", "providers", "local", "self-hosted"],
      state.status
    );
  }

  const managedOptions = filterModeOptionsByPolicy(
    buildOptions(managedEnterpriseAzure),
    "transcription",
    managedEnterpriseAzure,
    catalog
  );
  assert.deepEqual(
    managedOptions.map((o) => o.id),
    ["openwhispr", "providers", "local", "self-hosted", "enterprise"]
  );
});

test("a failed policy fetch is settled, but idle and loading are not", async () => {
  const { isPolicySettled } = await load();
  const snapshot = (status) => ({ status, policy: null, appVersion: null });

  for (const status of ["managed", "unmanaged", "error"]) {
    assert.equal(isPolicySettled(snapshot(status)), true, status);
  }
  for (const status of ["idle", "loading"]) {
    assert.equal(isPolicySettled(snapshot(status)), false, status);
  }
});

test("the local-history policy is resolved only once the fetch has settled", async () => {
  const { isLocalHistoryPolicyResolved } = await load();
  const snapshot = (status) => ({ status, policy: null, appVersion: null });

  // Settled: the org either locks the switch or it does not.
  assert.equal(isLocalHistoryPolicyResolved(snapshot("managed")), true);
  assert.equal(isLocalHistoryPolicyResolved(snapshot("unmanaged")), true);

  // Unsettled. effectiveLocalHistoryEnabled resolves these to the user's own
  // preference, which is the right value to show and to sweep retention with,
  // but it is a default rather than an answer -- so it is not consent.
  assert.equal(isLocalHistoryPolicyResolved(snapshot("idle")), false);
  assert.equal(isLocalHistoryPolicyResolved(snapshot("loading")), false);
  assert.equal(isLocalHistoryPolicyResolved(snapshot("error")), false);
});

test("audio controls independently gate every mode while leaving dictation available", async () => {
  const { isAudioFeatureAllowed, isTranscriptionSelectionAllowed } = await load();
  for (const meetingRecordingEnabled of [true, false]) {
    for (const audioUploadEnabled of [true, false]) {
      const state = {
        status: "managed",
        appVersion: "1.11.0",
        policy: {
          ...policy,
          transcription: {
            allowedModes: ["local", "providers", "self-hosted", "openwhispr", "enterprise"],
            allowedByokProviders: ["openai"],
            allowedEnterpriseProviders: ["azure"],
          },
          features: { ...policy.features, meetingRecordingEnabled, audioUploadEnabled },
        },
      };
      assert.equal(isAudioFeatureAllowed(state, "meeting"), meetingRecordingEnabled);
      assert.equal(isAudioFeatureAllowed(state, "upload"), audioUploadEnabled);
      assert.equal(isAudioFeatureAllowed(state, "dictation"), true);
      for (const [mode, provider] of [
        ["local", "whisper"],
        ["providers", "openai"],
        ["self-hosted", "custom"],
        ["openwhispr", "openai"],
        ["enterprise", "azure"],
      ]) {
        assert.equal(
          isTranscriptionSelectionAllowed(state, { mode, provider, model: "base" }),
          true
        );
      }
    }
  }
});

test("domain-only sharing is usable only when the owner can offer a domain choice", async () => {
  const { hasUsableExternalShareVisibility } = await load();
  const snapshot = {
    status: "managed",
    policy: { ...policy, sharing: { externalLinkSharing: "domain_only" } },
    appVersion: "1.8.1",
  };

  assert.equal(hasUsableExternalShareVisibility(snapshot, true), true);
  assert.equal(hasUsableExternalShareVisibility(snapshot, false), false);
});
