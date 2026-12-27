const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRendererServer } = require("../lib/rendererTestHarness");

const DOM_GLOBALS = [
  "document",
  "navigator",
  "Node",
  "NodeFilter",
  "Element",
  "HTMLElement",
  "HTMLInputElement",
  "MutationObserver",
  "getComputedStyle",
  "KeyboardEvent",
  "MouseEvent",
  "PointerEvent",
  "FocusEvent",
  "Event",
  "CustomEvent",
  "ResizeObserver",
  "DOMRect",
];

let UpgradePrompt;
let createRoot;
let happyWindow;

test.before(async (t) => {
  const { Window } = await import("happy-dom");
  happyWindow = new Window();
  const define = (name, value) =>
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  define("window", happyWindow);
  for (const name of DOM_GLOBALS) define(name, happyWindow[name]);
  for (const name of ["requestAnimationFrame", "cancelAnimationFrame"]) {
    define(name, happyWindow[name].bind(happyWindow));
  }
  define("IS_REACT_ACT_ENVIRONMENT", true);
  ({ createRoot } = require("react-dom/client"));

  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-upgrade-prompt-",
    noExternal: ["react-i18next"],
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
      "/hooks/useUsage": "export const useUsage = () => globalThis.__usage;",
      "/hooks/useAuth": "export const useAuth = () => ({ isOfflineAccount: false });",
      "/hooks/useBillingPortal":
        "export const useBillingPortal = () => ({ openBillingPortal: async () => globalThis.__events.push('portal') });",
      "/ui/useToast":
        "export const useToast = () => ({ toast: (message) => globalThis.__events.push(message) });",
      "/lib/authRequestContext": "export const getValidatedAuthGeneration = () => 7;",
      "/services/cloudApi": "export class CloudApiError extends Error {}",
      "/stores/workspaceStore": `
        const state = () => ({
          workspaces: globalThis.__workspaces,
          activeWorkspaceId: globalThis.__workspaces[0]?.id ?? null,
          refresh: async () => {},
        });
        export const useWorkspaceStore = (select) => select(state());
        useWorkspaceStore.getState = state;
      `,
      "/services/WorkspacesService": `
        import { CloudApiError } from "/services/cloudApi";
        export const WorkspacesService = {
          billingCheckout: async (...args) => {
            globalThis.__workspaceCheckouts.push(args);
            if (globalThis.__checkoutRefusal) {
              throw Object.assign(new CloudApiError("Conflict"), {
                code: globalThis.__checkoutRefusal,
              });
            }
            return "https://checkout.stripe.test/workspace";
          },
        };
      `,
    },
  });
  ({ default: UpgradePrompt } = await vite.ssrLoadModule("/components/UpgradePrompt.tsx"));
});

test.after(async () => {
  await happyWindow.happyDOM.close();
});

async function open(
  t,
  { isPastDue = false, checkout = { success: true }, workspaces = [], reason } = {}
) {
  const events = [];
  const checkouts = [];
  const workspaceCheckouts = [];
  const opened = [];
  globalThis.__events = events;
  globalThis.__workspaces = workspaces;
  globalThis.__workspaceCheckouts = workspaceCheckouts;
  happyWindow.electronAPI = {
    openExternal: async (url) => {
      opened.push(url);
      return { success: true };
    },
  };
  globalThis.__usage = {
    isPastDue,
    checkoutLoading: false,
    openCheckout: async (options) => {
      checkouts.push(options);
      return checkout;
    },
  };
  const container = happyWindow.document.createElement("div");
  happyWindow.document.body.appendChild(container);
  const root = createRoot(container);

  function Harness() {
    const [visible, setVisible] = React.useState(true);
    return React.createElement(UpgradePrompt, {
      open: visible,
      onOpenChange: setVisible,
      onViewPlans: () => events.push("plans"),
      reason,
      wordsUsed: 2000,
      limit: 2000,
    });
  }

  t.after(async () => {
    await React.act(async () => root.unmount());
    container.remove();
  });
  await React.act(async () => root.render(React.createElement(Harness)));
  return { events, checkouts, workspaceCheckouts, opened };
}

const dialog = () => happyWindow.document.querySelector('[role="dialog"]');
const radio = (name) =>
  [...dialog().querySelectorAll('[role="radio"]')].find((element) =>
    element.textContent.startsWith(name)
  );
const yearlySwitch = () => dialog().querySelector('[role="switch"]');
const button = (name) =>
  [...dialog().querySelectorAll("button")].find((element) => element.textContent === name);
