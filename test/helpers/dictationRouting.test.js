const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../src/helpers/dictationRouting.js");

test("voice agent hotkey routes to the agent", async () => {
  const { resolveDictationRouteKind } = await load();

  assert.equal(
    resolveDictationRouteKind({
      cleanupReachable: true,
      voiceAgentRequested: true,
    }),
    "agent"
  );
});

test("voice agent hotkey never triggers cleanup", async () => {
  const { resolveDictationRouteKind } = await load();

  // Even with the dictation agent unreachable, a voice assistant recording
  // takes the agent route: standalone commands run on the chat scope in the
  // panel, so only selection edits (decided later) need this scope.
  assert.equal(
    resolveDictationRouteKind({
      cleanupReachable: true,
      voiceAgentRequested: true,
    }),
    "agent"
  );
});

test("voice agent hotkey wins over translation when both flags are present", async () => {
  const { resolveDictationRouteKind } = await load();

  assert.equal(
    resolveDictationRouteKind({
      cleanupReachable: true,
      voiceAgentRequested: true,
      translationRequested: true,
      translationReachable: false,
    }),
    "agent"
  );
});

test("normal dictation routes to cleanup and never to the agent", async () => {
  const { resolveDictationRouteKind } = await load();

  assert.equal(
    resolveDictationRouteKind({
      cleanupReachable: true,
      voiceAgentRequested: false,
    }),
    "cleanup"
  );
});

test("skips reasoning when nothing is reachable", async () => {
  const { resolveDictationRouteKind } = await load();

  assert.equal(
    resolveDictationRouteKind({
      cleanupReachable: false,
      voiceAgentRequested: false,
    }),
    "skip"
  );
});

test("agent is reachable in self-hosted mode without an explicit model", async () => {
  const { resolveDictationAgentReachability } = await load();

  assert.equal(
    resolveDictationAgentReachability({
      useDictationAgent: true,
      dictationAgentMode: "self-hosted",
      dictationAgentProvider: undefined,
      dictationAgentModel: "",
      isSelfHostedAgent: true,
    }),
    true
  );
});

test("agent is unreachable with an empty model on a model-required provider", async () => {
  const { resolveDictationAgentReachability } = await load();

  assert.equal(
    resolveDictationAgentReachability({
      useDictationAgent: true,
      dictationAgentMode: "providers",
      dictationAgentProvider: "openai",
      dictationAgentModel: "   ",
      isSelfHostedAgent: false,
    }),
    false
  );
});

test("agent is reachable with an explicit model (BYOK/local/enterprise)", async () => {
  const { resolveDictationAgentReachability } = await load();

  assert.equal(
    resolveDictationAgentReachability({
      useDictationAgent: true,
      dictationAgentMode: "providers",
      dictationAgentProvider: "openai",
      dictationAgentModel: "gpt-5.5",
      isSelfHostedAgent: false,
    }),
    true
  );
});

test("disabling the dictation agent overrides reachability", async () => {
  const { resolveDictationAgentReachability } = await load();

  assert.equal(
    resolveDictationAgentReachability({
      useDictationAgent: false,
      dictationAgentMode: "self-hosted",
      dictationAgentProvider: undefined,
      dictationAgentModel: "",
      isSelfHostedAgent: true,
    }),
    false
  );
});

test("translation hotkey routes to translation when reachable", async () => {
  const { resolveDictationRouteKind } = await load();

  assert.equal(
    resolveDictationRouteKind({
      cleanupReachable: true,
      voiceAgentRequested: false,
      translationRequested: true,
      translationReachable: true,
    }),
    "translation"
  );
});

test("unreachable translation degrades to cleanup, not to the agent", async () => {
  const { resolveDictationRouteKind } = await load();

  // Deliberately different from the voice agent's hard skip: a dictation meant
  // for translation is still a useful dictation, so keep the cleanup.
  assert.equal(
    resolveDictationRouteKind({
      cleanupReachable: true,
      voiceAgentRequested: false,
      translationRequested: true,
      translationReachable: false,
    }),
    "cleanup"
  );
});

test("unreachable translation with unreachable cleanup skips reasoning", async () => {
  const { resolveDictationRouteKind } = await load();

  assert.equal(
    resolveDictationRouteKind({
      cleanupReachable: false,
      voiceAgentRequested: false,
      translationRequested: true,
      translationReachable: false,
    }),
    "skip"
  );
});

