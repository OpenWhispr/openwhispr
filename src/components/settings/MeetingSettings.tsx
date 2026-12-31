import { useManagedScopeResolution } from "../../stores/enterpriseIdentityStore";
import { ShieldCheck } from "../icons";
import { EnterpriseAudioSettings } from "./EnterpriseAudioSettings";
import { useRegistryVersion } from "../../hooks/useRegistryVersion";
import { useShallow } from "zustand/react/shallow";
import { useTranslation } from "react-i18next";
import { Cloud, Key, Cpu, Network } from "../icons";
import {
  RECORDING_QUIET_STOP_CHOICES,
  selectMeetingLocalModel,
  selectSavedMeetingLocalModel,
  useSettingsStore,
} from "../../stores/settingsStore";
import { usePolicyModeOptions, usePolicySnapshot } from "../../hooks/usePolicy";
import { isModeAllowedByPolicy } from "../../stores/policyRules";
import { requestSignIn } from "../../utils/requestSignIn";
import { Button } from "../ui/button";
import { InferenceModeSelector, SettingsRow } from "../ui/SettingsSection";
import type { InferenceModeOption } from "../ui/SettingsSection";
import { Toggle } from "../ui/toggle";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import TranscriptionModelPicker from "../TranscriptionModelPicker";
import SelfHostedPanel from "../SelfHostedPanel";
import type { InferenceMode } from "../../types/electron";
import {
  getMeetingStreamingTranscriptionProviders,
  enterpriseProviderName,
} from "../../models/ModelRegistry";

const MEETING_BYOK_PROVIDER_IDS = getMeetingStreamingTranscriptionProviders().map(
  (provider) => provider.id
);

export function MeetingSpeakerDetectionRow() {
  const { t } = useTranslation();
  const speakerDiarizationEnabled = useSettingsStore((s) => s.speakerDiarizationEnabled);
  const setSpeakerDiarizationEnabled = useSettingsStore((s) => s.setSpeakerDiarizationEnabled);

  return (
    <SettingsRow
      label={t("settings.meeting.speakerDetection.title")}
      description={t("settings.meeting.speakerDetection.description")}
    >
      <Toggle
        ariaLabel={t("settings.meeting.speakerDetection.title")}
        checked={speakerDiarizationEnabled}
        onChange={setSpeakerDiarizationEnabled}
      />
    </SettingsRow>
  );
}

function MeetingEchoCancellationRow() {
  const { t } = useTranslation();
  const meetingAecEnabled = useSettingsStore((s) => s.meetingAecEnabled);
  const setMeetingAecEnabled = useSettingsStore((s) => s.setMeetingAecEnabled);

  return (
    <SettingsRow
      label={t("settingsPage.transcription.aec.toggle.title")}
      description={t("settingsPage.transcription.aec.toggle.description")}
    >
      <Toggle
        ariaLabel={t("settingsPage.transcription.aec.toggle.title")}
        checked={meetingAecEnabled}
        onChange={setMeetingAecEnabled}
      />
    </SettingsRow>
  );
}

// A stereo interface with the mic on its second input records silence on
// Input 1 (#2893). A recording offers the switch once; it never makes it.
export function MeetingMicChannelRow() {
  const { t } = useTranslation();
  const meetingMicChannel = useSettingsStore((s) => s.meetingMicChannel);
  const setMeetingMicChannel = useSettingsStore((s) => s.setMeetingMicChannel);

  return (
    <SettingsRow
      label={t("settings.meeting.micChannel.title")}
      description={t("settings.meeting.micChannel.description")}
    >
      <Select
        value={String(meetingMicChannel)}
        onValueChange={(value) => setMeetingMicChannel(value === "1" ? 1 : 0)}
      >
        <SelectTrigger className="w-40" aria-label={t("settings.meeting.micChannel.title")}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          <SelectItem value="0">{t("settings.meeting.micChannel.input1")}</SelectItem>
          <SelectItem value="1">{t("settings.meeting.micChannel.input2")}</SelectItem>
        </SelectContent>
      </Select>
    </SettingsRow>
  );
}

export function RecordingQuietStopRow() {
  const { t, i18n } = useTranslation();
  const minutes = useSettingsStore((s) => s.recordingQuietStopMinutes);
  const setMinutes = useSettingsStore((s) => s.setRecordingQuietStopMinutes);
  // Intl has each language's own plural forms of "minute".
  const duration = new Intl.NumberFormat(i18n.language, {
    style: "unit",
    unit: "minute",
    unitDisplay: "long",
  });

  return (
    <SettingsRow
      label={t("settings.meeting.quietStop.title")}
      description={t("settings.meeting.quietStop.description")}
    >
      <Select value={String(minutes)} onValueChange={(value) => setMinutes(Number(value))}>
        <SelectTrigger className="w-40" aria-label={t("settings.meeting.quietStop.title")}>
          <SelectValue />
        </SelectTrigger>
        <SelectContent>
          {RECORDING_QUIET_STOP_CHOICES.map((choice) => (
            <SelectItem key={choice} value={String(choice)}>
              {choice === 0 ? t("settings.meeting.quietStop.off") : duration.format(choice)}
            </SelectItem>
          ))}
        </SelectContent>
      </Select>
    </SettingsRow>
  );
}

