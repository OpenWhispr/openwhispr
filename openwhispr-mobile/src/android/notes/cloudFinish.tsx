import React, { useEffect, useRef } from 'react';
import { Animated, Easing, View } from 'react-native';
import Svg, { Circle } from 'react-native-svg';
import { Text } from '@/components/ui/Text';
import { SystemIcon } from '@/components/ui/SystemIcon';
import { useReduceMotion } from '../settings/kit';
import { GlassButton } from '../processingFable/look';
import { Shimmer, SoftChip } from './noteParts';
import { ProgressBar } from '../controls';
import { ANDROID_MODELS, useModelDownloads, type AndroidModelId } from '../models';
import type { OnDeviceSummaryStage } from './onDeviceSummary';
import { partNow, type MeetingWork } from './meetingWork';
import { useNotesLook } from './look';
import { useNotesT } from './strings';
import type { CloudFinishStage } from './cloudFinishStore';

export { useCloudFinishJob } from './cloudFinishStore';
export { useMeetingWorkJob } from './meetingWork';

type StepState = 'done' | 'active' | 'waiting';

const SPINNER_RADIUS = 9;
const SPINNER_DASH = (2 * Math.PI * SPINNER_RADIUS) / 16;

function Spinner() {
  const n = useNotesLook();
  const reduce = useReduceMotion();
  const spin = useRef(new Animated.Value(0)).current;
  useEffect(() => {
    if (reduce) return;
    const loop = Animated.loop(
      Animated.timing(spin, {
        toValue: 1,
        duration: 1200,
        easing: Easing.linear,
        useNativeDriver: true,
      }),
    );
    loop.start();
    return () => loop.stop();
  }, [reduce, spin]);
  return (
    <Animated.View
      style={{
        width: 20,
        height: 20,
        transform: [
          { rotate: spin.interpolate({ inputRange: [0, 1], outputRange: ['0deg', '360deg'] }) },
        ],
      }}
    >
      {/* Drawn, not a dashed border: Android can't fit whole dashes round a circle, so one gap
          came out short (Josh, 25 Nov). Eight equal dashes. */}
      <Svg width={20} height={20}>
        <Circle
          cx={10}
          cy={10}
          r={SPINNER_RADIUS}
          stroke={n.accent}
          strokeWidth={2}
          strokeDasharray={`${SPINNER_DASH} ${SPINNER_DASH}`}
          fill="none"
        />
      </Svg>
    </Animated.View>
  );
}

function Step({ state, label }: { state: StepState; label: string }) {
  const n = useNotesLook();
  const dark = n.theme.scheme === 'dark';
  return (
    <View
      accessible
      accessibilityLabel={label}
      style={{ flexDirection: 'row', alignItems: 'center', gap: 12, minHeight: 24 }}
    >
      {state === 'done' ? (
        <View
          style={{
            width: 20,
            height: 20,
            borderRadius: 10,
            backgroundColor: dark ? n.theme.tokens.successFill : 'rgba(52,168,83,0.16)',
            alignItems: 'center',
            justifyContent: 'center',
          }}
        >
          <SystemIcon
            name="checkmark"
            mdName="Check"
            size={12}
            color={dark ? n.success : '#2E7D45'}
          />
        </View>
      ) : state === 'active' ? (
        <Spinner />
      ) : (
        <View
          style={{
            width: 20,
            height: 20,
            borderRadius: 10,
            borderWidth: 1.5,
            borderColor: dark ? 'rgba(255,255,255,0.22)' : 'rgba(0,0,0,0.18)',
          }}
        />
      )}
      <Text
        style={{
          fontSize: 15,
          lineHeight: 20,
          color: state === 'active' ? n.text : n.tertiary,
          fontWeight: state === 'active' ? '500' : '400',
        }}
      >
        {label}
      </Text>
    </View>
  );
}

