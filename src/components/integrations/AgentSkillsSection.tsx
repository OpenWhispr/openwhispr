import { useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Check } from "../icons";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { ConfirmDialog } from "../ui/dialog";
import { SectionLabel, SettingsPanel, SettingsPanelRow } from "../ui/SettingsSection";
import { useToast } from "../ui/useToast";
import type {
  AgentSkillActionError,
  AgentSkillAgentId,
  AgentSkillAgentStatus,
  AgentSkillId,
  AgentSkillsStatusResult,
} from "../../types/electron";

interface AgentSkillsSectionProps {
  status: AgentSkillsStatusResult | null;
  loading: boolean;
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

function errorTranslationKey(error?: AgentSkillActionError): string {
  switch (error) {
    case "permission":
      return "integrations.cli.agentSkill.errors.permission";
    case "noSpace":
      return "integrations.cli.agentSkill.errors.noSpace";
    case "symlink":
      return "integrations.cli.agentSkill.errors.symlink";
    case "unavailable":
      return "integrations.cli.agentSkill.errors.unavailable";
    default:
      return "integrations.cli.agentSkill.errors.unknown";
  }
}

export function AgentSkillsSection({
  status,
  loading,
  onRefresh,
}: AgentSkillsSectionProps): ReactElement | null {
  const { t } = useTranslation();
  const { toast } = useToast();
  const [selectedSkill, setSelectedSkill] = useState<AgentSkillId>("openwhispr-cli");
  const [busyKey, setBusyKey] = useState<string | null>(null);
  const [pendingOverwrite, setPendingOverwrite] = useState<PendingOverwrite | null>(null);

  if (!status && !loading) return null;

  const skillAvailable = status?.skills[selectedSkill]?.available ?? false;

  const handleInstall = async (
    agent: AgentSkillAgentStatus,
    skillId: AgentSkillId,
    overwrite: boolean
  ): Promise<void> => {
    const install = window.electronAPI?.agentSkillsInstall;
    if (!install) return;

    const actionKey = `${agent.id}:${skillId}`;
    setBusyKey(actionKey);
    try {
      const result = await install(agent.id, skillId, { overwrite });
      if (result.ok) {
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
      setBusyKey(null);
    }
  };

  const handleRemove = async (
    agent: AgentSkillAgentStatus,
    skillId: AgentSkillId
  ): Promise<void> => {
    const remove = window.electronAPI?.agentSkillsRemove;
    if (!remove) return;

    const actionKey = `${agent.id}:${skillId}`;
    setBusyKey(actionKey);
    try {
      const result = await remove(agent.id, skillId);
      if (result.ok) {
        toast({
          title: t("integrations.cli.agentSkill.removedToast", { agent: agent.name }),
          variant: "success",
          duration: 2500,
        });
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
      setBusyKey(null);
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
    <div className="space-y-2">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <SectionLabel>{t("integrations.cli.agentSkill.label")}</SectionLabel>
        <div
          role="group"
          aria-label={t("integrations.cli.agentSkill.skillToggleLabel")}
          className="inline-flex items-center rounded-md border border-border/70 dark:border-border-subtle/70 bg-muted/40 dark:bg-surface-2/60 p-0.5 mb-2"
        >
          {SKILL_OPTIONS.map((option) => {
            const active = selectedSkill === option.id;
            return (
              <button
                key={option.id}
                type="button"
                aria-pressed={active}
                onClick={() => setSelectedSkill(option.id)}
                className={`px-2 py-0.5 text-[11px] font-medium rounded-sm transition-colors cursor-pointer ${
                  active
                    ? "bg-background dark:bg-surface-3 text-primary shadow-xs"
                    : "text-secondary hover:text-primary"
                }`}
              >
                {t(option.labelKey)}
              </button>
            );
          })}
        </div>
      </div>

      <p className="text-xs text-secondary/80 leading-relaxed ps-1">
        {t(
          selectedSkill === "openwhispr-cli"
            ? "integrations.cli.agentSkill.cliDescription"
            : "integrations.cli.agentSkill.apiDescription"
        )}
      </p>

      {status ? (
        <SettingsPanel>
          {status.agents.map((agent) => {
            const target = agent.statuses[selectedSkill];
            const isBusy = busyKey === `${agent.id}:${selectedSkill}`;
            return (
              <SettingsPanelRow key={agent.id}>
                <div className="flex flex-wrap items-center justify-between gap-3">
                  <div className="min-w-0 flex-1">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="text-xs font-medium text-primary">{agent.name}</span>
                      {target.state === "installed" && (
                        <Badge
                          variant="outline"
                          className="text-[10px] px-1.5 py-0 font-normal text-emerald-700 dark:text-emerald-400 border-emerald-500/30 bg-emerald-500/5 gap-1"
                        >
                          <Check className="h-2.5 w-2.5" />
                          {t("integrations.cli.agentSkill.status.installed")}
                        </Badge>
                      )}
                      {target.state === "outdated" && (
                        <Badge
                          variant="outline"
                          className="text-[10px] px-1.5 py-0 font-normal text-amber-700 dark:text-amber-400 border-amber-500/30 bg-amber-500/5"
                        >
                          {t("integrations.cli.agentSkill.status.updateAvailable")}
                        </Badge>
                      )}
                      {target.state === "not_installed" && (
                        <span className="text-[11px] text-secondary/70">
                          {t("integrations.cli.agentSkill.status.notInstalled")}
                        </span>
                      )}
                    </div>
                    <p
                      dir="ltr"
                      className="text-[11px] text-secondary/65 font-mono truncate mt-0.5"
                    >
                      {target.displayPath}
                    </p>
                  </div>

                  <div className="flex items-center gap-1.5 shrink-0">
                    {target.state === "not_installed" && (
                      <Button
                        size="sm"
                        variant="outline"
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
                          disabled={isBusy || !skillAvailable}
                          onClick={() => void handleInstall(agent, selectedSkill, false)}
                        >
                          {t("integrations.cli.agentSkill.update")}
                        </Button>
                        <Button
                          size="sm"
                          variant="ghost"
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
      ) : null}

      <ConfirmDialog
        open={pendingOverwrite !== null}
        onOpenChange={(open) => {
          if (!open) setPendingOverwrite(null);
        }}
        title={t("integrations.cli.agentSkill.overwriteTitle", {
          agent: pendingOverwrite?.agentName ?? "",
        })}
        description={t("integrations.cli.agentSkill.overwriteDescription", {
          path: pendingOverwrite?.displayPath ?? "",
        })}
        confirmText={t("integrations.cli.agentSkill.overwriteConfirm")}
        cancelText={t("common.cancel")}
        onConfirm={confirmOverwrite}
      />
    </div>
  );
}
