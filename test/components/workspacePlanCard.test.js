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
    checkouts: [],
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
      "/lib/auth": `export const openAdminConsole = async () => {
        globalThis.__planCardTest.consoleOpens = (globalThis.__planCardTest.consoleOpens ?? 0) + 1;
      };`,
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
        billingCheckout: async (...args) => {
          globalThis.__planCardTest.checkouts.push(args);
          return "https://checkout.stripe.test/session";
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
  const actionButtons = (scope = container) => [
    ...scope.querySelectorAll('button:not([role="switch"])'),
  ];
  const buttons = (scope = container) => actionButtons(scope).map((b) => b.textContent.trim());
  const button = (name, scope = container) =>
    actionButtons(scope).find((b) => b.textContent.trim() === name);
  const card = (plan) => container.querySelector(`[data-plan="${plan}"]`);
  const click = (name, scope = container) =>
    React.act(async () => {
      const element = button(name, scope);
      assert.ok(element, `no ${name} button`);
      element.click();
    });
  return { state, container, card, buttons, click, text: () => container.textContent };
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

test("a Free workspace's owner sees Usage at top and all four plans with per-plan annual toggles", async (t) => {
  const { state, card, click, text } = await render(t, { workspace: FREE });

  // A Free workspace has no bill to read, and no separate Current Plan section.
  assert.deepEqual([...new Set(state.summaryReads)], [false]);
  assert.doesNotMatch(text(), /Current Plan/);
  assert.ok(text().indexOf("Usage") < text().indexOf("Plans"), "Usage renders above Plans");
  assert.match(text(), /1,240 \/ 2,000 words/);
  assert.match(text(), /2 \/ 5 hours/);

  // Free is marked Current plan; Pro, Business, and Enterprise sit alongside it.
  assert.equal(card("free").getAttribute("data-current"), "true");
  assert.match(card("free").textContent, /Current plan/);
  assert.match(card("free").textContent, /\$0\/ mo/);
  assert.match(card("pro").textContent, /\$6\.67\/ member \/ mo/);
  assert.match(card("pro").textContent, /Saving 17% with annual/);
  assert.match(card("pro").textContent, /For Acme: \$40\.00 a month/);
  assert.match(card("business").textContent, /\$13\.33\/ member \/ mo/);
  assert.match(card("business").textContent, /Saving 17% with annual/);
  assert.match(card("business").textContent, /For Acme: \$80\.00 a month/);
  assert.match(card("enterprise").textContent, /From \$24/);

  // Toggling Pro's Annual switch off updates Pro to monthly while Business stays annual.
  await React.act(async () => card("pro").querySelector('[role="switch"]').click());
  assert.match(card("pro").textContent, /\$8\/ member \/ mo/);
  assert.match(card("pro").textContent, /For Acme: \$48\.00 a month/);
  assert.match(card("business").textContent, /\$13\.33\/ member \/ mo/);

  await click("Upgrade to Pro", card("pro"));
  await click("Upgrade to Business", card("business"));
  await click("Contact Sales", card("enterprise"));
  assert.deepEqual(state.checkouts, [
    ["w1", "monthly", { tier: "pro", billing: "members" }],
    ["w1", "annual", { tier: "business", billing: "members" }],
  ]);
  assert.deepEqual(state.opened, [
    "https://checkout.stripe.test/session",
    "https://checkout.stripe.test/session",
    "https://openwhispr.com/contact-sales",
  ]);
});

test("someone with their own Pro sees it covers them in another Free workspace", async (t) => {
  const { state, card, click, text } = await render(t, {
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

  assert.equal(card("free").getAttribute("data-current"), "true");
  assert.match(text(), /You have Pro on your own plan\./);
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

for (const role of ["member", "admin"]) {
  test(`a ${role} of a Free workspace sees Usage and Current Plan with Ask owner, never the pricing grid`, async (t) => {
    const { state, card, click, text } = await render(t, {
      workspace: { ...FREE, role },
    });

    assert.equal(card("free"), null);
    assert.equal(card("pro"), null);
    assert.equal(card("business"), null);
    assert.equal(card("enterprise"), null);
    assert.match(text(), /Current Plan/);
    assert.match(text(), /Maya Rao manages Acme's billing\./);
    assert.doesNotMatch(text(), /Upgrade to Pro|Upgrade to Business|Contact Sales|per member/);

    await click("Ask Maya Rao");
    assert.equal(state.opened.length, 1);
    assert.match(state.opened[0], /^mailto:maya@acme\.co\?subject=Upgrade%20Acme%3F/);
  });
}

test("at the weekly limit the banner holds Upgrade alongside the plan cards", async (t) => {
  const { state, buttons, click, text } = await render(t, {
    workspace: FREE,
    usage: { ...USAGE, isOverLimit: true, wordsUsed: 2000, wordsRemaining: 0 },
  });

  assert.match(text(), /You've used this week's free words/);
  assert.match(text(), /Upgrade for unlimited cloud dictation now\./);
  assert.deepEqual(
    buttons().filter((label) => label === "Upgrade"),
    ["Upgrade"]
  );
  await click("Upgrade");
  assert.deepEqual(state.upgrades, ["plansBilling"]);
});

test("an owner of a Pro workspace can downgrade to Free, manage Pro, or upgrade to Business", async (t) => {
  const { state, card, click, text } = await render(t, {
    workspace: PRO,
    usage: { ...USAGE, plan: "pro", isSubscribed: true },
    summary: {
      interval: "annual",
      unit_amount: 8000,
      quantity: 3,
      next_invoice: { date: "2027-12-05T12:00:00.000Z", amount: 24000, currency: "usd" },
    },
  });

  assert.equal(card("pro").getAttribute("data-current"), "true");
  assert.match(card("pro").textContent, /Current plan/);
  assert.match(text(), /Everyone in Acme has Pro\./);
  assert.match(text(), /\$240\.00 a year3 members × \$80\.00 · renews Dec 5, 2027/);
  assert.match(text(), /Cloud dictationUnlimited/);

  await click("Manage billing", card("pro"));
  await click("Downgrade", card("free"));
  assert.deepEqual(state.portals, [
    ["w1", 7],
    ["w1", 7],
  ]);

  await click("Upgrade to Business", card("business"));
  assert.deepEqual(state.planChanges, ["pro"]);
});

test("an owner of a Business workspace can downgrade to Pro or Free and manage Business", async (t) => {
  const { state, card, click } = await render(t, {
    workspace: { ...PRO, plan: "business" },
    usage: { ...USAGE, plan: "business", isSubscribed: true },
  });

  assert.equal(card("business").getAttribute("data-current"), "true");
  await click("Downgrade", card("pro"));
  assert.deepEqual(state.planChanges, ["business"]);
  await click("Downgrade", card("free"));
  assert.deepEqual(state.portals, [["w1", 7]]);
});

test("an admin of a paid workspace sees Current Plan and the bill, without pricing options or Manage billing", async (t) => {
  const { state, card, buttons, text } = await render(t, {
    workspace: { ...PRO, role: "admin" },
    summary: {
      interval: "monthly",
      unit_amount: 800,
      quantity: 6,
      next_invoice: { date: "2027-01-05T12:00:00.000Z", amount: 4800, currency: "usd" },
    },
  });

  assert.deepEqual([...new Set(state.summaryReads)], [true]);
  assert.equal(card("pro"), null);
  assert.equal(card("business"), null);
  assert.match(text(), /Current Plan/);
  assert.match(text(), /Managed account/);
  assert.match(text(), /\$48\.00 a month6 members × \$8\.00 · renews Jan 5, 2027/);
  assert.deepEqual(
    buttons().filter((label) =>
      [
        "Manage billing",
        "Upgrade to Pro",
        "Upgrade to Business",
        "Downgrade",
        "Contact Sales",
      ].includes(label)
    ),
    []
  );
});

test("a member of a paid workspace never asks for the bill", async (t) => {
  const { state } = await render(t, { workspace: { ...PRO, role: "member" } });
  assert.deepEqual([...new Set(state.summaryReads)], [false]);
});

test("a member of a paid workspace sees Current Plan and who manages it, with no pricing options", async (t) => {
  const { card, buttons, text } = await render(t, {
    workspace: { ...PRO, plan: "business", role: "member" },
  });

  assert.equal(card("business"), null);
  assert.match(text(), /Current Plan/);
  assert.match(text(), /Managed account/);
  assert.match(text(), /Everyone in Acme has Business\./);
  assert.match(text(), /Maya Rao manages Acme's billing\./);
  assert.deepEqual(
    buttons().filter((label) =>
      [
        "Manage billing",
        "Upgrade to Pro",
        "Upgrade to Business",
        "Downgrade",
        "Contact Sales",
      ].includes(label)
    ),
    []
  );
});

test("Enterprise owner sees only Enterprise Current Plan with Manage billing and Open console, without Usage or pricing options", async (t) => {
  const owner = await render(t, {
    workspace: { ...PRO, plan: "enterprise" },
    usage: { ...USAGE, plan: "enterprise", isSubscribed: true, limit: -1, wordsRemaining: -1 },
  });
  assert.equal(owner.card("free"), null);
  assert.equal(owner.card("pro"), null);
  assert.equal(owner.card("business"), null);
  assert.equal(owner.card("enterprise"), null);
  assert.doesNotMatch(owner.text(), /Usage/);
  assert.match(owner.text(), /Current Plan/);
  assert.match(owner.text(), /Everyone in Acme has Enterprise\./);
  await owner.click("Manage billing");
  await owner.click("Open console");
  assert.deepEqual(owner.state.portals, [["w1", 7]]);
  assert.equal(owner.state.consoleOpens, 1);
});

test("Enterprise member sees only Enterprise Current Plan with Managed badge, without Usage or pricing options", async (t) => {
  const member = await render(t, {
    workspace: { ...PRO, plan: "enterprise", role: "member" },
    usage: { ...USAGE, plan: "enterprise", isSubscribed: true, limit: -1, wordsRemaining: -1 },
  });
  assert.doesNotMatch(member.text(), /Usage/);
  assert.equal(member.card("pro"), null);
  assert.match(member.text(), /Managed account/);
  assert.match(member.text(), /Everyone in Acme has Enterprise\./);
  assert.match(member.text(), /Maya Rao manages Acme's billing\./);
  assert.deepEqual(member.buttons(), []);
});

test("a failed payment keeps the plan and offers the owner Update payment", async (t) => {
  const { state, card, click, text } = await render(t, {
    workspace: { ...PRO, status: "past_due" },
  });

  assert.match(card("pro").textContent, /Past due/);
  assert.match(text(), /Payment failed/);
  assert.match(text(), /Update the payment to keep Pro for everyone in Acme\./);
  await click("Update payment");
  assert.deepEqual(state.portals, [["w1", 7]]);
});

test("a personal Pro on the user's own workspace is billed to them and supports downgrading", async (t) => {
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
  assert.equal(stripe.card("pro").getAttribute("data-current"), "true");
  assert.match(stripe.text(), /Billed to you/);
  assert.doesNotMatch(stripe.text(), /Everyone in/);
  await stripe.click("Manage billing", stripe.card("pro"));
  await stripe.click("Downgrade", stripe.card("free"));
  assert.equal(stripe.state.personalPortals, 2);
});

test("a trial with no card shows its days left on Pro and offers checkout, never the portal", async (t) => {
  const { state, card, buttons, click, text } = await render(t, {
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

  assert.equal(card("pro").getAttribute("data-current"), "true");
  assert.match(card("pro").textContent, /Trial · 5 days left/);
  assert.doesNotMatch(text(), /Billed to you/);
  assert.ok(!buttons().includes("Manage billing"));
  await click("Upgrade to Pro", card("pro"));
  assert.deepEqual(state.checkouts, [["w1", "annual", { tier: "pro", billing: "members" }]]);
  assert.equal(state.personalPortals, 0);
});

test("a store Pro is managed in the store, never the portal", async (t) => {
  const { state, card, click, text } = await render(t, {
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
  await click("Manage in App Store", card("pro"));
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
  const { card, text } = await render(t, { workspace: FREE, usage: ELSEWHERE });
  assert.equal(card("free").getAttribute("data-current"), "true");
  assert.doesNotMatch(text(), /1,240 \/ 2,000 words/);
});

test("usage that settled for another workspace says the plan is unavailable, with Retry", async (t) => {
  const { buttons, text } = await render(t, {
    workspace: { ...FREE, is_default: true },
    usage: { ...ELSEWHERE, isRefreshing: false },
  });
  assert.match(text(), /Plan unavailable/);
  assert.ok(buttons().includes("Retry"));
});
