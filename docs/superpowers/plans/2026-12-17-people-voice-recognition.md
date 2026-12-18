# People: Recognise Who's Speaking Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Keep each meeting's audio for a while, learn people's voices only from lines the owner confirms, and show everyone on a People page with their voice state, clips and suggested clips.

**Architecture:** Main keeps each recording (system and mic tracks, Ogg Opus) under `userData/meeting-recordings/<noteId>/<recordingId>/` with a manifest that maps transcript times to file offsets. Confirmations cut short clips from those recordings into a clip bank (`voice_clips`), and one pure scorer (top-3 clip mean, averaged-voiceprint fallback) serves the live identifier and the post-call matcher. A People directory in main builds the list, detail and suggestions from the database and the kept recordings; the renderer adds a People view and a review bar under transcript lines.

**Tech Stack:** Electron main (CommonJS), better-sqlite3, ffmpeg-static (libopus), CAM++ embeddings through `speakerEmbeddings.js`, React 19 + TypeScript, react-i18next, `node --test`.

**Spec:** `docs/superpowers/specs/2026-12-17-people-voice-recognition-design.md` (mockup in `docs/superpowers/specs/2026-12-17-people-voice-recognition/people-page-mockup.html`)

## Global Constraints

- Everything stays on the device: no sync, no network calls, no new dependencies.
- Only names the owner sets become clips. Automatic names (voice match, 1-on-1, suggestions) never train a voice.
- Voice states: No voice yet (no clips, no older voiceprint), Learning, Confident (clips from ≥ 3 meetings and ≥ 9 of 10 lines right in recent reviews, with at least 10 reviewed lines).
- Only Confident people are named automatically after a meeting or live; Learning people are suggested. The 1-on-1 attendee is still named, but never trained.
- Meeting recordings are kept 30 days by default (`meetingAudioRetentionDays`, options as dictation audio: 1, 7, 14, 30, 60, 90), then deleted; deleting a note deletes its recording; verified clips stay until removed.
- Review score: only one-at-a-time reviews count (transcript bar on a single line, Suggested clips answers), over the last 3 meetings with a reviewed line for that person; right = app label was the person and confirmed; wrong = app label was the person and changed, or app label was someone else/unnamed and changed to the person.
- Suggested clips: least certain first, 3 at a time with Show more, no Confirm all; "not X" is remembered and never suggested again.
- All UI strings in all 12 locales (en, es, fr, de, pt, it, ru, ja, ar, zh-CN, zh-TW, uk); colors only from theme tokens; icons only from `src/components/icons`.
- No explanatory comments in code or config.
- Existing data survives: every `speaker_profiles` row is a person, its averaged voiceprint is used until it has clips.

## Review Focus

1. A note recorded before this feature (no `recordingId`, epoch or relative times) — transcript renders unchanged, review bar shows without Play, People page lists its invitees and mapped people.
2. A meeting with capture gaps (laptop slept) — line playback and clips map through the manifest's gaps, never shifted by the paused time.
3. A confirmation made while the meeting is still recording — queued and turned into clips once the recording is archived, never lost and never cut from the live buffer.
4. A line shorter than 1.5 s, or overlapped by another speaker, confirmed alone — the transcript fixes and the review is saved, but no clip is made.
5. Deleting a person, a note or a clip — files and rows go, mappings fall back to plain names, and nothing else's clips are touched.

---

### Task 1: Voice store schema and queries

**Files:**
- Create: `src/helpers/voiceStore.js`
- Modify: `src/helpers/database.js` (create tables in init, `is_self` column, delegate methods, `getSpeakerProfiles(true)` attaches `clipEmbeddings`)
- Test: `test/helpers/voiceStore.test.js`

