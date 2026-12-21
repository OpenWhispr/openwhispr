import { eq } from 'drizzle-orm';
import { folders, notes } from '@/db/schema';
import { createMemoryRepository, type TestDb } from './testDb';

const noteRow = (db: TestDb, id: number) => db.select().from(notes).where(eq(notes.id, id)).get()!;
const folderRow = (db: TestDb, id: number) =>
  db.select().from(folders).where(eq(folders.id, id)).get()!;

describe('LocalNotesRepository.markFolderTerminal', () => {
  it('clears pendingSync and leaves every other column untouched', () => {
    const { repo, db } = createMemoryRepository();
    const folder = repo.createFolder('Design');
    db.update(folders)
      .set({ pendingSync: 1, remoteId: 'remote-folder-1' })
      .where(eq(folders.id, folder.id))
      .run();

    repo.markFolderTerminal(folder.id);

    const row = folderRow(db, folder.id);
    expect(row.pendingSync).toBe(0);
    expect(row.name).toBe('Design');
    expect(row.remoteId).toBe('remote-folder-1');
    expect(row.deletedAt).toBeNull();
  });
});

describe('LocalNotesRepository.dropNotePushAttempt', () => {
  it('clears pendingSync and the cloud base, keeping the local content and remote id', () => {
    const { repo, db } = createMemoryRepository();
    const note = repo.createNote('Title', 'Body');
    db.update(notes)
      .set({
        pendingSync: 1,
        remoteId: 'remote-note-1',
        cloudUpdatedAt: '2026-08-24T09:00:00.000Z',
      })
      .where(eq(notes.id, note.id))
      .run();

    repo.dropNotePushAttempt(note.id);

    const row = noteRow(db, note.id);
    expect(row.pendingSync).toBe(0);
    // Nulled so the next pull re-seeds the base from server truth instead of
    // this device's rejected assumption.
    expect(row.cloudUpdatedAt).toBeNull();
    expect(row.remoteId).toBe('remote-note-1');
    expect(row.content).toBe('Body');
  });

  it('leaves the row out of the pending push queue', () => {
    const { repo, db } = createMemoryRepository();
    const note = repo.createNote('Title', 'Body');
    db.update(notes).set({ pendingSync: 1 }).where(eq(notes.id, note.id)).run();

    repo.dropNotePushAttempt(note.id);

    expect(repo.getPendingNotes()).toHaveLength(0);
  });
});

describe('LocalNotesRepository.adoptDuplicateFolder', () => {
  it('points the surviving row at the server identity and clears its pendingSync', () => {
    const { repo, db } = createMemoryRepository();
    const surviving = repo.createFolder('Personal');
    db.update(folders).set({ pendingSync: 1 }).where(eq(folders.id, surviving.id)).run();
    const duplicate = db
      .insert(folders)
      .values({ name: 'Personal', remoteId: 'srv-personal-1', spaceId: surviving.spaceId })
      .returning()
      .get();

    repo.adoptDuplicateFolder(
      surviving.id,
      duplicate.id,
      'srv-personal-1',
      '2026-08-24T10:00:00.000Z',
    );

    const row = folderRow(db, surviving.id);
    expect(row.remoteId).toBe('srv-personal-1');
    expect(row.pendingSync).toBe(0);
    expect(row.updatedAt).toBe('2026-08-24T10:00:00.000Z');
  });

  it('removes the duplicate row', () => {
    const { repo, db } = createMemoryRepository();
    const surviving = repo.createFolder('Personal');
    const duplicate = db
      .insert(folders)
      .values({ name: 'Personal', remoteId: 'srv-personal-1', spaceId: surviving.spaceId })
      .returning()
      .get();

    repo.adoptDuplicateFolder(
      surviving.id,
      duplicate.id,
      'srv-personal-1',
      '2026-08-24T10:00:00.000Z',
    );

    expect(db.select().from(folders).where(eq(folders.id, duplicate.id)).all()).toEqual([]);
  });

  it('re-parents notes filed under the duplicate onto the surviving folder, without flagging them pending', () => {
    const { repo, db } = createMemoryRepository();
    const surviving = repo.createFolder('Personal');
    const duplicate = db
      .insert(folders)
      .values({ name: 'Personal', remoteId: 'srv-personal-1', spaceId: surviving.spaceId })
      .returning()
      .get();
    // A note pulled in under the duplicate in the same run (its remote
    // folder_id resolved to the duplicate row, which pullFolders had just
    // inserted as a second local "Personal").
    const orphaned = db
      .insert(notes)
      .values({ title: 'Pulled under duplicate', content: '', folderId: duplicate.id })
      .returning()
      .get();

    repo.adoptDuplicateFolder(
      surviving.id,
      duplicate.id,
      'srv-personal-1',
      '2026-08-24T10:00:00.000Z',
    );

    const row = noteRow(db, orphaned.id);
    expect(row.folderId).toBe(surviving.id);
    // No push implication: both local rows already resolved to the same
    // server folder, so this is a pure local FK fixup — never mark pending.
    expect(row.pendingSync).toBe(0);
  });

  it('leaves a note filed under an unrelated folder untouched', () => {
    const { repo, db } = createMemoryRepository();
    const surviving = repo.createFolder('Personal');
    const duplicate = db
      .insert(folders)
      .values({ name: 'Personal', remoteId: 'srv-personal-1', spaceId: surviving.spaceId })
      .returning()
      .get();
    const other = repo.createFolder('Meetings');
    const untouched = db
      .insert(notes)
      .values({ title: 'Elsewhere', content: '', folderId: other.id })
      .returning()
      .get();

    repo.adoptDuplicateFolder(
      surviving.id,
      duplicate.id,
      'srv-personal-1',
      '2026-08-24T10:00:00.000Z',
    );

    expect(noteRow(db, untouched.id).folderId).toBe(other.id);
  });
});

