import { requireOptionalNativeModule } from 'expo';
import { isCompletedDictation } from '@/lib/githubStarNudge';
import { localDateKey } from '@/lib/groupByDay';
import type { Transcript, UserConfig } from '@/types';

const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_INSTALL_AGE_DAYS = 7;
const MIN_DICTATIONS = 20;
const MIN_ACTIVE_DAYS = 3;
const ACTIVE_WINDOW_DAYS = 7;
/** Apple shows its prompt at most three times in 365 days. */
const REPEAT_DAYS = 120;
const STAR_CARD_QUIET_DAYS = 7;

interface StoreReviewModule {
  isAvailableAsync(): Promise<boolean>;
  requestReview(): Promise<void>;
}

// Importing expo-store-review crashes a build made before it was added, which an OTA update can reach.
const storeReview = requireOptionalNativeModule<StoreReviewModule>('ExpoStoreReview');

/** False on TestFlight, and on a build without the native module. */
export async function isAppReviewAvailable(): Promise<boolean> {
  return (await storeReview?.isAvailableAsync()) ?? false;
}

/** iOS may decide not to show its prompt, and never says so. */
export async function requestAppReview(): Promise<void> {
  await storeReview?.requestReview();
}

function requestedWithin(config: UserConfig, days: number, now: number): boolean {
  return now - Date.parse(config.appReviewRequestedAt ?? '') < days * DAY_MS;
}

export function wasReviewRequestedRecently(config: UserConfig | null, now: number): boolean {
  return config !== null && requestedWithin(config, STAR_CARD_QUIET_DAYS, now);
}

interface AppReviewInput {
  transcripts: readonly Transcript[];
  config: UserConfig | null;
  installedAt: number | null;
  now: number;
}

/** Counts dictations rather than app opens, since the keyboard records without opening the app. */
export function isAppReviewDue({ transcripts, config, installedAt, now }: AppReviewInput): boolean {
  if (!config || installedAt === null) return false;
  if (now - installedAt < MIN_INSTALL_AGE_DAYS * DAY_MS) return false;
  if (requestedWithin(config, REPEAT_DAYS, now)) return false;

  let completed = 0;
  let latest: Transcript | null = null;
  const activeDays = new Set<string>();
  for (const transcript of transcripts) {
    // Dictations synced from the desktop app have no context.
    if (transcript.requestContext !== 'keyboard' && transcript.requestContext !== 'recording') {
      continue;
    }
    if (!latest || transcript.createdAt > latest.createdAt) latest = transcript;
    if (!isCompletedDictation(transcript)) continue;
    completed += 1;
    if (now - transcript.createdAt < ACTIVE_WINDOW_DAYS * DAY_MS) {
      activeDays.add(localDateKey(new Date(transcript.createdAt)));
    }
  }
  return (
    completed >= MIN_DICTATIONS && activeDays.size >= MIN_ACTIVE_DAYS && latest?.status !== 'failed'
  );
}
