import { useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Check } from "../icons";
import { Badge } from "../ui/badge";
import { BIDI_VALUE_TOKEN, BidiInterpolatedText } from "../ui/BidiInterpolatedText";
import { Button } from "../ui/button";
import { ConfirmDialog } from "../ui/dialog";
import { SectionLabel, SettingsPanel, SettingsPanelRow } from "../ui/SettingsSection";
import { useToast } from "../ui/useToast";
import type { ApiAccessRestriction } from "../../stores/policyRules";
import type {
  AgentSkillActionError,
  AgentSkillAgentId,
  AgentSkillAgentStatus,
  AgentSkillId,
  AgentSkillsStatusResult,
} from "../../types/electron";
import { ApiAccessNotice } from "./ApiAccessNotice";

interface AgentSkillsSectionProps {
  status: AgentSkillsStatusResult | null;
  loading: boolean;
  loadFailed: boolean;
  apiRestriction: ApiAccessRestriction | null;
  onRefresh: () => Promise<void>;
}

interface PendingOverwrite {
  agentId: AgentSkillAgentId;
  agentName: string;
  skillId: AgentSkillId;
  displayPath: string;
}

const SKILL_OPTIONS: Array<{ id: AgentSkillId; labelKey: string }> = [
  { id: "openwhispr-cli", labelKey: "integrations.cli.agentSkill.skills.cli" },
  { id: "openwhispr-api", labelKey: "integrations.cli.agentSkill.skills.api" },
];

const LOADING_SKELETON_ROWS = 4;

function errorTranslationKey(error?: AgentSkillActionError): string {
  switch (error) {
    case "permission":
      return "integrations.cli.agentSkill.errors.permission";
    case "noSpace":
      return "integrations.cli.agentSkill.errors.noSpace";
    case "symlink":
      return "integrations.cli.agentSkill.errors.symlink";
    case "invalidTarget":
      return "integrations.cli.agentSkill.errors.invalidTarget";
    case "unavailable":
      return "integrations.cli.agentSkill.errors.unavailable";
    default:
      return "integrations.cli.agentSkill.errors.unknown";
  }
}

