import { create } from "zustand";
import { subscribeAccountBoundary } from "../lib/authRequestContext";
import { NOTE_OUTPUT_MAX_TOKENS, NOTHING_TO_SUMMARIZE } from "../helpers/builtinActions";
import { stripThinkingTags } from "../helpers/stripThinking";
import { compileSummaryActionPrompt, compileTemplatePrompt } from "../helpers/templatePrompts";
import {
  noteOutputLanguageInstruction,
  resolveNoteSummaryLanguage,
} from "../helpers/noteOutputLanguage";
import reasoningService from "../services/ReasoningService";
import {
  getSettings,
  selectResolvedNoteFormatting,
  type ResolvedNoteFormatting,
} from "./settingsStore";
import {
  captureInferenceOwner,
  getManagedScopeResolution,
  subscribeInferenceRouteChange,
  useEnterpriseIdentityStore,
  waitForPendingEnterpriseIdentity,
} from "./enterpriseIdentityStore";
import { localModelRefusal } from "./policyRules";
import { usePolicyStore } from "./policyStore";
import { appendDictionarySuffix } from "../config/prompts";
import { getLlmDictionaryWords } from "../utils/snippets";
import { generateNoteTitle } from "../utils/generateTitle";
import { buildNoteFormattingOverrides } from "../helpers/noteFormattingOverrides";
import { PROVIDER_ERROR_CODES } from "../helpers/providerHttpErrors.js";
import { LLM_REQUEST_TIMEOUT_CODE } from "../helpers/llmRequestTimeout.js";
import { tagActionItemOwners, type MentionPerson } from "../utils/mentionMarkdown";
import type { ActionItem, NoteItem } from "../types/electron";
import { estimateNoteTokens, planNoteChunks, splitChunkInHalf } from "../helpers/noteChunking";
import type { LocalInferenceError } from "../utils/localInferenceError";
import type { TechnicalErrorDetailsData } from "../components/ui/useToast";
import type { ReasoningConfig } from "../services/BaseReasoningService";
import {
  EMPTY_OUTPUT_MESSAGE_KEY,
  OUTPUT_LIMIT_BEFORE_ANSWER_CODE,
  REASONING_MODEL_MIN_OUTPUT_TOKENS,
  TRUNCATED_OUTPUT_MESSAGE_KEY,
} from "../services/ai/chatRequestBody";
import { cancelRequest, trackRequest } from "../services/ai/requestCancellation";
import { offersThinkingToggle } from "../services/ai/thinkingSuppression";

// The providers' error keys describe dictation cleanup; a note run shows its own.
const NOTE_ERROR_KEYS: Record<string, string> = {
  [TRUNCATED_OUTPUT_MESSAGE_KEY]: "notes.actions.errors.outputTruncated",
  [EMPTY_OUTPUT_MESSAGE_KEY]: "notes.actions.emptyReply",
};

// Output room reserved in each part's window when the parts are planned. The
// allowance a part actually gets is its share of the room the final pass has
// left, up to NOTE_OUTPUT_MAX_TOKENS: capping it here clipped every part of a
// meeting on the default 9B while the merge still had room to spare.
const PART_NOTES_MAX_TOKENS = 2048;
// Below this a part's notes could not hold the specifics of an hour of speech.
const MIN_PART_NOTES_TOKENS = 512;
// What one "## Notes from part i of N" heading and its separator cost the merge.
const PART_HEADING_TOKENS = 16;

// Mirrors CONTEXT_RESERVE_TOKENS in modelManagerBridge: slack the main process
// keeps on top of the output reservation when budgeting each part.
const CONTEXT_RESERVE_TOKENS = 512;
// Parts are packed to this share of the room left after the fixed pieces, so
// the exact tokenizer can run a little hotter than the estimate without a part
// spilling over the window.
const CHUNK_FILL_FRACTION = 0.85;
// Below this a part would hold a minute or two of speech; refuse instead.
const MIN_CHUNK_BUDGET_TOKENS = 1024;
// A part is never larger than this even when the window allows more. Small
// local models lose specifics as the input grows (measured: Llama 3.2 3B given
// a 20k-token part wrote five generic bullets and dropped every number), and
// only the chunked path pays for the extra calls. Roughly an hour of speech.
const MAX_PART_TOKENS = 12288;
const MAX_REDUCE_ROUNDS = 3;
const MAX_SPLIT_DEPTH = 3;

export type ActionProcessingStatus = "idle" | "processing" | "success";

