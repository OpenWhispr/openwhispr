import { create } from "zustand";
import { hasValidatedAuthContext } from "../lib/authRequestContext";
import { getManagedTranscriptionResolution } from "../services/managedTranscription";
import { isMeetingRecoveryCandidateEligible } from "../helpers/meetingRecoveryCandidates";
import type { MeetingRecordingStartOperation } from "../helpers/meetingRecordingSession";
import type { LocalTranscriptionProvider } from "../types/electron";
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
  provider: LocalTranscriptionProvider,
  modelId: string
): Promise<MeetingModelIssue | null> {
  try {
    const api = window.electronAPI;
    const result =
      provider === "whisper"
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
  provider: LocalTranscriptionProvider,
  background: boolean,
  canAutoStart?: () => boolean
): Promise<"local" | "cloud" | "cancel"> {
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
    if (choice.kind === "cloud" && canUseMeetingRecoveryCloud()) return "cloud";
    if (choice.kind === "local") {
      try {
        if (await isMeetingRecoveryCandidateEligible(choice.provider, choice.modelId)) {
          if (!current()) break;
          selectMeetingLocalModel(choice.modelId, choice.provider);
          return "local";
        }
      } catch {
        issue = { ...issue, inventoryError: true };
        continue;
      }
    }
    // Refresh the options when the inventory changes under the user's click.
    issue = { ...issue, inventoryError: false };
  }
  return "cancel";
}
