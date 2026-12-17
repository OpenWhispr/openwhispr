
import { useCallback } from "react";
import { useShallow } from "zustand/react/shallow";
import { useTranslation } from "react-i18next";
import { Cloud, Key, Cpu, Network, ShieldCheck } from "../icons";
import {
  TRANSCRIPTION_ENTERPRISE_POLICY_PROVIDER_IDS,
  TRANSCRIPTION_POLICY_PROVIDER_IDS,
  useSettingsStore,
} from "../../stores/settingsStore";


import { InferenceModeSelector } from "../ui/SettingsSection";
import { Button } from "../ui/button";
import type { InferenceModeOption } from "../ui/SettingsSection";
import TranscriptionModelPicker from "../TranscriptionModelPicker";
import SelfHostedPanel from "../SelfHostedPanel";
import type { InferenceMode } from "../../types/electron";

import { enterpriseProviderName } from "../../models/ModelRegistry";

export function UploadTranscriptionPanel() {
  const { t } = useTranslation();
  

  const {
    uploadTranscriptionMode,
    setUploadTranscriptionMode,
    setUploadUseLocalWhisper,
    uploadWhisperModel,
    setUploadWhisperModel,
    uploadLocalTranscriptionProvider,
    setUploadLocalTranscriptionProvider,
    uploadParakeetModel,
    setUploadParakeetModel,
    uploadCohereModel,
    setUploadCohereModel,
    uploadCloudTranscriptionProvider,
    setUploadCloudTranscriptionProvider,
    uploadCloudTranscriptionModel,
    setUploadCloudTranscriptionModel,
    uploadCloudTranscriptionBaseUrl,
    setUploadCloudTranscriptionBaseUrl,
    setUploadCloudTranscriptionMode,
    setEnterpriseTranscriptionSetupMode,
    enterpriseTranscriptionSetupMode,
    uploadRemoteTranscriptionUrl,
    setUploadRemoteTranscriptionUrl,
    uploadRemoteTranscriptionModel,
    setUploadRemoteTranscriptionModel,
    uploadSelfHostedSttHeaders,
    setSelfHostedSttHeaders,
  } = useSettingsStore(
    useShallow((s) => ({
      uploadTranscriptionMode: s.uploadTranscriptionMode,
      setUploadTranscriptionMode: s.setUploadTranscriptionMode,
      setUploadUseLocalWhisper: s.setUploadUseLocalWhisper,
      uploadWhisperModel: s.uploadWhisperModel,
      setUploadWhisperModel: s.setUploadWhisperModel,
      uploadLocalTranscriptionProvider: s.uploadLocalTranscriptionProvider,
      setUploadLocalTranscriptionProvider: s.setUploadLocalTranscriptionProvider,
      uploadParakeetModel: s.uploadParakeetModel,
      setUploadParakeetModel: s.setUploadParakeetModel,
      uploadCohereModel: s.uploadCohereModel,
      setUploadCohereModel: s.setUploadCohereModel,
      uploadCloudTranscriptionProvider: s.uploadCloudTranscriptionProvider,
      setUploadCloudTranscriptionProvider: s.setUploadCloudTranscriptionProvider,
      uploadCloudTranscriptionModel: s.uploadCloudTranscriptionModel,
      setUploadCloudTranscriptionModel: s.setUploadCloudTranscriptionModel,
      uploadCloudTranscriptionBaseUrl: s.uploadCloudTranscriptionBaseUrl,
      setUploadCloudTranscriptionBaseUrl: s.setUploadCloudTranscriptionBaseUrl,
      setUploadCloudTranscriptionMode: s.setUploadCloudTranscriptionMode,
      setEnterpriseTranscriptionSetupMode: s.setEnterpriseTranscriptionSetupMode,
      
      uploadRemoteTranscriptionUrl: s.uploadRemoteTranscriptionUrl,
      setUploadRemoteTranscriptionUrl: s.setUploadRemoteTranscriptionUrl,
      uploadRemoteTranscriptionModel: s.uploadRemoteTranscriptionModel,
      setUploadRemoteTranscriptionModel: s.setUploadRemoteTranscriptionModel,
      uploadSelfHostedSttHeaders: s.selfHostedSttHeaders.upload,
      setSelfHostedSttHeaders: s.setSelfHostedSttHeaders,
    }))
  );
  
  
  
  
  const {
    modes: transcriptionModes,
    effectiveMode: effectiveTranscriptionMode,
    isModeAllowed,
  } = ({modes:[

      {
        id: "providers",
        label: t("settingsPage.transcription.modes.providers"),
        description: t("settingsPage.transcription.modes.providersDesc"),
        icon: <Key className="w-4 h-4" />,
      },
      {
        id: "local",
        label: t("settingsPage.transcription.modes.local"),
        description: t("settingsPage.transcription.modes.localDesc"),
        icon: <Cpu className="w-4 h-4" />,
      },
      {
        id: "self-hosted",
        label: t("settingsPage.transcription.modes.selfHosted"),
        description: t("settingsPage.transcription.modes.selfHostedDesc"),
        icon: <Network className="w-4 h-4" />,
      },
      ...(([])),
    ],effectiveMode:uploadTranscriptionMode});
  const handleTranscriptionModeSelect = (mode: InferenceMode) => {
    
    
    // Only the explicit enterprise controls change the setup mode dictation and meetings
    // share. Managed setup outranks the personal mode, which stays as the user left it
    // so "Use personal setup" returns to it.
    if (mode === "enterprise") {
      setEnterpriseTranscriptionSetupMode("managed");
      return;
    }
    if (mode === effectiveTranscriptionMode) return;
    setUploadTranscriptionMode(mode);
    setUploadUseLocalWhisper(mode === "local");
    setUploadCloudTranscriptionMode(("byok"));
  };

  const handleLocalTranscriptionModelSelect = useCallback(
    (modelId: string, providerId?: string) => {
      const provider = providerId ?? uploadLocalTranscriptionProvider;
      if (provider === "nvidia") {
        setUploadParakeetModel(modelId);
      } else if (provider === "cohere") {
        setUploadCohereModel(modelId);
      } else {
        setUploadWhisperModel(modelId);
      }
    },
    [
      uploadLocalTranscriptionProvider,
      setUploadParakeetModel,
      setUploadCohereModel,
      setUploadWhisperModel,
    ]
  );

  const renderTranscriptionPicker = (mode: "cloud" | "local") => (
    <TranscriptionModelPicker
      transcriptionContext="upload"
      selectedCloudProvider={uploadCloudTranscriptionProvider}
      onCloudProviderSelect={setUploadCloudTranscriptionProvider}
      selectedCloudModel={uploadCloudTranscriptionModel}
      onCloudModelSelect={setUploadCloudTranscriptionModel}
      selectedLocalModel={
        uploadLocalTranscriptionProvider === "nvidia"
          ? uploadParakeetModel
          : uploadLocalTranscriptionProvider === "cohere"
            ? uploadCohereModel
            : uploadWhisperModel
      }
      onLocalModelSelect={handleLocalTranscriptionModelSelect}
      selectedLocalProvider={uploadLocalTranscriptionProvider}
      onLocalProviderSelect={setUploadLocalTranscriptionProvider}
      useLocalWhisper={mode === "local"}
      onModeChange={() => {}}
      mode={mode}
      cloudTranscriptionBaseUrl={uploadCloudTranscriptionBaseUrl}
      setCloudTranscriptionBaseUrl={setUploadCloudTranscriptionBaseUrl}
      variant="settings"
    />
  );

  return (
    <div className="space-y-3">
      
      
      {((
        <InferenceModeSelector
          modes={
            (transcriptionModes)
          }
          activeMode={(effectiveTranscriptionMode)}
          onSelect={handleTranscriptionModeSelect}
        />
      ))}

      {(effectiveTranscriptionMode === "providers") &&
        renderTranscriptionPicker("cloud")}
      {(effectiveTranscriptionMode === "local") &&
        renderTranscriptionPicker("local")}
      {(effectiveTranscriptionMode === "self-hosted") && (
        <SelfHostedPanel
          service="transcription"
          url={uploadRemoteTranscriptionUrl}
          onUrlChange={setUploadRemoteTranscriptionUrl}
          model={uploadRemoteTranscriptionModel}
          onModelChange={setUploadRemoteTranscriptionModel}
          headers={uploadSelfHostedSttHeaders}
          onHeadersChange={(rows) => setSelfHostedSttHeaders("upload", rows)}
        />
      )}
    </div>
  );
}