export interface NoteActionProgress {
  step: number;
  total: number;
}

export interface NoteActionState {
  status: ActionProcessingStatus;
  actionName: string | null;
  /** Set while a long note is summarised in parts: "Part 2 of 5". */
  progress?: NoteActionProgress | null;
}

/** The pieces a note action is built from, so a long one can be split along the transcript. */
export interface NoteMaterial {
  notes: string;
  meetingContext: string;
  transcript: string;
}

/** What a run overwrote, so Undo can put it back. */
export type NoteSummarySnapshot = Pick<
  NoteItem,
  "enhanced_content" | "enhancement_prompt" | "enhancement_template_id" | "enhanced_at_content_hash"
> & { title?: string; clear_fields?: Array<"enhanced_content"> };

export interface ActionAppliedEvent {
  noteId: number;
  action: ActionItem;
  previous: NoteSummarySnapshot;
}

export interface ActionErrorEvent {
  noteId: number;
  message: string;
  /** Set when the failure has a translatable form; the toast prefers it. */
  messageKey?: string;
  messageParams?: Record<string, string | number>;
  /** Not a failure: the run found nothing to write, so the toast only informs. */
  notice?: boolean;
  settingsTarget?: string;
  technicalDetails?: TechnicalErrorDetailsData;
}

interface ActionProcessingStoreState {
  noteStates: Record<number, NoteActionState>;
  errorEvents: ActionErrorEvent[];
  appliedEvents: ActionAppliedEvent[];
}

// The run a note's in-flight action belongs to. A per-note flag would be reset
// by a new run on the same note and revive the run the user just cancelled.
// The id also tags the run's requests so a cancel can abort them.
const activeRuns = new Map<number, string>();
const processingFlags = new Map<number, boolean>();
const successTimers = new Map<number, NodeJS.Timeout>();

const IDLE_STATE: NoteActionState = { status: "idle", actionName: null };

function setNoteState(noteId: number, patch: Partial<NoteActionState>) {
  const { noteStates } = useActionProcessingStore.getState();
  const prev = noteStates[noteId] ?? IDLE_STATE;
  useActionProcessingStore.setState({
    noteStates: { ...noteStates, [noteId]: { ...prev, ...patch } },
  });
}

function clearNoteState(noteId: number) {
  const { noteStates } = useActionProcessingStore.getState();
  const next = { ...noteStates };
  delete next[noteId];
  useActionProcessingStore.setState({ noteStates: next });
}

function pushErrorEvent(event: ActionErrorEvent) {
  const { errorEvents } = useActionProcessingStore.getState();
  useActionProcessingStore.setState({ errorEvents: [...errorEvents, event] });
}

function pushAppliedEvent(event: ActionAppliedEvent) {
  const { appliedEvents } = useActionProcessingStore.getState();
  useActionProcessingStore.setState({ appliedEvents: [...appliedEvents, event] });
}

export const useActionProcessingStore = create<ActionProcessingStoreState>()(() => ({
  noteStates: {},
  errorEvents: [],
  appliedEvents: [],
}));

// One part of a recording too long for the local model's window (#2142). The
// user's own action prompt is applied once, to the merged part-notes, so a
// part is asked for condensed working notes rather than the final product.
// The length target matters: asked to "be thorough", a 9B wrote more notes
// than transcript for every part, and nothing then fit the final pass.
// A plain-text transcript has no labels to attribute by, and an owner a part
// guessed would reach the merge as if the material had stated it (#2666).
const partNotesPrompt = (maxWords: number, hasSpeakerLabels: boolean): string =>
  `You are writing condensed working notes for one consecutive part of a longer recording. ${
    hasSpeakerLabels
      ? `The material is either a transcript, where each line is prefixed with the speaker's label (a real name when known, otherwise "You" for the note owner, "Them", or "Speaker N"), or working notes already written from an earlier pass. A "## Meeting Context" block may identify the note owner and the invited participants; it is reference material, never something to reproduce.`
      : "The material is either a transcript in plain text, whose lines carry no speaker labels, or working notes already written from an earlier pass."
  }

Write the notes for this part only, in markdown, as one flat list of bullets in the order the material occurs: ${
    hasSpeakerLabels
      ? "one point per bullet, naming who said it by label. Keep every decision, agreement, commitment, task and its owner,"
      : "one point per bullet. Keep every decision, agreement, commitment and task, with its owner only where the material names one,"
  } every open question, every number, date, amount and deadline, and every name of a product, customer, vendor or document, stated exactly as in the material. Leave out greetings, filler and repetition. Keep the whole reply under about ${maxWords} words; when the part is long, drop small talk before you drop a specific.

