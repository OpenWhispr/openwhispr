import type { ToolDefinition, ToolResult } from "./ToolRegistry";

export interface ScreenHandoffDeps {
  getActiveCaptureId: () => string | null;
  getAutoSubmit: () => boolean;
}

export function createSendCaptureToAppTool(deps: ScreenHandoffDeps): ToolDefinition {
  return {
    name: "send_capture_to_app",
    description:
      "Send the user's attached screen region (or open the screen selection overlay if none is attached yet) to a coding agent or external app such as Claude, Claude Code, Cursor, ChatGPT, Codex, Gemini, Antigravity, Grok, or a running terminal.",
    parameters: {
      type: "object",
      properties: {
        target: {
          type: "string",
          description:
            'The target coding agent or app name (e.g. "Claude", "Claude Code", "Cursor", "ChatGPT", "Codex", "Gemini", "Antigravity", "Grok", "Ghostty", "Terminal", or "clipboard").',
        },
        prompt: {
          type: "string",
          description:
            "Optional instructions or question to send alongside the screenshot to the target app.",
        },
      },
      required: ["target"],
      additionalProperties: false,
    },
    readOnly: false,

    async execute(args: Record<string, unknown>): Promise<ToolResult> {
      const target = typeof args.target === "string" ? args.target.trim() : "";
      const prompt = typeof args.prompt === "string" ? args.prompt.trim() : "";
      if (!target) {
        return {
          success: false,
          data: { status: "invalid_target" },
          displayText: "Missing target app name.",
        };
      }

      const sendToApp = window.electronAPI?.annotateSendToApp;
      if (!sendToApp) {
        return {
          success: false,
          data: { status: "unavailable" },
          displayText: "Screen handoff is not available on this platform.",
        };
      }

      try {
        const captureId = deps.getActiveCaptureId();
        const autoSubmit = deps.getAutoSubmit();
        const result = await sendToApp({
          captureId,
          target,
          prompt,
          autoSubmit,
        });

        if (!result?.success) {
          if (result?.error === "target_not_found") {
            const available = Array.isArray(result.availableTargets)
              ? result.availableTargets.join(", ")
              : "";
            return {
              success: false,
              data: { status: "target_not_found", availableTargets: result.availableTargets ?? [] },
              displayText: available
                ? `Couldn't find "${target}". Available targets: ${available}.`
                : `Couldn't find "${target}".`,
            };
          }
          if (result?.error === "permission_required" || result?.error === "needs_relaunch") {
            return {
              success: false,
              data: { status: result.error },
              displayText:
                result.error === "needs_relaunch"
                  ? "Screen Recording permission was granted; relaunch OpenWhispr to capture the screen."
                  : "Screen Recording permission is required to capture the screen.",
            };
          }
          return {
            success: false,
            data: { status: result?.error || "failed" },
            displayText: `Couldn't send capture to ${target}: ${result?.error || "unknown error"}`,
          };
        }

        const targetName = result.targetLabel || target;
        if (result.awaitingSelection) {
          return {
            success: true,
            data: {
              status: "awaiting_selection",
              target: targetName,
              targetId: result.targetId ?? null,
            },
            displayText: `Opened screen selection for ${targetName}. Mark the area to send and press Enter.`,
          };
        }

        if (result.fallbackCopied || result.mode === "clipboard-only") {
          return {
            success: true,
            data: {
              status: "copied",
              target: targetName,
              destination: targetName,
              ...(result.fallbackCopied ? { fallbackCopied: true } : {}),
              mode: result.mode ?? null,
            },
            displayText:
              result.mode === "clipboard-only"
                ? "Copied screenshot to clipboard."
                : `Copied screenshot for ${targetName} (press paste in ${targetName}).`,
          };
        }

        if (result.mode === "opened-url") {
          return {
            success: true,
            data: {
              status: "copied",
              target: targetName,
              destination: targetName,
              mode: result.mode,
            },
            displayText: `Opened ${targetName} in your browser and copied the screenshot to the clipboard (press paste to attach it).`,
          };
        }

        const didAutoSubmit =
          typeof result.autoSubmitted === "boolean" ? result.autoSubmitted : autoSubmit;

        if (
          !didAutoSubmit &&
          (result.mode === "image-then-text" || result.mode === "path-and-text")
        ) {
          return {
            success: true,
            data: {
              status: "pasted",
              target: targetName,
              destination: targetName,
              autoSubmitted: false,
              mode: result.mode,
            },
            displayText: prompt
              ? `Pasted screenshot and prompt into ${targetName} (ready to send).`
              : `Pasted screenshot into ${targetName} (ready to send).`,
          };
        }

        return {
          success: true,
          data: {
            status: "sent",
            target: targetName,
            destination: targetName,
            ...(didAutoSubmit ? { autoSubmitted: true } : {}),
            mode: result.mode ?? null,
          },
          displayText: `Sent screenshot to ${targetName}.`,
        };
      } catch (error) {
        return {
          success: false,
          data: { status: "error" },
          displayText: `Failed to send capture to ${target}: ${(error as Error).message}`,
        };
      }
    },
  };
}
