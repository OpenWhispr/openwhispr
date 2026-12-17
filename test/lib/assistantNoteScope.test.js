const test = require("node:test");
const assert = require("node:assert/strict");
const { createRendererServer, installBrowserGlobals } = require("./rendererTestHarness");

async function loadResolver(t, electronAPI) {
  installBrowserGlobals(t, { window: { electronAPI } });
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-assistant-scope-" });
  const { resolveAssistantScopeSpaceIds } = await vite.ssrLoadModule("/lib/assistantNoteScope.ts");
  return { resolve: resolveAssistantScopeSpaceIds };
}

test("the scope is main's Private space", async (t) => {
  const { resolve } = await loadResolver(t, { getPrivateSpaceId: async () => 1 });
  assert.deepEqual(await resolve(), [1]);
});

test("with not even main's Private known, the scope is empty, never every space", async (t) => {
  const { resolve } = await loadResolver(t, {
    getPrivateSpaceId: async () => {
      throw new Error("database closed");
    },
  });
  assert.deepEqual(await resolve(), []);
});
