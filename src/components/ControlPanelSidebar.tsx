import React, { useState } from "react";
import { useStore } from "zustand";
import { Gift, Lock, Settings, ShieldCheck, HelpCircle, Sparkles, Star, X, Zap } from "./icons";
import logoIcon from "../assets/icon.png";
import githubMark from "../assets/icons/github.svg";
import { useTranslation } from "react-i18next";
import { cn } from "./lib/utils";
import { Button } from "./ui/button";
import WorkspaceSwitcher from "./WorkspaceSwitcher";
import { useGitHubStarNudge } from "../hooks/useGitHubStarNudge";
import { sidebarCards } from "../lib/githubStarNudge";
import { GITHUB_REPO_URL } from "../lib/support";
import type { UpsellDecision } from "../lib/upsell";
import type { SettingsNavigationStore } from "../stores/settingsNavigationStore";
import { openExternalLink } from "../utils/externalLinks";
import { useControlPanelNavItems, type ControlPanelView } from "./controlPanelNav";

export type { ControlPanelView };

const rowIconClass =
  "shrink-0 text-primary/70 group-hover:text-primary/90 dark:text-primary/65 dark:group-hover:text-primary/85 transition-colors duration-150";
const rowLabelClass =
  "min-w-0 truncate text-[13px] text-primary/90 group-hover:text-primary dark:text-primary/85 transition-colors duration-150";
const rowButtonClass =
  "group flex items-center gap-2.5 w-full h-8 px-2.5 rounded-md text-start outline-none hover:bg-text-primary/4 focus-visible:ring-1 focus-visible:ring-brand-solid/30 transition-colors duration-150";

interface ControlPanelSidebarProps {
  activeView: ControlPanelView;
  chatNeedsAttention?: boolean;
  onViewChange: (view: ControlPanelView) => void;
  onOpenSettings: () => void;
  onOpenHelp: () => void;
  onOpenReferrals?: () => void;
  onUpgrade?: () => void;
  isOverLimit?: boolean;
  isSignedIn?: boolean;
  upsell: UpsellDecision;
  updateAction?: React.ReactNode;
  settingsNavigation: SettingsNavigationStore;
  /** False when the layout has no room for it; the intro also waits while Settings is open. */
  workspaceIntroAllowed?: boolean;
  joinableCount?: number;
  actionableJoinableCount?: number;
  onOpenJoinWorkspaces?: () => void;
  finishSetup?: {
    resolvedCount: number;
    totalCount: number;
    hasOpened: boolean;
  };
}