**Interfaces:**
- Produces: `ensureVoiceSchema(db)`; class `VoiceStore(db)` with
  - `addClip({ profileId, noteId, recordingId, source, startMs, endMs, text, filePath, embedding: Buffer, embeddingVersion, origin }) -> clip`
  - `listClips(profileId) -> clip[]`, `getClip(id)`, `deleteClip(id) -> clip|null`, `clipEmbeddings(profileId, version) -> Float32Array[]`
  - `recomputeProfileVoice(profileId, version) -> boolean` (profile embedding := normalized mean of current-version clips, `sample_count` := clip count)
  - `addRejection({ profileId, noteId, lineKey, speakerId })`, `isRejected(profileId, noteId, { lineKey, speakerId }) -> boolean`, `rejectionsFor(profileId)`
  - `addReview({ noteId, lineKey, appProfileId, appLabel, appConfidence, answerProfileId, answerLabel })`, `reviewsFor(profileId) -> review[]`
  - `queueConfirmation({ noteId, profileId, scope, lines })`, `pendingConfirmations(noteId)`, `finishConfirmation(id)`
  - `getSelfProfile()`, `ensureSelfProfile(embeddingBuffer, { email }) -> profile`
- Tables: `voice_clips`, `voice_rejections`, `voice_reviews`, `voice_pending_confirmations`; `speaker_profiles.is_self INTEGER DEFAULT 0`. Clip rows cascade with their profile.

- [ ] Write tests (node:sqlite adapter as in `speakerProfileManagementDatabase.test.js`): `addClip` then `listClips` returns it; `recomputeProfileVoice` writes the normalized mean and `sample_count`; deleting a profile deletes its clips; `isRejected` matches by line key or speaker id within the note; `reviewsFor` returns reviews where the person was the app label or the answer; pending confirmations round-trip JSON lines and disappear after `finishConfirmation`; `ensureSelfProfile` creates one row with `is_self = 1` and reuses it.
- [ ] Run `node --import tsx --test test/helpers/voiceStore.test.js` → FAIL.
- [ ] Implement; `DatabaseManager` creates `this.voice = new VoiceStore(this.db)` after its own tables; `getSpeakerProfiles(true)` adds `clipEmbeddings` and `is_self`; `deleteSpeakerProfile` returns the deleted clip file paths for main to remove.
- [ ] Run tests → PASS; run existing speaker DB tests → PASS.
- [ ] Commit.

### Task 2: Pure voice logic

**Files:**
- Create: `src/helpers/voiceMatcher.js`
- Test: `test/helpers/voiceMatcher.test.js`

**Interfaces:**
- Produces:
  - `scorePersonVoice(voice, person, similarity) -> number` — mean of the 3 highest clip similarities when `person.clipEmbeddings` is non-empty, else `similarity(voice, person.embedding)`
  - `reviewOutcome(review, profileId) -> "right"|"wrong"|null`
  - `reviewScore(reviews, profileId, { meetings = 3 }) -> { right, wrong, lines, meetings, score|null }`
  - `voiceState({ clipCount, clipMeetingCount, hasLegacyVoice, review }) -> "none"|"learning"|"confident"` (confident needs `clipMeetingCount >= 3`, `review.lines >= 10`, `review.score >= 0.9`)
  - `CONFIDENT_MIN_MEETINGS = 3`, `CONFIDENT_MIN_SCORE = 0.9`, `CONFIDENT_MIN_LINES = 10`, `TOP_CLIPS = 3`

- [ ] Write tests: top-3 mean over 5 clips; fallback to averaged voice with no clips; review outcomes for the three spec cases and an unrelated review (null); score over the last 3 meetings only (a 4th older meeting ignored); state none/learning/confident boundaries (2 meetings → learning, 9/10 with 10 lines → confident, 8/9 → learning).
- [ ] Run → FAIL. Implement. Run → PASS. Commit.

### Task 3: Recording archive

**Files:**
- Create: `src/helpers/meetingRecordingTimeline.js` (pure), `src/helpers/meetingRecordings.js`
- Modify: `src/helpers/meetingCaptureClock.js` (`snapshot() -> { firstSampleAt, gaps }`)
- Test: `test/helpers/meetingRecordingTimeline.test.js`, `test/helpers/meetingRecordings.test.js`

