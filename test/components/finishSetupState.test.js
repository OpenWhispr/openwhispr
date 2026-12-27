const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

function createMemoryStorage() {
  const map = new Map();
  return {
    getItem: (k) => (map.has(k) ? map.get(k) : null),
    setItem: (k, v) => map.set(k, String(v)),
    removeItem: (k) => map.delete(k),
  };
}

function baseSnapshot(overrides = {}) {
  return {
    isMac: true,
    screenContextSupported: true,
    screenRecordingGranted: false,
    agentAllowed: true,
    screenContextAllowed: true,
    gcalCount: 0,
    mcalCount: 0,
    appleCalendarConnected: false,
    toneStyleEnabled: false,
    appDictationRules: [],
    customDictionaryCount: 0,
    snippetsCount: 0,
    useDictationTranslation: false,
    translationTargetLanguage: "",
    translationKey: "",
    transformHotkeyCount: 0,
    customTransformsCount: 0,
    waylandXWaylandOnly: false,
    voiceAgentScreenContext: false,
    skillsCount: 0,
    ...overrides,
  };
}

async function loadStateModule(t, { transformIssue = null } = {}) {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-finish-setup-state-",
    mockModules: {
      "/components/toneStyle/dictationCleanup": `
        export const getTransformModelIssue = () => ${JSON.stringify(transformIssue)};
        export const turnOnDictationCleanup = () => {};
      `,
    },
  });
  return vite.ssrLoadModule("/components/finishSetup/finishSetupState.ts");
}

test("visible steps respect agent, vision, localOnly, and platform support", async (t) => {
  const mod = await loadStateModule(t);

  const all = mod.getVisibleFinishSetupSteps({
    agentAllowed: true,
    screenContextAllowed: true,
    screenContextSupported: true,
    screenContextVisionPossible: true,
    isMac: true,
    localOnly: false,
  });
  assert.deepEqual(
    all.map((s) => s.id),
    [
      "calendar",
      "toneStyle",
      "dictionary",
      "snippets",
      "translation",
      "transforms",
      "screenContext",
      "skills",
    ]
  );

  const noAgent = mod.getVisibleFinishSetupSteps({
    agentAllowed: false,
    screenContextAllowed: true,
    screenContextSupported: true,
  });
  assert.equal(
    noAgent.some((s) => s.id === "skills"),
    false
  );
  assert.equal(
    noAgent.some((s) => s.id === "screenContext"),
    false
  );

  const noVision = mod.getVisibleFinishSetupSteps({
    agentAllowed: true,
    screenContextAllowed: true,
    screenContextSupported: true,
    screenContextVisionPossible: false,
  });
  assert.equal(
    noVision.some((s) => s.id === "skills"),
    true
  );
  assert.equal(
    noVision.some((s) => s.id === "screenContext"),
    false
  );

  // On Windows/Linux under localOnly, calendar has no working provider and is hidden.
  const winLocalOnly = mod.getVisibleFinishSetupSteps({
    agentAllowed: true,
    screenContextAllowed: true,
    screenContextSupported: true,
    isMac: false,
    localOnly: true,
  });
  assert.equal(
    winLocalOnly.some((s) => s.id === "calendar"),
    false
  );

  // On macOS under localOnly, Apple Calendar remains local so the step stays visible.
  const macLocalOnly = mod.getVisibleFinishSetupSteps({
    agentAllowed: true,
    screenContextAllowed: true,
    screenContextSupported: true,
    isMac: true,
    localOnly: true,
  });
  assert.equal(
    macLocalOnly.some((s) => s.id === "calendar"),
    true
  );
});

test("countUserDictionaryEntries excludes auto-seeded agent name and counts shared entries", async (t) => {
  const mod = await loadStateModule(t);

  assert.equal(mod.countUserDictionaryEntries(["OpenWhispr"], "OpenWhispr", 0), 0);
  assert.equal(mod.countUserDictionaryEntries([" openwhispr "], "OpenWhispr", 0), 0);
  assert.equal(mod.countUserDictionaryEntries(["OpenWhispr", "Supabase"], "OpenWhispr", 0), 1);
  assert.equal(mod.countUserDictionaryEntries(["OpenWhispr"], "OpenWhispr", 3), 3);
});

