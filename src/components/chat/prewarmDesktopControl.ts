import { isDesktopControlReleaseEnabled } from "../../config/desktopControlRelease";
import { getDefaultPromptText, getScopedDesktopPrompt } from "../../config/prompts";
import { getLocalModel } from "../../models/ModelRegistry";
import { localToolSupport } from "../../models/localToolSupport";
import { applyThinkingSuppression } from "../../services/ai/thinkingSuppression";
import { createOpenDesktopTargetTool } from "../../services/tools/openDesktopTargetTool";
import type { ControlWarmupPrompt } from "../../types/electron";
import { getCachedPlatform } from "../../utils/platform";
import { SCOPED_DESKTOP_DEFINITIONS, scopedInspection } from "./localDesktopTools";

// Warm only the stable CPU prefix. The real turn adds user instructions,
// dictionary, history and attachments. No executor crosses the IPC boundary.
export async function prewarmDesktopControl(
  model: string,
  mode: "control" | "background",
  signal: AbortSignal,
  disableThinking?: boolean
): Promise<boolean> {
  if (!isDesktopControlReleaseEnabled() || signal.aborted || getCachedPlatform() !== "win32") {
    return false;
  }
  const api = window.electronAPI;
  const entry = getLocalModel(model);
  if (!entry || entry.legacy || !localToolSupport(model, entry.supportsTools).supportsTools)
    return false;
  if (!(await api.modelCheck(model)) || signal.aborted) return false;

  // Foreground Control also offers skills, notes and connectors. Only the
  // first tool and the built-in opening instruction are common to those turns.
  const background = mode === "background";
  const [launcher, controls] = SCOPED_DESKTOP_DEFINITIONS;
  const definitions = background
    ? [launcher, { ...controls, ...scopedInspection }]
    : [createOpenDesktopTargetTool()];
  const system = background
    ? getScopedDesktopPrompt(SCOPED_DESKTOP_DEFINITIONS)
    : getDefaultPromptText("chatAgent");
  const template = {};
  applyThinkingSuppression(template, model, "local", { disableThinking });
  const prompt: ControlWarmupPrompt = {
    ...template,
    messages: [
      { role: "system", content: system },
      { role: "user", content: "." },
    ],
    tools: definitions.map(({ name, description, parameters }) => ({
      type: "function" as const,
      function: { name, description, parameters },
    })),
  };
  const id = crypto.randomUUID();
  const cancel = () => void api.llamaServerCancelStart(id).catch(() => {});
  signal.addEventListener("abort", cancel, { once: true });
  try {
    return await api.llamaServerPrewarmControl(model, id, prompt);
  } finally {
    signal.removeEventListener("abort", cancel);
  }
}
