jest.mock('expo-file-system/legacy', () => ({
  documentDirectory: 'file:///app/documents/',
  deleteAsync: jest.fn().mockResolvedValue(undefined),
}));
import { eq, sql } from 'drizzle-orm';
import { notes, spaces, transcriptSegments } from '@/db/schema';
import { randomUUID } from '@/lib/uuid';
import type { RemoteNote } from '@/data/types';
import type { LocalNotesRepository } from '../notesRepository';
import { createMemoryRepository, type TestDb } from './testDb';

const createNote = (db: TestDb, values: Partial<typeof notes.$inferInsert> = {}) =>
  db
    .insert(notes)
    .values({ title: 'Meeting', content: '', noteType: 'meeting', pendingSync: 0, ...values })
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

const found = (repo: LocalNotesRepository, query: string, folderId?: number): number[] =>
  repo.searchNotes(query, folderId).map((result) => result.note.id);

const indexedText = (db: TestDb, noteId: number): string | undefined =>
  db.get<{ transcript_text: string } | undefined>(
    sql`SELECT transcript_text FROM notes_fts WHERE rowid = ${noteId}`,
  )?.transcript_text;

const indexedCount = (db: TestDb): number =>
  db.get<{ rows: number }>(sql`SELECT count(*) AS rows FROM notes_fts`).rows;

const remoteNote = (over: Partial<RemoteNote> = {}): RemoteNote => ({
  id: 'srv-1',
  client_note_id: 'client-1',
  title: 'Sync Meeting',
  content: '',
  enhanced_content: null,
  enhancement_prompt: null,
  note_type: 'meeting',
  source_file: null,
  audio_duration_seconds: null,
  folder_id: null,
  participants: null,
  calendar_event_id: null,
  transcript: null,
  deleted_at: null,
  updated_at: '2026-07-09T10:00:00.000Z',
  ...over,
});
const noFolder = (): number | null => null;
const remoteTranscript = (...lines: string[]): string =>
  JSON.stringify(lines.map((text, i) => ({ text, source: 'system', timestamp: 1000 * (i + 1) })));

describe('LocalNotesRepository.searchNotes', () => {
  it('finds a note by its title, text, AI summary or transcript', () => {
    const { repo, db } = createMemoryRepository();
    const byTitle = createNote(db, { title: 'Quarterly kumquat review' });
    const byContent = createNote(db, { content: 'Bring the kumquat figures.' });
    const bySummary = createNote(db, { enhancedContent: '## Decisions\n- Ship kumquat pricing' });
    const byTranscript = createNote(db);
    repo.replaceSegments(byTranscript.id, [segment('We should talk about kumquats.', 0)]);
    createNote(db, { title: 'Unrelated', content: 'Nothing here.' });

    expect(found(repo, 'kumquat').sort()).toEqual(
      [byTitle.id, byContent.id, bySummary.id, byTranscript.id].sort(),
    );
  });

  it('matches part of a word and ignores ASCII case, as title search always has', () => {
    const { repo, db } = createMemoryRepository();
    const note = createNote(db);
    repo.replaceSegments(note.id, [segment('The JavaScript rewrite slipped.', 0)]);

    expect(found(repo, 'script')).toEqual([note.id]);
    expect(found(repo, 'JAVASCRIPT REWRITE')).toEqual([note.id]);
    expect(found(repo, 'rewrite javascript')).toEqual([]);
  });

  it('finds a transcript match shorter than the index can serve, and one in CJK text', () => {
    const { repo, db } = createMemoryRepository();
    const note = createNote(db);
    repo.replaceSegments(note.id, [segment('Ask QA first.', 0), segment('会议纪要已经发出', 1)]);

    expect(found(repo, 'QA')).toEqual([note.id]);
    expect(found(repo, '会议')).toEqual([note.id]);
    expect(found(repo, '纪要已')).toEqual([note.id]);
  });

  it('returns the part of the transcript around the match, and none for other matches', () => {
    const { repo, db } = createMemoryRepository();
    const note = createNote(db, { title: 'Budget sync' });
    const filler = 'Nothing of note was said in this stretch of the call. '.repeat(8);
    repo.replaceSegments(note.id, [
      segment(filler, 0),
      segment('Then Priya raised the Zanzibar contract.', 1),
      segment(filler, 2),
    ]);

    const [byTranscript] = repo.searchNotes('zanzibar');
    expect(byTranscript.transcriptExcerpt).toContain('Priya raised the Zanzibar contract');
    expect(byTranscript.transcriptExcerpt!.length).toBeLessThanOrEqual(200);

    const [byTitle] = repo.searchNotes('budget');
    expect(byTitle.note.id).toBe(note.id);
    expect(byTitle.transcriptExcerpt).toBeNull();
  });

  it('does not match across two transcript lines', () => {
    const { repo, db } = createMemoryRepository();
    const note = createNote(db);
    repo.replaceSegments(note.id, [segment('See you', 0), segment('tomorrow then.', 1)]);

    expect(found(repo, 'you tomorrow')).toEqual([]);
    expect(found(repo, 'tomorrow then')).toEqual([note.id]);
  });

  it.each(['"', '*', '%', '_', '\\', 'NOT', 'a OR b', '(', "'", 'title:x', '-', '^x'])(
    'treats %p as plain text: no error, and no match unless a note holds it',
    (query) => {
      const { repo, db } = createMemoryRepository();
      const plain = createNote(db, { title: 'Plain', content: 'Just words here.' });
      repo.replaceSegments(plain.id, [segment('More words, plain ones.', 0)]);

      expect(found(repo, query)).toEqual([]);

      const holder = createNote(db);
      repo.replaceSegments(holder.id, [segment(`Before ${query} after.`, 0)]);
      expect(found(repo, query)).toEqual([holder.id]);
      expect(repo.searchNotes(query)[0].transcriptExcerpt).toContain(query);
    },
  );

  it('treats % and _ as plain text in titles and text too', () => {
    const { repo, db } = createMemoryRepository();
    createNote(db, { title: 'Plain', content: 'Just words.' });
    const percent = createNote(db, { title: 'Up 50% this year' });
    const underscore = createNote(db, { content: 'Rename snake_case fields.' });

    expect(found(repo, '50%')).toEqual([percent.id]);
    expect(found(repo, 'e_c')).toEqual([underscore.id]);
    expect(found(repo, '%')).toEqual([percent.id]);
  });
});