test("step completion detects live state accurately for every feature including Wayland rewrites", async (t) => {
  const mod = await loadStateModule(t);

  assert.equal(mod.isFinishSetupStepCompleted("calendar", baseSnapshot()), false);
  assert.equal(
    mod.isFinishSetupStepCompleted("calendar", baseSnapshot({ appleCalendarConnected: true })),
    true
  );
  assert.equal(
    mod.isFinishSetupStepCompleted(
      "calendar",
      baseSnapshot({ isMac: false, appleCalendarConnected: true })
    ),
    false
  );

  assert.equal(
    mod.isFinishSetupStepCompleted("toneStyle", baseSnapshot({ toneStyleEnabled: true })),
    true
  );
  assert.equal(
    mod.isFinishSetupStepCompleted(
      "toneStyle",
      baseSnapshot({
        appDictationRules: [
          {
            id: "r1",
            enabled: true,
            match: { kind: "app", appName: "Slack" },
            style: { mode: "preset", tone: "casual" },
          },
        ],
      })
    ),
    true
  );

  assert.equal(
    mod.isFinishSetupStepCompleted("dictionary", baseSnapshot({ customDictionaryCount: 1 })),
    true
  );
  assert.equal(
    mod.isFinishSetupStepCompleted("snippets", baseSnapshot({ snippetsCount: 1 })),
    true
  );

  assert.equal(
    mod.isFinishSetupStepCompleted(
      "translation",
      baseSnapshot({ useDictationTranslation: true, translationTargetLanguage: "es" })
    ),
    false
  );
  assert.equal(
    mod.isFinishSetupStepCompleted(
      "translation",
      baseSnapshot({
        useDictationTranslation: true,
        translationTargetLanguage: "es",
        translationKey: "Alt+T",
      })
    ),
    true
  );

  assert.equal(
    mod.isFinishSetupStepCompleted("transforms", baseSnapshot({ transformHotkeyCount: 1 })),
    true
  );
  assert.equal(
    mod.isFinishSetupStepCompleted(
      "transforms",
      baseSnapshot({ waylandXWaylandOnly: true, customTransformsCount: 1 })
    ),
    true
  );
  assert.equal(
    mod.isFinishSetupStepCompleted(
      "transforms",
      baseSnapshot({ waylandXWaylandOnly: false, customTransformsCount: 1 })
    ),
    false
  );

  assert.equal(
    mod.isFinishSetupStepCompleted(
      "screenContext",
      baseSnapshot({ voiceAgentScreenContext: true, screenRecordingGranted: false })
    ),
    false
  );
  assert.equal(
    mod.isFinishSetupStepCompleted(
      "screenContext",
      baseSnapshot({ voiceAgentScreenContext: true, screenRecordingGranted: true })
    ),
    true
  );
  assert.equal(mod.isFinishSetupStepCompleted("skills", baseSnapshot({ skillsCount: 1 })), true);
});

test("skip and permanent retire flags are scoped per account and filter unknown IDs", async (t) => {
  const mod = await loadStateModule(t);
  const storage = createMemoryStorage();

  assert.equal(mod.isFinishSetupRetired(storage, "guest"), false);
  mod.setFinishSetupRetired(true, storage, "guest");
  assert.equal(mod.isFinishSetupRetired(storage, "guest"), true);
  // Retiring as guest must not retire a signed-in user's guide.
  assert.equal(mod.isFinishSetupRetired(storage, "user-123"), false);

  storage.setItem(
    mod.finishSetupStorageKey(mod.FINISH_SETUP_SKIPPED_KEY, "user-123"),
    JSON.stringify(["translation", "invalidStep"])
  );
  assert.deepEqual(mod.readSkippedSteps(storage, "user-123"), ["translation"]);
  assert.deepEqual(mod.readSkippedSteps(storage, "user-456"), []);

  mod.writeSkippedSteps(["calendar", "skills"], storage, "user-123");
  assert.deepEqual(mod.readSkippedSteps(storage, "user-123"), ["calendar", "skills"]);
});

