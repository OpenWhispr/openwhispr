import {
  EMPTY_OUTPUT_MESSAGE_KEY,
  TRUNCATED_OUTPUT_MESSAGE_KEY,
} from "../services/ai/chatRequestBody";

const FAILURE_COPY: Record<string, string> = {
  SELECTION_EDIT_INVALID_RESPONSE: "invalidResponse",
  OUTPUT_COMPLETION_UNVERIFIED: "invalidResponse",
  SELECTION_EDIT_EMPTY_RESPONSE: "emptyResponse",
  [EMPTY_OUTPUT_MESSAGE_KEY]: "emptyResponse",
  [TRUNCATED_OUTPUT_MESSAGE_KEY]: "truncatedResponse",
};

/** The copy for a reply that can't replace a selection, by the cause's messageKey, then its code. */
export function selectionEditFailureKey(cause: {
  messageKey?: string;
  code?: string;
}): string | null {
  const failure = FAILURE_COPY[cause.messageKey ?? ""] || FAILURE_COPY[cause.code ?? ""];
  return failure ? `hooks.audioRecording.selectionEditing.${failure}` : null;
}
