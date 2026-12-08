const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("./rendererTestHarness");

test("signInWithSocial and signInWithSSO arm pending sign-in and pass desktop_state in callbackURL", async (t) => {
  const openedUrls = [];
  let beginCalls = 0;

  installBrowserGlobals(t, {
    window: {
      location: { href: "file:///app/index.html", search: "?panel=true" },
      electronAPI: {
        getOAuthProtocol: async () => "openwhispr-dev",
        beginDesktopOAuthSignIn: async () => {
          beginCalls += 1;
          return { state: `state-${beginCalls}`, expiresAt: Date.now() + 60_000 };
        },
        openExternal: async (url) => {
          openedUrls.push(url);
          return { success: true };
        },
      },
    },
  });

  const vite = await createRendererServer(t, { cachePrefix: "desktop-oauth-signin-" });
  const { signInWithSocial, signInWithSSO } = await vite.ssrLoadModule("/lib/auth.ts");

  assert.deepEqual(await signInWithSocial("google"), {});
  assert.deepEqual(await signInWithSSO("ada@example.com"), {});

  assert.equal(beginCalls, 2);
  assert.equal(openedUrls.length, 2);

  const socialUrl = new URL(openedUrls[0]);
  assert.equal(socialUrl.pathname, "/api/desktop-signin/google");
  const socialCallback = new URL(socialUrl.searchParams.get("callbackURL"));
  assert.equal(socialCallback.searchParams.get("protocol"), "openwhispr-dev");
  assert.equal(socialCallback.searchParams.get("desktop_state"), "state-1");

  const ssoUrl = new URL(openedUrls[1]);
  assert.equal(ssoUrl.pathname, "/api/desktop-signin/sso");
  assert.equal(ssoUrl.searchParams.get("email"), "ada@example.com");
  const ssoCallback = new URL(ssoUrl.searchParams.get("callbackURL"));
  assert.equal(ssoCallback.searchParams.get("protocol"), "openwhispr-dev");
  assert.equal(ssoCallback.searchParams.get("desktop_state"), "state-2");
});
