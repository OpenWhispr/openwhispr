/**
 * Meetings set to run on the phone (Processing → Meetings → On device): recorded here and
 * transcribed afterwards, with speaker names. Kept apart from the live-meeting clients so the
 * meeting store can ask without loading them.
 */
export function meetingOnDevice(): boolean {
  const { useConfigStore } =
    require('@/android/store/useConfigStore') as typeof import('@/android/store/useConfigStore');
  return useConfigStore.getState().config?.inference?.meeting?.mode === 'local';
}

/**
 * Where a meeting runs, the one rule every meeting screen asks (Processing → Meeting recording):
 * - `on_device`: recorded on the phone and transcribed afterwards, even for a Cloud account.
 * - `own_key`: live through the key saved for meetings, with or without an account.
 * - `private_mode`: Private mode with no key; recorded on the phone.
 * - `cloud`: live on OpenWhispr Cloud, which spends the account's words.
 * - `needs_account`: OpenWhispr Cloud without a real account; signing in comes first.
 */
export type MeetingRoute = 'on_device' | 'own_key' | 'private_mode' | 'cloud' | 'needs_account';

export function meetingRoute(): MeetingRoute {
  if (meetingOnDevice()) return 'on_device';
  // Loaded on use, so the meeting store can ask meetingOnDevice without loading the providers.
  const { meetingKey } =
    require('./providers/liveMeeting') as typeof import('./providers/liveMeeting');
  if (meetingKey()) return 'own_key';
  const { useProcessingModeStore } =
    require('@/android/shared/store/useProcessingModeStore') as typeof import('@/android/shared/store/useProcessingModeStore');
  if (useProcessingModeStore.getState().activeMode === 'private') return 'private_mode';
  const { useAuthStore } =
    require('@/android/store/useAuthStore') as typeof import('@/android/store/useAuthStore');
  const { requiresRealAccount } =
    require('@/android/lib/accountAccess') as typeof import('@/android/lib/accountAccess');
  return requiresRealAccount(useAuthStore.getState().user) ? 'needs_account' : 'cloud';
}

/** Recorded live (OpenWhispr Cloud or a key) rather than on the phone. */
export function meetingRecordsLive(route: MeetingRoute): boolean {
  return route === 'own_key' || route === 'cloud';
}