const receipt = () =>
  [...dialog().querySelectorAll("dl > div")].map((row) => [
    row.querySelector("dt").textContent,
    row.querySelector("dd").textContent,
  ]);
const click = (element) =>
  React.act(async () => {
    assert.ok(element);
    element.click();
  });

test("opens on Pro billed yearly, anchored on the monthly price, with the full yearly amount due", async (t) => {
  const { events, checkouts } = await open(t);

  assert.match(dialog().textContent, /You've used this week's free words/);
  assert.match(dialog().textContent, /2,000 \/ 2,000 words/);
  assert.equal(radio("Pro").getAttribute("aria-checked"), "true");
  assert.equal(yearlySwitch().getAttribute("aria-checked"), "true");
  assert.equal(radio("Pro").querySelector("s").textContent, "$8");
  assert.match(radio("Pro").textContent, /\$6\.67 \/ month, billed yearly/);
  assert.deepEqual(receipt(), [
    ["Pro, 12 months at $8", "$96.00"],
    ["2 months free", "−$16.00"],
    ["Due today", "$80.00"],
  ]);
  assert.match(dialog().textContent, /Renews yearly/);

  await click(button("Upgrade to Pro"));
  assert.deepEqual(checkouts, [{ plan: "annual", tier: "pro" }]);
  assert.equal(dialog(), null);
  assert.deepEqual(events, []);
});

test("monthly billing drops the anchor and charges one month", async (t) => {
  const { checkouts } = await open(t);

  await click(yearlySwitch());
  assert.equal(yearlySwitch().getAttribute("aria-checked"), "false");
  assert.equal(radio("Pro").querySelector("s"), null);
  assert.match(radio("Pro").textContent, /\$8 \/ month$/);
  assert.deepEqual(receipt(), [["Due today", "$8.00"]]);
  assert.match(dialog().textContent, /Renews monthly/);
  // The savings chip stays, so Monthly still sees what Yearly saves.
  assert.match(dialog().textContent, /2 months free/);

  await click(button("Upgrade to Pro"));
  assert.deepEqual(checkouts, [{ plan: "monthly", tier: "pro" }]);
});

test("Business continues in Plan & Billing, where workspaces buy it, without a checkout", async (t) => {
  const { events, checkouts } = await open(t);

  await click(radio("Business"));
  assert.equal(radio("Business").getAttribute("aria-checked"), "true");
  assert.deepEqual(receipt(), []);
  assert.match(
    dialog().textContent,
    /billed per seat for your workspace\. You'll set it up in Plan & Billing\./
  );

  await click(button("Continue"));
  assert.deepEqual(events, ["plans"]);
  assert.deepEqual(checkouts, []);
  assert.equal(dialog(), null);
});

test("a checkout that can't open keeps the dialog and says so", async (t) => {
  const { events } = await open(t, { checkout: { success: false } });

  await click(button("Upgrade to Pro"));
  assert.ok(dialog());
  assert.equal(events.length, 1);
  assert.equal(events[0].title, "Couldn't open checkout");
  assert.equal(events[0].variant, "destructive");
});

