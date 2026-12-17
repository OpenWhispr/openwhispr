import React, { useEffect, useMemo } from "react";
import { useStore } from "zustand";
import type { SettingsNavigationStore } from "../stores/settingsNavigationStore";
import { useTranslation } from "react-i18next";
import { useShallow } from "zustand/react/shallow";
import {
  Sliders,
  Mic,
  Brain,
  UserCircle,
  Wrench,
  Keyboard,
  Shield,
  ShieldCheck,
  Users,
  SquareSparkle,
  Settings,
  Office,
  HelpCircle,
} from "./icons";
import SidebarModal, { type SidebarItem } from "./ui/SidebarModal";
import SettingsPage from "./SettingsPage";
import {
  buildSettingsNav,
  resolveSettingsSection,
  type SettingsSectionType,
} from "../lib/settingsNav";

export type { SettingsSectionType };

const SECTION_ICONS: Record<SettingsSectionType, React.ComponentType<{ className?: string }>> = {
  general: Sliders,
  toneStyle: SquareSparkle,
  hotkeys: Keyboard,
  speechToText: Mic,
  llms: Brain,
  privacyData: Shield,
  system: Wrench,
  help: HelpCircle,
};

interface SettingsModalProps {
  navigation: SettingsNavigationStore;
  onOpenChange: (open: boolean) => void;
}

export default function SettingsModal({
  navigation,
  onOpenChange,
}: SettingsModalProps): React.ReactElement | null {
  const requestedSection = useStore(navigation, (state) => state.section);
  const requestedSubTab = useStore(navigation, (state) => state.requestedSubTab);
  const openSettings = useStore(navigation, (state) => state.openSettings);
  // Takes the user to a teamspace in Notes; the control panel closes Settings.
  const { t } = useTranslation();
const nav=useMemo(buildSettingsNav,[]);

  const sidebarItems: SidebarItem<SettingsSectionType>[] = useMemo(
    () =>
      nav.map(({ id, group }) => ({
        id,
        label: t(`settingsModal.sections.${id}.label`),
        icon: SECTION_ICONS[id],
        description: t(`settingsModal.sections.${id}.description`),
        group: t(`settingsModal.groups.${group}`),
      })),
    [nav, t]
  );

  const activeSection =
    requestedSection && !nav.some((entry) => entry.id === requestedSection)
      ? resolveSettingsSection(requestedSection, nav)
      : requestedSection;
  useEffect(() => {
    if (!activeSection || activeSection === requestedSection) return;
    openSettings(activeSection);
  }, [activeSection, requestedSection, openSettings]);

  const handleSectionChange = (section: SettingsSectionType, subTab?: string): void => {
    if (section !== requestedSection || subTab !== undefined) openSettings(section, subTab);
  };

  if (!activeSection) return null;

  return (
    <SidebarModal<SettingsSectionType>
      open
      onOpenChange={onOpenChange}
      title={t("settingsModal.title")}
      sidebarItems={sidebarItems}
      activeSection={activeSection}
      onSectionChange={handleSectionChange}
    >
      <SettingsPage
        navigation={navigation}
        activeSection={activeSection}
        onNavigateToSection={handleSectionChange}
        initialSubTab={requestedSubTab ?? undefined}
      />
    </SidebarModal>
  );
}
