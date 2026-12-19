import { useTranslation } from "react-i18next";
import { Button } from "./button";
import { AlertCircle } from "../icons";
import { cn } from "../lib/utils";

interface MicPermissionWarningProps {
  error: string | null;
  onOpenSoundSettings: () => void;
  onOpenPrivacySettings: () => void;
}

export default function MicPermissionWarning({
  error,
  onOpenSoundSettings,
  onOpenPrivacySettings,
}: MicPermissionWarningProps) {
  const { t } = useTranslation();
  const config = {
    message: t("hooks.permissions.warning.messages.macos"),
    soundLabel: t("hooks.permissions.warning.soundLabel"),
    privacyLabel: t("hooks.permissions.warning.privacyLabel"),
  };

  return (
    <div
      className={cn(
        "rounded-md p-2.5 border",
        "bg-amber-solid/8 border-amber-solid/20 dark:bg-amber-solid/10"
      )}
    >
      <div className="flex items-center gap-2.5">
        <div className="w-6 h-6 rounded-md bg-amber-solid/15 flex items-center justify-center shrink-0">
          <AlertCircle className="w-3.5 h-3.5 text-amber" />
        </div>
        <p className="flex-1 text-xs text-amber leading-snug">{error || config.message}</p>
        <div className="flex items-center gap-1 shrink-0">
          <Button
            variant="ghost"
            size="sm"
            onClick={onOpenSoundSettings}
            className="h-6 px-2 text-xs text-amber hover:bg-amber-surface"
          >
            {config.soundLabel}
          </Button>
          <Button
            variant="ghost"
            size="sm"
            onClick={onOpenPrivacySettings}
            className="h-6 px-2 text-xs text-amber hover:bg-amber-surface"
          >
            {config.privacyLabel}
          </Button>
        </div>
      </div>
    </div>
  );
}
