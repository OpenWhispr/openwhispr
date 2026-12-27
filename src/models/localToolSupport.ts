import { runsOnlyDictationCleanup } from "../config/cleanupPromptProfiles";

// Older catalogs have no tool flag. Preserve the engine's 4B fallback, using
// the parameter count in the model ID, never the quantized download size.
export function localToolSupport(modelId: string, declared?: boolean) {
  const parametersB = Number(modelId.match(/-(\d+(?:\.\d+)?)b\b/i)?.[1] ?? 0);
  const supportsTools = !runsOnlyDictationCleanup(modelId) && (declared ?? parametersB >= 4);
  const tier = !supportsTools ? "unsupported" : parametersB < 8 ? "experimental" : "capable";
  return { supportsTools, parametersB, tier } as const;
}