Rules:
- ${
    hasSpeakerLabels
      ? "Refer to people only by the labels used in the material. NEVER guess or invent an identity."
      : "Name a person only where the material names them. NEVER guess or invent who said something or who owns a task."
  }
- Do NOT include a title, a preamble, or a summary of the whole recording; you have only seen this part.
- Do NOT use headings, tables, horizontal rules, or block quotes.

These notes will be merged with the notes from the other parts afterwards.`;

const MERGE_ADDENDUM = `

The material includes ordered working notes from consecutive parts of the user's source, each under a "## Notes from part N of M" heading. Manual notes and meeting context may precede them. Consider all parts together and apply the instructions above, including their requested scope, format, and length. Preserve relevant facts accurately and consolidate repetition. Do not mention the parts or the merging.`;

interface EnhancementRun {
  noteId: number;
  noteContent: string;
  modelId: string;
  systemPrompt: string;
  requestConfig: ReasoningConfig;
  options: RunActionOptions;
  isCancelled: () => boolean;
}

interface LocalContextBudget {
  maxContextTokens: number;
  modelName: string;
}

const isContextTooLarge = (error: unknown): boolean =>
  (error as { code?: string } | null)?.code === "CONTEXT_TOO_LARGE";

const ranOutBeforeAnswer = (error: unknown): boolean =>
  (error as { code?: string } | null)?.code === OUTPUT_LIMIT_BEFORE_ANSWER_CODE;

/** Names "Disable thinking output" only where Settings shows it for this model. */
function outputSpentThinkingKey(
  noteFormatting: ResolvedNoteFormatting,
  model: string,
  disableThinking: boolean
): string {
  if (!offersThinkingToggle(noteFormatting.mode, noteFormatting.provider, model)) {
    return "notes.actions.errors.outputSpentThinkingOtherModel";
  }
  return disableThinking
    ? "notes.actions.errors.outputSpentThinkingDisabled"
    : "notes.actions.errors.outputSpentThinking";
}

const hasTranscript = (material: NoteMaterial | undefined): material is NoteMaterial =>
  (material?.transcript.trim().length ?? 0) > 0;

async function readLocalContextBudget(modelId: string): Promise<LocalContextBudget | null> {
  try {
    const result = await window.electronAPI?.getLocalContextBudget?.(modelId);
    if (!result?.success || !(result.maxContextTokens && result.maxContextTokens > 0)) return null;
    return { maxContextTokens: result.maxContextTokens, modelName: result.modelName || modelId };
  } catch {
    return null;
  }
}

const emptyReplyError = () =>
  Object.assign(new Error("Model returned no text"), { messageKey: "notes.actions.emptyReply" });

const nothingToSummarizeError = () =>
  Object.assign(new Error("Nothing to summarize"), {
    messageKey: "notes.actions.errors.nothingToSummarize",
    notice: true,
  });

/**
 * Whether the reply is the marker itself, as models wrap it: in a fence or
 * emphasis, after a short sentence, or in another letter case. A summary that
 * only contains it, such as a section a small model answered with the marker,
 * is still a summary.
 */
function isNothingToSummarizeReply(reply: string): boolean {
  const lines = stripThinkingTags(reply)
    .split("\n")
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith("```"));
  const last = lines.pop()?.replace(/^[*_`]+|[*_`.!]+$/g, "");
  if (last?.toUpperCase() !== NOTHING_TO_SUMMARIZE) return false;
  const lead = lines.join("\n");
  return lead.length <= 200 && !/^(?:#|[-*+]\s|\d+[.)]\s)/m.test(lead);
}

/** The translated refusal from #2142, for material no amount of splitting can fit. */
function tooLongForModel(modelName: string): LocalInferenceError {
  const error: LocalInferenceError = new Error(
    `Material is too long for ${modelName} on this computer`
  );
  error.code = "CONTEXT_TOO_LARGE";
  error.messageKey = "models.errors.contextTooLargeGeneric";
  error.messageParams = { model: modelName };
  return error;
}

/**
 * One request on every route; parts-then-merge only when a local model refuses
 * a recording as too large for its window (#2142).
 */
