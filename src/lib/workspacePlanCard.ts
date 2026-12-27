import type { UseUsageResult } from "../hooks/useUsage";
import type { WorkspaceBillingSummary } from "../services/BillingSummaryService";
import type { Workspace } from "../types/electron";
import { workspaceCan } from "./capabilities";
import { isCardlessTrial } from "./personalPlanState";
import type { ProviderStore } from "./usageStore";

const PAID_PLANS = new Set(["pro", "business", "enterprise"]);
// A workspace billed per member keeps its plan while Stripe retries a failed payment.
const MEMBERS_ENTITLED = new Set(["active", "trialing", "past_due"]);
const CURRENCY = /^[a-z]{3}$/i;

export type PlanCardTier = "free" | "pro" | "business" | "enterprise";

export type PlanCardAction =
  | { kind: "upgrade" }
  | { kind: "askOwner"; owner: string; email: string }
  | { kind: "changePlan" }
  | { kind: "manageBilling" }
  | { kind: "updatePayment" }
  | { kind: "keepPlan" }
  | { kind: "managePersonalBilling" }
  | { kind: "manageInStore"; store: ProviderStore };

/** The one Upgrade or Ask, or the way to fix a failed payment or keep an ending plan. */
export type PlanCardBanner =
  | { kind: "weeklyLimit"; action: PlanCardAction | null }
  | { kind: "paymentFailed"; action: PlanCardAction | null }
  | { kind: "ending"; date: string | null; action: PlanCardAction | null };

/** What the workspace pays: every member at the subscription's unit price. */
export interface PlanCardBill {
  amount: number;
  currency: string;
  interval: "monthly" | "annual";
  count: number;
  unitAmount: number;
}

/**
 * Who pays for the plan: the workspace, or the person's own plan from before (Stripe or a store).
 * A trial with no card has nobody paying yet, so nothing to manage until a plan is bought.
 */
export type PlanCardPayer =
  | { kind: "workspace" }
  | { kind: "personal" }
  | { kind: "store"; store: ProviderStore | null }
  | { kind: "trial"; daysLeft: number | null };

type PaidTier = Exclude<PlanCardTier, "free">;

/**
 * A plan that covers the person in a Free workspace: their own (Stripe or a store), or another
 * workspace's. Limits follow the best plan a person has anywhere.
 */
export type PlanCardYourPlan =
  { tier: PaidTier; via: "own" } | { tier: PaidTier; via: "workspace"; workspace: string };

export interface WorkspacePlanCard {
  tier: PlanCardTier;
  payer: PlanCardPayer;
  yourPlan: PlanCardYourPlan | null;
  members: number | null;
  /** For owners and admins: the bill, or `null` when the summary can't say it. */
  bill: PlanCardBill | null;
  /** The next bill's date, beside the bill. */
  renews: string | null;
  /** For those who can't upgrade: who manages the billing. */
  manager: string | null;
  actions: PlanCardAction[];
  banner: PlanCardBanner | null;
  /** Pro and Business priced for the workspace, for those who can buy one. */
  showPlans: boolean;
}

/** The scoped `/api/usage` answer for this workspace; `null` until there is one. */
export type PlanCardUsage = Pick<
  UseUsageResult,
  | "isOverLimit"
  | "isPersonallySubscribed"
  | "isTrial"
  | "plan"
  | "storeBilling"
  | "trialDaysLeft"
  | "workspaceScope"
>;

/**
 * A Free workspace, or one billed per member, shows the workspace's one plan. A paid workspace
 * that bought seats keeps WorkspaceBillingCard, and so does every workspace from an API that
 * predates `billing_model`.
 */
export function usesWorkspacePlanCard(
  workspace: Pick<Workspace, "billing_model" | "plan">
): boolean {
  return (
    workspace.billing_model === "members" ||
    (workspace.billing_model === "seats" && !PAID_PLANS.has(workspace.plan))
  );
}

/** The plan everyone in the workspace has: a lapsed or seats one leaves them on Free. */
function workspaceTier(
  workspace: Pick<Workspace, "billing_model" | "plan" | "status">
): PlanCardTier {
  return workspace.billing_model === "members" &&
    PAID_PLANS.has(workspace.plan) &&
    MEMBERS_ENTITLED.has(workspace.status)
    ? (workspace.plan as PlanCardTier)
    : "free";
}