test("getNextPendingStep skips current step and never loops back onto itself", async (t) => {
  const mod = await loadStateModule(t);
  const steps = [{ id: "calendar" }, { id: "dictionary" }, { id: "skills" }];

  // Only current step is pending -> returns null rather than self.
  assert.equal(
    mod.getNextPendingStep("dictionary", steps, {
      calendar: "done",
      dictionary: "pending",
      skills: "skipped",
    }),
    null
  );

  // Wraps around cleanly to an earlier pending step.
  assert.equal(
    mod.getNextPendingStep("skills", steps, {
      calendar: "pending",
      dictionary: "done",
      skills: "done",
    }),
    "calendar"
  );
});

test("canUseVisionByPolicy gates non-vision managed providers and localOnly", async (t) => {
  const mod = await loadStateModule(t);
  const unmanaged = { status: "unmanaged", policy: null };

  assert.equal(mod.canUseVisionByPolicy(unmanaged, { kind: "manual" }, false), true);
  assert.equal(mod.canUseVisionByPolicy(unmanaged, { kind: "manual" }, true), false);
  assert.equal(
    mod.canUseVisionByPolicy(unmanaged, { kind: "managed", provider: "bedrock" }, false),
    false
  );
  assert.equal(
    mod.canUseVisionByPolicy(unmanaged, { kind: "managed", provider: "azure" }, false),
    false
  );
  assert.equal(
    mod.canUseVisionByPolicy(unmanaged, { kind: "managed", provider: "anthropic" }, false),
    true
  );
});

