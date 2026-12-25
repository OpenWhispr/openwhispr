const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { managedPolicy } = require("../helpers/harness/policyFixtures");

const SELECTION = "teh text";
const LOCAL = { cleanupMode: "local", cleanupProvider: "qwen", cleanupModel: "qwen3-8b-q4_k_m" };
const OPENAI = {
  cleanupMode: "providers",
  cleanupCloudMode: "byok",
  cleanupProvider: "openai",
  cleanupModel: "gpt-6-luna",
};

async function mount(t, settings = {}) {
  const cancelled = [];
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        cancelLocalReasoning: async (id) => cancelled.push(id),
        cancelCloudReason: (id) => cancelled.push(id),
      },
    },
  });
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-run-transform-" });
  const { runTransformOnText } = await vite.ssrLoadModule("/services/runTransform.ts");
  const { getTransformModelIssue } = await vite.ssrLoadModule(
    "/components/toneStyle/dictationCleanup.ts"
  );
  const service = (await vite.ssrLoadModule("/services/ReasoningService.ts")).default;
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  t.after(() => service.destroy());
  usePolicyStore.setState({ status: "unmanaged", appVersion: "1.12.6", policy: null });
  useSettingsStore.setState({ useCleanupModel: false, isSignedIn: false, ...settings });

  const requests = [];
  let reply = ({ marker }) => `the text${marker}`;
  service.processText = async (text, model, _agentName, config) => {
    requests.push({ text, model, config });
    const marker = config.systemPrompt.match(/exact completion marker[^:]*: (\S+)$/)?.[1] ?? "";
    return reply({ marker, config });
  };
  return {
    requests,
    cancelled,
    issue: getTransformModelIssue,
    set: (next) => useSettingsStore.setState(next),
    setPolicy: (policy) => usePolicyStore.setState({ status: "managed", policy }),
    replyWith: (next) => (reply = next),
    useRealService: () => delete service.processText,
    run: (options = {}) =>
      runTransformOnText({
        transformId: "polish",
        selectedText: SELECTION,
        signal: new AbortController().signal,
        ...options,
      }),
  };
}