export function AgentSkillsSection({
  status,
  loading,
  loadFailed,
  apiRestriction,
  onRefresh,
}: AgentSkillsSectionProps): ReactElement {
  const { t } = useTranslation();
  const { toast } = useToast();
  const [selectedSkill, setSelectedSkill] = useState<AgentSkillId>("openwhispr-cli");
  const [busyKeys, setBusyKeys] = useState<ReadonlySet<string>>(() => new Set());
  const [pendingOverwrite, setPendingOverwrite] = useState<PendingOverwrite | null>(null);

  const skillAvailable = status?.skills[selectedSkill]?.available ?? false;

  const setBusy = (actionKey: string, busy: boolean): void => {
    setBusyKeys((prev) => {
      const next = new Set(prev);
      if (busy) {
        next.add(actionKey);
      } else {
        next.delete(actionKey);
      }
      return next;
    });
  };

  const handleInstall = async (
    agent: AgentSkillAgentStatus,
    skillId: AgentSkillId,
    overwrite: boolean
  ): Promise<void> => {
    const install = window.electronAPI?.agentSkillsInstall;
    if (!install) return;

    const actionKey = `${agent.id}:${skillId}`;
    setBusy(actionKey, true);
    try {
      const result = await install(agent.id, skillId, { overwrite });
      if (!("error" in result)) {
        toast({
          title: t(
            overwrite
              ? "integrations.cli.agentSkill.updatedToast"
              : "integrations.cli.agentSkill.installedToast",
            { agent: agent.name }
          ),
          variant: "success",
          duration: 2500,
        });
        await onRefresh();
        return;
      }

      if (result.error === "exists" && !overwrite) {
        setPendingOverwrite({
          agentId: agent.id,
          agentName: agent.name,
          skillId,
          displayPath: result.displayPath ?? agent.statuses[skillId].displayPath,
        });
        return;
      }

      toast({
        title: t(errorTranslationKey(result.error)),
        variant: "destructive",
        duration: 4000,
      });
    } catch {
      toast({
        title: t("integrations.cli.agentSkill.errors.unknown"),
        variant: "destructive",
        duration: 4000,
      });
    } finally {
      setBusy(actionKey, false);
    }
  };

  const handleRemove = async (
    agent: AgentSkillAgentStatus,
    skillId: AgentSkillId
  ): Promise<void> => {
    const remove = window.electronAPI?.agentSkillsRemove;
    if (!remove) return;

    const actionKey = `${agent.id}:${skillId}`;
    setBusy(actionKey, true);
    try {
      const result = await remove(agent.id, skillId);
      if (!("error" in result)) {
        if (result.removed) {
          toast({
            title: t("integrations.cli.agentSkill.removedToast", { agent: agent.name }),
            variant: "success",
            duration: 2500,
          });
        }
        await onRefresh();
        return;
      }

      toast({
        title: t(errorTranslationKey(result.error)),
        variant: "destructive",
        duration: 4000,
      });
    } catch {
      toast({
        title: t("integrations.cli.agentSkill.errors.unknown"),
        variant: "destructive",
        duration: 4000,
      });
    } finally {
      setBusy(actionKey, false);
    }
  };

  const confirmOverwrite = (): void => {
    if (!pendingOverwrite || !status) return;
    const targetAgent = status.agents.find((agent) => agent.id === pendingOverwrite.agentId);
    const { skillId } = pendingOverwrite;
    setPendingOverwrite(null);
    if (targetAgent) {
      void handleInstall(targetAgent, skillId, true);
    }
  };

  return (
    <div>
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SectionLabel>{t("integrations.cli.agentSkill.label")}</SectionLabel>
        <div
          role="group"
          aria-label={t("integrations.cli.agentSkill.skillToggleLabel")}
          className="inline-flex items-center rounded-md border border-default bg-surface-secondary p-0.5 mb-2"
        >
          {SKILL_OPTIONS.map((option) => {
            const active = selectedSkill === option.id;
            return (
              <button
                key={option.id}
                type="button"
                aria-pressed={active}
                onClick={() => setSelectedSkill(option.id)}
                className={`px-2 py-0.5 text-[11px] font-medium rounded-sm outline-none focus-visible:ring-2 focus-visible:ring-focus/40 transition-colors cursor-pointer ${
                  active
                    ? "bg-surface-primary text-primary shadow-xs"
                    : "text-secondary hover:text-primary"
                }`}
              >
                {t(option.labelKey)}
              </button>
            );
          })}
        </div>
      </div>

      <p className="text-xs text-secondary/80 leading-relaxed ps-1 mb-2">
        {t(
          selectedSkill === "openwhispr-cli"
            ? "integrations.cli.agentSkill.cliDescription"
            : "integrations.cli.agentSkill.apiDescription"
        )}
      </p>

      {selectedSkill === "openwhispr-api" && apiRestriction && (
        <div className="mb-2">
          <ApiAccessNotice restriction={apiRestriction} />
        </div>
      )}

      {status && !skillAvailable && (
        <p className="text-xs text-amber mb-2 ps-1">
          {t("integrations.cli.agentSkill.errors.unavailable")}
        </p>
      )}

      {status ? (
        <SettingsPanel>
          {status.agents.map((agent) => {
            const target = agent.statuses[selectedSkill];
            const isBusy = busyKeys.has(`${agent.id}:${selectedSkill}`);
            return (
              <SettingsPanelRow key={agent.id}>
                <div
                  data-agent-id={agent.id}
                  className="flex flex-wrap items-center justify-between gap-3"
                >
                  <div className="min-w-0 flex-1 basis-52">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs font-medium text-primary">{agent.name}</span>
                      {target.state === "installed" && (
                        <Badge
                          variant="success"
                          className="text-[10px] px-1.5 py-0 font-normal gap-1"
                        >
                          <Check className="h-2.5 w-2.5" />
                          {t("integrations.cli.agentSkill.status.installed")}
                        </Badge>
                      )}
                      {target.state === "outdated" && (
                        <Badge variant="warning" className="text-[10px] px-1.5 py-0 font-normal">
                          {t("integrations.cli.agentSkill.status.updateAvailable")}
                        </Badge>
                      )}
                      {target.state === "symlink" && (
                        <Badge variant="outline" className="text-[10px] px-1.5 py-0 font-normal">
                          {t("integrations.cli.agentSkill.status.symlink")}
                        </Badge>
                      )}
                      {target.state === "invalid" && (
                        <Badge variant="outline" className="text-[10px] px-1.5 py-0 font-normal">
                          {t("integrations.cli.agentSkill.status.invalid")}
                        </Badge>
                      )}
                      {target.state === "not_installed" && (
                        <span className="text-[11px] text-secondary/70">
                          {t("integrations.cli.agentSkill.status.notInstalled")}
                        </span>
                      )}
                    </div>
                    <p className="text-[11px] text-secondary/70 font-mono truncate mt-0.5 text-start">
                      <bdi dir="ltr">{target.displayPath}</bdi>
                    </p>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    {target.state === "not_installed" && (
                      <Button
                        size="sm"
                        variant="outline"
                        aria-label={t("integrations.cli.agentSkill.installAria", {
                          agent: agent.name,
                        })}
                        disabled={isBusy || !skillAvailable}
                        onClick={() => void handleInstall(agent, selectedSkill, false)}
                      >
                        {t("integrations.cli.agentSkill.install")}
                      </Button>
                    )}
                    {target.state === "outdated" && (
                      <>
                        <Button
                          size="sm"
                          variant="outline"
                          aria-label={t("integrations.cli.agentSkill.updateAria", {
                            agent: agent.name,
                          })}
                          disabled={isBusy || !skillAvailable}
                          onClick={() => void handleInstall(agent, selectedSkill, false)}
                        >
                          {t("integrations.cli.agentSkill.update")}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
                          aria-label={t("integrations.cli.agentSkill.removeAria", {
                            agent: agent.name,
                          })}
                          disabled={isBusy}
                          onClick={() => void handleRemove(agent, selectedSkill)}
                        >
                          {t("integrations.cli.agentSkill.remove")}
                        </Button>
                      </>
                    )}
                    {target.state === "installed" && (
                      <Button
                        size="sm"
                        variant="ghost"
                        aria-label={t("integrations.cli.agentSkill.removeAria", {
                          agent: agent.name,
                        })}
                        disabled={isBusy}
                        onClick={() => void handleRemove(agent, selectedSkill)}
                      >
                        {t("integrations.cli.agentSkill.remove")}
                      </Button>
                    )}
                  </div>
                </div>
              </SettingsPanelRow>
            );
          })}
        </SettingsPanel>
      ) : loading ? (
        <SettingsPanel aria-busy="true">
          {Array.from({ length: LOADING_SKELETON_ROWS }).map((_, index) => (
            <SettingsPanelRow key={index}>
              <div className="flex items-center justify-between gap-3 py-0.5">
                <div className="space-y-1.5 flex-1">
                  <div className="h-3.5 w-24 rounded bg-surface-tertiary/70 animate-pulse" />
                  <div className="h-3 w-48 rounded bg-surface-secondary animate-pulse" />
                </div>
                <div className="h-7 w-16 rounded bg-surface-secondary animate-pulse" />
              </div>
            </SettingsPanelRow>
          ))}
        </SettingsPanel>
      ) : loadFailed ? (
        <SettingsPanel>
          <SettingsPanelRow>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <p className="text-xs text-secondary">{t("integrations.cli.agentSkill.loadError")}</p>
              <Button size="sm" variant="outline" onClick={() => void onRefresh()}>
                {t("integrations.cli.agentSkill.retry")}
              </Button>
            </div>
          </SettingsPanelRow>
        </SettingsPanel>
      ) : null}

      <ConfirmDialog
        open={pendingOverwrite !== null}
        onOpenChange={(open) => {
          if (!open) setPendingOverwrite(null);
        }}
        variant="destructive"
        title={
          <BidiInterpolatedText
            text={t("integrations.cli.agentSkill.overwriteTitle", { agent: BIDI_VALUE_TOKEN })}
            value={pendingOverwrite?.agentName ?? ""}
          />
        }
        description={
          <BidiInterpolatedText
            text={t("integrations.cli.agentSkill.overwriteDescription", {
              path: BIDI_VALUE_TOKEN,
            })}
            value={pendingOverwrite?.displayPath ?? ""}
          />
        }
        confirmText={t("integrations.cli.agentSkill.overwriteConfirm")}
        cancelText={t("common.cancel")}
        onConfirm={confirmOverwrite}
      />
    </div>
  );
}
