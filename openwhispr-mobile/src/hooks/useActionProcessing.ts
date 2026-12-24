import { useState, useRef, useCallback } from 'react';
import { ReasoningService, resolveReasoningPlacement } from '@/services/reasoning/ReasoningService';
import { useConfigStore } from '@/store/useConfigStore';
import { generateNoteTitle } from '@/utils/generateTitle';
import {
  buildActionSystemPrompt,
  isDefaultGenerateNotesAction,
  isNothingToSummarizeReply,
  type GenerateNotesInputKind,
} from '@/lib/notes/generateNotesPrompt';
import { getLocalReasoningReadiness } from '@/lib/localReasoning';
import { fitDictionaryOnDevice } from '@/lib/onDeviceDictionary';
import { splitLlmDictionary, type LlmDictionary } from '@/lib/snippets';
import type { Action } from '@/data';
import type { ReasoningRoutingOptions } from '@/types';

export type ProcessingState = 'idle' | 'processing' | 'success';

export interface RunActionOptions {
  inputKind?: GenerateNotesInputKind;
  hasSpeakerLabels?: boolean;
  /** Dictionary hints by tier (buildDictationHintTiers): personal, space, workspace. */
  dictionaryTiers?: string[][];
  routing?: ReasoningRoutingOptions;
  /**
   * The meeting whose saved transcript the input was built from. Its default notes are written a
   * chunk at a time when they run on this iPhone.
   */
  meetingNoteId?: number;
}

interface UseActionProcessingOptions {
  onSuccess: (enhancedContent: string, prompt: string, generatedTitle?: string) => void;
  /** The material had nothing to summarize, so nothing was written. */
  onNothingToSummarize: () => void;
  // The raw error rides along so callers can branch on a server code
  // (ACCOUNT_REQUIRED) rather than pattern-matching the message.
  onError: (message: string, error: unknown) => void;
}

export function useActionProcessing({
  onSuccess,
  onNothingToSummarize,
  onError,
}: UseActionProcessingOptions) {
  const [state, setState] = useState<ProcessingState>('idle');
  const [actionName, setActionName] = useState('');
  const processingRef = useRef(false);
  const cancelledRef = useRef(false);

  const runAction = useCallback(
    async (action: Action, noteContent: string, options: RunActionOptions = {}) => {
      if (processingRef.current) return;
      processingRef.current = true;
      cancelledRef.current = false;

      setActionName(action.name);
      setState('processing');

      const finishWithNothingToSummarize = (): void => {
        setState('idle');
        onNothingToSummarize();
      };

      try {
        const isDefaultAction = isDefaultGenerateNotesAction(action);
        const inputKind = options.inputKind ?? 'plain-note';
        const localMeetingNoteId = isDefaultAction ? options.meetingNoteId : undefined;

        const buildPrompt = ({ personal, shared }: LlmDictionary): string =>
          buildActionSystemPrompt({
            actionPrompt: action.prompt,
            inputKind,
            hasSpeakerLabels: options.hasSpeakerLabels,
            isDefaultGenerateNotesAction: isDefaultAction,
            customDictionary: personal,
            sharedDictionary: shared,
          });
        const tiers = options.dictionaryTiers ?? [];
        const placement = { inferenceScope: 'notes' as const, routing: options.routing };
        // On this iPhone the prompt has to fit Apple Intelligence's context with the note.
        const { localRequired } = resolveReasoningPlacement(placement);
        const generate = async (): Promise<string> => {
          const dictionary = localRequired
            ? await fitDictionaryOnDevice(tiers, (candidate) => ({
                instructions: buildPrompt(candidate),
                prompt: noteContent,
              }))
            : splitLlmDictionary(tiers);
          if (cancelledRef.current) return '';
          const result = await ReasoningService.processText({
            ...placement,
            text: noteContent,
            systemPrompt: buildPrompt(dictionary),
            temperature: 0.3,
          });
          return result.text;
        };
        // A whole meeting rarely fits the on-device context in one request, so its default notes
        // take the chunked path the automatic run uses.
        const generateOnDevice = async (noteId: number): Promise<string> => {
          // Loaded here so the hook doesn't pull the notes repository into every screen's tests.
          const { generateLocalMeetingNotes } =
            require('@/lib/notes/localMeetingNotes') as typeof import('@/lib/notes/localMeetingNotes');
          try {
            return await generateLocalMeetingNotes(noteId, {
              actionPrompt: action.prompt,
              dictionaryTiers: tiers,
            });
          } catch (error) {
            if (options.routing?.allowCloudFallback !== true) throw error;
            return generate();
          }
        };
        const text =
          localMeetingNoteId !== undefined &&
          localRequired &&
          (await getLocalReasoningReadiness()).status === 'ready'
            ? await generateOnDevice(localMeetingNoteId)
            : await generate();
        if (cancelledRef.current) return;

        // Only the meeting prompt asks for the marker; any other reply is the action's own text.
        const askedForMarker = isDefaultAction && inputKind === 'meeting-transcript';
        if (askedForMarker && isNothingToSummarizeReply(text)) {
          finishWithNothingToSummarize();
          return;
        }
        // A blank reply must not replace the notes the user has.
        if (!text.trim()) throw new Error('The model returned no text. Please try again.');

        const cfg = useConfigStore.getState().config;

        let generatedTitle: string | undefined;
        if (cfg?.autoGenerateNoteTitle ?? true) {
          const title = await generateNoteTitle(text, options.routing);
          if (cancelledRef.current) return;
          if (title) generatedTitle = title;
        }

        setState('success');
        onSuccess(text, action.prompt, generatedTitle);

        setTimeout(() => {
          setState('idle');
        }, 600);
      } catch (e) {
        if (cancelledRef.current) return;
        setState('idle');
        onError(e instanceof Error ? e.message : 'Enhancement failed', e);
      } finally {
        processingRef.current = false;
      }
    },
    [onSuccess, onNothingToSummarize, onError],
  );

  const cancel = useCallback(() => {
    cancelledRef.current = true;
    processingRef.current = false;
    setState('idle');
  }, []);

  return { state, actionName, runAction, cancel };
}
