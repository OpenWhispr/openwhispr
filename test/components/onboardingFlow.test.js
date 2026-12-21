const assert = require("node:assert/strict");
const { readFileSync } = require("node:fs");
const test = require("node:test");

const load = () => import("../../src/components/onboarding/flow.ts");

test("the flow includes the complete guided setup", async () => {
  const { getOnboardingRoute } = await load();
  assert.deepEqual(getOnboardingRoute({ setupMode: null }), [
    "permissions",
    "languages",
    "dictation-hotkey",
    "dictation-demo",
    "notes",
    "assistant-hotkey",
    "assistant-demo",
    "setup-choice",
  ]);
});

// The assistant demo offers to suggest meeting times from a connected calendar,
// so the Notes step that connects one has to come first.
test("notes precedes the assistant steps on the route", async () => {
  const { getOnboardingRoute } = await load();
  const route = getOnboardingRoute({ setupMode: null });
  assert.ok(route.indexOf("notes") < route.indexOf("assistant-hotkey"));
  assert.equal(route.indexOf("assistant-demo"), route.indexOf("assistant-hotkey") + 1);
});

test("macOS accessibility features initialize from the permissions screen on", async () => {
  const { shouldInitializeMacAccessibilityFeatures } = await load();

  assert.equal(shouldInitializeMacAccessibilityFeatures("permissions"), true);
  assert.equal(shouldInitializeMacAccessibilityFeatures("dictation-hotkey"), true);
  assert.equal(shouldInitializeMacAccessibilityFeatures("notes"), true);
});

test("onboarding permission checks use the resolved macOS feature gate", () => {
  const source = readFileSync("src/components/OnboardingFlow.tsx", "utf8");

  assert.ok(
    source.indexOf("const currentStepId = reconcileStepWithRoute") <
      source.indexOf("const permissions = usePermissions")
  );
  assert.ok(
    source.includes(
      "macAccessibilityChecksEnabled: shouldInitializeMacAccessibilityFeatures(currentStepId)"
    )
  );
});

