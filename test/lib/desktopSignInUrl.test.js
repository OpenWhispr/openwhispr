const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("./rendererTestHarness");

const STATE = "s".repeat(43);
const CHALLENGE = "c".repeat(43);

async function boot(t, { beginBrowserSignIn } = {}) {
  const opened = [];
  installBrowserGlobals(t, {
    window: {
      location: { href: "file:///app/index.html", search: "?panel=true" },
      electronAPI: {
        getEffectivePolicy: async () => ({
          success: true,
          status: "unmanaged",
          accountId: null,
          authGeneration: 0,
          revision: 1,
          managed: false,
          policy: null,
          deviceReady: true,
          deviceManaged: false,
          workspaceManaged: false,
          requireSignIn: false,
          localOnly: false,
        }),
        onEffectivePolicyChanged: () => () => {},
        getAppVersion: async () => ({ version: "1.12.2" }),
        getOAuthProtocol: async () => "openwhispr",
        openExternal: async (url) => {
          opened.push(url);
          return { success: true };
        },
        ...(beginBrowserSignIn === null
          ? {}
          : {
              authBeginBrowserSignIn:
                beginBrowserSignIn ?? (async () => ({ state: STATE, codeChallenge: CHALLENGE })),
            }),
      },
    },
  });
  const vite = await createRendererServer(t, { cachePrefix: "desktop-sign-in-url-" });
  const { usePolicyStore } = await vite.ssrLoadModule("/stores/policyStore.ts");
  await usePolicyStore.getState().bootstrap();
  const auth = await vite.ssrLoadModule("/lib/auth.ts");
  return { auth, opened };
}

function callbackOf(openedUrl) {
  return new URL(new URL(openedUrl).searchParams.get("callbackURL"));
}

test("browser sign-in carries main's state and code challenge, and no token", async (t) => {
  const { auth, opened } = await boot(t);

  assert.deepEqual(await auth.signInWithSocial("google"), {});
  assert.deepEqual(await auth.signInWithSSO("ada@example.com"), {});
  assert.equal(opened.length, 2);

  const [social, sso] = opened.map((url) => new URL(url));
  assert.equal(social.pathname, "/api/desktop-signin/google");
  assert.equal(sso.pathname, "/api/desktop-signin/sso");
  for (const url of opened) {
    const callback = callbackOf(url);
    assert.equal(
      `${callback.origin}${callback.pathname}`,
      "https://openwhispr.com/auth/desktop-callback"
    );
    assert.equal(callback.searchParams.get("protocol"), "openwhispr");
    assert.equal(callback.searchParams.get("code_challenge"), CHALLENGE);
    assert.equal(callback.searchParams.get("state"), STATE);
    assert.equal(callback.searchParams.has("code_verifier"), false);
    assert.doesNotMatch(url, /bearer_token|token=/);
  }
});

test("browser sign-in opens nothing when main can't start an attempt", async (t) => {
  const { auth, opened } = await boot(t, { beginBrowserSignIn: null });

  assert.ok((await auth.signInWithSocial("google")).error);
  assert.ok((await auth.signInWithSSO("ada@example.com")).error);
  assert.deepEqual(opened, []);
});
