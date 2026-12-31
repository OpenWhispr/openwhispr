const assert = require("node:assert/strict");
const test = require("node:test");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHostDom,
} = require("../lib/rendererTestHarness");

async function createRouterHarness(t, initialStorage = {}, options = {}) {
  let root;
  const noteFilesRequests = [];
  const markCompletedCalls = [];
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  const { storage } = installBrowserGlobals(t, {
    initialStorage,
    window: {
      location: { search: "?control-panel=true" },
      electronAPI: {
        noteFilesSetEnabled: (...args) => {
          noteFilesRequests.push(args);
          return Promise.resolve({ success: true });
        },
        markOnboardingCompleted: (payload) => {
          markCompletedCalls.push(payload);
          return Promise.resolve();
        },
        getOnboardingCompletionState:
          options.getOnboardingCompletionState ??
          (() =>
            Promise.resolve(options.savedOnboarding ?? { completed: false, authSkipped: false })),
      },
    },
  });
  const container = installHostDom(t);
  const state = {
    auth: { isLoaded: true, isSignedIn: false, isGracePeriodOnly: false, ...options.auth },
    policy: {
      deviceReady: true,
      status: "managed",
      localOnly: false,
      requireSignIn: true,
      workspaceRequired: false,
      accountId: null,
      ...options.policy,
    },
  };
  globalThis.__appRouterOnboardingTest = state;
  t.after(() => delete globalThis.__appRouterOnboardingTest);
  const vite = await createRendererServer(t, {
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `export const useTranslation = () => ({ t: (key) => key });`,
      "/App.jsx": `export default function App() { return null; }`,
      "/components/MeetingNotificationOverlay.tsx": `export default function MeetingNotificationOverlay() { return null; }`,
      "/components/onboarding/PermissionGuideOverlay": `export function PermissionGuideOverlay() { return null; }`,
      "/components/ReauthenticationScreen.tsx": `
        export default function ReauthenticationScreen({ requiredByDevice, onContinueWithoutAccount }) {
          globalThis.__appRouterOnboardingTest.continueWithoutAccount = onContinueWithoutAccount;
          return requiredByDevice && !onContinueWithoutAccount ? "required-sign-in" : "optional-sign-in";
        }
      `,
      "/components/onboarding/BackgroundModelDownloadTray.tsx": `export default function BackgroundModelDownloadTray() { return null; }`,
      "/hooks/useAuth": `export const useAuth = () => globalThis.__appRouterOnboardingTest.auth;`,
      "/hooks/useControlPanelWindowDrag": `export function useControlPanelWindowDrag() {}`,
      "/hooks/useTheme": `export function useTheme() {}`,
      "/lib/accountScopeMirror": `export function mirrorActiveAccountScope() {}`,
      "/stores/policyStore": `
        export const usePolicyStore = (selector) => selector(globalThis.__appRouterOnboardingTest.policy);
        usePolicyStore.getState = () => ({ bootstrap: async () => {} });
        usePolicyStore.subscribe = () => () => {};
      `,
      "/stores/settingsStore": `
        export const useSettingsStore = {
          getState: () => ({
            noteFilesEnabled: localStorage.getItem("noteFilesEnabled") === "true",
            noteFilesPath: localStorage.getItem("noteFilesPath") ?? "",
          }),
        };
      `,
      "/lib/auth": `export async function signOut() {}`,
      "/components/ui/button": `export function Button({ children }) { return children; }`,
      "/utils/windowContext.ts": `export const isControlPanelWindow = () => true; export const isAgentWindow = () => false; export const isAnnotateWindow = () => false; export const isGuideOverlayWindow = () => false;`,
      "/components/ControlPanel.tsx": `export default function ControlPanel() { return "control-panel"; }`,
      "/components/agent/AgentWindow.tsx": `export default function AgentWindow() { return null; }`,
      "/services/SyncService.js": `export const syncService = { startAutoSync() {} };`,
      // Keep the flow's real persistence hook: OAuth reloads depend on its markers.
      "/components/OnboardingFlow.tsx": `
        import { useOnboardingSession } from "/components/onboarding/useOnboardingSession.ts";
        export default function OnboardingFlow({ onComplete }) {
          globalThis.__appRouterOnboardingTest.completeOnboarding = onComplete;
          const sessionApi = useOnboardingSession();
          globalThis.__appRouterOnboardingTest.sessionApi = sessionApi;
          return "onboarding:" + sessionApi.session.currentStepId;
        }
      `,
    },
  });
  const { default: AppRouter } = await vite.ssrLoadModule("/AppRouter.jsx");
  const flow = await vite.ssrLoadModule("/components/onboarding/flow.ts");
  await Promise.all([
    vite.ssrLoadModule("/components/OnboardingFlow.tsx"),
    vite.ssrLoadModule("/components/ControlPanel.tsx"),
  ]);
  root = createRoot(container);
  const render = async () => {
    await React.act(async () => {
      root.render(React.createElement(AppRouter));
    });
  };
  const reloadAfterSignIn = async () => {
    // main.js reloads the control panel when it receives an OAuth bearer token.
    await React.act(async () => root.unmount());
    state.auth.isSignedIn = true;
    state.policy.accountId = "signed-in-account";
    state.policy.status = "loading";
    root = createRoot(container);
    await render();
    state.policy.status = "managed";
    await render();
  };
  return {
    container,
    storage,
    flow,
    render,
    reloadAfterSignIn,
    auth: state.auth,
    policy: state.policy,
    getSessionApi: () => state.sessionApi,
    completeOnboarding: () => React.act(async () => state.completeOnboarding()),
    continueWithoutAccount: () => React.act(async () => state.continueWithoutAccount()),
    noteFilesRequests,
    markCompletedCalls,
  };
}

