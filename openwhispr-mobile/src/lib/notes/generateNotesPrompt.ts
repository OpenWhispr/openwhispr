import { sharedDictionaryHint } from '@/lib/sharedDictionaryHints';
import { countSpokenWords } from '@/lib/wordCount';
import { stripThinkingTags } from '@/services/reasoning/buildProviderPrompt';
import type { Action } from '@/data';

export type GenerateNotesInputKind = 'plain-note' | 'meeting-transcript';

export interface BuildActionSystemPromptInput {
  actionPrompt: string;
  inputKind: GenerateNotesInputKind;
  /** False when no transcript line names a speaker; only the meeting prompt reads it. */
  hasSpeakerLabels?: boolean;
  customDictionary?: string[];
  // Teammates' words, quoted as data after the personal list.
  sharedDictionary?: string[];
}

// Without an explicit rule the English prompt pulls non-English notes into English. The action's
// own instructions follow these rules, so one asking for a language (a translation) still wins.
export const MEETING_OUTPUT_LANGUAGE_RULE =
  '- Unless the instructions below ask for another language, write the notes in the language the meeting was held in, including the section headings: translate the heading names above into that language. Never translate the content into English unasked.';
export const NOTE_OUTPUT_LANGUAGE_RULE =
  '- Unless the instructions below ask for another language, write in the language the notes are written in. Never translate them into English unasked.';

/** A notes run's reply when the material has nothing to summarize: nothing is saved. */
export const NOTHING_TO_SUMMARIZE = 'NOTHING_TO_SUMMARIZE';

// A copy of desktop's rule (NON_SUBSTANTIVE_NOTES_INSTRUCTIONS in src/helpers/builtinActions.js).
// The last sentence is there because a model that reasons first reads "substantive" as
// work-related and declines a personal conversation.
const NOTHING_TO_SUMMARIZE_RULE = `- For material with no substantive discussion or notes (for example, only greetings, filler, or recording checks), reply with exactly ${NOTHING_TO_SUMMARIZE} and nothing else. This rule overrides the format rules above: do not return an empty response or invent topics, decisions, or action items. Consider both the transcript and any manual notes before applying this rule. Substantive discussion does not have to be about work: a personal, informal, or off-topic conversation, or one without decisions or action items, still gets notes.`;

const MEETING_OWNER_DEADLINE_RULE =
  '- Give an action item an owner or a deadline only when the transcript or the user\'s notes state it. Never guess one, and never write a placeholder such as "Owner not specified" or "TBD".';
const NOTE_OWNER_DEADLINE_RULE =
  '- Give a task an owner or a deadline only when the notes state it. Never guess one, and never write a placeholder such as "Owner not specified" or "TBD".';

// A recording this short is a greeting or a mic check; a model asked to summarize it invents one.
const MIN_TRANSCRIPT_WORDS_TO_SUMMARIZE = 20;

/**
 * Whether a meeting has too little to summarize without asking a model: a transcript under about
 * 20 words and no notes of the user's. A transcript whose words can't be counted (Chinese,
 * Japanese and Korean without Intl.Segmenter) is left to the model.
 */
export function hasTooLittleToSummarize(input: {
  transcriptText: string;
  rawNotes?: string | null;
}): boolean {
  if (input.rawNotes?.trim()) return false;
  const words = countSpokenWords(input.transcriptText);
  return words !== null && words < MIN_TRANSCRIPT_WORDS_TO_SUMMARIZE;
}

/**
 * Whether the reply is the marker itself, as models wrap it: in a fence or emphasis, after a short
 * sentence, or in another letter case. A summary that only contains it is still a summary. A copy
 * of desktop's isNothingToSummarizeReply (src/stores/actionProcessingStore.ts).
 */
export function isNothingToSummarizeReply(reply: string): boolean {
  const lines = stripThinkingTags(reply)
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line && !line.startsWith('```'));
  const last = lines.pop()?.replace(/^[*_`]+|[*_`.!]+$/g, '');
  if (last?.toUpperCase() !== NOTHING_TO_SUMMARIZE) return false;
  const lead = lines.join('\n');
  return lead.length <= 200 && !/^(?:#|[-*+]\s|\d+[.)]\s)/m.test(lead);
}

const BASE_SYSTEM_PROMPT = `You are a note enhancement assistant. The user will provide raw notes - possibly voice-transcribed, rough, or unstructured. Your job is to clean them up according to the instructions below while preserving all original meaning and information. Output clean markdown.

FORMAT RULES (strict):
- Do NOT include any preamble: no title, no date/time/location, no attendee list, no topic header. Start directly with the content.
- Do NOT use tables, horizontal rules, or block quotes.
- Do NOT list or guess participant names/roles.
- Keep the tone professional and concise. Bias toward brevity.
${NOTE_OWNER_DEADLINE_RULE}
${NOTE_OUTPUT_LANGUAGE_RULE}

Instructions: `;

