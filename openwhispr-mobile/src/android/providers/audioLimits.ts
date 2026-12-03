/** OpenAI's limit for one uploaded file, which its protocol's other servers share. */
export const PROVIDER_AUDIO_LIMIT_BYTES = 25 * 1024 * 1024;

/**
 * The largest file each provider takes in one upload, from its own docs: OpenAI and Groq (a
 * direct upload) take 25 MB, Deepgram 2 GB, AssemblyAI 2.2 GB. A custom server speaks OpenAI's
 * protocol, so it keeps OpenAI's limit. A longer recording is split to fit (TranscriptionService).
 */
const PROVIDER_FILE_LIMITS: Record<string, number> = {
  deepgram: 2 * 1000 ** 3,
  assemblyai: 2.2 * 1000 ** 3,
};

export function providerAudioLimitBytes(providerId: string): number {
  return PROVIDER_FILE_LIMITS[providerId] ?? PROVIDER_AUDIO_LIMIT_BYTES;
}