test("a transform runs its own prompt on the cleanup model with cleanup off", async (t) => {
  const h = await mount(t, OPENAI);
  assert.equal(await h.run(), "the text");
  const [{ text, model, config }] = h.requests;
  assert.equal(model, "gpt-6-luna");
  assert.equal(config.provider, "openai");
  assert.equal(config.inferenceScope, "dictationCleanup");
  assert.equal(config.requireCompleteOutput, true);
  assert.equal(JSON.parse(text).selectedText, SELECTION);
  assert.match(config.systemPrompt, /TEXT TRANSFORM MODE/);
  assert.match(config.systemPrompt, /Preserve the selected text's language, meaning, line breaks/);
});

test("a local model answers in JSON and isn't waited for longer than a dictation would", async (t) => {
  const h = await mount(t, LOCAL);
  h.replyWith(() => '{"replacement":"the text"}');
  assert.equal(await h.run(), "the text");
  const [{ config }] = h.requests;
  assert.equal(config.provider, "local");
  assert.equal(config.responseFormat.type, "json_object");
  assert.equal(config.busyWaitMs, 2000);
});

test("a cut-off reply is refused rather than pasted", async (t) => {
  const h = await mount(t, OPENAI);
  h.replyWith(() => "the te");
  await assert.rejects(h.run(), { code: "SELECTION_EDIT_INVALID_RESPONSE" });
});

test("a cancelled transform ends its request and discards a late reply", async (t) => {
  const h = await mount(t, LOCAL);
  const controller = new AbortController();
  h.replyWith(() => {
    controller.abort();
    return '{"replacement":"late"}';
  });
  await assert.rejects(h.run({ signal: controller.signal }), { name: "AbortError" });
  assert.deepEqual(h.cancelled, [h.requests[0].config.requestId]);
});

test("a cancelled Cloud transform ends that request once, after the longer Cloud wait", async (t) => {
  const h = await mount(t, {
    cleanupMode: "openwhispr",
    cleanupCloudMode: "openwhispr",
    isSignedIn: true,
  });
  h.useRealService();
  const controller = new AbortController();
  let options;
  globalThis.window.electronAPI.cloudReason = async (_text, opts) => {
    options = opts;
    controller.abort();
    return { success: false, error: "Cancelled", code: "REASON_CANCELLED" };
  };
  await assert.rejects(h.run({ signal: controller.signal }));
  assert.deepEqual(h.cancelled, [options.requestId]);
  assert.equal(options.purpose, "cleanup");
  assert.equal(options.timeoutSeconds, 100);
});

test("a policy that allows no model refuses the run before anything is sent", async (t) => {
  const h = await mount(t, OPENAI);
  h.setPolicy(managedPolicy());
  await assert.rejects(h.run(), { messageKey: "common.policyAiProcessingRestricted" });
  assert.equal(h.requests.length, 0);
});

test("a transform with no usable model says why and sends nothing", async (t) => {
  const h = await mount(t, OPENAI);
  assert.equal(h.issue(), null);
  for (const [settings, issue] of [
    [LOCAL, null],
    [{ ...LOCAL, cleanupModel: "" }, "transforms.errors.noModel"],
    [{ ...LOCAL, cleanupModel: "s1-mini-q4_k_m" }, "transforms.errors.cleanupOnlyModel"],
    [
      { ...OPENAI, cleanupProvider: "custom", cleanupCloudBaseUrl: " " },
      "transforms.errors.noModel",
    ],
    [{ cleanupMode: "self-hosted", cleanupRemoteUrl: "" }, "transforms.errors.noModel"],
    [
      { cleanupMode: "openwhispr", cleanupCloudMode: "openwhispr", isSignedIn: false },
      "hooks.audioRecording.cleanupSignedOut",
    ],
    [{ cleanupMode: "openwhispr", cleanupCloudMode: "openwhispr", isSignedIn: true }, null],
  ]) {
    h.set(settings);
    assert.equal(h.issue(), issue, JSON.stringify(settings));
    if (issue) await assert.rejects(h.run(), { code: "TRANSFORM_NO_MODEL", messageKey: issue });
  }
  assert.equal(h.requests.length, 0);
});

test("a transform that follows Tone & Style takes the app's tone, or its rule's style", async (t) => {
  const rule = (id, style) => ({
    id,
    enabled: true,
    match: { kind: "site", urlHost: "example.com" },
    style,
  });
  const h = await mount(t, {
    ...OPENAI,
    toneStyleEnabled: true,
    toneStyles: { personal: "casual", work: "formal", email: "excited", other: "formal" },
    appDictationRules: [
      rule("custom", { mode: "custom", instruction: "Talk like a pirate" }),
      rule("preset", { mode: "preset", tone: "very_casual" }),
      rule("raw", { mode: "raw" }),
    ],
  });
  const promptFor = async (matchedRuleId, transformId = "polish") => {
    await h.run({ transformId, target: { appCategory: "email", matchedRuleId } });
    return h.requests.at(-1).config.systemPrompt;
  };
  const defaultPrompt = await promptFor(null);
  const presetPrompt = await promptFor("preset");
  const customPrompt = await promptFor("custom");
  assert.match(defaultPrompt, /the user's email style: upbeat/);
  assert.match(
    defaultPrompt,
    /Keep each "you" form already in the text \(such as du\/Sie, tu\/vous or tú\/usted\) as it is unless asked to change it\./
  );
  assert.match(presetPrompt, /the user's email style: very casual/);
  assert.match(
    presetPrompt,
    /Keep each "you" form already in the text \(such as du\/Sie, tu\/vous or tú\/usted\) as it is unless asked to change it\./
  );
  assert.match(customPrompt, /in this style: Talk like a pirate\./);
  assert.match(
    customPrompt,
    /unless the instruction or this style asks for another; a style that asks for one overrides any instruction to keep it\./
  );
  assert.doesNotMatch(await promptFor("raw"), /Write the result in/);
  assert.doesNotMatch(await promptFor("custom", "prompt-engineer"), /Write the result in/);

  // Rules apply on their own, with the tones per kind of app off.
  h.set({ toneStyleEnabled: false });
  assert.match(await promptFor("custom"), /Talk like a pirate/);
  assert.doesNotMatch(await promptFor(null), /Write the result in/);
});

test("hosted transform strips leaked thinking tags before extracting the replacement", async (t) => {
  const h = await mount(t, { ...OPENAI, cleanupDisableThinking: false });
  h.replyWith(({ marker }) => `<think>internal reasoning</think>Clean sentence.${marker}`);
  assert.equal(await h.run(), "Clean sentence.");
});

test("a transform keeps <think> tags that are part of the user's text", async (t) => {
  const h = await mount(t, OPENAI);
  for (const text of [
    "Wrap your reasoning in <think>step by step</think> tags.",
    "Open your reply with a <think> tag.",
  ]) {
    h.replyWith(({ marker }) => `<think>internal reasoning</think>${text}${marker}`);
    assert.equal(await h.run({ selectedText: text }), text);
    h.replyWith(({ marker }) => `${text}${marker}`);
    assert.equal(await h.run({ selectedText: text }), text);
  }
  assert.equal(h.requests[0].config.keepQuotedThinking, true);
});

test("a self-hosted model's reply keeps the user's <think> tags too", async (t) => {
  const h = await mount(t, {
    cleanupMode: "self-hosted",
    cleanupRemoteUrl: "http://127.0.0.1:11434/v1",
    cleanupModel: "local-model",
  });
  h.useRealService();
  const text = "Wrap your reasoning in <think>step by step</think> tags.";
  t.mock.method(globalThis, "fetch", async (_url, { body }) => {
    const marker = JSON.parse(body).messages[0].content.match(/completion marker[^:]*: (\S+)/)[1];
    const content = `<think>internal reasoning</think>${text}${marker}`;
    return Response.json({ choices: [{ message: { content }, finish_reason: "stop" }] });
  });
  assert.equal(await h.run({ selectedText: text }), text);
});
