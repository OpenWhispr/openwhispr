import i18n from "../../i18n";
import type { ToolDefinition, ToolResult } from "./ToolRegistry";

export const OPEN_DESKTOP_TARGET_TOOL = "open_desktop_target";

export function createOpenDesktopTargetTool({
  isAllowed = () => true,
}: {
  isAllowed?: () => boolean;
} = {}): ToolDefinition {
  return {
    name: OPEN_DESKTOP_TARGET_TOOL,
    description:
      "Open an installed desktop application, a user folder (such as Downloads, Documents, Desktop, Pictures, or Home), or an http/https/mailto link on the user's computer.",
    parameters: {
      type: "object",
      properties: {
        target: {
          type: "string",
          description:
            "Application name (e.g. 'Spotify', 'Calculator', 'Visual Studio Code', 'Settings'), folder name ('Downloads', 'Documents', 'Desktop'), or full https:// / mailto: URL.",
        },
        background: {
          type: "boolean",
          description:
            "When true, launches without stealing focus from the current foreground window where supported.",
        },
      },
      required: ["target"],
      additionalProperties: false,
    },
    readOnly: false,
    promptInstruction:
      "Use open_desktop_target when the user asks to open or launch an installed desktop app, system utility (such as Calculator, Settings, File Explorer, Finder, Terminal), common user folder (Downloads, Documents, Desktop), or website URL. Do not use it to open an OpenWhispr note—use search_notes and get_note for notes.",
    async execute(args): Promise<ToolResult> {
      if (!isAllowed()) {
        return {
          success: false,
          data: { reason: "policy_blocked" },
          displayText: "Desktop app launching is disabled by workspace policy.",
        };
      }

      const rawTarget = typeof args?.target === "string" ? args.target.trim() : "";
      if (!rawTarget) {
        return {
          success: false,
          data: { reason: "invalid_target" },
          displayText: "No application, folder, or URL was specified.",
        };
      }

      const api = window.electronAPI?.desktopAgent;
      if (!api?.openTarget) {
        return {
          success: false,
          data: { reason: "unavailable" },
          displayText: "Desktop launcher is unavailable in this environment.",
        };
      }

      const mode = args?.background === true ? "background" : "assist";
      await api.resetKillswitch?.().catch(() => null);
      const response = await api.openTarget({ target: rawTarget, mode });
      if (!response?.ok) {
        const reason = response?.reason || "launch_failed";
        const detail =
          reason === "target_not_found"
            ? `Could not find an installed application or folder matching "${rawTarget}".`
            : reason === "ambiguous_target" && response?.candidates?.length
              ? `Multiple applications matched "${rawTarget}": ${response.candidates.join(", ")}.`
              : `Could not open "${rawTarget}" (${reason}).`;
        return {
          success: false,
          data: {
            reason,
            ...(response?.candidates ? { candidates: response.candidates } : {}),
          },
          displayText: detail,
        };
      }

      const displayName = response.target?.displayName || rawTarget;
      return {
        success: true,
        data: {
          opened: displayName,
          kind: response.target?.kind || "app",
        },
        displayText: i18n.t("agentWindow.openedTarget", {
          target: displayName,
          defaultValue: `Opened ${displayName}.`,
        }),
      };
    },
  };
}
