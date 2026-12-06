import type { LocalModelKey } from '@/lib/localModelCatalog';
import { getPickedLocalModel } from '@/lib/inferenceRouting';
import { getPreferredTranscriptionLanguages } from '@/lib/transcriptionLanguage';
import { LocalTranscriptionService } from '@/services/transcription/LocalTranscriptionService';
import { selectLocalEngine, type LocalEngineChoice } from '@/services/transcription/localEngine';

/**
 * The on-device engine a dictation would use right now, kept for the keyboard's snapshot.
 * Whether a model is installed is an async native read, while the snapshot is built
 * synchronously, so the last resolved choice is held here and refreshed when it may change.
 */

let current: {
  choice: LocalEngineChoice;
  model: LocalModelKey | undefined;
  languages: string;
} | null = null;
let latestRefresh = 0;
const listeners = new Set<() => void>();

/** The last resolved choice; null before the first refresh or when availability can't be read. */
export function readKeyboardLocalEngine(): LocalEngineChoice | null {
  if (
    current?.model !== getPickedLocalModel('dictation') ||
    current?.languages !== getPreferredTranscriptionLanguages().join(',')
  )
    return null;
  return current?.choice ?? null;
}

/** Resolves the engine the way LocalTranscriptionService.transcribe does, stores it, notifies. */
export async function refreshKeyboardLocalEngine(): Promise<void> {
  const refresh = ++latestRefresh;
  const model = getPickedLocalModel('dictation');
  const languages = getPreferredTranscriptionLanguages();
  let next: typeof current;
  try {
    const availability = await LocalTranscriptionService.getAvailability();
    next = {
      choice: selectLocalEngine(languages, availability, model),
      model,
      languages: languages.join(','),
    };
  } catch {
    next = null;
  }
  // A refresh started later read newer state; an older one finishing last mustn't overwrite it.
  if (refresh !== latestRefresh) return;
  current = next;
  listeners.forEach((listener) => listener());
}

export function subscribeKeyboardLocalEngine(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}
