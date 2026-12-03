import { useEffect, useRef, useState, useSyncExternalStore, type ReactElement } from "react";
import { useTranslation } from "react-i18next";
import {
  loadMeetingRecoveryCandidates,
  type MeetingRecoveryCandidate,
} from "../../helpers/meetingRecoveryCandidates";
import { LOCAL_MODELS_CHANGED_EVENT } from "../../hooks/useModelDownload";
import { usePolicySnapshot } from "../../hooks/usePolicy";
import { subscribeAuthRequestContext } from "../../lib/authRequestContext";
import {
  getRegistryData,
  getRunnableSpeechModel,
  subscribeRegistry,
} from "../../models/registryData";
import { useEnterpriseIdentityStore } from "../../stores/enterpriseIdentityStore";
import {
  answerMeetingModelRecovery,
  canUseMeetingRecoveryCloud,
  type MeetingModelRecoveryRequest,
} from "../../stores/meetingModelRecovery";
import { allowedLocalModelIds, isModeAllowedByPolicy } from "../../stores/policyRules";
import { usePolicyStore } from "../../stores/policyStore";
import { useSettingsStore } from "../../stores/settingsStore";
import { openProviderSettings } from "../../utils/describeProviderError";
import { LocalModelPolicyNotice } from "../ui/LocalModelPolicyNotice";
import { Button } from "../ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "../ui/dialog";
import { useToast } from "../ui/useToast";

function subscribeCloud(listener: () => void): () => void {
  window.addEventListener("online", listener);
  window.addEventListener("offline", listener);
  const unsubscribe = [
    useSettingsStore.subscribe(listener),
    usePolicyStore.subscribe(listener),
    useEnterpriseIdentityStore.subscribe(listener),
    subscribeAuthRequestContext(listener),
  ];
  return () => {
    window.removeEventListener("online", listener);
    window.removeEventListener("offline", listener);
    unsubscribe.forEach((stop) => stop());
  };
}

