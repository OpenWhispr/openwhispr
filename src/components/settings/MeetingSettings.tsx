import { useManagedScopeResolution } from "../../stores/enterpriseIdentityStore";
import { ShieldCheck } from "../icons";
import { EnterpriseAudioSettings } from "./EnterpriseAudioSettings";
import { useRegistryVersion } from "../../hooks/useRegistryVersion";
import { useTranslation } from "react-i18next";
import { Cloud, Key, Cpu, Network } from "../icons";
import {
  selectMeetingLocalModel,
  selectSavedMeetingLocalModel,
  useSettingsStore,
} from "../../stores/settingsStore";
import { usePolicyModeOptions, usePolicySnapshot } from "../../hooks/usePolicy";
import { isModeAllowedByPolicy } from "../../stores/policyRules";
import { requestSignIn } from "../../utils/requestSignIn";
import { Button } from "../ui/button";
import { Input } from "../ui/input";
import ApiKeyInput from "../ui/ApiKeyInput";
import { InferenceModeSelector, SettingsRow } from "../ui/SettingsSection";
import type { InferenceModeOption } from "../ui/SettingsSection";
import { Toggle } from "../ui/toggle";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "../ui/select";
import TranscriptionModelPicker from "../TranscriptionModelPicker";
import type { InferenceMode } from "../../types/electron";
import {
  getMeetingStreamingTranscriptionProviders,
  enterpriseProviderName,
} from "../../models/ModelRegistry";
import { isSecureWebSocketEndpoint } from "../../utils/urlUtils";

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
      <Toggle checked={speakerDiarizationEnabled} onChange={setSpeakerDiarizationEnabled} />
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
      <Toggle checked={meetingAecEnabled} onChange={setMeetingAecEnabled} />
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

const noop = () => {};

const urlHasModel = (url: string) => {
  try {
    return Boolean(new URL(url).searchParams.get("model")?.trim());
  } catch {
    return false;
  }
};

// Self-Hosted for Note Recording is a server that speaks the OpenAI Realtime
// transcription protocol over WebSocket. There is no HTTP fallback, so the URL
// is a WebSocket URL of its own, not the dictation self-hosted endpoint.
function MeetingSelfHostedRealtimePanel() {
  const { t } = useTranslation();
  const meetingRealtimeUrl = useSettingsStore((s) => s.meetingRealtimeUrl);
  const setMeetingRealtimeUrl = useSettingsStore((s) => s.setMeetingRealtimeUrl);
  const meetingRealtimeModel = useSettingsStore((s) => s.meetingRealtimeModel);
  const setMeetingRealtimeModel = useSettingsStore((s) => s.setMeetingRealtimeModel);
  const apiKey = useSettingsStore((s) => s.openaiCompatibleRealtimeApiKey);
  const setApiKey = useSettingsStore((s) => s.setOpenaiCompatibleRealtimeApiKey);
  const trimmedUrl = meetingRealtimeUrl.trim();
  const urlInvalid = trimmedUrl !== "" && !isSecureWebSocketEndpoint(trimmedUrl);
  // Same rule as the resolver: a model in the URL's query counts.
  const modelMissing = meetingRealtimeModel.trim() === "" && !urlHasModel(trimmedUrl);

  return (
    <div className="border border-border rounded-lg p-3 space-y-2.5">
      <div className="space-y-1.5">
        <label htmlFor="meeting-realtime-url" className="block text-xs font-medium text-foreground">
          {t("settingsPage.transcription.selfHostedRealtime.urlLabel")}
        </label>
        <Input
          id="meeting-realtime-url"
          dir="ltr"
          className="h-8"
          value={meetingRealtimeUrl}
          onChange={(e) => setMeetingRealtimeUrl(e.target.value)}
          placeholder="ws://192.168.1.20:9000/v1/realtime"
          aria-invalid={urlInvalid || undefined}
          aria-describedby={urlInvalid ? "meeting-realtime-url-error" : undefined}
          autoComplete="off"
          spellCheck={false}
        />
        {urlInvalid && (
          <p id="meeting-realtime-url-error" className="text-xs text-destructive">
            {t("settingsPage.transcription.selfHostedRealtime.urlInvalid")}
          </p>
        )}
      </div>
      <div className="space-y-1.5">
        <label
          htmlFor="meeting-realtime-model"
          className="block text-xs font-medium text-foreground"
        >
          {t("common.model")}
        </label>
        <Input
          id="meeting-realtime-model"
          dir="ltr"
          className="h-8"
          value={meetingRealtimeModel}
          onChange={(e) => setMeetingRealtimeModel(e.target.value)}
          placeholder="Whisper-Large-v3-Turbo"
          aria-required={!urlHasModel(trimmedUrl) || undefined}
          aria-describedby={modelMissing ? "meeting-realtime-model-hint" : undefined}
          autoComplete="off"
          spellCheck={false}
        />
        {modelMissing && (
          <p id="meeting-realtime-model-hint" className="text-xs text-muted-foreground">
            {t("settingsPage.transcription.selfHostedRealtime.modelRequired")}
          </p>
        )}
      </div>
      <ApiKeyInput
        apiKey={apiKey}
        setApiKey={setApiKey}
        label={t("settingsPage.transcription.selfHostedRealtime.apiKeyLabel")}
      />
      <p className="text-xs text-muted-foreground">
        {t("settingsPage.transcription.selfHostedRealtime.help")}
      </p>
    </div>
  );
}

export function MeetingTranscriptionPanel() {
  useRegistryVersion();
  const { t } = useTranslation();
  const policySnapshot = usePolicySnapshot();
  const enterprise = useManagedScopeResolution("transcription", "managed", "realtime");
  const enterpriseAvailable = enterprise.kind === "managed";

  const settings = useSettingsStore();
  const {
    isSignedIn,
    meetingTranscriptionMode,
    setMeetingTranscriptionMode,
    setMeetingUseLocalWhisper,
    meetingLocalTranscriptionProvider,
    setMeetingLocalTranscriptionProvider,
    meetingCloudTranscriptionProvider,
    setMeetingCloudTranscriptionProvider,
    meetingCloudTranscriptionModel,
    setMeetingCloudTranscriptionModel,
    meetingCloudTranscriptionBaseUrl,
    setMeetingCloudTranscriptionBaseUrl,
    setMeetingCloudTranscriptionMode,
    enterpriseTranscriptionSetupMode,
  } = settings;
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
      {
        id: "self-hosted",
        label: t("settingsPage.transcription.modes.selfHosted"),
        description: t("settingsPage.transcription.modes.selfHostedDesc"),
        icon: <Network className="w-4 h-4" />,
      },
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
      selectedLocalModel={selectSavedMeetingLocalModel(settings)}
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
        <div className="rounded-lg border border-primary/20 bg-primary/[0.03] p-3">
          <p className="text-sm font-medium">
            {t("settingsPage.aiModels.managedEnterprise.title")}
          </p>
          <p className="text-xs text-muted-foreground">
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
        <p className="text-sm text-muted-foreground">
          {t("settingsPage.transcription.meetingEnterpriseOnly")}
        </p>
      )}
      {managed.kind === "error" ? (
        <p role="alert" className="text-sm text-destructive">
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
        <p className="text-sm text-muted-foreground">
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
        <MeetingSelfHostedRealtimePanel />
      )}
      <MeetingSpeakerDetectionRow />
      <MeetingMicChannelRow />
      <MeetingEchoCancellationRow />
    </div>
  );
}
