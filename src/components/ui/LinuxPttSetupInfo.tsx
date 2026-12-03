import { useTranslation } from "react-i18next";
import { Info } from "../icons";
import { InfoBox } from "./InfoBox";
import { CopyableCommand } from "./CopyableCommand";

interface LinuxPttSetupInfoProps {
  isAvailable: boolean;
  /**
   * GNOME holds through its shortcuts portal, so Hold already works there.
   * Keyboard access only lets it stop when a modifier is released first.
   */
  releaseOrder?: boolean;
}

export default function LinuxPttSetupInfo({
  isAvailable,
  releaseOrder = false,
}: LinuxPttSetupInfoProps) {
  const { t } = useTranslation();

  if (isAvailable) {
    return null;
  }

  const textClass = releaseOrder ? "text-muted-foreground" : "text-warning dark:text-warning";

  return (
    <InfoBox variant={releaseOrder ? "info" : "warning"} className="mt-3">
      <div className="flex items-start gap-3">
        <Info
          className={`w-6 h-6 flex-shrink-0 mt-0.5 ${
            releaseOrder ? "text-info" : "text-warning dark:text-warning"
          }`}
        />
        <div className="flex-1">
          <h3
            className={`font-semibold ${releaseOrder ? "text-foreground" : "text-warning dark:text-warning"}`}
          >
            {t(
              releaseOrder
                ? "settingsPage.general.hotkey.gnomeHoldSetupTitle"
                : "settingsPage.general.hotkey.linuxPttSetupTitle"
            )}
          </h3>
          <p className={`text-sm mt-1 ${textClass}`}>
            {t(
              releaseOrder
                ? "settingsPage.general.hotkey.gnomeHoldSetupDescription"
                : "settingsPage.general.hotkey.linuxPttSetupDescription"
            )}
          </p>
          <CopyableCommand command="sudo usermod -aG input $USER" className="mt-3" />
          <p className={`text-sm mt-3 ${textClass}`}>
            {t("settingsPage.general.hotkey.linuxPttSetupNote")}
          </p>
        </div>
      </div>
    </InfoBox>
  );
}