async function runEnhancement(run: EnhancementRun): Promise<string> {
  let refusal: unknown;
  try {
    // The main-process preflight measures the prompt exactly, so a conservative
    // renderer estimate never replaces a request the model can serve.
    return await reasoningService.processText(
      run.noteContent,
      run.modelId,
      null,
      run.requestConfig
    );
  } catch (error) {
    // A reasoning model spent the whole budget thinking before writing a word
    // (#2008): one more try with room for its reasoning plus the notes, unless
    // the request already had that room.
    if (ranOutBeforeAnswer(error)) {
      if (run.isCancelled()) throw new Error("cancelled");
      return await reasoningService
        .processText(run.noteContent, run.modelId, null, {
          ...run.requestConfig,
          maxTokens: REASONING_MODEL_MIN_OUTPUT_TOKENS,
        })
        .catch((retryError) => {
          // A server that refuses the bigger cap, or a model still thinking at the
          // deadline, keeps this failure, whose advice still applies, with the
          // retry's details to copy; a key, quota or network problem shows as itself.
          const { code, technicalDetails } = (retryError ?? {}) as {
            code?: string;
            technicalDetails?: TechnicalErrorDetailsData;
          };
          const keepsAdvice =
            code === PROVIDER_ERROR_CODES.BAD_REQUEST ||
            code === PROVIDER_ERROR_CODES.PAYLOAD_TOO_LARGE ||
            code === PROVIDER_ERROR_CODES.TIMEOUT ||
            code === LLM_REQUEST_TIMEOUT_CODE;
          throw keepsAdvice ? Object.assign(error as Error, { technicalDetails }) : retryError;
        });
    }
    if (!isContextTooLarge(error)) throw error;
    refusal = error;
  }
  // Only a transcript is split: the action's intent is unknown here, and an
  // edit-style action applied to a condensed plain note would silently replace
  // the user's text with a digest of it.
  const material = run.options.material;
  if (!hasTranscript(material)) throw refusal;
  // Only a local model refuses as CONTEXT_TOO_LARGE, so the refusal identifies
  // the route however note formatting reached it (its own mode or cleanup's).
  const budget = await readLocalContextBudget(run.modelId);
  if (!budget) throw refusal;
  if (run.isCancelled()) throw new Error("cancelled");
  return runInParts(run, budget, material);
}

