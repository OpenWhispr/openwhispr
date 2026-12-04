import { isManagedMeetingAudioUri } from '@/lib/transcriptAudio';
import { create, type StoreApi } from 'zustand';
import * as Sentry from '@sentry/react-native';
import { notesRepository, spacesRepository } from '@/android/shared/data';
import type { Note, Folder, NoteUpdate, Space } from '@/android/shared/data';
import type { ConflictedNote, Segment, Speaker, SpeakerProfile } from '@/data/types';
import type { CalendarParticipant } from '@/data/calendarTypes';
import type { Diarizer } from '@/android/shared/lib/diarization/diarizer';
import { useAuthStore } from '@/android/store/useAuthStore';
import { useProcessingModeStore } from '@/android/shared/store/useProcessingModeStore';
import { useConfigStore } from '@/android/store/useConfigStore';
import {
  deletePrivateNoteCloudCopy,
  queuePrivateNoteDeletion,
} from '@/android/shared/sync/privateNoteDeletion';
import { createSyncContext } from '@/sync/createSyncContext';
import { getPreferredTranscriptionLanguage } from '@/android/shared/lib/transcriptionLanguage';
import type { TranscriptionStatus } from '@/android/types';
import type { RealtimeUtterance } from '@/android/shared/services/transcription/realtimeEvents';
import { assertTransition } from '@/android/shared/lib/diarization/transcriptionStatus';
import { formatTranscriptForExport } from '@/android/shared/lib/diarization/transcriptDisplay';
import {
  buildMergeTargetPatch,
  buildRenameSpeakerPatch,
} from '@/android/shared/lib/diarization/speakerEdits';
import {
  buildConfirmedSpeakerPatch,
  buildRejectedSuggestionPatch,
  hasFiniteNonZeroNorm,
  l2Normalize,
  runningMeanEmbedding,
} from '@/android/shared/lib/diarization/voiceprints';
import { SpeakerProfileOwnerAlreadyExistsError } from '@/android/data/notesRepository';
import {
  buildActionSystemPrompt,
  isDefaultGenerateNotesAction,
} from '@/android/lib/notes/generateNotesPrompt';
import { buildMeetingNotesInput } from '@/android/shared/lib/notes/meetingNotesInput';
import { mapUtterancesToSegments } from '@/android/shared/lib/notes/cloudMeetingSegments';
import { DEFAULT_MEETING_TITLE } from '@/android/shared/lib/notes/meetingConstants';
import { generateLocalMeetingNotes } from '@/android/lib/notes/localMeetingNotes';
import {
  getLocalReasoningReadiness,
  isLocalReasoningRequired,
  shouldUseLocalReasoning,
} from '@/android/shared/lib/localReasoning';
import { promptLocalReasoningFallback } from '@/android/dictation/localReasoningFallback';
import { isRegenerableNoteTitle } from '@/android/shared/lib/notes/regenerableNoteTitle';
import {
  getCalendarParticipantEmails,
  parseCalendarParticipants,
} from '@/android/shared/lib/calendar/meetingContext';
import { makeContentHash } from '@/android/shared/lib/utils';
import { logTranscriptionCompleted } from '@/android/lib/appsflyer';
import { ReasoningService } from '@/android/reasoning/ReasoningService';
import type {
  EnrollVoiceProfileInput,
  ReenrollVoiceProfileInput,
} from '@/android/shared/services/diarization/VoiceprintService';
import {
  VOICE_ENROLLMENT_DIARIZER_MODEL_REQUIRED,
  VoiceEnrollmentError,
  identifyNoteSpeakers,
} from '@/android/shared/services/diarization/VoiceprintService';

export type CreateMeetingNoteContext = {
  expectedSpeakerCount?: number;
  calendarEventId?: string | null;
  title?: string | null;
  participants?: CalendarParticipant[] | null;
  /** Defaults to true (on-device path). Cloud realtime meetings have no diarization. */
  diarizationEnabled?: boolean;
  /** The folder the meeting was started from. */
  folderId?: number;
  /** The team space the meeting was started from, when no folder was open. */
  spaceId?: number;
};

export interface NotesStore {
  /** Private-space folders only (see NotesRepository.getPrivateFolders) — every UI folder surface
   * reads this. Team-space content is reached through the Spaces section instead. */
  folders: Folder[];
  /** Folders of the space currently being browsed (activeSpaceId). Kept separate from `folders`,
   * which is private-space only, so team folders never leak into personal folder surfaces. */
  spaceFolders: Folder[];
  folderCounts: Record<number, number>;
  notes: Note[];
  /** All spaces (private + team, excludes soft-deleted) — populated by initialize() and refreshed
   * after every sync pass, mirroring `folders`. */
  spaces: Space[];
  voiceProfiles: SpeakerProfile[];
  meetingSpeakerEmbeddingsByNoteId: Record<number, Record<string, number[]>>;
  activeNoteId: number | null;
  activeFolderId: number | null;
  /** The team space currently being browsed (FoldersScreen's Spaces section), if any. Mutually
   * exclusive with activeFolderId — selecting one clears the other. */
  activeSpaceId: number | null;
  isInitialized: boolean;
  searchQuery: string;
  isSearching: boolean;
  transcriptRevision: number;

