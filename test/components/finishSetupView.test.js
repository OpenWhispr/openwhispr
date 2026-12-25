const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom, findElement } = require("../lib/interactiveDom");

const DEFAULT_SCREEN_PERMISSION = {
  isMacOS: true,
  granted: true,
  supported: true,
  needsRelaunch: false,
  loaded: true,
  check: async () => {},
  request: async () => true,
};

const DEFAULT_HOTKEY_MODE_INFO = {
  isUsingNativeShortcut: false,
  isUsingHyprland: false,
  gnomeHoldReleaseKey: null,
  gnomeHoldInputAccessDenied: false,
  supportsPushToTalk: true,
  pushToTalkUnavailableReason: null,
  linuxInputAccessDenied: false,
  waylandXWaylandOnly: false,
  compositorBindCommand: "open-whispr --toggle-dictation",
  hyprlandConfigStatus: null,
  loaded: true,
};

async function mountFinishSetup(
  t,
  props = {},
  {
    useCleanupModel = true,
    isSignedIn = true,
    voiceAgentScreenContext = false,
    annotateEnabled = false,
    annotateKey = "",
  } = {}
) {
  let root;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  installBrowserGlobals(t);
  globalThis.window.electronAPI.getPlatform = () => "darwin";
  const container = installInteractiveDom(t);

  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-finish-setup-view-",
    mockModules: {
      "/hooks/useComputerProfile": `export const useComputerProfile = () => null;`,
      "/hooks/usePolicy": `export const usePolicySnapshot = () => ({ status: "unmanaged", policy: null });`,
      "/hooks/useTransformModelIssue": `export const useTransformModelIssue = () => null;`,
      "/hooks/useCalendarConnect": `
        export const useCalendarConnect = () => ({
          connecting: null,
          error: null,
          appleDenied: false,
          connect: async () => {},
          cancel: () => {},
        });
      `,
      "/hooks/useAuth": `export const useAuth = () => ({ isSignedIn: ${isSignedIn}, user: null });`,
      "/hooks/useModelDownload": `
        export const useModelDownload = () => ({
          downloads: {},
          downloadErrors: {},
          downloadModel: async () => true,
          cancelDownload: async () => {},
        });
      `,
      "/stores/enterpriseIdentityStore": `
        export const getManagedScopeResolution = () => ({ kind: "manual" });
        export const useManagedScopeResolution = () => ({ kind: "manual" });
      `,
      "/stores/policyStore": `
        const policyState = { status: "unmanaged", policy: null, localOnly: false };
        export const usePolicyStore = (sel) => (typeof sel === "function" ? sel(policyState) : policyState);
        usePolicyStore.getState = () => policyState;
      `,
      "/components/ui/useToast": `export const useToast = () => ({ toast: () => {}, dismiss: () => {} });`,
      "/stores/settingsStore": `
        const state = {
          isSignedIn: ${isSignedIn},
          enterpriseSetupMode: "manual",
          useCleanupModel: ${useCleanupModel},
          useDictationAgent: true,
          useDictationAgentVisionModel: false,
          useDictationTranslation: false,
          translationTargetLanguage: "",
          translationTargets: [],
          translationKey: "",
          dictationKey: "Globe",
          meetingKey: "",
          voiceAgentKey: "",
          transformHotkeys: {},
          customTransforms: [],
          spokenLanguages: ["en"],
          voiceAgentScreenContext: ${voiceAgentScreenContext},
          annotateEnabled: ${annotateEnabled},
          annotateKey: ${JSON.stringify(annotateKey)},
          cleanupMode: "openwhispr",
          cleanupCloudMode: "openwhispr",
          cleanupProvider: "openwhispr",
          cleanupModel: "",
          cleanupCloudBaseUrl: "",
          cleanupRemoteUrl: "",
          translationMode: "openwhispr",
          translationCloudMode: "openwhispr",
          translationProvider: "openwhispr",
          translationModel: "",
          translationCloudBaseUrl: "",
          translationRemoteUrl: "",
          dictationAgentMode: "openwhispr",
          dictationAgentCloudMode: "openwhispr",
          dictationAgentProvider: "openwhispr",
          dictationAgentModel: "",
          openaiApiKey: "",
          anthropicApiKey: "",
          geminiApiKey: "",
          groqApiKey: "",
          mistralApiKey: "",
          openrouterApiKey: "",
          tinfoilApiKey: "",
          cortiApiKey: "",
          setTranslationTargetLanguage: () => {},
          setTranslationTargets: () => {},
          setUseDictationTranslation: () => {},
          setTranslationKey: async () => ({ success: true }),
          setVoiceAgentScreenContext: () => {},
          setAnnotateEnabled: () => {},
          setAnnotateKey: async () => ({ success: true }),
          updateCleanupSettings: () => {},
          setUseCleanupModel: () => {},
          setUseDictationAgent: () => {},
          setCloudReasoningForAllScopes: () => {},
        };
        export const MAX_TRANSLATION_TARGETS = 5;
        export const useSettingsStore = (sel) => (typeof sel === "function" ? sel(state) : state);
        useSettingsStore.getState = () => state;
        export const getSettings = () => state;
        export const selectPolicyEffectiveSettings = (s) => s;
        export const selectIsCloudCleanupMode = () => ${isSignedIn};
        export const selectIsCloudTranslationMode = () => ${isSignedIn};
        export const selectIsCloudDictationAgentMode = () => ${isSignedIn};
        export const selectResolvedLLMConfig = () => ({ mode: "openwhispr", provider: "openwhispr", model: "" });
        export const setResolvedLLMConfig = () => {};
      `,
    },
  });

  await (await vite.ssrLoadModule("/i18n.ts")).default.changeLanguage("en");
  const { ToastProvider } = await vite.ssrLoadModule("/components/ui/Toast.tsx");
  const { FINISH_SETUP_STEPS } = await vite.ssrLoadModule(
    "/components/finishSetup/finishSetupState.ts"
  );
  const { default: FinishSetupView } = await vite.ssrLoadModule(
    "/components/finishSetup/FinishSetupView.tsx"
  );

  const calls = { skipped: [], guided: [], dismissed: 0, settings: [], handledInitial: 0 };
  const defaultStatuses = Object.fromEntries(FINISH_SETUP_STEPS.map((s) => [s.id, "pending"]));

  root = createRoot(container);
  await React.act(async () =>
    root.render(
      React.createElement(
        ToastProvider,
        null,
        React.createElement(FinishSetupView, {
          visibleSteps: FINISH_SETUP_STEPS,
          statuses: defaultStatuses,
          resolvedCount: 0,
          totalCount: FINISH_SETUP_STEPS.length,
          allResolved: false,
          screenPermission: DEFAULT_SCREEN_PERMISSION,
          hotkeyModeInfo: DEFAULT_HOTKEY_MODE_INFO,
          onInitialStepHandled: () => {
            calls.handledInitial += 1;
          },
          onSkipStep: (id) => calls.skipped.push(id),
          onDismissGuide: () => {
            calls.dismissed += 1;
          },
          onNavigateGuidedStep: (id, view, section) => calls.guided.push([id, view, section]),
          onOpenSettings: (sec, sub) => calls.settings.push([sec, sub]),
          ...props,
        })
      )
    )
  );

  const findButton = (text) =>
    findElement(container, (el) => el.tagName === "BUTTON" && el.textContent.trim().includes(text));
  const click = (el) =>
    React.act(async () =>
      el.dispatchEvent({ type: "click", bubbles: true, button: 0, preventDefault() {} })
    );

  return { container, calls, findButton, click, vite };
}

