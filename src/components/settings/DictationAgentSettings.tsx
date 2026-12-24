import { useCallback } from "react";
import { useTranslation } from "react-i18next";
import { Monitor } from "../icons";
import { useSettingsStore } from "../../stores/settingsStore";
import {
  isAgentAllowed,
  isModeAllowedByPolicy,
  isScreenContextAllowed,
} from "../../stores/policyRules";
import { usePolicyStore } from "../../stores/policyStore";
import { useManagedScopeResolution } from "../../stores/enterpriseIdentityStore";
import { useScreenRecordingPermission } from "../../hooks/useScreenRecordingPermission";
import { Button } from "../ui/button";
import { Toggle } from "../ui/toggle";
import { SettingsPanel, SettingsPanelRow, SettingsRow, SectionHeader } from "../ui/SettingsSection";
import PermissionCard from "../ui/PermissionCard";
import PromptStudio from "../ui/PromptStudio";
import { ScreenContextControlWarning } from "../WindowsControlWarning";
import InferenceConfigEditor from "./InferenceConfigEditor";

interface DictationAgentSettingsProps {
  onOpenHotkeys: () => void;
}

export default function DictationAgentSettings({ onOpenHotkeys }: DictationAgentSettingsProps) {
  const { t } = useTranslation();
  const useDictationAgent = useSettingsStore((s) => s.useDictationAgent);
  const setUseDictationAgent = useSettingsStore((s) => s.setUseDictationAgent);
  const voiceAgentKey = useSettingsStore((s) => s.voiceAgentKey);
  const voiceAgentScreenContext = useSettingsStore((s) => s.voiceAgentScreenContext);
  const setVoiceAgentScreenContext = useSettingsStore((s) => s.setVoiceAgentScreenContext);
  const useDictationAgentVisionModel = useSettingsStore((s) => s.useDictationAgentVisionModel);
  const setUseDictationAgentVisionModel = useSettingsStore(
    (s) => s.setUseDictationAgentVisionModel
  );
  const {
    isMacOS,
    granted: screenGranted,
    supported: screenSupported,
    needsRelaunch: screenNeedsRelaunch,
    request: requestScreenAccess,
  } = useScreenRecordingPermission();
  const enterpriseSetupMode = useSettingsStore((s) => s.enterpriseSetupMode);
  const managedAgent = useManagedScopeResolution("dictationAgent", enterpriseSetupMode);
  const agentAllowed = usePolicyStore(isAgentAllowed);
  const screenContextAllowed = usePolicyStore(isScreenContextAllowed);
  const visionOverrideAllowed =
    usePolicyStore((state) => isModeAllowedByPolicy(state, "llm", "providers")) &&
    managedAgent.kind === "manual";
  // Display the effective value: an org that forces the feature off shows the
  // toggle off while the raw preference survives for when the policy lifts.
  const screenContextActive = voiceAgentScreenContext && screenContextAllowed;

  const handleScreenContextToggle = useCallback(
    (enabled: boolean) => {
      setVoiceAgentScreenContext(enabled);
      // Keeps the dictation overlay out of its own screenshots.
      window.electronAPI?.setScreenContextEnabled?.(enabled);
      if (enabled && isMacOS && !screenGranted) {
        void requestScreenAccess();
      }
    },
    [setVoiceAgentScreenContext, isMacOS, screenGranted, requestScreenAccess]
  );

  return (
    <div className="space-y-4">
      <SettingsPanel>
        <SettingsPanelRow>
          <SettingsRow
            label={t("dictationAgent.enabled")}
            description={
              agentAllowed ? t("dictationAgent.enabledDescription") : t("common.managedByOrg")
            }
          >
            <Toggle
              ariaLabel={t("dictationAgent.enabled")}
              checked={useDictationAgent}
              onChange={setUseDictationAgent}
              disabled={!agentAllowed}
            />
          </SettingsRow>
        </SettingsPanelRow>
        {useDictationAgent && agentAllowed && !voiceAgentKey && (
          <SettingsPanelRow>
            <SettingsRow
              label={t("dictationAgent.shortcutMissingTitle")}
              description={t("dictationAgent.shortcutMissingDescription")}
            >
              <Button type="button" variant="outline" size="sm" onClick={onOpenHotkeys}>
                {t("dictationAgent.shortcutMissingAction")}
              </Button>
            </SettingsRow>
          </SettingsPanelRow>
        )}
      </SettingsPanel>

      {useDictationAgent && <InferenceConfigEditor scope="dictationAgent" />}

      {/* Screen context is a voice-agent sub-feature: hidden when an org
          blocks the agent, since enabling it would grant screen-capture
          permission for a route that can never run. */}
      {useDictationAgent && agentAllowed && (
        <div className="border-t border-default/70 pt-6 space-y-3">
          <SectionHeader
            title={t("dictationAgent.screenContext.title")}
            description={t("dictationAgent.screenContext.description")}
          />
          {screenSupported && !screenContextActive && managedAgent.kind === "manual" && (
            <ScreenContextControlWarning />
          )}
          <SettingsPanel>
            <SettingsPanelRow>
              <SettingsRow
                label={t("dictationAgent.screenContext.enable")}
                description={
                  !screenContextAllowed
                    ? t("common.managedByOrg")
                    : screenSupported
                      ? t("dictationAgent.screenContext.enableDescription")
                      : t("dictationAgent.screenContext.unsupported")
                }
              >
                <Toggle
                  ariaLabel={t("dictationAgent.screenContext.enable")}
                  checked={screenContextActive}
                  onChange={handleScreenContextToggle}
                  disabled={!screenSupported || !screenContextAllowed}
                />
              </SettingsRow>
            </SettingsPanelRow>
            {screenContextActive && visionOverrideAllowed && (
              <SettingsPanelRow>
                <SettingsRow
                  label={t("dictationAgent.screenContext.visionModel")}
                  description={t("dictationAgent.screenContext.visionModelDescription")}
                >
                  <Toggle
                    ariaLabel={t("dictationAgent.screenContext.visionModel")}
                    checked={useDictationAgentVisionModel}
                    onChange={setUseDictationAgentVisionModel}
                  />
                </SettingsRow>
              </SettingsPanelRow>
            )}
          </SettingsPanel>
          {screenContextActive && isMacOS && !screenGranted && (
            <PermissionCard
              icon={Monitor}
              title={t("dictationAgent.screenContext.permissionTitle")}
              description={t("dictationAgent.screenContext.permissionDescription")}
              granted={false}
              onRequest={requestScreenAccess}
              buttonText={t("onboarding.permissions.grantAccess")}
            />
          )}
          {screenContextActive && isMacOS && screenNeedsRelaunch && (
            <p className="text-[11px] text-amber/80 leading-snug">
              {t("dictationAgent.screenContext.relaunchHint")}
            </p>
          )}
          {screenContextActive && visionOverrideAllowed && useDictationAgentVisionModel && (
            <InferenceConfigEditor scope="dictationAgentVision" allowedModes={["providers"]} />
          )}
        </div>
      )}

      {useDictationAgent && (
        <div className="border-t border-default/70 pt-6">
          <SectionHeader
            title={t("dictationAgent.prompt.title")}
            description={t("dictationAgent.prompt.description")}
          />
          <PromptStudio kind="dictationAgent" />
        </div>
      )}
    </div>
  );
}
