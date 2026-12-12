import { useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Building2, CreditCard, ExternalLink, Shield, User, Zap } from "../../icons";
import { useToast } from "../../ui/useToast";
import UpgradePrompt from "../../UpgradePrompt";
import {
  BillingBanner,
  BillingBlock,
  BillingBox,
  BillingRow,
  BillingSkeleton,
  PillButton,
  PlanName,
} from "./BillingUi";
import { formatBillingDate, storeManageLabelKey } from "./billingFormat";
import type { BillingTone } from "./billingTones";
import { ChangePlanDialog } from "./ChangePlanDialog";
import { CloudUsageBlock } from "./CloudUsageBlock";
import type { BillingIntervalChoice } from "./personalGridHandlers";
import {
  PlansGrid,
  type BusinessCardAction,
  type FreeCardAction,
  type ProCardAction,
} from "./PlansGrid";
import { useAskOwner } from "../../../hooks/useAskOwner";
import { useBillingPortal } from "../../../hooks/useBillingPortal";
import { useBillingSummary } from "../../../hooks/useBillingSummary";
import { useUsage } from "../../../hooks/useUsage";
import { useWorkspaceBillingRedirect } from "../../../hooks/useWorkspaceBillingRedirect";
import { workspaceCan } from "../../../lib/capabilities";
import { openAdminConsole } from "../../../lib/auth";
import { CONTACT_SALES_URL } from "../../../lib/contactSales";
import { cloudUsageRows } from "../../../lib/personalPlanState";
import { storeSubscriptionsUrl } from "../../../lib/upsell";
import { coveringWorkspaces, isEnterpriseConsoleAvailable } from "../../../lib/workspaceBilling";
import {
  askOwnerAction,
  billsPerMember,
  workspacePlanCard,
  type PlanCardAction,
  type PlanCardBanner,
  type WorkspacePlanCard as PlanCard,
} from "../../../lib/workspacePlanCard";
import { WORKSPACE_PLAN_NAMES } from "../../../lib/workspacePlanState";
import { WorkspacesService } from "../../../services/WorkspacesService";
import { useWorkspaceStore } from "../../../stores/workspaceStore";
import type { Workspace } from "../../../types/electron";
import { openExternalUrl } from "../../../utils/externalLinks";
import { formatAmount } from "../../../utils/formatAmount";

const WP = "settingsPage.billing.workspacePlan";
const WORKSPACE_COPY = "settingsPage.billing.workspace";
const TIER_ICONS = {
  free: User,
  pro: Zap,
  business: Building2,
  enterprise: Shield,
} as const;

type RedirectKind =
  | "manageBilling"
  | "updatePayment"
  | "keepPlan"
  | "downgradeFree"
  | "checkoutPro"
  | "checkoutBusiness";

interface Props {
  workspace: Workspace;
  yearly: boolean;
  onYearlyChange: (yearly: boolean) => void;
  onRefreshEntitlement?: () => Promise<void>;
}

/**
 * Plan & Billing for a workspace with one plan for everyone: usage at the top, all four plans
 * underneath with per-plan annual toggles and upgrade/downgrade actions, and active bill details.
 */
