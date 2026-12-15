import * as FileSystem from 'expo-file-system/legacy';
import { AndroidDictation } from '../../../modules/android-dictation/src';
import { isAccountRequiredError } from '@/android/shared/lib/accountRequiredError';
import { useAuthStore } from '@/android/store/useAuthStore';
import { createAndroidJob, processAndroidAudio, type AndroidJob } from '../pipeline';
import { dlog, newRunId } from '@/android/lib/debugLog';
import { failureFields } from '@/android/dictation/dictationLog';

// Onboarding practice is the free Cloud trial, whatever mode the phone has saved.
const PRACTICE_ROUTE: AndroidJob['route'] = {
  provider: 'cloud',
  cleanupRoute: { mode: 'openwhispr', scope: 'cleanup' },
  agentRoute: { mode: 'openwhispr', scope: 'agent' },
};

type PracticeFailureKey =
  | 'noSpeech'
  | 'practiceFailed'
  | 'noSpeechHold'
  | 'practiceFailedHold'
  | 'practiceSignIn';

/**
 * The practice's own words for a failure: no speech, free tries used up, or try again. The raw
 * error (a native exception, an HTTP status) goes to the log, never to the card. [gesture] is how
 * the step starts a take: the menu practices only start on a hold (a tap there just nudges), so
 * their copy says hold.
 */
export function practiceFailure(
  t: (key: PracticeFailureKey) => string,
  failure: unknown,
  gesture: 'tap' | 'hold' = 'tap',
): string {
  const message = failure instanceof Error ? failure.message : String(failure);
  const hold = gesture === 'hold';
  if (/hear|speech/i.test(message)) return t(hold ? 'noSpeechHold' : 'noSpeech');
  // Only the hold-menu practices spend the server's 5-try anonymous onboarding
  // allowance; Practice 1 (tap) and transient missing-session errors stay retryable.
  if (hold && isAccountRequiredError(failure)) {
    console.warn('[onboarding] practice needs sign-in', message);
    return t('practiceSignIn');
  }
  console.warn('[onboarding] practice failed', message);
  return t(hold ? 'practiceFailedHold' : 'practiceFailed');
}

export { requestMicrophone, type MicAccess } from './microphoneAccess';

// The native module keeps one in-app recording. "Already active" there means a recording nothing
// here owns any more: a practice screen that unmounted, or was rebuilt by a sign-in, while its start
// was still in flight (Josh's A73, 23 Nov: a recording left open for 4 minutes).
const ALREADY_ACTIVE = /already active/i;

async function discard(audio: { uri?: string } | null): Promise<void> {
  if (audio?.uri) await FileSystem.deleteAsync(audio.uri, { idempotent: true }).catch(() => {});
}

// The practice bubble records inside the app, so it works before the overlay and
// accessibility switches are on, and runs the same pipeline the real bubble uses.
export class PracticeRecorder {
  private recording = false;
  private starting: Promise<boolean> | null = null;
  private cancelRequested = false;
  private controller: AbortController | null = null;
  // The debug log's id for the take being recorded.
  private runId = '';

  /**
   * Starts listening; resolves false when a cancel came in while it started. A second call while one
   * is starting or listening shares it rather than asking the native module for a second recording.
   */
  start(): Promise<boolean> {
    if (!AndroidDictation)
      return Promise.reject(new Error('Dictation is not available on this device.'));
    if (this.recording) return Promise.resolve(true);
    if (this.starting) return this.starting;
    this.controller?.abort();
    this.cancelRequested = false;
    const starting = this.open().finally(() => {
      if (this.starting === starting) this.starting = null;
    });
    this.starting = starting;
    return starting;
  }

  private async open(): Promise<boolean> {
    const dictation = AndroidDictation!;
    this.runId = newRunId('d');
    try {
      await dictation.startRecording(true);
    } catch (error) {
      if (!ALREADY_ACTIVE.test((error as Error).message)) {
        dlog.error('dict', 'capture.failed', {
          run: this.runId,
          surface: 'practice',
          ...failureFields(error),
        });
        throw error;
      }
      dlog.warn('dict', 'capture.reopen', {
        run: this.runId,
        surface: 'practice',
        why: 'already_active',
      });
      await discard(await dictation.stopRecording(true).catch(() => null));
      await dictation.startRecording(true);
    }
    if (this.cancelRequested) {
      await discard(await dictation.stopRecording(true).catch(() => null));
      return false;
    }
    this.recording = true;
    dlog.info('dict', 'capture.start', { run: this.runId, surface: 'practice' });
    return true;
  }

  async cancel(): Promise<void> {
    this.controller?.abort();
    this.controller = null;
    if (this.starting) {
      this.cancelRequested = true;
      await this.starting.catch(() => false);
      return;
    }
    if (!this.recording || !AndroidDictation) return;
    this.recording = false;
    dlog.info('dict', 'capture.discard', { run: this.runId, surface: 'practice' });
    await discard(await AndroidDictation.stopRecording(true).catch(() => null));
  }

  async finish(): Promise<string> {
    return this.run(createAndroidJob('dictate'));
  }

  /**
   * Practice 2: the spoken words are a request ("write Tim an email…"), run through the same
   * Assistant pipeline the bubble's menu uses.
   */
  async finishWrite(): Promise<string> {
    return this.run(createAndroidJob('write'));
  }

  /**
   * Practice 3: the spoken words are an instruction for [selection] ("make it friendlier"), run through
   * the same Edit selection pipeline the bubble's menu uses. Returns the replacement for the selection.
   */
  async finishEdit(selection: string, target: string): Promise<string> {
    return this.run(createAndroidJob('edit', target, selection));
  }

  private async run(base: AndroidJob): Promise<string> {
    if (!AndroidDictation) throw new Error('Dictation is not available on this device.');
    this.recording = false;
    const audio = await AndroidDictation.stopRecording(false);
    const run = this.runId || undefined;
    dlog.info('dict', 'capture.done', {
      run,
      surface: 'practice',
      mode: base.mode,
      audio_ms: audio.durationMs,
    });
    const controller = new AbortController();
    this.controller = controller;
    try {
      const auth = useAuthStore.getState();
      if (!auth.sessionCookie) await auth.ensureAnonymousSession();
      const job: AndroidJob = { ...base, route: PRACTICE_ROUTE, run };
      const output = await processAndroidAudio(audio, job, controller.signal, () => {});
      return base.mode === 'edit' ? output : output.trim();
    } finally {
      if (this.controller === controller) this.controller = null;
      await FileSystem.deleteAsync(audio.uri, { idempotent: true }).catch(() => {});
    }
  }

  get active(): boolean {
    return this.recording;
  }

  /** Listening, or on the way to it. */
  get busy(): boolean {
    return this.recording || this.starting !== null;
  }
}
