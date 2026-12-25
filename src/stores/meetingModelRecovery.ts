import { create } from "zustand";
import { hasValidatedAuthContext } from "../lib/authRequestContext";
import { isSpaceInWorkspaceScope } from "../lib/workspaceSelection";
import { getRunnableSpeechModel, isCatalogPending } from "../models/registryData";
import { getManagedTranscriptionResolution } from "../services/managedTranscription";
import {
  checkMeetingRecoveryInstallation,
  isMeetingRecoveryCandidateEligible,
} from "../helpers/meetingRecoveryCandidates";
import type { MeetingRecordingStartOperation } from "../helpers/meetingRecordingSession";
import type { LocalTranscriptionProvider, NoteItem } from "../types/electron";
import { getSettings, selectMeetingLocalModel } from "./settingsStore";
import { isAudioFeatureAllowed, isModeAllowedByPolicy } from "./policyRules";
import { usePolicyStore } from "./policyStore";
import { useWorkspaceStore } from "./workspaceStore";

export interface MeetingModelIssue {
  modelId: string;
  inventoryError: boolean;
  modelAvailable?: boolean;
}

export interface MeetingModelRecoveryRequest extends MeetingModelIssue {
  sessionId: string;
  background: boolean;
}

type RecoveryChoice =
  | { kind: "local"; provider: LocalTranscriptionProvider; modelId: string }
  | { kind: "cloud" | "retry" | "cancel" };

export const useMeetingModelRecovery = create<{ request: MeetingModelRecoveryRequest | null }>(
  () => ({
    request: null,
  })
);

let resolveChoice: ((choice: RecoveryChoice) => void) | null = null;

export function showMeetingModelRecovery(sessionId: string): void {
  const { request } = useMeetingModelRecovery.getState();
  if (request?.sessionId === sessionId && request.background) {
    useMeetingModelRecovery.setState({ request: { ...request, background: false } });
  }
}

export function answerMeetingModelRecovery(sessionId: string, choice: RecoveryChoice): void {
  if (useMeetingModelRecovery.getState().request?.sessionId !== sessionId) return;
  const resolve = resolveChoice;
  resolveChoice = null;
  useMeetingModelRecovery.setState({ request: null });
  resolve?.(choice);
}

export function canUseMeetingRecoveryCloud(): boolean {
  const policy = usePolicyStore.getState();
  return (
    getSettings().isSignedIn &&
    hasValidatedAuthContext() &&
    !policy.localOnly &&
    navigator.onLine !== false &&
    isAudioFeatureAllowed(policy, "meeting") &&
    isModeAllowedByPolicy(policy, "transcription", "openwhispr") &&
    !getManagedTranscriptionResolution("realtime")
  );
}

export async function checkMeetingModel(
  provider: LocalTranscriptionProvider | undefined,
  modelId: string
): Promise<MeetingModelIssue | null> {
  try {
    const api = window.electronAPI;
    const whisperModel = getRunnableSpeechModel("whisperModels", modelId);
    const whisper = provider ? provider === "whisper" : Boolean(whisperModel);
    const knownModel = whisper ? whisperModel : getRunnableSpeechModel("parakeetModels", modelId);
    if (!knownModel) {
      return { modelId, inventoryError: isCatalogPending() };
    }
    const result = whisper
      ? await api.checkModelStatus(modelId)
      : await api.checkParakeetModelStatus(modelId);
    if (result?.success && result.downloaded) return null;
    return { modelId, inventoryError: !result?.success };
  } catch {
    return { modelId, inventoryError: true };
  }
}

export async function recoverMeetingModel(
  operation: MeetingRecordingStartOperation,
  issue: MeetingModelIssue,
  provider: LocalTranscriptionProvider | undefined,
  background: boolean,
  { noteId, canAutoStart }: { noteId: number | null; canAutoStart?: () => boolean }
): Promise<{ mode: "local" | "cloud"; note: NoteItem | null } | null> {
  const { sessionId } = operation;
  const accountId = usePolicyStore.getState().accountId;
  const workspaceId = useWorkspaceStore.getState().activeWorkspaceId;
  const current = (): boolean =>
    operation.isCurrent() &&
    (!canAutoStart || canAutoStart()) &&
    usePolicyStore.getState().accountId === accountId &&
    useWorkspaceStore.getState().activeWorkspaceId === workspaceId &&
    getSettings().meetingTranscriptionMode === "local" &&
    !getManagedTranscriptionResolution("realtime") &&
    isAudioFeatureAllowed(usePolicyStore.getState(), "meeting");
  operation.onCancel(() => answerMeetingModelRecovery(sessionId, { kind: "cancel" }));
  while (current()) {
    const choice = await new Promise<RecoveryChoice>((resolve) => {
      resolveChoice = resolve;
      useMeetingModelRecovery.setState({ request: { ...issue, background, sessionId } });
    });
    if (choice.kind === "cancel" || !current()) break;
    background = false;
    if (choice.kind === "retry") {
      issue = (await checkMeetingModel(provider, issue.modelId)) ?? {
        modelId: issue.modelId,
        inventoryError: false,
        modelAvailable: true,
      };
      continue;
    }
    let capability: Awaited<ReturnType<typeof checkMeetingRecoveryInstallation>> = null;
    if (choice.kind === "local") {
      try {
        capability = await checkMeetingRecoveryInstallation(choice.provider, choice.modelId);
      } catch {
        issue = { ...issue, inventoryError: true };
        continue;
      }
      if (!current()) break;
    }
    let note: NoteItem | null = null;
    if (noteId != null) {
      const spaces = await window.electronAPI.getSpaces?.();
      // Read last so a speaker edit, deletion, or workspace move during the checks is observed.
      note = (await window.electronAPI.getNote(noteId)) ?? null;
      const space = spaces?.find((entry) => entry.id === note?.space_id);
      const { workspaces, defaultWorkspaceId } = useWorkspaceStore.getState();
      if (
        !note ||
        note.deleted_at ||
        !space ||
        !isSpaceInWorkspaceScope(space, workspaceId, workspaces, defaultWorkspaceId)
      )
        break;
    }
    if (!current()) break;
    if (choice.kind === "cloud" && canUseMeetingRecoveryCloud()) return { mode: "cloud", note };
    if (
      choice.kind === "local" &&
      isMeetingRecoveryCandidateEligible(choice.provider, choice.modelId, capability)
    ) {
      selectMeetingLocalModel(choice.modelId, choice.provider);
      return { mode: "local", note };
    }
    // Refresh the options when the inventory changes under the user's click.
    issue = { ...issue, inventoryError: false };
  }
  return null;
}
