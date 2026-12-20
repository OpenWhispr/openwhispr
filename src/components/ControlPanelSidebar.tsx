import React from "react";
import { useStore } from "zustand";
import { Settings } from "./icons";
import { useTranslation } from "react-i18next";
import { cn } from "./lib/utils";
import type { SettingsNavigationStore } from "../stores/settingsNavigationStore";
import { useControlPanelNavItems, type ControlPanelView } from "./controlPanelNav";

export type { ControlPanelView };

const rowIconClass =
  "shrink-0 text-primary/70 group-hover:text-primary/90 dark:text-primary/65 dark:group-hover:text-primary/85 transition-colors duration-150";
const rowLabelClass =
  "text-[13px] text-primary/90 group-hover:text-primary dark:text-primary/85 transition-colors duration-150";
const rowButtonClass =
  "group flex items-center gap-2.5 w-full h-8 px-2.5 rounded-md text-start outline-none hover:bg-text-primary/4 focus-visible:ring-1 focus-visible:ring-brand-solid/30 transition-colors duration-150";

interface ControlPanelSidebarProps {
  activeView: ControlPanelView;
  chatNeedsAttention?: boolean;
  onViewChange: (view: ControlPanelView) => void;
  onOpenSettings: () => void;
  updateAction?: React.ReactNode;
  settingsNavigation: SettingsNavigationStore;
  /** False when the layout has no room for it; the intro also waits while Settings is open. */
}

export default function ControlPanelSidebar({
  activeView,
  chatNeedsAttention = false,
  onViewChange,
  onOpenSettings,
  updateAction,
  settingsNavigation,
}: ControlPanelSidebarProps) {
  const { t } = useTranslation();
  // Subscribed here, not in ControlPanel, so opening Settings re-renders only the sidebar.

  const navItems = useControlPanelNavItems();

  return (
    <div className="w-48 h-full shrink-0 flex flex-col bg-surface-secondary">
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
                  "text-[13px] transition-colors duration-150",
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
      </nav>

      <div className="flex-1" />

      <div className="px-2 pb-2 space-y-0.5">
        {updateAction && (
          <div className="px-1 pb-1" style={{ WebkitAppRegion: "no-drag" } as React.CSSProperties}>
            {updateAction}
          </div>
        )}

        <button
          onClick={onOpenSettings}
          aria-label={t("sidebar.settings")}
          className={rowButtonClass}
        >
          <Settings size={16} className={rowIconClass} />
          <span className={rowLabelClass}>{t("sidebar.settings")}</span>
        </button>
      </div>
    </div>
  );
}