export default function WorkspacePlanCard({
  workspace,
  yearly,
  onYearlyChange,
  onRefreshEntitlement,
}: Props): ReactElement {
  const { t, i18n } = useTranslation();
  const { toast } = useToast();
  const usage = useUsage();
  const workspaces = useWorkspaceStore((s) => s.workspaces);
  const askOwner = useAskOwner();
  const personalPortal = useBillingPortal(usage);
  const canUpgrade = workspaceCan(workspace, "upgrade_workspace");
  const canManageBilling = workspaceCan(workspace, "manage_billing");
  // The bill is read for a paid plan billed per member, whose owner and admins may read it.
  const { summary, refresh: refreshSummary } = useBillingSummary(
    {
      kind: "workspace",
      workspaceId: workspace.id,
      canManageBilling: billsPerMember(workspace) && canUpgrade,
    },
    JSON.stringify([
      workspace.plan,
      workspace.status,
      workspace.stripe_subscription_id,
      workspace.current_period_end,
      workspace.cancel_at_period_end,
      workspace.member_count,
    ])
  );
  const redirect = useWorkspaceBillingRedirect<RedirectKind>(refreshSummary);
  const [dialog, setDialog] = useState<"upgrade" | "changePlan" | null>(null);
  const [downgradingPersonal, setDowngradingPersonal] = useState(false);
  const [openingConsole, setOpeningConsole] = useState(false);

  // While main moves to another workspace, usage can still describe the one just left.
  const scopedUsage =
    usage?.status === "success" &&
    (!usage.workspaceScope || usage.workspaceScope.workspaceId === workspace.id)
      ? usage
      : null;
  const coveredBy = scopedUsage
    ? coveringWorkspaces(scopedUsage.entitledWorkspaceIds, workspaces).filter(
        (candidate) => candidate.id !== workspace.id
      )
    : [];
  const card = workspacePlanCard({ workspace, usage: scopedUsage, summary, coveredBy });

  if (!card) {
    // Whether a personal plan applies here is still being read, or the answer didn't come.
    const settled =
      usage?.status === "error" || (usage?.status === "success" && !usage.isRefreshing);
    if (!usage || !settled) return <BillingSkeleton />;
    return (
      <BillingBox>
        <BillingRow>
          <div className="flex min-w-0 flex-col gap-1">
            <p dir="auto" className="text-base font-medium text-primary">
              {t("settingsPage.billing.personal.failed.title")}
            </p>
            <p dir="auto" className="text-xs text-secondary">
              {t("settingsPage.billing.personal.failed.body")}
            </p>
          </div>
          <PillButton
            variant="secondary"
            busy={usage.isRetrying}
            onClick={() => void usage.retry()}
          >
            {t("common.retry")}
          </PillButton>
        </BillingRow>
      </BillingBox>
    );
  }

  const planName =
    card.tier === "free"
      ? t("settingsPage.workspace.billing.planLabel.free")
      : WORKSPACE_PLAN_NAMES[card.tier];
  const formatDate = (iso: string): string => formatBillingDate(iso, i18n.language);
  const redirectBusy = redirect.busy !== null || personalPortal.isOpening;

  function openLink(url: string): void {
    openExternalUrl(url, t("settingsPage.account.checkout.couldNotOpenDescription")).catch(
      (error: unknown) =>
        toast({
          title: t("common.error"),
          description: error instanceof Error ? error.message : t("common.unknownError"),
          variant: "destructive",
        })
    );
  }

  function startWorkspaceCheckout(tier: "pro" | "business", interval: BillingIntervalChoice): void {
    const kind: RedirectKind = tier === "pro" ? "checkoutPro" : "checkoutBusiness";
    void redirect.open(kind, () =>
      WorkspacesService.billingCheckout(workspace.id, interval, {
        tier,
        billing: "members",
      })
    );
  }

  function openPersonalPortal(asDowngrade = false): void {
    setDowngradingPersonal(asDowngrade);
    void personalPortal.openBillingPortal().finally(() => setDowngradingPersonal(false));
  }

  function runAction(action: PlanCardAction): void {
    switch (action.kind) {
      case "upgrade":
        setDialog("upgrade");
        return;
      case "changePlan":
        setDialog("changePlan");
        return;
      case "askOwner":
        askOwner(action, workspace.name);
        return;
      case "manageBilling":
      case "updatePayment":
      case "keepPlan":
        void redirect.open(action.kind, (generation) =>
          WorkspacesService.billingPortal(workspace.id, generation)
        );
        return;
      case "managePersonalBilling":
        openPersonalPortal(false);
        return;
      case "manageInStore":
        openLink(storeSubscriptionsUrl(action.store));
        return;
    }
  }

  function actionLabel(action: PlanCardAction): string {
    switch (action.kind) {
      case "upgrade":
      case "changePlan":
        return t(`${WP}.actions.${action.kind}`);
      case "askOwner":
        return t(`${WP}.actions.askOwner`, { owner: action.owner });
      case "keepPlan":
        return t(`${WORKSPACE_COPY}.actions.keepPlan`, { plan: planName });
      case "manageBilling":
      case "updatePayment":
        return t(`${WORKSPACE_COPY}.actions.${action.kind}`);
      case "managePersonalBilling":
        return t(`${WORKSPACE_COPY}.actions.manageBilling`);
      case "manageInStore":
        return t(storeManageLabelKey(action.store));
    }
  }

  function renderAction(action: PlanCardAction): ReactElement {
    const buys = action.kind === "upgrade" || action.kind === "askOwner";
    return (
      <PillButton
        key={action.kind}
        variant={buys ? "primary" : "secondary"}
        icon={
          action.kind === "manageBilling" || action.kind === "managePersonalBilling"
            ? CreditCard
            : undefined
        }
        busy={
          action.kind === "managePersonalBilling"
            ? personalPortal.isOpening && !downgradingPersonal
            : redirect.busy === action.kind
        }
        disabled={redirectBusy}
        onClick={() => runAction(action)}
      >
        {actionLabel(action)}
      </PillButton>
    );
  }

  const isEnterprise = card.tier === "enterprise";
  const showsPlansGrid = canManageBilling && !isEnterprise;
  const showConsole = isEnterpriseConsoleAvailable(workspace);

  async function handleOpenConsole(): Promise<void> {
    setOpeningConsole(true);
    try {
      await openAdminConsole();
    } finally {
      setOpeningConsole(false);
    }
  }

  function renderBanner(banner: PlanCardBanner): ReactElement {
    const params = { workspace: workspace.name, plan: planName };
    const resolvedAction =
      !showsPlansGrid && banner.action?.kind === "upgrade"
        ? askOwnerAction(workspace)
        : banner.action;
    const action = resolvedAction ? renderAction(resolvedAction) : undefined;
    switch (banner.kind) {
      case "weeklyLimit":
        return (
          <BillingBanner
            tone="warning"
            title={t("upgradePrompt.weeklyLimit")}
            body={t(
              resolvedAction?.kind === "upgrade"
                ? `${WP}.banners.weeklyLimitBody`
                : `${WP}.banners.weeklyLimitAskBody`,
              params
            )}
            action={action}
          />
        );
      case "paymentFailed":
        // Whoever can't fix it learns that everyone keeps the plan meanwhile.
        return banner.action ? (
          <BillingBanner
            tone="destructive"
            title={t(`${WORKSPACE_COPY}.banners.paymentFailed.title`)}
            body={t(`${WP}.banners.paymentFailedBody`, params)}
            action={action}
          />
        ) : (
          <BillingBanner
            tone="warning"
            title={t(`${WP}.banners.memberPaymentFailedTitle`, params)}
            body={t(`${WP}.banners.memberPaymentFailedBody`, params)}
          />
        );
      case "ending":
        return (
          <BillingBanner
            tone="warning"
            title={
              banner.date
                ? t(`${WORKSPACE_COPY}.banners.ends.title`, {
                    ...params,
                    date: formatDate(banner.date),
                  })
                : t(`${WORKSPACE_COPY}.banners.endsUndated.title`, params)
            }
            body={t(`${WP}.banners.endingBody`, params)}
            action={action}
          />
        );
    }
  }

  /** The line for active billing context: what it costs, who pays, or who manages it. */
  function detailLine({ payer, bill, members, renews, manager, tier }: PlanCard): string | null {
    if (payer.kind === "personal") return t(`${WP}.billedToYou`);
    if (payer.kind === "trial") return null;
    if (payer.kind === "store") {
      return t(
        payer.store === "app_store"
          ? `${WP}.billedByAppStore`
          : payer.store === "play_store"
            ? `${WP}.billedByPlayStore`
            : `${WP}.billedByStore`
      );
    }
    if (manager) return t(`${WP}.managedBy`, { owner: manager, workspace: workspace.name });
    if (tier === "free") {
      const owner = !canManageBilling ? workspace.billing_manager?.trim() || null : null;
      return owner ? t(`${WP}.managedBy`, { owner, workspace: workspace.name }) : null;
    }
    const parts = [
      bill
        ? t(`${WP}.membersTimesPrice`, {
            members: t(`${WP}.memberCount`, { count: bill.count }),
            price: formatAmount(bill.unitAmount, bill.currency),
          })
        : members !== null && t(`${WP}.memberCount`, { count: members }),
      renews && t(`${WP}.renews`, { date: formatDate(renews) }),
    ].filter(Boolean);
    return parts.length > 0 ? parts.join(" · ") : null;
  }

  const stripe = Boolean(workspace.stripe_subscription_id);
  const lapsedOnStripe = card.tier === "free" && workspace.billing_model === "members" && stripe;
  const ask = !canManageBilling ? askOwnerAction(workspace) : null;
  const manageAction = card.actions.find(
    (action) =>
      action.kind === "manageBilling" ||
      action.kind === "managePersonalBilling" ||
      action.kind === "manageInStore"
  );

  const currentBadge: { label: string; tone: BillingTone } | undefined =
    card.payer.kind === "trial"
      ? {
          label:
            card.payer.daysLeft === null
              ? t(`${WORKSPACE_COPY}.badges.trialUndated`)
              : t(`${WORKSPACE_COPY}.badges.trial`, { count: card.payer.daysLeft }),
          tone: "info",
        }
      : workspace.status === "past_due" && card.tier !== "free"
        ? { label: t(`${WORKSPACE_COPY}.badges.pastDue`), tone: "destructive" }
        : undefined;

  const toCardManage = (action: PlanCardAction) => ({
    kind: "manage" as const,
    label: actionLabel(action),
    portalIcon: action.kind === "manageBilling" || action.kind === "managePersonalBilling",
    busy:
      action.kind === "managePersonalBilling"
        ? personalPortal.isOpening && !downgradingPersonal
        : redirect.busy === action.kind,
    disabled: redirectBusy,
    onClick: () => runAction(action),
  });

  const freeCard: FreeCardAction =
    card.tier === "free"
      ? lapsedOnStripe && canManageBilling
        ? toCardManage({ kind: "manageBilling" })
        : { kind: "current" }
      : manageAction
        ? {
            kind: "downgrade",
            busy:
              manageAction.kind === "managePersonalBilling"
                ? personalPortal.isOpening && downgradingPersonal
                : redirect.busy === "downgradeFree",
            disabled: redirectBusy,
            onClick: () => {
              if (manageAction.kind === "manageBilling") {
                void redirect.open("downgradeFree", (generation) =>
                  WorkspacesService.billingPortal(workspace.id, generation)
                );
              } else if (manageAction.kind === "managePersonalBilling") {
                openPersonalPortal(true);
              } else if (manageAction.kind === "manageInStore") {
                openLink(storeSubscriptionsUrl(manageAction.store));
              }
            },
          }
        : { kind: "none" };

  const proCard: ProCardAction =
    card.tier === "free"
      ? canUpgrade && !lapsedOnStripe
        ? {
            kind: "subscribe",
            busy: redirect.busy === "checkoutPro",
            disabled: redirectBusy,
            onClick: (interval) => startWorkspaceCheckout("pro", interval),
          }
        : { kind: "none" }
      : card.tier === "pro"
        ? card.payer.kind === "trial" && canUpgrade
          ? {
              kind: "subscribe",
              busy: redirect.busy === "checkoutPro",
              disabled: redirectBusy,
              onClick: (interval) => startWorkspaceCheckout("pro", interval),
            }
          : manageAction
            ? toCardManage(manageAction)
            : { kind: "current" }
        : card.tier === "business"
          ? card.payer.kind === "workspace" && canUpgrade && stripe
            ? {
                kind: "downgrade",
                busy: false,
                disabled: redirectBusy,
                onClick: () => setDialog("changePlan"),
              }
            : card.payer.kind === "personal"
              ? {
                  kind: "downgrade",
                  busy: personalPortal.isOpening && downgradingPersonal,
                  disabled: redirectBusy,
                  onClick: () => openPersonalPortal(true),
                }
              : { kind: "none" }
          : { kind: "none" };

  const businessCard: BusinessCardAction =
    card.tier === "free"
      ? canUpgrade && !lapsedOnStripe
        ? {
            kind: "checkout",
            busy: redirect.busy === "checkoutBusiness",
            disabled: redirectBusy,
          }
        : { kind: "none" }
      : card.tier === "pro"
        ? card.payer.kind === "workspace" && canUpgrade && stripe
          ? { kind: "checkout", primary: true, busy: false, disabled: redirectBusy }
          : (card.payer.kind === "personal" || card.payer.kind === "trial") && canUpgrade
            ? {
                kind: "checkout",
                primary: card.payer.kind !== "trial",
                busy: redirect.busy === "checkoutBusiness",
                disabled: redirectBusy,
              }
            : { kind: "none" }
        : card.tier === "business"
          ? manageAction
            ? toCardManage(manageAction)
            : { kind: "workspacePlan" }
          : { kind: "none" };

  const handleBusinessAction = (
    action: BusinessCardAction,
    interval: BillingIntervalChoice
  ): void => {
    if (action.kind !== "checkout") return;
    if (card.tier === "pro" && card.payer.kind === "workspace" && stripe) {
      setDialog("changePlan");
      return;
    }
    startWorkspaceCheckout("business", interval);
  };

  const detail = detailLine(card);
  const { yourPlan } = card;
  const coverage =
    card.payer.kind === "workspace" && card.tier !== "free"
      ? t(card.members === 1 ? `${WP}.everyoneJustYou` : `${WP}.everyone`, {
          workspace: workspace.name,
          plan: planName,
        })
      : yourPlan?.via === "own"
        ? t(`${WP}.yourPlan.own`, { plan: WORKSPACE_PLAN_NAMES[yourPlan.tier] })
        : yourPlan?.via === "workspace"
          ? t(`${WP}.yourPlan.workspace`, {
              plan: WORKSPACE_PLAN_NAMES[yourPlan.tier],
              workspace: yourPlan.workspace,
            })
          : null;
  // When in a Free workspace while holding a separate personal plan, expose its portal beside coverage.
  const ownPlanAction =
    card.tier === "free"
      ? card.actions.find(
          (action) => action.kind === "managePersonalBilling" || action.kind === "manageInStore"
        )
      : undefined;
  const showsBillingContext =
    showsPlansGrid && Boolean(coverage || card.bill || detail || ownPlanAction);
  const summaryActions = !showsPlansGrid
    ? card.actions.flatMap((action): PlanCardAction[] => {
        if (action.kind === "changePlan") return [];
        if (action.kind === "upgrade") return ask ? [ask] : [];
        return [action];
      })
    : [];
  const showManagedBadge = !canManageBilling && card.tier !== "free";

  return (
    <div className="flex flex-col gap-5">
      {card.banner && renderBanner(card.banner)}

      {scopedUsage && !isEnterprise && (
        <CloudUsageBlock
          rows={cloudUsageRows(scopedUsage, scopedUsage.isSubscribed)}
          formatDate={formatDate}
        />
      )}

      {showsPlansGrid ? (
        <PlansGrid
          isSignedIn
          currentTier={card.tier}
          currentBadge={currentBadge}
          free={freeCard}
          pro={proCard}
          business={businessCard}
          businessDowngrade={null}
          onBusinessAction={handleBusinessAction}
          enterprise={{
            action: { kind: "contactSales", ownerName: null },
            manage: null,
            entitled: false,
          }}
          onEnterprise={() => openLink(CONTACT_SALES_URL)}
          onRefreshEntitlement={onRefreshEntitlement}
          yearly={yearly}
          onYearlyChange={onYearlyChange}
          members={
            card.members && card.members > 1
              ? { workspace: workspace.name, count: card.members }
              : undefined
          }
        />
      ) : (
        <BillingBlock title={t("settingsPage.billing.personal.blocks.currentPlan")}>
          <BillingBox>
            <BillingRow>
              <div className="flex min-w-0 flex-1 flex-col gap-1">
                <PlanName icon={TIER_ICONS[card.tier]} name={planName} badge={currentBadge} />
                {coverage && (
                  <p dir="auto" className="text-xs text-secondary">
                    {coverage}
                  </p>
                )}
              </div>
              {(showManagedBadge || showConsole || summaryActions.length > 0) && (
                <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
                  {showManagedBadge && (
                    <span className="inline-flex items-center gap-1 rounded-full bg-brand-solid/10 px-2 py-0.5 text-[10px] font-medium text-brand">
                      <Shield aria-hidden="true" className="size-3" />
                      {t(`${WORKSPACE_COPY}.managedAccount`)}
                    </span>
                  )}
                  {summaryActions.map(renderAction)}
                  {showConsole && (
                    <PillButton
                      variant="secondary"
                      icon={ExternalLink}
                      busy={openingConsole}
                      onClick={() => void handleOpenConsole()}
                    >
                      {t(`${WORKSPACE_COPY}.actions.openConsole`)}
                    </PillButton>
                  )}
                </div>
              )}
            </BillingRow>
            {(card.bill || detail) && (
              <BillingRow>
                <p dir="auto" className="min-w-0 text-xs text-secondary">
                  {card.bill && (
                    <span className="me-2 text-sm font-medium text-primary tabular-nums">
                      {t(card.bill.interval === "annual" ? `${WP}.perYear` : `${WP}.perMonth`, {
                        amount: formatAmount(card.bill.amount, card.bill.currency),
                      })}
                    </span>
                  )}
                  {detail}
                </p>
              </BillingRow>
            )}
          </BillingBox>
        </BillingBlock>
      )}

      {showsBillingContext && (
        <BillingBlock title={t(`${WORKSPACE_COPY}.billingDetails`)}>
          <BillingBox>
            {coverage && (
              <BillingRow>
                <p dir="auto" className="min-w-0 flex-1 text-xs text-secondary">
                  {coverage}
                </p>
                {ownPlanAction && renderAction(ownPlanAction)}
              </BillingRow>
            )}
            {(card.bill || detail) && (
              <BillingRow>
                <p dir="auto" className="min-w-0 text-xs text-secondary">
                  {card.bill && (
                    <span className="me-2 text-sm font-medium text-primary tabular-nums">
                      {t(card.bill.interval === "annual" ? `${WP}.perYear` : `${WP}.perMonth`, {
                        amount: formatAmount(card.bill.amount, card.bill.currency),
                      })}
                    </span>
                  )}
                  {detail}
                </p>
              </BillingRow>
            )}
          </BillingBox>
        </BillingBlock>
      )}

      {dialog === "upgrade" && (
        <UpgradePrompt
          open
          reason="plansBilling"
          onOpenChange={(open) => !open && setDialog(null)}
        />
      )}
      {dialog === "changePlan" && (card.tier === "pro" || card.tier === "business") && (
        <ChangePlanDialog
          workspace={workspace}
          current={card.tier}
          onClose={() => setDialog(null)}
          onChanged={refreshSummary}
        />
      )}
    </div>
  );
}
