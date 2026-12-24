import type { ToolDefinition, ToolResult } from "./ToolRegistry";

export interface ScreenHandoffDeps {
  allowsTarget: (target: string) => boolean;
  getActiveCaptureId: () => string | null;
  hasCurrentTurnCapture?: () => boolean;
  getAutoSubmit: () => boolean;
  getNewChat?: () => boolean;
}

export function createSendCaptureToAppTool(deps: ScreenHandoffDeps): ToolDefinition {
  return {
    name: "send_capture_to_app",
    description:
      "Send a prompt and/or screen capture to a coding agent or external app such as Claude, Claude Code, Cursor, ChatGPT, Codex, Gemini, Antigravity, Grok, or a running terminal. Sends text-only by default when no screen region is attached; set include_screenshot to true only when the user asks to share a screenshot or what is on their screen.",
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
            "Instructions, message, or question to send to the target app (required when not sending a screenshot).",
        },
        include_screenshot: {
          type: "boolean",
          description:
            "Set to true ONLY when a screen region is attached or the user explicitly asks to send a screenshot, screen region, or what they are looking at. Leave false for text-only messages or prompts.",
        },
        new_chat: {
          type: "boolean",
          description:
            "Set to true when the user explicitly asks to start a new chat in the target app.",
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
      if (!deps.allowsTarget(target)) {
        return {
          success: false,
          data: { status: "invalid_target" },
          displayText: `Target app "${target}" was not requested by the user.`,
        };
      }

      const sendToApp = window.electronAPI?.annotateSendToApp;
      if (!sendToApp) {
        return {
          success: false,
          data: { status: "unavailable" },
          displayText: "App handoff is not available on this platform.",
        };
      }

      try {
        const captureId = deps.getActiveCaptureId();
        const attachedToCurrentTurn = deps.hasCurrentTurnCapture
          ? deps.hasCurrentTurnCapture()
          : Boolean(captureId);
        const includeScreenshot =
          typeof args.include_screenshot === "boolean"
            ? args.include_screenshot
            : attachedToCurrentTurn;
        if (!includeScreenshot && !prompt) {
          return {
            success: false,
            data: { status: "empty_prompt" },
            displayText: "Missing message or prompt to send.",
          };
        }
        const autoSubmit = deps.getAutoSubmit();
        const newChat =
          typeof args.new_chat === "boolean" ? args.new_chat : Boolean(deps.getNewChat?.());
        const result = await sendToApp({
          captureId: includeScreenshot ? captureId : null,
          target,
          prompt,
          autoSubmit,
          includeScreenshot,
          ...(newChat ? { newChat: true } : {}),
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
            displayText: `Couldn't send to ${target}: ${result?.error || "unknown error"}`,
          };
        }

        const targetName = result.targetLabel || target;
        const itemLabel = includeScreenshot
          ? prompt
            ? "screenshot and prompt"
            : "screenshot"
          : "prompt";
        // Clipboard-only and URL-open fallbacks for screenshot delivery only
        // copy the PNG image (not the prompt text), so keep the summary truthful.
        const copiedItemLabel = includeScreenshot ? "screenshot" : "prompt";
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
                ? `Copied ${copiedItemLabel} to clipboard.`
                : `Copied ${copiedItemLabel} for ${targetName} (press paste in ${targetName}).`,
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
            displayText: `Opened ${targetName} in your browser and copied the ${copiedItemLabel} to the clipboard (press paste to insert it).`,
          };
        }

        const didAutoSubmit =
          typeof result.autoSubmitted === "boolean" ? result.autoSubmitted : autoSubmit;

        if (
          !didAutoSubmit &&
          (result.mode === "image-then-text" ||
            result.mode === "path-and-text" ||
            result.mode === "text-only")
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
            displayText: `Pasted ${itemLabel} into ${targetName} (ready to send).`,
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
          displayText: `Sent ${itemLabel} to ${targetName}.`,
        };
      } catch (error) {
        return {
          success: false,
          data: { status: "error" },
          displayText: `Failed to send to ${target}: ${(error as Error).message}`,
        };
      }
    },
  };
}