function RecoveryChoices({ request }: { request: MeetingModelRecoveryRequest }): ReactElement {
  const { t, i18n } = useTranslation();
  const title = useRef<HTMLHeadingElement>(null);
  const opener = useRef<HTMLElement | null>(null);
  const [candidates, setCandidates] = useState<MeetingRecoveryCandidate[] | null>(null);
  const [listFailed, setListFailed] = useState(false);
  const [selectedId, setSelectedId] = useState("");
  const cloudAvailable = useSyncExternalStore(subscribeCloud, canUseMeetingRecoveryCloud);
  const policy = usePolicySnapshot();
  const allowedIds = allowedLocalModelIds(policy, "transcription");
  const { whisperModels, parakeetModels } = getRegistryData();
  const canDownload =
    isModeAllowedByPolicy(policy, "transcription", "local") &&
    (allowedIds === null ||
      allowedIds.some(
        (id) => Object.hasOwn(whisperModels, id) || Object.hasOwn(parakeetModels, id)
      ));
  const { modelId, sessionId, inventoryError } = request;
  const model =
    getRunnableSpeechModel("parakeetModels", modelId)?.name ??
    getRunnableSpeechModel("whisperModels", modelId)?.name ??
    modelId;
  const inventoryFailed = inventoryError || listFailed;
  const modelAvailable =
    request.modelAvailable || candidates?.some((candidate) => candidate.modelId === modelId);
  const selected =
    candidates?.find((candidate) => candidate.modelId === selectedId) ?? candidates?.[0];

  useEffect(() => {
    let revision = 0;
    const refresh = (): void => {
      const current = ++revision;
      setCandidates(null);
      setListFailed(false);
      void loadMeetingRecoveryCandidates(request.modelId).then(
        (options) => {
          if (current === revision) setCandidates(options);
        },
        () => {
          if (current === revision) setListFailed(true);
        }
      );
    };
    refresh();
    const unsubscribe = [
      useSettingsStore.subscribe(refresh),
      usePolicyStore.subscribe(refresh),
      useEnterpriseIdentityStore.subscribe(refresh),
      subscribeRegistry(refresh),
    ];
    window.addEventListener(LOCAL_MODELS_CHANGED_EVENT, refresh);
    window.addEventListener("openwhispr-models-cleared", refresh);
    return () => {
      revision++;
      unsubscribe.forEach((stop) => stop());
      window.removeEventListener(LOCAL_MODELS_CHANGED_EVENT, refresh);
      window.removeEventListener("openwhispr-models-cleared", refresh);
    };
  }, [request]);

  const cancel = (): void => answerMeetingModelRecovery(sessionId, { kind: "cancel" });
  const languageNames = new Intl.DisplayNames([i18n.language], { type: "language" });
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) cancel();
      }}
    >
      <DialogContent
        hideCloseButton
        className="sm:max-w-md"
        onOpenAutoFocus={(event) => {
          event.preventDefault();
          opener.current =
            document.activeElement instanceof HTMLElement ? document.activeElement : null;
          title.current?.focus();
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          opener.current?.focus();
        }}
      >
        <DialogHeader>
          <DialogTitle tabIndex={-1} ref={title}>
            {t("notes.meeting.modelRecovery.title")}
          </DialogTitle>
          <DialogDescription>
            {inventoryFailed
              ? t("notes.meeting.modelRecovery.inventoryError")
              : modelAvailable
                ? t("notes.meeting.modelRecovery.availableAgain", { model })
                : t("notes.meeting.modelRecovery.missing", { model })}
          </DialogDescription>
        </DialogHeader>
        {candidates === null && !listFailed && (
          <p role="status" className="text-sm text-muted-foreground">
            {t("common.loading")}
          </p>
        )}
        {selected && (
          <div className="grid gap-2">
            {candidates.length > 1 && (
              <label className="grid gap-1 text-sm">
                {t("notes.meeting.modelRecovery.installedModels")}
                <select
                  className="w-full rounded-md border bg-background px-2 py-1.5"
                  value={selected.modelId}
                  onChange={(event) => setSelectedId(event.target.value)}
                >
                  {candidates.map((candidate) => (
                    <option key={candidate.modelId} value={candidate.modelId}>
                      {candidate.name} ·{" "}
                      {candidate.languages.length === 1
                        ? languageNames.of(candidate.languages[0])
                        : t("notes.meeting.modelRecovery.languages", {
                            total: candidate.languages.length,
                          })}
                    </option>
                  ))}
                </select>
              </label>
            )}
            <Button
              className="h-auto min-h-9 whitespace-normal"
              onClick={() =>
                answerMeetingModelRecovery(sessionId, {
                  kind: "local",
                  provider: selected.provider,
                  modelId: selected.modelId,
                })
              }
            >
              {t("notes.meeting.modelRecovery.recordWith", { model: selected.name })}
            </Button>
            <p className="text-xs text-muted-foreground">
              {selected.usedForDictation
                ? t("notes.meeting.modelRecovery.dictation")
                : t("notes.meeting.modelRecovery.local")}
            </p>
          </div>
        )}
        {inventoryFailed && (
          <Button
            variant={selected ? "outline" : "default"}
            onClick={() => answerMeetingModelRecovery(sessionId, { kind: "retry" })}
          >
            {t("common.retry")}
          </Button>
        )}
        {cloudAvailable && (inventoryFailed || candidates !== null) && (
          <div className="grid gap-2">
            <Button
              variant={selected || inventoryFailed ? "outline" : "default"}
              onClick={() => {
                if (canUseMeetingRecoveryCloud())
                  answerMeetingModelRecovery(sessionId, { kind: "cloud" });
              }}
            >
              {t("notes.meeting.modelRecovery.cloud")}
            </Button>
            <p className="text-xs text-muted-foreground">
              {t("notes.meeting.modelRecovery.cloudDisclosure")}
            </p>
          </div>
        )}
        {!canDownload && candidates?.length === 0 && (
          <LocalModelPolicyNotice scope="transcription" hasSupportedModel={false} />
        )}
        {canDownload && !inventoryFailed && candidates !== null && (
          <Button
            variant={selected || cloudAvailable ? "outline" : "default"}
            onClick={() => {
              cancel();
              openProviderSettings("noteRecording");
            }}
          >
            {t("notes.meeting.modelRecovery.download")}
          </Button>
        )}
        <Button variant="ghost" onClick={cancel}>
          {t("common.cancel")}
        </Button>
      </DialogContent>
    </Dialog>
  );
}

export function MeetingModelRecoveryDialog({
  request,
}: {
  request: MeetingModelRecoveryRequest;
}): ReactElement | null {
  const { t } = useTranslation();
  const { toast, dismiss } = useToast();
  const dismissRef = useRef(dismiss);
  dismissRef.current = dismiss;
  const [opened, setOpened] = useState(false);
  const showDialog = !request.background || opened;
  useEffect(() => {
    if (showDialog) return;
    const id = toast({
      title: t("notes.meeting.modelRecovery.title"),
      duration: 0,
      actions: [
        {
          label: t("notes.meeting.modelRecovery.choose"),
          dismissOnClick: false,
          onClick: () => setOpened(true),
        },
      ],
      onClose: () => answerMeetingModelRecovery(request.sessionId, { kind: "cancel" }),
    });
    return () => dismissRef.current(id);
  }, [request.sessionId, showDialog, toast, t]);
  return showDialog ? <RecoveryChoices request={request} /> : null;
}
