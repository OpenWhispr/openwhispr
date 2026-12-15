import {
  captureTranscriptScope,
  isTranscriptScopeCurrent,
  observeTranscriptScope,
  type TranscriptScope,
} from '@/lib/transcriptScope';
import { transcribeAndCleanup } from '@/android/dictation/transcribeAndCleanup';
import { snapshotTranscriptionJob, type TranscriptionJobRoute } from '@/lib/inferenceRouting';
import {
  getPreferredTranscriptionLanguage,
  getPreferredTranscriptionLanguages,
} from '@/android/shared/lib/transcriptionLanguage';
import { ReasoningService } from '@/android/reasoning/ReasoningService';
import { LocalTranscriptionService } from '@/android/transcription/LocalTranscriptionService';
import { useConfigStore } from '@/android/store/useConfigStore';
import { useTranscriptStore } from '@/android/store/useTranscriptStore';
import { modelReady } from './models';
import { selectedCleanupModel, selectedTextModel } from './LocalTextModel';
import { selectedSpeechModel } from './speechSelection';
import { isSherpaSpeechModel, speechModelSupportsLanguages } from './speechCapabilities';
import type { Recording } from '../../modules/android-dictation/src';
import type { KeyboardTone } from '@/android/types';
import { dictationToneStyle, type ToneKind } from './style/toneStyle';
import { cleanupSavedOnDevice } from '@/lib/aiWorkflows.android';
import i18n from './strings';
import * as Crypto from 'expo-crypto';
import { insightsScope, countSpokenWords, recordInsight } from './insights';
import {
  buildSelectionEditUserPrompt,
  extractSelectionEditReplacement,
  SELECTION_EDIT_SYSTEM_PROMPT,
  SelectionEditError,
} from './selectionEdit';
import { dlog, startTimer } from '@/android/lib/debugLog';
import { failureFields, recordingRun, routeFields } from '@/android/dictation/dictationLog';

export type DictationMode = 'dictate' | 'translate' | 'write' | 'edit';
export class AndroidCleanupError extends Error {
  constructor(
    message: string,
    readonly transcript: string,
  ) {
    super(message);
    this.name = 'AndroidCleanupError';
  }
}
export interface AndroidJob {
  historyScope: TranscriptScope;
  eventId: string;
  startedAt: string;
  localDate: string;
  accountScope: string;
  route: TranscriptionJobRoute;
  mode: DictationMode;
  target: string;
  selection: string;
  language?: string;
  tone?: KeyboardTone;
  /** Tone & Style's kind of app for this dictation, set with `tone` while it is on. */
  appCategory?: ToneKind;
  /** The debug log's id for this dictation (the bubble's, made at its start). */
  run?: string;
}

/**
 * Where the bubble's Assistant, Translate and Edit selection run: the Assistant task on Processing.
 * With nothing saved for it, the Assistant runs the same default Text cleanup would; it no longer
 * follows a choice saved for cleanup (see assistantSplitConfig).
 */
export function assistantRoute(route: TranscriptionJobRoute): {
  route: TranscriptionJobRoute['agentRoute'];
  unavailable?: string;
  scope: 'agent';
} {
  return { route: route.agentRoute, unavailable: route.agentUnavailable, scope: 'agent' };
}

/**
 * One log line per bubble Assistant, Translate or Edit take: the task it ran on, where it was sent
 * and which model answered. Never the words.
 */
export function assistantLogLine(
  mode: DictationMode,
  assistant: ReturnType<typeof assistantRoute>,
  answeredBy: string | undefined,
  elapsedMs: number,
): string {
  const route = assistant.route;
  const target =
    route?.mode === 'providers'
      ? `providers provider=${route.providerId ?? '?'} model=${route.modelId ?? '?'}`
      : (route?.mode ?? 'none');
  return `[android-assistant] mode=${mode} task=${assistant.scope} route=${target} answeredBy=${answeredBy || '?'} elapsedMs=${elapsedMs}`;
}

