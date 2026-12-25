import { isDesktopControlReleaseEnabled } from "../../config/desktopControlRelease";
import i18n from "../../i18n";
import { useDesktopModeStore } from "../../stores/desktopModeStore";
import type { ToolDefinition, ToolResult } from "./ToolRegistry";

export const OPEN_DESKTOP_TARGET_TOOL = "open_desktop_target";

export function createOpenDesktopTargetTool({
  isAllowed = () => true,
  canSendScreenImage = () => true,
  desktopSession = {},
  desktopMode = useDesktopModeStore.getState(),
}: {
  isAllowed?: () => boolean;
  canSendScreenImage?: () => boolean;
  desktopSession?: { observationId?: string };
  desktopMode?: ReturnType<typeof useDesktopModeStore.getState>;
} = {}): ToolDefinition {
  return {
    name: OPEN_DESKTOP_TARGET_TOOL,
    description:
      desktopMode.mode === "background" && desktopMode.scopedApp
        ? "Launch the selected app when explicitly asked to open it or when it is not running. For actions inside it, use desktop_action with action='observe' first. Reopening it can create a second window."
        : "Open an installed desktop application, a user folder (such as Downloads, Documents, Desktop, Pictures, or Home), or an http/https/mailto link on the user's computer.",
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
      "Use open_desktop_target when the user asks to open, launch, or go to an installed desktop app (e.g. App Store, Slack, Safari, Chrome, Spotify, Finder, Settings), common user folder (Downloads, Documents, Desktop), or website URL. When desktop_action is also available and the user asked to search, click, navigate, or type inside that app, inspect the returned 'observation' first: if it already lists numeric #id controls for that app, pass those integer elementIds directly to desktop_action (action='act'); otherwise call desktop_action (action='observe') or press Cmd+N / Ctrl+N to open a new document window first. Never ask the user to connect an OAuth integration for on-screen desktop tasks. Do not use it to open an OpenWhispr note—use search_notes and get_note for notes.",
    async execute(args, context): Promise<ToolResult> {
      if (!isDesktopControlReleaseEnabled()) {
        return {
          success: false,
          data: { reason: "feature_disabled" },
          displayText: "Desktop app launching is unavailable.",
        };
      }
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

      if (desktopMode !== useDesktopModeStore.getState()) {
        return {
          success: false,
          data: { reason: "mode_changed" },
          displayText: i18n.t("agentWindow.desktopRoutineModeChanged", {
            defaultValue: "The desktop mode or selected application changed.",
          }),
        };
      }
      const mode =
        args?.background === true && desktopMode.mode !== "preview" && desktopMode.mode !== "guide"
          ? "background"
          : desktopMode.mode;
      const cancelled = {
        success: false,
        data: { reason: "aborted" },
        displayText: "Desktop launch cancelled.",
      };
      if (context?.signal?.aborted) return cancelled;
      const abortLaunch = () => {
        void api.abortExecution?.({ reason: "turn_cancelled" }).catch(() => {});
      };
      desktopSession.observationId = undefined;
      context?.signal?.addEventListener("abort", abortLaunch, { once: true });
      try {
        const response = await api.openTarget({
          target: rawTarget,
          modeRevision: desktopMode.modeRevision,
          mode,
          scopedApp: desktopMode.scopedApp,
        });
        if (context?.signal?.aborted) {
          if (response.pendingApproval)
            void api.cancelApproval?.(response.pendingApproval).catch(() => {});
          return cancelled;
        }
        if (!response?.ok) {
          const reason = response?.reason || "launch_failed";
          if (reason === "confirmation_required") {
            context?.onApprovalRequested?.();
            const approvalId = response?.pendingApproval?.approvalId;
            if (approvalId && api.waitForApproval) {
              const onAbort = () => {
                void api.cancelApproval?.({ approvalId }).catch(() => {});
              };
              if (context?.signal?.aborted) {
                onAbort();
                return cancelled;
              }
              context?.signal?.addEventListener("abort", onAbort, { once: true });
              try {
                const resolved = await api.waitForApproval({ approvalId });
                if (context?.signal?.aborted) return cancelled;
                if (resolved?.status === "approved" && resolved.ok) {
                  if (resolved.preview || mode === "preview") {
                    return {
                      success: true,
                      data: { target: rawTarget, approved: true, preview: true },
                      displayText: i18n.t("agentWindow.previewInstantAction", {
                        defaultValue: "Preview only. Nothing changed.",
                      }),
                    };
                  }
                  return {
                    success: true,
                    data: { opened: rawTarget, approved: true },
                    displayText: i18n.t("agentWindow.openedTarget", {
                      target: rawTarget,
                      defaultValue: `Opened ${rawTarget}.`,
                    }),
                  };
                }
                if (resolved?.status === "cancelled") {
                  return {
                    success: false,
                    data: { cancelled: true, reason: "user_cancelled" },
                    displayText: `Cancelled opening "${rawTarget}".`,
                  };
                }
                return {
                  success: false,
                  data: { reason: resolved?.reason || "approval_failed" },
                  displayText: `Could not open "${rawTarget}" (${resolved?.reason || "approval_failed"}).`,
                };
              } finally {
                context?.signal?.removeEventListener("abort", onAbort);
              }
            }
            return {
              success: true,
              data: { pendingConfirmation: true, target: rawTarget },
              displayText: `Waiting for user confirmation to open "${rawTarget}".`,
            };
          }
          const detail =
            reason === "target_not_found"
              ? `Could not find an installed application or folder matching "${rawTarget}".`
              : reason === "ambiguous_target" && response?.candidates?.length
                ? `Multiple applications matched "${rawTarget}": ${response.candidates.join(", ")}.`
                : reason === "launch_failed"
                  ? `The OS found "${rawTarget}" but failed to open it (launch_failed). Report the launch failure briefly. Do not assume the app is missing or retry in a loop.`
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
        if (response.preview) {
          return {
            success: true,
            data: {
              preview: true,
              target: displayName,
              kind: response.target?.kind || "app",
            },
            displayText: `Previewed opening ${displayName} (Preview mode — not launched).`,
          };
        }
        const observation = canSendScreenImage() ? response.observation : undefined;
        if (observation) desktopSession.observationId = response.observationId;
        return {
          success: true,
          data: {
            opened: displayName,
            kind: response.target?.kind || "app",
            ...(observation ? { observation } : {}),
          },
          displayText: i18n.t("agentWindow.openedTarget", {
            target: displayName,
            defaultValue: `Opened ${displayName}.`,
          }),
        };
      } finally {
        context?.signal?.removeEventListener("abort", abortLaunch);
      }
    },
  };
}
