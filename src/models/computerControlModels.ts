import type { ComputerProfile } from "../types/electron";
import { localToolSupport } from "./localToolSupport";
import localSetup from "./localSetupTable.json" with { type: "json" };
import catalog from "./modelRegistryData.json" with { type: "json" };

interface ControlModel {
  id: string;
  sizeBytes?: number;
  draftSizeBytes?: number;
  supportsTools?: boolean;
  recommended?: boolean;
  legacy?: boolean;
}

const assistant = catalog.localProviders
  .flatMap<{ id: string; sizeBytes: number }>((provider) => provider.models)
  .find((model) => model.id === localSetup.models.assistant);

// In native control trials the 9B model had the best latency among the
// larger candidates. The 20B model finished more tasks but needed more RAM.
// Rank these ahead of general chat picks only after capability and RAM checks.
const controlPriority = new Map([
  ["qwen3.5-9b-q4_k_m", 2],
  ["gpt-oss-20b-mxfp4", 1],
]);

// Preserve the onboarding model's headroom, allowing half of additional RAM
// for extra weights as in llamaContextPolicy. This estimate never blocks use.
function suggestedRamGb(model: ControlModel, platform?: ComputerProfile["platform"]) {
  if (!assistant || !model.sizeBytes) return;
  const floor = localSetup.memoryNeededGb.assistant;
  const baseline = platform
    ? floor[platform === "darwin" ? "mac" : "pc"]
    : Math.max(floor.mac, floor.pc);
  const extraBytes = model.sizeBytes + (model.draftSizeBytes ?? 0) - assistant.sizeBytes;
  return baseline + Math.ceil((2 * Math.max(0, extraBytes)) / 1024 ** 3);
}

export function computerControlModels<T extends ControlModel>(
  models: T[],
  profile: ComputerProfile | null
) {
  const candidates = models.flatMap((model) => {
    const { tier } = localToolSupport(model.id, model.supportsTools);
    if (model.legacy || tier === "unsupported") return [];
    const gb = suggestedRamGb(model, profile?.platform);
    return gb ? [{ model, tier, gb }] : [];
  });
  // An empty catalog or an organization's restrictions aren't a RAM shortage.
  if (!candidates.length) return null;
  return candidates
    .filter(({ gb }) => !profile?.memoryGb || profile.memoryGb >= gb)
    .sort((a, b) => {
      const priority =
        (controlPriority.get(b.model.id) ?? 0) - (controlPriority.get(a.model.id) ?? 0);
      if (priority) return priority;
      if (a.tier !== b.tier) return a.tier === "capable" ? -1 : 1;
      if (!!a.model.recommended !== !!b.model.recommended) return a.model.recommended ? -1 : 1;
      return a.gb - b.gb;
    })
    .slice(0, 2);
}