test("prerequisite resolver handles vision, s1-mini, BYOK keys, managed errors, tooSlow, and localOnly", async (t) => {
  const mod = await loadStateModule(t, { transformIssue: "transforms.errors.cleanupOnlyModel" });

  const unmanagedPolicy = { status: "unmanaged", policy: null };
  const strongMac = {
    platform: "darwin",
    arch: "arm64",
    memoryGb: 36,
    appleChip: { generation: 4, tier: "Max" },
  };
  const m4ProMac = {
    platform: "darwin",
    arch: "arm64",
    memoryGb: 24,
    appleChip: { generation: 4, tier: "Pro" },
  };
  const smallMac = {
    platform: "darwin",
    arch: "arm64",
    memoryGb: 8,
    appleChip: { generation: 1, tier: "" },
  };

  const cloudCleanupOff = {
    isSignedIn: true,
    useCleanupModel: false,
    useDictationAgent: true,
    spokenLanguages: ["en"],
    enterpriseSetupMode: "manual",
    cleanupMode: "openwhispr",
    cleanupCloudMode: "openwhispr",
    cleanupProvider: "openwhispr",
    cleanupModel: "",
    translationMode: "openwhispr",
    translationCloudMode: "openwhispr",
    dictationAgentMode: "openwhispr",
    dictationAgentCloudMode: "openwhispr",
  };
  assert.deepEqual(
    mod.resolveFinishSetupPrerequisite({
      stepId: "toneStyle",
      settings: cloudCleanupOff,
      policy: unmanagedPolicy,
      computerProfile: strongMac,
      managedScopes: { dictationCleanup: { kind: "manual" } },
    }),
    { kind: "cleanupOff" }
  );

  // Managed enterprise route error surfaces explicit managedError prerequisite.
  assert.deepEqual(
    mod.resolveFinishSetupPrerequisite({
      stepId: "toneStyle",
      settings: cloudCleanupOff,
      policy: unmanagedPolicy,
      computerProfile: strongMac,
      managedScopes: { dictationCleanup: { kind: "error" } },
    }),
    { kind: "managedError", settingsSubTab: "dictationCleanup" }
  );

  // Local mode with no cleanup or assistant models on a 36GB Mac -> offers recommended downloads
  const localMissing = {
    isSignedIn: false,
    useCleanupModel: false,
    useDictationAgent: false,
    spokenLanguages: ["en"],
    enterpriseSetupMode: "manual",
    cleanupMode: "local",
    cleanupCloudMode: "openwhispr",
    cleanupProvider: "",
    cleanupModel: "",
    translationMode: "local",
    translationCloudMode: "openwhispr",
    translationProvider: "",
    translationModel: "",
    dictationAgentMode: "local",
    dictationAgentCloudMode: "openwhispr",
    dictationAgentProvider: "",
    dictationAgentModel: "",
  };
  const cleanupPrereq = mod.resolveFinishSetupPrerequisite({
    stepId: "toneStyle",
    settings: localMissing,
    policy: unmanagedPolicy,
    computerProfile: strongMac,
    managedScopes: { dictationCleanup: { kind: "manual" } },
  });
  assert.equal(cleanupPrereq?.kind, "downloadLocalModel");
  assert.equal(cleanupPrereq?.rowKind, "cleanup");
  assert.equal(cleanupPrereq?.settingsSubTab, "dictationCleanup");

  // Downloading assistant model for Skills while Ribbon 1 is configured keeps Ribbon 1 intact.
  const skillsWithRibbon = mod.resolveFinishSetupPrerequisite({
    stepId: "skills",
    settings: {
      ...localMissing,
      cleanupModel: "openwhispr-text-edit-2b-v1-q4_k_m",
    },
    policy: unmanagedPolicy,
    computerProfile: strongMac,
    managedScopes: { dictationAgent: { kind: "manual" } },
  });
  assert.equal(skillsWithRibbon?.kind, "downloadLocalModel");
  assert.equal(skillsWithRibbon?.rowKind, "assistant");
  assert.equal(skillsWithRibbon?.replaceCleanup, false);
  assert.equal(skillsWithRibbon?.settingsSubTab, "dictationAgent");

  // Screen Context on local mode must NOT offer a text-only local download; it requires vision.
  const screenLocalPrereq = mod.resolveFinishSetupPrerequisite({
    stepId: "screenContext",
    settings: {
      ...localMissing,
      useDictationAgent: true,
      dictationAgentModel: "qwen3.5-4b-q4_k_m",
    },
    policy: unmanagedPolicy,
    computerProfile: strongMac,
    managedScopes: { dictationAgent: { kind: "manual" } },
  });
  assert.equal(screenLocalPrereq?.kind, "needsVisionModel");

  // Rewrites with s1-mini cleanup-only model is detected via runsOnlyDictationCleanup.
  const s1MiniPrereq = mod.resolveFinishSetupPrerequisite({
    stepId: "transforms",
    settings: {
      ...localMissing,
      cleanupModel: "s1-mini-q4_k_m",
    },
    policy: unmanagedPolicy,
    computerProfile: strongMac,
    managedScopes: { dictationCleanup: { kind: "manual" } },
    transformModelIssue: null,
  });
  assert.equal(s1MiniPrereq?.kind, "downloadLocalModel");
  assert.equal(s1MiniPrereq?.rowKind, "assistant");
  assert.equal(s1MiniPrereq?.cleanupOnlyReason, true);
  assert.equal(s1MiniPrereq?.replaceCleanup, true);

  // BYOK provider with empty API key is caught and routes to configureModel.
  const byokNoKey = mod.resolveFinishSetupPrerequisite({
    stepId: "translation",
    settings: {
      ...localMissing,
      translationMode: "providers",
      translationProvider: "openai",
      translationModel: "gpt-4o-mini",
      openaiApiKey: "",
    },
    policy: unmanagedPolicy,
    computerProfile: strongMac,
    managedScopes: { dictationTranslation: { kind: "manual" } },
  });
  assert.deepEqual(byokNoKey, {
    kind: "configureModel",
    settingsSubTab: "dictationTranslation",
  });

  // 24GB M4 Pro is classified as tooSlow for assistant -> reports reason: "tooSlow".
  const m4ProPrereq = mod.resolveFinishSetupPrerequisite({
    stepId: "skills",
    settings: localMissing,
    policy: unmanagedPolicy,
    computerProfile: m4ProMac,
    managedScopes: { dictationAgent: { kind: "manual" } },
  });
  assert.equal(m4ProPrereq?.kind, "machineTooSmallForLocal");
  assert.equal(m4ProPrereq?.reason, "tooSlow");

  // 8GB Mac reports memory reason and respects localOnly (cloudAllowed: false).
  const smallMacLocalOnly = mod.resolveFinishSetupPrerequisite({
    stepId: "skills",
    settings: localMissing,
    policy: unmanagedPolicy,
    computerProfile: smallMac,
    managedScopes: { dictationAgent: { kind: "manual" } },
    localOnly: true,
  });
  assert.equal(smallMacLocalOnly?.kind, "machineTooSmallForLocal");
  assert.equal(smallMacLocalOnly?.reason, "memory");
  assert.equal(smallMacLocalOnly?.cloudAllowed, false);

  // Dictionary & Snippets never hard-block on prerequisites.
  assert.equal(
    mod.resolveFinishSetupPrerequisite({
      stepId: "dictionary",
      settings: localMissing,
      policy: unmanagedPolicy,
      computerProfile: smallMac,
    }),
    null
  );
  assert.equal(
    mod.resolveFinishSetupPrerequisite({
      stepId: "snippets",
      settings: localMissing,
      policy: unmanagedPolicy,
      computerProfile: smallMac,
    }),
    null
  );
});

