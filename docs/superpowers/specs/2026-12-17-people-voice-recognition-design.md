# People: recognise who's speaking, and learn from every meeting

Status: design agreed 2026-12-17. Work starts once `codex/local-desktop` is merged into `main`; this branch is then rebased onto it and the implementation plan is written against that code. Mockup of the agreed People page: [people-page-mockup.html](2026-12-17-people-voice-recognition/people-page-mockup.html).

Items marked **(our call)** were proposed during the design conversation rather than asked for. Everything else was asked for or chosen by the owner.

## Part 1: What we're building

### The problem

Most of my meetings are recorded on one laptop microphone. Either everyone is in the same room, or the meeting is a Teams call that I record locally. The transcript splits the conversation into "Speaker 1, 2, 3…", and I name everyone by hand, every meeting. In a room it can't even tell me apart from the others, because to the app "You" means "whatever came through my microphone", and in a room the microphone hears everyone.

### What I want

OpenWhispr learns the voices of the people I meet and gets better with every meeting, until it names people on its own and I only confirm. The training data is built from my own confirmations, so every review makes the next meeting more accurate.

### First goal: my own voice

Before anyone else, the app should get really good at telling when I'm speaking and when someone else is, even when we share one microphone in the same room. From then on, "You" means my voice, not my microphone.

I teach it the same way as for anyone else: by confirming my own lines in real meetings. There's no separate "read this aloud" step, because it should learn from the same microphone and rooms it will be judged in **(our call)**.

In a room meeting, "You" is worked out when the meeting ends, not while it runs. During the meeting my microphone's lines show as "You" as they do today; once it ends, the speaker pass sorts my lines from everyone else's by voice. That's enough for this version, because I review the transcript after the meeting.

### How it works for me

1. **I tag people once.** Any name I set myself counts as confirming that voice: naming a speaker during the meeting, in the transcript's speaker picker, or after playing the line (playing is optional, since I usually know who I'm talking to). Naming one line makes that line a voice clip. Naming a whole speaker ("Speaker 2 is Tomas") takes a few clean clips of that speaker once the meeting has ended.
2. **It suggests, I approve.** In later meetings, voices it recognises are suggested ("Tomas?"). I confirm or correct them, and each confirmation adds clips, so the next guess is better.
3. **Over time it just knows.** Once it's confident about someone, it names them without asking. I can still correct it, and corrections teach it too.

### Reviewing in the transcript: click a line, hear it, confirm

```
  Speaker 2  (suggested: Tomas Hiermann)
┃ Yes, jag postade länken i chatten till.      ← click the line
  ▶ ━━━━━━━○──── 0:03 / 0:04
  Who is this?   [✓ Tomas Hiermann]   [Someone else ▾]   [Split]
                 ( This line only  |  All 181 lines of Speaker 2 )
```

- Clicking a line plays that line's audio, with a small margin either side, and opens a bar under it.
- The bar shows the current name or the app's guess, **Confirm**, and **Someone else** (the existing speaker picker). As today, I can choose this line only or all of that speaker's lines, and split a line in two.
- Lines I've confirmed get a small mark, so I can see what I've reviewed **(our call)**.
- Only names I set myself become trusted clips, never the app's own guesses. Confirming "all lines" takes a few clean clips of that speaker from the meeting (long enough, nobody talking over them), not every line, so one click can't pull in lines that were labelled wrong **(our call)**.

### The People page

A new sidebar item, **People**, right after Notes **(our call)**. Layout: a list on the left, the selected person on the right, like Notes and Chat.

The list:
- a search box
- **You**, pinned at the top **(our call)**
- **Voice known**: people with at least one verified clip
- **No voice yet**: people who were invited to a meeting I recorded but whose voice I haven't confirmed
- a small count beside each person showing how many suggestions are waiting **(our call)**

Who appears: anyone whose voice I've confirmed, plus anyone invited (through my calendar) to a meeting I recorded. A voice and a calendar invitee are the same person when their email matches. Meetings I didn't record don't appear anywhere on this page **(our call)**.

A person's page shows, top to bottom:

1. **Name, email,** how many meetings and when we last met.
2. **Voice**: the person's voice state (below), how many verified clips, from how many meetings, and a review score: "41 of 43 lines right in your last 3 reviews", counted from my confirms and corrections, so I can see whether the app is improving **(our call)**.
3. **Meetings**, newest first, each linking to its note, saying whether they spoke or were only invited, and how long the recording is kept.
4. **Voice clips**: the verified clips. Each plays inline, and I can remove a wrong one.
5. **Suggested voice clips**: lines the app thinks are this person, waiting for my review.

