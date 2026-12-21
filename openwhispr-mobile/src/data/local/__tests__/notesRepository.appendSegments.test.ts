jest.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///app/documents/',
  deleteAsync: jest.fn().mockResolvedValue(undefined),
}));
import { eq } from 'drizzle-orm';
import { notes } from '@/db/schema';
import { createMemoryRepository, type TestDb } from './testDb';

const createMeeting = (db: TestDb) =>
  db
    .insert(notes)
    .values({ title: 'Meeting', content: '', noteType: 'meeting', pendingSync: 0 })
    .returning()
    .get();

const segment = (text: string, sortOrder: number) => ({
  noteId: 0,
  text,
  startMs: sortOrder * 1000,
  endMs: sortOrder * 1000 + 500,
  speakerLabel: null,
  sortOrder,
});

const notePendingSync = (db: TestDb, noteId: number): number | undefined =>
  db.select({ pendingSync: notes.pendingSync }).from(notes).where(eq(notes.id, noteId)).get()
    ?.pendingSync;

describe('LocalNotesRepository.appendSegments', () => {
  it('appends without replacing earlier segments', () => {
    const { repo, db } = createMemoryRepository();
    const note = createMeeting(db);

    repo.appendSegments(note.id, [segment('First.', 0)]);
    repo.appendSegments(note.id, [segment('Second.', 1)]);

    const rows = repo.getSegments(note.id);
    expect(rows.map((row) => row.text)).toEqual(['First.', 'Second.']);
    expect(rows.every((row) => row.pendingSync === 0)).toBe(true);
  });

  it('keeps the note out of the push queue and the rows clean until the meeting ends', () => {
    const { repo, db } = createMemoryRepository();
    const note = createMeeting(db);

    repo.appendSegments(note.id, [segment('First.', 0)]);

    expect(notePendingSync(db, note.id)).toBe(0);
    expect(repo.getPendingNotes().map((pending) => pending.id)).not.toContain(note.id);
    expect(repo.hasDirtyTranscript(note.id)).toBe(false);
  });

  it('becomes syncable once a later replaceSegments writes the final list', () => {
    const { repo, db } = createMemoryRepository();
    const note = createMeeting(db);
    repo.appendSegments(note.id, [segment('Live one.', 0), segment('Live two.', 1)]);

    repo.replaceSegments(note.id, [segment('Final.', 0)]);

    expect(repo.getSegments(note.id).map((row) => row.text)).toEqual(['Final.']);
    expect(notePendingSync(db, note.id)).toBe(1);
    expect(repo.getPendingNotes().map((pending) => pending.id)).toContain(note.id);
    expect(repo.hasDirtyTranscript(note.id)).toBe(true);
  });
});

describe('segment writes in batches', () => {
  // More than two full statements of 200, with a remainder.
  const many = Array.from({ length: 450 }, (_, index) => segment(`Line ${index}.`, index));

  it('replaceSegments stores every line of a long transcript in order', () => {
    const { repo, db } = createMemoryRepository();
    const note = createMeeting(db);
    repo.replaceSegments(note.id, [segment('Old.', 0)]);

    repo.replaceSegments(note.id, many);

    const rows = repo.getSegments(note.id);
    expect(rows.map((row) => row.text)).toEqual(many.map((row) => row.text));
    expect(rows.every((row) => row.noteId === note.id && row.pendingSync === 1)).toBe(true);
    expect(rows[449]).toMatchObject({ startMs: 449_000, endMs: 449_500, sortOrder: 449 });
  });

  it('appendSegments stores every line of a long batch after the earlier ones', () => {
    const { repo, db } = createMemoryRepository();
    const note = createMeeting(db);
    repo.appendSegments(note.id, [segment('First.', 0)]);

    repo.appendSegments(
      note.id,
      many.map((row) => ({ ...row, sortOrder: row.sortOrder + 1 })),
    );

    const rows = repo.getSegments(note.id);
    expect(rows).toHaveLength(451);
    expect(rows[0].text).toBe('First.');
    expect(rows[450].text).toBe('Line 449.');
    expect(rows.every((row) => row.pendingSync === 0)).toBe(true);
  });

  it('replaceSegments stores nothing, and keeps the old lines, when one line cannot be stored', () => {
    const { repo, db } = createMemoryRepository();
    const note = createMeeting(db);
    repo.replaceSegments(note.id, [segment('Kept.', 0)]);
    const broken = [...many];
    broken[420] = { ...broken[420], text: null as unknown as string };

    expect(() => repo.replaceSegments(note.id, broken)).toThrow();

    expect(repo.getSegments(note.id).map((row) => row.text)).toEqual(['Kept.']);
  });

  it('applyRemoteTranscript stores every line of a long pulled transcript', () => {
    const { repo, db } = createMemoryRepository();
    const note = createMeeting(db);
    const raw = JSON.stringify(
      many.map((row, index) => ({ text: row.text, source: 'mic', timestamp: 1000 + index })),
    );

    repo.applyRemoteTranscript(note.id, raw);

    expect(repo.getSegments(note.id).map((row) => row.text)).toEqual(many.map((row) => row.text));
  });
});
