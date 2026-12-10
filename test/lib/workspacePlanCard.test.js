const test = require("node:test");
const assert = require("node:assert/strict");
const {
  askOwnerAction,
  billsPerMember,
  usesWorkspacePlanCard,
  workspacePlanCard,
} = require("../../src/lib/workspacePlanCard.ts");

// Roles read through the API's capability table (owner: billing and upgrades; admin: upgrades).
const workspace = (overrides = {}) => ({
  id: "w1",
  name: "Acme",
  plan: "free",
  status: "active",
  billing_model: "seats",
  role: "owner",
  stripe_subscription_id: null,
  current_period_end: null,
  cancel_at_period_end: false,
  member_count: 6,
  is_default: false,
  billing_manager: "Maya Rao",
  billing_manager_email: "maya@acme.co",
  ...overrides,
});

const PRO = {
  plan: "pro",
  billing_model: "members",
  stripe_subscription_id: "sub_1",
  current_period_end: "2027-01-05T00:00:00.000Z",
};

const usage = (overrides = {}) => ({
  isOverLimit: false,
  isPersonallySubscribed: false,
  isTrial: false,
  plan: "free",
  storeBilling: null,
  trialDaysLeft: null,
  workspaceScope: { workspaceId: "w1", plan: "free", source: "none" },
  ...overrides,
});

const SUMMARY = {
  interval: "annual",
  unit_amount: 8000,
  quantity: 3,
  next_invoice: { date: "2027-12-05T00:00:00.000Z", amount: 24000, currency: "usd" },
};

test("the new card shows Free and per-member plans; paid seats and older APIs keep today's card", () => {
  assert.equal(usesWorkspacePlanCard({ billing_model: "members", plan: "pro" }), true);
  assert.equal(usesWorkspacePlanCard({ billing_model: "seats", plan: "free" }), true);
  assert.equal(usesWorkspacePlanCard({ billing_model: "seats", plan: "business" }), false);
  assert.equal(usesWorkspacePlanCard({ billing_model: "seats", plan: "enterprise" }), false);
  assert.equal(usesWorkspacePlanCard({ plan: "free" }), false);
  assert.equal(usesWorkspacePlanCard({ plan: "business" }), false);
});

test("an owner of a Free workspace gets one Upgrade and the plans, with no price line", () => {
  const card = workspacePlanCard({ workspace: workspace(), usage: usage() });
  assert.deepEqual(card, {
    tier: "free",
    payer: { kind: "workspace" },
    yourPlan: null,
    members: 6,
    bill: null,
    renews: null,
    manager: null,
    actions: [{ kind: "upgrade" }],
    banner: null,
    showPlans: true,
  });
});

test("an admin upgrades a Free workspace too", () => {
  const card = workspacePlanCard({ workspace: workspace({ role: "admin" }), usage: usage() });
  assert.deepEqual(card.actions, [{ kind: "upgrade" }]);
  assert.equal(card.showPlans, true);
  assert.equal(card.manager, null);
});

test("a member of a Free workspace asks whoever manages billing, and sees no plans", () => {
  const card = workspacePlanCard({ workspace: workspace({ role: "member" }), usage: usage() });
  assert.deepEqual(card.actions, [{ kind: "askOwner", owner: "Maya Rao", email: "maya@acme.co" }]);
  assert.equal(card.manager, "Maya Rao");
  assert.equal(card.showPlans, false);

  // No address to write to: they only learn who manages it.
  const unaddressed = workspacePlanCard({
    workspace: workspace({ role: "member", billing_manager_email: null }),
    usage: usage(),
  });
  assert.deepEqual(unaddressed.actions, []);
  assert.equal(unaddressed.manager, "Maya Rao");
});

test("at the weekly limit the banner holds the one Upgrade, or the Ask", () => {
  const owner = workspacePlanCard({ workspace: workspace(), usage: usage({ isOverLimit: true }) });
  assert.deepEqual(owner.banner, { kind: "weeklyLimit", action: { kind: "upgrade" } });
  assert.deepEqual(owner.actions, []);

  const member = workspacePlanCard({
    workspace: workspace({ role: "member" }),
    usage: usage({ isOverLimit: true }),
  });
  assert.deepEqual(member.banner, {
    kind: "weeklyLimit",
    action: { kind: "askOwner", owner: "Maya Rao", email: "maya@acme.co" },
  });
  assert.deepEqual(member.actions, []);
});

test("an owner of a Pro workspace sees the bill, Change plan and Manage billing", () => {
  const card = workspacePlanCard({ workspace: workspace(PRO), usage: usage(), summary: SUMMARY });
  assert.equal(card.tier, "pro");
  assert.deepEqual(card.bill, {
    amount: 24000,
    currency: "usd",
    interval: "annual",
    count: 3,
    unitAmount: 8000,
  });
  assert.equal(card.renews, "2027-12-05T00:00:00.000Z");
  assert.deepEqual(card.actions, [{ kind: "changePlan" }, { kind: "manageBilling" }]);
  assert.equal(card.banner, null);
  assert.equal(card.showPlans, false);
});

