import { useTranslation } from "react-i18next";
import { AlertTriangle } from "./icons";
import { isDesktopControlReleaseEnabled } from "../config/desktopControlRelease";
import { usePolicySnapshot } from "../hooks/usePolicy";
import { useRegistryVersion } from "../hooks/useRegistryVersion";
import { getLocalModel } from "../models/ModelRegistry";
import { localToolSupport } from "../models/localToolSupport";
import { isDesktopControlAllowed, isLlmSelectionAllowed } from "../stores/policyRules";
import {
  selectPolicyEffectiveSettings,
  selectResolvedLLMConfig,
  useSettingsStore,
} from "../stores/settingsStore";
import { getCachedPlatform } from "../utils/platform";

export function WindowsControlWarning({
  suggestGpu = false,
  compact = false,
}: {
  suggestGpu?: boolean;
  compact?: boolean;
}) {
  const { t } = useTranslation();
  if (!isDesktopControlReleaseEnabled()) return null;
  return (
    <div
      role="note"
      data-windows-control-warning
      className="flex items-start gap-1.5 rounded-lg border border-amber bg-amber-surface p-2 text-xs leading-snug text-primary"
    >
      <AlertTriangle size={13} aria-hidden className="mt-0.5 shrink-0 text-amber" />
      {compact ? (
        <p>
          <strong className="block font-medium">{t("models.computerControl.windowsTitle")}</strong>
          {t("models.computerControl.windowsHint")}
        </p>
      ) : (
        <p>
          {t("models.computerControl.windowsWarning")}
          {suggestGpu && ` ${t("models.computerControl.tryGpu")}`}
        </p>
      )}
    </div>
  );
}

// Screen context also serves cloud models and users without desktop tools.
export function ScreenContextControlWarning() {
  const policy = usePolicySnapshot();
  useRegistryVersion();
  const enabled = useSettingsStore((state) => {
    if (
      !isDesktopControlReleaseEnabled() ||
      getCachedPlatform() !== "win32" ||
      !state.useDictationAgent ||
      !isDesktopControlAllowed(policy)
    )
      return false;
    const config = selectResolvedLLMConfig(
      selectPolicyEffectiveSettings(state, policy),
      "dictationAgent"
    );
    return (
      config.mode === "local" &&
      isLlmSelectionAllowed(policy, config) &&
      localToolSupport(config.model, getLocalModel(config.model)?.supportsTools).supportsTools
    );
  });
  return enabled ? <WindowsControlWarning /> : null;
}