describe('LocalNotesRepository.searchNotes scoping', () => {
  it('leaves out deleted notes, whichever way they were deleted', () => {
    const { repo, db } = createMemoryRepository();
    const folder = repo.createFolder('Clients');
    const softDeleted = createNote(db);
    const hardDeleted = createNote(db);
    const inDeletedFolder = createNote(db, { folderId: folder.id });
    for (const note of [softDeleted, hardDeleted, inDeletedFolder]) {
      repo.replaceSegments(note.id, [segment('The pangolin account renewed.', 0)]);
    }

    repo.deleteNote(softDeleted.id);
    repo.hardDeleteNote(hardDeleted.id);
    repo.deleteFolderCascade(folder.id);

    expect(found(repo, 'pangolin')).toEqual([]);
    expect(indexedText(db, softDeleted.id)).toBeUndefined();
    expect(indexedText(db, hardDeleted.id)).toBeUndefined();
  });

  it('finds a note again when its folder delete is refused', () => {
    const { repo, db } = createMemoryRepository();
    const folder = repo.createFolder('Clients');
    const note = createNote(db, { folderId: folder.id });
    repo.replaceSegments(note.id, [segment('The pangolin account renewed.', 0)]);

    repo.deleteFolderCascade(folder.id);
    repo.revertFolderDelete(folder.id);

    expect(found(repo, 'pangolin')).toEqual([note.id]);
  });

  it('keeps a folder search to that folder for transcript matches too', () => {
    const { repo, db } = createMemoryRepository();
    const folder = repo.createFolder('Clients');
    const inside = createNote(db, { folderId: folder.id });
    const outside = createNote(db);
    for (const note of [inside, outside]) {
      repo.replaceSegments(note.id, [segment('The pangolin account renewed.', 0)]);
    }

    expect(found(repo, 'pangolin', folder.id)).toEqual([inside.id]);
    expect(found(repo, 'pangolin').sort()).toEqual([inside.id, outside.id].sort());
  });

  it('follows a note moved to another space or made private', () => {
    const { repo, db } = createMemoryRepository();
    const team = db
      .insert(spaces)
      .values({ clientSpaceId: randomUUID(), cloudSpaceId: 'cloud-1', kind: 'team', name: 'Eng' })
      .returning()
      .get();
    const folder = repo.createFolder('Clients');
    const note = createNote(db, { folderId: folder.id });
    repo.replaceSegments(note.id, [segment('The pangolin account renewed.', 0)]);

    repo.setNotePrivacy(note.id, true);
    expect(found(repo, 'pangolin', folder.id)).toEqual([note.id]);

    repo.moveNoteToSpace(note.id, team.id);
    expect(found(repo, 'pangolin', folder.id)).toEqual([]);
    expect(found(repo, 'pangolin')).toEqual([note.id]);
  });

  it('shows nothing of one account to the next after the sign-out wipe', () => {
    const { repo, db } = createMemoryRepository();
    const note = createNote(db);
    repo.replaceSegments(note.id, [segment('The pangolin account renewed.', 0)]);

    repo.wipeAllSyncableData();

    expect(indexedCount(db)).toBe(0);
    const next = createNote(db, { title: 'Next account' });
    repo.replaceSegments(next.id, [segment('A different meeting.', 0)]);
    expect(found(repo, 'pangolin')).toEqual([]);
    expect(repo.searchNotes('different')[0].transcriptExcerpt).toBe('A different meeting.');
  });
});

