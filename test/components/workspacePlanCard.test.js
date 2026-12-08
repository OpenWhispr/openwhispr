const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRendererServer, installHappyDom } = require("../lib/rendererTestHarness");

// Plan & Billing for one plan per workspace, rendered with the English strings.
async function render(t, { workspace, usage = USAGE, summary, workspaces = [] } = {}) {
  const cleanup = [];
  const context = { after: (callback) => cleanup.push(callback) };
  t.after(async () => {
    for (const callback of cleanup.reverse()) await callback();
  });
  const happyWindow = await installHappyDom(context);
  const state = {
    usage,
    summary,
    workspaces,
    portals: [],
    opened: [],
    personalPortals: 0,
    upgrades: [],
    planChanges: [],
    toasts: [],
    summaryReads: [],
  };
  globalThis.__planCardTest = state;
  context.after(() => delete globalThis.__planCardTest);
  happyWindow.electronAPI = {
    openExternal: async (url) => {
      state.opened.push(url);
      return { success: true };
    },
  };
  const vite = await createRendererServer(context, {
    noExternal: ["react-i18next"],
    cachePrefix: "openwhispr-workspace-plan-card-",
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
      "/hooks/useUsage": "export const useUsage = () => globalThis.__planCardTest.usage;",
      "/hooks/useBillingPortal": `export const useBillingPortal = () => ({
        openBillingPortal: async () => { globalThis.__planCardTest.personalPortals++; },
        isOpening: false,
      });`,
      "/hooks/useBillingSummary": `export const useBillingSummary = (view) => {
        globalThis.__planCardTest.summaryReads.push(view.canManageBilling);
        return { summary: globalThis.__planCardTest.summary, refresh: () => {} };
      };`,
      "/lib/authRequestContext": "export const getValidatedAuthGeneration = () => 7;",
      "/lib/auth": "export const openAdminConsole = async () => {};",
      "/services/cloudApi": "export class CloudApiError extends Error {}",
      "/stores/workspaceStore": `
        export const useWorkspaceStore = (selector) =>
          selector({ workspaces: globalThis.__planCardTest.workspaces });
        useWorkspaceStore.getState = () => ({ refresh: async () => {} });
      `,
      "/services/WorkspacesService": `export const WorkspacesService = {
        billingPortal: async (...args) => {
          globalThis.__planCardTest.portals.push(args);
          return "https://billing.stripe.test/portal";
        },
      };`,
      "/ui/useToast":
        "export const useToast = () => ({ toast: (value) => globalThis.__planCardTest.toasts.push(value) });",
      "/UpgradePrompt": `export default function UpgradePrompt(props) {
        globalThis.__planCardTest.upgrades.push(props.reason);
        return null;
      }`,
      "/ChangePlanDialog": `export function ChangePlanDialog(props) {
        globalThis.__planCardTest.planChanges.push(props.current);
        return null;
      }`,
    },
  });
  const { default: WorkspacePlanCard } = await vite.ssrLoadModule(
    "/components/settings/billing/WorkspacePlanCard.tsx"
  );
  const { createRoot } = require("react-dom/client");
  const container = happyWindow.document.createElement("div");
  happyWindow.document.body.appendChild(container);
  const root = createRoot(container);
  context.after(() => React.act(() => root.unmount()));
  await React.act(async () =>
    root.render(
      React.createElement(WorkspacePlanCard, { workspace, yearly: true, onYearlyChange: () => {} })
    )
  );
  // An icon's SVG adds whitespace before a label.
  const buttons = () => [...container.querySelectorAll("button")].map((b) => b.textContent.trim());
  const button = (name) =>
    [...container.querySelectorAll("button")].find((b) => b.textContent.trim() === name);
  const click = (name) =>
    React.act(async () => {
      const element = button(name);
      assert.ok(element, `no ${name} button`);
      element.click();
    });
  return { state, container, buttons, click, text: () => container.textContent };
}

