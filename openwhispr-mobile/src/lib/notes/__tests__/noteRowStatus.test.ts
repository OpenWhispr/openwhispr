import { NOTE_ROW_STATUS_BADGES, noteRowPreview, noteRowStatus } from '@/lib/notes/noteRowStatus';

type RowNote = Parameters<typeof noteRowStatus>[0];
const row = (overrides: Partial<RowNote> = {}): RowNote => ({
  transcriptionStatus: 'idle',
  conflictServerNote: null,
  pendingSync: 0,
  pushAttempts: 0,
  isPrivate: 0,
  summaryStatus: null,
  ...overrides,
});
const none = { pushRejected: false, awaitingConnection: false };

describe('noteRowStatus', () => {
  it('shows nothing on a note with nothing going on', () => {
    expect(noteRowStatus(row(), none)).toBeNull();
    expect(noteRowStatus(row({ transcriptionStatus: 'done' }), none)).toBeNull();
    expect(noteRowStatus(row({ pendingSync: 1 }), none)).toBeNull();
  });

  it.each([
    ['recording', 'recording'],
    ['transcribing', 'transcribing'],
    ['diarizing', 'transcribing'],
    ['failed', 'failed'],
  ])('a %s note shows %s', (transcriptionStatus, expected) => {
    expect(noteRowStatus(row({ transcriptionStatus }), none)).toBe(expected);
  });

  it('a failed meeting that uploads by itself is waiting, not failed', () => {
    expect(
      noteRowStatus(row({ transcriptionStatus: 'failed' }), { ...none, awaitingConnection: true }),
    ).toBe('waiting-for-connection');
    expect(
      noteRowStatus(row({ transcriptionStatus: 'done' }), { ...none, awaitingConnection: true }),
    ).toBeNull();
  });

  it('marks a parked conflict', () => {
    expect(noteRowStatus(row({ conflictServerNote: '{}' }), none)).toBe('conflict');
  });

  it('marks a note whose push failed and is still queued, or was refused', () => {
    expect(noteRowStatus(row({ pendingSync: 1, pushAttempts: 2 }), none)).toBe('not-synced');
    expect(noteRowStatus(row(), { ...none, pushRejected: true })).toBe('not-synced');
    // A count left on a note that has since gone up says nothing.
    expect(noteRowStatus(row({ pendingSync: 0, pushAttempts: 2 }), none)).toBeNull();
  });

  it('never calls a private note not synced', () => {
    expect(noteRowStatus(row({ isPrivate: 1, pendingSync: 1, pushAttempts: 2 }), none)).toBeNull();
    expect(noteRowStatus(row({ isPrivate: 1 }), { ...none, pushRejected: true })).toBeNull();
  });

  it.each(['pending', 'running'])('a done meeting whose summary is %s is summarizing', (status) => {
    expect(noteRowStatus(row({ transcriptionStatus: 'done', summaryStatus: status }), none)).toBe(
      'summarizing',
    );
  });

  it('a failed summary gets no row status: the note says so when opened', () => {
    expect(
      noteRowStatus(row({ transcriptionStatus: 'done', summaryStatus: 'failed' }), none),
    ).toBeNull();
  });

  it('puts the recording first, then what needs the user, then the summary', () => {
    const everything = {
      conflictServerNote: '{}',
      pendingSync: 1,
      pushAttempts: 1,
      summaryStatus: 'running',
    };
    expect(noteRowStatus(row({ ...everything, transcriptionStatus: 'transcribing' }), none)).toBe(
      'transcribing',
    );
    expect(noteRowStatus(row({ ...everything, transcriptionStatus: 'done' }), none)).toBe(
      'conflict',
    );
    expect(
      noteRowStatus(
        row({ ...everything, conflictServerNote: null, transcriptionStatus: 'done' }),
        none,
      ),
    ).toBe('not-synced');
  });

  it('has a label for every status', () => {
    expect(Object.values(NOTE_ROW_STATUS_BADGES).map((badge) => badge.label)).toEqual([
      'Recording',
      'Transcribing',
      'Waiting for connection',
      'Transcript failed',
      'Edited elsewhere',
      'Not synced',
      'Writing summary',
    ]);
  });
});

describe('noteRowPreview', () => {
  it("shows the note's own text on one line", () => {
    expect(noteRowPreview({ content: ' Buy\n\nmilk ' }, 'Transcript line')).toBe('Buy milk');
  });

  it('shows the first transcript line of a note with no text of its own', () => {
    expect(noteRowPreview({ content: '  ' }, 'So,  welcome\neveryone.')).toBe(
      'So, welcome everyone.',
    );
  });

  it('says so when there is neither', () => {
    expect(noteRowPreview({ content: '' }, undefined)).toBe('No additional text');
    expect(noteRowPreview({ content: '' }, '  ')).toBe('No additional text');
  });
});
