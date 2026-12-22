import { useDesktopModeStore } from "../../stores/desktopModeStore";
import type { DesktopControlMode } from "../../types/desktopAgent";
import type { ToolDefinition, ToolResult } from "./ToolRegistry";

export const DESKTOP_ACTION_TOOL = "desktop_action";
const MAX_STEPS_PER_CALL = 8;

function modeInstruction(mode: DesktopControlMode): string {
  switch (mode) {
    case "guide":
      return "Active desktop mode is Guide: call desktop_action with action='observe' first to inspect active UI elements, then highlight controls visually using annotation steps (ring, box, arrow, callout, clearAnnotations). Physical click/type/key steps are disabled in Guide mode.";
    case "preview":
      return "Active desktop mode is Preview: call desktop_action with action='observe' to read active UI element IDs, then pass action='act' with steps (click, doubleClick, drag, type, key, scroll, open, wait, or annotations) to preview target actions with the OpenWhispr Pointer without dispatching OS input.";
    case "background":
      return "Active desktop mode is Background: call desktop_action with action='observe' to read Accessibility/UIA element IDs, then pass action='act' with elementId-targeted steps (click, type, key without modifiers, scroll, open) that run without stealing user focus.";
    case "control":
      return "Active desktop mode is Control: call desktop_action with action='observe' to read active UI element IDs and coordinates, then pass action='act' with structured steps (click, doubleClick, drag, type, key, scroll, open, wait, or visual annotations). Prefer elementId targeting over raw coordinates whenever an element is listed.";
    case "assist":
    default:
      return "";
  }
}