export default function ControlPanelSidebar({
  activeView,
  chatNeedsAttention = false,
  onViewChange,
  onOpenSettings,
  onOpenHelp,
  onOpenReferrals,
  onUpgrade,
  isOverLimit,
  isSignedIn,
  upsell,
  updateAction,
  settingsNavigation,
  workspaceIntroAllowed = false,
  joinableCount = 0,
  actionableJoinableCount = 0,
  onOpenJoinWorkspaces,
  finishSetup,
}: ControlPanelSidebarProps) {
  const { t } = useTranslation();
  // Subscribed here, not in ControlPanel, so opening Settings re-renders only the sidebar.
  const settingsOpen = useStore(settingsNavigation, (state) => state.section !== null);
  const [upgradeDismissed, setUpgradeDismissed] = useState(
    () => localStorage.getItem("upgradeProDismissed") === "true"
  );

  const starNudge = useGitHubStarNudge(Boolean(isSignedIn));
  const localStar = starNudge.nudge === "local";

  const showLimitBanner = upsell === "show" && Boolean(isSignedIn) && Boolean(isOverLimit);
  const cards = sidebarCards({
    nudge: starNudge.nudge,
    upsell,
    upgradeDismissed,
    limitReached: showLimitBanner,
  });

  const navItems = useControlPanelNavItems();

  return (
    <div className="w-48 h-full shrink-0 flex flex-col bg-surface-secondary">
      <div
        className="w-full h-10 shrink-0"
        style={{ WebkitAppRegion: "drag" } as React.CSSProperties}
      />

      <div className="scrollbar-hidden flex min-h-0 flex-1 flex-col overflow-y-auto">
        <nav className="flex flex-col gap-0.5 px-2 pt-2 pb-2">
          {navItems.map((item) => {
            const Icon = item.icon;
            const isActive = activeView === item.id;

            return (
              <button
                key={item.id}
                onClick={() => onViewChange(item.id)}
                className={cn(
                  "group relative flex items-center gap-2.5 w-full h-8 px-2.5 rounded-md outline-none transition-colors duration-150 text-start",
                  "focus-visible:ring-1 focus-visible:ring-brand-solid/30",
                  isActive
                    ? "bg-brand-solid/8 dark:bg-brand-solid/10"
                    : "hover:bg-text-primary/4 active:bg-text-primary/6"
                )}
              >
                <Icon
                  size={16}
                  className={cn(
                    "shrink-0 transition-colors duration-150",
                    isActive
                      ? "text-brand-solid"
                      : "text-primary/70 group-hover:text-primary/90 dark:text-primary/65 dark:group-hover:text-primary/85"
                  )}
                />
                <span
                  className={cn(
                    "min-w-0 truncate text-[13px] transition-colors duration-150",
                    isActive
                      ? "text-primary font-medium"
                      : "text-primary/90 group-hover:text-primary dark:text-primary/85"
                  )}
                >
                  {item.label}
                </span>
                {item.id === "chat" && chatNeedsAttention && (
                  <span
                    role="status"
                    aria-label={t("agentWindow.waitingForAnswer")}
                    title={t("agentWindow.waitingForAnswer")}
                    className="ms-auto size-1.5 shrink-0 rounded-full bg-brand-solid"
                  />
                )}
              </button>
            );
          })}

          {finishSetup && finishSetup.totalCount > 0 && (
            <div className="pt-2">
              <button
                type="button"
                onClick={() => onViewChange("finish-setup")}
                aria-current={activeView === "finish-setup" ? "page" : undefined}
                className={cn(
                  "group flex w-full flex-col gap-1.5 rounded-xl border px-2.5 py-2 text-start outline-none transition-colors duration-150",
                  "focus-visible:ring-1 focus-visible:ring-brand-solid/40",
                  activeView === "finish-setup"
                    ? "border-transparent bg-brand-solid/10 text-primary dark:bg-brand-solid/14"
                    : finishSetup.hasOpened
                      ? "border-transparent bg-transparent text-primary/90 hover:bg-text-primary/4 active:bg-text-primary/6"
                      : "border-brand-solid/30 bg-brand-solid/12 text-brand hover:bg-brand-solid/18 dark:border-brand-solid/35 dark:bg-brand-solid/16 dark:hover:bg-brand-solid/22"
                )}
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <Sparkles
                    size={14}
                    aria-hidden="true"
                    className={cn(
                      "shrink-0 transition-colors duration-150",
                      activeView === "finish-setup" || !finishSetup.hasOpened
                        ? "text-brand-solid"
                        : "text-primary/70 group-hover:text-primary/90 dark:text-primary/65 dark:group-hover:text-primary/85"
                    )}
                  />
                  <span
                    className={cn(
                      "text-xs leading-snug transition-colors duration-150",
                      activeView === "finish-setup" || !finishSetup.hasOpened
                        ? "font-medium text-primary"
                        : "font-normal text-primary/90 group-hover:text-primary dark:text-primary/85"
                    )}
                  >
                    {t("finishSetup.title")}
                  </span>
                </span>
                <span className="sr-only">
                  {t("finishSetup.progressCount", {
                    done: finishSetup.resolvedCount,
                    total: finishSetup.totalCount,
                  })}
                </span>
                <span
                  aria-hidden="true"
                  className={cn(
                    "block h-1 w-full overflow-hidden rounded-full",
                    activeView === "finish-setup" || !finishSetup.hasOpened
                      ? "bg-brand-solid/20"
                      : "bg-surface-tertiary"
                  )}
                >
                  <span
                    className="block h-full rounded-full bg-brand-solid transition-all duration-300"
                    style={{
                      width: `${Math.round((finishSetup.resolvedCount / finishSetup.totalCount) * 100)}%`,
                    }}
                  />
                </span>
              </button>
            </div>
          )}
        </nav>

        <div className="flex-1" />

        {showLimitBanner && (
          <div className="px-2 pb-2">
            <div className="rounded-lg border border-red-solid/25 bg-red-solid/5 dark:bg-red-solid/10 p-3">
              <div className="flex flex-col items-center text-center">
                <img src={logoIcon} alt="" className="w-7 h-7 rounded-md mb-2" />
                <p className="text-xs font-medium text-primary mb-0.5">
                  {t("sidebar.limitReached")}
                </p>
                <p className="text-[11px] leading-snug text-secondary mb-2.5">
                  {t("sidebar.limitReachedDescription")}
                </p>
                <Button size="sm" onClick={onUpgrade} className="h-7 w-full text-xs">
                  {t("sidebar.viewPlans")}
                </Button>
              </div>
            </div>
          </div>
        )}

        {cards.star && (
          <div className="px-2 pb-2">
            <div className="relative rounded-xl bg-surface-primary p-3">
              <button
                onClick={starNudge.finish}
                aria-label={t("common.dismiss")}
                className="absolute top-2 end-2 p-0.5 rounded-sm text-secondary hover:text-primary hover:bg-state-hover transition-colors"
              >
                <X size={12} />
              </button>
              <span className="mb-2.5 grid size-7 place-items-center rounded-md bg-surface-tertiary">
                <img
                  src={githubMark}
                  alt=""
                  aria-hidden="true"
                  draggable={false}
                  className="size-4 select-none icon-monochrome"
                />
              </span>
              <p className="text-[13px] font-semibold text-primary mb-0.5">
                {t(localStar ? "sidebar.githubStar.localTitle" : "sidebar.githubStar.title")}
              </p>
              <p className="text-xs leading-snug text-secondary mb-2.5">
                {t(localStar ? "sidebar.githubStar.localBody" : "sidebar.githubStar.body")}
              </p>
              <Button
                size="sm"
                variant="secondary"
                onClick={() => {
                  openExternalLink(GITHUB_REPO_URL);
                  starNudge.finish();
                }}
                className="h-7 w-full text-xs"
              >
                <Star size={12} />
                {t("sidebar.githubStar.action")}
              </Button>
            </div>
          </div>
        )}

        {cards.upgrade && (
          <div className="px-2 pb-2">
            <div className="relative rounded-xl border border-accent-solid/25 dark:border-accent-solid/40 bg-surface-primary bg-gradient-to-b from-accent-solid/15 via-accent-solid/5 to-transparent dark:from-accent-solid/30 dark:via-accent-solid/10 p-3">
              <button
                onClick={() => {
                  setUpgradeDismissed(true);
                  localStorage.setItem("upgradeProDismissed", "true");
                }}
                aria-label={t("common.dismiss")}
                className="absolute top-2 end-2 p-0.5 rounded-sm text-secondary hover:text-primary hover:bg-state-hover transition-colors"
              >
                <X size={12} />
              </button>
              <img src={logoIcon} alt="" className="w-7 h-7 rounded-md mb-2.5" />
              <p className="text-[13px] font-semibold text-primary mb-0.5">
                {t("sidebar.upgradeTitle")}
              </p>
              <p className="text-xs leading-snug text-secondary mb-2.5">
                {t("sidebar.upgradeDescription")}
              </p>
              <div className="space-y-1.5 mb-3">
                {(
                  [
                    [Zap, t("sidebar.upgradeInstantSetup")],
                    [Lock, t("sidebar.upgradeZeroRetention")],
                    [ShieldCheck, t("sidebar.upgradeEnterpriseSecurity")],
                  ] as const
                ).map(([Icon, label]) => (
                  <div key={label} className="flex items-start gap-1.5">
                    <Icon size={12} className="shrink-0 mt-px text-primary/60" />
                    <span className="text-[11px] leading-snug text-primary/80">{label}</span>
                  </div>
                ))}
              </div>
              <Button size="sm" onClick={onUpgrade} className="h-7 w-full text-xs">
                {t("sidebar.learnMore")}
              </Button>
            </div>
          </div>
        )}
      </div>

      <div className="shrink-0 px-2 pb-2 space-y-0.5">
        {updateAction && (
          <div className="px-1 pb-1" style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}>
            {updateAction}
          </div>
        )}

        {isSignedIn && onOpenReferrals && (
          <button
            onClick={onOpenReferrals}
            aria-label={t("sidebar.referral")}
            className={rowButtonClass}
          >
            <Gift size={16} className={rowIconClass} />
            <span className={rowLabelClass}>{t("sidebar.referral")}</span>
          </button>
        )}

        <button
          onClick={onOpenSettings}
          aria-label={t("sidebar.settings")}
          className={rowButtonClass}
        >
          <Settings size={16} className={rowIconClass} />
          <span className={rowLabelClass}>{t("sidebar.settings")}</span>
        </button>

        <button onClick={onOpenHelp} aria-label={t("sidebar.getHelp")} className={rowButtonClass}>
          <HelpCircle size={16} className={rowIconClass} />
          <span className={rowLabelClass}>{t("sidebar.getHelp")}</span>
        </button>

        <div className="pt-1">
          <WorkspaceSwitcher
            introAllowed={workspaceIntroAllowed && !settingsOpen}
            joinableCount={joinableCount}
            actionableJoinableCount={actionableJoinableCount}
            onOpenJoinWorkspaces={onOpenJoinWorkspaces}
          />
        </div>
      </div>
    </div>
  );
}
