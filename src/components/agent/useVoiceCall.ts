import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getSettings, useSettingsStore } from "../../stores/settingsStore";
import { resolveChatStreamingInference } from "../../helpers/dictationAgentInference.js";
import { isVoiceStopCommand } from "../../helpers/desktop/voiceStop.mjs";
import { resolvePreferredMicrophone } from "../../helpers/microphoneSelection";
import logger from "../../utils/logger";
import { createSpeechChunker } from "../../services/voice/speechChunker";
import { spellOutDates } from "../../services/voice/spokenDates";
import { playCallEndCue, playCallStartCue } from "../../utils/dictationCues";
import { createPcmPlayer, type PcmPlayer } from "../../services/voice/pcmPlayer";
import {
  float32FramesToPcm16Base64,
  parseLiveAudioSampleRate,
  pcm16Base64ToFloat32,
} from "../../services/voice/desktopLiveCallAdapter";
import { startMicStream, type MicStream } from "../../services/voice/micStream";
import type { DesktopLiveSessionStartRequest } from "../../types/desktopAgent";
import {
  DANGLING_CLAUSE_HOLD_MS,
  FILLER_GRACE_MS,
  STILL_WORKING_FILLER_MS,
  danglingInterruptionKind,
  detectSpokenLanguage,
  interruptionKind,
  isDanglingSpokenClause,
  isSpokenLanguage,
  moreInChatLine,
  onScreenLine,
  preparedLines,
  questionLine,
  stillWorkingLine,
  toolFiller,
  type SpokenLanguage,
} from "../../services/voice/voiceLines";
import type { InteractionQuestion } from "../../types/agentInteractions";
import type {
  VoiceCallLanguage,
  VoiceConversationEvent,
  VoiceConversationReadiness,
  VoiceSpeechProfile,
  VoiceTurnEndpoint,
} from "../../services/voice/types";
import type { TurnSpeechObserver } from "../chat/chatTurnEngine";

export { DANGLING_CLAUSE_HOLD_MS, FILLER_GRACE_MS, STILL_WORKING_FILLER_MS };

/** off → starting → active, and back to off when the call ends or fails to start. */
type VoiceCallSession = "off" | "starting" | "active";

/** Why a call didn't start: a readiness refusal, or the microphone. */
export type VoiceCallStartFailure =
  | Extract<VoiceConversationReadiness, { ready: false }>
  | { ready: false; reason: "mic-busy" | "mic-denied" | "start-failed" };

/** Why a running call ended without the user ending it. */
export type VoiceCallEndReason = "meeting" | "worker" | "idle" | "mic-lost";

/** A spoken turn: its text, and the observer that speaks its reply. */
export interface VoiceCallTurn {
  /** Unique identifier of this spoken turn. */
  id?: string;
  /** Prior turn identifier when `joinedRequest` continues an interrupted request. */
  replacesTurnId?: string | null;
  /** True when the turn's effective transcript ends mid-clause and may continue after a breath. */
  isDangling?: boolean;
  /** The latest speech-start (and its capture) belongs to a newer utterance. */
  speakingAgain?: boolean;
  /** What the user said: the message the chat shows. */
  text: string;
  speech: TurnSpeechObserver;
  /** The language to answer in; null answers in the one spoken. */
  replyLanguage: SpokenLanguage | null;
  /** A harness turn: write tools answer without running. */
  dryRunWrites: boolean;
  /** The request before, a pause cut short, with `text` joined on: what the model answers. */
  joinedRequest: string | null;
  /** False once the turn was dropped (talked over, stopped, the call ended): don't send it. */
  isCurrent: () => boolean;
  /**
   * Resolves true once playback of the reply actually starts, or false if the reply
   * finished or was dropped without ever playing audio (e.g. TTS failed or barge-in).
   */
  heard: Promise<boolean>;
  /** Resolves immediately when no user speech is currently active, or once the hold clears. */
  waitForSpeechIdle?: () => Promise<void>;
}

interface UseVoiceCallOptions {
  /**
   * What the user said answers the question card a turn waits on: true when it
   * did, and that turn's reply goes on being spoken as it resumes.
   */
  answersCard: (text: string, explicitStop: boolean) => boolean;
  /** The user started speaking (not in the harness): a turn may follow. */
  onSpeechStart: (overQuestion: boolean) => void;
  /** A finished spoken turn that starts a request. */
  onUserTurn: (turn: VoiceCallTurn) => void;
  /** The reply being spoken was dropped (barge-in or Stop): its turn should stop too. */
  onReplyDropped: (source?: "live_interruption") => void;
  /** The call ended on its own; the caller says why. */
  onEnded: (reason: VoiceCallEndReason) => void;
  /** A spoken turn couldn't be transcribed. */
  onTranscriptionFailed: () => void;
  /** Something besides speech keeps the call from idling out (a reply running, a card waiting). */
  isBusy: () => boolean;
  /** Post-tool-call grace window (ms) before speaking a waiting filler; 0 speaks immediately. */
  fillerGraceMs?: number;
  /** Delay (ms) after the initial filler before speaking a one-time progress line on long tools. */
  stillWorkingMs?: number;
  /** Tools that immediately prompt via UI/announce and should not play a tool-wait filler. */
  isSilentTool?: (toolName: string) => boolean;
}

interface TurnMetrics {
  endedAt: number;
  endpoint: VoiceTurnEndpoint | null;
  speechMs: number;
  sttMs: number;
  transcriptAt: number;
  firstTextAt?: number;
  firstReplyChunkAt?: number;
  firstChunkSentAt?: number;
  firstAudioAt?: number;
  /** First chunk only: waiting in the worker's TTS queue, then generating to first audio. */
  ttsQueueWaitMs?: number | null;
  ttsGenerateMs?: number | null;
  /** The engine ended the turn without a reply of its own (its failure or refusal was spoken). */
  failure?: "error" | "refused";
  chunks: number;
  calledTools: string[];
  availableTools: string[];
  /** Writes that ran, in order: the name, or "<name> (failed)". */
  ranWrites: string[];
  transcript: string;
  answer: string;
}

// A reply read aloud stops after this many sentences, with a line saying the rest
// is in the chat; the transcript keeps the whole answer. Bounded in code: brevity
// pressure in the prompt alone made the model skip tools (#2349's harness).
const MAX_SPOKEN_CHUNKS = 4;
// A line opening with one of these, in a call's languages, writes out an email:
// a draft, never read aloud.
const EMAIL_HEADER = /^(?:To|Cc|Subject|Para|Asunto|À|Objet|An|Betreff|प्रति|विषय)\s?:/i;
// A call ends after 2.5 minutes with no speech either way and nothing in progress.
const IDLE_STOP_MS = 150_000;
const SESSION_TICK_MS = 10_000;
// Re-warm a local model every minute, well inside llama-server's 5-minute idle stop.
const KEEP_WARM_TICKS = 6;
// A pause in "Stop. That's enough. Thanks." can produce three transcripts.
const STOP_TAIL_GAP_MS = 1000;
const STOP_TAIL = /^(?:please|thanks|thank you|fine)[.!?,…\s]*$/iu;

const since = (from: number, to: number | undefined) =>
  to === undefined ? null : Math.round(to - from);

/**
 * The model that hears a call in this language: a local Parakeet-family one
 * unless the call's language needs Whisper. Main picks among the downloaded
 * ones, preferring the one dictation runs so its server isn't swapped.
 */
function recognizerPreferences(settings: ReturnType<typeof getSettings>) {
  return {
    preferredParakeet:
      settings.localTranscriptionProvider === "cohere"
        ? settings.cohereModel
        : settings.parakeetModel || undefined,
    preferredWhisper: settings.whisperModel || undefined,
  };
}

function uiSpokenLanguage(uiLanguage: string): SpokenLanguage {
  const base = uiLanguage.split("-")[0];
  return isSpokenLanguage(base) ? base : "en";
}

