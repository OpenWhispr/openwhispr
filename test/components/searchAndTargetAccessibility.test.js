const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRendererServer } = require("../lib/rendererTestHarness");
const { mountAuditDom, deferred } = require("../lib/settingsAuditHarness");

test("model search retains its announced Arrow/Enter target when a connection check settles", async (t) => {
  const { dom, container, render } = await mountAuditDom(t);
  const check = deferred();
  const testConnection = t.mock.fn(() => check.promise);
  dom.electronAPI.testProviderConnection = testConnection;
  const ids = Array.from({ length: 15 }, (_, index) => `vendor/model-${index + 1}`);
  t.mock.method(globalThis, "fetch", async () => ({
    ok: true,
    json: async () => ({ data: ids.map((id) => ({ id })) }),
  }));
  const vite = await createRendererServer(t, {
    noExternal: ["react-i18next", "@tanstack/react-virtual"],
    mockModules: {
      "react-i18next": `const t=key=>key;export const useTranslation=()=>({t});`,
      "@tanstack/react-virtual": `let count=0;const instance={scrollToOffset(){},scrollToIndex(){},measureElement(){},getTotalSize:()=>count*40,getVirtualItems:()=>Array.from({length:count},(_,index)=>({index,start:index*40}))};export const useVirtualizer=options=>{count=options.count;return instance;};`,
    },
  });
  const { default: Panel } = await vite.ssrLoadModule("/components/OpenAICompatiblePanel.tsx");
  const selected = [];
  function Owner() {
    const [model, setModel] = React.useState("");
    return React.createElement(Panel, {
      baseUrl: "https://catalog.test/v1",
      setBaseUrl() {},
      apiKey: "",
      setApiKey() {},
      model,
      setModel: (id) => {
        selected.push(id);
        setModel(id);
      },
    });
  }
  await render(React.createElement(Owner));
  await React.act(async () => t.waitFor(() => assert.equal(testConnection.mock.callCount(), 1)));
  const input = container.querySelector('input[type="search"]');
  await React.act(async () => input.focus());
  await React.act(async () =>
    input.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "ArrowDown", bubbles: true }))
  );
  const status = dom.document.getElementById(input.getAttribute("aria-describedby"));
  assert.equal(status.getAttribute("role"), "status");
  assert.equal(status.textContent, "model-1");
  await React.act(async () => check.resolve({ success: true }));
  assert.equal(status.textContent, "model-1", "the unchanged catalog keeps the active row");
  await React.act(async () =>
    input.dispatchEvent(new dom.KeyboardEvent("keydown", { key: "Enter", bubbles: true }))
  );
  assert.deepEqual(selected, ["vendor/model-1"]);
  assert.ok(container.querySelector('button[aria-pressed="true"]'), container.innerHTML);
  assert.equal(container.querySelector('[role="option"] button'), null);
  for (const button of container.querySelectorAll("button[aria-pressed]")) {
    assert.equal(button.tabIndex, -1, "the search field drives the list, so cards stay out of Tab");
    await React.act(async () => button.focus());
    assert.equal(dom.document.activeElement, button);
  }
});