test("normal dictation never takes the translation route", async () => {
  const { resolveDictationRouteKind } = await load();

  assert.equal(
    resolveDictationRouteKind({
      cleanupReachable: true,
      voiceAgentRequested: false,
      translationRequested: false,
      translationReachable: true,
    }),
    "cleanup"
  );
});

test("translation is unreachable when disabled", async () => {
  const { resolveDictationTranslationReachability } = await load();

  assert.equal(
    resolveDictationTranslationReachability({
      useDictationTranslation: false,
      translationTargetLanguage: "it",
      translationMode: "providers",
      translationProvider: "openai",
      translationModel: "gpt-5-mini",
      isSelfHostedTranslation: false,
    }),
    false
  );
});

test("translation is unreachable without a target language", async () => {
  const { resolveDictationTranslationReachability } = await load();

  assert.equal(
    resolveDictationTranslationReachability({
      useDictationTranslation: true,
      translationTargetLanguage: "   ",
      translationMode: "providers",
      translationProvider: "openai",
      translationModel: "gpt-5-mini",
      isSelfHostedTranslation: false,
    }),
    false
  );
});

test("translation is reachable in self-hosted mode without an explicit model", async () => {
  const { resolveDictationTranslationReachability } = await load();

  assert.equal(
    resolveDictationTranslationReachability({
      useDictationTranslation: true,
      translationTargetLanguage: "it",
      translationMode: "self-hosted",
      translationProvider: undefined,
      translationModel: "",
      isSelfHostedTranslation: true,
    }),
    true
  );
});

test("translation needs a model on model-required providers", async () => {
  const { resolveDictationTranslationReachability } = await load();

  assert.equal(
    resolveDictationTranslationReachability({
      useDictationTranslation: true,
      translationTargetLanguage: "it",
      translationMode: "providers",
      translationProvider: "openai",
      translationModel: "  ",
      isSelfHostedTranslation: false,
    }),
    false
  );

  assert.equal(
    resolveDictationTranslationReachability({
      useDictationTranslation: true,
      translationTargetLanguage: "it",
      translationMode: "providers",
      translationProvider: "openai",
      translationModel: "qwen3:8b",
      isSelfHostedTranslation: false,
    }),
    true
  );
});

test("local mode resolves the local provider, not stale provider state", async () => {
  const { resolveDictationAgentProvider } = await load();

  assert.equal(
    resolveDictationAgentProvider({
      dictationAgentMode: "local",
      dictationAgentProvider: "qwen",
    }),
    "local"
  );
});

test("BYOK providers mode passes the stored provider through", async () => {
  const { resolveDictationAgentProvider } = await load();

  assert.equal(
    resolveDictationAgentProvider({
      dictationAgentMode: "providers",
      dictationAgentProvider: "anthropic",
    }),
    "anthropic"
  );
});

test("blank stored provider resolves to undefined outside local mode", async () => {
  const { resolveDictationAgentProvider } = await load();

  assert.equal(
    resolveDictationAgentProvider({
      dictationAgentMode: "providers",
      dictationAgentProvider: "  ",
    }),
    undefined
  );
});

test("local mode wins over a stale provider", async () => {
  const { resolveDictationAgentProvider } = await load();

  assert.equal(
    resolveDictationAgentProvider({
      dictationAgentMode: "local",
      dictationAgentProvider: "openai",
    }),
    "local"
  );
});

test("self-hosted mode clears stale providers", async () => {
  const { resolveDictationAgentProvider } = await load();

  assert.equal(
    resolveDictationAgentProvider({
      dictationAgentMode: "self-hosted",
      dictationAgentProvider: "openai",
    }),
    undefined
  );
});

test("self-hosted mode is unreachable without its endpoint", async () => {
  const { resolveDictationAgentReachability } = await load();

  assert.equal(
    resolveDictationAgentReachability({
      useDictationAgent: true,
      dictationAgentMode: "self-hosted",
      dictationAgentProvider: undefined,
      dictationAgentModel: "gpt-5-mini",
      isSelfHostedAgent: false,
    }),
    false
  );
});

