import { useEffect } from 'react';
import { isLocalCleanupGgufEnabled } from '@/lib/localCleanupCatalog';
import { startMeetingRecoveryOnce } from '@/lib/meetingRecovery';
import { startTranscriptSearchBackfillOnce } from '@/lib/notes/transcriptSearchBackfill';
import { LocalCleanupModelService } from '@/services/reasoning/LocalCleanupModelService';
import { useDictionaryStore } from '@/store/useDictionaryStore';
import { useSnippetsStore } from '@/store/useSnippetsStore';
import { useAuthStore } from '@/store/useAuthStore';
import { loadSharedDictionaryIfOwnedBy } from '@/store/useSharedDictionaryStore';
import { useNotesStore } from '@/store/useNotesStore';
import { useConfigStore } from '@/store/useConfigStore';
import { useTranscriptStore } from '@/store/useTranscriptStore';

export function useAppInit() {
  const loadDictionary = useDictionaryStore((state) => state.load);
  const isDictionaryLoaded = useDictionaryStore((state) => state.isLoaded);
  const loadSnippets = useSnippetsStore((state) => state.load);
  const isSnippetsLoaded = useSnippetsStore((state) => state.isLoaded);
  const initNotes = useNotesStore((state) => state.initialize);
  const isNotesInitialized = useNotesStore((state) => state.isInitialized);
  const loadConfig = useConfigStore((state) => state.loadConfig);
  const loadTranscripts = useTranscriptStore((state) => state.loadTranscripts);
  const signedInUserId = useAuthStore((state) =>
    state.user && !state.isGuest ? state.user.id : null,
  );

  useEffect(() => {
    if (!isDictionaryLoaded) loadDictionary();
    // Hydrate snippets at startup so expansion + hints work for keyboard dictation
    // even when the Dictionary screen was never opened.
    if (!isSnippetsLoaded) loadSnippets();
    if (!isNotesInitialized) initNotes();
    loadConfig();
    loadTranscripts();
  }, [
    loadDictionary,
    isDictionaryLoaded,
    loadSnippets,
    isSnippetsLoaded,
    initNotes,
    isNotesInitialized,
    loadConfig,
    loadTranscripts,
  ]);

  // Stored shared words apply from launch, before (or without) a sync, but only
  // for the account they were pulled under.
  useEffect(() => {
    loadSharedDictionaryIfOwnedBy(signedInUserId).catch(() => {});
  }, [signedInUserId]);

  // After notes load and before any meeting can start: recover meeting notes whose
  // process died mid-recording or mid-pipeline.
  useEffect(() => {
    if (isNotesInitialized) startMeetingRecoveryOnce();
  }, [isNotesInitialized]);

  useEffect(() => {
    if (isNotesInitialized) startTranscriptSearchBackfillOnce();
  }, [isNotesInitialized]);

  // While GGUF cleanup is gated off on iOS, clean up any interrupted `.gguf.downloading` staging
  // files left from a prior version even if the user never visits AI Models or Model Downloads.
  useEffect(() => {
    if (!isLocalCleanupGgufEnabled()) {
      LocalCleanupModelService.clearOrphanedStagedDownloads().catch(() => {});
    }
  }, []);
}