test("the control panel requests note-file recovery once device policy is ready", async (t) => {
  const { noteFilesRequests, policy, render } = await createRouterHarness(t, {
    noteFilesEnabled: "true",
    noteFilesPath: "/tmp/note-exports",
  });
  policy.deviceReady = false;
  await render();
  assert.deepEqual(noteFilesRequests, []);

  policy.deviceReady = true;
  await render();
  await render();
  assert.deepEqual(noteFilesRequests, [[true, "/tmp/note-exports", { startup: true }]]);
});

test("required first sign-in preserves onboarding across the OAuth reload", async (t) => {
  const { container, storage, flow, render, reloadAfterSignIn } = await createRouterHarness(t);
  await render();
  assert.equal(container.textContent, "required-sign-in");
  assert.equal(storage.getItem("onboardingCompleted"), null);

  await reloadAfterSignIn();
  assert.equal(storage.getItem("onboardingCompleted"), null);
  assert.equal(container.textContent, "onboarding:auth");
  assert.equal(
    flow.parseOnboardingSession(storage.getItem(flow.ONBOARDING_SESSION_KEY)).currentStepId,
    "auth"
  );
});

for (const [step, authPath] of [
  ["permissions", "guest"],
  ["required-models", "account"],
]) {
  test(`required sign-in preserves unfinished ${step} setup`, async (t) => {
    const { container, storage, flow, render, reloadAfterSignIn } = await createRouterHarness(t);
    storage.setItem(
      flow.ONBOARDING_SESSION_KEY,
      JSON.stringify({ ...flow.createOnboardingSession(), currentStepId: step, authPath })
    );
    await render();
    assert.equal(container.textContent, "required-sign-in");

    await reloadAfterSignIn();
    assert.equal(storage.getItem("onboardingCompleted"), null);
    assert.equal(container.textContent, `onboarding:${step}`);
    assert.equal(
      flow.parseOnboardingSession(storage.getItem(flow.ONBOARDING_SESSION_KEY)).authPath,
      authPath
    );
  });
}

test("required reauthentication does not restart completed guest onboarding", async (t) => {
  const { container, storage, flow, render, reloadAfterSignIn } = await createRouterHarness(t, {
    onboardingCompleted: "true",
    authenticationSkipped: "true",
    skipAuth: "true",
  });
  await render();
  assert.equal(container.textContent, "required-sign-in");
  assert.equal(storage.getItem(flow.ONBOARDING_SESSION_KEY), null);

  await reloadAfterSignIn();
  assert.equal(container.textContent, "control-panel");
  assert.equal(storage.getItem("onboardingCompleted"), "true");
  assert.equal(storage.getItem(flow.ONBOARDING_SESSION_KEY), null);
});

test("returning free/local/guest user whose localStorage lost onboardingCompleted skips onboarding", async (t) => {
  const { container, storage, flow, render, markCompletedCalls } = await createRouterHarness(
    t,
    {},
    {
      policy: { status: "unmanaged", requireSignIn: false },
      savedOnboarding: { completed: true, authSkipped: true },
    }
  );
  await render();
  assert.equal(container.textContent, "control-panel");
  assert.equal(storage.getItem("onboardingCompleted"), "true");
  assert.equal(storage.getItem("authenticationSkipped"), "true");
  assert.equal(storage.getItem("skipAuth"), "true");
  assert.equal(storage.getItem(flow.ONBOARDING_SESSION_KEY), null);
  assert.equal(storage.getItem(flow.LEGACY_ONBOARDING_STEP_KEY), null);
  assert.deepEqual(markCompletedCalls, [{ authSkipped: true }]);
});