export function createAndroidJob(
  mode: DictationMode = 'dictate',
  target = 'Spanish',
  selection = '',
  app?: string,
  run?: string,
): AndroidJob {
  const config = useConfigStore.getState().config;
  const now = new Date();
  const toneStyle = dictationToneStyle(config, app);
  const job: AndroidJob = {
    eventId: Crypto.randomUUID(),
    startedAt: now.toISOString(),
    localDate: `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`,
    accountScope: insightsScope(),
    historyScope: captureTranscriptScope(),
    route: snapshotTranscriptionJob('dictation', ['cleanup', 'agent']),
    mode,
    target,
    selection,
    language: getPreferredTranscriptionLanguage(),
    tone: toneStyle?.tone,
    appCategory: toneStyle?.appCategory,
    run,
  };
  logJobCreated(job);
  return job;
}

// Where each part of a dictation will run: ids and names only, never the words or the selection.
function logJobCreated(job: AndroidJob): void {
  const { route } = job;
  dlog.info('pipe', 'job.created', {
    run: job.run,
    mode: job.mode,
    provider: route.provider,
    model: route.inferenceRoute?.modelId,
    lang: job.language ?? 'auto',
    tone: job.tone,
    category: job.appCategory,
    selection: !!job.selection,
  });
  const text = job.mode === 'dictate' ? route.cleanupRoute : assistantRoute(route).route;
  dlog.info('pipe', 'job.route', {
    run: job.run,
    scope: job.mode === 'dictate' ? 'cleanup' : assistantRoute(route).scope,
    ...routeFields(text),
    reason: (job.mode === 'dictate' ? route.cleanupUnavailable : assistantRoute(route).unavailable)
      ? 'unavailable'
      : undefined,
  });
}
export async function ensureAndroidModels(job: AndroidJob): Promise<void> {
  const speech = selectedSpeechModel();
  if (
    job.route.provider === 'local' &&
    !speechModelSupportsLanguages(
      speech,
      job.language ? [job.language] : getPreferredTranscriptionLanguages(),
    )
  )
    throw new Error(
      i18n.t(isSherpaSpeechModel(speech) ? 'unsupportedLanguage' : 'moonshineEnglishOnly'),
    );
  if (job.route.provider === 'local' && !(await modelReady(speech)))
    throw new Error(i18n.t('speechDownloadNeeded'));
  const config = useConfigStore.getState().config;
  const cleanupRuns =
    config?.cleanupEnabled !== false &&
    (job.route.provider !== 'local' || cleanupSavedOnDevice(config));
  const textRoute =
    job.mode === 'dictate' ? job.route.cleanupRoute : assistantRoute(job.route).route;
  const localModel = job.mode === 'dictate' ? selectedCleanupModel() : selectedTextModel();
  if (
    textRoute?.mode === 'local' &&
    (job.mode !== 'dictate' || cleanupRuns) &&
    !(await modelReady(localModel))
  )
    throw new Error(i18n.t('textDownloadNeeded'));
}
export async function applyHistoryRetention(): Promise<void> {
  const days = useConfigStore.getState().config?.androidHistoryDays ?? -1;
  if (days < 0) return;
  const scope = captureTranscriptScope();
  const store = useTranscriptStore.getState();
  await store.loadTranscripts();
  if (!isTranscriptScopeCurrent(scope)) return;
  const cutoff = Date.now() - days * 86400000;
  for (const item of useTranscriptStore.getState().transcripts) {
    if (!isTranscriptScopeCurrent(scope)) return;
    if (item.createdAt <= cutoff) await useTranscriptStore.getState().deleteTranscript(item.id);
  }
}
const NO_CHAT =
  'Never ask a question, explain, comment or reply to the speaker: if the request is unclear, make your best reasonable attempt.';

/**
 * System prompts for the bubble's hold-menu actions. The speaker's words are data for the task,
 * never a conversation: a question pasted into their text field replaces what they selected.
 */
