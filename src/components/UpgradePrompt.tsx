import { useState } from "react";
import { useTranslation } from "react-i18next";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "./ui/dialog";
import { RadioGroup } from "./ui/radio-group";
import { Toggle } from "./ui/toggle";
import { useToast } from "./ui/useToast";
import {
  BillingBadge,
  BillingBox,
  BillingReceipt,
  PillButton,
  UsageMeterRow,
  type BillingReceiptRow,
} from "./settings/billing/BillingUi";
import { PLAN_PRICE_CENTS, planPriceLine } from "./settings/billing/billingFormat";
import { billingIntervalChoice } from "./settings/billing/personalGridHandlers";
import { useAskOwner } from "../hooks/useAskOwner";
import { useAuth } from "../hooks/useAuth";
import { useUsage } from "../hooks/useUsage";
import { useBillingPortal } from "../hooks/useBillingPortal";
import { useWorkspaceBillingRedirect } from "../hooks/useWorkspaceBillingRedirect";
import { checkoutErrorDescriptionKey } from "../lib/billingPortalError";
import { workspaceCan } from "../lib/capabilities";
import { askOwnerAction, usesWorkspacePlanCard } from "../lib/workspacePlanCard";
import { settingsWorkspace } from "../lib/workspaceSwitcher";
import { WorkspacesService } from "../services/WorkspacesService";
import { useWorkspaceStore } from "../stores/workspaceStore";
import { formatAmount } from "../utils/formatAmount";

interface UpgradePromptProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /**
   * An API without one plan per workspace sells Pro to the person, and Business continues in
   * Plans & Billing, since a workspace buys it.
   */
  onViewPlans?: () => void;
  /** The weekly limit shows its meter; Plan & Billing's Upgrade opens without it. */
  reason?: "limit" | "plansBilling";
  wordsUsed?: number;
  limit?: number;
}

type Plan = "pro" | "business";

const PRICING = "settingsPage.account.pricing";
const MEMBER_COUNT = "settingsPage.billing.workspacePlan.memberCount";