test("hasOpenedFinishSetup persists independently per account scope", async (t) => {
  const mod = await loadStateModule(t);
  const storage = createMemoryStorage();

  assert.equal(mod.hasOpenedFinishSetup(storage, "user-a"), false);
  assert.equal(mod.hasOpenedFinishSetup(storage, "user-b"), false);

  mod.setFinishSetupOpened(true, storage, "user-a");
  assert.equal(mod.hasOpenedFinishSetup(storage, "user-a"), true);
  assert.equal(mod.hasOpenedFinishSetup(storage, "user-b"), false);
  assert.equal(mod.hasOpenedFinishSetup(storage, null), false);

  mod.setFinishSetupOpened(false, storage, "user-a");
  assert.equal(mod.hasOpenedFinishSetup(storage, "user-a"), false);
});

test("screenContext step completes when screen annotation is enabled with a shortcut", async (t) => {
  const mod = await loadStateModule(t);

  assert.equal(
    mod.isFinishSetupStepCompleted(
      "screenContext",
      baseSnapshot({
        isMac: true,
        screenRecordingGranted: true,
        voiceAgentScreenContext: false,
        annotateEnabled: true,
        annotateKey: "",
      })
    ),
    false
  );

  assert.equal(
    mod.isFinishSetupStepCompleted(
      "screenContext",
      baseSnapshot({
        isMac: true,
        screenRecordingGranted: false,
        voiceAgentScreenContext: false,
        annotateEnabled: true,
        annotateKey: "CommandOrControl+Shift+A",
      })
    ),
    false
  );

  assert.equal(
    mod.isFinishSetupStepCompleted(
      "screenContext",
      baseSnapshot({
        isMac: true,
        screenRecordingGranted: true,
        voiceAgentScreenContext: false,
        annotateEnabled: true,
        annotateKey: "CommandOrControl+Shift+A",
      })
    ),
    true
  );

  // On Wayland XWayland-only, translation completes once enabled with a target language.
  assert.equal(
    mod.isFinishSetupStepCompleted(
      "translation",
      baseSnapshot({
        useDictationTranslation: true,
        translationTargetLanguage: "es",
        translationKey: "",
        waylandXWaylandOnly: true,
      })
    ),
    true
  );
});

test("explicit vision override that fails credentials does not fall back to base agent", async (t) => {
  const mod = await loadStateModule(t);
  const settings = {
    isSignedIn: true,
    useDictationAgent: true,
    useDictationAgentVisionModel: true,
    dictationAgentMode: "openwhispr",
    dictationAgentProvider: "openwhispr",
    dictationAgentModel: "",
    dictationAgentCloudMode: "openwhispr",
    dictationAgentVisionMode: "providers",
    dictationAgentVisionProvider: "openai",
    dictationAgentVisionModel: "gpt-4o",
    dictationAgentVisionCloudMode: "providers",
    dictationAgentVisionCloudBaseUrl: "",
    openaiApiKey: "",
  };
  const prereq = mod.resolveFinishSetupPrerequisite({
    stepId: "screenContext",
    settings,
    policy: { status: "unmanaged", policy: null, appVersion: null },
    computerProfile: null,
    managedScopes: { dictationAgent: { kind: "manual" } },
  });
  assert.equal(prereq?.kind, "needsVisionModel");
});