test("returning signed-out account user with a saved completion sees reauthentication, not onboarding", async (t) => {
  const { container, storage, render, continueWithoutAccount, markCompletedCalls } =
    await createRouterHarness(
      t,
      {},
      {
        policy: { status: "unmanaged", requireSignIn: false },
        savedOnboarding: { completed: true, authSkipped: false },
      }
    );
  await render();
  assert.equal(container.textContent, "optional-sign-in");
  assert.equal(storage.getItem("onboardingCompleted"), "true");
  assert.equal(storage.getItem("authenticationSkipped"), null);
  assert.deepEqual(markCompletedCalls, [{ authSkipped: false }]);

  await continueWithoutAccount();
  assert.equal(container.textContent, "control-panel");
  assert.equal(storage.getItem("authenticationSkipped"), "true");
  assert.deepEqual(markCompletedCalls.at(-1), { authSkipped: true });
});

test("a new user goes through onboarding, and only finishing it is recorded", async (t) => {
  const { container, storage, render, completeOnboarding, markCompletedCalls } =
    await createRouterHarness(t, {}, { policy: { status: "unmanaged", requireSignIn: false } });
  await render();
  assert.equal(container.textContent, "onboarding:auth");
  assert.deepEqual(markCompletedCalls, []);

  storage.setItem("authenticationSkipped", "true");
  await completeOnboarding();
  assert.equal(container.textContent, "control-panel");
  assert.deepEqual(markCompletedCalls, [{ authSkipped: true }]);
});

test("onboarding still opens when main can't say whether it was finished", async (t) => {
  const { container, render } = await createRouterHarness(
    t,
    {},
    {
      policy: { status: "unmanaged", requireSignIn: false },
      getOnboardingCompletionState: () => Promise.reject(new Error("no handler")),
    }
  );
  await render();
  assert.equal(container.textContent, "onboarding:auth");
});

test("transient unauthenticated render does not permanently latch onboarding progress", async (t) => {
  const { container, storage, flow, auth, render, getSessionApi } = await createRouterHarness(
    t,
    {},
    {
      auth: { isLoaded: true, isSignedIn: false, isGracePeriodOnly: false },
      policy: { status: "unmanaged", requireSignIn: false },
    }
  );
  await render();
  assert.equal(container.textContent, "onboarding:auth");
  assert.equal(
    storage.getItem(flow.ONBOARDING_SESSION_KEY),
    null,
    "passive mount must not write onboardingSessionV2"
  );
  assert.equal(
    storage.getItem(flow.LEGACY_ONBOARDING_STEP_KEY),
    null,
    "passive mount must not write onboardingCurrentStep"
  );

  // The auth step hands back its unchanged draft, debounced or as it unmounts.
  await React.act(async () => {
    getSessionApi().setSession((current) => ({
      ...current,
      resume: { ...current.resume, auth: { ...current.resume.auth, email: "", fullName: "" } },
    }));
  });
  assert.equal(storage.getItem(flow.ONBOARDING_SESSION_KEY), null);

  // Auth recovers on a subsequent render: AppRouter must clear showOnboarding and open the app.
  auth.isSignedIn = true;
  await render();
  assert.equal(container.textContent, "control-panel");
  assert.equal(storage.getItem("onboardingCompleted"), "true");
  assert.equal(storage.getItem(flow.ONBOARDING_SESSION_KEY), null);
  assert.equal(storage.getItem(flow.LEGACY_ONBOARDING_STEP_KEY), null);
});