async function runInParts(
  run: EnhancementRun,
  budget: LocalContextBudget,
  material: NoteMaterial
): Promise<string> {
  const { transcript, meetingContext: context, notes: manualNotes } = material;
  // Only a diarised transcript carries "Label:" lines; a plain-text transcript
  // is one paragraph whose first colon is not a speaker.
  const hasSpeakerLabels = run.options.isMeetingNote === true;
  const mergeSystemPrompt = run.systemPrompt + MERGE_ADDENDUM;

  // The final pass carries the manual notes, the context and every part's notes
  // at once, so each part's allowance is its share of the room left there. Then
  // the merge fits by construction and a verbose model costs a clipped part,
  // not a round of consolidation.
  const allowanceFor = (sections: number): number => {
    const room =
      budget.maxContextTokens -
      estimateNoteTokens(manualNotes) -
      estimateNoteTokens(context) -
      estimateNoteTokens(mergeSystemPrompt) -
      NOTE_OUTPUT_MAX_TOKENS -
      CONTEXT_RESERVE_TOKENS -
      sections * PART_HEADING_TOKENS;
    return Math.min(NOTE_OUTPUT_MAX_TOKENS, Math.floor(room / sections));
  };

  // Parts are planned against the largest allowance so they stay small enough
  // for the exact tokenizer to accept them whatever share they end up with.
  const fixedTokens =
    estimateNoteTokens(partNotesPrompt(PART_NOTES_MAX_TOKENS / 2, hasSpeakerLabels)) +
    estimateNoteTokens(context) +
    PART_NOTES_MAX_TOKENS +
    CONTEXT_RESERVE_TOKENS;
  const chunkBudget = Math.min(
    MAX_PART_TOKENS,
    Math.floor((budget.maxContextTokens - fixedTokens) * CHUNK_FILL_FRACTION)
  );
  if (chunkBudget < MIN_CHUNK_BUDGET_TOKENS) throw tooLongForModel(budget.modelName);

  const chunks = planNoteChunks(transcript, chunkBudget, {
    preserveSpeakerLabels: hasSpeakerLabels,
  });
  if (chunks.length === 0) throw tooLongForModel(budget.modelName);
  const partMaxTokens = allowanceFor(chunks.length);
  if (partMaxTokens < MIN_PART_NOTES_TOKENS) throw tooLongForModel(budget.modelName);
  const total = chunks.length + 1;

  const summarisePart = async (
    text: string,
    heading: string,
    maxTokens: number,
    preserveSpeakerLabels = false,
    depth = 0
  ): Promise<string> => {
    if (run.isCancelled()) throw new Error("cancelled");
    const content = [context, `## ${heading}\n${text}`].filter(Boolean).join("\n\n");
    let notes: string;
    try {
      notes = await reasoningService.processText(content, run.modelId, null, {
        ...run.requestConfig,
        systemPrompt: partNotesPrompt(Math.floor(maxTokens / 2), hasSpeakerLabels),
        maxTokens,
        // Working notes are scaffolding: reasoning would spend the part's whole
        // output budget before a line of them is written.
        disableThinking: true,
        // A reply that fills its allowance is kept; the final pass is where a
        // clipped part costs the least.
        refuseClippedByWindow: false,
      });
    } catch (error) {
      // The exact tokenizer refused the prompt itself: halve the material and
      // share the allowance so the merge still fits.
      if (!isContextTooLarge(error) || depth >= MAX_SPLIT_DEPTH) throw error;
      const halves = splitChunkInHalf(text, { preserveSpeakerLabels });
      if (!halves) throw error;
      const halfTokens = Math.ceil(maxTokens / 2);
      const [first, second] = halves;
      const firstNotes = await summarisePart(
        first,
        heading,
        halfTokens,
        preserveSpeakerLabels,
        depth + 1
      );
      const secondNotes = await summarisePart(
        second,
        heading,
        halfTokens,
        preserveSpeakerLabels,
        depth + 1
      );
      return `${firstNotes}\n\n${secondNotes}`;
    }
    // A blank part would be merged as an empty section and its hour of the
    // meeting would vanish from the notes without a word.
    if (notes.trim().length === 0) throw emptyReplyError();
    return notes;
  };

  const partNotes: string[] = [];
  for (let index = 0; index < chunks.length; index += 1) {
    if (run.isCancelled()) throw new Error("cancelled");
    setNoteState(run.noteId, { progress: { step: index + 1, total } });
    partNotes.push(
      await summarisePart(
        chunks[index],
        `Meeting Transcript (part ${index + 1} of ${chunks.length})`,
        partMaxTokens,
        hasSpeakerLabels
      )
    );
  }

  let sections = partNotes;
  for (let round = 0; round <= MAX_REDUCE_ROUNDS; round += 1) {
    if (run.isCancelled()) throw new Error("cancelled");
    setNoteState(run.noteId, { progress: { step: total, total } });
    const mergeContent = [
      manualNotes,
      context,
      ...sections.map(
        (notes, index) => `## Notes from part ${index + 1} of ${sections.length}\n${notes}`
      ),
    ]
      .filter(Boolean)
      .join("\n\n");
    try {
      return await reasoningService.processText(mergeContent, run.modelId, null, {
        ...run.requestConfig,
        systemPrompt: mergeSystemPrompt,
        // There is no better route left once the note is in parts: a clipped
        // merge is saved as it was before #2155, not refused after minutes.
        refuseClippedByWindow: false,
      });
    } catch (error) {
      if (!isContextTooLarge(error)) throw error;
    }
    if (round === MAX_REDUCE_ROUNDS) break;
    // The exact tokenizer still found too many part-notes for one pass:
    // consolidate neighbouring parts and go again.
    const groups = planNoteChunks(sections.join("\n\n"), chunkBudget);
    const groupMaxTokens = allowanceFor(groups.length);
    const consolidated: string[] = [];
    for (let index = 0; index < groups.length; index += 1) {
      if (run.isCancelled()) throw new Error("cancelled");
      consolidated.push(
        await summarisePart(
          groups[index],
          `Working notes (part ${index + 1} of ${groups.length})`,
          groupMaxTokens
        )
      );
    }
    sections = consolidated;
  }
  throw tooLongForModel(budget.modelName);
}

export interface RunActionOptions {
  isCloudMode: boolean;
  modelId: string;
  isMeetingNote?: boolean;
  /** The transcript is plain text, with no speaker segments to label its lines (#2666). */
  hasPlainTranscript?: boolean;
  /** Opt-in so enhancement never renames a note the user has titled. */
  allowTitleGeneration?: boolean;
  /** People whose names in generated action-item owners become mention tags. */
  knownPeople?: MentionPerson[];
  /** Structured pieces of `noteContent`; only its transcript is ever split into parts. */
  material?: NoteMaterial;
  /** An action's input is the note's AI summary rather than its notes and transcript. */
  fromSummary?: boolean;
  /** This run's summary language ("auto" or a language code); unset follows the setting. */
  summaryLanguage?: string;
}

