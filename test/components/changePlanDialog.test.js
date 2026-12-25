const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRendererServer, installHappyDom } = require("../lib/rendererTestHarness");

const ACME = { id: "w1", name: "Acme", plan: "pro", billing_model: "members" };

const PREVIEW = {
  prorated_amount: 20187,
  currency: "usd",
  current_price_amount: 8000,
  new_price_amount: 16000,
  interval: "annual",
  quantity: 3,
  next_billing_date: "2027-12-05T12:00:00.000Z",
};

async function open(t, { current = "pro", preview = async () => PREVIEW, change } = {}) {
  const cleanup = [];
  const context = { after: (callback) => cleanup.push(callback) };
  t.after(async () => {
    for (const callback of cleanup.reverse()) await callback();
  });
  const happyWindow = await installHappyDom(context);
  const state = {
    previews: [],
    changes: [],
    toasts: [],
    refreshes: 0,
    usageReads: 0,
    changed: 0,
    closed: 0,
    preview,
    change: change ?? (async (_id, tier) => tier),
  };
  globalThis.__changePlanTest = state;
  context.after(() => delete globalThis.__changePlanTest);
  happyWindow.addEventListener("usage-changed", () => state.usageReads++);
  const vite = await createRendererServer(context, {
    noExternal: ["react-i18next"],
    cachePrefix: "openwhispr-change-plan-dialog-",
    mockModules: {
      "react-i18next": `
        import en from "/locales/en/translation.json";
        const lookup = (key) => key.split(".").reduce((value, part) => value?.[part], en);
        const t = (key, values = {}) => {
          let text = lookup(key);
          if (text === undefined && typeof values.count === "number") {
            text = lookup(key + "_" + new Intl.PluralRules("en").select(values.count));
          }
          if (typeof text !== "string") return key;
          return text.replace(/{{\\s*(\\w+)\\s*}}/g, (_, name) => String(values[name] ?? ""));
        };
        export const useTranslation = () => ({ t, i18n: { language: "en" } });
      `,
      "/ui/dialog": `
        import React from "react";
        const box = ({ children }) => React.createElement("div", null, children);
        export const Dialog = box;
        export const DialogContent = box;
        export const DialogHeader = box;
        export const DialogTitle = box;
        export const DialogDescription = box;
        export const DialogFooter = box;
      `,
      "/ui/useToast":
        "export const useToast = () => ({ toast: (value) => globalThis.__changePlanTest.toasts.push(value) });",
      "/stores/workspaceStore": `
        export const useWorkspaceStore = () => null;
        useWorkspaceStore.getState = () => ({
          refresh: async () => { globalThis.__changePlanTest.refreshes++; },
        });
      `,
      "/services/WorkspacesService": `export const WorkspacesService = {
        previewChangePlan: (...args) => {
          globalThis.__changePlanTest.previews.push(args);
          return globalThis.__changePlanTest.preview(...args);
        },
        changePlan: (...args) => {
          globalThis.__changePlanTest.changes.push(args);
          return globalThis.__changePlanTest.change(...args);
        },
      };`,
    },
  });
  const { ChangePlanDialog } = await vite.ssrLoadModule(
    "/components/settings/billing/ChangePlanDialog.tsx"
  );
  const { createRoot } = require("react-dom/client");
  const container = happyWindow.document.createElement("div");
  happyWindow.document.body.appendChild(container);
  const root = createRoot(container);
  context.after(() => React.act(() => root.unmount()));
  await React.act(async () =>
    root.render(
      React.createElement(ChangePlanDialog, {
        workspace: { ...ACME, plan: current },
        current,
        onClose: () => state.closed++,
        onChanged: () => state.changed++,
      })
    )
  );
  const button = (name) =>
    [...container.querySelectorAll("button")].find((b) => b.textContent.trim() === name);
  const click = (name) =>
    React.act(async () => {
      assert.ok(button(name), `no ${name} button`);
      button(name).click();
    });
  const receipt = () =>
    [...container.querySelectorAll("dl > div")].map((row) => [
      row.querySelector("dt").textContent,
      row.querySelector("dd").textContent,
    ]);
  return { state, container, button, click, receipt, text: () => container.textContent };
}

test("Pro to Business quotes everyone's new bill and the prorated part, then switches", async (t) => {
  const { state, click, receipt, text } = await open(t);

  assert.deepEqual(state.previews, [["w1", "business"]]);
  assert.match(text(), /Change the plan for Acme/);
  assert.match(text(), /ProYour plan now/);
  assert.deepEqual(receipt(), [
    ["Business, 3 members", "$480.00 a year"],
    ["Prorated for the rest of this period", "$201.87"],
  ]);
  assert.match(text(), /It goes on the next bill, on Dec 5, 2027\./);

  await click("Switch to Business");
  assert.deepEqual(state.changes, [["w1", "business"]]);
  assert.equal(state.toasts[0].title, "Acme is now on Business.");
  assert.equal(state.refreshes, 1);
  assert.equal(state.usageReads, 1);
  assert.equal(state.changed, 1);
  assert.equal(state.closed, 1);
});

test("Business to Pro leaves a credit on the next bill", async (t) => {
  const { state, receipt } = await open(t, {
    current: "business",
    preview: async () => ({
      ...PREVIEW,
      prorated_amount: -5000,
      new_price_amount: 800,
      interval: "monthly",
    }),
  });

  assert.deepEqual(state.previews, [["w1", "pro"]]);
  assert.deepEqual(receipt(), [
    ["Pro, 3 members", "$24.00 a month"],
    ["Credit for the rest of this period", "$50.00"],
  ]);
});

test("a quote that fails can be asked again, and nothing switches without one", async (t) => {
  let attempts = 0;
  const { state, button, click, text } = await open(t, {
    preview: async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("Stripe is unreachable");
      return PREVIEW;
    },
  });

  assert.match(text(), /Couldn't load the new price\. Stripe is unreachable/);
  assert.equal(button("Switch to Business").disabled, true);

  await click("Retry");
  assert.equal(state.previews.length, 2);
  assert.equal(button("Switch to Business").disabled, false);
});

test("a refused switch says so and keeps the dialog open", async (t) => {
  const { state, click } = await open(t, {
    change: async () => {
      throw new Error("Your card was declined.");
    },
  });

  await click("Switch to Business");
  assert.equal(state.toasts[0].description, "Your card was declined.");
  assert.equal(state.toasts[0].variant, "destructive");
  assert.equal(state.closed, 0);
  assert.equal(state.changed, 0);
});
