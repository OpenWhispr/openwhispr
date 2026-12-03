import type { InferenceSelection } from '@/android/providers/mobileProviders';
import type { UserConfig } from '@/android/types';

/** Whether dictation runs on the phone: Local Mode, or Dictation set to On device. */
function dictationOnPhone(config: UserConfig): boolean {
  return config.defaultMode === 'private' || config.inference?.dictation?.mode === 'local';
}

/**
 * What an Assistant with nothing saved runs and shows: on the phone when dictation is
 * (androidRoutingPolicy.keepTextLocal), otherwise OpenWhispr Cloud. In Bring Your Own Key mode it
 * waits for a key, so nothing is chosen for it.
 */
export function unsavedAssistantSelection(config: UserConfig): InferenceSelection | undefined {
  if (dictationOnPhone(config)) return { mode: 'local' };
  if (config.defaultMode === 'providers') return undefined;
  return { mode: 'openwhispr' };
}

/**
 * Saves a choice for an Assistant with none, so it keeps running exactly what its row shows and
 * never moves when another task does (dictation included). Runs on every load and save.
 */
export function withAssistantSaved(config: UserConfig): UserConfig {
  if (config.inference?.agent) return config;
  const selection = unsavedAssistantSelection(config);
  if (!selection) return config;
  return { ...config, inference: { ...config.inference, agent: selection } };
}

/**
 * The Assistant (the bubble's hold menu) ran on Text cleanup's engine until it had a task of its
 * own, and with nothing saved for it, it kept following cleanup, so switching cleanup moved it too.
 * A config from then gives the Assistant cleanup's saved selection as its own, with cleanup's
 * remembered providers and automatic hold, so it keeps running where it ran. Where dictation runs
 * on the phone and cleanup on Cloud, the Assistant ran on the phone (cleanup's route was marked
 * private), so it is saved On device. With nothing saved for cleanup, withAssistantSaved gives it
 * what its row shows. Anything already saved for the Assistant is left alone.
 */
export function assistantSplitConfig(config: UserConfig): Partial<UserConfig> {
  const cleanup = config.inference?.cleanup;
  if (config.inference?.agent || !cleanup) return { assistantSplit: true };
  if (cleanup.mode === 'openwhispr' && dictationOnPhone(config))
    return { assistantSplit: true, inference: { ...config.inference, agent: { mode: 'local' } } };
  const rememberedCleanup = config.rememberedInference?.cleanup;
  const pinned = config.pinnedInference ?? [];
  return {
    assistantSplit: true,
    inference: { ...config.inference, agent: cleanup },
    ...(rememberedCleanup && !config.rememberedInference?.agent
      ? { rememberedInference: { ...config.rememberedInference, agent: rememberedCleanup } }
      : {}),
    ...(pinned.includes('cleanup') && !pinned.includes('agent')
      ? { pinnedInference: [...pinned, 'agent'] }
      : {}),
  };
}