const USAGE = {
  status: "success",
  isRefreshing: false,
  isRetrying: false,
  retry: async () => {},
  plan: "free",
  isSubscribed: false,
  isPersonallySubscribed: false,
  isTrial: false,
  trialDaysLeft: null,
  isOverLimit: false,
  isApproachingLimit: false,
  wordsUsed: 1240,
  limit: 2000,
  wordsRemaining: 760,
  storeBilling: null,
  entitledWorkspaceIds: [],
  meeting: { usedSeconds: 7200, limitSeconds: 18000, resetAt: "2027-01-01T00:00:00.000Z" },
  workspaceScope: { workspaceId: "w1", plan: "free", source: "none" },
};

const FREE = {
  id: "w1",
  name: "Acme",
  plan: "free",
  status: "active",
  billing_model: "seats",
  role: "owner",
  member_count: 6,
  is_default: false,
  stripe_subscription_id: null,
  current_period_end: null,
  cancel_at_period_end: false,
  billing_manager: "Maya Rao",
  billing_manager_email: "maya@acme.co",
};

const PRO = {
  ...FREE,
  plan: "pro",
  billing_model: "members",
  stripe_subscription_id: "sub_1",
  current_period_end: "2027-01-05T12:00:00.000Z",
};

test("a Free workspace's owner gets one Upgrade and the plans priced for everyone", async (t) => {
  const { state, buttons, click, text } = await render(t, { workspace: FREE });

  // A Free workspace has no bill to read.
  assert.deepEqual([...new Set(state.summaryReads)], [false]);

  assert.match(text(), /FreeLocal dictation, free forever/);
  // Free states no price and doesn't say who has it.
  assert.doesNotMatch(text(), /Everyone in Acme/);
  assert.doesNotMatch(text(), /\$0/);
  assert.deepEqual(
    buttons().filter((label) => label === "Upgrade"),
    ["Upgrade"]
  );
  assert.match(text(), /\$6\.67 \/ member \/ month, billed yearly/);
  // Billed yearly: what everyone costs a month at the yearly price.
  assert.match(text(), /For Acme: \$40\.00 a month/);
  assert.match(text(), /For Acme: \$80\.00 a month/);
  assert.match(text(), /1,240 \/ 2,000 words/);
  assert.match(text(), /2 \/ 5 hours/);
  // Enterprise is sold by sales, at its list price per member and with no workspace total.
  assert.match(text(), /\$20 \/ member \/ month, billed yearly/);
  assert.doesNotMatch(text(), /For Acme: \$120/);

  await click("Upgrade");
  assert.deepEqual(state.upgrades, ["plansBilling"]);
  await click("Contact Sales");
  assert.deepEqual(state.opened, ["https://openwhispr.com/contact-sales"]);
});

test("someone with their own Pro sees it covers them in another Free workspace", async (t) => {
  const { state, buttons, click, text } = await render(t, {
    workspace: FREE,
    usage: {
      ...USAGE,
      plan: "pro",
      isSubscribed: true,
      isPersonallySubscribed: true,
      limit: -1,
      wordsRemaining: -1,
    },
  });

  assert.match(text(), /FreeLocal dictation, free forever/);
  assert.match(text(), /You have Pro on your own plan\./);
  // The workspace can still be upgraded for everyone; the person's own plan is managed beside it.
  assert.deepEqual(
    buttons().filter((label) => label === "Upgrade" || label === "Manage billing"),
    ["Upgrade", "Manage billing"]
  );
  await click("Manage billing");
  assert.equal(state.personalPortals, 1);
});

test("a plan from another workspace says which workspace covers the person", async (t) => {
  const { text } = await render(t, {
    workspace: FREE,
    usage: {
      ...USAGE,
      isSubscribed: true,
      limit: -1,
      wordsRemaining: -1,
      entitledWorkspaceIds: ["w2"],
    },
    workspaces: [{ id: "w2", name: "Globex", plan: "business" }],
  });

  assert.match(text(), /You have Business through Globex\./);
});