export interface RunActionLabels {
  noModel: string;
  noEndpoint: string;
  actionFailed: string;
}

/**
 * Start processing an action on a note. Runs in the background — survives
 * component unmounts and navigation so the user can switch notes mid-action.
 */
export function runBackgroundAction(
  noteId: number,
  noteContent: string,
  contentHash: string,
  action: ActionItem,
  options: RunActionOptions,
  labels: RunActionLabels
): void {
  if (processingFlags.get(noteId)) return;

  const settings = getSettings();
  const managed = getManagedScopeResolution("noteFormatting", settings.enterpriseSetupMode);
  if (managed.kind === "error") {
    pushErrorEvent({ noteId, message: managed.message, messageKey: managed.messageKey });
    return;
  }
  const modelId = managed.kind === "managed" ? managed.model : options.modelId;
  const isCloudMode = managed.kind === "manual" && options.isCloudMode;
  if (!modelId && !isCloudMode) {
    const blocked = settings.policyBlockedLocalScopes?.includes("noteFormatting");
    pushErrorEvent({
      noteId,
      message: labels.noModel,
      settingsTarget: "noteFormatting",
      ...(blocked
        ? {
            messageKey: localModelRefusal(usePolicyStore.getState(), "llm").messageKey,
          }
        : {}),
    });
    return;
  }

  const noteFormatting = selectResolvedNoteFormatting(settings);
  // A self-hosted config without a URL would fall through to a cloud provider.
  if (!isCloudMode && noteFormatting.mode === "self-hosted" && !noteFormatting.remoteUrl) {
    pushErrorEvent({
      noteId,
      message: labels.noEndpoint,
      settingsTarget: "noteFormatting",
    });
    return;
  }

  const runId = crypto.randomUUID();
  activeRuns.set(noteId, runId);
  const releaseRequests = trackRequest(runId);
  const sameOwner = captureInferenceOwner("noteFormatting");
  let accountChanged = false;
  const cancelWithNotice = (reason: "account" | "route"): void => {
    if (reason === "account") accountChanged = true;
    if (activeRuns.get(noteId) !== runId) return;
    cancelAction(noteId);
    if (reason === "account") {
      pushErrorEvent({
        noteId,
        message: "Your account changed, so this answer was stopped.",
        messageKey: "common.policyAccountChanged",
        notice: true,
      });
      return;
    }
    const nextManaged = getManagedScopeResolution(
      "noteFormatting",
      getSettings().enterpriseSetupMode
    );
    if (nextManaged.kind === "error") {
      pushErrorEvent({
        noteId,
        message: nextManaged.message,
        messageKey: nextManaged.messageKey,
        notice: true,
      });
      return;
    }
    pushErrorEvent({
      noteId,
      message: "Your account or workspace changed while this action was running.",
      messageKey: "common.policyAccountChanged",
      notice: true,
    });
  };
  const unsubscribeAuth = subscribeAccountBoundary(() => cancelWithNotice("account"));
  const unsubscribeOwner = subscribeInferenceRouteChange(() => {
    if (!sameOwner()) cancelWithNotice("route");
  }, "noteFormatting");
  const isCancelled = () => activeRuns.get(noteId) !== runId || !sameOwner();
  const ensureOwnerCurrent = async (): Promise<boolean> => {
    if (activeRuns.get(noteId) !== runId) return false;
    if (!sameOwner() && useEnterpriseIdentityStore.getState().status === "loading") {
      await waitForPendingEnterpriseIdentity();
    }
    if (activeRuns.get(noteId) !== runId) return false;
    if (!sameOwner()) {
      cancelWithNotice("route");
      return false;
    }
    return true;
  };
  processingFlags.set(noteId, true);
  setNoteState(noteId, { status: "processing", actionName: action.name, progress: null });

  (async () => {
    try {
      const writeGuard = await window.electronAPI.getNoteWriteGuard?.();
      if (!(await ensureOwnerCurrent())) return;
      // Only summary actions reach the runner; chat actions run in the note chat.
      const editsSummary = action.kind === "action";
      // A summary action with no summary yet writes a first one, like a template.
      const rewritesSummary = editsSummary && !!options.fromSummary;
      const outputLanguage = noteOutputLanguageInstruction(
        resolveNoteSummaryLanguage(options.summaryLanguage, settings.noteSummaryLanguage),
        settings.uiLanguage
      );
      const instructions = editsSummary
        ? compileSummaryActionPrompt(action, {
            fromSummary: !!options.fromSummary,
            isMeetingNote: options.isMeetingNote,
            hasPlainTranscript: options.hasPlainTranscript,
            outputLanguage,
          })
        : compileTemplatePrompt(action, {
            isMeetingNote: options.isMeetingNote,
            hasPlainTranscript: options.hasPlainTranscript,
            outputLanguage,
          });
      const providerOverrides = buildNoteFormattingOverrides(noteFormatting, isCloudMode);
      const systemPrompt = appendDictionarySuffix(
        instructions,
        // Any transcript is speech-to-text, which misspells names.
        options.isMeetingNote || options.hasPlainTranscript
          ? getLlmDictionaryWords(settings, { includeTriggers: false })
          : undefined,
        settings.uiLanguage
      );
      const requestConfig: ReasoningConfig = {
        systemPrompt,
        // A rewrite repeats a summary written under NOTE_OUTPUT_MAX_TOKENS, plus its edit.
        maxTokens: rewritesSummary ? 2 * NOTE_OUTPUT_MAX_TOKENS : NOTE_OUTPUT_MAX_TOKENS,
        temperature: 0.3,
        disableThinking: settings.noteFormattingDisableThinking,
        reasoningEffort: settings.noteFormattingReasoningEffort,
        // A local model that shrinks the reply to fit the prompt refuses a reply
        // that fills the shrunken allowance, so a recording is summarised in
        // parts rather than saved clipped. A plain note has no parts route, so
        // its clipped reply is saved as before. A rewrite sets it too, so a
        // local model shortens its allowance instead of refusing up front.
        // Other routes ignore the flag.
        refuseClippedByWindow: rewritesSummary || hasTranscript(options.material),
        // Rewriting an existing summary replaces all of it, so a clipped
        // rewrite would lose content: providers refuse it (OpenWhispr Cloud
        // refuses a truncated reply for every request).
        ...(rewritesSummary && { requireCompleteOutput: true }),
        requestId: runId,
        ...providerOverrides,
      };
      const enhanced = await runEnhancement({
        noteId,
        noteContent,
        modelId,
        systemPrompt,
        requestConfig,
        options,
        isCancelled,
      });

      // IPC-bridged providers relay whatever the model returned; a blank
      // result must not be saved as the enhanced note.
      if (!enhanced.trim()) {
        throw emptyReplyError();
      }
      // Only greetings or filler: say so rather than save that as the summary.
      if (isNothingToSummarizeReply(enhanced)) {
        throw nothingToSummarizeError();
      }

      if (!(await ensureOwnerCurrent())) return;

      let title: string | undefined;
      if (!editsSummary && options.allowTitleGeneration && getSettings().autoGenerateNoteTitle) {
        const generated = await generateNoteTitle(enhanced, modelId, {
          ...providerOverrides,
          requestId: runId,
        });
        if (generated) title = generated;
      }

      if (!(await ensureOwnerCurrent())) return;
      const before = await window.electronAPI.getNote(noteId);
      if (!(await ensureOwnerCurrent())) return;
      // The note was deleted while the action ran, so there is nothing to write to.
      if (!before) {
        processingFlags.set(noteId, false);
        clearNoteState(noteId);
        return;
      }

      const enhancedContent = options.knownPeople?.length
        ? tagActionItemOwners(enhanced, options.knownPeople)
        : enhanced;
      // A summary action keeps the template the summary was built from. Editing
      // a summary also keeps its material hash; writing one from the material
      // records that material, so later edits to it mark the summary stale.
      const updates: Record<string, string> = !editsSummary
        ? {
            enhanced_content: enhancedContent,
            enhancement_prompt: instructions,
            enhancement_template_id: action.client_id,
            enhanced_at_content_hash: contentHash,
          }
        : options.fromSummary
          ? { enhanced_content: enhancedContent }
          : { enhanced_content: enhancedContent, enhanced_at_content_hash: contentHash };
      if (title) updates.title = title;
      const result = await window.electronAPI.updateNote(
        noteId,
        updates,
        writeGuard ? { writeGuard: { ...writeGuard, allowTokenRotation: true } } : undefined
      );
      if (!result?.success) {
        if (isCancelled()) return;
        throw new Error(labels.actionFailed);
      }
      const previousSummary = before?.enhanced_content ?? null;
      // The DB write already succeeded, so offer Undo within the same account
      // even if a cancel landed concurrently, but never offer Account A's Undo
      // inside Account B.
      if (!accountChanged) {
        pushAppliedEvent({
          noteId,
          action,
          previous: {
            enhanced_content: previousSummary,
            enhancement_prompt: before?.enhancement_prompt ?? null,
            enhancement_template_id: before?.enhancement_template_id ?? null,
            enhanced_at_content_hash: before?.enhanced_at_content_hash ?? null,
            ...(title && before && { title: before.title }),
            // Undoing a first summary is a deliberate clear, so it syncs to every
            // device; a bare blank stays local and the summary would come back.
            ...(!previousSummary?.trim() && { clear_fields: ["enhanced_content"] }),
          },
        });
      }

      // Do not clobber a replacement run that already took over this note.
      if (activeRuns.get(noteId) === runId) {
        setNoteState(noteId, { status: "success", actionName: action.name, progress: null });
        const existingTimer = successTimers.get(noteId);
        if (existingTimer) clearTimeout(existingTimer);
        const timer = setTimeout(() => {
          processingFlags.set(noteId, false);
          clearNoteState(noteId);
          successTimers.delete(noteId);
        }, 600);
        successTimers.set(noteId, timer);
      }
    } catch (err) {
      if (isCancelled()) {
        if (activeRuns.get(noteId) === runId && !sameOwner()) cancelWithNotice("route");
        return;
      }
      processingFlags.set(noteId, false);
      clearNoteState(noteId);
      const message = err instanceof Error ? err.message : labels.actionFailed;
      const { messageKey, messageParams, notice, settingsTarget, technicalDetails } = (err ??
        {}) as {
        messageKey?: string;
        messageParams?: Record<string, string | number>;
        notice?: boolean;
        settingsTarget?: string;
        technicalDetails?: TechnicalErrorDetailsData;
      };
      // A retry that still thought past its budget, or was refused or timed out:
      // point at the setting that stops the thinking.
      const thinkingSpentOutput = ranOutBeforeAnswer(err);
      pushErrorEvent({
        noteId,
        message,
        messageKey: thinkingSpentOutput
          ? outputSpentThinkingKey(noteFormatting, modelId, settings.noteFormattingDisableThinking)
          : (messageKey && NOTE_ERROR_KEYS[messageKey]) || messageKey,
        messageParams,
        notice,
        settingsTarget: thinkingSpentOutput ? "noteFormatting" : settingsTarget,
        technicalDetails,
      });
    } finally {
      unsubscribeAuth();
      unsubscribeOwner();
      releaseRequests();
      if (activeRuns.get(noteId) === runId) {
        activeRuns.delete(noteId);
        if (processingFlags.get(noteId) && !successTimers.has(noteId)) {
          processingFlags.set(noteId, false);
          clearNoteState(noteId);
        }
      }
    }
  })();
}

