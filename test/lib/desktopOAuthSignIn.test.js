const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("./rendererTestHarness");

const STATE = "s".repeat(43);
const CHALLENGE = "c".repeat(43);

test("signInWithSocial and signInWithSSO arm PKCE sign-in and pass code_challenge and state in callbackURL", async (t) => {
  const openedUrls = [];
  let beginCalls = 0;

  installBrowserGlobals(t, {
    window: {
      location: { href: "file:///app/index.html", search: "?panel=true" },
      electronAPI: {
        getOAuthProtocol: async () => "openwhispr-dev",
        getPlatform: () => "darwin",
        beginDesktopOAuthSignIn: async () => {
          beginCalls += 1;
          return {
            state: `${STATE.slice(0, 42)}${beginCalls}`,
            codeChallenge: `${CHALLENGE.slice(0, 42)}${beginCalls}`,
            expiresAt: Date.now() + 60_000,
          };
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
  assert.equal(socialUrl.searchParams.get("os"), "macos");
  const socialCallback = new URL(socialUrl.searchParams.get("callbackURL"));
  assert.equal(
    `${socialCallback.origin}${socialCallback.pathname}`,
    "https://openwhispr.com/auth/desktop-callback"
  );
  assert.equal(socialCallback.searchParams.get("protocol"), "openwhispr-dev");
  assert.equal(socialCallback.searchParams.get("code_challenge"), `${CHALLENGE.slice(0, 42)}1`);
  assert.equal(socialCallback.searchParams.get("state"), `${STATE.slice(0, 42)}1`);
  assert.equal(socialCallback.searchParams.has("desktop_state"), false);
  assert.equal(socialCallback.searchParams.has("code_verifier"), false);
  assert.doesNotMatch(openedUrls[0], /bearer_token|token=/);

  const ssoUrl = new URL(openedUrls[1]);
  assert.equal(ssoUrl.pathname, "/api/desktop-signin/sso");
  assert.equal(ssoUrl.searchParams.get("email"), "ada@example.com");
  const ssoCallback = new URL(ssoUrl.searchParams.get("callbackURL"));
  assert.equal(
    `${ssoCallback.origin}${ssoCallback.pathname}`,
    "https://openwhispr.com/auth/desktop-callback"
  );
  assert.equal(ssoCallback.searchParams.get("protocol"), "openwhispr-dev");
  assert.equal(ssoCallback.searchParams.get("code_challenge"), `${CHALLENGE.slice(0, 42)}2`);
  assert.equal(ssoCallback.searchParams.get("state"), `${STATE.slice(0, 42)}2`);
  assert.equal(ssoCallback.searchParams.has("desktop_state"), false);
  assert.equal(ssoCallback.searchParams.has("code_verifier"), false);
  assert.doesNotMatch(openedUrls[1], /bearer_token|token=/);
});

test("signInWithSocial and signInWithSSO open nothing when beginDesktopOAuthSignIn is missing or invalid", async (t) => {
  for (const beginDesktopOAuthSignIn of [
    undefined,
    async () => null,
    async () => ({ state: STATE }),
    async () => ({ codeChallenge: CHALLENGE }),
  ]) {
    const openedUrls = [];
    installBrowserGlobals(t, {
      window: {
        location: { href: "file:///app/index.html", search: "?panel=true" },
        electronAPI: {
          getOAuthProtocol: async () => "openwhispr",
          ...(beginDesktopOAuthSignIn ? { beginDesktopOAuthSignIn } : {}),
          openExternal: async (url) => {
            openedUrls.push(url);
            return { success: true };
          },
        },
      },
    });

    const vite = await createRendererServer(t, { cachePrefix: "desktop-oauth-signin-" });
    const { signInWithSocial, signInWithSSO } = await vite.ssrLoadModule("/lib/auth.ts");

    assert.ok((await signInWithSocial("google")).error);
    assert.ok((await signInWithSSO("ada@example.com")).error);
    assert.deepEqual(openedUrls, []);
  }
});