test("provider and enterprise modes require an explicit provider", async () => {
  const { resolveDictationAgentReachability } = await load();

  for (const dictationAgentMode of ["providers", "enterprise"]) {
    assert.equal(
      resolveDictationAgentReachability({
        useDictationAgent: true,
        dictationAgentMode,
        dictationAgentProvider: undefined,
        dictationAgentModel: "gpt-5-mini",
        isSelfHostedAgent: false,
      }),
      false
    );
  }
});

test("display provider follows the active mode instead of stale state", async () => {
  const { resolveDictationAgentDisplayProvider } = await load();

  assert.equal(
    resolveDictationAgentDisplayProvider({
      dictationAgentMode: "local",
      dictationAgentProvider: "openai",
    }),
    "local"
  );
  assert.equal(
    resolveDictationAgentDisplayProvider({
      dictationAgentMode: "self-hosted",
      dictationAgentProvider: "openai",
    }),
    "self-hosted"
  );
});

test("translation provider: mode wins over a stale provider", async () => {
  const { resolveTranslationProviderId } = await load();

  for (const [translationMode, translationProvider, expected] of [
    ["providers", " groq ", "groq"],
    ["local", "qwen", "local"],
    ["local", "openai", "local"],
    ["self-hosted", "openai", undefined],
  ]) {
    assert.equal(
      resolveTranslationProviderId({
        translationMode,
        translationProvider,
      }),
      expected
    );
  }
});

test("translation provider: empty local provider routes to llama.cpp", async () => {
  const { resolveTranslationProviderId } = await load();

  assert.equal(
    resolveTranslationProviderId({
      translationMode: "local",
      translationProvider: "",
    }),
    "local"
  );
});

test("translation provider: incomplete provider modes fail closed", async () => {
  const { resolveTranslationProviderId } = await load();

  for (const translationMode of ["providers", "enterprise"]) {
    assert.equal(
      resolveTranslationProviderId({
        translationMode,
        translationProvider: "  ",
      }),
      undefined
    );
  }
});

// Screen-context image routing on the agent route.
const imageTarget = {
  hasScreenContext: true,
  visionOverrideActive: false,
  visionProviderImageWired: false,
  baseProviderImageWired: true,
  baseModelSupportsVision: false,
};

test("no captured screenshot never attaches", async () => {
  const { resolveAgentImageTarget } = await load();

  assert.deepEqual(
    resolveAgentImageTarget({
      ...imageTarget,
      hasScreenContext: false,
      visionOverrideActive: true,
      visionProviderImageWired: true,
      baseModelSupportsVision: true,
    }),
    { attach: false, useVisionOverride: false }
  );
});

test("BYOK base model attaches only when the registry marks it vision-capable", async () => {
  const { resolveAgentImageTarget } = await load();

  assert.deepEqual(resolveAgentImageTarget({ ...imageTarget, baseModelSupportsVision: true }), {
    attach: true,
    useVisionOverride: false,
  });
  assert.deepEqual(resolveAgentImageTarget(imageTarget), {
    attach: false,
    useVisionOverride: false,
  });
});

test("an unwired base provider never gets the image", async () => {
  const { resolveAgentImageTarget } = await load();

  assert.deepEqual(
    resolveAgentImageTarget({
      ...imageTarget,
      baseProviderImageWired: false,
      baseModelSupportsVision: true,
    }),
    { attach: false, useVisionOverride: false }
  );
});

test("an active vision override wins over the base model", async () => {
  const { resolveAgentImageTarget } = await load();

  assert.deepEqual(
    resolveAgentImageTarget({
      ...imageTarget,
      visionOverrideActive: true,
      visionProviderImageWired: true,
      baseModelSupportsVision: true,
    }),
    { attach: true, useVisionOverride: true }
  );
});

test("an active override lets a text-only base agent still get screen context", async () => {
  const { resolveAgentImageTarget } = await load();

  assert.deepEqual(
    resolveAgentImageTarget({
      ...imageTarget,
      visionOverrideActive: true,
      visionProviderImageWired: true,
      baseProviderImageWired: false,
    }),
    { attach: true, useVisionOverride: true }
  );
});