Voice states **(our call)**:

| State | Meaning | What the app does |
|---|---|---|
| No voice yet | invited, no verified clips | doesn't name them, except in a 1-on-1 call (below); offers suggestions |
| Learning | some verified clips | suggests the name, I confirm |
| Confident | verified clips from at least 3 meetings, and at least 9 in 10 of their lines right in my recent reviews | names them on its own; I can still correct it |

**1-on-1 calls** keep today's behaviour: in a call with a single invitee, the one other voice is named after that invitee automatically, since it's almost always right. That voice doesn't train their profile on its own: its lines go to Suggested voice clips until I confirm them.

### Suggested voice clips

**For someone whose voice is known (Tomas):** lines the app attributed to Tomas but I haven't confirmed, taken from meetings whose recordings are still kept. Each shows the line's text, meeting, date and length, how sure the app is, and two buttons: **It's Tomas** and **Someone else ▾**.

- **It's Tomas** adds the clip to Tomas's verified clips and fixes that line in the meeting's transcript. It's the same action as confirming in the transcript, so the two never disagree.
- **Someone else** works like the transcript picker: the line moves to the right person and becomes their clip, or is marked "not Tomas", which is also remembered so the same line isn't suggested again.
- The least certain suggestions come first, because confirming those teaches the app the most. Three at a time, with "Show more" **(our call)**.
- There's no "Confirm all": every suggestion is heard before it counts **(our call)**.

**For someone with no voice yet (Oskar):** the unnamed speakers from meetings Oskar was invited to, one sample line each: "Speaker 3, 205 lines. Is this Oskar?" Confirming names that speaker in that meeting and gives Oskar his first clips. This is how invitees move from No voice yet to Learning without me hunting through transcripts **(our call)**.

### Keeping recordings, and what's kept for good

- Each meeting's recording is kept with its note for **30 days**, so any line can be played. Then it is deleted automatically.
- After that, lines have no play button. I can still rename speakers as today, just without hearing them.
- **Verified clips are kept** until I remove the clip or the person.
- **Unreviewed suggestions expire with the recording.** After 30 days the only voices left on my laptop are ones I approved.
- The 30 days can be changed in Settings, next to the existing dictation audio setting, which already defaults to 30 days **(our call)**.
- Deleting a note deletes its recording. Clips I already confirmed from it stay with the person **(our call)**.
- A meeting with unreviewed lines shows how long until its recording is deleted ("Recording deleted in 12 days") **(our call)**.

### What success looks like

- **First:** in a meeting where everyone shares my laptop microphone, the app reliably tells my lines from everyone else's. Target: after I've confirmed my lines in about three shared-mic meetings, at least 9 in 10 of my lines are labelled right in the next one, as measured by my review score **(our call)**.
- **Later:** in meetings with people I've met before, most speakers are named correctly without me doing anything.
- **Always:** reviewing a meeting takes a minute or two, not a chore.

### Goals, non-goals and anti-goals

Goals:
- Recognise my voice reliably, including on a shared microphone in a room.
- Recognise people I've met before, and get better from my confirmations.
- One place (People) to see everyone I've met and every recorded meeting with them.

Non-goals (not in this version):
- Syncing or sharing voices with other devices or people. Everything stays on this laptop.
- Recognising voices in dictation or in uploaded audio files **(our call)**.
- Recognising voices on my own microphone while a meeting runs. In a room, "You" is sorted out when the meeting ends.
- Meetings I didn't record, or a full contacts manager.
- Training a separate classifier, or retraining the voice model itself (see Approaches).

Anti-goals (it would be a failure even if it technically worked):
- A wrong name shown as if it were certain.
- Training data polluted by guesses I never confirmed.
- Voice recordings or voiceprints leaving the laptop.
- Review becoming a chore I stop doing.

### A note on privacy

Voiceprints used to identify colleagues count as biometric data under GDPR, and these are work meetings. That doesn't change the design, but it's one more reason to keep everything local, delete recordings after 30 days, and make it easy to delete a person and everything about their voice. Worth a word with whoever handles privacy at work before relying on it.

## Part 2: For the builder

### How the app works today