test("useOnboardingSession persists only after user action and stops after clearSession", async (t) => {
  const { storage, flow, render, getSessionApi } = await createRouterHarness(
    t,
    {},
    {
      policy: { status: "unmanaged", requireSignIn: false },
    }
  );
  await render();
  assert.equal(storage.getItem(flow.ONBOARDING_SESSION_KEY), null);
  assert.equal(storage.getItem(flow.LEGACY_ONBOARDING_STEP_KEY), null);

  await React.act(async () => {
    getSessionApi().persistSession();
  });
  assert.equal(
    flow.parseOnboardingSession(storage.getItem(flow.ONBOARDING_SESSION_KEY)).currentStepId,
    "auth"
  );
  assert.equal(storage.getItem(flow.LEGACY_ONBOARDING_STEP_KEY), "auth");

  await React.act(async () => {
    getSessionApi().setAuthPath("guest");
    getSessionApi().goTo("permissions");
  });
  assert.equal(
    flow.parseOnboardingSession(storage.getItem(flow.ONBOARDING_SESSION_KEY)).currentStepId,
    "permissions"
  );
  assert.equal(storage.getItem(flow.LEGACY_ONBOARDING_STEP_KEY), "permissions");

  await React.act(async () => {
    getSessionApi().clearSession();
  });
  assert.equal(storage.getItem(flow.ONBOARDING_SESSION_KEY), null);
  assert.equal(storage.getItem(flow.LEGACY_ONBOARDING_STEP_KEY), null);
});

test("intentional onboarding reset still enters onboarding even with a saved completion", async (t) => {
  const { container, storage, flow, render } = await createRouterHarness(
    t,
    { onboardingCurrentStep: "0" },
    {
      auth: { isLoaded: true, isSignedIn: true, isGracePeriodOnly: false },
      policy: { status: "unmanaged", requireSignIn: false },
      savedOnboarding: { completed: true, authSkipped: true },
    }
  );
  await render();
  assert.equal(container.textContent, "onboarding:auth");
  assert.equal(storage.getItem("onboardingCompleted"), null);
  assert.equal(
    flow.parseOnboardingSession(storage.getItem(flow.ONBOARDING_SESSION_KEY)).currentStepId,
    "auth"
  );
});

test("signing in from the first step continues onboarding instead of skipping it", async (t) => {
  const { container, auth, render, getSessionApi } = await createRouterHarness(
    t,
    {},
    { policy: { status: "unmanaged", requireSignIn: false } }
  );
  await render();
  await React.act(async () => getSessionApi().persistSession());

  auth.isSignedIn = true;
  await render();
  assert.equal(container.textContent, "onboarding:auth");
});

test("a guest who signed in later is saved as having an account", async (t) => {
  const { container, render, markCompletedCalls } = await createRouterHarness(
    t,
    { onboardingCompleted: "true", authenticationSkipped: "true", skipAuth: "true" },
    { auth: { isSignedIn: true }, policy: { status: "unmanaged", requireSignIn: false } }
  );
  await render();
  assert.equal(container.textContent, "control-panel");
  assert.deepEqual(markCompletedCalls, [{ authSkipped: false }]);
});

test("the first thing a user does in onboarding is saved", async (t) => {
  const { storage, flow, render, getSessionApi } = await createRouterHarness(
    t,
    {},
    { policy: { status: "unmanaged", requireSignIn: false } }
  );
  await render();
  await React.act(async () => getSessionApi().setAuthPath("guest"));
  assert.equal(
    flow.parseOnboardingSession(storage.getItem(flow.ONBOARDING_SESSION_KEY)).authPath,
    "guest"
  );
});

test("no screen shows until main says whether onboarding was finished", async (t) => {
  let answer;
  const { container, render } = await createRouterHarness(
    t,
    {},
    {
      policy: { status: "unmanaged", requireSignIn: false },
      getOnboardingCompletionState: () => new Promise((resolve) => (answer = resolve)),
    }
  );
  await render();
  assert.doesNotMatch(container.textContent, /onboarding:|control-panel|sign-in/);

  await React.act(async () => answer({ completed: true, authSkipped: true }));
  assert.equal(container.textContent, "control-panel");
});

for (const authSkipped of [true, false]) {
  test(`Reset app data brings onboarding back (${authSkipped ? "guest" : "account"})`, async (t) => {
    const { container, storage, auth, render } = await createRouterHarness(
      t,
      { onboardingCompleted: "true", ...(authSkipped && { authenticationSkipped: "true" }) },
      {
        auth: { isSignedIn: !authSkipped },
        policy: { status: "unmanaged", requireSignIn: false },
        savedOnboarding: { completed: true, authSkipped },
      }
    );
    await render();
    assert.equal(container.textContent, "control-panel");

    // Main clears the sign-in and localStorage, and the session check that
    // follows routes this window again before the app relaunches.
    auth.isLoaded = false;
    auth.isSignedIn = false;
    await render();
    storage.clear();
    auth.isLoaded = true;
    await render();
    assert.equal(storage.getItem("onboardingCompleted"), null);
    assert.equal(storage.getItem("authenticationSkipped"), null);
  });
}