**Interfaces:**
- Produces (timeline): `streamOffsetForElapsed(gaps, elapsedMs) -> ms` (same rule as `createMeetingCaptureClock().streamOffsetMs`); `lineEpochRange(manifest, line, nextLineStart) -> { start, end }` (a timestamp above 1e9 is epoch ms, otherwise seconds after `manifest.startMs`; end from `manifest.lineRanges`, else the next line's start, capped at start + clamp(words × 400 ms, 1.2 s, 15 s)); `trackRange(manifest, source, epochStart, epochEnd) -> { offsetMs, durationMs }|null`; `recordingExpiresAt(createdAt, days)`.
- Produces (archive): class `MeetingRecordings({ rootDir, ffmpegPath })` with
  - `stage({ noteId, sessionId, tracks: [{ source, pcmPath, clock }] }) -> recordingId` (hard-links or copies each PCM synchronously before the diarization cleanup runs)
  - `setTimeline(recordingId, { startMs, lineRanges })`
  - `finalize(recordingId) -> Promise<manifest>` (encodes `<source>.ogg` with libopus 24 kb/s voip, writes `manifest.json`, removes staged PCM)
  - `whenReady(recordingId) -> Promise<manifest|null>`, `getManifest(noteId, recordingId)`, `listForNote(noteId)`
  - `readRange(noteId, recordingId, source, offsetMs, durationMs, { format: "wav"|"f32" }) -> Buffer|Float32Array` (16 kHz mono)
  - `deleteNote(noteId)`, `sweep(retentionDays, now = Date.now()) -> deletedCount`

- [ ] Write timeline tests: gap mapping matches `createMeetingCaptureClock` for the same appends; relative vs epoch timestamps; line end from `lineRanges`, next line, and word estimate.
- [ ] Write archive tests with real ffmpeg-static on a temp dir: stage a 3 s sine PCM, finalize, `readRange` returns ~1 s of 16 kHz audio for a 1 s range; `sweep(30)` deletes a manifest dated 31 days ago and keeps one dated today; `deleteNote` removes the folder; a missing track returns null.
- [ ] Run → FAIL. Implement. Run → PASS. Commit.

### Task 4: Clip bank service and clean-clip choice

**Files:**
- Create: `src/helpers/voiceClips.js`
- Test: `test/helpers/voiceClips.test.js`

**Interfaces:**
- Consumes: Task 1 `VoiceStore`, Task 3 `MeetingRecordings` + timeline.
- Produces:
  - `selectCleanLines(candidates, others, { max = 3 }) -> line[]` (pure): candidates with a range 1.5–20 s that no other speaker's line overlaps, longest first then spread across the meeting
  - class `VoiceClipService({ db, voice, recordings, embedder, clipsDir })`
    - `confirm({ noteId, profileId, displayName, email, isSelf, scope: "line"|"speaker", lines, otherLines }) -> { profileId, clipIds, queued }` — creates the profile from the first clip when none exists, queues when the recording isn't archived yet
    - `processPending(noteId) -> number`
    - `removeClip(clipId)`, `removeProfileFiles(paths)`, `readClip(clipId) -> wav Buffer`
    - `rebuildEmbeddings(version)` re-embeds clip files written under an older `EMBEDDING_VERSION`

- [ ] Write tests with a stub embedder (deterministic vectors) and real ffmpeg: line scope makes one clip; speaker scope picks at most 3 clean lines and skips overlapped and short ones; a line under 1.5 s makes no clip; confirm with no profile creates one whose embedding equals the clip embedding; a queued confirmation is processed after `finalize`; removing the last clip keeps the profile with its previous voice.
- [ ] Run → FAIL. Implement. Run → PASS. Commit.

### Task 5: One matcher, voice states and auto-naming rules

**Files:**
- Modify: `src/helpers/diarizationPolicy.js` (`scoreVoiceAgainstProfiles` uses `scorePersonVoice`; results carry `autoName`), `src/helpers/liveSpeakerIdentifier.js` (`_findStoredProfileMatch` uses `scorePersonVoice` and names only `autoName` profiles), `src/helpers/ipcHandlers.js` (`_speakerProfileVoices` attaches clips and `voiceState`; `_applyPostCallProfileMatches` applies a name only for `confirmed && autoName`, otherwise a suggestion; `getLiveSpeakerProfiles` keeps only Confident people)
- Test: `test/helpers/diarizationPolicy.test.js`, `test/helpers/liveSpeakerIdentifier.test.js` (extend)

- [ ] Add tests: a profile with clips is scored from its clips; a Learning match is returned with `autoName: false`; post-call matching suggests a Learning person and names a Confident one; the live identifier ignores a Learning profile.
- [ ] Run → FAIL. Implement. Run full `npm test` subset for diarization/live identifier → PASS. Commit.

### Task 6: Rewire the paths that wrote voiceprints

**Files:**
- Modify: `src/helpers/ipcHandlers.js`
- Test: `test/helpers/voiceConfirmationPaths.test.js`

**Interfaces:**
- `set-speaker-mapping` never blends: it links an existing person, or creates one from the speaker's embedding only when no person exists, then calls `voiceClips.confirm({ scope: "speaker" })` with the lines the renderer sends (new optional 6th argument `lines`).
- `lock-live-meeting-segment` stops calling `teachSpeakerFromRange` for profiles; it queues a line confirmation (epoch times) instead. The live identifier still maps the live speaker for the rest of the meeting.
- `saveOneOnOneVoiceprint` and `_tryAutoLabelOneOnOne` keep naming the remote voice and never call `upsertSpeakerProfile`.
- New IPC: `voice-confirm-lines(noteId, payload)`, `voice-record-review(noteId, review)`, `meeting-recording-line-audio(noteId, recordingId, line, nextStart)`, `meeting-recording-info(noteId)`.

- [ ] Write tests (handlers registered against a fake `ipcMain`, stub DB/voice/recordings): `set-speaker-mapping` on an existing profile leaves its embedding untouched and calls `confirm`; the 1-on-1 save creates no profile; `voice-record-review` stores app label and answer.
- [ ] Run → FAIL. Implement. Run → PASS. Commit.

### Task 7: Archive meetings at stop and carry `recordingId`

**Files:**
- Modify: `src/helpers/ipcHandlers.js` (stage tracks in the stop flow before PCM cleanup; keep the mic PCM while `meetingAudioRetentionDays > 0`; `_startOrSkipDiarization` gets a `recording` argument, adds `recordingId` to every sent segment and calls `setTimeline`; finalize then `voiceClips.processPending(noteId)`; `deleteNoteInternal` → `recordings.deleteNote`; retention sweep), `src/helpers/retentionSettings.js` (`meetingAudioRetentionDays`, default 30), `src/utils/transcriptSpeakerState.ts` + `src/utils/parseTranscriptSegments.ts` + `src/stores/meetingRecordingStore.ts` (persist `recordingId`, `speakerReviewed`)
- Test: `test/helpers/retentionSettings.test.js`, `test/utils/parseTranscriptSegments.test.js` (extend)

- [ ] Tests: retention settings accept and default `meetingAudioRetentionDays`; serializer and parser keep `recordingId` and `speakerReviewed`.
- [ ] Run → FAIL. Implement. Run → PASS. Commit.

### Task 8: "You" decided after the meeting

**Files:**
- Modify: `src/helpers/ipcHandlers.js` (`_diarizeSecondaryMicChannel` and the mic-only path add the self person to the profile voices; the mic cluster that matches the self person's clips is labelled "you", the others keep their numbers; with no self clips today's rule stays)
- Test: `test/helpers/diarizationPolicy.test.js` (pure helper `pickSelfCluster(clusterVoices, selfPerson, similarity)` in `voiceMatcher.js`)

- [ ] Tests: the closest cluster above `VOICE_MATCH_SIMILARITY` wins; none above → null; ties broken by margin 0.03.
- [ ] Run → FAIL. Implement. Run → PASS. Commit.

### Task 9: People directory (main)

**Files:**
- Create: `src/helpers/peopleDirectory.js`
- Modify: `src/helpers/ipcHandlers.js` (IPC `people-list`, `people-get`, `people-suggestions`, `people-answer-suggestion`, `people-clip-audio`, `people-remove-clip`, `people-delete`, `people-merge`)
- Test: `test/helpers/peopleDirectory.test.js`

**Interfaces:**
- Produces: `buildPeople({ profiles, notes, mappings, clips, reviews, recordings, selfEmail }) -> Person[]` (pure; people keyed `p:<profileId>` or `e:<email>`; invitees of recorded meetings joined by email; "You" first) and `suggestionsFor(person, context) -> Suggestion[]` (pure; known voice: unconfirmed lines named or suggested as the person in kept recordings, ≥ 1.5 s, not rejected, least certain first; no voice: one sample line per unnamed speaker of meetings they were invited to). `Person = { key, profileId, name, email, isSelf, state, clipCount, clipMeetings, meetingCount, lastMetAt, suggestionCount }`.
- `people-answer-suggestion` with `"yes"` calls `voiceClips.confirm`, fixes the transcript line (or names the speaker), records a review; with another person moves the line; with `"not"` stores a rejection.

- [ ] Tests on fixture notes modelled on the owner's real data (Tomas with one legacy voiceprint and email, three invitees): Tomas is listed as Learning with 0 clips; Kim and Olle as No voice yet with meetings; suggestions order least certain first and skip rejected lines; the no-voice suggestion gives one line per unnamed speaker with its line count.
- [ ] Run → FAIL. Implement. Run → PASS. Commit.

### Task 10: Transcript review bar and playback

**Files:**
- Create: `src/components/notes/LineReviewBar.tsx`, `src/hooks/useLineAudio.ts`
- Modify: `src/components/notes/MeetingTranscriptChat.tsx` (click a line → play + bar; reviewed mark; "Recording deleted in N days"), `src/components/notes/NoteEditor.tsx` (confirm/change handlers send `voiceConfirmLines` + `voiceRecordReview`, set `speakerReviewed`), `preload.js`, `src/types/electron.ts`

- [ ] Bar shows the current name or guess, Confirm, Someone else (existing `SpeakerPicker`), This line only | All N lines of Speaker X, Split; Escape closes it; clicking another line moves it.
- [ ] `npm run typecheck` → PASS. Commit.

### Task 11: People page

**Files:**
- Create: `src/components/people/PeopleView.tsx`, `PersonDetail.tsx`, `SuggestedClips.tsx`, `VoiceClipList.tsx`, `usePeople.ts`
- Modify: `src/components/controlPanelNav.ts` (`"people"` after Notes, `Users` icon), `src/components/ControlPanel.tsx`

- [ ] List with search, You pinned, "Voice known" and "No voice yet" groups, waiting-suggestion badge; detail with name/email/meetings/last met, Voice card (state pill, clips, meetings with clips, review score), Meetings (spoke or invited, recording kept N more days, opens the note), Voice clips (play, remove), Suggested clips (3 at a time, Show more), Delete person.
- [ ] `npm run typecheck` → PASS. Commit.

### Task 12: Settings, copy and translations

**Files:**
- Modify: `src/stores/settingsStore.ts`, `src/hooks/useSettings.ts`, `src/components/SettingsPage.tsx`, `src/locales/*/translation.json` (12), `CLAUDE.md`

- [ ] Meeting recordings retention row beside Audio Retention; the dictation copy no longer says meeting audio is never stored; every new key in all 12 locales; CLAUDE.md documents the new modules.
- [ ] Run `npm test`, `npm run typecheck`, `npm run lint`, `npm run format:check` → PASS. Commit.

### Task 13: End-to-end check

- [ ] Script in the scratchpad drives `MeetingRecordings` + `VoiceClipService` + `peopleDirectory` against a copy of the owner's database with the real CAM++ model if it is downloaded: archive a synthetic two-voice recording, confirm lines, verify clips, state and suggestions.
- [ ] Smoke-run the packaged-free dev app on a throwaway `--user-data-dir` (memory: local smoke-test bundle) and open People and a note.