test("Master-Detail FinishSetupView navigates guided steps, consumes initialStepId, and skips cleanly", async (t) => {
  const { calls, findButton, click } = await mountFinishSetup(t, {
    initialStepId: "dictionary",
  });

  assert.equal(calls.handledInitial, 1, "notifies caller after consuming initialStepId");

  const openDictBtn = findButton("Open Dictionary");
  assert.ok(openDictBtn, "shows Open Dictionary action");
  await click(openDictBtn);
  assert.deepEqual(calls.guided, [["dictionary", "dictionary", undefined]]);

  await click(findButton("Skip"));
  assert.deepEqual(calls.skipped, ["dictionary"]);

  await click(findButton("Dismiss guide"));
  assert.equal(calls.dismissed, 1);
});

test("Tone & Style step gates behind Cleanup when Dictation Cleanup is off", async (t) => {
  const { findButton } = await mountFinishSetup(
    t,
    { initialStepId: "toneStyle" },
    { useCleanupModel: false }
  );

  assert.ok(findButton("Turn on Dictation Cleanup"), "shows inline Cleanup prerequisite action");
  const openToneBtn = findButton("Open Tone & Style");
  assert.ok(openToneBtn, "renders Open Tone & Style button");
  assert.notEqual(
    openToneBtn.getAttribute("disabled"),
    null,
    "disables Tone & Style navigation until Cleanup is turned on"
  );
});

test("Snippets step shows sign-off preset example for signed-out guests instead of referral link", async (t) => {
  const { container } = await mountFinishSetup(
    t,
    { initialStepId: "snippets" },
    { isSignedIn: false }
  );

  assert.match(container.textContent, /Sign off/);
  assert.doesNotMatch(container.textContent, /referral link/i);
});

