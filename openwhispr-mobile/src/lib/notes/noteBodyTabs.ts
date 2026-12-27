export type NoteBodyView = 'enhanced' | 'transcript' | 'notes';

export interface NoteBodyTabInput {
  isUpload: boolean;
  usesSegmentTranscript: boolean;
  /** The transcript is still being made or failed, so its tab shows that status. */
  transcriptPending: boolean;
  /** An upload from before desktop stored its text as the transcript: its body is that text. */
  contentIsTranscript: boolean;
  hasEnhanced: boolean;
  /** No summary yet, but one is being written or failed, so its tab shows that status. */
  summaryPending?: boolean;
}

const NOTE_BODY_TAB_LABELS: Record<NoteBodyView, string> = {
  enhanced: 'Enhanced',
  transcript: 'Transcript',
  notes: 'My notes',
};

/**
 * Once notes are generated the transcript moves to ⋯ → View Transcript. A transcript status and
 * an upload's transcript have nowhere else to go, so they keep their tab.
 */
export function getNoteBodyTabs({
  isUpload,
  usesSegmentTranscript,
  transcriptPending,
  contentIsTranscript,
  hasEnhanced,
  summaryPending = false,
}: NoteBodyTabInput): NoteBodyView[] {
  const tabs: NoteBodyView[] = [];
  if (hasEnhanced || summaryPending) tabs.push('enhanced');
  // A summary status doesn't hide the transcript: there is nothing yet to read in its place.
  const showTranscript = transcriptPending || (usesSegmentTranscript && (!hasEnhanced || isUpload));
  if (showTranscript) tabs.push('transcript');
  // A legacy upload's body duplicates its transcript, so it shows only when there is no other.
  if (!(contentIsTranscript && showTranscript)) tabs.push('notes');
  return tabs;
}

/** An upload without segments shows its transcript as editable text under the Transcript name. */
export function getNoteBodyTabLabel(
  tab: NoteBodyView,
  { contentIsTranscript }: Pick<NoteBodyTabInput, 'contentIsTranscript'>,
): string {
  return tab === 'notes' && contentIsTranscript ? 'Transcript' : NOTE_BODY_TAB_LABELS[tab];
}

/**
 * The view to show for the user's last pick. A pick whose tab disappeared (Transcript once notes
 * are generated) lands on the first tab; My notes stays while it exists, so typing is never
 * interrupted.
 */
export function resolveNoteBodyView(
  requested: NoteBodyView,
  input: NoteBodyTabInput,
): NoteBodyView {
  const tabs = getNoteBodyTabs(input);
  return tabs.includes(requested) ? requested : tabs[0];
}

/**
 * The pick a note opens with. Audio notes ask for the transcript even before their segments
 * exist, so the view follows the transcript and then the generated notes as they arrive.
 */
export function defaultNoteBodyView({
  isAudioTranscript,
  hasEnhanced,
}: {
  isAudioTranscript: boolean;
  hasEnhanced: boolean;
}): NoteBodyView {
  if (hasEnhanced) return 'enhanced';
  return isAudioTranscript ? 'transcript' : 'notes';
}