export function createDesktopActionTool({
  isAllowed = () => true,
  userPrompt = "",
}: {
  isAllowed?: () => boolean;
  userPrompt?: string;
} = {}): ToolDefinition {
  const initialMode = useDesktopModeStore.getState().mode;

  return {
    name: DESKTOP_ACTION_TOOL,
    description:
      "Inspect the active desktop window's Accessibility/UI Automation element tree or execute structured desktop actions and visual Guide annotations in the user's selected desktop control mode.",
    parameters: {
      type: "object",
      properties: {
        action: {
          type: "string",
          enum: ["observe", "act"],
          description:
            "'observe' captures the current foreground or scoped app's UI element list; 'act' runs 1-8 structured desktop action or Guide annotation steps.",
        },
        forceFresh: {
          type: "boolean",
          description:
            "When action is 'observe', forces a fresh UI snapshot instead of a cached one.",
        },
        steps: {
          type: "array",
          description:
            "Ordered steps when action is 'act'. Each step is an object with type in ['click','doubleClick','drag','type','key','scroll','open','wait','ring','box','arrow','callout','clearAnnotations'] and fields such as elementId, x, y, text, submit, key, modifiers, deltaX, deltaY, label, or persist.",
          items: {
            type: "object",
          },
        },
      },
      required: ["action"],
      additionalProperties: false,
    },
    readOnly: false,
    promptInstruction: modeInstruction(initialMode),
    async execute(args, context): Promise<ToolResult> {
      if (!isAllowed()) {
        return {
          success: false,
          data: { reason: "policy_blocked" },
          displayText: "Desktop control is disabled by workspace policy.",
        };
      }

      const api = window.electronAPI?.desktopAgent;
      if (!api?.executeStep || !api?.getObservation) {
        return {
          success: false,
          data: { reason: "unavailable" },
          displayText: "Desktop agent is unavailable in this environment.",
        };
      }

      const { mode, scopedApp } = useDesktopModeStore.getState();
      if (mode === "assist") {
        return {
          success: false,
          data: { reason: "assist_mode_active" },
          displayText:
            "Switch from Assist mode to Guide, Preview, Background, or Control to interact with desktop UI.",
        };
      }

      if (args?.action === "observe") {
        const obs = await api.getObservation({
          forceFresh: Boolean(args?.forceFresh),
          scopedApp,
        });
        if (!obs?.ok) {
          const reason = obs?.holdReason || obs?.reason || "observation_unavailable";
          return {
            success: false,
            data: { reason, held: Boolean(obs?.held) },
            displayText: obs?.held
              ? `Desktop observation paused (${reason}).`
              : `Could not inspect desktop UI (${reason}).`,
          };
        }
        return {
          success: true,
          data: {
            mode,
            scopedApp,
            frontmostApp: obs.frontmostApp ?? null,
            windowTitle: obs.windowTitle ?? null,
            focusedElementId: obs.focusedElementId ?? null,
            frameWidth: obs.frame?.width ?? null,
            frameHeight: obs.frame?.height ?? null,
            elementCount: obs.elements?.length ?? 0,
            elementSummary: obs.elementSummary ?? "",
          },
          displayText: obs.frontmostApp
            ? `Inspected ${obs.frontmostApp}${obs.windowTitle ? ` (${obs.windowTitle})` : ""}.`
            : "Inspected active desktop window.",
        };
      }

      const rawSteps = Array.isArray(args?.steps) ? args.steps.slice(0, MAX_STEPS_PER_CALL) : [];
      if (rawSteps.length === 0) {
        return {
          success: false,
          data: { reason: "missing_steps" },
          displayText: "Provide at least one step when action is 'act'.",
        };
      }

      await api.resetKillswitch?.().catch(() => null);
      const outcomes: Array<Record<string, unknown>> = [];
      for (const rawStep of rawSteps) {
        const res = await api.executeStep({
          step: rawStep as Record<string, unknown>,
          mode,
          scopedApp,
          userPrompt,
        });

        const stepType =
          rawStep && typeof rawStep === "object" && "type" in rawStep
            ? String((rawStep as { type?: unknown }).type || "step")
            : "step";

        if (res?.reason === "confirmation_required") {
          context?.onApprovalRequested?.();
          const approvalId = res?.pendingApproval?.approvalId;
          if (approvalId && api.waitForApproval) {
            const onAbort = () => {
              void api.cancelApproval?.({ approvalId }).catch(() => {});
            };
            context?.signal.addEventListener("abort", onAbort, { once: true });
            try {
              const resolved = await api.waitForApproval({ approvalId });
              if (resolved?.status === "approved" && resolved.ok) {
                outcomes.push({ type: stepType, status: "completed", approved: true });
                continue;
              }
              if (resolved?.status === "cancelled") {
                outcomes.push({ type: stepType, status: "cancelled" });
                return {
                  success: false,
                  data: { mode, cancelled: true, reason: "user_cancelled", outcomes },
                  displayText: `Desktop step "${stepType}" cancelled by user.`,
                };
              }
              const failReason = resolved?.reason || "approval_failed";
              outcomes.push({ type: stepType, status: "failed", reason: failReason });
              return {
                success: false,
                data: { mode, reason: failReason, outcomes },
                displayText: `Desktop step "${stepType}" stopped (${failReason}).`,
              };
            } finally {
              context?.signal.removeEventListener("abort", onAbort);
            }
          }
          outcomes.push({ type: stepType, status: "pending_confirmation" });
          return {
            success: true,
            data: {
              mode,
              pendingConfirmation: true,
              completedSteps: outcomes.length - 1,
              outcomes,
            },
            displayText: "Waiting for user confirmation before running sensitive desktop step.",
          };
        }

        if (!res?.ok) {
          const reason = res?.reason || res?.error || "execution_failed";
          outcomes.push({ type: stepType, status: "failed", reason });
          return {
            success: false,
            data: {
              mode,
              reason,
              held: Boolean(res?.held),
              outcomes,
            },
            displayText: `Desktop step "${stepType}" stopped (${reason}).`,
          };
        }

        outcomes.push({
          type: stepType,
          status: res.preview ? "previewed" : "completed",
          ...(res.mechanism ? { mechanism: res.mechanism } : {}),
        });
      }

      return {
        success: true,
        data: {
          mode,
          preview: mode === "preview",
          completedSteps: outcomes.length,
          outcomes,
        },
        displayText:
          mode === "preview"
            ? `Previewed ${outcomes.length} desktop step${outcomes.length === 1 ? "" : "s"}.`
            : mode === "guide"
              ? `Highlighted ${outcomes.length} Guide annotation${outcomes.length === 1 ? "" : "s"}.`
              : `Completed ${outcomes.length} desktop step${outcomes.length === 1 ? "" : "s"}.`,
      };
    },
  };
}