export function androidActionPrompt(
  mode: Exclude<DictationMode, 'dictate'>,
  target: string,
  sender: string | null,
): string {
  if (mode === 'translate')
    return `Translate the supplied text into ${target}. ${NO_CHAT} Return only the translation.`;
  if (mode === 'write')
    return [
      'Write the message, email or text the speaker asks for, in their voice, ready to send.',
      'Keep every name, recipient, date and detail from the request; when it names the recipient, greet them by name (for "Write Tim an email…", start with "Hi Tim,").',
      'Never use placeholders in square brackets such as [Name], [Your Name], [Date] or [Company]: leave out a detail nobody gave and write around it.',
      sender
        ? `Sign it from ${sender} when the message takes a sign-off.`
        : 'When the message takes a sign-off, end with the closing word alone, without a name.',
      'Do not invent facts the request does not give, and do not add a subject line unless asked.',
      NO_CHAT,
      'Return only the message, with no introduction or notes.',
    ].join(' ');
  return SELECTION_EDIT_SYSTEM_PROMPT;
}

// A question, an unchanged copy or a malformed reply is a failed edit: the selection stays as it
// was and the bubble offers Retry, with the reason in Home.
function editReplacement(reply: string, selection: string): string {
  try {
    return extractSelectionEditReplacement(reply, selection);
  } catch (error) {
    if (!(error instanceof SelectionEditError)) throw error;
    throw new Error(i18n.t(error.reason === 'question' ? 'editQuestion' : 'editNotApplied'));
  }
}

// Loaded on use: the auth store pulls in the auth client, which dictation itself never needs.
function senderFirstName(): string | null {
  const { useAuthStore } =
    require('@/android/store/useAuthStore') as typeof import('@/android/store/useAuthStore');
  const { getAccountFirstName } =
    require('@/android/shared/lib/accountDisplay') as typeof import('@/android/shared/lib/accountDisplay');
  return getAccountFirstName(useAuthStore.getState().user);
}

// A rewritten selection is about as long as the selection (plus its JSON escaping), so a long email
// must not be cut off.
function actionMaxTokens(job: AndroidJob): number {
  if (job.mode !== 'edit') return 384;
  return Math.min(2048, Math.max(384, Math.ceil(job.selection.length / 2)));
}