test("an admin changes the plan but not the billing, and reads the bill without the summary", () => {
  const card = workspacePlanCard({ workspace: workspace({ ...PRO, role: "admin" }), usage: null });
  assert.deepEqual(card.actions, [{ kind: "changePlan" }]);
  assert.equal(card.bill, null);
  assert.equal(card.members, 6);
  assert.equal(card.renews, "2027-01-05T00:00:00.000Z");
  assert.equal(card.manager, null);
});

test("a member of a paid workspace reads the plan and who manages it, with nothing to buy", () => {
  const card = workspacePlanCard({
    workspace: workspace({ ...PRO, plan: "business", role: "member" }),
    usage: usage(),
  });
  assert.equal(card.tier, "business");
  assert.deepEqual(card.actions, []);
  assert.equal(card.bill, null);
  assert.equal(card.renews, null);
  assert.equal(card.manager, "Maya Rao");
});

test("a summary that can't say the bill leaves the members and the date", () => {
  for (const summary of [
    { ...SUMMARY, quantity: null },
    { ...SUMMARY, unit_amount: null },
    { ...SUMMARY, interval: null },
    { ...SUMMARY, next_invoice: null },
    { ...SUMMARY, next_invoice: { ...SUMMARY.next_invoice, currency: "dollars" } },
  ]) {
    const card = workspacePlanCard({ workspace: workspace(PRO), usage: usage(), summary });
    assert.equal(card.bill, null, JSON.stringify(summary));
  }
});

test("a failed payment keeps the plan; only the owner gets Update payment", () => {
  const owner = workspacePlanCard({
    workspace: workspace({ ...PRO, status: "past_due" }),
    usage: usage(),
  });
  assert.equal(owner.tier, "pro");
  assert.deepEqual(owner.banner, { kind: "paymentFailed", action: { kind: "updatePayment" } });

  const admin = workspacePlanCard({
    workspace: workspace({ ...PRO, status: "past_due", role: "admin" }),
    usage: usage(),
  });
  assert.equal(admin.tier, "pro");
  assert.deepEqual(admin.banner, { kind: "paymentFailed", action: null });
});

test("a plan set to end names the date, offers the owner Keep, and states no bill", () => {
  const card = workspacePlanCard({
    workspace: workspace({ ...PRO, cancel_at_period_end: true }),
    usage: usage(),
    summary: SUMMARY,
  });
  assert.deepEqual(card.banner, {
    kind: "ending",
    date: "2027-01-05T00:00:00.000Z",
    action: { kind: "keepPlan" },
  });
  assert.equal(card.bill, null);
  assert.equal(card.renews, null);
});

test("a plan billed per member that ended is Free again, and can be bought again", () => {
  // The API clears the subscription when Stripe deletes it.
  for (const status of ["canceled", "incomplete_expired"]) {
    const card = workspacePlanCard({
      workspace: workspace({ ...PRO, status, stripe_subscription_id: null }),
      usage: usage(),
    });
    assert.equal(card.tier, "free", status);
    assert.deepEqual(card.actions, [{ kind: "upgrade" }], status);
    assert.equal(card.showPlans, true, status);
  }
});

test("a plan billed per member that Stripe still holds unpaid is settled in the portal", () => {
  const unpaid = { ...PRO, status: "unpaid" };
  const owner = workspacePlanCard({ workspace: workspace(unpaid), usage: usage() });
  assert.equal(owner.tier, "free");
  assert.deepEqual(owner.actions, [{ kind: "manageBilling" }]);
  assert.equal(owner.showPlans, false);

  // An admin can't settle it, and a new checkout would be refused: they see who can.
  const admin = workspacePlanCard({
    workspace: workspace({ ...unpaid, role: "admin" }),
    usage: usage(),
  });
  assert.deepEqual(admin.actions, []);
  assert.equal(admin.manager, "Maya Rao");
  assert.equal(admin.showPlans, false);
});

test("a personal Pro on the user's own workspace shows as billed to them, managed as today", () => {
  const own = workspace({ is_default: true });
  const stripe = workspacePlanCard({
    workspace: own,
    usage: usage({
      plan: "pro",
      isPersonallySubscribed: true,
      workspaceScope: { workspaceId: "w1", plan: "pro", source: "personal" },
    }),
  });
  assert.deepEqual(stripe, {
    tier: "pro",
    payer: { kind: "personal" },
    yourPlan: null,
    members: 6,
    bill: null,
    renews: null,
    manager: null,
    actions: [{ kind: "managePersonalBilling" }],
    banner: null,
    showPlans: false,
  });

  const store = workspacePlanCard({
    workspace: own,
    usage: usage({
      plan: "pro",
      storeBilling: { store: "app_store", status: "active" },
      workspaceScope: { workspaceId: "w1", plan: "pro", source: "store" },
    }),
  });
  assert.deepEqual(store.payer, { kind: "store", store: "app_store" });
  assert.deepEqual(store.actions, [{ kind: "manageInStore", store: "app_store" }]);

  // Another workspace stays Free for everyone; the person's own plan still covers them there.
  const other = workspacePlanCard({
    workspace: workspace(),
    usage: usage({ plan: "pro", isPersonallySubscribed: true, workspaceScope: null }),
  });
  assert.equal(other.tier, "free");
  assert.deepEqual(other.yourPlan, { tier: "pro", via: "own" });
});

