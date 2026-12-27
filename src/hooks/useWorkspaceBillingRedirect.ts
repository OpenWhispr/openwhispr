import { useCallback, useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useToast } from "../components/ui/useToast";
import { getValidatedAuthGeneration } from "../lib/authRequestContext";
import { CloudApiError } from "../services/cloudApi";
import { useWorkspaceStore } from "../stores/workspaceStore";
import { openExternalUrl } from "../utils/externalLinks";
import { useBillingRefreshOnReturn } from "./useBillingRefreshOnReturn";

// The API's coded refusals, localized; anything else shows the server's own message.
const BILLING_ERROR_KEYS: Record<string, string> = {
  workspace_subscription_active: "settingsPage.billing.workspacePlan.errors.subscriptionActive",
};

/**
 * Opens a workspace's checkout or billing portal in the browser: one page at a time, only for the
 * sign-in that asked (`getUrl` gets its generation), and the workspace list, usage and `onReturn`
 * read again when the user comes back. `open` resolves true once the page opened.
 */
export function useWorkspaceBillingRedirect<Kind extends string>(
  onReturn?: () => void
): {
  busy: Kind | null;
  open: (kind: Kind, getUrl: (authGeneration: number) => Promise<string>) => Promise<boolean>;
} {
  const { t } = useTranslation();
  const { toast } = useToast();
  const [busy, setBusy] = useState<Kind | null>(null);
  const request = useRef<symbol | null>(null);
  useEffect(
    () => () => {
      request.current = null;
    },
    []
  );
  const refreshOnReturn = useBillingRefreshOnReturn(() => {
    void useWorkspaceStore.getState().refresh({ fresh: true });
    window.dispatchEvent(new Event("usage-changed"));
    onReturn?.();
  });

  const open = useCallback(
    async (kind: Kind, getUrl: (authGeneration: number) => Promise<string>): Promise<boolean> => {
      if (request.current) return false;
      const generation = getValidatedAuthGeneration();
      if (generation === null) return false;
      const current = Symbol();
      const isCurrent = (): boolean =>
        request.current === current && getValidatedAuthGeneration() === generation;
      request.current = current;
      setBusy(kind);
      try {
        const url = await getUrl(generation);
        if (!isCurrent()) return false;
        await openExternalUrl(url, t("settingsPage.account.checkout.couldNotOpenDescription"));
        if (!isCurrent()) return false;
        refreshOnReturn();
        return true;
      } catch (error) {
        if (!isCurrent()) return false;
        const key =
          error instanceof CloudApiError && error.code ? BILLING_ERROR_KEYS[error.code] : undefined;
        toast({
          title: t("common.error"),
          description: key
            ? t(key)
            : error instanceof Error && error.message
              ? error.message
              : t("common.unknownError"),
          variant: "destructive",
        });
        return false;
      } finally {
        if (request.current === current) {
          request.current = null;
          setBusy(null);
        }
      }
    },
    [refreshOnReturn, t, toast]
  );

  return { busy, open };
}
