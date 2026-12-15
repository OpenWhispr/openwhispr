import { isLocalCleanupOptionKey, type LocalCleanupModelKey } from '@/lib/localCleanupCatalog';
import { resolveLocalCleanupChoice } from '@/services/reasoning/LocalCleanupModelService';
import { useConfigStore } from '@/store/useConfigStore';

/**
 * The on-device OpenWhispr Text Edit GGUF model cleanup would use right now, kept for the
 * keyboard's snapshot. Model availability is an async filesystem read while the snapshot is
 * built synchronously, so the last resolved model is cached here and refreshed when it may change.
 */

let current: LocalCleanupModelKey | null = null;
let latestRefresh = 0;
const listeners = new Set<() => void>();

/** The last resolved GGUF cleanup model; null before first refresh or when none is usable. */
export function readKeyboardLocalCleanup(): LocalCleanupModelKey | null {
  return current;
}

/** Resolves the installed OpenWhispr Text Edit model, stores it, and notifies subscribers. */
export async function refreshKeyboardLocalCleanup(): Promise<void> {
  const refresh = ++latestRefresh;
  let next: LocalCleanupModelKey | null;
  try {
    const cleanupSelection = useConfigStore.getState().config?.inference?.cleanup;
    const rawPicked = cleanupSelection?.mode === 'local' ? cleanupSelection.modelId : undefined;
    const picked = isLocalCleanupOptionKey(rawPicked) ? rawPicked : undefined;
    const { choice } = await resolveLocalCleanupChoice(picked);
    next = choice.engine === 'openwhispr-gguf' ? choice.modelId : null;
  } catch {
    next = null;
  }
  if (refresh !== latestRefresh) return;
  if (current === next) return;
  current = next;
  listeners.forEach((listener) => listener());
}

export function subscribeKeyboardLocalCleanup(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