test("FinishSetupView shows completion banner when all steps are resolved", async (t) => {
  const { container, calls, findButton, click } = await mountFinishSetup(t, {
    allResolved: true,
    resolvedCount: 8,
    totalCount: 8,
  });

  assert.match(container.textContent, /You've explored it all!/);
  const doneBtn = findButton("Done & hide from sidebar");
  assert.ok(doneBtn);
  await click(doneBtn);
  assert.equal(calls.dismissed, 1);
});

test("FinishSetupCoachBar renders prompt and done states cleanly without backdrop blur", async (t) => {
  let root;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  installBrowserGlobals(t);
  const container = installInteractiveDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-finish-setup-coach-",
  });
  await (await vite.ssrLoadModule("/i18n.ts")).default.changeLanguage("en");
  const { default: FinishSetupCoachBar } = await vite.ssrLoadModule(
    "/components/finishSetup/FinishSetupCoachBar.tsx"
  );

  const clicks = { back: 0, next: 0, dismiss: 0 };
  root = createRoot(container);
  await React.act(async () =>
    root.render(
      React.createElement(FinishSetupCoachBar, {
        stepId: "dictionary",
        isDone: false,
        hasNextStep: true,
        onReturnToGuide: () => {
          clicks.back += 1;
        },
        onNextStep: () => {
          clicks.next += 1;
        },
        onDismiss: () => {
          clicks.dismiss += 1;
        },
      })
    )
  );

  assert.equal(
    findElement(container, (el) =>
      String(el.getAttribute?.("class") ?? "").includes("backdrop-blur")
    ),
    null,
    "coach bar must not use backdrop-blur"
  );
  assert.match(container.textContent, /Explore OpenWhispr/);
  const hideTipBtn = findElement(
    container,
    (el) => el.tagName === "BUTTON" && el.getAttribute?.("aria-label") === "Hide tip"
  );
  assert.ok(hideTipBtn, "dismiss button has explicit Hide tip aria-label");

  await React.act(async () =>
    root.render(
      React.createElement(FinishSetupCoachBar, {
        stepId: "dictionary",
        isDone: true,
        hasNextStep: false,
        onReturnToGuide: () => {
          clicks.back += 1;
        },
        onNextStep: () => {
          clicks.next += 1;
        },
        onDismiss: () => {
          clicks.dismiss += 1;
        },
      })
    )
  );

  const allDoneBtn = findElement(
    container,
    (el) => el.tagName === "BUTTON" && el.textContent.trim().includes("All done")
  );
  assert.ok(allDoneBtn, "shows All done when on the last step");
  await React.act(async () =>
    allDoneBtn.dispatchEvent({ type: "click", bubbles: true, button: 0, preventDefault() {} })
  );
  assert.equal(clicks.next, 1);
});

test("Checklist labels skipped rows for screen readers, drops done strikethrough, and avoids duplicate title", async (t) => {
  const { container } = await mountFinishSetup(t, {
    initialStepId: "toneStyle",
    statuses: {
      calendar: "done",
      toneStyle: "pending",
      dictionary: "skipped",
      snippets: "pending",
      translation: "pending",
      transforms: "pending",
      screenContext: "pending",
      skills: "pending",
    },
    resolvedCount: 2,
    totalCount: 8,
  });

  // No duplicate "Explore OpenWhispr" heading inside the list column.
  assert.equal(
    findElement(
      container,
      (el) => el.tagName === "H2" && el.textContent.trim() === "Explore OpenWhispr"
    ),
    null,
    "left checklist header omits repeated Explore OpenWhispr title"
  );

  // Done rows must not use line-through.
  assert.equal(
    findElement(container, (el) =>
      String(el.getAttribute?.("class") ?? "").includes("line-through")
    ),
    null,
    "done checklist row does not apply line-through"
  );

  // Skipped row exposes screen-reader label "Skipped".
  assert.ok(
    findElement(
      container,
      (el) =>
        String(el.getAttribute?.("class") ?? "").includes("sr-only") &&
        el.textContent.trim() === "Skipped"
    ),
    "skipped row renders sr-only Skipped label"
  );

  // Tone & Style preview keeps Personal messages, Work messages, and Emails separate.
  assert.match(container.textContent, /Personal messages/);
  assert.match(container.textContent, /Work messages/);
  assert.match(container.textContent, /Emails/);
});

test("Screen context step lets the user turn it back off directly from the guide", async (t) => {
  const { container, findButton, click } = await mountFinishSetup(
    t,
    {
      initialStepId: "screenContext",
      statuses: {
        calendar: "pending",
        toneStyle: "pending",
        dictionary: "pending",
        snippets: "pending",
        translation: "pending",
        transforms: "pending",
        screenContext: "done",
        skills: "pending",
      },
      resolvedCount: 1,
      totalCount: 8,
    },
    { voiceAgentScreenContext: true, annotateEnabled: true }
  );

  let ipcDisabled = null;
  globalThis.window.electronAPI.setScreenContextEnabled = (enabled) => {
    ipcDisabled = enabled;
  };

  const turnOffBtn = findButton("Turn off");
  assert.ok(turnOffBtn, "shows Turn off button when Screen Context is enabled");
  await click(turnOffBtn);
  assert.equal(ipcDisabled, false, "calls setScreenContextEnabled(false) when turning off");
  assert.match(container.textContent, /Draw on your screen and send/);
  assert.match(container.textContent, /Screen capture shortcut/);
});