test("a member of a Free workspace asks whoever manages billing, and sees no plans", async (t) => {
  const { state, buttons, click, text } = await render(t, {
    workspace: { ...FREE, role: "member" },
  });

  assert.match(text(), /Maya Rao manages Acme's billing\./);
  assert.ok(!buttons().includes("Upgrade"));
  assert.doesNotMatch(text(), /per member|\/ member \//);

  await click("Ask Maya Rao");
  assert.equal(state.opened.length, 1);
  assert.match(state.opened[0], /^mailto:maya@acme\.co\?subject=Upgrade%20Acme%3F/);
});

test("at the weekly limit the banner holds the one Upgrade", async (t) => {
  const { buttons, text } = await render(t, {
    workspace: FREE,
    usage: { ...USAGE, isOverLimit: true, wordsUsed: 2000, wordsRemaining: 0 },
  });

  assert.match(text(), /You've used this week's free words/);
  assert.match(text(), /Upgrade for unlimited cloud dictation now\./);
  assert.deepEqual(
    buttons().filter((label) => label === "Upgrade"),
    ["Upgrade"]
  );
});

test("an owner of a Pro workspace sees the bill, Change plan and Manage billing", async (t) => {
  const { state, buttons, click, text } = await render(t, {
    workspace: PRO,
    usage: { ...USAGE, plan: "pro", isSubscribed: true },
    summary: {
      interval: "annual",
      unit_amount: 8000,
      quantity: 3,
      next_invoice: { date: "2027-12-05T12:00:00.000Z", amount: 24000, currency: "usd" },
    },
  });

  assert.match(text(), /ProUnlimited cloud dictation/);
  assert.match(text(), /Everyone in Acme has Pro\./);
  assert.match(text(), /\$240\.00 a year3 members × \$80\.00 · renews Dec 5, 2027/);
  assert.match(text(), /Cloud dictationUnlimited/);
  assert.deepEqual(
    buttons().filter((label) => ["Change plan", "Manage billing"].includes(label)),
    ["Change plan", "Manage billing"]
  );
  assert.doesNotMatch(text(), /For Acme/);

  await click("Manage billing");
  assert.deepEqual(state.portals, [["w1", 7]]);
  assert.deepEqual(state.opened, ["https://billing.stripe.test/portal"]);

  await click("Change plan");
  assert.deepEqual(state.planChanges, ["pro"]);
});

test("an admin of a paid workspace changes the plan but leaves billing to the owner", async (t) => {
  const { buttons, text } = await render(t, { workspace: { ...PRO, role: "admin" } });

  assert.ok(buttons().includes("Change plan"));
  assert.ok(!buttons().includes("Manage billing"));
  // Until the summary answers, the members and the date say what the bill counts.
  assert.match(text(), /6 members · renews Jan 5, 2027/);
});

test("an admin of a paid workspace reads the bill, as the owner does", async (t) => {
  const { state, text } = await render(t, {
    workspace: { ...PRO, role: "admin" },
    summary: {
      interval: "monthly",
      unit_amount: 800,
      quantity: 6,
      next_invoice: { date: "2027-01-05T12:00:00.000Z", amount: 4800, currency: "usd" },
    },
  });

  assert.deepEqual([...new Set(state.summaryReads)], [true]);
  assert.match(text(), /\$48\.00 a month6 members × \$8\.00 · renews Jan 5, 2027/);
});

test("a member of a paid workspace never asks for the bill", async (t) => {
  const { state } = await render(t, { workspace: { ...PRO, role: "member" } });
  assert.deepEqual([...new Set(state.summaryReads)], [false]);
});

test("a member of a paid workspace reads the plan and who manages it", async (t) => {
  const { buttons, text } = await render(t, {
    workspace: { ...PRO, plan: "business", role: "member" },
  });

  assert.match(text(), /Everyone in Acme has Business\./);
  assert.match(text(), /Maya Rao manages Acme's billing\./);
  assert.deepEqual(
    buttons().filter((label) => ["Change plan", "Manage billing", "Upgrade"].includes(label)),
    []
  );
});

test("a failed payment keeps the plan and offers the owner Update payment", async (t) => {
  const { state, click, text } = await render(t, {
    workspace: { ...PRO, status: "past_due" },
  });

  assert.match(text(), /Payment failed/);
  assert.match(text(), /Update the payment to keep Pro for everyone in Acme\./);
  await click("Update payment");
  assert.deepEqual(state.portals, [["w1", 7]]);
});

test("a personal Pro on the user's own workspace is billed to them, managed as today", async (t) => {
  const own = { ...FREE, is_default: true, member_count: 1 };
  const stripe = await render(t, {
    workspace: own,
    usage: {
      ...USAGE,
      plan: "pro",
      isSubscribed: true,
      isPersonallySubscribed: true,
      workspaceScope: { workspaceId: "w1", plan: "pro", source: "personal" },
    },
  });
  assert.match(stripe.text(), /ProUnlimited cloud dictation/);
  assert.match(stripe.text(), /Billed to you/);
  assert.doesNotMatch(stripe.text(), /Everyone in/);
  await stripe.click("Manage billing");
  assert.equal(stripe.state.personalPortals, 1);
});

test("a trial with no card shows its days left and the plans to keep it, never the portal", async (t) => {
  const { state, buttons, click, text } = await render(t, {
    workspace: { ...FREE, is_default: true, member_count: 1 },
    usage: {
      ...USAGE,
      plan: "pro",
      isSubscribed: true,
      isPersonallySubscribed: true,
      isTrial: true,
      trialDaysLeft: 5,
      workspaceScope: { workspaceId: "w1", plan: "pro", source: "personal" },
    },
  });

  assert.match(text(), /ProUnlimited cloud dictation/);
  assert.match(text(), /Trial · 5 days left/);
  assert.doesNotMatch(text(), /Billed to you/);
  assert.ok(!buttons().includes("Manage billing"));
  assert.match(text(), /For Acme: \$6\.67 a month/);
  await click("Upgrade");
  assert.deepEqual(state.upgrades, ["plansBilling"]);
  assert.equal(state.personalPortals, 0);
});

test("a store Pro is managed in the store, never the portal", async (t) => {
  const { state, click, text } = await render(t, {
    workspace: { ...FREE, is_default: true },
    usage: {
      ...USAGE,
      plan: "pro",
      isSubscribed: true,
      storeBilling: { store: "app_store", status: "active" },
      workspaceScope: { workspaceId: "w1", plan: "pro", source: "store" },
    },
  });

  assert.match(text(), /Billed to you through the App Store/);
  await click("Manage in App Store");
  assert.equal(state.opened.length, 1);
  assert.deepEqual(state.portals, []);
});

// Usage main read in the workspace just left, while it reads this one's.
const ELSEWHERE = {
  ...USAGE,
  isRefreshing: true,
  workspaceScope: { workspaceId: "other", plan: "pro", source: "workspace" },
};

test("the user's own workspace waits for its own usage, since it may carry a personal plan", async (t) => {
  const { text } = await render(t, { workspace: { ...FREE, is_default: true }, usage: ELSEWHERE });
  assert.doesNotMatch(text(), /Free|Pro/);
});

test("another workspace shows its own plan while only the meters wait", async (t) => {
  const { text } = await render(t, { workspace: FREE, usage: ELSEWHERE });
  assert.match(text(), /FreeLocal dictation, free forever/);
  assert.doesNotMatch(text(), /words/);
});

test("usage that settled for another workspace says the plan is unavailable, with Retry", async (t) => {
  const { buttons, text } = await render(t, {
    workspace: { ...FREE, is_default: true },
    usage: { ...ELSEWHERE, isRefreshing: false },
  });
  assert.match(text(), /Plan unavailable/);
  assert.ok(buttons().includes("Retry"));
});
