import { Sentry } from '@/lib/sentry';

function report(name: string): (error: unknown) => void {
  return (error) => {
    Sentry.captureException(error, { tags: { sync: 'account-switch-wipe', step: name } });
  };
}

// Each store is required lazily and on its own, like withChatHistory: they sit above the sync
// engine, and one that fails to load or to clear must not leave the rest of the switch undone.
function step(name: string, run: () => Promise<unknown> | void): void {
  try {
    const pending = run();
    if (pending) pending.catch(report(name));
  } catch (error) {
    report(name)(error);
  }
}

// Another account signed in on this device. These stores never sync and aren't keyed by account,
// so the notes wipe doesn't reach them: the dictation history (and interrupted provider jobs that
// would become history rows), the Google Calendar connections, the custom AI actions (deleted by
// wipeAllSyncableData; re-read here) and the custom prompts. AI Models selections and provider
// keys are left in place: they are documented to survive sign-out.
export function forgetPreviousAccountData(): void {
  step('transcripts', () => {
    const { useTranscriptStore } =
      require('@/store/useTranscriptStore') as typeof import('@/store/useTranscriptStore');
    return useTranscriptStore.getState().clearTranscripts({ clearMemoryImmediately: true });
  });
  step('google-calendar', () => {
    const { forgetAllGoogleCalendarAccounts } =
      require('@/services/calendar/GoogleCalendarService') as typeof import('@/services/calendar/GoogleCalendarService');
    const { useGoogleCalendarStore } =
      require('@/store/useGoogleCalendarStore') as typeof import('@/store/useGoogleCalendarStore');
    // The cached rows and generation fence update before the first await; Keychain erase follows.
    const forgotten = forgetAllGoogleCalendarAccounts();
    useGoogleCalendarStore.getState().reset();
    return forgotten;
  });
  step('actions', () => {
    const { useActionsStore } =
      require('@/store/useActionsStore') as typeof import('@/store/useActionsStore');
    useActionsStore.getState().initialize();
  });
  step('custom-prompts', () => {
    const { useCustomPromptsStore } =
      require('@/store/useCustomPromptsStore') as typeof import('@/store/useCustomPromptsStore');
    useCustomPromptsStore.getState().reset();
  });
}