  initialize: () => void;
  getNoteById: (id: number) => Note | null;
  loadFolders: () => void;
  loadSpaces: () => void;
  loadNotes: (folderId?: number) => void;
  setActiveNoteId: (id: number | null) => void;
  setActiveFolderId: (id: number | null) => void;
  setActiveSpaceId: (id: number | null) => void;
  setSearchQuery: (query: string) => void;
  createNote: (title?: string, content?: string, folderId?: number) => Note;
  updateNote: (id: number, updates: NoteUpdate) => void;
  deleteNote: (id: number) => void;
  moveNoteToFolder: (noteId: number, folderId: number) => void;
  moveNoteToSpace: (noteId: number, spaceId: number) => void;
  deleteFolderSafe: (id: number) => void;
  /** Creates in the private space unless `spaceId` names a team space to create it inside. */
  createFolder: (name: string, spaceId?: number) => Folder;
  /** Folders of any space, read from the repository. `spaceFolders` only caches the browsed space's. */
  getSpaceFolders: (spaceId: number) => Folder[];
  renameFolder: (id: number, name: string) => void;
  setNotePrivacy: (id: number, isPrivate: boolean) => Promise<void>;
  /** Data source for the conflict banner (see NoteEditorScreen) — the parked 409 row for this note, if any. */
  getConflictedNote: (noteId: number) => ConflictedNote | null;
  /** Keep the local edit; clears the conflict banner. */
  resolveConflictKeepMine: (noteId: number) => void;
  /** Adopt the server's copy; clears the conflict banner. Callers must re-read the note afterward
   * (e.g. via getNoteById) to refresh any locally-held draft — this only updates the repository. */
  resolveConflictUseServer: (noteId: number) => void;
  createMeetingNote: (context?: number | CreateMeetingNoteContext) => Note;
  transitionStatus: (noteId: number, to: TranscriptionStatus) => void;
  /** Whether finishing this meeting will write its summary (Cloud or a text model on the phone). */
  willSummarizeMeeting: (noteId: number) => Promise<boolean>;
  /**
   * Writes a saved meeting's title and summary again once the phone's text model has arrived
   * (Note formatting On device). The title is replaced only while it is still the stand-in.
   */
  writeMeetingSummaryOnPhone: (noteId: number) => Promise<void>;
  runMeetingPipeline: (
    noteId: number,
    wavUri: string,
    expectedSpeakerCount?: number,
    options?: { signal?: AbortSignal },
  ) => Promise<void>;
  retryMeetingTranscription: (noteId: number) => Promise<void>;
  finalizeCloudMeeting: (
    noteId: number,
    utterances: RealtimeUtterance[],
    elapsedSeconds: number,
    options?: { incomplete?: boolean },
  ) => Promise<void>;
  isDiarizerAvailable: () => Promise<boolean>;
  isDiarizerModelReady: () => Promise<boolean>;
  isLocalAsrModelReady: () => Promise<boolean>;
  downloadDiarizerModel: () => Promise<void>;
  isDiarizerModelDownloading: () => boolean;
  deleteDiarizerModel: () => Promise<void>;
  getNoteSegments: (noteId: number) => Segment[];
  getNoteSpeakers: (noteId: number) => Speaker[];
  loadVoiceProfiles: () => void;
  enrollVoiceProfile: (input: EnrollVoiceProfileInput) => Promise<SpeakerProfile>;
  reenrollVoiceProfile: (input: ReenrollVoiceProfileInput) => Promise<SpeakerProfile>;
  updateVoiceProfile: (
    profileId: number,
    updates: { displayName?: string; email?: string | null },
  ) => void;
  deleteVoiceProfile: (profileId: number) => void;
  deleteAllVoiceProfiles: () => void;
  confirmSpeakerSuggestion: (
    noteId: number,
    speakerId: number,
    meetingEmbedding?: number[],
  ) => void;
  rejectSpeakerSuggestion: (noteId: number, speakerId: number) => void;
  renameSpeaker: (noteId: number, speakerId: number, displayName: string) => void;
  /** Makes a speaker from a meeting just processed on this device your voice profile. */
  claimSpeakerAsMe: (noteId: number, speakerId: number) => void;
  /**
   * Labels a meeting processed since launch with a newly added or retrained voice profile,
   * leaving speakers already linked to another profile alone.
   */
  relabelMeetingSpeakers: (noteId: number, profileId: number) => void;
  mergeSpeakers: (noteId: number, sourceSpeakerId: number, targetSpeakerId: number) => void;
}

export type MeetingLifecycle = {
  createContext?: (
    noteId: number,
    signal?: AbortSignal,
  ) => {
    signal: AbortSignal;
    checkpoint(): void;
    ownsNote(): boolean;
    ownsSavedNote(): boolean;
    recoverInterruptedNoteWhenOwnerReturns(sourceFile: string, recover: () => void): void;
    dispose(): void;
  };
  canUseLocalAsr?: () => boolean;
  deferMissingModelRecovery?: boolean;
  localGenerationOptions?: (checkpoint: () => void) => { checkpoint: () => void };
  retryTranscription?: (
    note: Note & { sourceFile: string },
    get: () => NotesStore,
  ) => Promise<void>;
};