test("no onboarding route hands an older build's pending pick to the tray", () => {
  // The tray applies a pending pick, switching cleanup and the assistant on, only
  // while this flag is set. The local route has already written the user's own
  // switches by then, so no finish may set it.
  const source = readFileSync("src/components/OnboardingFlow.tsx", "utf8");
  assert.doesNotMatch(source, /setItem\(\s*"localSetupPending"/);
  assert.doesNotMatch(source, /hasPendingLocalModels/);
});

test("the local setup step is wired through its helpers", () => {
  const source = readFileSync("src/components/OnboardingFlow.tsx", "utf8");
  // Plan inputs and Proceed live in localSetupFlow.ts, where they are tested.
  assert.match(source, /planLocalSetup\(\{/);
  assert.match(source, /proceedWithLocalSetup\(localSetupPlan, handOff, \(beforeComplete\) =>/);
  assert.match(source, /finalizeOnboarding\("local", beforeComplete\)/);
  assert.match(source, /const localSetupPlan = computedLocalSetupPlan \?\? latchedLocalSetupPlan;/);
  assert.doesNotMatch(source, /buildLocalSetupPlan|applyLocalSetupSettings/);
  // The space read runs only around the choice.
  const steps = String.raw`currentStepId === "setup-choice" \|\| currentStepId === "local-setup"`;
  assert.match(source, new RegExp(String.raw`useLocalSetupSpace\(\s*${steps}\s*\)`));
  // Back during the finish would unmount the step and cancel what Proceed handed on.
  assert.match(source, /backDisabled=\{isFinishing\}/);
});

test("each step asks for its window size, local setup a taller one", async () => {
  const { getOnboardingWindowMode } = await load();
  assert.equal(getOnboardingWindowMode("permissions"), "compact");
  assert.equal(getOnboardingWindowMode("local-setup"), "local-setup");
  for (const id of [
    "languages",
    "dictation-hotkey",
    "dictation-demo",
    "notes",
    "assistant-hotkey",
    "assistant-demo",
    "setup-choice",
    "byok-dictation",
    "byok-assistant",
  ]) {
    assert.equal(getOnboardingWindowMode(id), "expanded", id);
  }
});

test("onboarding sizes the window from the current step", () => {
  const source = readFileSync("src/components/OnboardingFlow.tsx", "utf8");
  // The plan placeholder renders on local-setup too, so it gets the same size.
  assert.match(source, /const windowMode = getOnboardingWindowMode\(currentStepId\);/);
  assert.match(source, /setOnboardingWindowMode\?\.\(windowMode\);\s*\}, \[windowMode\]\);/);
});

test("setup choice appends the selected two-stage BYOK route", async () => {
  const { getOnboardingRoute } = await load();
  assert.deepEqual(getOnboardingRoute({ setupMode: "byok" }).slice(-3), [
    "setup-choice",
    "byok-dictation",
    "byok-assistant",
  ]);
});

test("choosing local appends one step", async () => {
  const { getOnboardingRoute } = await load();
  const route = getOnboardingRoute({ setupMode: "local" });
  assert.deepEqual(route, [...getOnboardingRoute({ setupMode: null }), "local-setup"]);
  assert.equal(route.includes("local-dictation"), false);
  assert.equal(route.includes("local-assistant"), false);
});

// Builds before this one saved sessions on the two-stage local picker, with the
// picker's model draft in resume.localModels.
test("a session saved on an old local stage resumes on local-setup", async () => {
  const flow = await load();
  const { createOnboardingSession, getOnboardingRoute, parseOnboardingSession } = flow;
  const { reconcileStepWithRoute } = flow;
  const localRoute = getOnboardingRoute({ setupMode: "local" });
  for (const stepId of ["local-dictation", "local-assistant"]) {
    const saved = {
      ...createOnboardingSession(),
      currentStepId: stepId,
      setupMode: "local",
      history: ["setup-choice"],
    };
    saved.resume = {
      ...saved.resume,
      localModels: { [stepId]: { provider: "qwen", modelId: "qwen3.5-4b-q4_k_m" } },
    };
    const parsed = parseOnboardingSession(JSON.stringify(saved));
    assert.ok(parsed, `${stepId} still parses`);
    assert.equal(parsed.currentStepId, stepId);
    assert.equal(reconcileStepWithRoute(parsed.currentStepId, localRoute), "local-setup");
  }
});

test("progress gains one dot when local is chosen", async () => {
  const { getOnboardingProgress, getOnboardingRoute } = await load();
  const undecided = getOnboardingRoute({ setupMode: null });
  const local = getOnboardingRoute({ setupMode: "local" });
  const undecidedTotal = getOnboardingProgress("setup-choice", undecided).total;
  assert.deepEqual(getOnboardingProgress("local-setup", local), {
    index: undecidedTotal,
    total: undecidedTotal + 1,
  });
});

test("the setup decision step is whichever step precedes setup choice", async () => {
  const { getOnboardingRoute, isSetupDecisionStep } = await load();
  const withChoice = getOnboardingRoute({ setupMode: null });
  assert.equal(isSetupDecisionStep("assistant-demo", withChoice), true);
  assert.equal(isSetupDecisionStep("notes", withChoice), false);

  const byok = getOnboardingRoute({ setupMode: "byok" });
  assert.equal(isSetupDecisionStep("byok-assistant", byok), false);
  assert.equal(isSetupDecisionStep("assistant-demo", byok), true);
});

test("notes starts with Skip and switches to Continue after a calendar connects", async () => {
  const { getNotesFooterAction } = await load();

  assert.equal(
    getNotesFooterAction({ setupDecisionPending: false, hasConnectedCalendar: false }),
    "skip"
  );
  assert.equal(
    getNotesFooterAction({ setupDecisionPending: false, hasConnectedCalendar: true }),
    "continue"
  );
  // Naming this state rather than returning null: the footer has to keep showing a
  // Continue while the setup decision is pending, disabled and loading. Reading it
  // as "no action" left the step with nothing but Back and no explanation.
  assert.equal(
    getNotesFooterAction({ setupDecisionPending: true, hasConnectedCalendar: true }),
    "loading"
  );
  assert.equal(
    getNotesFooterAction({ setupDecisionPending: true, hasConnectedCalendar: false }),
    "loading"
  );
});

test("assistant-hotkey starts with Skip, switches to Continue on confirm, and skips past assistant-demo", async () => {
  const {
    getAssistantHotkeyFooterAction,
    getOnboardingRoute,
    getStepAfterSkippingAssistantHotkey,
  } = await load();

  assert.equal(
    getAssistantHotkeyFooterAction({
      setupDecisionPending: false,
      assistantHotkeyConfirmed: false,
    }),
    "skip"
  );
  assert.equal(
    getAssistantHotkeyFooterAction({
      setupDecisionPending: false,
      assistantHotkeyConfirmed: true,
    }),
    "continue"
  );
  assert.equal(
    getAssistantHotkeyFooterAction({
      setupDecisionPending: true,
      assistantHotkeyConfirmed: false,
    }),
    "loading"
  );
  assert.equal(
    getAssistantHotkeyFooterAction({
      setupDecisionPending: true,
      assistantHotkeyConfirmed: true,
    }),
    "loading"
  );

  const standardRoute = getOnboardingRoute({ setupMode: null });
  assert.equal(getStepAfterSkippingAssistantHotkey(standardRoute), "setup-choice");
});

test("versioned sessions reject malformed or old data", async () => {
  const { createOnboardingSession, parseOnboardingSession } = await load();
  assert.equal(parseOnboardingSession(null), null);
  assert.equal(parseOnboardingSession("not json"), null);
  assert.equal(parseOnboardingSession('{"version":1,"currentStepId":"permissions"}'), null);

  const session = createOnboardingSession();
  assert.deepEqual(parseOnboardingSession(JSON.stringify(session)), session);

  const legacyV2 = { ...session };
  delete legacyV2.selfHostedRequested;
  delete legacyV2.screenContextRequested;
  delete legacyV2.resume;
  assert.equal(parseOnboardingSession(JSON.stringify(legacyV2)).selfHostedRequested, false);
  assert.equal(parseOnboardingSession(JSON.stringify(legacyV2)).screenContextRequested, false);
  assert.deepEqual(
    parseOnboardingSession(JSON.stringify(legacyV2)).resume,
    createOnboardingSession().resume
  );
  assert.equal(
    parseOnboardingSession(JSON.stringify({ ...session, selfHostedRequested: "yes" })),
    null
  );
  assert.equal(
    parseOnboardingSession(JSON.stringify({ ...session, screenContextRequested: "yes" })),
    null
  );
});

// The permissions step's Enable click must survive the quit-and-reopen macOS
// asks for after granting Screen Recording, or the OS permission lands with
// the Voice Assistant setting still off.
test("a session keeps the screen-context request latch across a relaunch", async () => {
  const { createOnboardingSession, parseOnboardingSession } = await load();
  const session = { ...createOnboardingSession(), screenContextRequested: true };
  assert.equal(parseOnboardingSession(JSON.stringify(session)).screenContextRequested, true);
});

test("v2 sessions retain safe within-step state without accepting secrets", async () => {
  const { createOnboardingSession, parseOnboardingSession } = await load();
  const session = createOnboardingSession();
  session.currentStepId = "byok-dictation";
  session.resume.dictationHotkeyConfirmed = true;
  session.resume.dictationDemoCompleted = true;
  session.resume.byok["byok-dictation"] = {
    selectedProvider: "openai",
    selectedModel: "gpt-4o-mini-transcribe",
    baseUrl: "https://self-hosted.example.com",
    customModel: "whisper-local",
  };

  const serialized = JSON.stringify(session);
  assert.doesNotMatch(serialized, /password|apiKey|cortiClientId|clientSecret/);
  assert.deepEqual(parseOnboardingSession(serialized), session);

  // Corti's client id is one of the safeStorage-encrypted secrets, so a draft
  // written by an older build has to be dropped rather than read back.
  const legacyDraft = JSON.parse(serialized);
  legacyDraft.resume.byok["byok-dictation"].cortiClientId = "client-id";
  assert.deepEqual(parseOnboardingSession(JSON.stringify(legacyDraft)), session);

  const malformedDraft = JSON.parse(serialized);
  malformedDraft.resume.byok["byok-dictation"].selectedProvider = 42;
  const parsed = parseOnboardingSession(JSON.stringify(malformedDraft));
  assert.equal(parsed.resume.byok["byok-dictation"].selectedProvider, "");
});

test("an old build's local model drafts are parsed past and dropped", async () => {
  const { createOnboardingSession, parseOnboardingSession } = await load();
  const session = createOnboardingSession();
  const old = JSON.parse(JSON.stringify(session));
  old.resume.localModels = {
    "local-dictation": { provider: "oruk", modelId: "orukeet-v0.1.0" },
    "local-assistant": { provider: "qwen", modelId: false },
  };
  const parsed = parseOnboardingSession(JSON.stringify(old));
  assert.deepEqual(parsed, session);
  assert.equal("localModels" in parsed.resume, false);
});

test("an explicit restart clears every persisted route choice and starts over", async () => {
  const { resetOnboardingProgress } = await load();
  const values = new Map([
    ["onboardingSessionV2", '{"currentStepId":"permissions"}'],
    ["onboardingCompleted", "true"],
    ["localSetupPending", "true"],
    ["pendingLocalModelSelectionsV1", '{"assistant":{"provider":"qwen","modelId":"qwen-9b"}}'],
  ]);
  const storage = {
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  };

  resetOnboardingProgress(storage);

  assert.equal(values.get("onboardingCurrentStep"), "0");
  assert.equal(values.has("onboardingSessionV2"), false);
  assert.equal(values.has("onboardingCompleted"), false);
  assert.equal(values.has("localSetupPending"), false);
  assert.equal(values.has("pendingLocalModelSelectionsV1"), false);
});

test("legacy numeric steps migrate conservatively", async () => {
  const { migrateLegacyOnboardingStep } = await load();
  assert.equal(migrateLegacyOnboardingStep(null), "permissions");
  assert.equal(migrateLegacyOnboardingStep("0"), "permissions");
  // Old steps 1-2 predate the old permissions step, so they must resume at
  // the new flow's permissions step rather than past it.
  assert.equal(migrateLegacyOnboardingStep("1"), "permissions");
  assert.equal(migrateLegacyOnboardingStep("2"), "permissions");
  assert.equal(migrateLegacyOnboardingStep("4"), "dictation-hotkey");
  assert.equal(migrateLegacyOnboardingStep("999"), "setup-choice");
});

test("an off-route step clamps to its neighbour, not the end of the route", async () => {
  const { getOnboardingRoute, reconcileStepWithRoute } = await load();
  const route = getOnboardingRoute({ setupMode: null });
  assert.equal(route.includes("activation-mode"), false);
  assert.equal(reconcileStepWithRoute("activation-mode", route), "dictation-hotkey");
  assert.equal(route.includes("use-cases"), false);
  assert.equal(reconcileStepWithRoute("use-cases", route), "languages");
  assert.equal(reconcileStepWithRoute("assistant-hotkey", route), "assistant-hotkey");
});

test("route helpers recover from ineligible steps", async () => {
  const { getNextOnboardingStep, getOnboardingRoute, reconcileStepWithRoute } = await load();
  const route = getOnboardingRoute({ setupMode: null });
  assert.equal(reconcileStepWithRoute("byok-dictation", route), "setup-choice");
  assert.equal(getNextOnboardingStep("permissions", route), "languages");
  assert.equal(getNextOnboardingStep("setup-choice", route), null);
});

test("progress counts every step the user is shown, once each", async () => {
  const { getOnboardingProgress, getOnboardingRoute } = await load();
  const route = getOnboardingRoute({ setupMode: null });

  // The compact steps render in a frame with no footer, so they carry no row and
  // must not inflate the total — landing on languages is "1 of 7", not "2 of 8".
  assert.equal(getOnboardingProgress("permissions", route), null);

  const counted = route.filter((stepId) => getOnboardingProgress(stepId, route) !== null);
  assert.deepEqual(
    counted.map((stepId) => getOnboardingProgress(stepId, route).index),
    counted.map((_, index) => index)
  );
  assert.deepEqual(getOnboardingProgress("languages", route), { index: 0, total: 7 });
  assert.deepEqual(getOnboardingProgress("setup-choice", route), { index: 6, total: 7 });
});

test("progress total tracks the conditional parts of the route", async () => {
  const { getOnboardingProgress, getOnboardingRoute } = await load();

  // Picking BYOK appends the provider pair, so the row grows by two at that
  // moment and the last provider step is what fills it.
  const byok = getOnboardingRoute({ setupMode: "byok" });
  assert.deepEqual(getOnboardingProgress("setup-choice", byok), { index: 6, total: 9 });
  assert.deepEqual(getOnboardingProgress("byok-assistant", byok), { index: 8, total: 9 });

  // An off-route step has no position to report.
  assert.equal(getOnboardingProgress("local-setup", byok), null);
});

test("the tray suppression predicate matches only a step that owns its downloads", async () => {
  const { createOnboardingSession, isDownloadOwningOnboardingStepActive } = await load();
  const on = (currentStepId) =>
    isDownloadOwningOnboardingStepActive(
      JSON.stringify({ ...createOnboardingSession(), currentStepId })
    );

  assert.equal(isDownloadOwningOnboardingStepActive(null), false);
  assert.equal(isDownloadOwningOnboardingStepActive("not json"), false);
  // A completed/cleared session (the post-onboarding state) never suppresses.
  assert.equal(on("permissions"), false);
});

test("tray ignores local-setup downloads", async () => {
  const { createOnboardingSession, isDownloadOwningOnboardingStepActive } = await load();
  const session = { ...createOnboardingSession(), setupMode: "local" };
  const on = (currentStepId) =>
    isDownloadOwningOnboardingStepActive(JSON.stringify({ ...session, currentStepId }));
  assert.equal(on("local-setup"), true);
  assert.equal(on("notes"), false);
  assert.equal(on("setup-choice"), false);
});

test("SetupChoiceStep sends Local straight to its step, with no warning dialog", () => {
  const source = readFileSync("src/components/onboarding/SetupChoiceStep.tsx", "utf8");
  assert.doesNotMatch(source, /warnings\.local|warnings\.\$\{/);
  assert.doesNotMatch(source, /onboarding-setup-warning-hero/);
  assert.match(source, /onClick=\{\(\) => onSelect\("local"\)\}/);
  assert.match(source, /setupChoice\.local\.tradeoffs\.space/);
  assert.doesNotMatch(source, /setupChoice\.local\.features\.models/);
});

test("a session written before the resume flags infers its hotkey confirmations", async () => {
  const { createOnboardingSession, parseOnboardingSession } = await load();
  const preResumeSession = (currentStepId) => {
    const { resume, ...session } = { ...createOnboardingSession(), currentStepId };
    void resume;
    return JSON.stringify(session);
  };

  // The shipped build persists this shape. Read back as "never confirmed", a
  // macOS session resuming past the hotkey step lets finalizeOnboarding replace
  // the chord the user confirmed on that build, with no screen ever showing it.
  const past = parseOnboardingSession(preResumeSession("setup-choice"));
  assert.equal(past.resume.dictationHotkeyConfirmed, true);
  assert.equal(past.resume.assistantHotkeyConfirmed, true);

  // Notes now precedes the assistant steps, so a session standing there is
  // still ahead of the assistant hotkey and gets shown that step.
  const onNotes = parseOnboardingSession(preResumeSession("notes"));
  assert.equal(onNotes.resume.dictationHotkeyConfirmed, true);
  assert.equal(onNotes.resume.assistantHotkeyConfirmed, false);

  // Not yet reached is genuinely unconfirmed: the step still has to be shown, and
  // onboarding stays free to open it on the platform's onboarding chord.
  const before = parseOnboardingSession(preResumeSession("permissions"));
  assert.equal(before.resume.dictationHotkeyConfirmed, false);
  assert.equal(before.resume.assistantHotkeyConfirmed, false);

  // Standing on the step is not having finished it.
  const on = parseOnboardingSession(preResumeSession("dictation-hotkey"));
  assert.equal(on.resume.dictationHotkeyConfirmed, false);
  assert.equal(on.resume.assistantHotkeyConfirmed, false);

  // Nothing else is inferred — a demo the user never ran must still gate Continue.
  assert.equal(past.resume.dictationDemoCompleted, false);
  assert.equal(past.resume.assistantDemoCompleted, false);
});