/**
 * Aborts the run's request in flight: a local one would otherwise hold the one
 * local model slot for minutes, and a cloud one bill a reply nobody reads.
 */
export function cancelAction(noteId: number): void {
  const runId = activeRuns.get(noteId);
  if (runId) {
    cancelRequest(runId);
    void window.electronAPI?.cancelLocalReasoning?.(runId);
  }
  activeRuns.delete(noteId);
  processingFlags.set(noteId, false);
  const timer = successTimers.get(noteId);
  if (timer) {
    clearTimeout(timer);
    successTimers.delete(noteId);
  }
  clearNoteState(noteId);
}

export function consumeErrorEvents(): ActionErrorEvent[] {
  const { errorEvents } = useActionProcessingStore.getState();
  if (errorEvents.length === 0) return [];
  useActionProcessingStore.setState({ errorEvents: [] });
  return errorEvents;
}

export function consumeAppliedEvents(): ActionAppliedEvent[] {
  const { appliedEvents } = useActionProcessingStore.getState();
  if (appliedEvents.length === 0) return [];
  useActionProcessingStore.setState({ appliedEvents: [] });
  return appliedEvents;
}

export function selectNoteActionState(
  state: ActionProcessingStoreState,
  noteId: number | null
): NoteActionState {
  if (noteId == null) return IDLE_STATE;
  return state.noteStates[noteId] ?? IDLE_STATE;
}
