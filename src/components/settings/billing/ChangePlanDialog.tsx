import { useEffect, useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Loader2 } from "../../icons";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "../../ui/dialog";
import { useToast } from "../../ui/useToast";
import {
  WorkspacesService,
  type MemberPlanTier,
  type PlanChangePreview,
} from "../../../services/WorkspacesService";
import { useWorkspaceStore } from "../../../stores/workspaceStore";
import type { Workspace } from "../../../types/electron";
import { formatAmount } from "../../../utils/formatAmount";
import {
  BillingBadge,
  BillingBox,
  BillingReceipt,
  PillButton,
  type BillingReceiptRow,
} from "./BillingUi";
import { formatBillingDate } from "./billingFormat";

const CHANGE = "settingsPage.billing.changePlan";
const WP = "settingsPage.billing.workspacePlan";
const PLAN_NAMES: Record<MemberPlanTier, string> = { pro: "Pro", business: "Business" };

function errorText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message ? error.message : fallback;
}

/**
 * Moves everyone in a workspace billed per member to the other plan, at the price the preview
 * quotes; the proration goes on the next bill.
 */
export function ChangePlanDialog({
  workspace,
  current,
  onClose,
  onChanged,
}: {
  workspace: Workspace;
  current: MemberPlanTier;
  onClose: () => void;
  onChanged: () => void;
}): ReactElement {
  const { t, i18n } = useTranslation();
  const { toast } = useToast();
  const target: MemberPlanTier = current === "pro" ? "business" : "pro";
  const [preview, setPreview] = useState<PlanChangePreview | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [submitting, setSubmitting] = useState(false);

  useEffect(() => {
    let stale = false;
    setPreview(null);
    setPreviewError(null);
    WorkspacesService.previewChangePlan(workspace.id, target)
      .then((quote) => {
        if (!stale) setPreview(quote);
      })
      .catch((error: unknown) => {
        if (!stale) setPreviewError(errorText(error, t("common.unknownError")));
      });
    return () => {
      stale = true;
    };
  }, [workspace.id, target, attempt, t]);

  async function confirm(): Promise<void> {
    setSubmitting(true);
    try {
      await WorkspacesService.changePlan(workspace.id, target);
      toast({
        title: t(`${CHANGE}.done`, { workspace: workspace.name, plan: PLAN_NAMES[target] }),
      });
      void useWorkspaceStore.getState().refresh({ fresh: true });
      window.dispatchEvent(new Event("usage-changed"));
      onChanged();
      onClose();
    } catch (error) {
      toast({
        title: t("common.error"),
        description: errorText(error, t("common.unknownError")),
        variant: "destructive",
      });
    } finally {
      setSubmitting(false);
    }
  }

  const planRow = (tier: MemberPlanTier): ReactElement => (
    <div className="flex flex-col gap-0.5 py-2">
      <span className="flex items-center gap-2 text-sm font-medium text-foreground">
        {PLAN_NAMES[tier]}
        {tier === current && <BillingBadge label={t(`${CHANGE}.current`)} tone="neutral" />}
      </span>
      <span dir="auto" className="text-xs text-muted-foreground">
        {t(`upgradePrompt.plans.${tier}`)}
      </span>
    </div>
  );

  const receipt = (quote: PlanChangePreview): BillingReceiptRow[] => [
    {
      label: t(`${CHANGE}.newBill`, {
        plan: PLAN_NAMES[target],
        members: t(`${WP}.memberCount`, { count: quote.quantity }),
      }),
      value: t(quote.interval === "annual" ? `${WP}.perYear` : `${WP}.perMonth`, {
        amount: formatAmount((quote.new_price_amount ?? 0) * quote.quantity, quote.currency),
      }),
    },
    {
      // Moving down leaves a credit on the next bill.
      label: t(quote.prorated_amount < 0 ? `${CHANGE}.credit` : `${CHANGE}.prorated`),
      value: formatAmount(Math.abs(quote.prorated_amount), quote.currency),
      kind: "total",
    },
  ];

  return (
    <Dialog open onOpenChange={(open) => !open && !submitting && onClose()}>
      <DialogContent className="w-[calc(100%-2rem)] max-w-[440px] max-h-[90vh] gap-4 overflow-y-auto p-5">
        <DialogHeader>
          <DialogTitle className="text-base font-medium">
            {t(`${CHANGE}.title`, { workspace: workspace.name })}
          </DialogTitle>
          <DialogDescription className="text-xs">{t(`${CHANGE}.description`)}</DialogDescription>
        </DialogHeader>

        <BillingBox padded="details">
          <div className="flex flex-col divide-y divide-border">
            {planRow(current)}
            {planRow(target)}
          </div>
        </BillingBox>

        {preview ? (
          <>
            <BillingReceipt rows={receipt(preview)} />
            <p dir="auto" className="text-pretty text-xs text-muted-foreground">
              {preview.next_billing_date
                ? t(`${CHANGE}.note`, {
                    date: formatBillingDate(preview.next_billing_date, i18n.language),
                  })
                : t(`${CHANGE}.noteUndated`)}
            </p>
          </>
        ) : previewError ? (
          <div className="flex items-center justify-between gap-3">
            <p dir="auto" className="text-xs text-muted-foreground">
              {t(`${CHANGE}.previewFailed`)} {previewError}
            </p>
            <PillButton variant="secondary" onClick={() => setAttempt((count) => count + 1)}>
              {t("common.retry")}
            </PillButton>
          </div>
        ) : (
          <div className="flex justify-center py-3" aria-busy="true">
            <Loader2 aria-hidden="true" className="size-4 animate-spin text-muted-foreground" />
          </div>
        )}

        <DialogFooter>
          <PillButton variant="secondary" disabled={submitting} onClick={onClose}>
            {t("upgradePrompt.notNow")}
          </PillButton>
          <PillButton
            variant="primary"
            busy={submitting}
            disabled={!preview}
            onClick={() => void confirm()}
          >
            {t(`${CHANGE}.confirm`, { plan: PLAN_NAMES[target] })}
          </PillButton>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