export default function UpgradePrompt({
  open,
  onOpenChange,
  onViewPlans,
  reason = "limit",
  wordsUsed = 2000,
  limit = 2000,
}: UpgradePromptProps) {
  const { t } = useTranslation();
  const usage = useUsage();
  const { isOfflineAccount } = useAuth();
  const { openBillingPortal } = useBillingPortal(usage);
  const { toast } = useToast();
  const askOwner = useAskOwner();
  const checkout = useWorkspaceBillingRedirect<"checkout">();
  const [plan, setPlan] = useState<Plan>("pro");
  const [yearly, setYearly] = useState(true);
  // One plan per workspace upgrades the workspace the user is in, for everyone in it.
  const workspace = useWorkspaceStore((s) => settingsWorkspace(s.workspaces, s.activeWorkspaceId));
  const forWorkspace = workspace && usesWorkspacePlanCard(workspace) ? workspace : null;
  const canUpgrade = !forWorkspace || workspaceCan(forWorkspace, "upgrade_workspace");
  const ask = forWorkspace && !canUpgrade ? askOwnerAction(forWorkspace) : null;
  const members = Math.max(1, forWorkspace?.member_count ?? 1);
  const isPastDue = !forWorkspace && (usage?.isPastDue ?? false);
  const continuesInPlans = !forWorkspace && !isPastDue && plan === "business";
  const sellsPlan = !isPastDue && canUpgrade;

  const close = () => onOpenChange(false);

  const subscribePro = async () => {
    if (!usage) return;
    const result = await usage.openCheckout({ plan: billingIntervalChoice(yearly), tier: "pro" });
    if (result.success) {
      close();
      return;
    }
    toast({
      title: t("settingsPage.account.checkout.couldNotOpenTitle"),
      description: t(checkoutErrorDescriptionKey(result.code)),
      variant: "destructive",
    });
  };

  const upgradeWorkspace = async (workspaceId: string) => {
    const opened = await checkout.open("checkout", () =>
      WorkspacesService.billingCheckout(workspaceId, billingIntervalChoice(yearly), {
        tier: plan,
        billing: "members",
      })
    );
    if (opened) close();
  };

  const primary = isPastDue
    ? { label: t("upgradePrompt.updatePayment"), onClick: () => void openBillingPortal() }
    : forWorkspace
      ? canUpgrade
        ? {
            label:
              plan === "pro"
                ? t("upgradePrompt.upgradeToPro")
                : t("settingsPage.billing.free.upgradeToBusiness"),
            onClick: () => void upgradeWorkspace(forWorkspace.id),
          }
        : ask && {
            label: t("settingsPage.billing.workspacePlan.actions.askOwner", { owner: ask.owner }),
            onClick: () => {
              askOwner(ask, forWorkspace.name);
              close();
            },
          }
      : continuesInPlans
        ? {
            label: t("common.continue"),
            onClick: () => {
              close();
              onViewPlans?.();
            },
          }
        : { label: t("upgradePrompt.upgradeToPro"), onClick: () => void subscribePro() };
  const primaryBusy = forWorkspace
    ? checkout.busy === "checkout"
    : !continuesInPlans && usage?.checkoutLoading;

  const planOption = (id: Plan, description: string) => ({
    value: id,
    label: (
      <span className="flex flex-col gap-0.5 py-1">
        <span className="text-sm font-medium">{t(`${PRICING}.${id}.name`)}</span>
        <span className="text-xs text-muted-foreground">{description}</span>
        <span className="text-xs">
          {yearly && (
            <s className="me-1.5 text-muted-foreground">{t(`${PRICING}.${id}.monthlyPrice`)}</s>
          )}
          {planPriceLine(t, id, yearly, Boolean(forWorkspace))}
        </span>
      </span>
    ),
  });

  // A workspace pays for every member, at either plan; a person pays for Pro alone.
  const sold: Plan = forWorkspace ? plan : "pro";
  const cents = PLAN_PRICE_CENTS[sold];
  const seats = forWorkspace ? members : 1;
  const fullYear = cents.monthly * 12 * seats;
  const dueToday: BillingReceiptRow = {
    label: t("upgradePrompt.summary.dueToday"),
    value: formatAmount((yearly ? cents.annual : cents.monthly) * seats, "usd"),
    kind: "total",
  };
  const planLabel = t(`${PRICING}.${sold}.name`);
  const monthlyPrice = t(`${PRICING}.${sold}.monthlyPrice`);
  const memberCount = t(MEMBER_COUNT, { count: members });
  const receipt: BillingReceiptRow[] = yearly
    ? [
        {
          label: forWorkspace
            ? t("upgradePrompt.summary.fullYearMembers", {
                plan: planLabel,
                members: memberCount,
                price: monthlyPrice,
              })
            : t("upgradePrompt.summary.fullYear", { plan: planLabel, price: monthlyPrice }),
          value: formatAmount(fullYear, "usd"),
        },
        {
          label: t("upgradePrompt.twoMonthsFree"),
          value: `−${formatAmount(fullYear - cents.annual * seats, "usd")}`,
          kind: "saving",
        },
        dueToday,
      ]
    : forWorkspace
      ? [
          {
            label: t("upgradePrompt.summary.monthMembers", {
              plan: planLabel,
              members: memberCount,
              price: monthlyPrice,
            }),
            value: formatAmount(cents.monthly * seats, "usd"),
          },
          dueToday,
        ]
      : [dueToday];

  const title = isPastDue
    ? t("upgradePrompt.paymentFailed")
    : forWorkspace && reason === "plansBilling"
      ? t("upgradePrompt.workspace.title", { workspace: forWorkspace.name })
      : t("upgradePrompt.weeklyLimit");
  const description = isPastDue
    ? t("upgradePrompt.pastDueDescription", { limit: limit.toLocaleString() })
    : !forWorkspace
      ? t("upgradePrompt.limitDescription")
      : [
          reason === "limit" && canUpgrade ? t("upgradePrompt.limitDescription") : null,
          !canUpgrade
            ? t("upgradePrompt.workspace.askDescription", { workspace: forWorkspace.name })
            : members === 1
              ? t("upgradePrompt.workspace.justYou", { workspace: forWorkspace.name })
              : t("upgradePrompt.workspace.everyone", {
                  workspace: forWorkspace.name,
                  members: memberCount,
                }),
        ]
          .filter(Boolean)
          .join("\n");

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[calc(100%-2rem)] max-w-[440px] max-h-[90vh] gap-4 overflow-y-auto p-5">
        <DialogHeader>
          <DialogTitle className="text-base font-medium">{title}</DialogTitle>
          <DialogDescription className="whitespace-pre-line text-xs">
            {description}
          </DialogDescription>
        </DialogHeader>

        {!isPastDue && reason === "limit" && (
          <BillingBox>
            <UsageMeterRow
              label={t("settingsPage.billing.personal.usage.cloudDictation")}
              value={t("settingsPage.billing.personal.usage.wordsValue", {
                used: wordsUsed.toLocaleString(),
                limit: limit.toLocaleString(),
              })}
              percent={(wordsUsed / limit) * 100}
              tone="destructive"
              caption={t("upgradePrompt.rollingWeeklyLimit")}
            />
          </BillingBox>
        )}

        {sellsPlan && (
          <>
            <BillingBox padded="details">
              <RadioGroup
                aria-label={t(`${PRICING}.title`)}
                value={plan}
                onValueChange={(value) => setPlan(value === "business" ? "business" : "pro")}
                options={[
                  planOption("pro", t("upgradePrompt.plans.pro")),
                  planOption("business", t("upgradePrompt.plans.business")),
                ]}
              />
            </BillingBox>

            <label className="flex cursor-pointer items-center justify-between gap-3">
              <span className="flex items-center gap-2">
                <span dir="auto" className="text-xs text-muted-foreground">
                  {t(`${PRICING}.billedYearly`)}
                </span>
                <BillingBadge label={t("upgradePrompt.twoMonthsFree")} tone="success" />
              </span>
              <Toggle
                checked={yearly}
                onChange={setYearly}
                ariaLabel={t(`${PRICING}.billedYearly`)}
              />
            </label>

            {continuesInPlans ? (
              <p dir="auto" className="text-pretty text-xs text-muted-foreground">
                {t("upgradePrompt.businessNote", {
                  section: t("settingsModal.sections.plansBilling.label"),
                })}
              </p>
            ) : (
              <>
                <BillingReceipt rows={receipt} />
                <p dir="auto" className="text-pretty text-xs text-muted-foreground">
                  {t(yearly ? "upgradePrompt.renewsYearly" : "upgradePrompt.renewsMonthly")}
                </p>
              </>
            )}
          </>
        )}

        <DialogFooter>
          <PillButton variant="secondary" onClick={close}>
            {t("upgradePrompt.notNow")}
          </PillButton>
          {primary && (
            <PillButton
              variant="primary"
              busy={primaryBusy}
              // Billing needs a validated session; one shown offline can't open it.
              disabled={!continuesInPlans && !ask && isOfflineAccount}
              onClick={primary.onClick}
            >
              {primary.label}
            </PillButton>
          )}
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
