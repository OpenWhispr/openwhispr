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
          const text = lookup(key);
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
    },
  });
  ({ default: UpgradePrompt } = await vite.ssrLoadModule("/components/UpgradePrompt.tsx"));
});

test.after(async () => {
  await happyWindow.happyDOM.close();
});

async function open(t, { isPastDue = false, checkout = { success: true } } = {}) {
  const events = [];
  const checkouts = [];
  globalThis.__events = events;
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
      wordsUsed: 2000,
      limit: 2000,
    });
  }

  t.after(async () => {
    await React.act(async () => root.unmount());
    container.remove();
  });
  await React.act(async () => root.render(React.createElement(Harness)));
  return { events, checkouts };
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
