const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

function makeSettings(overrides = {}) {
  return {
    useCleanupModel: true,
    cleanupMode: "openwhispr",
    cleanupCloudMode: "openwhispr",
    cleanupProvider: "openai",
    cleanupModel: "",
    cleanupCloudBaseUrl: "",
    cleanupRemoteUrl: "",
    cleanupDisableThinking: true,
    cleanupReasoningEffort: undefined,
    enterpriseSetupMode: "manual",
    isSignedIn: true,
    preferredLanguage: "en",
    chineseScriptPreference: "auto",
    englishVariantPreference: "auto",
    toneStyleEnabled: false,
    toneStyles: {
      personal: "casual",
      work: "professional",
      email: "formal",
      other: "casual",
    },
    customDictionary: [],
    snippets: [],
    uiLanguage: "en",
    ...overrides,
  };
}

const manualScope = () => ({ kind: "manual" });

test("finalizeAnnotateTranscript runs dictation cleanup, fails open, respects abort, and expands snippets last", async (t) => {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-annotate-cleanup-test-",
  });
  const { finalizeAnnotateTranscript } = await vite.ssrLoadModule(
    "/components/annotate/annotateTranscriptCleanup.ts"
  );

  // 1. Runs Dictation Cleanup when enabled, then expands snippets afterward so
  //    expanded values are never altered by the cleanup LLM.
  const calls = [];
  const expandedInputs = [];
  const cleanedResult = await finalizeAnnotateTranscript(
    "For the pop-up, we, it's cut off my sig",
    {
      deps: {
        getSettings: () =>
          makeSettings({
            snippets: [{ id: "1", trigger: "my sig", content: "— Chad" }],
          }),
        getManagedScopeResolution: manualScope,
        getAgentName: () => "OpenWhispr",
        processText: async (text, model, agentName, config) => {
          calls.push({ text, model, agentName, config });
          return "For the pop-up, it's cut off my sig";
        },
        expandSnippets: async (text) => {
          expandedInputs.push(text);
          return text.replace("my sig", "— Chad");
        },
      },
    }
  );

  assert.equal(calls.length, 1);
  assert.equal(calls[0].text, "For the pop-up, we, it's cut off my sig");
  assert.equal(calls[0].model, "");
  assert.equal(calls[0].config.inferenceScope, "dictationCleanup");
  assert.equal(calls[0].config.requireCompleteOutput, true);
  assert.equal(calls[0].config.temperature, 0);
  assert.deepEqual(expandedInputs, ["For the pop-up, it's cut off my sig"]);
  assert.equal(cleanedResult, "For the pop-up, it's cut off — Chad");

  // 2. Skips LLM cleanup when Dictation Cleanup is turned off.
  let skippedCalled = false;
  const skipped = await finalizeAnnotateTranscript("raw text here", {
    deps: {
      getSettings: () => makeSettings({ useCleanupModel: false }),
      getManagedScopeResolution: manualScope,
      processText: async () => {
        skippedCalled = true;
        return "cleaned";
      },
      expandSnippets: async (text) => text,
    },
  });
  assert.equal(skippedCalled, false);
  assert.equal(skipped, "raw text here");

  // 3. Fails open to the raw transcript on cleanup errors or blank responses.
  const afterError = await finalizeAnnotateTranscript("keep this raw text", {
    deps: {
      getSettings: () => makeSettings(),
      getManagedScopeResolution: manualScope,
      processText: async () => {
        throw new Error("provider timeout");
      },
      expandSnippets: async (text) => text,
    },
  });
  assert.equal(afterError, "keep this raw text");

  const afterBlank = await finalizeAnnotateTranscript("keep this too", {
    deps: {
      getSettings: () => makeSettings(),
      getManagedScopeResolution: manualScope,
      processText: async () => "   ",
      expandSnippets: async (text) => text,
    },
  });
  assert.equal(afterBlank, "keep this too");

  // 4. Aborting cancels the active provider request and resolves to empty string.
  const controller = new AbortController();
  const { isRequestCancelled } = await vite.ssrLoadModule("/services/ai/requestCancellation.ts");
  const cancelledProviders = [];
  let requestId;
  let releaseCall;
  const pending = finalizeAnnotateTranscript("cancel me", {
    signal: controller.signal,
    deps: {
      getSettings: () => makeSettings(),
      getManagedScopeResolution: manualScope,
      cancelProvider: (provider, requestId) => {
        cancelledProviders.push({ provider, requestId });
      },
      processText: async (_text, _model, _agentName, config) => {
        requestId = config.requestId;
        return new Promise((resolve) => {
          releaseCall = resolve;
        });
      },
      expandSnippets: async (text) => text,
    },
  });
  await new Promise((r) => setImmediate(r));
  controller.abort();
  // What the Cloud provider listens to; it cancels the request in main itself.
  assert.equal(isRequestCancelled(requestId), true);
  releaseCall("late cleaned text");
  assert.equal(await pending, "");
  assert.equal(cancelledProviders.length, 1);
  assert.equal(cancelledProviders[0].provider, "openwhispr");

  // 5. Omits temperature override for direct Gemini BYOK and applies English spelling preference.
  let capturedConfig = null;
  let capturedModel = null;
  const british = await finalizeAnnotateTranscript("fix color alignment", {
    deps: {
      getSettings: () =>
        makeSettings({
          cleanupMode: "providers",
          cleanupProvider: "gemini",
          cleanupModel: "gemini-2.5-flash",
          englishVariantPreference: "en-GB",
        }),
      getManagedScopeResolution: manualScope,
      processText: async (_text, model, _agent, config) => {
        capturedModel = model;
        capturedConfig = config;
        return "Fix color alignment.";
      },
      expandSnippets: async (text) => text,
    },
  });
  assert.equal(capturedModel, "gemini-2.5-flash");
  assert.equal(capturedConfig.temperature, undefined);
  assert.equal(british, "Fix colour alignment.");

  // 6. Signed-out Cloud with a stale cleanupModel never dispatches cleanup.
  let staleCloudCalled = false;
  const staleCloud = await finalizeAnnotateTranscript("keep raw when signed out", {
    deps: {
      getSettings: () =>
        makeSettings({
          isSignedIn: false,
          cleanupMode: "openwhispr",
          cleanupCloudMode: "openwhispr",
          cleanupModel: "gpt-4o-mini",
        }),
      getManagedScopeResolution: manualScope,
      refreshEnterpriseIdentityForUse: async () => {},
      processText: async () => {
        staleCloudCalled = true;
        return "should not run";
      },
      expandSnippets: async (text) => text,
    },
  });
  assert.equal(staleCloudCalled, false);
  assert.equal(staleCloud, "keep raw when signed out");

  // 7. Awaits refreshEnterpriseIdentityForUse before resolving managed cleanup scope.
  let managedRefreshed = false;
  let managedModelUsed = null;
  const managedResult = await finalizeAnnotateTranscript("enterprise dictation", {
    deps: {
      getSettings: () =>
        makeSettings({
          isSignedIn: true,
          cleanupMode: "providers",
          cleanupProvider: "",
          cleanupModel: "",
          enterpriseSetupMode: "managed",
        }),
      refreshEnterpriseIdentityForUse: async () => {
        managedRefreshed = true;
      },
      getManagedScopeResolution: () =>
        managedRefreshed
          ? { kind: "managed", provider: "bedrock", model: "anthropic.claude-3-5" }
          : { kind: "error", code: "MANAGED_CONFIG_LOADING", message: "Loading" },
      processText: async (_text, model) => {
        managedModelUsed = model;
        return "Enterprise dictation.";
      },
      expandSnippets: async (text) => text,
    },
  });
  assert.equal(managedRefreshed, true);
  assert.equal(managedModelUsed, "anthropic.claude-3-5");
  assert.equal(managedResult, "Enterprise dictation.");
});
