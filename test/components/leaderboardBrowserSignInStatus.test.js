const test = require("node:test");
const assert = require("node:assert/strict");
const { act, createElement } = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom } = require("../lib/interactiveDom");

test("LeaderboardView isolates browser sign-in status to SSO attempts it initiated", async (t) => {
  let root;
  t.after(() => act(() => root?.unmount()));

  const focusListeners = new Set();
  let statusListener = null;
  const ssoCalls = [];
  let latestSectionProps = null;
  globalThis.__leaderboardSignInTest = {
    captureProps: (props) => {
      latestSectionProps = props;
    },
    recordSso: (email) => ssoCalls.push(email),
  };
  t.after(() => delete globalThis.__leaderboardSignInTest);

  installBrowserGlobals(t, {
    window: {
      clearInterval() {},
      addEventListener: (event, fn) => {
        if (event === "focus") focusListeners.add(fn);
      },
      removeEventListener: (event, fn) => {
        if (event === "focus") focusListeners.delete(fn);
      },
      electronAPI: {
        getOAuthProtocolRegistered: async () => true,
        onBrowserSignInStatus: (cb) => {
          statusListener = cb;
          return () => {
            if (statusListener === cb) statusListener = null;
          };
        },
      },
    },
  });
  const container = installInteractiveDom(t);
  t.mock.timers.enable({ apis: ["setTimeout"] });
  t.after(() => t.mock.timers.reset());

  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-leaderboard-browser-signin-",
    mockModules: {
      "react-i18next": `export const useTranslation = () => ({ t: (key) => key });`,
      "/hooks/useAuth": `
        export const useAuth = () => ({
          isLoaded: true,
          isSignedIn: true,
          isOfflineAccount: false,
          user: { id: "user-a", email: "ada@example.com" },
          refetch: async () => {},
        });
      `,
      "/hooks/useLeaderboardParticipation": `
        export const useLeaderboardParticipation = () => ({
          enabled: true,
          error: null,
          join: async () => true,
          leave: async () => true,
          leavePending: false,
          ready: true,
          refresh: async () => {},
          updating: false,
        });
      `,
      "/stores/settingsStore": `
        export const useSettingsStore = (selector) => selector({ dataRetentionEnabled: true });
      `,
      "/stores/policyStore": `
        export const usePolicyStore = (selector) => selector({ status: "unmanaged", managed: false });
      `,
      "/lib/auth": `
        export const signInWithSSO = async (email) => {
          globalThis.__leaderboardSignInTest.recordSso(email);
          return {};
        };
      `,
      "/lib/authRequestContext": `
        export const getValidatedAuthGeneration = () => 3;
      `,
      "/LeaderboardSection": `
        export default function LeaderboardSection(props) {
          globalThis.__leaderboardSignInTest.captureProps(props);
          return null;
        }
      `,
    },
  });

  const { default: LeaderboardView } = await vite.ssrLoadModule("/components/LeaderboardView.tsx");
  root = createRoot(container);
  await act(async () =>
    root.render(
      createElement(LeaderboardView, {
        enableInsightsSync: async () => true,
        insightsSyncEnabled: true,
        onSignIn() {},
        syncAllowedByPolicy: true,
      })
    )
  );

  assert.ok(statusListener, "LeaderboardView must subscribe to browser sign-in status");
  assert.equal(latestSectionProps.ssoStarting, false);
  assert.equal(latestSectionProps.ssoRecoveryError, null);

  // Unrelated SignInDialog exchanging + failed events must not pollute LeaderboardView.
  await act(async () => {
    statusListener({ status: "exchanging" });
    statusListener({ status: "failed", reason: "not_redeemed" });
  });
  assert.equal(latestSectionProps.ssoStarting, false);
  assert.equal(latestSectionProps.ssoRecoveryError, null);

  // Start SSO from LeaderboardView, let the 1s focus timer elapse, then receive late exchanging.
  await act(async () => {
    latestSectionProps.onSsoSignIn();
  });
  assert.deepEqual(ssoCalls, ["ada@example.com"]);
  assert.equal(latestSectionProps.ssoStarting, true);

  await act(async () => {
    for (const listener of focusListeners) listener();
    t.mock.timers.tick(1500);
  });
  assert.equal(latestSectionProps.ssoStarting, false);

  await act(async () => {
    statusListener({ status: "exchanging" });
  });
  assert.equal(
    latestSectionProps.ssoStarting,
    true,
    "late exchanging must restore spinner for an SSO attempt started by LeaderboardView"
  );

  await act(async () => {
    statusListener({ status: "failed", reason: "not_redeemed" });
  });
  assert.equal(latestSectionProps.ssoStarting, false);
  assert.equal(latestSectionProps.ssoRecoveryError, "auth.sso.failed");

  // Starting again and cancelling clears spinner without surfacing an error.
  await act(async () => {
    latestSectionProps.onSsoSignIn();
  });
  assert.equal(latestSectionProps.ssoStarting, true);
  assert.equal(latestSectionProps.ssoRecoveryError, null);

  await act(async () => {
    statusListener({ status: "cancelled" });
  });
  assert.equal(latestSectionProps.ssoStarting, false);
  assert.equal(latestSectionProps.ssoRecoveryError, null);
});
