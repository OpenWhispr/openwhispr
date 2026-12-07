import { useCallback, useEffect, useState, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import { Monitor } from "../icons";
import { useSettingsStore } from "../../stores/settingsStore";
import { useScreenRecordingPermission } from "../../hooks/useScreenRecordingPermission";
import {
  ANNOTATE_DELIVERY_OPTIONS,
  ANNOTATE_RETENTION_OPTIONS,
  normalizeAnnotateDeliveryMode,
} from "../../utils/annotateSettings";
import { Badge } from "../ui/badge";
import { Button } from "../ui/button";
import { HotkeyListInput } from "../ui/HotkeyListInput";
import PermissionCard from "../ui/PermissionCard";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import { SettingsPanel, SettingsPanelRow, SettingsRow } from "../ui/SettingsSection";

const SELECT_TRIGGER_CLASS = "h-7 w-48 text-xs rounded-lg px-2.5 [&>svg]:h-3 [&>svg]:w-3";
const SELECT_ITEM_CLASS = "text-xs py-1.5 ps-2.5 pe-7 rounded-md";

interface AnnotateSettingsProps {
  /** Registers the key with main (SettingsPage.commitAgentHotkey); false rolls the row back. */
  onCommitHotkey: (key: string) => Promise<boolean>;
  validate: (hotkey: string) => string | null;
  disabled: boolean;
  maxHotkeys?: number;
  /** Policy denies screen context: a saved key can only be removed. */
  policyBlocked?: boolean;
}

/**
 * Settings → Hotkeys → Annotate (experimental): the opt-in hotkey and, once it
 * is set, how the image and transcript are delivered, where saved files go and
 * how long they are kept. Shown while policy allows screen context, or while
 * a key it denies is still saved, so that key can be seen and removed.
 */
export default function AnnotateSettings({
  onCommitHotkey,
  validate,
  disabled,
  maxHotkeys,
  policyBlocked = false,
}: AnnotateSettingsProps): ReactElement {
  const { t } = useTranslation();
  const annotateKey = useSettingsStore((s) => s.annotateKey);
  const deliveryMode = useSettingsStore((s) => s.annotateDeliveryMode);
  const setDeliveryMode = useSettingsStore((s) => s.setAnnotateDeliveryMode);
  const saveFolder = useSettingsStore((s) => s.annotateSaveFolder);
  const setSaveFolder = useSettingsStore((s) => s.setAnnotateSaveFolder);
  const retentionDays = useSettingsStore((s) => s.annotateRetentionDays);
  const setRetentionDays = useSettingsStore((s) => s.setAnnotateRetentionDays);
  const {
    isMacOS,
    granted: screenGranted,
    supported: screenSupported,
    needsRelaunch: screenNeedsRelaunch,
    request: requestScreenAccess,
  } = useScreenRecordingPermission();
  const [defaultFolder, setDefaultFolder] = useState("");
  const enabled = Boolean(annotateKey);
  const showOptions = enabled && screenSupported && !policyBlocked;
  // Under a policy denial no key can be added or changed; removing one still works.
  const validateHotkey = useCallback(
    (hotkey: string) => (policyBlocked ? t("common.managedByOrg") : validate(hotkey)),
    [policyBlocked, validate, t]
  );

  useEffect(() => {
    if (!showOptions) return;
    let active = true;
    window.electronAPI
      ?.annotateGetDefaultFolder?.()
      .then((folder) => {
        if (active && folder) setDefaultFolder(folder);
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [showOptions]);

  const commitHotkey = useCallback(
    async (key: string) => {
      const committed = await onCommitHotkey(key);
      if (committed && key && isMacOS && !screenGranted) void requestScreenAccess();
      return committed;
    },
    [onCommitHotkey, isMacOS, screenGranted, requestScreenAccess]
  );

  const handlePickFolder = useCallback(async () => {
    const result = await window.electronAPI?.annotatePickFolder?.();
    if (result?.canceled || !result?.path) return;
    setSaveFolder(result.path);
  }, [setSaveFolder]);

  const handleOpenFolder = useCallback(() => {
    void window.electronAPI?.annotateOpenFolder?.()?.catch(() => {});
  }, []);

  return (
    <div>
      <div className="mb-3">
        <div className="flex items-center gap-2">
          <h3 className="text-xs font-semibold text-foreground tracking-tight">
            {t("settingsPage.general.annotateHotkey.title")}
          </h3>
          <Badge variant="warning" className="px-1.5 py-0 text-[10px] font-medium leading-4">
            {t("settingsPage.general.annotateHotkey.experimental")}
          </Badge>
        </div>
        <p className="text-xs text-muted-foreground/80 mt-0.5 leading-relaxed">
          {policyBlocked
            ? t("common.managedByOrg")
            : screenSupported
              ? t("settingsPage.general.annotateHotkey.description")
              : t("settingsPage.general.annotateHotkey.unsupported")}
        </p>
      </div>
      <SettingsPanel>
        <SettingsPanelRow>
          <HotkeyListInput
            value={annotateKey}
            onChange={(list) => commitHotkey(list)}
            onClear={() => commitHotkey("")}
            validate={validateHotkey}
            disabled={disabled || (!screenSupported && !enabled)}
            maxHotkeys={maxHotkeys}
          />
        </SettingsPanelRow>
        {showOptions && (
          <>
            <SettingsPanelRow>
              <SettingsRow
                label={t("settingsPage.general.annotateHotkey.delivery.label")}
                description={
                  deliveryMode === "auto"
                    ? t("settingsPage.general.annotateHotkey.delivery.terminalNote")
                    : t("settingsPage.general.annotateHotkey.delivery.description")
                }
              >
                <Select
                  value={deliveryMode}
                  onValueChange={(value) => setDeliveryMode(normalizeAnnotateDeliveryMode(value))}
                >
                  <SelectTrigger
                    className={SELECT_TRIGGER_CLASS}
                    aria-label={t("settingsPage.general.annotateHotkey.delivery.label")}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {ANNOTATE_DELIVERY_OPTIONS.map((option) => (
                      <SelectItem
                        key={option.value}
                        value={option.value}
                        className={SELECT_ITEM_CLASS}
                      >
                        {t(option.messageKey)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </SettingsRow>
            </SettingsPanelRow>
            <SettingsPanelRow>
              <SettingsRow
                label={t("settingsPage.general.annotateHotkey.folder.label")}
                description={
                  <span dir="ltr" className="block break-all">
                    {saveFolder ||
                      defaultFolder ||
                      t("settingsPage.general.annotateHotkey.folder.default")}
                  </span>
                }
              >
                <div className="flex flex-wrap items-center gap-2">
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-7 text-xs"
                    onClick={() => void handlePickFolder()}
                  >
                    {t("settingsPage.general.annotateHotkey.folder.change")}
                  </Button>
                  {saveFolder && (
                    <Button
                      variant="outline"
                      size="sm"
                      className="h-7 text-xs"
                      onClick={() => setSaveFolder("")}
                    >
                      {t("settingsPage.general.annotateHotkey.folder.default")}
                    </Button>
                  )}
                  <Button
                    variant="outline"
                    size="sm"
                    className="h-7 text-xs"
                    onClick={handleOpenFolder}
                  >
                    {t("settingsPage.general.annotateHotkey.folder.open")}
                  </Button>
                </div>
              </SettingsRow>
            </SettingsPanelRow>
            <SettingsPanelRow>
              <SettingsRow label={t("settingsPage.general.annotateHotkey.retention.label")}>
                <Select
                  value={String(retentionDays)}
                  onValueChange={(value) => setRetentionDays(Number(value))}
                >
                  <SelectTrigger
                    className={SELECT_TRIGGER_CLASS}
                    aria-label={t("settingsPage.general.annotateHotkey.retention.label")}
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {ANNOTATE_RETENTION_OPTIONS.map((option) => (
                      <SelectItem
                        key={option.days}
                        value={String(option.days)}
                        className={SELECT_ITEM_CLASS}
                      >
                        {t(option.messageKey)}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
              </SettingsRow>
            </SettingsPanelRow>
          </>
        )}
      </SettingsPanel>
      {showOptions && isMacOS && !screenGranted && (
        <div className="mt-3">
          <PermissionCard
            icon={Monitor}
            title={t("settingsPage.general.annotateHotkey.permissionTitle")}
            description={t("settingsPage.general.annotateHotkey.permissionDescription")}
            granted={false}
            onRequest={requestScreenAccess}
            buttonText={t("onboarding.permissions.grantAccess")}
          />
        </div>
      )}
      {showOptions && isMacOS && screenNeedsRelaunch && (
        <p className="mt-2 text-[11px] text-warning/80 leading-snug">
          {t("settingsPage.general.annotateHotkey.relaunchHint")}
        </p>
      )}
    </div>
  );
}