describe('transcript search index upkeep', () => {
  it('replaceSegments replaces what a note is found by', () => {
    const { repo, db } = createMemoryRepository();
    const note = createNote(db);
    repo.replaceSegments(note.id, [segment('First draft mentions aardvarks.', 0)]);
    repo.replaceSegments(note.id, [segment('Final says wombats.', 0)]);

    expect(found(repo, 'aardvark')).toEqual([]);
    expect(found(repo, 'wombat')).toEqual([note.id]);
    expect(indexedCount(db)).toBe(1);
  });

  it('replaceSegments with no lines leaves nothing to find', () => {
    const { repo, db } = createMemoryRepository();
    const note = createNote(db);
    repo.replaceSegments(note.id, [segment('Mentions aardvarks.', 0)]);
    repo.replaceSegments(note.id, []);

    expect(found(repo, 'aardvark')).toEqual([]);
    expect(indexedCount(db)).toBe(0);
  });

  it('live lines are indexed once the meeting ends, not on each append', () => {
    const { repo, db } = createMemoryRepository();
    const note = createNote(db);
    repo.replaceSegments(note.id, [segment('An earlier recording about zebras.', 0)]);

    repo.appendSegments(note.id, [segment('Second line about wombats.', 1)]);
    repo.appendSegments(note.id, [segment('First line about aardvarks.', 0)]);

    expect(found(repo, 'zebra')).toEqual([]);
    expect(found(repo, 'wombat')).toEqual([]);

    expect(repo.indexTranscriptsForSearch(10)).toBe(1);

    expect(found(repo, 'aardvark')).toEqual([note.id]);
    expect(found(repo, 'wombat')).toEqual([note.id]);
  });

  it('applyRemoteTranscript indexes a pulled transcript and replaces the local one', () => {
    const { repo, db } = createMemoryRepository();
    const note = createNote(db);
    repo.replaceSegments(note.id, [segment('Local line about aardvarks.', 0)]);

    repo.applyRemoteTranscript(note.id, remoteTranscript('Remote line about wombats.'));

    expect(found(repo, 'aardvark')).toEqual([]);
    expect(found(repo, 'wombat')).toEqual([note.id]);
  });

  it('applyRemoteTranscript keeps the index when the transcript does not parse', () => {
    const { repo, db } = createMemoryRepository();
    const note = createNote(db);
    repo.replaceSegments(note.id, [segment('Local line about aardvarks.', 0)]);

    repo.applyRemoteTranscript(note.id, 'not json');

    expect(found(repo, 'aardvark')).toEqual([note.id]);
  });

  it('a pulled note is found by its transcript, an updated one by its new transcript only', () => {
    const { repo } = createMemoryRepository();
    repo.applyRemoteNote(
      remoteNote({ transcript: remoteTranscript('We agreed on the aardvark plan.') }),
      noFolder,
    );
    const local = repo.getNoteForRemote({ id: 'srv-1', client_note_id: 'client-1' })!;
    expect(found(repo, 'aardvark')).toEqual([local.id]);

    repo.applyRemoteNote(
      remoteNote({
        transcript: remoteTranscript('We agreed on the wombat plan.'),
        updated_at: '2026-07-09T11:00:00.000Z',
      }),
      noFolder,
    );
    expect(found(repo, 'aardvark')).toEqual([]);
    expect(found(repo, 'wombat')).toEqual([local.id]);
  });

  it('a note deleted on another device leaves the index with the pull', () => {
    const { repo, db } = createMemoryRepository();
    repo.applyRemoteNote(
      remoteNote({ transcript: remoteTranscript('We agreed on the aardvark plan.') }),
      noFolder,
    );
    repo.applyRemoteNote(
      remoteNote({
        deleted_at: '2026-07-09T12:00:00.000Z',
        updated_at: '2026-07-09T12:00:00.000Z',
      }),
      noFolder,
    );

    expect(found(repo, 'aardvark')).toEqual([]);
    expect(indexedCount(db)).toBe(0);
  });

  it('choosing the server copy of a conflicted note indexes its transcript', () => {
    const { repo, db } = createMemoryRepository();
    const note = createNote(db, { remoteId: 'srv-1', clientNoteId: 'client-1', pendingSync: 1 });
    repo.replaceSegments(note.id, [segment('Local line about aardvarks.', 0)]);
    repo.parkNoteConflict(
      note.id,
      remoteNote({ transcript: remoteTranscript('Server line about wombats.') }),
    );

    repo.resolveConflictUseServer(note.id);

    expect(found(repo, 'aardvark')).toEqual([]);
    expect(found(repo, 'wombat')).toEqual([note.id]);
  });

  it('title, text and summary edits are found at once, with no index row needed', () => {
    const { repo, db } = createMemoryRepository();
    const note = createNote(db, { title: 'Old title', noteType: 'personal' });

    repo.updateNote(note.id, { title: 'Aardvark', content: 'About wombats.' });
    repo.updateNote(note.id, { enhancedContent: 'Summary of ocelots.' });

    expect(found(repo, 'old title')).toEqual([]);
    for (const query of ['aardvark', 'wombat', 'ocelot']) {
      expect(found(repo, query)).toEqual([note.id]);
    }
    expect(indexedCount(db)).toBe(0);
  });

  it('a speaker merge keeps the transcript findable', () => {
    const { repo, db } = createMemoryRepository();
    const note = createNote(db);
    repo.replaceSegments(note.id, [
      { ...segment('Aardvarks first.', 0), speakerLabel: 'speaker_0' },
      { ...segment('Wombats second.', 1), speakerLabel: 'speaker_1' },
    ]);
    repo.upsertSpeakers(note.id, [
      { noteId: note.id, speakerLabel: 'speaker_0', displayName: 'Ana' },
      { noteId: note.id, speakerLabel: 'speaker_1', displayName: 'Ben' },
    ]);
    const [ana, ben] = repo.getSpeakers(note.id);

    repo.mergeSpeakers(note.id, ben.id, ana.id, {});

    expect(found(repo, 'wombats second')).toEqual([note.id]);
    expect(indexedText(db, note.id)).toBe('Aardvarks first.\nWombats second.');
  });
});

