import React, { useState } from "react";
import { useStore } from "zustand";
import { Gift, Lock, Settings, ShieldCheck, HelpCircle, Star, X, Zap } from "./icons";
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
  "shrink-0 text-foreground/70 group-hover:text-foreground/90 dark:text-foreground/65 dark:group-hover:text-foreground/85 transition-colors duration-150";
const rowLabelClass =
  "text-[13px] text-foreground/90 group-hover:text-foreground dark:text-foreground/85 dark:group-hover:text-foreground transition-colors duration-150";
const rowButtonClass =
  "group flex items-center gap-2.5 w-full h-8 px-2.5 rounded-md text-start outline-none hover:bg-foreground/4 dark:hover:bg-white/4 focus-visible:ring-1 focus-visible:ring-primary/30 transition-colors duration-150";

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
    <div className="w-48 h-full shrink-0 flex flex-col bg-surface-window">
      <div
        className="w-full h-10 shrink-0"
        style={{ WebkitAppRegion: "drag" } as React.CSSProperties}
      />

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
                "focus-visible:ring-1 focus-visible:ring-primary/30",
                isActive
                  ? "bg-primary/8 dark:bg-primary/10"
                  : "hover:bg-foreground/4 dark:hover:bg-white/4 active:bg-foreground/6"
              )}
            >
              <Icon
                size={16}
                className={cn(
                  "shrink-0 transition-colors duration-150",
                  isActive
                    ? "text-primary"
                    : "text-foreground/70 group-hover:text-foreground/90 dark:text-foreground/65 dark:group-hover:text-foreground/85"
                )}
              />
              <span
                className={cn(
                  "text-[13px] transition-colors duration-150",
                  isActive
                    ? "text-foreground font-medium"
                    : "text-foreground/90 group-hover:text-foreground dark:text-foreground/85 dark:group-hover:text-foreground"
                )}
              >
                {item.label}
              </span>
              {item.id === "chat" && chatNeedsAttention && (
                <span
                  role="status"
                  aria-label={t("agentWindow.waitingForAnswer")}
                  title={t("agentWindow.waitingForAnswer")}
                  className="ms-auto size-1.5 shrink-0 rounded-full bg-primary"
                />
              )}
            </button>
          );
        })}
      </nav>

      <div className="flex-1" />

      {showLimitBanner && (
        <div className="px-2 pb-2">
          <div className="rounded-lg border border-destructive/25 bg-destructive/5 dark:bg-destructive/10 p-3">
            <div className="flex flex-col items-center text-center">
              <img src={logoIcon} alt="" className="w-7 h-7 rounded-md mb-2" />
              <p className="text-xs font-medium text-foreground mb-0.5">
                {t("sidebar.limitReached")}
              </p>
              <p className="text-[11px] leading-snug text-muted-foreground mb-2.5">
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
          <div className="relative rounded-xl bg-card p-3">
            <button
              onClick={starNudge.finish}
              aria-label={t("common.dismiss")}
              className="absolute top-2 end-2 p-0.5 rounded-sm text-muted-foreground hover:text-foreground hover:bg-black/5 dark:hover:bg-white/5 transition-colors"
            >
              <X size={12} />
            </button>
            <span className="mb-2.5 grid size-7 place-items-center rounded-md bg-surface-3">
              <img
                src={githubMark}
                alt=""
                aria-hidden="true"
                draggable={false}
                className="size-4 select-none icon-monochrome"
              />
            </span>
            <p className="text-[13px] font-semibold text-foreground mb-0.5">
              {t(localStar ? "sidebar.githubStar.localTitle" : "sidebar.githubStar.title")}
            </p>
            <p className="text-xs leading-snug text-muted-foreground mb-2.5">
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
          <div className="relative rounded-xl border border-[#6c50e9]/25 dark:border-[#6c50e9]/40 bg-card bg-gradient-to-b from-[#6c50e9]/15 via-[#6c50e9]/5 to-transparent dark:from-[#6c50e9]/30 dark:via-[#6c50e9]/10 p-3">
            <button
              onClick={() => {
                setUpgradeDismissed(true);
                localStorage.setItem("upgradeProDismissed", "true");
              }}
              aria-label={t("common.dismiss")}
              className="absolute top-2 end-2 p-0.5 rounded-sm text-muted-foreground hover:text-foreground hover:bg-black/5 dark:hover:bg-white/5 transition-colors"
            >
              <X size={12} />
            </button>
            <img src={logoIcon} alt="" className="w-7 h-7 rounded-md mb-2.5" />
            <p className="text-[13px] font-semibold text-foreground mb-0.5">
              {t("sidebar.upgradeTitle")}
            </p>
            <p className="text-xs leading-snug text-muted-foreground mb-2.5">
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
                  <Icon size={12} className="shrink-0 mt-px text-foreground/60" />
                  <span className="text-[11px] leading-snug text-foreground/80">{label}</span>
                </div>
              ))}
            </div>
            <Button size="sm" onClick={onUpgrade} className="h-7 w-full text-xs">
              {t("sidebar.learnMore")}
            </Button>
          </div>
        </div>
      )}

      <div className="px-2 pb-2 space-y-0.5">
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
          <WorkspaceSwitcher introAllowed={workspaceIntroAllowed && !settingsOpen} />
        </div>
      </div>
    </div>
  );
}
