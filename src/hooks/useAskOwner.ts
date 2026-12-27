import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "../components/ui/useToast";
import type { PlanCardAction } from "../lib/workspacePlanCard";
import { openExternalUrl } from "../utils/externalLinks";

const ASK = "settingsPage.billing.workspacePlan.ask";

/**
 * A member can't buy a plan for themselves: this opens an email to whoever manages the
 * workspace's billing, asking them to upgrade it.
 */
export function useAskOwner(): (
  ask: Extract<PlanCardAction, { kind: "askOwner" }>,
  workspaceName: string
) => void {
  const { t } = useTranslation();
  const { toast } = useToast();
  return useCallback(
    (ask, workspaceName) => {
      const params = { owner: ask.owner, workspace: workspaceName };
      const subject = encodeURIComponent(t(`${ASK}.subject`, params));
      const body = encodeURIComponent(t(`${ASK}.body`, params));
      const failed = t(`${ASK}.failed`, { email: ask.email });
      // No mail app (common on Linux) fails to open: the address is still worth giving.
      openExternalUrl(`mailto:${ask.email}?subject=${subject}&body=${body}`, failed).catch(() =>
        toast({ title: t("common.error"), description: failed, variant: "destructive" })
      );
    },
    [t, toast]
  );
}
