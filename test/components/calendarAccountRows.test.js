const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom, findElement } = require("../lib/interactiveDom");

test("only an account whose login was refused offers to reconnect", async (t) => {
  let root;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  installBrowserGlobals(t);
  const container = installInteractiveDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-calendar-account-rows-test-",
  });
  const { CalendarAccountRows } = await vite.ssrLoadModule(
    "/components/integrations/CalendarsPane.tsx"
  );
  let connects = 0;
  const render = (accounts) =>
    React.act(async () =>
      root.render(
        React.createElement(CalendarAccountRows, {
          i18nKey: "integrations.microsoftCalendar",
          accounts,
          disconnectingEmail: null,
          onUnlink: () => {},
          primaryOnly: true,
          onPrimaryOnlyChange: () => {},
          isConnecting: false,
          onConnect: () => connects++,
        })
      )
    );
  const reconnect = () =>
    findElement(
      container,
      (el) =>
        el.tagName === "BUTTON" && /microsoftCalendar\.reconnect|^Reconnect$/.test(el.textContent)
    );
  root = createRoot(container);

  await render([{ email: "works@corp.test" }]);
  assert.equal(reconnect(), null);

  await render([{ email: "expired@corp.test", needsReconnect: true }]);
  await React.act(async () =>
    reconnect().dispatchEvent({ type: "click", bubbles: true, button: 0, preventDefault() {} })
  );
  assert.equal(connects, 1);
});