/** The Summary card while a Cloud note finishes: three steps ticking off over a shimmer. */
export function CloudFinishCard({
  stage,
  transcriptDone,
  onRetry,
}: {
  stage: CloudFinishStage;
  /** The transcript is stored and the note is `done`: only the summary is left. */
  transcriptDone: boolean;
  onRetry?: () => void;
}) {
  const t = useNotesT();
  const n = useNotesLook();
  if (stage === 'failed')
    return (
      <View testID="cloud-finish-failed" style={[n.edgeCard, { padding: 16, gap: 12 }]}>
        <View style={{ gap: 6 }}>
          <Text style={n.rowTitle}>{t('lastWordsFailed')}</Text>
          <Text style={{ fontSize: 14, lineHeight: 20, color: n.secondary }}>
            {t('lastWordsFailedBody')}
          </Text>
        </View>
        {onRetry ? <GlassButton label={t('tryAgain')} onPress={onRetry} /> : null}
      </View>
    );
  const saving = stage === 'saving';
  const speakers: StepState = saving ? 'waiting' : transcriptDone ? 'done' : 'active';
  const summary: StepState = saving || !transcriptDone ? 'waiting' : 'active';
  return (
    <View testID="cloud-finish" style={[n.edgeCard, { padding: 16, gap: 12 }]}>
      <Step
        state={saving ? 'active' : 'done'}
        label={saving ? t('savingLastWords') : t('transcriptSaved')}
      />
      <Step
        state={speakers}
        label={speakers === 'done' ? t('speakersSeparated') : t('namingSpeakers')}
      />
      <Step
        state={summary}
        label={summary === 'active' ? t('writingSummaryNow') : t('writingSummary')}
      />
      <Shimmer lines={5} />
    </View>
  );
}

/** "Part 3 of 8" under the transcribing step, indented to its label; a sweep before it's known. */
function TranscribingProgress({ work }: { work: MeetingWork }) {
  const t = useNotesT();
  const n = useNotesLook();
  const part = work.part;
  return (
    <View style={{ marginLeft: 32, gap: 6 }}>
      <ProgressBar
        value={part ? part.done / part.total : undefined}
        accessibilityLabel={
          part ? t('partOf', { done: partNow(part), total: part.total }) : undefined
        }
      />
      {part ? (
        <Text style={[n.rowSub, { color: n.secondary }]}>
          {t('partOf', { done: partNow(part), total: part.total })}
        </Text>
      ) : null}
    </View>
  );
}

const SPEAKER_MODEL = 'meeting-speakers';

/** Figma R4·P2: "18 of 42 MB" under Getting the speaker model, while it downloads at Stop. */
function SpeakerModelProgress() {
  const t = useNotesT();
  const n = useNotesLook();
  const fraction = useModelDownloads((state) => state.progress[SPEAKER_MODEL]);
  const total = ANDROID_MODELS[SPEAKER_MODEL].bytes / 1_000_000;
  return (
    <View style={{ marginLeft: 32, gap: 6 }}>
      <ProgressBar value={fraction} />
      {fraction !== undefined ? (
        <Text style={[n.rowSub, { color: n.secondary }]}>
          {t('megabytesOf', { done: Math.round(fraction * total), total: Math.round(total) })}
        </Text>
      ) : null}
    </View>
  );
}

function TryingAgain({ work }: { work: MeetingWork }) {
  const t = useNotesT();
  return work.retrying ? (
    <View style={{ flexDirection: 'row' }}>
      <SoftChip label={t('tryingAgain')} testID="meeting-trying-again" />
    </View>
  ) : null;
}

/**
 * Figma R2c: the Summary card while a recorded meeting is transcribed after Stop (on this phone,
 * or by Cloud for a Try again on Cloud): transcribing with its progress, separating speakers (on
 * this phone only: Cloud's transcript of a saved recording has no speakers), writing the summary,
 * over a shimmer.
 */