export function createNotesStore(
  lifecycle: MeetingLifecycle = {},
  createPlatformActions?: (
    set: StoreApi<NotesStore>['setState'],
    get: StoreApi<NotesStore>['getState'],
  ) => Partial<NotesStore>,
) {
  // These deps are loaded lazily via require() (literal paths, so Metro still bundles them) rather than
  // dynamic import(): require keeps the native diarizer/whisper bindings off the cold-start path while
  // staying usable under jest, which cannot execute native dynamic import() without --experimental-vm-modules.
  /* eslint-disable @typescript-eslint/no-var-requires */
  const loadMeetingPipelineDeps = () => {
    const diarizationService =
      require('@/android/transcription/DiarizationService') as typeof import('@/android/transcription/DiarizationService');
    const diarizerModule =
      require('@/lib/diarization/getDiarizer') as typeof import('@/lib/diarization/getDiarizer');
    const localTranscriptionModule =
      require('@/android/transcription/LocalTranscriptionService') as typeof import('@/android/transcription/LocalTranscriptionService');

    return {
      processMeeting: diarizationService.processMeeting,
      getDiarizer: diarizerModule.getDiarizer,
      LocalTranscriptionService: localTranscriptionModule.LocalTranscriptionService,
    };
  };

  const loadVoiceEnrollmentDeps = () => {
    const voiceprintService =
      require('@/android/shared/services/diarization/VoiceprintService') as typeof import('@/android/shared/services/diarization/VoiceprintService');
    const diarizerModule =
      require('@/lib/diarization/getDiarizer') as typeof import('@/lib/diarization/getDiarizer');

    return {
      enrollVoiceProfile: voiceprintService.enrollVoiceProfile,
      reenrollVoiceProfile: voiceprintService.reenrollVoiceProfile,
      getDiarizer: diarizerModule.getDiarizer,
    };
  };

  const loadVoiceEnrollmentProcessingDeps = () => {
    const speechActivityModule =
      require('@/android/shared/lib/speechActivity') as typeof import('@/android/shared/lib/speechActivity');
    const audioToolsModule =
      require('@/android/shared/modules/audio-tools/index') as typeof import('@/android/shared/modules/audio-tools/index');

    return {
      analyzeSpeechActivity: speechActivityModule.analyzeSpeechActivity,
      AudioTools: audioToolsModule.AudioTools,
    };
  };

  const loadDiarizer = () => {
    const diarizerModule =
      require('@/lib/diarization/getDiarizer') as typeof import('@/lib/diarization/getDiarizer');
    return diarizerModule.getDiarizer();
  };

  const loadLocalTranscriptionService = () => {
    const localTranscriptionModule =
      require('@/android/transcription/LocalTranscriptionService') as typeof import('@/android/transcription/LocalTranscriptionService');
    return localTranscriptionModule.LocalTranscriptionService;
  };

  const createMeetingContext = (noteId: number, signal?: AbortSignal) =>
    lifecycle.createContext?.(noteId, signal);
  /* eslint-enable @typescript-eslint/no-var-requires */

  const reloadVoiceProfiles = (): Pick<NotesStore, 'voiceProfiles'> => ({
    voiceProfiles: notesRepository.getSpeakerProfiles(),
  });

  /** Labels a meeting's speakers from the saved voice profiles; true when any speaker changed. */
  const identifyMeetingSpeakers = (
    noteId: number,
    speakerEmbeddingsByLabel: Record<string, number[]>,
    onlyProfileId?: number,
  ): boolean => {
    const note = notesRepository.getNoteById(noteId);
    const preferredProfileEmails = getCalendarParticipantEmails(
      parseCalendarParticipants(note?.participants ?? null) ?? [],
    );
    const identification = identifyNoteSpeakers(
      noteId,
      speakerEmbeddingsByLabel,
      { repo: notesRepository },
      { preferredProfileEmails, onlyProfileId },
    );
    return identification.updatedSpeakerIds.length > 0;
  };

  let diarizerModelDownload: Promise<void> | null = null;
  // Shared, so a second caller can't start another download into the same model folder.
  const downloadDiarizer = (): Promise<void> => {
    diarizerModelDownload ??= loadDiarizer()
      .downloadModel()
      .finally(() => {
        diarizerModelDownload = null;
      });
    return diarizerModelDownload;
  };

  // A meeting can start before the speaker model lands (Figma R4): separating speakers waits for
  // the download running, or starts it (a retry, or one that failed while recording). Without the
  // model the transcript is still kept, without speakers (processMeeting).
  const diarizerAfterModelDownload = (
    diarizer: Diarizer,
    checkpoint: () => void = () => {},
  ): Diarizer => ({
    ...diarizer,
    diarize: async (wavUri, numberOfSpeakers) => {
      if (diarizerModelDownload || !(await diarizer.isModelDownloaded()))
        await downloadDiarizer().catch(() => undefined);
      checkpoint();
      return diarizer.diarize(wavUri, numberOfSpeakers);
    },
  });

  const DEFAULT_FOLDER_ID = 1;
  const MEETINGS_FOLDER_NAME = 'meetings';

  const resolveMeetingFolderId = (folders: Folder[]): number => {
    const meetingsFolder = folders.find(
      (folder) => folder.name.trim().toLowerCase() === MEETINGS_FOLDER_NAME,
    );
    const fallbackFolder = folders.find((folder) => folder.isDefault) ?? folders[0];

    return meetingsFolder?.id ?? fallbackFolder?.id ?? DEFAULT_FOLDER_ID;
  };

  /**
   * A meeting goes where it was started: that folder, or that team space. Anywhere else it
   * goes to the personal Meetings folder. So does a meeting started in a team space this
   * device no longer has, and a Private-mode one, since a private note can't be shared.
   */
  const createMeetingNoteRow = (title: string, context: CreateMeetingNoteContext): Note => {
    const canFileInTeamSpace = (spaceId: number | null): boolean =>
      useProcessingModeStore.getState().activeMode !== 'private' &&
      spacesRepository.listSpaces().some(({ id, kind }) => id === spaceId && kind === 'team');
    if (context.folderId != null) {
      const folder = notesRepository.getFolders().find(({ id }) => id === context.folderId);
      if (
        folder &&
        (folder.spaceId === spacesRepository.getPrivateSpace().id ||
          canFileInTeamSpace(folder.spaceId))
      ) {
        return notesRepository.createNote(title, '', folder.id);
      }
    } else if (context.spaceId != null && canFileInTeamSpace(context.spaceId)) {
      return notesRepository.createNote(title, '', undefined, context.spaceId);
    }
    return notesRepository.createNote(
      title,
      '',
      resolveMeetingFolderId(notesRepository.getPrivateFolders()),
    );
  };

  const assertDiarizerModelReadyForEnrollment = async (
    getDiarizer: ReturnType<typeof loadVoiceEnrollmentDeps>['getDiarizer'],
  ): Promise<void> => {
    if (!(await getDiarizer().isModelDownloaded())) {
      throw new VoiceEnrollmentError(
        VOICE_ENROLLMENT_DIARIZER_MODEL_REQUIRED,
        'Download the diarization model before enrolling a voice profile.',
      );
    }
  };

  const canUseCloudForMeetingNote = (note: Note | null | undefined): note is Note => {
    if (
      !useAuthStore.getState().user &&
      useConfigStore.getState().config?.inference?.notes?.mode !== 'providers'
    )
      return false;
    // Local Mode's meetings are private notes. Otherwise Note formatting decides where the title and
    // summary are written, wherever Meeting recording transcribed the meeting.
    return !!note && !note.deletedAt && note.noteType === 'meeting' && note.isPrivate !== 1;
  };

  /** Where a meeting's summary can be written now: Cloud, this phone, or neither (none is written). */
  const meetingSummaryRoute = async (note: Note) => {
    const routing = { isPrivateNote: note.isPrivate === 1 };
    const notesMode = useConfigStore.getState().config?.inference?.notes?.mode;
    // Note formatting On device never leaves the phone, whatever account or key there is.
    const canUseCloud = notesMode !== 'local' && canUseCloudForMeetingNote(note);
    // On-Device notes take the chunked local path: a whole meeting rarely fits
    // the on-device context in one request.
    const canUseLocal =
      notesMode === 'local'
        ? (await getLocalReasoningReadiness()).status === 'ready'
        : (notesMode !== 'providers' || !canUseCloud) && (await shouldUseLocalReasoning(routing));
    return { canUseCloud, canUseLocal, notesMode };
  };

  const autoGenerateMeetingNotes = async (
    noteId: number,
    checkpoint: () => void = () => {},
  ): Promise<void> => {
    checkpoint();
    const note = notesRepository.getNoteById(noteId);
    if (!note || note.deletedAt || note.noteType !== 'meeting') return;
    // Generated notes the user already has (edited, or from an action they ran) are never replaced
    // automatically, e.g. by retrying a transcript; the Enhanced tab marks them stale instead.
    if (note.enhancedContent?.trim()) return;

    const action = notesRepository.getActions().find(isDefaultGenerateNotesAction);
    if (!action) return;

    const segments = notesRepository.getSegments(noteId);
    if (segments.length === 0) return;

    const transcript = formatTranscriptForExport({
      title: note.calendarEventId ? undefined : note.title,
      segments,
      speakers: notesRepository.getSpeakers(noteId),
      suppressUnlabeledSpeakerNames: true,
    });
    const generationInput = buildMeetingNotesInput({
      rawNotes: note.content,
      transcript,
      meetingContext: note.calendarEventId
        ? {
            eventTitle: note.title,
            participants: parseCalendarParticipants(note.participants ?? null) ?? [],
          }
        : undefined,
    });
    const contentHash = makeContentHash(generationInput);
    if (!generationInput.trim() || note.enhancedAtContentHash === contentHash) return;

    const routing = { isPrivateNote: note.isPrivate === 1 };
    const { canUseCloud, canUseLocal, notesMode } = await meetingSummaryRoute(note);
    checkpoint();
    const systemPrompt = buildActionSystemPrompt({
      actionPrompt: action.prompt,
      inputKind: 'meeting-transcript',
      isDefaultGenerateNotesAction: isDefaultGenerateNotesAction(action),
    });

    const writeGeneratedText = (generatedText: string) => {
      checkpoint();
      // The user may have run an action or written notes while these were generated.
      if (!generatedText.trim() || notesRepository.getNoteById(noteId)?.enhancedContent?.trim()) {
        return;
      }
      notesRepository.updateNote(noteId, {
        enhancedContent: generatedText,
        enhancementPrompt: action.prompt,
        enhancedAtContentHash: contentHash,
      });
    };

    const generateCloudOnce = async () => {
      checkpoint();
      const result = await ReasoningService.processText({
        inferenceScope: 'notes',
        text: generationInput,
        systemPrompt,
        temperature: 0.3,
        routing: {
          ...routing,
          allowCloudFallback: true,
        },
      });
      writeGeneratedText(result.text);
    };

    /**
     * The phone's chunked meeting notes ask the text model for JSON. A small model (Qwen 0.5B) can
     * answer with something else, which leaves no summary at all; Write summary's plain prompt
     * still works there, so a failed or empty JSON pass falls back to it, on the phone only.
     */
    const generateLocalMeetingNotesWithFallback = async (): Promise<string> => {
      let failure: unknown;
      try {
        const structured = await generateLocalMeetingNotes(noteId, {
          actionPrompt: action.prompt,
          ...lifecycle.localGenerationOptions?.(checkpoint),
        });
        if (structured.trim()) return structured;
      } catch (error) {
        failure = error;
      }
      // An account or mode change since must stop here, not start another request.
      checkpoint();
      Sentry.captureException(failure ?? new Error('Local meeting notes came back empty'), {
        tags: { feature: 'meeting-auto-notes', fallback: 'plain-prompt' },
      });
      const result = await ReasoningService.processText({
        inferenceScope: 'notes',
        text: generationInput,
        systemPrompt,
        temperature: 0.3,
        routing: { ...routing, isPrivateNote: true, allowCloudFallback: false },
      });
      return result.text;
    };

    const captureError = (error: unknown) => {
      Sentry.captureException(error, { tags: { feature: 'meeting-auto-notes' } });
    };

    if (!canUseCloud && !canUseLocal) {
      // Keep the transcript recoverable. Android's explicit model/settings action
      // can start a fresh job; do not retain callbacks beyond this job's ownership.
      if (lifecycle.deferMissingModelRecovery) return;
      if (isLocalReasoningRequired(routing)) {
        const readiness = await getLocalReasoningReadiness();
        const signedIn = !!useAuthStore.getState().user;
        promptLocalReasoningFallback({
          readiness,
          signedIn,
          onEnableLocal: async () => {
            try {
              await autoGenerateMeetingNotes(noteId);
            } catch (error) {
              captureError(error);
            }
          },
          onUseCloudOnce: signedIn
            ? async () => {
                try {
                  await generateCloudOnce();
                } catch (error) {
                  captureError(error);
                }
              }
            : undefined,
        });
      }
      return;
    }

    const generatedText = canUseLocal
      ? await generateLocalMeetingNotesWithFallback()
      : (
          await ReasoningService.processText({
            inferenceScope: 'notes',
            text: generationInput,
            systemPrompt,
            temperature: 0.3,
            routing: {
              ...routing,
              allowCloudFallback: canUseCloud,
            },
          })
        ).text;

    writeGeneratedText(generatedText);
  };

  /**
   * Titles a meeting from its transcript where Note formatting says: Cloud or a key, or the phone's
   * text model. On the phone with no model ready, the first words of the transcript stand in.
   */
  const writeMeetingTitle = async (
    note: Note,
    checkpoint: () => void,
    replaces: (title: string, transcriptText: string) => boolean = () => true,
  ): Promise<void> => {
    const transcriptText = notesRepository
      .getSegments(note.id)
      .map((segment) => segment.text)
      .join(' ')
      .trim();
    if (!transcriptText) return;
    const { deriveLocalTitle, generateNoteTitle } =
      require('@/android/utils/generateTitle') as typeof import('@/android/utils/generateTitle');
    if (!replaces(note.title?.trim() ?? '', transcriptText)) return;
    const routing = { isPrivateNote: note.isPrivate === 1 };
    const notesMode = useConfigStore.getState().config?.inference?.notes?.mode;
    const canUseCloud = canUseCloudForMeetingNote(note);
    const onPhone = notesMode === 'local' || !canUseCloud;
    // Off Note formatting On device, the phone only titles what must stay here (a private note,
    // Private mode, signed out), and only with its text model ready.
    const phoneReady =
      notesMode === 'local'
        ? (await getLocalReasoningReadiness()).status === 'ready'
        : await shouldUseLocalReasoning(routing);
    checkpoint();
    const generatedTitle =
      !onPhone || phoneReady
        ? await generateNoteTitle(transcriptText, {
            // Signed out or a private note already keeps this on the phone; On device says so itself.
            ...routing,
            allowCloudFallback: !onPhone,
          }).catch(() => '')
        : '';
    const title = generatedTitle || (onPhone ? deriveLocalTitle(transcriptText) : '');
    checkpoint();
    if (title) notesRepository.updateNote(note.id, { title });
  };

  // Shared finalization tail for both meeting paths (local runMeetingPipeline and cloud
  // finalizeCloudMeeting): auto-title from the transcript, then the AI summary/cleanup pass.
  const finalizeMeetingNoteContent = async (
    noteId: number,
    checkpoint: () => void = () => {},
  ): Promise<void> => {
    checkpoint();
    const currentNote = notesRepository.getNoteById(noteId);
    if (!currentNote || currentNote.deletedAt || currentNote.noteType !== 'meeting') return;

    // Auto-title from the transcript, matching the action path and the "Auto-generate Note
    // Titles" setting. A selected calendar title is durable until the user clears it back to
    // the default title state.
    if (useConfigStore.getState().config?.autoGenerateNoteTitle ?? true) {
      const currentTitle = currentNote?.title?.trim() ?? '';
      const calendarTitleBlocksAutoTitle =
        !!currentNote?.calendarEventId &&
        currentTitle.length > 0 &&
        currentTitle !== DEFAULT_MEETING_TITLE;

      if (!calendarTitleBlocksAutoTitle) await writeMeetingTitle(currentNote, checkpoint);
    }
    checkpoint();
    await autoGenerateMeetingNotes(noteId, checkpoint).catch((error) => {
      checkpoint();
      Sentry.captureException(error, { tags: { feature: 'meeting-auto-notes' } });
    });
  };

  const useNotesStore = create<NotesStore>((set, get) => ({
    folders: [],
    spaceFolders: [],
    folderCounts: {},
    notes: [],
    spaces: [],
    voiceProfiles: [],
    meetingSpeakerEmbeddingsByNoteId: {},
    activeNoteId: null,
    activeFolderId: null,
    activeSpaceId: null,
    isInitialized: false,
    searchQuery: '',
    isSearching: false,
    transcriptRevision: 0,

    initialize: () => {
      const folders = notesRepository.getPrivateFolders();
      const folderCounts = notesRepository.getFolderCounts();
      const defaultFolder = folders.find((f) => f.isDefault) ?? folders[0];
      const notes = defaultFolder ? notesRepository.getNotesByFolder(defaultFolder.id) : [];
      const voiceProfiles = notesRepository.getSpeakerProfiles();
      const spaces = spacesRepository.listSpaces();
      set({
        folders,
        folderCounts,
        notes,
        spaces,
        voiceProfiles,
        activeFolderId: defaultFolder?.id ?? null,
        isInitialized: true,
      });
    },

    getNoteById: (id) => {
      const note = notesRepository.getNoteById(id);
      return note && !note.deletedAt ? note : null;
    },

    loadFolders: () => {
      const { activeSpaceId } = get();
      set({
        folders: notesRepository.getPrivateFolders(),
        folderCounts: notesRepository.getFolderCounts(),
        // A sync pass can add or remove folders in the space on screen, so refresh
        // those alongside the personal ones.
        ...(activeSpaceId != null
          ? { spaceFolders: notesRepository.getFoldersBySpace(activeSpaceId) }
          : {}),
      });
    },

    loadSpaces: () => {
      set({ spaces: spacesRepository.listSpaces() });
    },

    loadNotes: (folderId) => {
      if (folderId != null) {
        set({ notes: notesRepository.getNotesByFolder(folderId) });
        return;
      }
      const { activeFolderId, activeSpaceId } = get();
      if (activeFolderId != null) {
        set({ notes: notesRepository.getNotesByFolder(activeFolderId) });
      } else if (activeSpaceId != null) {
        set({ notes: notesRepository.getSpaceNotesWithoutFolder(activeSpaceId) });
      } else {
        set({ notes: notesRepository.getAllNotes() });
      }
    },

    setActiveNoteId: (id) => set({ activeNoteId: id }),

    setActiveFolderId: (id) => {
      set({
        activeFolderId: id,
        activeSpaceId: null,
        activeNoteId: null,
        searchQuery: '',
        isSearching: false,
      });
      if (id != null) {
        set({ notes: notesRepository.getNotesByFolder(id) });
      } else {
        set({ notes: notesRepository.getAllNotes() });
      }
    },

    setActiveSpaceId: (id) => {
      set({
        activeSpaceId: id,
        activeFolderId: null,
        activeNoteId: null,
        searchQuery: '',
        isSearching: false,
      });
      set({
        spaceFolders: id != null ? notesRepository.getFoldersBySpace(id) : [],
        notes:
          id != null
            ? notesRepository.getSpaceNotesWithoutFolder(id)
            : notesRepository.getAllNotes(),
      });
    },

    setSearchQuery: (query) => {
      const { activeFolderId } = get();
      if (query.trim()) {
        const notes = notesRepository.searchNotes(query, activeFolderId ?? undefined);
        set({ searchQuery: query, isSearching: true, notes });
      } else {
        set({ searchQuery: '', isSearching: false });
        get().loadNotes();
      }
    },

    createNote: (title = 'Untitled', content = '', folderId) => {
      const { activeFolderId, activeSpaceId } = get();
      // Browsing a space (mutually exclusive with browsing a folder): the note
      // belongs to that space, not to the personal default folder.
      const note =
        folderId == null && activeSpaceId != null
          ? notesRepository.createNote(title, content, undefined, activeSpaceId)
          : notesRepository.createNote(title, content, folderId ?? activeFolderId ?? 1);

      if (useProcessingModeStore.getState().activeMode === 'private') {
        notesRepository.setNotePrivacy(note.id, true);
      }

      get().loadNotes();
      get().loadFolders();
      return note;
    },

    updateNote: (id, updates) => {
      notesRepository.updateNote(id, updates);
      get().loadNotes();
    },

    deleteNote: (id) => {
      notesRepository.deleteNote(id);
      const { activeNoteId, notes, meetingSpeakerEmbeddingsByNoteId } = get();
      if (activeNoteId === id) {
        const remaining = notes.filter((n) => n.id !== id);
        set({ activeNoteId: remaining[0]?.id ?? null });
      }
      if (id in meetingSpeakerEmbeddingsByNoteId) {
        const next = { ...meetingSpeakerEmbeddingsByNoteId };
        delete next[id];
        set({ meetingSpeakerEmbeddingsByNoteId: next });
      }
      get().loadNotes();
      get().loadFolders();
    },

    getSpaceFolders: (spaceId) => notesRepository.getFoldersBySpace(spaceId),

    moveNoteToFolder: (noteId, folderId) => {
      notesRepository.moveNoteToFolder(noteId, folderId);
      get().loadNotes();
      get().loadFolders();
    },

    moveNoteToSpace: (noteId, spaceId) => {
      notesRepository.moveNoteToSpace(noteId, spaceId);
      get().loadNotes();
      get().loadFolders();
    },

    getConflictedNote: (noteId) =>
      notesRepository.listConflictedNotes().find((c) => c.id === noteId) ?? null,

    resolveConflictKeepMine: (noteId) => {
      notesRepository.resolveConflictKeepMine(noteId);
      get().loadNotes();
    },

    resolveConflictUseServer: (noteId) => {
      notesRepository.resolveConflictUseServer(noteId);
      get().loadNotes();
    },

    deleteFolderSafe: (id) => {
      // Deleting a folder deletes the notes inside it — the server's own cascade.
      // The repository journals both so a refused push can undo the whole thing.
      notesRepository.deleteFolderCascade(id);
      const { activeFolderId } = get();
      get().loadFolders();
      if (activeFolderId === id) {
        const folders = get().folders;
        const defaultFolder = folders.find((f) => f.isDefault) ?? folders[0];
        get().setActiveFolderId(defaultFolder?.id ?? null);
      } else {
        get().loadNotes();
      }
    },

    createFolder: (name, spaceId) => {
      const folder = notesRepository.createFolder(name, spaceId);
      get().loadFolders();
      return folder;
    },

    renameFolder: (id, name) => {
      notesRepository.renameFolder(id, name);
      get().loadFolders();
    },

    setNotePrivacy: async (id, isPrivate) => {
      if (!isPrivate) {
        const note = notesRepository.getNoteById(id);
        if (note?.isPrivate === 1) {
          // Keep old cleanup work durable before publishing under a fresh identity.
          queuePrivateNoteDeletion(note);
          notesRepository.setNotePrivacy(id, false);
        }
        get().loadNotes();
        return;
      }
      const { checkpoint, dispose } = createSyncContext();
      try {
        // Opt-out is immediate. Retain identifiers until deletion is acknowledged,
        // including a create already in flight whose remote id has not arrived yet.
        notesRepository.setNotePrivacy(id, true);
        const note = notesRepository.getNoteById(id);
        if (note?.isPrivate === 1 && (note.remoteId || note.clientNoteId)) {
          await deletePrivateNoteCloudCopy(note, checkpoint);
        }
      } catch (error) {
        // A later publication supersedes this toggle; its retired ID remains queued.
        if (notesRepository.getNoteById(id)?.isPrivate === 1) throw error;
      } finally {
        dispose();
        get().loadNotes();
      }
    },

    createMeetingNote: (input) => {
      const context: CreateMeetingNoteContext =
        typeof input === 'number' ? { expectedSpeakerCount: input } : (input ?? {});
      const title = context.title?.trim() || DEFAULT_MEETING_TITLE;
      const participants =
        context.participants === undefined || context.participants === null
          ? null
          : JSON.stringify(context.participants);
      const note = createMeetingNoteRow(title, context);
      notesRepository.updateNoteMeta(note.id, {
        noteType: 'meeting',
        diarizationEnabled: context.diarizationEnabled === false ? 0 : 1,
        expectedSpeakerCount: context.expectedSpeakerCount ?? null,
      });
      if (context.calendarEventId) {
        notesRepository.updateNoteCalendarContext(note.id, {
          calendarEventId: context.calendarEventId,
          participants,
        });
      }
      get().transitionStatus(note.id, 'recording'); // idle -> recording via the guarded boundary
      if (useProcessingModeStore.getState().activeMode === 'private') {
        notesRepository.setNotePrivacy(note.id, true);
      }
      get().loadNotes();
      get().loadFolders();
      return note;
    },

    transitionStatus: (noteId, to) => {
      const from = notesRepository.getTranscriptionStatus(noteId);
      assertTransition(from, to); // throws on an illegal jump
      notesRepository.setTranscriptionStatus(noteId, to);
      get().loadNotes();
    },

    willSummarizeMeeting: async (noteId) => {
      const note = notesRepository.getNoteById(noteId);
      if (!note || note.deletedAt || note.noteType !== 'meeting' || note.enhancedContent?.trim())
        return false;
      if (!notesRepository.getActions().find(isDefaultGenerateNotesAction)) return false;
      const { canUseCloud, canUseLocal } = await meetingSummaryRoute(note);
      return canUseCloud || canUseLocal;
    },

    writeMeetingSummaryOnPhone: async (noteId) => {
      const note = notesRepository.getNoteById(noteId);
      if (!note || note.deletedAt || note.noteType !== 'meeting') return;
      if (useConfigStore.getState().config?.autoGenerateNoteTitle ?? true) {
        const { deriveLocalTitle } =
          require('@/android/utils/generateTitle') as typeof import('@/android/utils/generateTitle');
        await writeMeetingTitle(
          note,
          () => {},
          (title, transcriptText) =>
            isRegenerableNoteTitle(title) || title === deriveLocalTitle(transcriptText),
        );
      }
      await autoGenerateMeetingNotes(noteId);
      get().loadNotes();
    },

    runMeetingPipeline: async (noteId, wavUri, expectedSpeakerCount, options) => {
      const { processMeeting, getDiarizer, LocalTranscriptionService } = loadMeetingPipelineDeps();
      const context = createMeetingContext(noteId, options?.signal);
      const checkpoint = () => context?.checkpoint();
      if (!context) notesRepository.updateNoteMeta(noteId, { sourceFile: wavUri });
      try {
        checkpoint();
        if (context) notesRepository.updateNoteMeta(noteId, { sourceFile: wavUri });
        const result = await processMeeting(
          // The facade picks the engine + best downloaded model from the user's language
          // selection, same routing as the dictation path.
          { noteId, wavUri, expectedSpeakerCount, language: getPreferredTranscriptionLanguage() },
          {
            transcribe: (uri, opts) =>
              LocalTranscriptionService.transcribe(uri, {
                language: opts.language,
                wordTimestamps: opts.wordTimestamps,
                ...(context ? { signal: context.signal } : {}),
              }),
            diarizer: diarizerAfterModelDownload(getDiarizer(), checkpoint),
            repo: notesRepository,
            ...(context ? { checkpoint } : {}),
          },
        );
        checkpoint();
        if (notesRepository.getSegments(noteId).some((segment) => segment.text.trim())) {
          logTranscriptionCompleted({ source: 'meeting', provider: 'local' });
        }
        set((state) => ({
          meetingSpeakerEmbeddingsByNoteId: {
            ...state.meetingSpeakerEmbeddingsByNoteId,
            [noteId]: result.speakerEmbeddingsByLabel,
          },
        }));
        if (identifyMeetingSpeakers(noteId, result.speakerEmbeddingsByLabel)) {
          set((state) => ({ transcriptRevision: state.transcriptRevision + 1 }));
        }
        await finalizeMeetingNoteContent(noteId, checkpoint);
        checkpoint();
      } catch (error) {
        const markFailed = () => {
          if (
            ['recording', 'transcribing', 'diarizing'].includes(
              notesRepository.getTranscriptionStatus(noteId),
            )
          )
            notesRepository.setTranscriptionStatus(noteId, 'failed');
        };
        // A mode change stops the work but leaves the note its owner's: it shows Try again rather
        // than Transcribing for good. A note of an account that left gets it when that account returns.
        if (context?.ownsSavedNote()) markFailed();
        else context?.recoverInterruptedNoteWhenOwnerReturns(wavUri, markFailed);
        throw error;
      } finally {
        context?.dispose();
        get().loadNotes();
      }
    },

    retryMeetingTranscription: async (noteId) => {
      const note = notesRepository.getNoteById(noteId);
      if (!note || note.deletedAt) {
        throw new Error('Note not found');
      }
      if (!note.sourceFile || !isManagedMeetingAudioUri(noteId, note.sourceFile)) {
        throw new Error('Original audio is no longer available for this note.');
      }
      if (lifecycle.retryTranscription)
        return lifecycle.retryTranscription({ ...note, sourceFile: note.sourceFile }, get);
      await get().runMeetingPipeline(
        noteId,
        note.sourceFile,
        note.expectedSpeakerCount ?? undefined,
      );
    },

    finalizeCloudMeeting: async (noteId, utterances, elapsedSeconds, options) => {
      const context = createMeetingContext(noteId);
      const checkpoint = () => context?.checkpoint();
      try {
        checkpoint();
        if (!context || notesRepository.getTranscriptionStatus(noteId) !== 'transcribing')
          get().transitionStatus(noteId, 'transcribing');
        const segments = mapUtterancesToSegments(utterances, elapsedSeconds).map((segment) => ({
          ...segment,
          noteId,
        }));
        notesRepository.replaceSegments(noteId, segments);
        const hasRecognizedWords = segments.some((segment) => segment.text?.trim());
        // Android retains the recording for explicit retry. A clean socket close
        // without recognized words must not hide that recovery behind a done state.
        if (context && (options?.incomplete || !hasRecognizedWords)) {
          get().transitionStatus(noteId, 'failed');
          return;
        }
        get().transitionStatus(noteId, 'done'); // transcribing -> done (cloud skips diarizing)
        if (hasRecognizedWords) {
          logTranscriptionCompleted({ source: 'meeting', provider: 'cloud' });
        }
        await finalizeMeetingNoteContent(noteId, checkpoint);
      } finally {
        context?.dispose();
        get().loadNotes();
      }
    },

    isDiarizerAvailable: async () => loadDiarizer().isAvailable(),

    // A download in flight has created some model files, which reads as downloaded.
    isDiarizerModelReady: async () =>
      diarizerModelDownload === null && loadDiarizer().isModelDownloaded(),

    // True only if the local ASR model the meeting path would route to is actually downloaded.
    isLocalAsrModelReady: async () => {
      if (lifecycle.canUseLocalAsr && !lifecycle.canUseLocalAsr()) return false;
      const LocalTranscriptionService = loadLocalTranscriptionService();
      if (!LocalTranscriptionService.isAvailable()) return false;
      return LocalTranscriptionService.isReadyForLanguage();
    },

    downloadDiarizerModel: downloadDiarizer,
    isDiarizerModelDownloading: () => diarizerModelDownload !== null,

    deleteDiarizerModel: async () => {
      await loadDiarizer().deleteModel();
    },

    getNoteSegments: (noteId) => notesRepository.getSegments(noteId),
    getNoteSpeakers: (noteId) => notesRepository.getSpeakers(noteId),
    loadVoiceProfiles: () => {
      set(reloadVoiceProfiles());
    },
    enrollVoiceProfile: async (input) => {
      const { enrollVoiceProfile, getDiarizer } = loadVoiceEnrollmentDeps();
      await assertDiarizerModelReadyForEnrollment(getDiarizer);
      const { analyzeSpeechActivity, AudioTools } = loadVoiceEnrollmentProcessingDeps();
      const profile = await enrollVoiceProfile(input, {
        diarizer: getDiarizer(),
        analyzeSpeechActivity,
        audioTools: AudioTools,
        repo: notesRepository,
      });
      set(reloadVoiceProfiles());
      return profile;
    },
    reenrollVoiceProfile: async (input) => {
      const { reenrollVoiceProfile, getDiarizer } = loadVoiceEnrollmentDeps();
      await assertDiarizerModelReadyForEnrollment(getDiarizer);
      const { analyzeSpeechActivity, AudioTools } = loadVoiceEnrollmentProcessingDeps();
      const profile = await reenrollVoiceProfile(input, {
        diarizer: getDiarizer(),
        analyzeSpeechActivity,
        audioTools: AudioTools,
        repo: notesRepository,
      });
      set(reloadVoiceProfiles());
      return profile;
    },
    updateVoiceProfile: (profileId, updates) => {
      const patch: Partial<SpeakerProfile> = {};
      if (updates.displayName !== undefined) {
        const trimmed = updates.displayName.trim();
        if (!trimmed) return;
        patch.displayName = trimmed;
      }
      if (updates.email !== undefined) {
        const trimmed = updates.email?.trim() ?? '';
        patch.email = trimmed.length > 0 ? trimmed : null;
      }
      if (Object.keys(patch).length === 0) return;
      notesRepository.updateSpeakerProfile(profileId, patch);
      set(reloadVoiceProfiles());
    },
    deleteVoiceProfile: (profileId) => {
      notesRepository.deleteSpeakerProfile(profileId);
      set((state) => ({
        ...reloadVoiceProfiles(),
        transcriptRevision: state.transcriptRevision + 1,
      }));
    },
    deleteAllVoiceProfiles: () => {
      notesRepository.deleteAllSpeakerProfiles();
      set((state) => ({
        voiceProfiles: [],
        transcriptRevision: state.transcriptRevision + 1,
      }));
    },
    confirmSpeakerSuggestion: (noteId, speakerId, meetingEmbedding) => {
      const speaker = notesRepository.getSpeakers(noteId).find((row) => row.id === speakerId);
      if (!speaker?.profileId) return;
      const profile = notesRepository.getSpeakerProfileById(speaker.profileId);
      if (!profile) return;

      const patch = buildConfirmedSpeakerPatch(speaker, profile);
      if (Object.keys(patch).length === 0) return;

      notesRepository.updateSpeaker(speaker.id, patch);

      const resolvedEmbedding =
        meetingEmbedding ?? get().meetingSpeakerEmbeddingsByNoteId[noteId]?.[speaker.speakerLabel];

      if (resolvedEmbedding) {
        const embedding = runningMeanEmbedding(
          profile.embedding,
          profile.sampleCount,
          resolvedEmbedding,
          1,
        );
        if (embedding.length > 0) {
          notesRepository.updateSpeakerProfile(profile.id, {
            embedding,
            sampleCount: profile.sampleCount + 1,
          });
        }
      }

      set((state) => ({
        ...reloadVoiceProfiles(),
        transcriptRevision: state.transcriptRevision + 1,
      }));
    },
    rejectSpeakerSuggestion: (noteId, speakerId) => {
      const speaker = notesRepository.getSpeakers(noteId).find((row) => row.id === speakerId);
      if (!speaker) return;
      const patch = buildRejectedSuggestionPatch(speaker);
      if (Object.keys(patch).length === 0) return;
      notesRepository.updateSpeaker(speaker.id, patch);
      set((state) => ({ transcriptRevision: state.transcriptRevision + 1 }));
    },
    renameSpeaker: (noteId, speakerId, displayName) => {
      if (!displayName.trim()) return;
      const speaker = notesRepository.getSpeakers(noteId).find((row) => row.id === speakerId);
      if (!speaker) throw new Error('Speaker not found');
      const patch = buildRenameSpeakerPatch(speaker, displayName);
      if (Object.keys(patch).length === 0) return;
      notesRepository.updateSpeaker(speaker.id, patch);
      set((state) => ({ transcriptRevision: state.transcriptRevision + 1 }));
    },
    claimSpeakerAsMe: (noteId, speakerId) => {
      if (notesRepository.getSpeakerProfiles().some((profile) => profile.isOwner === 1)) {
        throw new SpeakerProfileOwnerAlreadyExistsError();
      }
      // A retry rewrites the speakers under new labels before it replaces the samples.
      if (notesRepository.getTranscriptionStatus(noteId) !== 'done') {
        throw new Error('This meeting is still being processed.');
      }
      const speaker = notesRepository.getSpeakers(noteId).find((row) => row.id === speakerId);
      if (!speaker) throw new Error('Speaker not found');
      // Only held in memory for meetings processed since the app started.
      const embeddings = get().meetingSpeakerEmbeddingsByNoteId[noteId] ?? {};
      const embedding = embeddings[speaker.speakerLabel];
      if (!hasFiniteNonZeroNorm(embedding)) {
        throw new Error("This meeting's voice sample is no longer available.");
      }

      const profile = notesRepository.createOwnerProfileForSpeaker(
        speaker.id,
        {
          displayName: 'Me',
          embedding: l2Normalize(embedding),
          sampleCount: 1,
          consentAt: new Date().toISOString(),
        },
        buildRenameSpeakerPatch(speaker, 'Me'),
      );
      set((state) => ({
        ...reloadVoiceProfiles(),
        transcriptRevision: state.transcriptRevision + 1,
      }));
      // The claim is saved; labelling the rest of the meeting is a bonus that must not undo it.
      try {
        get().relabelMeetingSpeakers(noteId, profile.id);
      } catch (error) {
        Sentry.captureException(error, { tags: { feature: 'voice-setup' } });
      }
    },
    relabelMeetingSpeakers: (noteId, profileId) => {
      const embeddings = get().meetingSpeakerEmbeddingsByNoteId[noteId];
      if (!embeddings || !identifyMeetingSpeakers(noteId, embeddings, profileId)) return;
      set((state) => ({ transcriptRevision: state.transcriptRevision + 1 }));
    },
    mergeSpeakers: (noteId, sourceSpeakerId, targetSpeakerId) => {
      if (sourceSpeakerId === targetSpeakerId) {
        throw new Error('Cannot merge a speaker into itself');
      }
      const rows = notesRepository.getSpeakers(noteId);
      const source = rows.find((row) => row.id === sourceSpeakerId);
      const target = rows.find((row) => row.id === targetSpeakerId);
      if (!source) throw new Error('Source speaker not found');
      if (!target) throw new Error('Target speaker not found');
      notesRepository.mergeSpeakers(noteId, source.id, target.id, buildMergeTargetPatch(target));
      set((state) => ({ transcriptRevision: state.transcriptRevision + 1 }));
    },
    ...createPlatformActions?.(set, get),
  }));

  return useNotesStore;
}