describe('LocalNotesRepository.indexTranscriptsForSearch', () => {
  // Transcripts saved by a build without the index: rows written around the repository.
  const seedUnindexed = (db: TestDb, count: number): number[] =>
    Array.from({ length: count }, (_, i) => {
      const note = createNote(db, { title: `Meeting ${i}` });
      db.insert(transcriptSegments)
        .values([
          { ...segment(`Second line of meeting ${i}.`, 1), noteId: note.id },
          { ...segment(`Legacy quokka line ${i}.`, 0), noteId: note.id },
        ])
        .run();
      return note.id;
    });

  it('indexes a batch at a time and reports when none are left', () => {
    const { repo, db } = createMemoryRepository();
    const ids = seedUnindexed(db, 5);
    expect(found(repo, 'quokka')).toEqual([]);

    expect(repo.indexTranscriptsForSearch(2)).toBe(2);
    expect(indexedCount(db)).toBe(2);
    expect(repo.indexTranscriptsForSearch(2)).toBe(2);
    expect(repo.indexTranscriptsForSearch(2)).toBe(1);
    expect(repo.indexTranscriptsForSearch(2)).toBe(0);

    expect(found(repo, 'quokka').sort()).toEqual([...ids].sort());
    expect(indexedText(db, ids[0])).toBe('Legacy quokka line 0.\nSecond line of meeting 0.');
  });

  it('picks up where a killed app stopped, on a fresh repository over the same database', () => {
    const { repo, db } = createMemoryRepository();
    const ids = seedUnindexed(db, 3);
    expect(repo.indexTranscriptsForSearch(2)).toBe(2);

    const relaunched = new (repo.constructor as new (database: TestDb) => LocalNotesRepository)(db);
    expect(relaunched.indexTranscriptsForSearch(2)).toBe(1);
    expect(relaunched.indexTranscriptsForSearch(2)).toBe(0);
    expect(found(relaunched, 'quokka').sort()).toEqual([...ids].sort());
    expect(indexedCount(db)).toBe(3);
  });

  it('skips notes already indexed, deleted notes and notes with no transcript', () => {
    const { repo, db } = createMemoryRepository();
    const [deleted] = seedUnindexed(db, 1);
    db.update(notes).set({ deletedAt: '2026-07-09 10:00:00' }).where(eq(notes.id, deleted)).run();
    createNote(db, { title: 'No transcript', noteType: 'personal' });
    const current = createNote(db);
    repo.replaceSegments(current.id, [segment('Indexed as it was saved.', 0)]);

    expect(repo.indexTranscriptsForSearch(10)).toBe(0);
    expect(indexedCount(db)).toBe(1);
  });

  it('leaves out lines removed from a transcript', () => {
    const { repo, db } = createMemoryRepository();
    const [id] = seedUnindexed(db, 1);
    db.update(transcriptSegments)
      .set({ deletedAt: '2026-07-09 10:00:00' })
      .where(eq(transcriptSegments.sortOrder, 0))
      .run();

    expect(repo.indexTranscriptsForSearch(10)).toBe(1);
    expect(indexedText(db, id)).toBe('Second line of meeting 0.');
  });
});
