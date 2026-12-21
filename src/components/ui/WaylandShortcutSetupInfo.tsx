import { useTranslation } from "react-i18next";
import { Info } from "../icons";
import { InfoBox } from "./InfoBox";
import { CopyableCommand } from "./CopyableCommand";

interface WaylandShortcutSetupInfoProps {
  /** Null when the caller shows the commands itself. */
  command?: string | null;
  description?: string;
  className?: string;
}

export default function WaylandShortcutSetupInfo({
  command = "open-whispr --toggle-dictation",
  description,
  className = "mt-3",
}: WaylandShortcutSetupInfoProps) {
  const { t } = useTranslation();

  return (
    <InfoBox variant="warning" className={className}>
      <div className="flex items-start gap-3">
        <Info className="w-5 h-5 flex-shrink-0 mt-0.5 text-amber-solid" />
        <div className="flex-1 min-w-0">
          <h3 className="font-semibold text-sm text-amber">
            {t("settingsPage.general.hotkey.waylandXWaylandOnlyTitle")}
          </h3>
          <p className="text-xs mt-1 text-amber">
            {description ?? t("settingsPage.general.hotkey.waylandXWaylandOnlyDescription")}
          </p>
          {command && <CopyableCommand command={command} className="mt-2.5" />}
          <p className="text-xs mt-3 text-amber">
            {t("settingsPage.general.hotkey.waylandInputGroupOption")}
          </p>
          <CopyableCommand command="sudo usermod -aG input $USER" className="mt-2" />
        </div>
      </div>
    </InfoBox>
  );
}