test("an override on a provider that can't send images drops the screenshot", async () => {
  const { resolveAgentImageTarget } = await load();

  // The user pointed the override at a provider whose client has no image
  // path; quietly using the base model instead would ignore that choice.
  assert.deepEqual(
    resolveAgentImageTarget({
      ...imageTarget,
      visionOverrideActive: true,
      visionProviderImageWired: false,
    }),
    { attach: false, useVisionOverride: false }
  );
});

test("an override toggled on but never configured falls back to the base rules", async () => {
  const { resolveAgentImageTarget } = await load();

  // Unconfigured, the vision scope just inherits the agent's own config, so
  // the base capability checks decide — never force an image onto a
  // text-only model.
  assert.deepEqual(
    resolveAgentImageTarget({
      ...imageTarget,
      visionOverrideActive: false,
      baseModelSupportsVision: true,
    }),
    { attach: true, useVisionOverride: false }
  );
  assert.deepEqual(resolveAgentImageTarget({ ...imageTarget, visionOverrideActive: false }), {
    attach: false,
    useVisionOverride: false,
  });
});

test("an unconfigured cleanup warns once per broken setup, and again once it was fixed", async () => {
  const { cleanupUnconfiguredNotice } = await load();
  const settings = {
    useCleanupModel: true,
    cleanupMode: "providers",
    cleanupProvider: "openai",
  };
  const skipped = { skipped: true, cleanupReachable: false, settings };

  const first = cleanupUnconfiguredNotice(null, skipped);
  assert.equal(first.forget, false);
  assert.equal(first.notice.messageKey, "hooks.audioRecording.cleanupUnconfigured");
  assert.equal(first.notice.settingsTarget, "llms");
  assert.equal(first.notice.surface, "llm", "it gets the friendly cleanup toast");

  const shownKey = first.notice.setupKey;
  assert.equal(cleanupUnconfiguredNotice(shownKey, skipped).notice, null);
  const otherProvider = cleanupUnconfiguredNotice(shownKey, {
    ...skipped,
    settings: { ...settings, cleanupProvider: "anthropic" },
  });
  assert.notEqual(otherProvider.notice, null, "a different broken setup warns again");

  // Only a skipped dictation warns; a wake-word command was handled by the agent.
  assert.deepEqual(cleanupUnconfiguredNotice(null, { ...skipped, skipped: false }), {
    forget: false,
    notice: null,
  });

  for (const fixed of [
    { ...skipped, cleanupReachable: true },
    { ...skipped, settings: { ...settings, useCleanupModel: false } },
  ]) {
    assert.deepEqual(cleanupUnconfiguredNotice(shownKey, fixed), { forget: true, notice: null });
  }
});

test("a provider's rewrite stands in for cleanup unless the app's own must run", async () => {
  const { providerCleanupStandsIn } = await load();
  const plain = { useCleanupModel: true, customPrompts: { cleanup: "" }, toneStyleEnabled: false };
  const reachable = { cleanupReachable: true, providerLlmAllowed: true };
  const unreachable = { cleanupReachable: false, providerLlmAllowed: true };

  assert.equal(providerCleanupStandsIn(plain, reachable), true);
  assert.equal(providerCleanupStandsIn(plain, unreachable), true);
  assert.equal(providerCleanupStandsIn({ ...plain, useCleanupModel: false }, reachable), false);
  assert.equal(
    providerCleanupStandsIn(plain, { ...reachable, providerLlmAllowed: false }),
    false,
    "an org that refuses provider-run models gets no cloud rewrite"
  );

  // A custom prompt or a tone only reaches the app's cleanup, so it runs when it can.
  const customPrompt = { ...plain, customPrompts: { cleanup: "As a list." } };
  const tone = { ...plain, toneStyleEnabled: true };
  for (const settings of [customPrompt, tone]) {
    assert.equal(providerCleanupStandsIn(settings, reachable), false);
    assert.equal(providerCleanupStandsIn(settings, unreachable), true);
  }
  // An active per-app preset or custom style rule also needs the app's cleanup even when
  // category tones are turned off.
  assert.equal(providerCleanupStandsIn(plain, { ...reachable, hasAppRuleStyle: true }), false);
  assert.equal(providerCleanupStandsIn(plain, { ...unreachable, hasAppRuleStyle: true }), true);
});