export function MeetingWorkCard({ work }: { work: MeetingWork }) {
  const t = useNotesT();
  const n = useNotesLook();
  const transcribing = work.stage === 'transcribing';
  const speakers: StepState = transcribing
    ? 'waiting'
    : work.stage === 'speakers'
      ? 'active'
      : 'done';
  const summary: StepState = work.stage === 'summary' ? 'active' : 'waiting';
  return (
    <View testID="meeting-work" style={[n.edgeCard, { padding: 16, gap: 12 }]}>
      <TryingAgain work={work} />
      <Step
        state={transcribing ? 'active' : 'done'}
        label={
          transcribing
            ? t(work.onPhone ? 'transcribingOnPhone' : 'transcribingRecording')
            : t(work.onPhone ? 'transcribedOnPhone' : 'transcribedRecording')
        }
      />
      {transcribing ? <TranscribingProgress work={work} /> : null}
      {!work.onPhone ? null : speakers === 'active' && work.speakerModel ? (
        // R4·P2: the speaker model is still coming, as a step of its own before speakers.
        <>
          <Step state="active" label={t('gettingSpeakerModel')} />
          <SpeakerModelProgress />
          <Step state="waiting" label={t('separatingSpeakers')} />
        </>
      ) : (
        <Step
          state={speakers}
          label={
            speakers === 'done'
              ? t('speakersSeparated')
              : speakers === 'active'
                ? t('separatingSpeakersNow')
                : t('separatingSpeakers')
          }
        />
      )}
      {work.summary ? (
        <Step
          state={summary}
          label={summary === 'active' ? t('writingSummaryNow') : t('writingSummary')}
        />
      ) : null}
      <Shimmer lines={5} />
    </View>
  );
}

/** Figma R2c·3: the Transcript tab while it works: the same first step, then grey lines. */
export function MeetingWorkTranscriptCard({ work }: { work: MeetingWork }) {
  const t = useNotesT();
  const n = useNotesLook();
  const transcribing = work.stage === 'transcribing';
  return (
    <View testID="meeting-work-transcript" style={[n.edgeCard, { padding: 16, gap: 12 }]}>
      <TryingAgain work={work} />
      <Step
        state="active"
        label={
          transcribing
            ? t(work.onPhone ? 'transcribingOnPhone' : 'transcribingRecording')
            : work.stage === 'speakers'
              ? t(work.speakerModel ? 'gettingSpeakerModel' : 'separatingSpeakersNow')
              : t('writingSummaryNow')
        }
      />
      {transcribing ? <TranscribingProgress work={work} /> : null}
      {work.stage === 'speakers' && work.speakerModel ? <SpeakerModelProgress /> : null}
      <Shimmer lines={5} />
    </View>
  );
}

/** A message card with one glass action: R2c·4 (couldn't transcribe) and R3·2 (saved for later). */
function MessageCard({
  testID,
  title,
  body,
  error,
  action,
  onAction,
}: {
  testID: string;
  title: string;
  body: string;
  /** Why the last try stopped before it started (a sign-in, the audio gone). */
  error?: string | null;
  action: string;
  onAction?: () => void;
}) {
  const n = useNotesLook();
  return (
    <View testID={testID} style={[n.edgeCard, { padding: 16, gap: 12 }]}>
      <View style={{ gap: 6 }}>
        <Text style={n.rowTitle}>{title}</Text>
        <Text style={{ fontSize: 14, lineHeight: 20, color: n.secondary }}>{body}</Text>
        {error ? (
          <Text
            testID={`${testID}-error`}
            accessibilityLiveRegion="polite"
            style={{ fontSize: 14, lineHeight: 20, color: n.error }}
          >
            {error}
          </Text>
        ) : null}
      </View>
      {onAction ? <GlassButton label={action} onPress={onAction} /> : null}
    </View>
  );
}