/**
 * A hands-free voice call on the agent window: an always-listening loop that turns
 * each spoken turn into a request and speaks the streamed answer back, with
 * barge-in. The call owns the microphone through the agent window's voice state,
 * so dictation stays off it while the call runs.
 */
export function useVoiceCall({
  answersCard,
  onSpeechStart,
  onUserTurn,
  onReplyDropped,
  onEnded,
  onTranscriptionFailed,
  isBusy,
  fillerGraceMs = 0,
  stillWorkingMs = 0,
  isSilentTool,
}: UseVoiceCallOptions) {
  const [session, setSession] = useState<VoiceCallSession>("off");
  const [liveRequest, setLiveRequest] = useState<DesktopLiveSessionStartRequest | null>(null);
  const [micMuted, setMicMutedState] = useState(false);
  const [speaking, setSpeaking] = useState(false);
  const [failure, setFailure] = useState<VoiceCallStartFailure | null>(null);
  const [harnessAvailable, setHarnessAvailable] = useState(false);
  const activeRef = useRef(false);
  const sessionIdRef = useRef<number | null>(null);
  // The call opened on its tone, so it closes on one.
  const startCuePlayedRef = useRef(false);
  const attemptRef = useRef<string | null>(null);
  const micRef = useRef<MicStream | null>(null);
  const micReopenAttemptRef = useRef(0);
  const micMutedRef = useRef(false);
  const inputHeldRef = useRef(false);
  const playerRef = useRef<PcmPlayer | null>(null);
  const [chunker] = useState(() => createSpeechChunker());
  const utteranceRef = useRef<string | null>(null);
  // Speech stream token rotated by stopSpeech() so stale chunks drop immediately
  // without colliding with a new announcement under the same turn utteranceId.
  const speechIdRef = useRef<string | null>(null);
  // Whether any of the reply being worked on was heard yet.
  const replyHeardRef = useRef(false);
  // Settles the latest turn's `heard` (true once playback begins, false if it ends unheard).
  const resolveHeardRef = useRef<(played: boolean) => void>(() => {});
  // When the user last started speaking, on main's clock (as a transcript's endedAt).
  const lastSpeechStartAtRef = useRef(0);
  const spokenStopAtRef = useRef<number | null>(null);
  const profileRef = useRef<VoiceSpeechProfile | null>(null);
  const responseDoneRef = useRef(false);
  const chunkIndexRef = useRef(0);
  const firstFillerAtRef = useRef(0);
  const spokeProgressRef = useRef(false);
  const pendingFillerRef = useRef<{
    utteranceId: string;
    toolNames: string[];
    timer: ReturnType<typeof setTimeout> | null;
  } | null>(null);
  const stillWorkingTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const speechIdleResolversRef = useRef<Array<() => void>>([]);
  // The reply's own sentences spoken, which MAX_SPOKEN_CHUNKS caps (not fillers or a card's question).
  const replyChunksRef = useRef(0);
  // The reply ran past what a reply may say aloud.
  const cutShortRef = useRef(false);
  const pendingSpeaksRef = useRef(0);
  // Text the claim check flagged: spoken only once the turn shows it stands.
  const heldChunksRef = useRef<string[] | null>(null);
  // The reply wrote out an email draft (no tool could send it): the rest of it isn't said.
  const writesDraftRef = useRef(false);
  const answerRef = useRef("");
  const claimCheckRef = useRef<((text: string) => boolean) | undefined>(undefined);
  // Playback is paused while the user may be talking over the answer (see speech-start).
  const heldForSpeechRef = useRef(false);
  // A card's question is being read out: what the user says over it is their answer.
  const askingRef = useRef(false);
  const heardLanguageRef = useRef<SpokenLanguage | null>(null);
  const harnessRef = useRef(false);
  const liveMultimodalActiveRef = useRef(false);
  const liveSessionIdRef = useRef<number | null>(null);
  const liveServerTurnOpenRef = useRef(false);
  const liveMuteCurrentTurnRef = useRef(false);
  const liveUnsubRef = useRef<(() => void) | null>(null);
  const livePendingFramesRef = useRef<Float32Array[]>([]);
  const lastActivityRef = useRef(0);
  const sessionTimerRef = useRef<ReturnType<typeof setInterval> | null>(null);
  const turnRef = useRef<TurnMetrics | null>(null);
  const startGenerationRef = useRef(0);
  // The language set back after main refused it: main never left the one it hears.
  const revertedLanguageRef = useRef<VoiceCallLanguage | null>(null);
  const callbacks = {
    answersCard,
    onSpeechStart,
    onUserTurn,
    onReplyDropped,
    onEnded,
    onTranscriptionFailed,
    isBusy,
    fillerGraceMs,
    stillWorkingMs,
    isSilentTool,
  };
  const callbacksRef = useRef(callbacks);
  callbacksRef.current = callbacks;

  const api = window.electronAPI?.voiceConversation;

  useEffect(() => {
    void api
      ?.isHarness()
      .then((value) => setHarnessAvailable(Boolean(value)))
      .catch(() => {});
  }, [api]);

  const notifySpeechIdle = useCallback(() => {
    const resolvers = speechIdleResolversRef.current;
    if (resolvers.length === 0) return;
    speechIdleResolversRef.current = [];
    for (const resolve of resolvers) resolve();
  }, []);

  const waitForSpeechIdle = useCallback(
    () =>
      heldForSpeechRef.current
        ? new Promise<void>((resolve) => {
            speechIdleResolversRef.current.push(resolve);
          })
        : Promise.resolve(),
    []
  );

  // The language this call speaks: its setting, or for Auto the one the reply is
  // written in, then the one last heard, then the UI's.
  const spokenLanguageFor = useCallback((text: string): SpokenLanguage => {
    const { voiceCallLanguage, uiLanguage } = getSettings();
    if (voiceCallLanguage !== "auto") return voiceCallLanguage;
    return detectSpokenLanguage(text) ?? heardLanguageRef.current ?? uiSpokenLanguage(uiLanguage);
  }, []);

  const speechProfile = useCallback((language: SpokenLanguage): VoiceSpeechProfile => {
    const { voiceCallVoice, voiceCallSpeed } = getSettings();
    return { voice: voiceCallVoice, speed: voiceCallSpeed, language };
  }, []);

  // Lines said while a tool runs play at once when they were synthesized ahead.
  const prepareLines = useCallback(
    (language: SpokenLanguage) => {
      void api
        ?.prepareSpeech({ texts: preparedLines(language), profile: speechProfile(language) })
        .catch(() => {});
    },
    [api, speechProfile]
  );

  const logTurn = useCallback(
    (outcome: string) => {
      const turn = turnRef.current;
      if (!turn) return;
      turnRef.current = null;
      // A tool filler can be heard long before the first model text arrives.
      const fromUserStop = (at?: number) =>
        turn.endpoint && at !== undefined
          ? turn.endpoint.endpointMs + Math.round(at - turn.endedAt)
          : null;
      const metrics = {
        speechMs: turn.speechMs,
        sttMs: turn.sttMs,
        transcriptToFirstTextMs: since(turn.transcriptAt, turn.firstTextAt),
        firstTextToFirstChunkMs: turn.firstTextAt
          ? since(turn.firstTextAt, turn.firstReplyChunkAt)
          : null,
        firstChunkToFirstAudioMs: turn.firstChunkSentAt
          ? since(turn.firstChunkSentAt, turn.firstAudioAt)
          : null,
        speechEndToFirstAudioMs: since(turn.endedAt, turn.firstAudioAt),
        // Adds the end-of-turn wait, which speechEndToFirstAudioMs starts after.
        userStopToFirstAudioMs: fromUserStop(turn.firstAudioAt),
        userStopToFirstTextMs: fromUserStop(turn.firstTextAt),
        endpointMs: turn.endpoint?.endpointMs ?? null,
        ttsQueueWaitMs: turn.ttsQueueWaitMs ?? null,
        ttsGenerateMs: turn.ttsGenerateMs ?? null,
        chunks: turn.chunks,
      };
      logger.info(
        "Voice call turn",
        { outcome, endpointReason: turn.endpoint?.reason ?? null, ...metrics },
        "voice-call"
      );
      if (harnessRef.current) {
        api?.reportTurn({
          outcome,
          transcript: turn.transcript,
          calledTools: turn.calledTools,
          availableTools: turn.availableTools,
          ranWrites: turn.ranWrites,
          answer: turn.answer,
          endedAt: turn.endedAt,
          metrics,
        });
      }
    },
    [api]
  );

  // Main hears of a hold, so a word or two said over the reply ends its turn at the first pause.
  // Only over the reply's audio: a turn waiting silently (on a card, or working), or an
  // answer said over a question's read-out, keeps Smart Turn's ending.
  const holdForSpeech = useCallback(
    (held: boolean) => {
      if (heldForSpeechRef.current === held) return;
      heldForSpeechRef.current = held;
      if (!held) notifySpeechIdle();
      const sessionId = sessionIdRef.current;
      const audible =
        !askingRef.current &&
        (Boolean(playerRef.current?.isPlaying()) || pendingSpeaksRef.current > 0);
      if (sessionId !== null && (!held || audible)) api?.holdReply(sessionId, held);
    },
    [api, notifySpeechIdle]
  );

  // A turn ends only when the answer is complete, every chunk is synthesized and
  // playback has drained; a gap between two chunks' audio must not end it early.
  const finishUtteranceIfDrained = useCallback(() => {
    if (!utteranceRef.current || !responseDoneRef.current) return;
    if (pendingSpeaksRef.current > 0 || playerRef.current?.isPlaying()) return;
    // Nothing of it heard and the user is talking: their words decide it, as over a
    // reply still playing (they may finish the request a pause cut).
    if (heldForSpeechRef.current && !replyHeardRef.current) return;
    utteranceRef.current = null;
    speechIdRef.current = null;
    pendingSpeaksRef.current = 0;
    const resolveHeard = resolveHeardRef.current;
    resolveHeardRef.current = () => {};
    resolveHeard(replyHeardRef.current);
    if (heldForSpeechRef.current) {
      holdForSpeech(false);
      playerRef.current?.resume();
    }
    setSpeaking(false);
    logTurn(turnRef.current?.failure ?? (chunkIndexRef.current === 0 ? "empty" : "spoke"));
  }, [holdForSpeech, logTurn]);

  const clearTurnTimers = useCallback(() => {
    const pending = pendingFillerRef.current;
    if (pending) {
      if (pending.timer) clearTimeout(pending.timer);
      pendingFillerRef.current = null;
    }
    if (stillWorkingTimerRef.current) {
      clearTimeout(stillWorkingTimerRef.current);
      stillWorkingTimerRef.current = null;
    }
  }, []);

  const speakChunk = useCallback(
    (text: string, { lockProfile = true }: { lockProfile?: boolean } = {}) => {
      const speechId = speechIdRef.current;
      if (!utteranceRef.current || !speechId || !api) return;
      // The first reply chunk fixes the voice, rate and language for the whole answer.
      // Pre-reply tool fillers in Auto mode avoid locking before the model's real text arrives.
      const profile = profileRef.current ?? speechProfile(spokenLanguageFor(text));
      if (lockProfile && !profileRef.current) profileRef.current = profile;
      const turn = turnRef.current;
      if (turn) {
        turn.firstChunkSentAt ??= Date.now();
        turn.chunks += 1;
      }
      const chunkIndex = chunkIndexRef.current++;
      pendingSpeaksRef.current += 1;
      // The reply speaks from here: until its audio drains, Stop and Esc stop it.
      setSpeaking(true);
      void api
        .speak({
          utteranceId: speechId,
          text: spellOutDates(text, profile.language),
          profile,
        })
        .then((result) => {
          if (chunkIndex === 0 && turn && turnRef.current === turn) {
            turn.ttsQueueWaitMs = result?.queueWaitMs ?? null;
            turn.ttsGenerateMs = result?.firstAudioMs ?? null;
          }
        })
        .catch((error: Error) => {
          logger.warn("Voice call TTS failed", { error: error.message }, "voice-call");
        })
        .finally(() => {
          if (speechIdRef.current !== speechId) return;
          pendingSpeaksRef.current = Math.max(0, pendingSpeaksRef.current - 1);
          if (pendingSpeaksRef.current === 0 && !playerRef.current?.isPlaying()) setSpeaking(false);
          finishUtteranceIfDrained();
        });
    },
    [api, finishUtteranceIfDrained, speechProfile, spokenLanguageFor]
  );

  // Speaks a chunk, unless the reply already said all a reply may (the rest is in
  // the chat), it is part of a written-out draft, or the claim check flags it.
  const offerChunk = useCallback(
    (chunk: string) => {
      if (writesDraftRef.current) return;
      if (EMAIL_HEADER.test(chunk)) {
        writesDraftRef.current = true;
        return;
      }
      const held = heldChunksRef.current;
      if (held) {
        held.push(chunk);
        return;
      }
      if (claimCheckRef.current?.(answerRef.current)) {
        heldChunksRef.current = [chunk];
        return;
      }
      if (replyChunksRef.current < MAX_SPOKEN_CHUNKS) {
        clearTurnTimers();
        // A line that introduces a list ("Here are four tips:") doesn't count: its items do.
        if (!chunk.endsWith(":")) replyChunksRef.current += 1;
        if (turnRef.current) turnRef.current.firstReplyChunkAt ??= Date.now();
        speakChunk(chunk);
      } else {
        cutShortRef.current = true;
      }
    },
    [clearTurnTimers, speakChunk]
  );

  /** Drops the answer in progress: the user interrupted it, stopped it, or ended the call. */
  const dropAnswer = useCallback(
    (outcome: "barge-in" | "stopped") => {
      clearTurnTimers();
      const wasPlaying = Boolean(playerRef.current?.isPlaying());
      const utteranceId = utteranceRef.current;
      const speechId = speechIdRef.current ?? utteranceId;
      utteranceRef.current = null;
      speechIdRef.current = null;
      pendingSpeaksRef.current = 0;
      const resolveHeard = resolveHeardRef.current;
      resolveHeardRef.current = () => {};
      resolveHeard(false);
      holdForSpeech(false);
      heldChunksRef.current = null;
      chunker.reset();
      playerRef.current?.flush();
      setSpeaking(false);
      if (liveMultimodalActiveRef.current) {
        if (liveServerTurnOpenRef.current) {
          liveMuteCurrentTurnRef.current = true;
        }
        if (wasPlaying) callbacksRef.current.onReplyDropped();
        return;
      }
      if (!utteranceId) return;
      if (speechId) void api?.cancelSpeech(speechId).catch(() => {});
      if (!responseDoneRef.current) callbacksRef.current.onReplyDropped();
      logTurn(outcome);
    },
    [api, chunker, clearTurnTimers, holdForSpeech, logTurn]
  );

  const scheduleOrSpeakFiller = useCallback(
    (utteranceId: string, rawToolNames: readonly string[]) => {
      const silentCheck = callbacksRef.current.isSilentTool;
      const toolNames = silentCheck
        ? rawToolNames.filter((name) => !silentCheck(name))
        : [...rawToolNames];
      if (toolNames.length === 0) return;
      if (
        !activeRef.current ||
        utteranceRef.current !== utteranceId ||
        responseDoneRef.current ||
        chunkIndexRef.current > 0 ||
        heldChunksRef.current
      ) {
        return;
      }
      const existing =
        pendingFillerRef.current?.utteranceId === utteranceId ? pendingFillerRef.current : null;
      if (existing?.timer) clearTimeout(existing.timer);
      const mergedTools = existing ? [...existing.toolNames, ...toolNames] : toolNames;

      const armStillWorkingTimer = () => {
        const progressDelay = callbacksRef.current.stillWorkingMs;
        if (harnessRef.current || progressDelay <= 0 || spokeProgressRef.current) return;
        if (stillWorkingTimerRef.current) clearTimeout(stillWorkingTimerRef.current);
        stillWorkingTimerRef.current = setTimeout(() => {
          stillWorkingTimerRef.current = null;
          if (
            !activeRef.current ||
            utteranceRef.current !== utteranceId ||
            responseDoneRef.current ||
            spokeProgressRef.current ||
            replyChunksRef.current > 0 ||
            answerRef.current.trim().length > 0 ||
            heldChunksRef.current ||
            heldForSpeechRef.current ||
            askingRef.current
          ) {
            return;
          }
          spokeProgressRef.current = true;
          speakChunk(stillWorkingLine(spokenLanguageFor(answerRef.current)), {
            lockProfile: getSettings().voiceCallLanguage !== "auto",
          });
        }, progressDelay);
      };

      const flush = () => {
        if (pendingFillerRef.current?.utteranceId === utteranceId) {
          pendingFillerRef.current = null;
        }
        if (
          !activeRef.current ||
          utteranceRef.current !== utteranceId ||
          responseDoneRef.current ||
          chunkIndexRef.current > 0 ||
          heldChunksRef.current ||
          heldForSpeechRef.current
        ) {
          return;
        }
        firstFillerAtRef.current = Date.now();
        speakChunk(toolFiller(mergedTools, spokenLanguageFor(answerRef.current)), {
          lockProfile: getSettings().voiceCallLanguage !== "auto",
        });
        armStillWorkingTimer();
      };

      const graceMs = harnessRef.current ? 0 : Math.max(0, callbacksRef.current.fillerGraceMs);
      if (heldForSpeechRef.current && graceMs > 0) {
        pendingFillerRef.current = { utteranceId, toolNames: mergedTools, timer: null };
        return;
      }
      if (graceMs === 0) {
        flush();
        return;
      }
      pendingFillerRef.current = {
        utteranceId,
        toolNames: mergedTools,
        timer: setTimeout(flush, graceMs),
      };
    },
    [speakChunk, spokenLanguageFor]
  );

  const createTurnSpeech = useCallback(
    (utteranceId: string): TurnSpeechObserver => {
      const current = () => utteranceRef.current === utteranceId;
      return {
        onText: (delta, isUnbacked) => {
          if (!current()) return;
          if (delta.trim().length > 0) clearTurnTimers();
          // The reply goes on, so a card's question it waited on was answered.
          askingRef.current = false;
          claimCheckRef.current = isUnbacked;
          answerRef.current += delta;
          const turn = turnRef.current;
          if (turn) {
            turn.firstTextAt ??= Date.now();
            turn.answer = answerRef.current;
          }
          for (const chunk of chunker.push(delta)) offerChunk(chunk);
        },
        onToolsOffered: (toolNames) => {
          if (current() && turnRef.current) turnRef.current.availableTools = toolNames;
        },
        onWriteRun: (toolName, ok) => {
          if (current()) turnRef.current?.ranWrites.push(ok ? toolName : `${toolName} (failed)`);
        },
        onTextWithdrawn: (keptLength) => {
          if (!current()) return;
          // The claim check reads the answer as the engine now has it, without the withdrawn text.
          answerRef.current = answerRef.current.slice(0, keptLength);
          if (turnRef.current) turnRef.current.answer = answerRef.current;
          if (keptLength === 0) {
            replyChunksRef.current = 0;
            cutShortRef.current = false;
          }
          heldChunksRef.current = null;
          writesDraftRef.current = false;
          chunker.reset();
        },
        onToolCalls: (toolNames) => {
          if (!current()) return;
          turnRef.current?.calledTools.push(...toolNames);
          // Speak what the model said before calling the tool ("Let me check…"); if
          // it said nothing yet, cover the wait with a short line.
          const pending = chunker.flush();
          for (const chunk of pending) offerChunk(chunk);
          if (pending.length === 0 && !heldChunksRef.current) {
            if (chunkIndexRef.current === 0) {
              scheduleOrSpeakFiller(utteranceId, toolNames);
            } else if (
              !spokeProgressRef.current &&
              replyChunksRef.current === 0 &&
              answerRef.current.trim().length === 0 &&
              firstFillerAtRef.current > 0 &&
              Date.now() - firstFillerAtRef.current >= STILL_WORKING_FILLER_MS &&
              !heldForSpeechRef.current
            ) {
              if (stillWorkingTimerRef.current) {
                clearTimeout(stillWorkingTimerRef.current);
                stillWorkingTimerRef.current = null;
              }
              spokeProgressRef.current = true;
              speakChunk(stillWorkingLine(spokenLanguageFor(answerRef.current)), {
                lockProfile: getSettings().voiceCallLanguage !== "auto",
              });
            }
          }
        },
        onEnd: (outcome) => {
          if (!current() || responseDoneRef.current) return;
          clearTurnTimers();
          for (const chunk of chunker.flush()) offerChunk(chunk);
          const held = heldChunksRef.current;
          heldChunksRef.current = null;
          // Held text is spoken once the finished turn backs it, and never otherwise.
          if (held && !claimCheckRef.current?.(answerRef.current)) {
            for (const chunk of held) offerChunk(chunk);
          }
          // A written-out draft is read in the chat, never aloud, as is the rest of a long reply.
          if (writesDraftRef.current || cutShortRef.current) {
            writesDraftRef.current = false;
            speakChunk(
              moreInChatLine(profileRef.current?.language ?? spokenLanguageFor(answerRef.current))
            );
          }
          responseDoneRef.current = true;
          if (outcome === "stopped") logTurn("stopped");
          else if ((outcome === "error" || outcome === "refused") && turnRef.current) {
            turnRef.current.failure = outcome;
          }
          finishUtteranceIfDrained();
        },
      };
    },
    [
      chunker,
      clearTurnTimers,
      finishUtteranceIfDrained,
      logTurn,
      offerChunk,
      scheduleOrSpeakFiller,
      speakChunk,
      spokenLanguageFor,
    ]
  );

  // A cough or a sound the VAD mistook for speech transcribes to nothing, so talking
  // over the answer only pauses it; the words decide whether to drop it.
  const releaseHold = useCallback(() => {
    if (!heldForSpeechRef.current) return;
    holdForSpeech(false);
    playerRef.current?.resume();
    if (playerRef.current?.isPlaying()) {
      replyHeardRef.current = true;
      const resolveHeard = resolveHeardRef.current;
      resolveHeardRef.current = () => {};
      resolveHeard(true);
    } else if (
      pendingFillerRef.current &&
      utteranceRef.current === pendingFillerRef.current.utteranceId &&
      !responseDoneRef.current &&
      chunkIndexRef.current === 0
    ) {
      const { utteranceId, toolNames } = pendingFillerRef.current;
      pendingFillerRef.current = null;
      scheduleOrSpeakFiller(utteranceId, toolNames);
    }
    finishUtteranceIfDrained();
  }, [finishUtteranceIfDrained, holdForSpeech, scheduleOrSpeakFiller]);

  const releaseMic = useCallback(async () => {
    const mic = micRef.current;
    micRef.current = null;
    await mic?.stop().catch(() => {});
  }, []);

  const releaseVoiceState = useCallback(() => {
    const attempt = attemptRef.current;
    attemptRef.current = null;
    if (attempt)
      void window.electronAPI?.agentWindowSetVoiceState?.("idle", attempt).catch(() => {});
  }, []);

  const end = useCallback(async () => {
    // A start() still awaiting sees the new generation and backs out.
    startGenerationRef.current += 1;
    // Clear any setup failure even when no session is active so a later language
    // change in Settings cannot silently start a call in a hidden window.
    setFailure(null);
    if (!activeRef.current) return;
    activeRef.current = false;
    if (startCuePlayedRef.current) {
      startCuePlayedRef.current = false;
      void playCallEndCue();
    }
    dropAnswer("stopped");
    notifySpeechIdle();
    lastSpeechStartAtRef.current = 0;
    spokenStopAtRef.current = null;
    if (sessionTimerRef.current) clearInterval(sessionTimerRef.current);
    sessionTimerRef.current = null;
    const player = playerRef.current;
    playerRef.current = null;
    const endedSessionId = sessionIdRef.current;
    sessionIdRef.current = null;
    const micStopped = releaseMic();
    // Release mic ownership and UI session state immediately after initiating
    // teardown so an immediate Call, Mic, or Hotkey press isn't blocked by
    // AudioContext.close() or main IPC stop().
    releaseVoiceState();
    const wasLiveMultimodal = liveMultimodalActiveRef.current;
    const endedLiveSessionId = liveSessionIdRef.current;
    liveMultimodalActiveRef.current = false;
    liveSessionIdRef.current = null;
    liveServerTurnOpenRef.current = false;
    liveMuteCurrentTurnRef.current = false;
    livePendingFramesRef.current = [];
    liveUnsubRef.current?.();
    liveUnsubRef.current = null;
    harnessRef.current = false;
    micMutedRef.current = false;
    setLiveRequest(null);
    setMicMutedState(false);
    setSpeaking(false);
    setSession("off");
    await Promise.all([
      micStopped,
      player?.close().catch(() => {}),
      wasLiveMultimodal
        ? window.electronAPI?.desktopAgent
            ?.stopLiveSession?.({ sessionId: endedLiveSessionId })
            .catch(() => {})
        : api?.stop(endedSessionId).catch(() => {}),
    ]);
    logger.info("Voice call ended", {}, "voice-call");
  }, [api, dropAnswer, notifySpeechIdle, releaseMic, releaseVoiceState]);
  const endRef = useRef(end);
  endRef.current = end;

  const endOnItsOwn = useCallback((reason: VoiceCallEndReason) => {
    void endRef.current();
    callbacksRef.current.onEnded(reason);
  }, []);

  const openMic = useCallback(async () => {
    let frames = 0;
    let peak = 0;
    // The microphone a take opens; startMicStream falls back to the default device.
    const resolution = await resolvePreferredMicrophone({ settings: getSettings() }).catch(
      () => null
    );
    const mic = await startMicStream({
      deviceId: resolution?.device?.deviceId || null,
      onFrame: (frame) => {
        if (!activeRef.current || micRef.current !== mic) return;
        // One diagnostic line ~2 s in: frames flow and the mic isn't silent.
        if (frames < 64) {
          frames += 1;
          for (const sample of frame) peak = Math.max(peak, Math.abs(sample));
          if (frames === 64) {
            logger.info("Voice call mic check", { peak: peak.toFixed(4) }, "voice-call");
          }
        }
        if (!inputHeldRef.current && !micMutedRef.current) {
          if (liveMultimodalActiveRef.current) {
            livePendingFramesRef.current.push(new Float32Array(frame));
            if (livePendingFramesRef.current.length >= 2) {
              const batch = livePendingFramesRef.current;
              livePendingFramesRef.current = [];
              const desktop = window.electronAPI?.desktopAgent;
              if (!desktop?.sendLiveAudio) return endOnItsOwn("worker");
              void desktop
                .sendLiveAudio({
                  pcmBase64: float32FramesToPcm16Base64(batch),
                  sampleRate: 16000,
                })
                .catch(() => ({ ok: false }))
                .then(({ ok }) => {
                  // A dropped batch could clip a command. A late failure from
                  // an earlier microphone must not end its replacement.
                  if (!ok && activeRef.current && micRef.current === mic) endOnItsOwn("worker");
                });
            }
          } else {
            api?.sendMic(frame);
          }
        }
      },
      onEnded: () => {
        if (activeRef.current && micRef.current === mic) endOnItsOwn("mic-lost");
      },
    });
    return mic;
  }, [api, endOnItsOwn]);

  const pauseInput = useCallback(
    (paused: boolean) => {
      if (paused) {
        lastSpeechStartAtRef.current = 0;
        spokenStopAtRef.current = null;
      }
      const sessionId = sessionIdRef.current;
      if (sessionId !== null) void api?.pauseInput(sessionId, paused).catch(() => {});
    },
    [api]
  );

  /** Microphone off: nothing reaches the call, and the device is released. */
  const setMicMuted = useCallback(
    async (muted: boolean) => {
      if (!activeRef.current || micMutedRef.current === muted) return;
      micMutedRef.current = muted;
      setMicMutedState(muted);
      pauseInput(muted || inputHeldRef.current);
      if (muted) {
        livePendingFramesRef.current = [];
        // No words can follow to decide a reply paused for the user's speech.
        releaseHold();
        await releaseMic();
        return;
      }
      if (harnessRef.current) return;
      const sessionId = sessionIdRef.current;
      const callGeneration = startGenerationRef.current;
      const attempt = ++micReopenAttemptRef.current;
      try {
        const mic = await openMic();
        // Muted again, the call ended (a later call is not this one), or a later
        // unmute attempt superseded this one.
        if (
          !activeRef.current ||
          startGenerationRef.current !== callGeneration ||
          sessionIdRef.current !== sessionId ||
          micReopenAttemptRef.current !== attempt ||
          micMutedRef.current ||
          micRef.current
        ) {
          await mic.stop().catch(() => {});
        } else {
          micRef.current = mic;
        }
      } catch (error) {
        logger.warn(
          "Voice call mic reopen failed",
          { error: (error as Error).message },
          "voice-call"
        );
        // Only the latest unmute attempt of the call that asked, still unmuted with no mic.
        if (
          activeRef.current &&
          startGenerationRef.current === callGeneration &&
          sessionIdRef.current === sessionId &&
          micReopenAttemptRef.current === attempt &&
          !micMutedRef.current &&
          !micRef.current
        ) {
          endOnItsOwn("mic-lost");
        }
      }
    },
    [endOnItsOwn, openMic, pauseInput, releaseHold, releaseMic]
  );

  /** A card asks for a secret: what the user says meanwhile is never transcribed. */
  const setInputHeld = useCallback(
    (held: boolean) => {
      if (inputHeldRef.current === held) return;
      inputHeldRef.current = held;
      if (!activeRef.current) return;
      if (held) {
        livePendingFramesRef.current = [];
        releaseHold();
      }
      pauseInput(held || micMutedRef.current);
    },
    [pauseInput, releaseHold]
  );

  /** Stops only the reply being spoken; the call keeps listening. */
  const stopReply = useCallback(() => dropAnswer("stopped"), [dropAnswer]);

  /** Stops only what is being said; the turn goes on, and what it says next is spoken. */
  const stopSpeech = useCallback(() => {
    clearTurnTimers();
    const previous = speechIdRef.current;
    if (utteranceRef.current) speechIdRef.current = crypto.randomUUID();
    pendingSpeaksRef.current = 0;
    if (liveMultimodalActiveRef.current && liveServerTurnOpenRef.current) {
      liveMuteCurrentTurnRef.current = true;
    }
    holdForSpeech(false);
    playerRef.current?.flush();
    setSpeaking(false);
    if (previous) void api?.cancelSpeech(previous).catch(() => {});
    // Flushing before the first audio arrives fires no player idle event.
    finishUtteranceIfDrained();
  }, [api, clearTurnTimers, finishUtteranceIfDrained, holdForSpeech]);

  /** Stops an ongoing question read-out if the user answered or dismissed the card directly. */
  const stopQuestionSpeech = useCallback(() => {
    if (!askingRef.current) return;
    askingRef.current = false;
    stopSpeech();
  }, [stopSpeech]);

  /**
   * Says what the card the reply waits on asks (a question and its options), or
   * that it is on screen, to review and send when it waits on Send. Part of the
   * reply being spoken, so talking over it works as over the rest.
   */
  const announce = useCallback(
    ({
      question,
      awaitsSend = false,
      awaitsApprove = false,
    }: {
      question?: InteractionQuestion;
      awaitsSend?: boolean;
      awaitsApprove?: boolean;
    }) => {
      if (!utteranceRef.current) return;
      clearTurnTimers();
      askingRef.current = Boolean(question);
      const language = spokenLanguageFor(answerRef.current);
      if (!question) {
        speakChunk(onScreenLine(language, { awaitsSend, awaitsApprove }));
        return;
      }
      const lines = createSpeechChunker();
      for (const chunk of [...lines.push(questionLine(question, language)), ...lines.flush()]) {
        speakChunk(chunk);
      }
    },
    [clearTurnTimers, speakChunk, spokenLanguageFor]
  );

  const handleEvent = useCallback(
    (event: VoiceConversationEvent) => {
      if (!activeRef.current) return;
      // A late event of an earlier session (End, then Call again) is not this call's.
      if ("sessionId" in event && event.sessionId !== sessionIdRef.current) return;
      // Mic input already in flight when the user muted or a secret card opened.
      if (
        (micMutedRef.current || inputHeldRef.current) &&
        (event.type === "speech-start" ||
          event.type === "transcript" ||
          (event.type === "error" && event.stage === "stt"))
      )
        return;
      if (event.type !== "error") lastActivityRef.current = Date.now();
      // Recognition can trail the microphone. An earlier acknowledgment or
      // decoding failure mustn't resume playback over speech already in progress.
      const speakingAgain = "endedAt" in event && lastSpeechStartAtRef.current > event.endedAt;
      if (event.type === "speech-start") {
        lastSpeechStartAtRef.current = event.at;
        if (pendingFillerRef.current?.timer) {
          clearTimeout(pendingFillerRef.current.timer);
          pendingFillerRef.current.timer = null;
        }
        if (!harnessRef.current) {
          callbacksRef.current.onSpeechStart(
            askingRef.current && Boolean(playerRef.current?.isPlaying())
          );
        }
        if (utteranceRef.current && !heldForSpeechRef.current) {
          // Held, the reply still reads as speaking: Stop and Esc stop it meanwhile.
          holdForSpeech(true);
          playerRef.current?.pause();
          if (harnessRef.current) api?.reportTurnEvent({ type: "flushed", at: Date.now() });
        }
      } else if (event.type === "transcript") {
        if (!event.text) {
          if (!speakingAgain) releaseHold();
          return;
        }
        // "No" and "Cancel" can be valid choices. An explicit stop silences the
        // read-out without putting the command or its trailing words in the answer.
        const explicitStop = isVoiceStopCommand(event.text, { cancelIsAnswer: true });
        const stoppedAt = spokenStopAtRef.current;
        if (
          stoppedAt !== null &&
          event.endedAt >= stoppedAt &&
          // Measure the pause before the phrase, excluding the phrase itself.
          event.endedAt - event.speechMs - stoppedAt <= STOP_TAIL_GAP_MS &&
          (explicitStop || STOP_TAIL.test(event.text.trim()))
        ) {
          spokenStopAtRef.current = event.endedAt;
          if (!speakingAgain) releaseHold();
          return;
        }
        spokenStopAtRef.current = null;
        // The harness's scripted lines are separate requests, never answers to a card.
        if (!harnessRef.current && callbacksRef.current.answersCard(event.text, explicitStop)) {
          if (explicitStop) spokenStopAtRef.current = event.endedAt;
          askingRef.current = false;
          stopSpeech();
          return;
        }
        const { voiceCallLanguage, uiLanguage } = getSettings();
        const getDanglingLangOption = () =>
          voiceCallLanguage !== "auto"
            ? { language: voiceCallLanguage as SpokenLanguage, fixedLanguage: true }
            : { language: heardLanguageRef.current ?? uiSpokenLanguage(uiLanguage) };
        let joinedRequest: string | null = null;
        let replacesTurnId: string | null = null;
        if (utteranceRef.current) {
          const priorUtteranceId = utteranceRef.current;
          // Over a reply, one word is a backchannel ("okay", "please"), a noise
          // or a stop; only more than that is a new request. However, when the
          // prior turn ended mid-clause with nothing spoken or acted yet, a
          // content word or button name ("Sound.", "Cancel.", "No.") completes it.
          const priorTurn = turnRef.current;
          const canCompleteDangling =
            !replyHeardRef.current &&
            chunkIndexRef.current === 0 &&
            priorTurn !== null &&
            priorTurn.calledTools.length === 0 &&
            priorTurn.ranWrites.length === 0 &&
            isDanglingSpokenClause(priorTurn.transcript, getDanglingLangOption());
          const kind = canCompleteDangling
            ? danglingInterruptionKind(priorTurn.transcript, event.text)
            : interruptionKind(event.text);
          if (kind === "stop") {
            if (explicitStop) spokenStopAtRef.current = event.endedAt;
            dropAnswer("stopped");
            return;
          }
          if (kind === "ignore") {
            if (!speakingAgain) releaseHold();
            return;
          }
          if (
            !replyHeardRef.current &&
            priorTurn?.calledTools.length === 0 &&
            priorTurn.ranWrites.length === 0
          ) {
            const rawPrior = priorTurn.transcript;
            const cleanPrior = canCompleteDangling
              ? rawPrior.replace(/[.。]+$/u, "").trim() || rawPrior
              : rawPrior;
            joinedRequest = `${cleanPrior} ${event.text}`;
            replacesTurnId = priorUtteranceId;
          }
          dropAnswer("barge-in");
        }
        const text = joinedRequest ?? event.text;
        const utteranceId = crypto.randomUUID();
        utteranceRef.current = utteranceId;
        speechIdRef.current = utteranceId;
        pendingSpeaksRef.current = 0;
        replyHeardRef.current = false;
        const heard = new Promise<boolean>((resolve) => {
          resolveHeardRef.current = resolve;
        });
        // The user is talking again already: the reply waits on what they say.
        if (speakingAgain) {
          holdForSpeech(true);
          playerRef.current?.pause();
        }
        profileRef.current = null;
        responseDoneRef.current = false;
        chunkIndexRef.current = 0;
        firstFillerAtRef.current = 0;
        spokeProgressRef.current = false;
        clearTurnTimers();
        replyChunksRef.current = 0;
        cutShortRef.current = false;
        answerRef.current = "";
        heldChunksRef.current = null;
        writesDraftRef.current = false;
        askingRef.current = false;
        claimCheckRef.current = undefined;
        chunker.reset();
        heardLanguageRef.current = detectSpokenLanguage(text) ?? heardLanguageRef.current;
        turnRef.current = {
          endedAt: event.endedAt,
          endpoint: event.endpoint,
          speechMs: event.speechMs,
          sttMs: event.sttMs,
          transcriptAt: Date.now(),
          chunks: 0,
          calledTools: [],
          availableTools: [],
          ranWrites: [],
          transcript: text,
          answer: "",
        };
        const isDangling =
          !harnessRef.current && isDanglingSpokenClause(text, getDanglingLangOption());
        callbacksRef.current.onUserTurn({
          id: utteranceId,
          replacesTurnId,
          isDangling,
          speakingAgain,
          text: event.text,
          speech: createTurnSpeech(utteranceId),
          replyLanguage: voiceCallLanguage === "auto" ? null : voiceCallLanguage,
          dryRunWrites: harnessRef.current,
          joinedRequest,
          isCurrent: () => utteranceRef.current === utteranceId,
          heard,
          waitForSpeechIdle,
        });
      } else if (event.type === "tts-audio") {
        if (event.utteranceId !== speechIdRef.current) return;
        const turn = turnRef.current;
        if (turn && turn.firstAudioAt === undefined) {
          turn.firstAudioAt = Date.now();
          if (harnessRef.current) {
            api?.reportTurnEvent({ type: "first-audio", at: turn.firstAudioAt });
          }
        }
        if (!heldForSpeechRef.current) {
          replyHeardRef.current = true;
          const resolveHeard = resolveHeardRef.current;
          resolveHeardRef.current = () => {};
          resolveHeard(true);
        }
        playerRef.current?.enqueue(event.samples);
      } else if (event.type === "error") {
        logger.warn(
          "Voice call error",
          { stage: event.stage, message: event.message },
          "voice-call"
        );
        if (event.stage === "worker") {
          endOnItsOwn("worker");
        } else {
          // That speech never becomes a turn, so an answer it paused carries on.
          if (!speakingAgain) releaseHold();
          callbacksRef.current.onTranscriptionFailed();
        }
      } else if (event.type === "ended") {
        endOnItsOwn("meeting");
      }
    },
    [
      api,
      chunker,
      clearTurnTimers,
      createTurnSpeech,
      dropAnswer,
      endOnItsOwn,
      holdForSpeech,
      releaseHold,
      stopSpeech,
      waitForSpeechIdle,
    ]
  );
  const handleEventRef = useRef(handleEvent);
  handleEventRef.current = handleEvent;

  useEffect(() => {
    if (!api) return undefined;
    return api.onEvent((event) => handleEventRef.current(event));
  }, [api]);

  /** Resolves true once the call listens; false when it was refused or cancelled. */
  const start = useCallback(
    async ({
      harness = false,
      liveMultimodal,
    }: {
      harness?: boolean;
      liveMultimodal?: DesktopLiveSessionStartRequest;
    } = {}): Promise<boolean> => {
      const desktopApi = window.electronAPI?.desktopAgent;
      if (activeRef.current || (!liveMultimodal && !api) || (liveMultimodal && !desktopApi)) {
        return false;
      }
      activeRef.current = true;
      lastSpeechStartAtRef.current = 0;
      // end() can land during any await below; it has already reset state, so a
      // stale start only undoes what it opened itself.
      const generation = ++startGenerationRef.current;
      const isStale = () => startGenerationRef.current !== generation;
      let sessionId: number | null = null;
      let sessionAssigned = false;
      let liveSessionId: number | null = null;
      let liveOpened = false;
      let liveAssigned = false;
      let localLiveUnsub: (() => void) | null = null;
      let createdPlayer: PcmPlayer | null = null;
      let playerAssigned = false;
      let mic: MicStream | null = null;
      const attempt = `call-${crypto.randomUUID()}`;
      const abandon = async () => {
        localLiveUnsub?.();
        localLiveUnsub = null;
        if (!isStale()) {
          liveUnsubRef.current = null;
          liveMultimodalActiveRef.current = false;
          liveSessionIdRef.current = null;
          liveServerTurnOpenRef.current = false;
          liveMuteCurrentTurnRef.current = false;
          livePendingFramesRef.current = [];
        }
        const shouldClosePlayer =
          Boolean(createdPlayer) && (!playerAssigned || playerRef.current === createdPlayer);
        if (createdPlayer && playerRef.current === createdPlayer) {
          playerRef.current = null;
        }
        await mic?.stop().catch(() => {});
        if (shouldClosePlayer) {
          await createdPlayer?.close().catch(() => {});
        }
        // Ends only a session that end() hasn't already taken from the refs.
        if (liveOpened && !liveAssigned) {
          await desktopApi?.stopLiveSession?.({ sessionId: liveSessionId }).catch(() => {});
        }
        if (sessionId !== null && !sessionAssigned) {
          await api?.stop(sessionId).catch(() => {});
        }
        if (attemptRef.current === attempt) releaseVoiceState();
        return false;
      };
      const refuse = (refusal: VoiceCallStartFailure) => {
        logger.warn("Voice call not started", { reason: refusal.reason, harness }, "voice-call");
        setLiveRequest(null);
        setFailure(refusal);
        activeRef.current = false;
        setSession("off");
        return false;
      };
      harnessRef.current = harness;
      setFailure(null);
      setLiveRequest(liveMultimodal ?? null);
      setSession("starting");
      try {
        // The call holds the mic like a take does, so dictation can't start under it.
        const admitted = await window.electronAPI?.agentWindowSetVoiceState?.("recording", attempt);
        if (isStale()) {
          if (admitted === true) {
            void window.electronAPI?.agentWindowSetVoiceState?.("idle", attempt).catch(() => {});
          }
          return abandon();
        }
        if (admitted !== true) return refuse({ ready: false, reason: "mic-busy" });
        attemptRef.current = attempt;

        const settings = getSettings();
        const language = harness ? "en" : settings.voiceCallLanguage;

        if (liveMultimodal && desktopApi) {
          // End must cancel even a pending handshake, before a session ID exists.
          liveMultimodalActiveRef.current = true;
          const liveRes = await desktopApi.startLiveSession(liveMultimodal).catch(() => null);
          liveOpened = Boolean(liveRes?.ok);
          liveSessionId = typeof liveRes?.sessionId === "number" ? liveRes.sessionId : null;
          if (isStale()) return abandon();
          if (liveRes?.ok) {
            liveSessionIdRef.current = liveSessionId;
            liveAssigned = true;
            liveServerTurnOpenRef.current = false;
            liveMuteCurrentTurnRef.current = false;
            livePendingFramesRef.current = [];
            createdPlayer = createPcmPlayer({
              sampleRate: parseLiveAudioSampleRate(),
              onStart: () => setSpeaking(true),
              onIdle: () => setSpeaking(false),
            });
            playerRef.current = createdPlayer;
            playerAssigned = true;
            localLiveUnsub = desktopApi.onLiveEvent((ev) => {
              if (!activeRef.current || startGenerationRef.current !== generation) return;
              lastActivityRef.current = Date.now();
              if (ev.type === "audio" && ev.pcmBase64) {
                liveServerTurnOpenRef.current = true;
                if (!liveMuteCurrentTurnRef.current) {
                  playerRef.current?.enqueue(
                    pcm16Base64ToFloat32(ev.pcmBase64),
                    parseLiveAudioSampleRate(ev.mimeType)
                  );
                }
              } else if (ev.type === "turn_complete") {
                liveServerTurnOpenRef.current = false;
                liveMuteCurrentTurnRef.current = false;
              } else if (ev.type === "interrupted") {
                liveServerTurnOpenRef.current = false;
                liveMuteCurrentTurnRef.current = false;
                playerRef.current?.flush();
                setSpeaking(false);
                callbacksRef.current.onReplyDropped("live_interruption");
              } else if (ev.type === "close" || ev.type === "error") {
                endOnItsOwn(ev.type === "close" && ev.reason === "meeting" ? "meeting" : "worker");
              }
            });
            liveUnsubRef.current = localLiveUnsub;
            mic = harness ? null : await openMic();
            if (isStale()) return abandon();
            micRef.current = mic;
            setSession("active");
            startCuePlayedRef.current = true;
            void playCallStartCue();
            lastActivityRef.current = Date.now();
            sessionTimerRef.current = setInterval(() => {
              const busy = Boolean(playerRef.current?.isPlaying()) || callbacksRef.current.isBusy();
              if (busy) lastActivityRef.current = Date.now();
              else if (Date.now() - lastActivityRef.current >= IDLE_STOP_MS) {
                endOnItsOwn("idle");
              }
            }, SESSION_TICK_MS);
            return true;
          }
          liveMultimodalActiveRef.current = false;
          setLiveRequest(null);
          // A cancellation or policy refusal must never open a different microphone session.
          if (!api || liveRes?.reason !== "live_connect_failed") {
            releaseVoiceState();
            return refuse({
              ready: false,
              reason:
                liveRes?.reason === "meeting-recording" ? "meeting-recording" : "start-failed",
            });
          }
          logger.warn(
            "Live multimodal desktop session unavailable; falling back to local voice call",
            { reason: liveRes.reason },
            "voice-call"
          );
        }

        const localApi = api!;
        const { config: brainConfig } = resolveChatStreamingInference(settings, {
          inferenceScope: "dictationAgent",
        });
        const recognizer = recognizerPreferences(settings);
        const readiness = await localApi.getReadiness({
          language,
          ...recognizer,
          brain: {
            mode: brainConfig.mode || "",
            model: brainConfig.model || "",
            provider: brainConfig.provider || "",
            signedIn: settings.isSignedIn,
          },
        });
        if (isStale()) return abandon();
        if (readiness.ready === false) {
          releaseVoiceState();
          return refuse(readiness);
        }
        const info = await localApi.start({
          language,
          ...recognizer,
          brainModel: brainConfig.model || undefined,
        });
        sessionId = info.sessionId;
        if (isStale()) return abandon();
        sessionIdRef.current = sessionId;
        sessionAssigned = true;
        if (inputHeldRef.current) pauseInput(true);
        const latestSettings = getSettings();
        if (!harness && latestSettings.voiceCallLanguage !== language) {
          const targetLanguage = latestSettings.voiceCallLanguage;
          void localApi
            .setLanguage(sessionId, {
              language: targetLanguage,
              ...recognizerPreferences(latestSettings),
            })
            .then((switched) => {
              if (switched !== false || !activeRef.current || sessionIdRef.current !== sessionId) {
                return;
              }
              if (getSettings().voiceCallLanguage !== targetLanguage) return;
              revertedLanguageRef.current = language;
              useSettingsStore.getState().setVoiceCallLanguage(language);
            })
            .catch(() => {});
        }
        // end() closes this player if it lands while the mic is opening.
        createdPlayer = createPcmPlayer({
          // Supertonic synthesizes at 44.1 kHz.
          sampleRate: info.sampleRate || 44100,
          onStart: () => setSpeaking(true),
          onIdle: () => {
            // A gap while the next chunk synthesizes is still the reply speaking.
            if (pendingSpeaksRef.current === 0) setSpeaking(false);
            finishUtteranceIfDrained();
          },
        });
        playerRef.current = createdPlayer;
        playerAssigned = true;
        // The harness plays synthesized speech into the VAD instead of the mic.
        mic = harness ? null : await openMic();
        if (isStale()) return abandon();
        micRef.current = mic;
        setSession("active");
        startCuePlayedRef.current = true;
        void playCallStartCue();
        logger.info("Voice call started", { ...info, language }, "voice-call");
        heardLanguageRef.current = null;
        prepareLines(language === "auto" ? uiSpokenLanguage(settings.uiLanguage) : language);

        // Keep a local voice model loaded for the whole call: warm it now so the first
        // turn skips the cold start, then beat llama-server's 5-minute idle stop. Read
        // each time, so a model switched mid-call isn't swapped back out between turns.
        const keepWarm = () => {
          const { config } = resolveChatStreamingInference(getSettings(), {
            inferenceScope: "dictationAgent",
          });
          if (config.mode === "local" && config.model) {
            void api?.keepModelWarm(config.model).catch(() => {});
          }
        };
        keepWarm();
        lastActivityRef.current = Date.now();
        let ticks = 0;
        sessionTimerRef.current = setInterval(() => {
          ticks += 1;
          if (ticks % KEEP_WARM_TICKS === 0) keepWarm();
          const busy =
            utteranceRef.current !== null ||
            Boolean(playerRef.current?.isPlaying()) ||
            callbacksRef.current.isBusy();
          if (busy) lastActivityRef.current = Date.now();
          else if (Date.now() - lastActivityRef.current >= IDLE_STOP_MS) {
            logger.info("Voice call idle stop", { idleMs: IDLE_STOP_MS }, "voice-call");
            endOnItsOwn("idle");
          }
        }, SESSION_TICK_MS);
        return true;
      } catch (error) {
        // Cancelled mid-start: not an error for the user, and end() here could end a newer call.
        if (isStale()) return abandon();
        const failed = error as DOMException;
        logger.error(
          "Voice call failed to start",
          { error: failed?.message || String(error), name: failed?.name },
          "voice-call"
        );
        const player = createdPlayer ?? playerRef.current;
        sessionIdRef.current = null;
        if (!createdPlayer || playerRef.current === createdPlayer) {
          playerRef.current = null;
        }
        releaseVoiceState();
        const refused = refuse({
          ready: false,
          reason:
            failed?.name === "NotAllowedError"
              ? "mic-denied"
              : String(failed?.message).includes("meeting-recording")
                ? "meeting-recording"
                : "start-failed",
        });
        await mic?.stop().catch(() => {});
        localLiveUnsub?.();
        localLiveUnsub = null;
        liveUnsubRef.current = null;
        liveMultimodalActiveRef.current = false;
        liveSessionIdRef.current = null;
        liveServerTurnOpenRef.current = false;
        liveMuteCurrentTurnRef.current = false;
        livePendingFramesRef.current = [];
        if (liveOpened) {
          await desktopApi?.stopLiveSession?.({ sessionId: liveSessionId }).catch(() => {});
        }
        if (sessionId !== null) await api?.stop(sessionId).catch(() => {});
        await player?.close().catch(() => {});
        return refused;
      }
    },
    [
      api,
      endOnItsOwn,
      finishUtteranceIfDrained,
      openMic,
      pauseInput,
      prepareLines,
      releaseVoiceState,
    ]
  );

  // A different voice, rate or language makes every prepared line stale; the
  // answer playing now keeps its own (it fixed its profile at its first chunk).
  useEffect(
    () =>
      useSettingsStore.subscribe((settings, previous) => {
        if (!activeRef.current || liveMultimodalActiveRef.current) return;
        if (settings.voiceCallLanguage !== previous.voiceCallLanguage) {
          // The next turn is heard by a model that knows the new language.
          const sessionId = sessionIdRef.current;
          const language = settings.voiceCallLanguage;
          heardLanguageRef.current = null;
          if (revertedLanguageRef.current === language) {
            revertedLanguageRef.current = null;
          } else if (sessionId !== null) {
            void api
              ?.setLanguage(sessionId, { language, ...recognizerPreferences(getSettings()) })
              .then((switched) => {
                // No downloaded model hears it after all: unless another was picked
                // meanwhile, the setting goes back to the language the call still hears.
                if (
                  switched !== false ||
                  !activeRef.current ||
                  sessionIdRef.current !== sessionId
                ) {
                  return;
                }
                logger.warn("Voice call language not switched", { language }, "voice-call");
                if (getSettings().voiceCallLanguage !== language) return;
                revertedLanguageRef.current = previous.voiceCallLanguage;
                useSettingsStore.getState().setVoiceCallLanguage(previous.voiceCallLanguage);
              })
              .catch(() => {});
          }
        } else if (
          settings.voiceCallVoice === previous.voiceCallVoice &&
          settings.voiceCallSpeed === previous.voiceCallSpeed
        ) {
          return;
        }
        prepareLines(spokenLanguageFor(""));
      }),
    [api, prepareLines, spokenLanguageFor]
  );

  // Using the call's window (its settings, menus, transcript) keeps it from idling out too.
  useEffect(() => {
    if (session !== "active") return undefined;
    const touch = () => {
      lastActivityRef.current = Date.now();
    };
    window.addEventListener("pointerdown", touch, true);
    window.addEventListener("keydown", touch, true);
    return () => {
      window.removeEventListener("pointerdown", touch, true);
      window.removeEventListener("keydown", touch, true);
    };
  }, [session]);

  useEffect(
    () => () => {
      void endRef.current();
    },
    []
  );

  /** The waveform: the reply while it plays, the microphone otherwise. */
  const readLevel = useCallback(
    () => Math.max(playerRef.current?.readLevel() ?? 0, micRef.current?.readLevel() ?? 0),
    []
  );

  return useMemo(
    () => ({
      session,
      liveRequest,
      micMuted,
      speaking,
      failure,
      harnessAvailable,
      readLevel,
      start,
      end,
      stopReply,
      stopSpeech,
      stopQuestionSpeech,
      announce,
      setMicMuted,
      setInputHeld,
      clearFailure: () => setFailure(null),
    }),
    [
      announce,
      end,
      failure,
      harnessAvailable,
      liveRequest,
      micMuted,
      readLevel,
      session,
      setInputHeld,
      setMicMuted,
      speaking,
      start,
      stopReply,
      stopSpeech,
      stopQuestionSpeech,
    ]
  );
}
