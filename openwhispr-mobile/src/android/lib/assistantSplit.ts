import type { UserConfig } from '@/android/types';

function dictationOnPhone(config: UserConfig): boolean {
  return config.defaultMode === 'private' || config.inference?.dictation?.mode === 'local';
}

/**
 * The Assistant (the bubble's hold menu) ran on Text cleanup's engine until it had a task of its
 * own, and with nothing saved for it, it kept following cleanup, so switching cleanup moved it too.
 * A config from then gives the Assistant cleanup's saved selection as its own, with cleanup's
 * remembered providers and automatic hold, so it keeps running where it ran and only moves when
 * the user moves it. Where dictation runs on the phone and cleanup on Cloud, the Assistant ran on
 * the phone, so it is saved On device. With nothing saved for cleanup either, both use the same
 * default, so the Assistant is left unset. Anything already saved for the Assistant is left
 * alone.
 */
export function assistantSplitConfig(config: UserConfig): Partial<UserConfig> {
  const cleanup = config.inference?.cleanup;
  if (config.inference?.agent || !cleanup) return { assistantSplit: true };
  // Words transcribed on the phone went to a Cloud cleanup route marked private, so the Assistant
  // ran them on the phone's text model; it keeps doing that, now shown as On device.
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