test("a failed payment offers only updating the payment method", async (t) => {
  const { events, checkouts } = await open(t, { isPastDue: true });

  assert.match(dialog().textContent, /We couldn't process your payment/);
  assert.equal(dialog().querySelector('[role="radiogroup"]'), null);
  assert.deepEqual(receipt(), []);

  await click(button("Update payment method"));
  assert.deepEqual(events, ["portal"]);
  assert.deepEqual(checkouts, []);
});

test("Not now closes the dialog without buying anything", async (t) => {
  const { events, checkouts } = await open(t);

  await click(button("Not now"));
  assert.equal(dialog(), null);
  assert.deepEqual(events, []);
  assert.deepEqual(checkouts, []);
});

// One plan per workspace: an API that sends billing_model upgrades the active workspace.
const ACME = {
  id: "w1",
  name: "Acme",
  plan: "free",
  status: "active",
  billing_model: "seats",
  role: "owner",
  member_count: 3,
  billing_manager: "Maya Rao",
  billing_manager_email: "maya@acme.co",
};

test("a workspace upgrade bills every member, yearly by default, and buys for the workspace", async (t) => {
  const { checkouts, workspaceCheckouts, opened } = await open(t, { workspaces: [ACME] });

  assert.match(dialog().textContent, /You've used this week's free words/);
  assert.match(dialog().textContent, /Everyone in Acme gets the plan, all 3 members\./);
  assert.equal(radio("Pro").querySelector("s").textContent, "$8");
  assert.match(radio("Pro").textContent, /\$6\.67 \/ member \/ month, billed yearly/);
  assert.deepEqual(receipt(), [
    ["Pro, 3 members, 12 months at $8", "$288.00"],
    ["2 months free", "−$48.00"],
    ["Due today", "$240.00"],
  ]);

  await click(button("Upgrade to Pro"));
  assert.deepEqual(workspaceCheckouts, [["w1", "annual", { tier: "pro", billing: "members" }]]);
  assert.deepEqual(opened, ["https://checkout.stripe.test/workspace"]);
  assert.deepEqual(checkouts, []);
  assert.equal(dialog(), null);
});

test("Business is bought directly for the workspace, monthly when asked", async (t) => {
  const { workspaceCheckouts } = await open(t, { workspaces: [ACME] });

  await click(radio("Business"));
  assert.deepEqual(receipt(), [
    ["Business, 3 members, 12 months at $16", "$576.00"],
    ["2 months free", "−$96.00"],
    ["Due today", "$480.00"],
  ]);
  await click(yearlySwitch());
  assert.deepEqual(receipt(), [
    ["Business, 3 members at $16 a month", "$48.00"],
    ["Due today", "$48.00"],
  ]);

  await click(button("Upgrade to Business"));
  assert.deepEqual(workspaceCheckouts, [
    ["w1", "monthly", { tier: "business", billing: "members" }],
  ]);
});

test("alone in the workspace, the dialog says it's just you", async (t) => {
  await open(t, { workspaces: [{ ...ACME, member_count: 1 }] });

  assert.match(dialog().textContent, /Right now that's just you\./);
  assert.deepEqual(receipt()[0], ["Pro, 1 member, 12 months at $8", "$96.00"]);
});

test("someone who can't upgrade asks whoever manages billing, with nothing to buy", async (t) => {
  const { workspaceCheckouts, checkouts, opened } = await open(t, {
    workspaces: [{ ...ACME, role: "member" }],
  });

  assert.match(dialog().textContent, /Only an owner or admin can upgrade Acme\./);
  assert.equal(dialog().querySelector('[role="radiogroup"]'), null);
  assert.deepEqual(receipt(), []);

  await click(button("Ask Maya Rao"));
  assert.equal(opened.length, 1);
  assert.match(opened[0], /^mailto:maya@acme\.co\?subject=Upgrade%20Acme%3F&body=Hi%20Maya%20Rao/);
  assert.deepEqual(workspaceCheckouts, []);
  assert.deepEqual(checkouts, []);
  assert.equal(dialog(), null);
});

test("Plan & Billing's Upgrade opens without the meter, titled for the workspace", async (t) => {
  await open(t, { workspaces: [ACME], reason: "plansBilling" });

  assert.match(dialog().textContent, /^Upgrade Acme/);
  assert.doesNotMatch(dialog().textContent, /2,000 \/ 2,000 words/);
  assert.doesNotMatch(dialog().textContent, /Your last dictation was saved/);
});

test("a paid workspace on seats, or an API without billing_model, keeps today's checkout", async (t) => {
  for (const workspace of [
    { ...ACME, plan: "business", billing_model: "seats" },
    { ...ACME, billing_model: undefined },
  ]) {
    const { checkouts, workspaceCheckouts } = await open(t, { workspaces: [workspace] });
    assert.match(radio("Pro").textContent, /\$6\.67 \/ month, billed yearly/);
    assert.deepEqual(receipt()[0], ["Pro, 12 months at $8", "$96.00"]);
    await click(button("Upgrade to Pro"));
    assert.deepEqual(checkouts, [{ plan: "annual", tier: "pro" }]);
    assert.deepEqual(workspaceCheckouts, []);
  }
});

test("a workspace that already has a plan says so, and the dialog stays", async (t) => {
  globalThis.__checkoutRefusal = "workspace_subscription_active";
  t.after(() => delete globalThis.__checkoutRefusal);
  const { events, opened } = await open(t, { workspaces: [ACME] });

  await click(button("Upgrade to Pro"));
  assert.ok(dialog());
  assert.deepEqual(opened, []);
  assert.equal(events.length, 1);
  assert.equal(
    events[0].description,
    "This workspace already has a plan. Change it in Plan & Billing."
  );
  assert.equal(events[0].variant, "destructive");
});