describe('LocalNotesRepository.clearSyncState', () => {
  it('removes the key so it reads back as null, unlike storing an empty string', () => {
    const { repo } = createMemoryRepository();
    repo.setSyncState('notes.team.last_sync_at', '2026-08-24T10:00:00.000Z');

    repo.clearSyncState('notes.team.last_sync_at');

    expect(repo.getSyncState('notes.team.last_sync_at')).toBeNull();
  });

  it('touches only the key it was given and tolerates a key that was never set', () => {
    const { repo } = createMemoryRepository();
    repo.setSyncState('notes.team.last_sync_at', '2026-08-24T10:00:00.000Z');
    repo.setSyncState('notes.last_sync_at', '2026-08-24T11:00:00.000Z');

    repo.clearSyncState('notes.team.last_sync_at');
    expect(() => repo.clearSyncState('folders.team.last_sync_at')).not.toThrow();

    expect(repo.getSyncState('notes.last_sync_at')).toBe('2026-08-24T11:00:00.000Z');
  });
});

describe('rejected note upload tracking', () => {
  it.each(['markNoteTerminal', 'dropNotePushAttempt'] as const)(
    'persists %s rejection until a successful acknowledgement',
    (method) => {
      const { repo } = createMemoryRepository();
      const note = repo.createNote('Title', 'Unaccepted body');
      repo[method](note.id);
      expect(repo.isNotePushRejected(note.id)).toBe(true);
      repo.markNotePushed(repo.getNoteById(note.id)!, 'remote', 'server-time', null);
      expect(repo.isNotePushRejected(note.id)).toBe(false);
    },
  );

  it('retains rejection while a newer local edit is still unacknowledged', () => {
    const { repo } = createMemoryRepository();
    const note = repo.createNote('Title', 'Body');
    repo.markNoteTerminal(note.id);
    repo.updateNote(note.id, { content: 'Newer body' });
    repo.markNotePushed(note, 'remote', 'server-time');
    expect(repo.isNotePushRejected(note.id)).toBe(true);
    repo.hardDeleteNote(note.id);
    expect(repo.isNotePushRejected(note.id)).toBe(false);
  });
});

