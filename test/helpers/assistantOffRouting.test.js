const test = require("node:test");
const assert = require("node:assert/strict");
const { loadAudioManager } = require("./harness/audioManager");

// Onboarding's "assistant off" writes the agent scope as this device with no model
// and turns the agent off (localSetupSettings.ts). That must keep normal dictation
// and the voice-assistant key on this device.
const ASSISTANT_OFF = {
  useCleanupModel: false,
  useDictationAgent: false,
  dictationAgentMode: "local",
  dictationAgentProvider: "",
  dictationAgentModel: "",
  dictationAgentRemoteUrl: "",
  preferredLanguage: "en",
  uiLanguage: "en",
  snippets: [],
};
const KEY = "__assistantOffRoutingSettings";

test("the switched-off agent scope is not reachable", async () => {
  const { resolveDictationAgentInference } =
    await import("../../src/helpers/dictationAgentInference.js");
  const agent = resolveDictationAgentInference(ASSISTANT_OFF);
  assert.equal(agent.reachable, false);
  assert.equal(agent.config.provider, "local");
  assert.equal(agent.displayProvider, "local");
});

async function loadRoute(t) {
  const { vite } = await loadAudioManager(t, {
    cachePrefix: "openwhispr-assistant-off-routing-test-",
    settingsKey: KEY,
    settings: ASSISTANT_OFF,
    mockModules: {
      // Every scope reads as the onboarding wrote it: this device, no model.
      "/stores/settingsStore": `
        const local = { mode: "local", provider: "", model: "" };
        export const getSettings = () => globalThis.${KEY};
        export const getEffectiveCleanupModel = () => "";
        export const selectResolvedLLMConfig = () => local;
      `,
      "/config/prompts": `
        export const resolvePrompt = () => "route prompt";
        export const appendScreenContextSuffix = (prompt) => prompt;
        export const wrapCleanupTranscript = (text) => text;
        export const getCleanupSystemPrompt = () => "cleanup prompt";
      `,
    },
  });
  const { resolveReasoningRoute } = await vite.ssrLoadModule("/helpers/audioManager.js");
  return (text, voiceAgentRequested = false) =>
    resolveReasoningRoute(text, ASSISTANT_OFF, "Jarvis", voiceAgentRequested, false);
}

test("speaking an assistant name during dictation goes out as plain dictation", async (t) => {
  const route = await loadRoute(t);
  const result = route("Jarvis, what is on my calendar today");
  assert.equal(result.kind, "skip");
  assert.equal(result.config, undefined, "no reasoning request is built");
});

test("the voice-assistant key with the assistant off stays on this device", async (t) => {
  const route = await loadRoute(t);
  const result = route("what is on my calendar today", true);
  assert.equal(result.kind, "agent");
  assert.equal(result.config.provider, "local");
  assert.equal(result.model, "");
  assert.equal(result.config.selectionEditReachable, false);
});
