import { requireOptionalNativeModule } from 'expo';
import { localDate } from '@/android/home/model';
import type { Transcript, UserConfig } from '@/android/types';

const DAY_MS = 24 * 60 * 60 * 1000;
const MIN_INSTALL_AGE_DAYS = 7;
const MIN_DICTATIONS = 20;
const MIN_ACTIVE_DAYS = 3;
const ACTIVE_WINDOW_DAYS = 7;
/** Google limits how often its prompt shows without saying how; asking more often only wastes requests. */
const REPEAT_DAYS = 120;

interface StoreReviewModule {
  isAvailableAsync(): Promise<boolean>;
  requestReview(): Promise<void>;
}

// Importing expo-store-review crashes a build made before it was added, which an OTA update can reach.
const storeReview = requireOptionalNativeModule<StoreReviewModule>('ExpoStoreReview');

/** False without the Play Store, and on a build without the native module. */
export async function isAppReviewAvailable(): Promise<boolean> {
  return (await storeReview?.isAvailableAsync()) ?? false;
}

/** Rejects when Google Play can't be reached. Play may decide not to show its prompt, and never says so. */
export async function requestAppReview(): Promise<void> {
  await storeReview?.requestReview();
}

interface AppReviewInput {
  transcripts: readonly Transcript[];
  config: UserConfig | null;
  installedAt: number | null;
  now: number;
}

/** Counts dictations rather than app opens, since the bubble records without opening the app. */
export function isAppReviewDue({ transcripts, config, installedAt, now }: AppReviewInput): boolean {
  if (!config || installedAt === null) return false;
  if (now - installedAt < MIN_INSTALL_AGE_DAYS * DAY_MS) return false;
  if (now - Date.parse(config.appReviewRequestedAt ?? '') < REPEAT_DAYS * DAY_MS) return false;

  let completed = 0;
  let latest: Transcript | null = null;
  const activeDays = new Set<string>();
  for (const transcript of transcripts) {
    if (transcript.requestContext !== 'keyboard' && transcript.requestContext !== 'recording') {
      continue;
    }
    if (!latest || transcript.createdAt > latest.createdAt) latest = transcript;
    if (transcript.status === 'failed') continue;
    completed += 1;
    if (now - transcript.createdAt < ACTIVE_WINDOW_DAYS * DAY_MS) {
      activeDays.add(localDate(new Date(transcript.createdAt)));
    }
  }
  return (
    completed >= MIN_DICTATIONS && activeDays.size >= MIN_ACTIVE_DAYS && latest?.status !== 'failed'
  );
}