describe('per-note push retry state', () => {
  const pendingNote = (repo: ReturnType<typeof createMemoryRepository>['repo'], db: TestDb) => {
    const note = repo.createNote('Title', 'Body');
    db.update(notes).set({ pendingSync: 1 }).where(eq(notes.id, note.id)).run();
    return note;
  };

  it('counts each failure and keeps the latest retry time, leaving the note queued', () => {
    const { repo, db } = createMemoryRepository();
    const note = pendingNote(repo, db);

    repo.recordNotePushFailure(note.id, '2026-09-01T12:01:00.000Z');
    repo.recordNotePushFailure(note.id, '2026-09-01T12:03:00.000Z');

    const row = noteRow(db, note.id);
    expect(row.pushAttempts).toBe(2);
    expect(row.pushRetryAt).toBe('2026-09-01T12:03:00.000Z');
    expect(row.pendingSync).toBe(1);
    expect(row.updatedAt).toBe(note.updatedAt);
    expect(repo.getPendingNotes().map((n) => n.id)).toEqual([note.id]);
  });

  it('a summary status is kept on the device: it neither queues the note nor moves its edit time', () => {
    const { repo, db } = createMemoryRepository();
    const note = repo.createNote('Title', 'Content');
    repo.markNotePushed(repo.getNoteById(note.id)!, 'remote', 'server-time', null);
    const before = noteRow(db, note.id);

    repo.setSummaryStatus(note.id, 'running');

    expect(noteRow(db, note.id)).toMatchObject({
      summaryStatus: 'running',
      pendingSync: 0,
      updatedAt: before.updatedAt,
    });
    expect(repo.getPendingNotes()).toEqual([]);

    repo.setSummaryStatus(note.id, null);
    expect(noteRow(db, note.id).summaryStatus).toBeNull();
  });

  it('touches only the note that failed', () => {
    const { repo, db } = createMemoryRepository();
    const failed = pendingNote(repo, db);
    const other = pendingNote(repo, db);

    repo.recordNotePushFailure(failed.id, '2026-09-01T12:01:00.000Z');

    expect(noteRow(db, other.id)).toMatchObject({ pushAttempts: 0, pushRetryAt: null });
  });

  it('an edit ends the wait, so the edit goes with the next sync', () => {
    const { repo, db } = createMemoryRepository();
    const note = pendingNote(repo, db);
    repo.recordNotePushFailure(note.id, '2026-09-01T12:01:00.000Z');

    repo.updateNote(note.id, { content: 'Edited' });

    expect(noteRow(db, note.id)).toMatchObject({ pushAttempts: 1, pushRetryAt: null });
  });

  it('clearing the retry times frees every waiting note but keeps how often each failed', () => {
    const { repo, db } = createMemoryRepository();
    const first = pendingNote(repo, db);
    const second = pendingNote(repo, db);
    repo.recordNotePushFailure(first.id, '2026-09-01T12:01:00.000Z');
    repo.recordNotePushFailure(second.id, '2026-09-01T13:00:00.000Z');

    repo.clearNotePushRetryTimes();

    expect(noteRow(db, first.id)).toMatchObject({ pushAttempts: 1, pushRetryAt: null });
    expect(noteRow(db, second.id)).toMatchObject({ pushAttempts: 1, pushRetryAt: null });
  });

  it('a note the server accepts starts over', () => {
    const { repo, db } = createMemoryRepository();
    const note = pendingNote(repo, db);
    repo.recordNotePushFailure(note.id, '2026-09-01T12:01:00.000Z');

    repo.markNotePushed(repo.getNoteById(note.id)!, 'remote', 'server-time', null);

    expect(noteRow(db, note.id)).toMatchObject({
      pendingSync: 0,
      pushAttempts: 0,
      pushRetryAt: null,
    });
  });

  it('an accepted push starts over even when a newer edit is still waiting to go', () => {
    const { repo, db } = createMemoryRepository();
    const note = pendingNote(repo, db);
    repo.recordNotePushFailure(note.id, '2099-01-01T00:00:00.000Z');
    const pushed = repo.getNoteById(note.id)!;
    db.update(notes)
      .set({ content: 'Newer body', updatedAt: '2030-01-01 00:00:00' })
      .where(eq(notes.id, note.id))
      .run();

    repo.markNotePushed(pushed, 'remote', 'server-time', null);

    // The edit must not sit behind a wait earned by a failure the server has since got past.
    expect(noteRow(db, note.id)).toMatchObject({
      pendingSync: 1,
      pushAttempts: 0,
      pushRetryAt: null,
    });
  });

  it.each(['markNoteTerminal', 'dropNotePushAttempt'] as const)(
    '%s leaves no wait behind for the next edit',
    (method) => {
      const { repo, db } = createMemoryRepository();
      const note = pendingNote(repo, db);
      repo.recordNotePushFailure(note.id, '2099-01-01T00:00:00.000Z');

      repo[method](note.id);

      expect(noteRow(db, note.id)).toMatchObject({ pushAttempts: 0, pushRetryAt: null });
    },
  );
});

describe('what a notes list reads besides its rows', () => {
  it('lists the notes whose push was refused, until one goes up', () => {
    const { repo } = createMemoryRepository();
    const terminal = repo.createNote('Terminal', '');
    const dropped = repo.createNote('Dropped', '');
    repo.createNote('Fine', '');
    repo.setSyncState('note.pushRejectedElsewhere', '1');

    repo.markNoteTerminal(terminal.id);
    repo.dropNotePushAttempt(dropped.id);

    expect(repo.listPushRejectedNoteIds().sort()).toEqual([terminal.id, dropped.id].sort());

    repo.markNotePushed(repo.getNoteById(terminal.id)!, 'remote', 'server-time', null);
    expect(repo.listPushRejectedNoteIds()).toEqual([dropped.id]);
  });

  it("gives the start of each note's first transcript line that has text", () => {
    const { repo } = createMemoryRepository();
    const meeting = repo.createNote('Meeting', '');
    const other = repo.createNote('Other', '');
    const silent = repo.createNote('Silent', '');
    repo.replaceSegments(meeting.id, [
      { noteId: meeting.id, startMs: 0, endMs: 1000, text: '  ', speakerLabel: null },
      {
        noteId: meeting.id,
        startMs: 1000,
        endMs: 2000,
        text: 'First words spoken here.',
        speakerLabel: null,
      },
      { noteId: meeting.id, startMs: 2000, endMs: 3000, text: 'Later words.', speakerLabel: null },
    ]);
    repo.replaceSegments(other.id, [
      { noteId: other.id, startMs: 0, endMs: 1000, text: 'Another meeting.', speakerLabel: null },
    ]);

    const previews = repo.getTranscriptPreviews([meeting.id, silent.id], 11);

    expect([...previews]).toEqual([[meeting.id, 'First words']]);
    expect(repo.getTranscriptPreviews([], 11).size).toBe(0);
  });
});