export async function processAndroidAudio(
  recording: Recording,
  job: AndroidJob,
  parentSignal: AbortSignal,
  stage: (value: string) => void,
): Promise<string> {
  const controller = new AbortController();
  const abort = () => controller.abort();
  const signal = controller.signal;
  const run = job.run ?? recordingRun(recording);
  const stopObserving = observeTranscriptScope(abort);
  parentSignal.addEventListener('abort', abort, { once: true });
  const assertCurrent = () => {
    if (parentSignal.aborted || signal.aborted || !isTranscriptScopeCurrent(job.historyScope))
      throw new Error(i18n.t('cancelled'));
  };
  try {
    assertCurrent();
    if (recording.noSpeech) {
      dlog.info('dict', 'skipped', { run, why: 'no_speech', audio_ms: recording.durationMs });
      throw new Error(i18n.t('noSpeech'));
    }
    await ensureAndroidModels(job).catch((error: unknown) => {
      dlog.warn('dict', 'models_missing', {
        run,
        provider: job.route.provider,
        ...failureFields(error),
      });
      throw error;
    });
    assertCurrent();
    const cancelSpeech = () => {
      if (job.route.provider === 'local') void LocalTranscriptionService.cancelTranscription();
    };
    signal.addEventListener('abort', cancelSpeech, { once: true });
    const output = await transcribeAndCleanup(
      {
        ...job.route,
        audioUri: recording.uri,
        jobId: job.eventId,
        clientTranscriptionId: job.eventId,
        language: job.language ?? 'auto',
        mimeType: 'audio/wav',
        requestContext: 'keyboard',
        purpose: 'dictation',
        keyboardTone: job.tone,
        keyboardAppCategory: job.appCategory,
      },
      {
        signal,
        transcriptionOnly: job.mode !== 'dictate',
        shouldCancel: () => signal.aborted,
        run,
        onStage: (value) => stage(value === 'cleaning' ? 'cleaning' : 'processing'),
      },
    ).finally(() => signal.removeEventListener('abort', cancelSpeech));
    assertCurrent();
    // A cleanup that failed offers the raw words in Home. One that never ran (nothing saved for it
    // under a key Default, or signed out) leaves them as the result, typed like any dictation; its
    // warning goes on the Home entry.
    if (output.transcription.cleanupWarning && !output.transcription.cleanupNotRun)
      throw new AndroidCleanupError(output.transcription.cleanupWarning, output.originalText);
    let text = output.text;
    if (job.mode !== 'dictate') {
      const assistant = assistantRoute(job.route);
      const area = job.mode === 'translate' ? 'trans' : 'asst';
      const target = {
        run,
        scope: assistant.scope,
        ...routeFields(assistant.route),
      };
      if (assistant.unavailable) {
        dlog.warn(area, 'skipped', { ...target, why: 'unavailable' });
        throw new Error(assistant.unavailable);
      }
      stage('cleaning');
      const assistantStartedAt = Date.now();
      const elapsed = startTimer();
      dlog.info(
        area,
        'request',
        job.mode === 'translate'
          ? { ...target, source_lang: job.language ?? 'auto', target_lang: job.target }
          : {
              ...target,
              kind: job.mode,
              selection: !!job.selection,
              in_chars: output.originalText.length,
            },
      );
      const result = await ReasoningService.processText({
        text:
          job.mode === 'edit'
            ? buildSelectionEditUserPrompt(output.originalText, job.selection)
            : output.originalText,
        systemPrompt: androidActionPrompt(job.mode, job.target, senderFirstName()),
        requestPurpose: 'agent',
        inferenceScope: assistant.scope,
        inferenceRoute: assistant.route,
        // The Assistant runs where its task is set (Processing). With nothing saved, its route
        // already keeps words transcribed on the phone there (androidRoutingPolicy.keepTextLocal).
        routing: assistant.route?.mode === 'providers' ? { sendToChosenProvider: true } : {},
        signal,
        maxTokens: actionMaxTokens(job),
      }).catch((error: unknown) => {
        dlog.error(area, 'failed', { ...target, ...failureFields(error), ms: elapsed() });
        throw error;
      });
      dlog.info(area, 'done', {
        ...target,
        model: result.model || target.model,
        ms: elapsed(),
        out_chars: result.text.length,
      });
      console.info(
        assistantLogLine(job.mode, assistant, result.model, Date.now() - assistantStartedAt),
      );
      try {
        text = job.mode === 'edit' ? editReplacement(result.text, job.selection) : result.text;
      } catch (error) {
        dlog.warn(area, 'rejected', { run, kind: job.mode, why: 'edit_not_applied' });
        throw error;
      }
    }
    assertCurrent();
    if (!text.trim()) {
      dlog.info('dict', 'empty', { run, mode: job.mode });
      throw new Error(i18n.t('noSpeech'));
    }
    // Count spoken input, never the expanded snippet or generated response.
    if (job.mode === 'dictate') {
      try {
        recordInsight(job.accountScope, {
          event_id: job.eventId,
          occurred_at: job.startedAt,
          local_date: job.localDate,
          word_count: countSpokenWords(output.originalText),
          spoken_duration_ms: recording.durationMs > 0 ? Math.round(recording.durationMs) : null,
          mode: job.route.provider === 'cloud' ? 'openwhispr_cloud' : job.route.provider,
          provider: job.route.provider,
          model: null,
          counter_version: 2,
        });
      } catch {
        /* Statistics must never prevent insertion. */
      }
    }
    const days = useConfigStore.getState().config?.androidHistoryDays ?? -1;
    if (days !== 0) {
      try {
        await useTranscriptStore.getState().addTranscript({
          text,
          originalText: output.originalText,
          duration: recording.durationMs / 1000,
          requestContext: 'keyboard',
          ...job.route,
          cleanupWarning: output.transcription.cleanupWarning,
        });
        await applyHistoryRetention();
      } catch (error) {
        console.warn('[dictation] history could not be saved', error);
        dlog.warn('dict', 'history.failed', { run, ...failureFields(error) });
      }
    }
    assertCurrent();
    return text;
  } finally {
    stopObserving();
    parentSignal.removeEventListener('abort', abort);
  }
}
