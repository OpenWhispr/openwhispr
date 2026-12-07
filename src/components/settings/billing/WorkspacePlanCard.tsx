import { useState, type ComponentType, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Building2, CreditCard, Shield, User, Zap } from "../../icons";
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
import { formatBillingDate } from "./billingFormat";
import { ChangePlanDialog } from "./ChangePlanDialog";
import { CloudUsageBlock } from "./CloudUsageBlock";
import { PlansGrid } from "./PlansGrid";
import { useAskOwner } from "../../../hooks/useAskOwner";
import { useBillingPortal } from "../../../hooks/useBillingPortal";
import { useBillingSummary } from "../../../hooks/useBillingSummary";
import { useUsage } from "../../../hooks/useUsage";
import { useWorkspaceBillingRedirect } from "../../../hooks/useWorkspaceBillingRedirect";
import { workspaceCan } from "../../../lib/capabilities";
import { CONTACT_SALES_URL } from "../../../lib/contactSales";
import { cloudUsageRows } from "../../../lib/personalPlanState";
import { storeSubscriptionsUrl } from "../../../lib/upsell";
import { coveringWorkspaces } from "../../../lib/workspaceBilling";
import {
  billsPerMember,
  workspacePlanCard,
  type PlanCardAction,
  type PlanCardBanner,
  type PlanCardTier,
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

type IconComponent = ComponentType<{ className?: string }>;

const TIER_ICONS: Record<PlanCardTier, IconComponent> = {
  free: User,
  pro: Zap,
  business: Building2,
  enterprise: Shield,
};

type PortalKind = "manageBilling" | "updatePayment" | "keepPlan";

const noop = (): void => {};

interface Props {
  workspace: Workspace;
  yearly: boolean;
  onYearlyChange: (yearly: boolean) => void;
}

/**
 * Plan & Billing for a workspace with one plan for everyone: the plan and who has it, the bill or
 * who manages it, cloud usage, and for a Free workspace the plans it can buy.
 */
export default function WorkspacePlanCard({
  workspace,
  yearly,
  onYearlyChange,
}: Props): ReactElement {
  const { t, i18n } = useTranslation();
  const { toast } = useToast();
  const usage = useUsage();
  const workspaces = useWorkspaceStore((s) => s.workspaces);
  const askOwner = useAskOwner();
  const personalPortal = useBillingPortal(usage);
  // The bill is read for a paid plan billed per member, whose owner and admins may read it.
  const { summary, refresh: refreshSummary } = useBillingSummary(
    {
      kind: "workspace",
      workspaceId: workspace.id,
      canManageBilling: billsPerMember(workspace) && workspaceCan(workspace, "upgrade_workspace"),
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
  const portal = useWorkspaceBillingRedirect<PortalKind>(refreshSummary);
  const [dialog, setDialog] = useState<"upgrade" | "changePlan" | null>(null);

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
  const currentPlanTitle = t("settingsPage.billing.personal.blocks.currentPlan");

  if (!card) {
    // Whether a personal plan applies here is still being read, or the answer didn't come.
    const settled =
      usage?.status === "error" || (usage?.status === "success" && !usage.isRefreshing);
    if (!usage || !settled) return <BillingSkeleton />;
    return (
      <BillingBlock title={currentPlanTitle}>
        <BillingBox>
          <BillingRow>
            <div className="flex min-w-0 flex-col gap-1">
              <p dir="auto" className="text-base font-medium text-foreground">
                {t("settingsPage.billing.personal.failed.title")}
              </p>
              <p dir="auto" className="text-xs text-muted-foreground">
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
      </BillingBlock>
    );
  }

  const planName =
    card.tier === "free"
      ? t("settingsPage.workspace.billing.planLabel.free")
      : WORKSPACE_PLAN_NAMES[card.tier];
  const formatDate = (iso: string): string => formatBillingDate(iso, i18n.language);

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
        void portal.open(action.kind, (generation) =>
          WorkspacesService.billingPortal(workspace.id, generation)
        );
        return;
      case "managePersonalBilling":
        void personalPortal.openBillingPortal();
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
        return action.store === "play_store"
          ? t("settingsPage.account.billing.manageInGooglePlay")
          : t("settingsPage.account.billing.manageInAppStore");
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
            ? personalPortal.isOpening
            : portal.busy === action.kind
        }
        disabled={portal.busy !== null || personalPortal.isOpening}
        onClick={() => runAction(action)}
      >
        {actionLabel(action)}
      </PillButton>
    );
  }

  function renderBanner(banner: PlanCardBanner): ReactElement {
    const params = { workspace: workspace.name, plan: planName };
    const action = banner.action ? renderAction(banner.action) : undefined;
    switch (banner.kind) {
      case "weeklyLimit":
        return (
          <BillingBanner
            tone="warning"
            title={t("upgradePrompt.weeklyLimit")}
            body={t(
              banner.action?.kind === "upgrade"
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

  /** The line under the plan: what it costs, who pays, or who manages it. */
  function detailLine({ payer, bill, members, renews, manager, tier }: PlanCard): string | null {
    if (payer.kind === "personal") return t(`${WP}.billedToYou`);
    if (payer.kind === "trial") {
      return payer.daysLeft === null
        ? t(`${WORKSPACE_COPY}.badges.trialUndated`)
        : t(`${WORKSPACE_COPY}.badges.trial`, { count: payer.daysLeft });
    }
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
    // Free has no price to state.
    if (tier === "free") return null;
    // Without the summary (an admin, or an unavailable one) the members still say what it counts.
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

  const detail = detailLine(card);
  const { yourPlan } = card;
  // Who has the plan: everyone in a paid workspace, or the person, covered from elsewhere.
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

  return (
    <div className="flex flex-col gap-5">
      {card.banner && renderBanner(card.banner)}

      <BillingBlock title={currentPlanTitle}>
        <BillingBox>
          <BillingRow>
            <div className="flex min-w-0 flex-1 flex-col gap-1">
              <PlanName
                icon={TIER_ICONS[card.tier]}
                name={planName}
                badge={{
                  label: t(`${WP}.tags.${card.tier}`),
                  tone: card.tier === "pro" || card.tier === "business" ? "info" : "neutral",
                }}
              />
              {coverage && (
                <p dir="auto" className="text-xs text-muted-foreground">
                  {coverage}
                </p>
              )}
            </div>
            {card.actions.length > 0 && (
              <div className="flex shrink-0 flex-wrap items-center justify-end gap-2">
                {card.actions.map(renderAction)}
              </div>
            )}
          </BillingRow>
          {(card.bill || detail) && (
            <BillingRow>
              <p dir="auto" className="min-w-0 text-xs text-muted-foreground">
                {card.bill && (
                  <span className="me-2 text-sm font-medium text-foreground tabular-nums">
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

      {scopedUsage && (
        <CloudUsageBlock
          rows={cloudUsageRows(scopedUsage, scopedUsage.isSubscribed)}
          formatDate={formatDate}
        />
      )}

      {card.showPlans && (
        <PlansGrid
          isSignedIn
          pro={{ kind: "none" }}
          business={{ kind: "none" }}
          businessDowngrade={null}
          onBusinessAction={noop}
          enterprise={{
            action: { kind: "contactSales", ownerName: null },
            manage: null,
            entitled: false,
          }}
          onEnterprise={() => openLink(CONTACT_SALES_URL)}
          yearly={yearly}
          onYearlyChange={onYearlyChange}
          members={{ workspace: workspace.name, count: Math.max(1, card.members ?? 1) }}
        />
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