- **Voiceprints:** `src/helpers/speakerEmbeddings.js` runs a CAM++ speaker model (`src/constants/speakerDetection.json`: 192-number embeddings, `EMBEDDING_VERSION` 3) in the ONNX worker. It embeds 1.5 to 8 seconds of 16 kHz audio.
- **People today:** `speaker_profiles` (`src/helpers/database.js`, around line 1478) stores **one averaged embedding per person** plus `sample_count` and an optional email. `speaker_mappings` links a note's speaker id to a profile, and `note_speaker_embeddings` keeps each note speaker's centroid. `upsertSpeakerProfile` and `mergeSpeakerProfiles` blend embeddings. When `EMBEDDING_VERSION` changes, stored profiles are skipped until the person is tagged again.
- **Matching:** live, by `src/helpers/liveSpeakerIdentifier.js`. Stored profiles match at `MATCH_THRESHOLD` 0.60, and at 0.68 with a 0.06 margin on calls with no calendar invitees (`AD_HOC_PROFILE_MATCH_*`); 0.45 is only the in-meeting candidate gate (comments around line 62). Live identification runs on the system track only (`feedAudio` under `source === "system"`, `ipcHandlers.js` around line 12115). After the meeting, the diarization pipeline (`src/helpers/diarization.js`, `speakerRangeMatch.js`, `diarizationTurnSplit.js`) relabels, including the mic track for in-person sessions and calls with Shared mic on. Matches above the threshold are applied directly; a weaker band above 0.5 becomes a suggestion the transcript already shows (`PROFILE_SUGGESTION_SIMILARITY`, `suggestedName`/`suggestedProfileId` in `diarizationPolicy.js`).
- **Paths that write voiceprints today:** naming a speaker live teaches the profile from a recent audio buffer (`teachSpeakerFromRange`); renaming in the roster or picker blends that voice into the profile; 1-on-1 calls name the lone remote speaker after the single invitee and save a voiceprint at stop (`bindOneOnOneAttendeeToSpeaker`, `saveOneOnOneVoiceprint`, `_tryAutoLabelOneOnOne`).
- **"You":** the mic track is assumed to be the user (`src/stores/meetingRecordingStore.ts` around line 1227). With Shared mic on (`activeMeetingSpeakerConfig.sharedMic` in `ipcHandlers.js`), the mic is diarized like any other track (in-person capture, around `ipcHandlers.js` line 9241).
- **Meeting audio:** raw PCM from the mic and system tracks is captured to temporary files for diarization and deleted afterwards (`removeTemporaryAudio`, `ipcHandlers.js` line 410). Settings states "Meeting audio is never stored" (`audioRetentionDescription` in `src/locales/*/translation.json`). That copy has to change.
- **Dictation audio retention:** `audioRetentionDays` in `src/stores/settingsStore.ts` (default 30) is the pattern for the new meeting-audio setting.
- **Transcript speaker editing:** `src/components/notes/MeetingTranscriptChat.tsx` (`SpeakerPicker`, this-line/all-lines scope, split) and `NoteEditor.tsx` (cluster reassignment around line 1178).
- **Invitees:** `notes.participants` (from the linked calendar event) and `contacts` / `contact_sources`. The owner's calendar is connected.
- **Sidebar:** `src/components/controlPanelNav.ts` and `ControlPanel.tsx`.
- **Existing data:** the owner's database has one profile (Tomas, with email) mapped to one note. It must survive and appear on the People page.

### Approaches considered

1. **Clip bank and closest match (chosen).** Every verified clip keeps its own embedding from the existing model. A new voice is compared against each person's clips, and the best-scoring person wins when the match is strong enough. No training step: a confirmed clip helps the next match immediately, a newly tagged person is recognised straight away, mistakes are explainable ("closest to these 3 clips of Kim"), and keeping the audio means embeddings can be rebuilt when the model changes instead of re-tagging everyone. Weakness: separating similar voices depends entirely on the existing model.
2. **Clip bank plus a small trained classifier.** Same data, plus a small model retrained in the background, good at "me versus everyone else". Needs enough clips per person, new people wait for a retrain, harder to explain, more to build. **Deferred:** approach 1 collects exactly the data it needs. Add it if the review score shows the owner's voice is still confused with others in the room.
3. **Retraining the voice model on the owner's recordings.** Possibly the biggest gain, but needs machine-learning tooling outside the app, lots of training time, and can quietly make things worse. **Rejected.**

Why 1: it delivers the whole loop now on the model already running locally, and it's cheap. 100 people with 50 clips each is 5,000 embeddings (about 4 MB), compared in well under a millisecond. The clips themselves (about 14 hours of audio at that size) are roughly 150 MB compressed.