const noop = () => {};

export function MeetingTranscriptionPanel() {
  useRegistryVersion();
  const { t } = useTranslation();
  const policySnapshot = usePolicySnapshot();
  const enterprise = useManagedScopeResolution("transcription", "managed", "realtime");
  const enterpriseAvailable = enterprise.kind === "managed";

  const {
    isSignedIn,
    meetingTranscriptionMode,
    setMeetingTranscriptionMode,
    setMeetingUseLocalWhisper,
    meetingLocalTranscriptionProvider,
    setMeetingLocalTranscriptionProvider,
    selectedLocalModel,
    meetingCloudTranscriptionProvider,
    setMeetingCloudTranscriptionProvider,
    meetingCloudTranscriptionModel,
    setMeetingCloudTranscriptionModel,
    meetingCloudTranscriptionBaseUrl,
    setMeetingCloudTranscriptionBaseUrl,
    setMeetingCloudTranscriptionMode,
    meetingRemoteTranscriptionUrl,
    setMeetingRemoteTranscriptionUrl,
    meetingRemoteTranscriptionModel,
    setMeetingRemoteTranscriptionModel,
    selfHostedHeaders,
    setSelfHostedSttHeaders,
    enterpriseTranscriptionSetupMode,
  } = useSettingsStore(
    useShallow((s) => ({
      isSignedIn: s.isSignedIn,
      meetingTranscriptionMode: s.meetingTranscriptionMode,
      setMeetingTranscriptionMode: s.setMeetingTranscriptionMode,
      setMeetingUseLocalWhisper: s.setMeetingUseLocalWhisper,
      meetingLocalTranscriptionProvider: s.meetingLocalTranscriptionProvider,
      setMeetingLocalTranscriptionProvider: s.setMeetingLocalTranscriptionProvider,
      selectedLocalModel: selectSavedMeetingLocalModel(s),
      meetingCloudTranscriptionProvider: s.meetingCloudTranscriptionProvider,
      setMeetingCloudTranscriptionProvider: s.setMeetingCloudTranscriptionProvider,
      meetingCloudTranscriptionModel: s.meetingCloudTranscriptionModel,
      setMeetingCloudTranscriptionModel: s.setMeetingCloudTranscriptionModel,
      meetingCloudTranscriptionBaseUrl: s.meetingCloudTranscriptionBaseUrl,
      setMeetingCloudTranscriptionBaseUrl: s.setMeetingCloudTranscriptionBaseUrl,
      setMeetingCloudTranscriptionMode: s.setMeetingCloudTranscriptionMode,
      meetingRemoteTranscriptionUrl: s.meetingRemoteTranscriptionUrl,
      setMeetingRemoteTranscriptionUrl: s.setMeetingRemoteTranscriptionUrl,
      meetingRemoteTranscriptionModel: s.meetingRemoteTranscriptionModel,
      setMeetingRemoteTranscriptionModel: s.setMeetingRemoteTranscriptionModel,
      selfHostedHeaders: s.selfHostedSttHeaders?.meeting,
      setSelfHostedSttHeaders: s.setSelfHostedSttHeaders,
      enterpriseTranscriptionSetupMode: s.enterpriseTranscriptionSetupMode,
    }))
  );
  const managed = useManagedScopeResolution(
    "transcription",
    enterpriseTranscriptionSetupMode,
    "realtime"
  );
  const managedActive = managed.kind === "managed";
  const managedRequired =
    managedActive && (managed.mode === "managed_required" || !managed.allowManualSetup);
  const {
    modes: transcriptionModes,
    effectiveMode: effectiveTranscriptionMode,
    isModeAllowed,
  } = usePolicyModeOptions<InferenceModeOption>(
    [
      {
        id: "openwhispr",
        label: t("settingsPage.transcription.modes.openwhispr"),
        description: t("settingsPage.transcription.modes.openwhisprDesc"),
        icon: <Cloud className="w-4 h-4" />,
        disabled: !isSignedIn,
        signInRequired: !isSignedIn,
      },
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
      ...(enterpriseAvailable
        ? [
            {
              id: "enterprise" as const,
              label: t("settingsPage.transcription.modes.enterprise"),
              description: t("settingsPage.transcription.modes.enterpriseDesc"),
              icon: <ShieldCheck className="w-4 h-4" />,
            },
          ]
        : []),
    ],
    "transcription",
    meetingTranscriptionMode,
    {
      byokProviders: MEETING_BYOK_PROVIDER_IDS,
      enterpriseProviders: ["azure", "openai-compatible"],
    }
  );
  const handleTranscriptionModeSelect = (mode: InferenceMode) => {
    if (!isModeAllowed(mode)) return;
    if (mode === "openwhispr" && !isSignedIn) {
      requestSignIn();
      return;
    }
    // Only the explicit enterprise controls change the setup mode dictation and uploads
    // share. Managed setup outranks the personal mode, which stays as the user left it
    // so "Use personal setup" returns to it.
    if (mode === "enterprise") {
      useSettingsStore.getState().setEnterpriseTranscriptionSetupMode("managed");
      return;
    }
    if (mode === effectiveTranscriptionMode) return;
    setMeetingTranscriptionMode(mode);
    setMeetingUseLocalWhisper(mode === "local");
    setMeetingCloudTranscriptionMode(mode === "openwhispr" ? "openwhispr" : "byok");
  };

  const renderTranscriptionPicker = (mode: "cloud" | "local") => (
    <TranscriptionModelPicker
      streamingOnly
      transcriptionContext="meeting"
      selectedCloudProvider={meetingCloudTranscriptionProvider}
      onCloudProviderSelect={setMeetingCloudTranscriptionProvider}
      selectedCloudModel={meetingCloudTranscriptionModel}
      onCloudModelSelect={setMeetingCloudTranscriptionModel}
      selectedLocalModel={selectedLocalModel}
      onLocalModelSelect={selectMeetingLocalModel}
      selectedLocalProvider={meetingLocalTranscriptionProvider}
      onLocalProviderSelect={setMeetingLocalTranscriptionProvider}
      useLocalWhisper={mode === "local"}
      onModeChange={noop}
      mode={mode}
      cloudTranscriptionBaseUrl={meetingCloudTranscriptionBaseUrl}
      setCloudTranscriptionBaseUrl={setMeetingCloudTranscriptionBaseUrl}
      variant="settings"
    />
  );

  // Only true when the org's policy actually allows the enterprise
  // transcription mode — an empty list can also mean e.g. a self-hosted-only
  // policy, where this specific explanation would be false.
  const emptyListIsEnterpriseOnly =
    transcriptionModes.length === 0 &&
    isModeAllowedByPolicy(policySnapshot, "transcription", "enterprise");

  return (
    <div className="space-y-3">
      <EnterpriseAudioSettings />
      {managedActive && (
        <div className="rounded-lg border border-brand-solid/20 bg-brand-solid/[0.03] p-3">
          <p className="text-sm font-medium">
            {t("settingsPage.aiModels.managedEnterprise.title")}
          </p>
          <p className="text-xs text-secondary">
            {enterpriseProviderName(managed.provider)} · {managed.model}
          </p>
          {!managedRequired && (
            <Button
              type="button"
              variant="ghost"
              size="sm"
              className="mt-2"
              onClick={() =>
                useSettingsStore.getState().setEnterpriseTranscriptionSetupMode("manual")
              }
            >
              {t("settingsPage.aiModels.managedEnterprise.usePersonalSetup")}
            </Button>
          )}
        </div>
      )}
      {emptyListIsEnterpriseOnly && (
        <p className="text-sm text-secondary">
          {t("settingsPage.transcription.meetingEnterpriseOnly")}
        </p>
      )}
      {managed.kind === "error" ? (
        <p role="alert" className="text-sm text-red">
          {managed.messageKey ? t(managed.messageKey) : managed.message}
        </p>
      ) : (
        <InferenceModeSelector
          modes={
            managedActive
              ? transcriptionModes.filter((mode) => mode.id === "enterprise")
              : transcriptionModes
          }
          activeMode={managedActive ? "enterprise" : effectiveTranscriptionMode}
          onSelect={handleTranscriptionModeSelect}
        />
      )}

      {managed.kind === "manual" && effectiveTranscriptionMode === "openwhispr" && !isSignedIn && (
        <p className="text-sm text-secondary">
          {t("settingsPage.transcription.meetingCloudSignedOut")}{" "}
          <Button variant="link" className="h-auto p-0" onClick={requestSignIn}>
            {t("common.signIn")}
          </Button>
        </p>
      )}
      {managed.kind === "manual" &&
        effectiveTranscriptionMode === "providers" &&
        renderTranscriptionPicker("cloud")}
      {managed.kind === "manual" &&
        effectiveTranscriptionMode === "local" &&
        renderTranscriptionPicker("local")}
      {managed.kind === "manual" && effectiveTranscriptionMode === "self-hosted" && (
        <SelfHostedPanel
          service="transcription"
          url={meetingRemoteTranscriptionUrl}
          onUrlChange={setMeetingRemoteTranscriptionUrl}
          model={meetingRemoteTranscriptionModel}
          onModelChange={setMeetingRemoteTranscriptionModel}
          headers={selfHostedHeaders}
          onHeadersChange={(rows) => setSelfHostedSttHeaders("meeting", rows)}
        />
      )}
      <MeetingSpeakerDetectionRow />
      <MeetingMicChannelRow />
      <RecordingQuietStopRow />
      <MeetingEchoCancellationRow />
    </div>
  );
}
