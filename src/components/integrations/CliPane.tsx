import { useCallback, useEffect, useRef, useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Check, RefreshCw } from "../icons";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { CopyableCommand } from "../ui/CopyableCommand";
import { SectionLabel, SettingsPanel, SettingsPanelRow } from "../ui/SettingsSection";
import type { ApiAccessRestriction } from "../../stores/policyRules";
import type { AgentSkillsStatusResult } from "../../types/electron";
import { AgentSkillsSection } from "./AgentSkillsSection";
import { ApiAccessNotice } from "./ApiAccessNotice";
import { IntegrationsPane } from "./IntegrationsPane";

const CLI_DOCS_URL = "https://docs.openwhispr.com/cli/install";
const INSTALL_CMD = "npm install -g @openwhispr/cli";
const LOCAL_EXAMPLE = "openwhispr --local notes list";
const CLOUD_LOGIN_CMD = "openwhispr auth login";

interface CliPaneProps {
  title: string;
  active?: boolean;
  isPaid: boolean;
  onUpgrade: () => void;
  /** Cloud mode signs in with a personal API key, which the organization may refuse. */
  apiRestriction: ApiAccessRestriction | null;
}

export function CliPane({
  title,
  active = true,
  isPaid,
  onUpgrade,
  apiRestriction,
}: CliPaneProps): ReactElement {
  const { t } = useTranslation();
  const hasSkillsApi = Boolean(window.electronAPI?.agentSkillsStatus);
  const [status, setStatus] = useState<AgentSkillsStatusResult | null>(null);
  const [loading, setLoading] = useState(hasSkillsApi);
  const [refreshing, setRefreshing] = useState(false);
  const [loadFailed, setLoadFailed] = useState(false);
  const requestIdRef = useRef(0);
  const hasLoadedRef = useRef(false);

  const loadStatus = useCallback(async (isRefresh = false): Promise<void> => {
    const fetchStatus = window.electronAPI?.agentSkillsStatus;
    if (!fetchStatus) return;

    const requestId = ++requestIdRef.current;
    if (isRefresh) {
      setRefreshing(true);
    } else {
      setLoading(true);
    }

    try {
      const next = await fetchStatus(isRefresh ? { refresh: true } : undefined);
      if (requestId !== requestIdRef.current) return;
      if (next) {
        hasLoadedRef.current = true;
        setStatus(next);
        setLoadFailed(false);
      } else {
        setLoadFailed(true);
      }
    } catch {
      if (requestId === requestIdRef.current) {
        setLoadFailed(true);
      }
    } finally {
      if (requestId === requestIdRef.current) {
        setLoading(false);
        setRefreshing(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!active) return;

    void loadStatus(hasLoadedRef.current);
    const onFocus = () => {
      void loadStatus(true);
    };
    window.addEventListener?.("focus", onFocus);
    return () => {
      requestIdRef.current += 1;
      window.removeEventListener?.("focus", onFocus);
    };
  }, [active, loadStatus]);

  return (
    <IntegrationsPane
      title={title}
      description={t("integrations.cli.description")}
      docsUrl={CLI_DOCS_URL}
    >
      <div>
        <div className="flex items-center justify-between gap-2">
          <SectionLabel>{t("integrations.cli.installLabel")}</SectionLabel>
          {(status || loadFailed) && (
            <div className="flex items-center gap-1.5 mb-2">
              {status &&
                (status.cli.onPath ? (
                  <Badge
                    variant="success"
                    title={status.cli.resolvedPath ?? undefined}
                    className="text-[10px] px-1.5 py-0 font-normal gap-1"
                  >
                    <Check className="h-2.5 w-2.5" />
                    {t("integrations.cli.pathStatus.found")}
                  </Badge>
                ) : (
                  <Badge variant="outline" className="text-[10px] px-1.5 py-0 font-normal">
                    {t("integrations.cli.pathStatus.notFound")}
                  </Badge>
                ))}
              <button
                type="button"
                aria-label={t("integrations.cli.pathStatus.refresh")}
                title={t("integrations.cli.pathStatus.refresh")}
                onClick={() => void loadStatus(true)}
                disabled={refreshing}
                className="inline-flex h-6 w-6 items-center justify-center rounded text-secondary hover:text-primary hover:bg-state-hover outline-none focus-visible:ring-2 focus-visible:ring-focus/40 transition-colors cursor-pointer disabled:opacity-50"
              >
                <RefreshCw className={`h-3 w-3 ${refreshing ? "animate-spin" : ""}`} />
              </button>
            </div>
          )}
        </div>
        <CopyableCommand command={INSTALL_CMD} />
        {status && !status.cli.onPath && (
          <p className="text-[11px] text-secondary/75 mt-1.5 ps-1 leading-relaxed">
            {t("integrations.cli.nodeRequirement")}
          </p>
        )}
      </div>

      {hasSkillsApi && (
        <AgentSkillsSection
          status={status}
          loading={loading}
          loadFailed={loadFailed}
          apiRestriction={apiRestriction}
          onRefresh={() => loadStatus(true)}
        />
      )}

      <div className="grid gap-3 @min-[56rem]:grid-cols-2">
        <SettingsPanel>
          <SettingsPanelRow className="space-y-2.5">
            <div>
              <div className="flex h-[18px] items-center gap-1.5">
                <h3 className="text-xs font-semibold text-primary">
                  {t("integrations.cli.local.label")}
                </h3>
                <Badge variant="outline" className="text-[10px] px-1.5 py-0 font-normal">
                  {t("integrations.cli.local.freeBadge")}
                </Badge>
              </div>
              <p className="text-xs text-secondary/70 mt-0.5 leading-relaxed">
                {t("integrations.cli.local.description")}
              </p>
            </div>
            <CopyableCommand command={LOCAL_EXAMPLE} />
          </SettingsPanelRow>
        </SettingsPanel>

        <SettingsPanel>
          <SettingsPanelRow className="space-y-2.5">
            <div>
              <div className="flex h-[18px] items-center gap-1.5">
                <h3 className="text-xs font-semibold text-primary">
                  {t("integrations.cli.cloud.label")}
                </h3>
                {!isPaid && !apiRestriction && (
                  <Badge variant="outline" className="text-[10px] px-1.5 py-0 font-normal">
                    {t("integrations.plan.pro")}
                  </Badge>
                )}
              </div>
              {!apiRestriction && (
                <p className="text-xs text-secondary/70 mt-0.5 leading-relaxed">
                  {isPaid
                    ? t("integrations.cli.cloud.description")
                    : t("integrations.cli.cloud.proRequired")}
                </p>
              )}
            </div>
            {apiRestriction ? (
              <ApiAccessNotice restriction={apiRestriction} />
            ) : isPaid ? (
              <CopyableCommand command={CLOUD_LOGIN_CMD} />
            ) : (
              <Button size="sm" onClick={onUpgrade}>
                {t("integrations.cli.viewPlans")}
              </Button>
            )}
          </SettingsPanelRow>
        </SettingsPanel>
      </div>
    </IntegrationsPane>
  );
}
