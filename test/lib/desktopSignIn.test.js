const assert = require("node:assert/strict");
const test = require("node:test");
const { createRendererServer, installBrowserGlobals } = require("./rendererTestHarness");

for (const [path, prefix] of [
  ["", ""],
  ["/", ""],
  ["/api/auth", ""],
  ["/tenant/api/auth/", "/tenant"],
  ["/tenant/", "/tenant"],
]) {
  test(`desktop social and SSO handoffs for auth base ${path || "origin"}`, async (t) => {
    const previous = process.env.VITE_AUTH_URL;
    t.after(() => {
      if (previous === undefined) delete process.env.VITE_AUTH_URL;
      else process.env.VITE_AUTH_URL = previous;
    });
    const origin = "https://login.example.test:8443";
    process.env.VITE_AUTH_URL = origin + path;
    const urls = [];
    installBrowserGlobals(t, {
      window: {
        electronAPI: {
          getOAuthProtocol: async () => "openwhispr-dev",
          getPlatform: () => "win32",
          openExternal: (url) => urls.push(new URL(url)),
        },
      },
    });
    const vite = await createRendererServer(t);
    const { signInWithSocial, signInWithSSO } = await vite.ssrLoadModule("/lib/auth.ts");
    const email = "team+work@example.test";
    assert.deepEqual(await signInWithSocial("google"), {});
    assert.deepEqual(await signInWithSSO(email), {});
    const [social, sso] = urls;
    assert.equal(social.pathname, `${prefix}/api/desktop-signin/google`);
    assert.equal(social.searchParams.get("os"), "windows");
    assert.equal(sso.pathname, `${prefix}/api/desktop-signin/sso`);
    assert.equal(sso.searchParams.get("email"), email);
    for (const url of urls) {
      assert.equal(url.origin, origin);
      assert.equal(
        url.searchParams.get("callbackURL"),
        "https://openwhispr.com/auth/desktop-callback?protocol=openwhispr-dev"
      );
    }
  });
}
