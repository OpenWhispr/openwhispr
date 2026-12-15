import React, { Suspense } from "react";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import { Loader2 } from "../../icons";
import { Button } from "../../ui/button";
import { SettingsPanel, SettingsPanelRow, SettingsRow } from "../../ui/SettingsSection";
import WorkspaceBillingCard from "../WorkspaceBillingCard";
import { BillingSkeleton } from "./BillingUi";
import { useWorkspaceStore } from "../../../stores/workspaceStore";
import type { PlansBillingView } from "../../../lib/plansBillingView";
import { usesWorkspacePlanCard } from "../../../lib/workspacePlanCard";

const WorkspacePlanCard = React.lazy(() => import("./WorkspacePlanCard"));

interface WorkspaceBillingViewProps {
  view: Exclude<PlansBillingView, { kind: "personal" }>;
  /** The Personal view, where there is one (an API without one plan per workspace). */
  onViewPersonal?: () => void;
  yearly: boolean;
  onYearlyChange: (yearly: boolean) => void;
  onRefreshEntitlement?: () => Promise<void>;
}

export function WorkspaceBillingView({
  view,
  onViewPersonal,
  yearly,
  onYearlyChange,
  onRefreshEntitlement,
}: WorkspaceBillingViewProps): React.ReactElement {
  const { t } = useTranslation();
  const { loading, refresh } = useWorkspaceStore(
    useShallow((s) => ({ loading: s.loading, refresh: s.refresh }))
  );

  if (view.kind === "workspace") {
    // A fresh card per workspace, so nothing one workspace's card holds reaches another's.
    return usesWorkspacePlanCard(view.workspace) ? (
      <Suspense fallback={<BillingSkeleton />}>
        <WorkspacePlanCard
          key={view.workspace.id}
          workspace={view.workspace}
          yearly={yearly}
          onYearlyChange={onYearlyChange}
          onRefreshEntitlement={onRefreshEntitlement}
        />
      </Suspense>
    ) : (
      <WorkspaceBillingCard
        key={view.workspace.id}
        workspace={view.workspace}
        yearly={yearly}
        onYearlyChange={onYearlyChange}
        onViewPersonal={onViewPersonal}
        onRefreshEntitlement={onRefreshEntitlement}
      />
    );
  }

  if (view.kind === "workspaceLoading") return <BillingSkeleton />;

  return (
    <SettingsPanel>
      <SettingsPanelRow>
        <SettingsRow
          label={t("settingsPage.billing.workspaceUnavailable.title")}
          description={t("settingsPage.billing.workspaceUnavailable.description")}
        >
          <Button onClick={() => void refresh()} variant="outline" size="sm" disabled={loading}>
            {loading ? <Loader2 size={14} className="animate-spin" /> : t("common.retry")}
          </Button>
        </SettingsRow>
      </SettingsPanelRow>
    </SettingsPanel>
  );
}
