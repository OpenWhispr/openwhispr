const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const vm = require("node:vm");
const { createCloudApiRequestHandler } = require("../../src/helpers/cloudApiRequest");

function setup() {
  const handlers = new Map();
  const state = { token: "account-a", generation: 7 };
  let cookies = [];
  const cookieJar = {
    get: async ({ url }) =>
      url ? cookies : [...cookies, { name: "unrelated.session_token", value: "other-origin" }],
  };
  const requests = [];
  let fetch = async () => new Response(JSON.stringify({ url: "https://checkout.stripe.com/test" }));
  const source = fs.readFileSync(path.join(__dirname, "../../src/helpers/ipcHandlers.js"), "utf8");
  const dependencies = {
    getApiUrl: () => "https://api.openwhispr.test",
    getAppVersion: () => "1.0.0",
    tokenStore: { getState: () => ({ ...state }) },
    proxyFetch: async (...args) => {
      requests.push(args);
      return fetch(...args);
    },
  };
  const handleCloudApiRequest = createCloudApiRequestHandler(dependencies);
  vm.runInNewContext(
    [
      source.match(/^const SESSION_COOKIE_PATTERN = .*;$/m)[0],
      source.slice(
        source.indexOf("    const getSessionCookiesFromWindow ="),
        source.indexOf("    const getAuthHeaderFromWindow =")
      ),
      source.slice(
        source.indexOf("    const requestBilling ="),
        source.indexOf('    handleRemoteProduct("cloud-api-request"')
      ),
    ].join("\n"),
    {
      ipcMain: { handle: (channel, callback) => handlers.set(channel, callback) },
      handleCloudApiRequest,
      ...dependencies,
      getAuthUrl: () => "https://auth.openwhispr.test",
      BrowserWindow: {
        fromWebContents: () => ({ webContents: { session: { cookies: cookieJar } } }),
      },
      debugLogger: { debug() {}, warn() {} },
      withPolicyHeaders: (headers) => headers,
    }
  );
  return {
    state,
    requests,
    checkout: (generation) => handlers.get("cloud-checkout")({}, { plan: "annual" }, generation),
    portal: (generation) => handlers.get("cloud-billing-portal")({}, generation),
    requestPlan: (channel) => handlers.get(channel)({}, { plan: "annual", tier: "pro" }, 7),
    setCookies: (...entries) => {
      cookies = entries;
    },
    setFetch: (callback) => {
      fetch = callback;
    },
  };
}

test("native checkout refuses a stale generation before sending any request", async () => {
  const checkout = setup();
  const result = await checkout.checkout(6);
  assert.equal(result.success, false);
  assert.equal(result.code, "AUTH_CONTEXT_CHANGED");
  assert.equal(checkout.requests.length, 0);
});

test("plan changes require a readable quote and an explicit success acknowledgement", async () => {
  const billing = setup();
  for (const body of ["<html>Proxy response</html>", "", "null", "[]", "{}", '{"success":"yes"}']) {
    billing.setFetch(async () => new Response(body));
    for (const channel of ["cloud-preview-switch", "cloud-switch-plan"]) {
      assert.equal((await billing.requestPlan(channel)).success, false, `${channel}: ${body}`);
    }
  }
  const quote = {
    immediateAmount: -100,
    newPriceAmount: 500,
    newInterval: "month",
    currency: "usd",
  };
  for (const invalid of [
    { immediateAmount: null },
    { newPriceAmount: null },
    { newInterval: "" },
    { currency: "" },
  ]) {
    billing.setFetch(async () => Response.json({ ...quote, ...invalid }));
    assert.equal((await billing.requestPlan("cloud-preview-switch")).success, false);
  }
  for (const preview of [quote, { ...quote, immediateAmount: 0 }, { alreadyOnPlan: true }]) {
    billing.setFetch(async () => Response.json(preview));
    assert.deepEqual(
      { ...(await billing.requestPlan("cloud-preview-switch")) },
      { success: true, ...preview }
    );
  }
  billing.setFetch(async () => Response.json({ success: true }));
  assert.equal((await billing.requestPlan("cloud-switch-plan")).success, true);
});

test("native checkout discards the URL when its credential changes during the request", async () => {
  const checkout = setup();
  checkout.setFetch(async () => {
    checkout.state.token = "account-b";
    checkout.state.generation++;
    return new Response(JSON.stringify({ url: "https://checkout.stripe.com/stale" }));
  });
  const result = await checkout.checkout(7);
  assert.equal(result.success, false);
  assert.equal(result.code, "AUTH_CONTEXT_CHANGED");
  assert.equal(result.url, undefined);
});

test("native personal portal refuses a stale generation before its Stripe POST", async () => {
  const { portal, requests } = setup();
  const result = await portal(6);
  assert.equal(result.success, false);
  assert.equal(result.code, "AUTH_CONTEXT_CHANGED");
  assert.equal(requests.length, 0);
});

test("native personal portal preserves the legacy call without a generation", async () => {
  const { portal, requests } = setup();
  const result = await portal();
  assert.equal(result.success, true);
  assert.equal(requests[0][0], "https://api.openwhispr.test/api/stripe/portal");
  assert.equal(requests[0][1].method, "POST");
  assert.equal(requests[0][1].headers.Authorization, "Bearer account-a");
});

test("legacy portal accepts an existing session cookie, while a generation still requires a bearer", async () => {
  const billing = setup();
  billing.state.token = null;
  assert.equal((await billing.portal()).success, false);
  billing.setCookies({ name: "theme", value: "dark" });
  assert.equal((await billing.portal()).success, false);
  billing.setCookies(
    { name: "theme", value: "dark" },
    { name: "__Secure-openwhispr.session_token", value: "session-a==" }
  );
  assert.equal((await billing.portal(7)).code, "AUTH_CONTEXT_UNVALIDATED");
  assert.equal(billing.requests.length, 0);
  assert.equal((await billing.portal()).success, true);
  assert.equal(
    billing.requests[0][1].headers.Cookie,
    "__Secure-openwhispr.session_token=session-a=="
  );
});

test("legacy portal discards a URL after its cookie or bearer changes", async () => {
  for (const change of ["cookie", "bearer", "bearer rotation"]) {
    const billing = setup();
    if (change !== "bearer rotation") billing.state.token = null;
    billing.setCookies({ name: "openwhispr.session_token", value: "session-a" });
    billing.setFetch(async () => {
      if (change === "cookie")
        billing.setCookies({ name: "openwhispr.session_token", value: "session-b" });
      else {
        billing.state.generation++;
        billing.state.token = "account-b";
      }
      return Response.json({ url: "https://checkout.stripe.com/stale" });
    });
    const result = await billing.portal();
    assert.equal(result.code, "AUTH_CONTEXT_CHANGED", change);
    assert.equal(result.url, undefined);
  }
});
