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
import { cn } from "./lib/utils";
import { BillingBadge, BillingBox, PillButton, UsageMeterRow } from "./settings/billing/BillingUi";
import { planPriceLine } from "./settings/billing/billingFormat";
import { billingIntervalChoice } from "./settings/billing/personalGridHandlers";
import { useAuth } from "../hooks/useAuth";
import { useUsage } from "../hooks/useUsage";
import { useBillingPortal } from "../hooks/useBillingPortal";
import { checkoutErrorDescriptionKey } from "../lib/billingPortalError";
import { formatAmount } from "../utils/formatAmount";

interface UpgradePromptProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  /** Business is bought for a workspace, so it continues in Plans & Billing. */
  onViewPlans: () => void;
  wordsUsed?: number;
  limit?: number;
}

type Plan = "pro" | "business";

const PRICING = "settingsPage.account.pricing";
// Pro's list prices in cents as checkout charges them; the pricing strings show the same.
const PRO_CENTS = { monthly: 800, annual: 8000 };

export default function UpgradePrompt({
  open,
  onOpenChange,
  onViewPlans,
  wordsUsed = 2000,
  limit = 2000,
}: UpgradePromptProps) {
  const { t } = useTranslation();
  const usage = useUsage();
  const { isOfflineAccount } = useAuth();
  const { openBillingPortal } = useBillingPortal(usage);
  const { toast } = useToast();
  const [plan, setPlan] = useState<Plan>("pro");
  const [yearly, setYearly] = useState(true);
  const isPastDue = usage?.isPastDue ?? false;
  const continuesInPlans = !isPastDue && plan === "business";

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

  const primary = isPastDue
    ? { label: t("upgradePrompt.updatePayment"), onClick: () => void openBillingPortal() }
    : continuesInPlans
      ? {
          label: t("common.continue"),
          onClick: () => {
            close();
            onViewPlans();
          },
        }
      : { label: t("upgradePrompt.upgradeToPro"), onClick: () => void subscribePro() };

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
          {planPriceLine(t, id, yearly)}
        </span>
      </span>
    ),
  });

  const fullYear = PRO_CENTS.monthly * 12;
  const dueToday = {
    label: t("upgradePrompt.summary.dueToday"),
    value: formatAmount(yearly ? PRO_CENTS.annual : PRO_CENTS.monthly, "usd"),
    kind: "total" as const,
  };
  const receipt: Array<{ label: string; value: string; kind?: "saving" | "total" }> = yearly
    ? [
        {
          label: t("upgradePrompt.summary.fullYear", {
            plan: t(`${PRICING}.pro.name`),
            price: t(`${PRICING}.pro.monthlyPrice`),
          }),
          value: formatAmount(fullYear, "usd"),
        },
        {
          label: t("upgradePrompt.twoMonthsFree"),
          value: `−${formatAmount(fullYear - PRO_CENTS.annual, "usd")}`,
          kind: "saving",
        },
        dueToday,
      ]
    : [dueToday];

  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="w-[calc(100%-2rem)] max-w-[440px] max-h-[90vh] gap-4 overflow-y-auto p-5">
        <DialogHeader>
          <DialogTitle className="text-base font-medium">
            {isPastDue ? t("upgradePrompt.paymentFailed") : t("upgradePrompt.weeklyLimit")}
          </DialogTitle>
          <DialogDescription className="whitespace-pre-line text-xs">
            {isPastDue
              ? t("upgradePrompt.pastDueDescription", { limit: limit.toLocaleString() })
              : t("upgradePrompt.limitDescription")}
          </DialogDescription>
        </DialogHeader>

        {!isPastDue && (
          <>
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
                <BillingBox>
                  <dl className="divide-y divide-border-subtle text-sm">
                    {receipt.map(({ label, value, kind }) => (
                      <div
                        key={label}
                        className={cn(
                          "flex min-h-10 items-center justify-between gap-2 px-3.5 py-2",
                          kind === "saving" && "text-success",
                          kind === "total" && "font-medium"
                        )}
                      >
                        <dt className={cn("text-xs", !kind && "text-muted-foreground")}>{label}</dt>
                        <dd className="text-end tabular-nums">
                          <bdi>{value}</bdi>
                        </dd>
                      </div>
                    ))}
                  </dl>
                </BillingBox>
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
          <PillButton
            variant="primary"
            busy={!continuesInPlans && usage?.checkoutLoading}
            // Billing needs a validated session; one shown offline can't open it.
            disabled={!continuesInPlans && isOfflineAccount}
            onClick={primary.onClick}
          >
            {primary.label}
          </PillButton>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
