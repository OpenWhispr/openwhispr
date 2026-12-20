import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { Badge } from "../ui/badge";
import { SettingsPanel, SettingsPanelRow, SettingsRow, SectionHeader } from "../ui/SettingsSection";
import { KeepAlive } from "./KeepAlive";

const isDevelopment = import.meta.env.DEV;

function AppVersion() {
  const { t } = useTranslation();
  const [version, setVersion] = useState("");

  useEffect(() => {
    let mounted = true;
    window.electronAPI
      ?.getAppVersion?.()
      .then((result) => {
        if (mounted && result?.version) setVersion(result.version);
      })
      .catch(() => {});
    return () => {
      mounted = false;
    };
  }, []);

  return (
    <div>
      <SectionHeader title={t("settingsPage.general.version.title")} />
      <SettingsPanel>
        <SettingsPanelRow>
          <SettingsRow
            label={t("settingsPage.general.version.currentVersion")}
            description={isDevelopment ? t("settingsPage.general.version.devMode") : undefined}
          >
            <div className="flex items-center gap-2.5">
              <span dir="ltr" className="text-xs tabular-nums text-secondary font-mono">
                {version || t("settingsPage.general.version.versionPlaceholder")}
              </span>
              {isDevelopment && (
                <Badge variant="warning">{t("settingsPage.general.version.devBadge")}</Badge>
              )}
            </div>
          </SettingsRow>
        </SettingsPanelRow>
      </SettingsPanel>
    </div>
  );
}

export default function AppVersionKeepAlive({ active }: { active: boolean }) {
  return (
    <KeepAlive active={active}>
      <AppVersion />
    </KeepAlive>
  );
}
