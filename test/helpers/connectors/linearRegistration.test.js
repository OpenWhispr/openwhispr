const test = require("node:test");
const assert = require("node:assert/strict");
const { CONNECTED, FakeFlowError, memoryCredentials } = require("./linearFixtures");

const silentLogger = { info() {}, warn() {}, error() {} };
const NO_RESULTS = { data: { searchIssues: { nodes: [], pageInfo: { hasNextPage: false } } } };

// The deps main.js passes to createConnectors (foundation spec §9.3).
function connectorDeps(overrides = {}) {
  const fetched = [];
  const flows = [];
  const deps = {
    fetch: async (url, init) => {
      fetched.push({ url, authorization: init.headers.Authorization ?? null });
      return new Response(JSON.stringify(NO_RESULTS), {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    },
    i18n: { t: (key) => `t:${key}` },
    runOAuthLoopbackFlow: (options) => {
      flows.push(options);
      // The browser round trip never finishes in these tests.
      return new Promise(() => {});
    },
    OAuthFlowError: FakeFlowError,
    credentials: memoryCredentials(null, { connectorId: "linear" }),
    logger: silentLogger,
    env: {},
    openExternal: async () => {},
    writeClipboard: () => {},
    getGoogleCalendarAccounts: () => [],
    broadcast: () => {},
    ...overrides,
  };
  return { deps, fetched, flows };
}

test("buildLinearConnector needs no client id: the row shows and takes a pasted key", async () => {
  const { buildLinearConnector } =
    await import("../../../src/helpers/connectors/linearConnector.js");
  const { deps, flows } = connectorDeps();
  const connector = buildLinearConnector(deps);

  assert.equal(connector.id, "linear");
  assert.equal(connector.takesToken, true);
  assert.equal((await connector.getStatus()).configured, true);
  await assert.rejects(connector.authorize({}), { code: "token_missing" });
  assert.equal(flows.length, 0, "no browser opens");
});

test("buildLinearConnector sends Linear's requests through the shared fetch", async () => {
  const { buildLinearConnector } =
    await import("../../../src/helpers/connectors/linearConnector.js");
  const { deps, fetched } = connectorDeps({
    credentials: memoryCredentials(CONNECTED, { connectorId: "linear" }),
  });
  const connector = buildLinearConnector(deps);

  const result = await connector.query(
    "search_issues",
    { query: "login", state: "all" },
    { binding: await connector.getBinding() }
  );

  assert.deepEqual(result, { status: "ok", items: [], truncated: false });
  assert.deepEqual(fetched, [
    { url: "https://api.linear.app/graphql", authorization: "Bearer access-1" },
  ]);
});

test("createConnectors builds Linear once, just before GitHub, from the shared deps", async () => {
  const { createConnectors } = await import("../../../src/helpers/connectors/createConnectors.js");
  const { deps } = connectorDeps();

  const ids = createConnectors(deps).map((connector) => connector.id);

  assert.deepEqual(ids.slice(ids.indexOf("linear"), ids.indexOf("linear") + 2), [
    "linear",
    "github",
  ]);
  assert.equal(ids.filter((id) => id === "linear").length, 1);
});
