import i18n from "../../i18n";
import { requestInteraction } from "../../stores/agentInteractionStore";
import { spokenCardReply } from "../../utils/spokenCardReply";
import { unansweredResult } from "./interactionTools";
import type { ToolExecutionContext, ToolResult } from "./ToolRegistry";

export interface DestructiveConfirmationOptions {
  kind?: "delete" | "action";
  prompt: string;
  confirmLabel: string;
  cancelLabel?: string;
}

function isSpokenConfirmation(answer: unknown, confirmLabel: string): boolean {
  if (typeof answer !== "string") return false;
  if (answer === "delete") return true;
  if (spokenCardReply(answer) === "yes") return true;
  const normalized = answer.trim().toLowerCase();
  if (normalized && normalized === confirmLabel.trim().toLowerCase()) return true;
  return /^(?:delete|remove)\b/i.test(normalized);
}

/**
 * Pauses a destructive or shared-scope tool call on an interactive confirmation
 * card before mutating data. Returns null once confirmed, or the ToolResult to
 * return when cancelled/unanswered (matching connectFirst).
 */
export async function confirmDestructiveAction(
  context: ToolExecutionContext | undefined,
  options: DestructiveConfirmationOptions
): Promise<ToolResult | null> {
  const isDelete =
    options.kind !== undefined
      ? options.kind === "delete"
      : /^delete\b/i.test(options.confirmLabel.trim());
  if (!context) {
    return {
      success: false,
      data: null,
      displayText: isDelete
        ? i18n.t("agentMode.confirmation.deleteRequiresChat")
        : i18n.t("agentMode.confirmation.actionRequiresChat"),
    };
  }

  const interaction = await requestInteraction(context, {
    kind: "questions",
    questions: [
      {
        id: "confirm",
        kind: "single",
        prompt: options.prompt.slice(0, 300),
        options: [
          { id: "delete", label: options.confirmLabel.slice(0, 120) },
          {
            id: "cancel",
            label: (options.cancelLabel ?? i18n.t("common.cancel")).slice(0, 120),
          },
        ],
      },
    ],
  });

  if (interaction.status !== "answered") {
    return unansweredResult(interaction);
  }

  const answer = interaction.answers.confirm;
  if (!isSpokenConfirmation(answer, options.confirmLabel)) {
    return {
      success: true,
      data: {
        status: "cancelled_by_user",
        guidance: `The user cancelled the ${isDelete ? "deletion" : "action"}. Do not retry unless the user asks again.`,
      },
      displayText: isDelete
        ? i18n.t("agentMode.confirmation.deletionCancelled")
        : i18n.t("agentMode.confirmation.actionCancelled"),
    };
  }

  return null;
}