/** Figma R2c·4: transcribing failed; the recording stays in the note and Try again reruns it. */
export function MeetingFailedCard({
  onPhone,
  incomplete = false,
  error,
  onRetry,
}: {
  onPhone: boolean;
  /** Part of it was transcribed (a Cloud meeting cut short): the transcript shows below. */
  incomplete?: boolean;
  error?: string | null;
  onRetry?: () => void;
}) {
  const t = useNotesT();
  return (
    <MessageCard
      testID="meeting-failed"
      title={
        incomplete
          ? t('transcriptIncomplete')
          : t(onPhone ? 'transcribeFailed' : 'transcribeFailedCloud')
      }
      body={
        incomplete
          ? t('transcriptIncompleteBody')
          : t(onPhone ? 'transcribeFailedBody' : 'transcribeFailedCloudBody')
      }
      error={error}
      action={t('tryAgain')}
      onAction={onRetry}
    />
  );
}

/** Figma R3·2: only the audio was kept; Transcribe now runs it as the meeting setting says. */
export function SavedForLaterCard({
  minutes,
  error,
  onTranscribe,
}: {
  minutes: number;
  error?: string | null;
  onTranscribe?: () => void;
}) {
  const t = useNotesT();
  return (
    <MessageCard
      testID="meeting-saved-for-later"
      title={t('savedForLater')}
      body={minutes > 0 ? t('savedForLaterBody', { count: minutes }) : t('savedForLaterBodyShort')}
      error={error}
      action={t('transcribeNow')}
      onAction={onTranscribe}
    />
  );
}

/** "491 MB" or "1.3 GB", as the Models list writes sizes. */
const formatSize = (bytes: number) =>
  bytes >= 1e9 ? `${(bytes / 1e9).toFixed(1)} GB` : `${Math.round(bytes / 1e6)} MB`;

/** Figma R6·2: "120 of 491 MB" under Getting the text model. */
function TextModelProgress({ model }: { model: AndroidModelId }) {
  const t = useNotesT();
  const n = useNotesLook();
  const fraction = useModelDownloads((state) => state.progress[model]);
  const total = ANDROID_MODELS[model].bytes / 1_000_000;
  return (
    <View style={{ marginLeft: 32, gap: 6 }}>
      <ProgressBar value={fraction} />
      {fraction !== undefined ? (
        <Text style={[n.rowSub, { color: n.secondary }]}>
          {t('megabytesOf', { done: Math.round(fraction * total), total: Math.round(total) })}
        </Text>
      ) : null}
    </View>
  );
}

/**
 * Figma R6: Note formatting On device with no text model on the phone. Offers the model (1), shows
 * it downloading (2) and the summary being written (3), or says the download failed (4).
 */
export function OnDeviceSummaryCard({
  stage,
  model,
  onDownload,
}: {
  stage: OnDeviceSummaryStage | undefined;
  model: AndroidModelId;
  onDownload: () => void;
}) {
  const t = useNotesT();
  const n = useNotesLook();
  if (stage === 'downloading' || stage === 'writing') {
    const writing = stage === 'writing';
    return (
      <View testID="ondevice-summary-work" style={[n.edgeCard, { padding: 16, gap: 12 }]}>
        {writing ? null : <Step state="done" label={t('transcribedOnPhone')} />}
        <Step
          state={writing ? 'done' : 'active'}
          label={writing ? t('gotTextModel') : t('gettingTextModel')}
        />
        {writing ? null : <TextModelProgress model={model} />}
        <Step
          state={writing ? 'active' : 'waiting'}
          label={writing ? t('writingSummaryNow') : t('writingSummary')}
        />
        <Shimmer lines={5} />
      </View>
    );
  }
  if (stage === 'failed')
    return (
      <MessageCard
        testID="ondevice-summary-failed"
        title={t('textModelFailed')}
        body={t('textModelFailedBody')}
        action={t('tryAgain')}
        onAction={onDownload}
      />
    );
  return (
    <MessageCard
      testID="ondevice-summary-offer"
      title={t('writeSummaryOnPhone')}
      body={t('writeSummaryOnPhoneBody', {
        model: ANDROID_MODELS[model].title,
        size: formatSize(ANDROID_MODELS[model].bytes),
      })}
      action={t('downloadModel')}
      onAction={onDownload}
    />
  );
}