/** A paid plan billed per member: everyone who joins is added to the bill. */
export function billsPerMember(
  workspace: Pick<Workspace, "billing_model" | "plan" | "status">
): boolean {
  return workspaceTier(workspace) !== "free";
}

/**
 * A plan the person bought before one plan per workspace (personal Stripe, or the App Store or
 * Google Play), which the API counts in their own workspace. `undefined` while the usage that
 * says so hasn't been read for this workspace.
 */
function personalPayer(
  workspace: Workspace,
  usage: PlanCardUsage | null
): { tier: PlanCardTier; payer: PlanCardPayer } | null | undefined {
  if (!workspace.is_default) return null;
  if (!usage) return undefined;
  const scope = usage.workspaceScope;
  // An API that predates the scope names the account's own plan, as before.
  const source =
    scope?.source ??
    (usage.storeBilling ? "store" : usage.isPersonallySubscribed ? "personal" : "none");
  const tier: PlanCardTier = (scope?.plan ?? usage.plan) === "business" ? "business" : "pro";
  if (source === "store") {
    return { tier, payer: { kind: "store", store: usage.storeBilling?.store ?? null } };
  }
  if (source !== "personal") return null;
  return isCardlessTrial(usage)
    ? { tier, payer: { kind: "trial", daysLeft: usage.trialDaysLeft } }
    : { tier, payer: { kind: "personal" } };
}

/** Where a plan the person holds themselves is managed; a trial with no card is only bought. */
function personalActions(payer: PlanCardPayer, canUpgrade: boolean): PlanCardAction[] {
  switch (payer.kind) {
    case "personal":
      return [{ kind: "managePersonalBilling" }];
    case "store":
      return payer.store ? [{ kind: "manageInStore", store: payer.store }] : [];
    case "trial":
      return canUpgrade ? [{ kind: "upgrade" }] : [];
    default:
      return [];
  }
}

/** The person's own plan, with the way to manage it, wherever they are. */
function ownPlan(
  usage: PlanCardUsage | null
): { tier: PaidTier; action: PlanCardAction | null } | null {
  if (!usage || !(usage.isPersonallySubscribed || usage.storeBilling)) return null;
  const tier: PaidTier = usage.plan === "business" ? "business" : "pro";
  if (!usage.storeBilling) {
    // A trial with no card has nothing in the billing portal.
    return { tier, action: isCardlessTrial(usage) ? null : { kind: "managePersonalBilling" } };
  }
  const { store } = usage.storeBilling;
  return { tier, action: store ? { kind: "manageInStore", store } : null };
}

const TIER_RANK: Record<PaidTier, number> = { pro: 1, business: 2, enterprise: 3 };

/** The best plan among other workspaces that cover the person. */
function teamPlan(
  coveredBy: ReadonlyArray<Pick<Workspace, "name" | "plan">>
): Extract<PlanCardYourPlan, { via: "workspace" }> | null {
  let best: Extract<PlanCardYourPlan, { via: "workspace" }> | null = null;
  for (const { name, plan } of coveredBy) {
    if (!PAID_PLANS.has(plan)) continue;
    const tier = plan as PaidTier;
    if (!best || TIER_RANK[tier] > TIER_RANK[best.tier]) {
      best = { tier, via: "workspace", workspace: name };
    }
  }
  return best;
}

/** Someone who can't upgrade asks whoever manages the billing, when the list names their address. */
export function askOwnerAction(
  workspace: Pick<Workspace, "billing_manager" | "billing_manager_email">
): Extract<PlanCardAction, { kind: "askOwner" }> | null {
  const email = workspace.billing_manager_email?.trim();
  if (!email) return null;
  return { kind: "askOwner", owner: workspace.billing_manager?.trim() || email, email };
}

function billOf(summary: WorkspaceBillingSummary | undefined): PlanCardBill | null {
  const unitAmount = summary?.unit_amount;
  const count = summary?.quantity;
  const interval = summary?.interval;
  // The summary has no currency of its own for unit_amount: the upcoming invoice's is the
  // subscription's.
  const currency = summary?.next_invoice?.currency?.trim();
  if (
    !interval ||
    typeof unitAmount !== "number" ||
    !Number.isFinite(unitAmount) ||
    typeof count !== "number" ||
    !Number.isInteger(count) ||
    count < 1 ||
    !currency ||
    !CURRENCY.test(currency)
  ) {
    return null;
  }
  return { amount: unitAmount * count, currency, interval, count, unitAmount };
}