test("in another Free workspace the person's own plan is named and managed beside the workspace's actions", () => {
  const owner = workspacePlanCard({
    workspace: workspace(),
    usage: usage({ plan: "business", isPersonallySubscribed: true }),
  });
  assert.deepEqual(owner.yourPlan, { tier: "business", via: "own" });
  assert.deepEqual(owner.actions, [{ kind: "upgrade" }, { kind: "managePersonalBilling" }]);

  const member = workspacePlanCard({
    workspace: workspace({ role: "member" }),
    usage: usage({ plan: "pro", storeBilling: { store: "play_store", status: "active" } }),
  });
  assert.deepEqual(member.yourPlan, { tier: "pro", via: "own" });
  assert.deepEqual(member.actions, [
    { kind: "askOwner", owner: "Maya Rao", email: "maya@acme.co" },
    { kind: "manageInStore", store: "play_store" },
  ]);
});

test("a trial with no card has nothing in the portal: its workspace offers the plans instead", () => {
  const trial = { plan: "pro", isPersonallySubscribed: true, isTrial: true, trialDaysLeft: 5 };
  const own = workspacePlanCard({
    workspace: workspace({ is_default: true, member_count: 1 }),
    usage: usage({
      ...trial,
      workspaceScope: { workspaceId: "w1", plan: "pro", source: "personal" },
    }),
  });
  assert.equal(own.tier, "pro");
  assert.deepEqual(own.payer, { kind: "trial", daysLeft: 5 });
  assert.deepEqual(own.actions, [{ kind: "upgrade" }]);
  assert.equal(own.showPlans, true);

  // In another Free workspace the trial is named, with only the workspace's own action.
  const other = workspacePlanCard({ workspace: workspace(), usage: usage(trial) });
  assert.deepEqual(other.yourPlan, { tier: "pro", via: "own" });
  assert.deepEqual(other.actions, [{ kind: "upgrade" }]);
});

test("a Free workspace names the best plan another workspace gives the person", () => {
  const card = workspacePlanCard({
    workspace: workspace(),
    usage: usage(),
    coveredBy: [
      { name: "Initech", plan: "pro" },
      { name: "Globex", plan: "business" },
      { name: "Hooli", plan: "free" },
    ],
  });
  assert.deepEqual(card.yourPlan, { tier: "business", via: "workspace", workspace: "Globex" });
  assert.deepEqual(card.actions, [{ kind: "upgrade" }]);

  // A paid workspace's own plan is what everyone has, so nothing else is named.
  const paid = workspacePlanCard({
    workspace: workspace(PRO),
    usage: usage(),
    coveredBy: [{ name: "Globex", plan: "business" }],
  });
  assert.equal(paid.yourPlan, null);
});

test("an API without the workspace scope reads the personal plan from today's usage", () => {
  const card = workspacePlanCard({
    workspace: workspace({ is_default: true }),
    usage: usage({ plan: "business", isPersonallySubscribed: true, workspaceScope: null }),
  });
  assert.equal(card.tier, "business");
  assert.deepEqual(card.payer, { kind: "personal" });
});

test("the user's own Free workspace waits for usage, since it may carry a personal plan", () => {
  assert.equal(
    workspacePlanCard({ workspace: workspace({ is_default: true }), usage: null }),
    null
  );
  assert.equal(workspacePlanCard({ workspace: workspace(), usage: null }).tier, "free");
  assert.equal(
    workspacePlanCard({
      workspace: workspace({ ...PRO, is_default: true }),
      usage: null,
    }).tier,
    "pro"
  );
});

test("only a paid plan billed per member adds joiners to the bill", () => {
  assert.equal(billsPerMember({ billing_model: "members", plan: "pro", status: "active" }), true);
  assert.equal(billsPerMember({ billing_model: "members", plan: "pro", status: "past_due" }), true);
  assert.equal(
    billsPerMember({ billing_model: "members", plan: "pro", status: "canceled" }),
    false
  );
  assert.equal(billsPerMember({ billing_model: "members", plan: "free", status: "active" }), false);
  assert.equal(
    billsPerMember({ billing_model: "seats", plan: "business", status: "active" }),
    false
  );
  assert.equal(billsPerMember({ plan: "business", status: "active" }), false);
});

test("asking falls back to the address when the list names nobody", () => {
  assert.deepEqual(askOwnerAction({ billing_manager: null, billing_manager_email: "a@b.co" }), {
    kind: "askOwner",
    owner: "a@b.co",
    email: "a@b.co",
  });
  assert.equal(askOwnerAction({ billing_manager: "Maya", billing_manager_email: " " }), null);
});