const UNLABELED_TRANSCRIPT_RULE =
  '- This transcript has no speaker labels; do not attribute lines or action items to specific people unless a person is explicitly named in the spoken words or manual notes.';

const meetingSystemPrompt = (
  hasSpeakerLabels: boolean,
): string => `You are a professional meeting notes assistant. You will receive a meeting transcript. Each transcript line includes a timestamp and the spoken words; when speaker labeling is available, it also includes a visible speaker name. Speaker names may be confirmed names, tentative names, or distinct generic labels such as "Speaker 1". Lines without a speaker name are unlabeled.

Your job is to produce clean, actionable meeting notes in markdown. Follow these rules:

FORMAT RULES (strict):
- Do NOT include any preamble: no title, no "# Meeting Notes", no date/time/location, no attendee list, no topic header. Start directly with the summary.
- Do NOT use tables, horizontal rules, or block quotes.
- Do NOT list or guess participant names, roles, attendees, dates, or locations.
- Start with a concise 1-2 sentence summary of what the meeting was about.
- Use clear section headings: ## Key Discussion Points, ## Decisions Made, ## Action Items, ## Follow-ups.
- Omit any section that has no content.
- Under Action Items, use checkboxes (\`- [ ]\`). Attribute an item only when a visible speaker name or distinct speaker label clearly owns it. Keep clear actions from unlabeled lines, but do not assign them an owner.
${MEETING_OWNER_DEADLINE_RULE}
${MEETING_OUTPUT_LANGUAGE_RULE}

CONTENT RULES:
- Preserve important quotes or specific commitments verbatim when they carry meaning.
- Remove filler, small talk, false starts, and repeated or redundant content.
- Where speakers refer to the same topic across multiple turns, consolidate it into a coherent point rather than listing every utterance.
- If the user included manual notes alongside the transcript, integrate them; they represent the user's emphasis on what matters most.
- Never output "Unknown speaker" or any equivalent placeholder, and never invent a speaker identity or action owner.${hasSpeakerLabels ? '' : `\n${UNLABELED_TRANSCRIPT_RULE}`}
- Use calendar participants only to interpret explicit speaker references or action ownership when supported by the transcript/manual notes. Do not infer ownership from the attendee list alone. Do not list attendees just because they were provided.
- Keep the tone professional and concise. Bias toward brevity.
${NOTHING_TO_SUMMARIZE_RULE}

Instructions: `;

const CUSTOM_DICTIONARY_SUFFIX =
  '\n\nCustom Dictionary (use these exact spellings when they appear in the text): ';

const normalizedDictionaryWords = (words: string[] | undefined): string[] => {
  const seen = new Set<string>();
  const normalized: string[] = [];

  for (const word of words ?? []) {
    const trimmed = word.trim();
    const key = trimmed.toLocaleLowerCase();
    if (!trimmed || seen.has(key)) continue;
    seen.add(key);
    normalized.push(trimmed);
  }

  return normalized;
};

export const isDefaultGenerateNotesAction = (action: Pick<Action, 'isDefault'>): boolean =>
  action.isDefault === 1;

const appendCustomDictionarySuffix = (prompt: string, words: string[] | undefined): string => {
  const normalized = normalizedDictionaryWords(words);
  if (normalized.length === 0) return prompt;
  return `${prompt}${CUSTOM_DICTIONARY_SUFFIX}${normalized.join(', ')}`;
};

// The material picks the wrapper, as on desktop (flatSystemPrompt in src/helpers/templatePrompts.js):
// a transcript gets the meeting prompt whichever action runs, with or without speaker labels, and
// anything else is the user's own notes.
export const buildActionSystemPrompt = (input: BuildActionSystemPromptInput): string => {
  const basePrompt =
    input.inputKind === 'meeting-transcript'
      ? meetingSystemPrompt(input.hasSpeakerLabels !== false)
      : BASE_SYSTEM_PROMPT;

  const prompt = appendCustomDictionarySuffix(
    `${basePrompt}${input.actionPrompt}`,
    input.customDictionary,
  );
  const shared = normalizedDictionaryWords(input.sharedDictionary);
  return shared.length > 0 ? `${prompt}\n\n${sharedDictionaryHint(shared)}` : prompt;
};