/**
 * What Plan & Billing shows for a workspace with one plan for everyone. `null` while the plan
 * depends on usage not read yet: only the user's own Free workspace, which may carry a personal
 * plan. `usage` must describe this workspace (or come from an API without the scope).
 * `coveredBy` lists the other workspaces whose plan covers the person.
 */
export function workspacePlanCard({
  workspace,
  usage,
  summary,
  coveredBy = [],
}: {
  workspace: Workspace;
  usage: PlanCardUsage | null;
  summary?: WorkspaceBillingSummary;
  coveredBy?: ReadonlyArray<Pick<Workspace, "name" | "plan">>;
}): WorkspacePlanCard | null {
  const canUpgrade = workspaceCan(workspace, "upgrade_workspace");
  const canManageBilling = workspaceCan(workspace, "manage_billing");
  const members = typeof workspace.member_count === "number" ? workspace.member_count : null;
  const manager = canUpgrade ? null : workspace.billing_manager?.trim() || null;
  const tier = workspaceTier(workspace);

  if (tier === "free") {
    const personal = personalPayer(workspace, usage);
    if (personal === undefined) return null;
    if (personal) {
      const { payer } = personal;
      return {
        ...personal,
        yourPlan: null,
        members,
        bill: null,
        renews: null,
        manager: null,
        actions: personalActions(payer, canUpgrade),
        banner: null,
        // A trial keeps its plan only once one is bought.
        showPlans: payer.kind === "trial" && canUpgrade,
      };
    }
    // A plan billed per member that lapsed while Stripe still holds the subscription (unpaid) is
    // settled in the billing portal: the API refuses a new checkout until it ends.
    const lapsedOnStripe =
      workspace.billing_model === "members" && Boolean(workspace.stripe_subscription_id);
    const action: PlanCardAction | null = lapsedOnStripe
      ? canManageBilling
        ? { kind: "manageBilling" }
        : null
      : canUpgrade
        ? { kind: "upgrade" }
        : askOwnerAction(workspace);
    // At the limit, the banner holds the one Upgrade (or Ask).
    const atLimit = Boolean(usage?.isOverLimit);
    const own = ownPlan(usage);
    const actions: PlanCardAction[] = action && !atLimit ? [action] : [];
    // A lapsed plan's Manage billing is the workspace's; a second one would read the same.
    if (own?.action && !lapsedOnStripe) actions.push(own.action);
    return {
      tier,
      payer: { kind: "workspace" },
      yourPlan: own ? { tier: own.tier, via: "own" } : teamPlan(coveredBy),
      members,
      bill: null,
      renews: null,
      manager:
        lapsedOnStripe && !canManageBilling ? workspace.billing_manager?.trim() || null : manager,
      actions,
      banner: atLimit ? { kind: "weeklyLimit", action } : null,
      showPlans: canUpgrade && !lapsedOnStripe,
    };
  }

  const stripe = Boolean(workspace.stripe_subscription_id);
  const pastDue = workspace.status === "past_due";
  const ending =
    !pastDue && Boolean(summary?.cancel_at_period_end ?? workspace.cancel_at_period_end);
  const actions: PlanCardAction[] = [];
  if (canUpgrade && stripe && (tier === "pro" || tier === "business")) {
    actions.push({ kind: "changePlan" });
  }
  if (canManageBilling && stripe) actions.push({ kind: "manageBilling" });
  const fix = (kind: "updatePayment" | "keepPlan"): PlanCardAction | null =>
    canManageBilling && stripe ? { kind } : null;
  const showsBill = canUpgrade && !ending;
  return {
    tier,
    payer: { kind: "workspace" },
    yourPlan: null,
    members,
    bill: showsBill ? billOf(summary) : null,
    renews: showsBill ? (summary?.next_invoice?.date ?? workspace.current_period_end) : null,
    manager,
    actions,
    banner: pastDue
      ? { kind: "paymentFailed", action: fix("updatePayment") }
      : ending
        ? { kind: "ending", date: workspace.current_period_end, action: fix("keepPlan") }
        : null,
    showPlans: false,
  };
}