### Decided

- **Local only.** Recordings, clips, embeddings and matching never leave the device. No cloud sync (this fork runs without OpenWhispr accounts).
- **Reuse the existing CAM++ model and ONNX worker.** No new model.
- **One matcher for live and after-meeting naming:** both read the clip bank, so a person learned in one meeting is used live in the next.
- **Only verified clips are training data.** Auto-named and suggested lines never are until confirmed.
- **What counts as a confirmation:** any name the owner sets, live, in the roster or picker, in the transcript bar or in Suggested voice clips. A single line yields that line's clip; a whole speaker yields a few clean clips cut after the meeting from that speaker's diarized turns. The three paths that write voiceprints today are rewired to this: live naming no longer teaches from a raw recent buffer, picker renames add clips instead of blending one average, and the 1-on-1 auto-naming keeps naming but sends its lines to suggestions instead of saving a voiceprint.
- **"You" in a room is decided after the meeting,** by the existing after-meeting mic diarization matched against the owner's clips. Live identification stays on the system track only.
- **Recordings are stored per note** (mic and system tracks), kept for the retention period (default 30 days, setting beside dictation audio retention), then deleted. Suggestions are references into a recording, not separate audio, so they expire with it.
- **Verified clips are stored as audio files** with their embedding, embedding version, source note, time range and transcript text, so embeddings can be rebuilt when `EMBEDDING_VERSION` changes.
- **People = speaker profiles plus calendar invitees of recorded meetings,** joined by email. Existing `speaker_profiles` become people. Their single averaged embedding stays usable as a fallback until they have clips **(our call)**.
- **"Not this person" answers are remembered** so a line isn't suggested to the same person again **(our call)**.
- **The review score** **(our call)**. Only lines reviewed one at a time count: confirmed or changed in the transcript bar, or answered in Suggested voice clips. An "all lines" confirm, and lines never touched, don't count. For a person, a reviewed line is *right* when the app's label was that person and the owner confirmed it, and *wrong* when the app's label was that person and the owner changed it, or the app's label was someone else or an unnamed speaker and the owner changed it to that person. The score is right ÷ (right + wrong), so it catches both naming the wrong person and missing the right one. "Your last 3 reviews" means the last 3 meetings with at least one reviewed line for that person. Each review saves, per line: the app's label, its confidence and the owner's answer. That record is also the data a later classifier (approach 2) would learn from.
- **All new UI text goes through i18n** in all 12 locales (repo rule).

### Left to the builder

- Storage layout and schema: tables for clips, rejections and recordings, file locations under `userData`, the audio format (FFmpeg is bundled), and how existing profiles migrate.
- The scoring rule, e.g. the mean of a person's 3 nearest clips, with a margin over the next person, starting from the existing stored-profile calibration (0.60, and 0.68 with a 0.06 margin when there are no invitees to narrow the candidates) and tuned on real meetings. Whether meeting invitees are preferred as candidates.
- What counts as a "clean" clip: minimum and maximum length within the model's 1.5 to 8 seconds, no overlap with another diarized speaker, not flagged as echo or bleed by the existing meeting pipeline.
- How "You" combines voice and channel: on calls the mic track is still strong evidence; in shared-mic meetings voice decides once "You" has enough clips.
- How line times map to audio. Some speech providers give exact per-line times and others don't; the after-meeting diarization has exact turn times.
- Playback UI details, keyboard support, and how the transcript marks reviewed lines.
- How suggestions are computed and refreshed (on recording end, on confirm, on open).
- Merging two entries that turn out to be the same person (`mergeSpeakerProfiles` exists).
- Tests, following the repo's `node --test` setup, and updating `CLAUDE.md` for the new modules.

### Constraints

- Starts only after `codex/local-desktop` is merged into `main`. That branch (3 work-in-progress commits ahead of `main` on 2026-12-17, 696 files, about 183,000 lines removed) rewrites most of what People touches: `database.js`, `ipcHandlers.js`, `NoteEditor.tsx`, `ControlPanel.tsx`, `controlPanelNav.ts`, `settingsStore.ts` and `meetingRecordingStore.ts`. The file and line pointers in "How the app works today" are from `main` on 2026-12-17; recheck them after the rebase, and write the implementation plan against the rebased code.
- Node 24 for `npm install` (lockfile rule).
- No explanatory code comments (owner's rule).
- Must work for in-room meetings on a single laptop mic and for Teams calls recorded locally (mic plus system audio).
