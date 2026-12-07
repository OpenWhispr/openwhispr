# Feature: windows-paste-race

## Objective
Make the Windows clipboard/paste path verified, non-destructive and diagnosable in packaged
builds, without any behaviour change on macOS/Linux and without any new user-facing surface.

## Problem
Two proven structural defects in `src/helpers/clipboard.js` (win32 branch only):
1. `clipboard.writeText(text)` is never verified — a locked or contended clipboard silently
   pastes stale or third-party content.
2. A ~120 ms write→restore race lets `_restoreClipboard` overwrite whatever the user or a
   clipboard manager put on the clipboard after us, and lets the restore fire before the
   target app has finished reading our text.
Field symptom: dictation completes, history shows the correct transcript, Outlook/Teams
pastes the wrong (previous) text.

## Why
Proposal #936, delta spec #938, design #939 (Engram, project `openwhispr`). Verified against
the working tree on 2026-10-04: every line reference in design #939 §0 still matches
`src/helpers/clipboard.js` (2033 lines).

## Scope
Exactly 5 files across two slices:
- `src/helpers/clipboardWriteVerifier.js` (new, Slice A)
- `test/helpers/clipboardWriteVerifier.test.js` (new, Slice A)
- `src/helpers/windowsPasteTelemetry.js` (new, Slice B)
- `test/helpers/windowsPasteTelemetry.test.js` (new, Slice B)
- `src/helpers/clipboard.js` (edited by both slices)

## Constraints
- NR-1: zero behavioural diff on `pasteMacOS`, `pasteMacOSWithOsascript`, `pasteLinux`,
  `_saveClipboard`, `_writeClipboardWayland`, `_writePrimarySelection`.
- NR-2: no settings, no toasts, no `src/locales/**`.
- NR-3: `resources/windows-fast-paste.c` and its build/download scripts MUST NOT change.
- NR-4: both new modules are plain CommonJS, zero `require`s, loadable by `node --test`.
- NR-5: never claim the target app processed the paste; never auto-retry the keystroke.
- NR-6: `npm run typecheck` and `npm run i18n:check` clean; `node --test` green except the
  pre-existing unrelated `test/helpers/extractArchive.test.js` corrupt-zip failure.
- Out of scope: the ~45 pre-existing transcript-in-debug-log sites (separate change).

## Tasks

- [x] **T1 — Slice A: verified clipboard write + restore guard** (WR-1..WR-4, RG-1..RG-4)
  - Route: delegated direct (writer trigger: 3 non-trivial files).
  - TDD: RED observed first — `node --test test/helpers/clipboardWriteVerifier.test.js`
    failed with `MODULE_NOT_FOUND` for `../../src/helpers/clipboardWriteVerifier`
    (tests 1 / pass 0 / fail 1) before any implementation existed.
  - Delivered `normalizeForCompare`, `classifyMismatch`, `writeTextVerified`,
    `shouldRestoreClipboard` in `src/helpers/clipboardWriteVerifier.js` (zero `require`s);
    wired the win32 branch of `pasteText`, threaded `ctx` through `pasteWindows` →
    `pasteWithFastPaste` / `pasteWithNircmdOrPowerShell` / `pasteWithNircmd` /
    `pasteWithPowerShell`, added `RESTORE_DELAYS.win32_fast = 500` (nircmd/pwsh 80 → 500),
    guarded `_restoreClipboard(original, expectedText)` with a `{ restored, reason }`
    return, plus one inline `debugLogger.debug("Windows paste", …, "clipboard")` in
    `pasteText` fed by `ctx.exitCode` / `ctx.restoreDelayMs`.
  - Est. 250-310 authored lines; actual ~553 (verifier 183 + test 266 + clipboard.js 104).
    Overage is in the two new files: the spec mandated 26 deterministic cases with a
    timer-free clipboard double, and the module carries the rationale comments that keep
    the "no trimming" and "fail open" rules from being optimized away later. No test was
    dropped and nothing was minified to fit the heuristic.
  - Verification observed: focused suite 26/26 pass; `node --test` 154 tests / 152 pass /
    2 fail, both pre-existing `test/helpers/extractArchive.test.js` environmental failures
    (PowerShell `Expand-Archive` module unloadable on this host) reproduced with
    `clipboard.js` stashed; `npm run typecheck` clean; `npm run i18n:check` clean;
    `node -e "require('./src/helpers/clipboardWriteVerifier')"` loads without Electron (NR-4);
    grep confirms `clipboard.js` is still the only file naming the six touched functions.
  - Commit: `fix(clipboard): verify Windows clipboard write and guard the restore`
  - [x] work-unit commit recorded: `8355ffb1`
  - [x] `gentle-ai review assess` recorded: risk **high** (`process_boundary` / `shell_process`
        on `clipboardWriteVerifier.js` — a false positive; the module has zero `require`s and
        spawns nothing), `review_due: true` / `high_risk`, 4 paths / 678 lines. Review granted
        by the user, lineage `review-69f2be12cdf1371e`, 4 lenses, state **approved**,
        authority **burned** via `review.acknowledge-approved`. Reviewed boundary advances
        to `8355ffb1`.

- [x] **T1b — close the two clipboard data-loss paths the review found** (findings 1, 2, 6)
  - Route: delegated direct (writer trigger: 3 non-trivial files).
  - User decision 2026-10-08: fix these before T2. Both are data loss this change made more
    likely, and Slice B's telemetry addresses neither.
  - **B1 — snapshot carry-forward.** `pasteText` must not snapshot our own transcript when a
    restore from a previous dictation is still pending. Add a new pure
    `planClipboardSnapshot({ pendingRestore, takeFresh })` so the decision stays testable
    without Electron, and a `_pendingRestore` slot on `ClipboardManager` holding
    `{ timeoutId, original, expectedText }`. On a new win32 paste with a pending restore:
    clear that timer and carry its `original` forward instead of calling `_saveClipboard()`.
    Gate on `platform === "win32"` so NR-1 holds.
  - **B2 — formats-aware guard.** `shouldRestoreClipboard` takes `currentFormats`. An empty
    text read-back with non-text formats present (image, files) is `foreign`, not `cleared`,
    so the restore is skipped. `_restoreClipboard` passes `clipboard.availableFormats()` on
    the guarded path only.
  - **B3 — finding 6.** Align `_restoreClipboard`'s `expectedText !== undefined` with
    `shouldRestoreClipboard`'s `typeof expectedText !== "string"`. One check, one meaning.
  - TDD: RED observed first — after extending `test/helpers/clipboardWriteVerifier.test.js`
    with 15 new cases, `node --test test/helpers/clipboardWriteVerifier.test.js` reported
    tests 41 / pass 33 / **fail 8**: five `planClipboardSnapshot is not a function` and three
    `shouldRestoreClipboard` format cases returning `{restore:true, reason:"cleared"}` where
    `{restore:false, reason:"foreign"}` was expected. The other 7 new cases are fail-open
    locks that already held. GREEN at 41/41 after implementation.
  - Delivered `planClipboardSnapshot` and the internal `hasNonTextFormat` /
    `PLAIN_TEXT_FORMATS` in `clipboardWriteVerifier.js` (still zero `require`s); added
    `currentFormats` to `shouldRestoreClipboard`; added the `_pendingRestore` slot to
    `ClipboardManager`, the win32-gated carry-forward in `pasteText`, the
    `_pendingRestore` register/clear on all three Windows restore timers, and
    `clipboard.availableFormats()` on the guarded path of `_restoreClipboard`.
  - B3: `_restoreClipboard`'s re-read gate is now `typeof expectedText === "string"`,
    identical to `shouldRestoreClipboard`'s `unguarded` test; the adjacent comment states
    the two must stay in lockstep.
  - Verification observed: focused suite 41/41 pass; `node --test` 169 tests / 167 pass /
    2 fail — both the pre-existing `test/helpers/extractArchive.test.js` environmental
    failures (PowerShell cannot autoload `Microsoft.PowerShell.Archive` on this host);
    `npm run typecheck` clean; `npm run i18n:check` clean;
    `node -e "require('./src/helpers/clipboardWriteVerifier')"` loads without Electron (NR-4,
    `grep -c "require("` on the module returns 0).
  - Est. ~150-200 authored lines; actual ~209 (verifier +81, test +174, clipboard.js +47/-9).
    The overage is comment-carrying: the `text/html`-is-foreign decision and the
    carry-forward rationale are both non-obvious and would otherwise be "simplified" away.
  - Commit: `fix(clipboard): stop losing the user's clipboard across overlapping dictations`
  - [x] work-unit commit recorded: `31dc4c01`
  - [x] `gentle-ai review assess` recorded (2026-12-07): base `89081ea1`, committed-only. The
        range also carries `82a84dd0` (`scripts/build-local.js`, outside this feature's scope),
        so the candidate is 5 paths / 432 lines. Native risk **high** (`process_boundary` /
        `shell_process` on `scripts/build-local.js`; it does call `execSync`), `review_due: true`
        / `high_risk`. Review granted by the user, lineage `review-cf45641fc433b4f9`, 3 lenses
        (risk, resilience, reliability), state **approved**, authority **burned** via
        `review.acknowledge-approved`. Reviewed boundary advances to `82a84dd0`. 9 non-blocking
        findings, see "Review findings — T1b".

- [x] **T1c — own the pending restore; carry forward only what is still ours**
      (T1b-A, T1b-B, T1b-C; closes T1b-D and T1 finding 5)
  - User decision 2026-12-07, verbatim: "Ahora, antes de T2 (recomendado)".
  - Route: delegated writer (context backstop). Files: `src/helpers/clipboard.js`,
    `src/helpers/clipboardWriteVerifier.js`, `test/helpers/clipboardWriteVerifier.test.js`,
    new `test/helpers/clipboardManagerRestore.test.js`.
  - **C1 — ownership helpers.** Add `_takePendingRestore()` (clears the entry's timer if
    any, nulls the slot, returns the entry or null) and
    `_armWindowsRestore(entry, original, expectedText, delayMs)`, and replace the three
    duplicated timer blocks in `pasteWithFastPaste` / `pasteWithNircmd` /
    `pasteWithPowerShell` with one call each. The timer callback nulls the slot only
    `if (this._pendingRestore === entry)`. `_armWindowsRestore` arms nothing (safeLog
    `superseded`) when `entry` is given but is no longer the slot's current entry: a newer
    paste took this snapshot over. It writes `original`, `expectedText` and `timeoutId`
    onto the entry.
  - **C2 — reserve before the async paste.** In `pasteText` (win32 + shouldRestore only),
    right after the snapshot decision and BEFORE `writeTextVerified`, publish
    `reservation = { original, expectedText: text, timeoutId: null }` as `_pendingRestore`
    and pass it to the helpers as `ctx.reservation`. A paste that starts while another is
    still in flight then takes that reservation instead of finding the slot empty.
  - **A — carry forward only what is still ours.**
    `planClipboardSnapshot({ pendingRestore, currentText, currentFormats })` carries forward
    exactly when `shouldRestoreClipboard({ expectedText: pendingRestore.expectedText,
    currentText, currentFormats }).restore` is true, i.e. when the pending restore itself
    would have restored (`ours`, `cleared`, `unknown`, `unguarded`). Otherwise it returns
    `{ reuse: false, original: null, reason: "foreign" }` and `pasteText` takes a fresh
    `_saveClipboard()`. Malformed input still returns `reason: "fresh"`. `pasteText` reads
    `clipboard.readText()` and `clipboard.availableFormats()` (each in try/catch, null on
    throw) only when it took a pending entry. The taken entry's timer is cancelled in both
    outcomes (with identical transcripts a stale timer would read `ours` and restore
    mid-paste). Replace the docstring's false premise ("would have put that same older
    content back anyway").
  - **B — never drop a carried snapshot.** In a win32 `finally` in `pasteText`: if the
    reservation is still the current slot entry and was never armed (`timeoutId === null`),
    then if this paste carried a snapshot AND its own write was not verified (no
    `writeResult`, or `writeResult.verified !== true`), re-arm the carried snapshot
    unchanged: `_armWindowsRestore(reservation, carried.original, carried.expectedText,
    RESTORE_DELAYS.win32_fast)`; otherwise release it (slot → null). A verified write
    followed by a keystroke failure keeps today's contract: the transcript stays on the
    clipboard for manual paste. (Revised 2026-12-07 after verify: re-arming in the verified
    case relied on the guard reading `foreign`, which fails when two consecutive
    transcripts are identical — the guard read `ours` and restored over the transcript the
    user was told to paste manually.)
  - NR-1: all of the above is gated on `platform === "win32"`; macOS/Linux paths and the
    three 1-arg `_restoreClipboard` sites are untouched.
  - **D — tests.** Extend `test/helpers/clipboardWriteVerifier.test.js` for A (carry
    forward on ours / cleared / unknown / unguarded; foreign text → `foreign`; empty text +
    `image/png` → `foreign`; malformed → `fresh`). New
    `test/helpers/clipboardManagerRestore.test.js` loads `src/helpers/clipboard.js` under
    plain `node --test` by intercepting `require("electron")` (stub `clipboard`,
    `systemPreferences`, `app`) and `require("child_process")` (fake `spawn` emitting
    `close` with a scripted exit code), forces `process.platform`, and drives timers with
    `node:test` `mock.timers`. It asserts through `pasteText` / `_restoreClipboard` and the
    stub clipboard's final content, never by reading `_pendingRestore` except where the
    rule is about the slot itself. Required scenarios: (1) T1b-A: X copied inside the
    window, second paste → X ends on the clipboard, not O; (2) chained `ours`: second paste
    carries O → O restored exactly once, first timer never restores; (3) T1b-B: carried
    snapshot + every keystroke path fails → rejects with today's message; new text landed →
    it stays; write did not land → O restored; (4) T1b-C: a superseded entry's timer does
    not null the newer entry; a second paste starting before the first arms → the first
    never arms and O is restored once; (5) NR-1: on `darwin` and `linux` the slot is never
    touched; (6) a 1-arg `_restoreClipboard` performs zero clipboard reads, and a throwing
    `availableFormats()` fails open.
  - TDD: RED observed first — focused suites 63 / pass 56 / fail 7 (scenarios 1, 3b, 4a,
    4b, 4c and the two `planClipboardSnapshot` intervening-copy cases); GREEN 63/63.
  - Verification observed (worker, re-run by parent): focused 63/63; `node --test` 191 /
    189 / 2 (the two pre-existing `extractArchive` environmental failures);
    `npm run typecheck` and `npm run i18n:check` clean; `clipboardWriteVerifier.js` still
    has 0 `require(`. Parent read-back: the reservation sits inside `shouldRestore` and is
    win32-gated.
  - Known limit, out of scope: two `pasteText` calls racing before the first write is
    verified still interleave their `writeTextVerified` retries; scenario 4c starts the
    second paste after the first write verified.
  - Independent verify (2026-12-07, `Risk: item 4`): PASS on C1, C2, A, B, NR-1, NR-4,
    NR-6, no data-losing interleaving found. Mutation testing: 7/10 killed; survivors M4
    (`_takePendingRestore` not cancelling the old timer), M9 (`finally` without the
    "still current" check) and M10 (`pasteText` not passing `availableFormats()` to the
    plan) — tests to be added. Edge case found: identical consecutive transcripts + every
    keystroke path failing re-armed O over the manual-paste transcript → B revised above.
  - Follow-up (same work unit, amended into the T1c commit): B now re-arms only after an
    unverified write; new tests 3d (identical transcripts, verified write, keystroke
    failure → transcript stays), 3e (M4), 3f (M9), 3g (M10). RED 67/66/1 (3d) → GREEN
    67/67; each mutation re-applied and observed failing (M4 → 3d+3e, M9 → 3f, M10 → 3g),
    then reverted. `node --test` 195 / 193 / 2 (the `extractArchive` pair); typecheck and
    i18n:check clean. Parent re-ran the focused suites: 67/67.
  - Commit: `fix(clipboard): carry a pending restore forward only while the clipboard is still ours`
  - [x] work-unit commit recorded: `e1e52f01`
  - [x] `gentle-ai review assess` recorded (2026-12-07): base `cae22ebc`, committed-only,
        5 paths / 873 lines, risk **high** (agent escalation item 4 concurrency +
        `executable_change` on `clipboard.js`), independent verifier required and run
        (PASS). Review granted by the user, lineage `review-3b9079052c81e927`, 3 lenses
        (risk, resilience, reliability), state **approved**, authority **burned**. Reviewed
        boundary advances to `e1e52f01`. 6 non-blocking findings, see "Review findings —
        T1c".

- [x] **T1d — skip the keystroke on an unverified write** (finding 7; also finding 8)
  - User decision 2026-12-07, verbatim: "No pegar (recomendado)". No new notice: NR-2 holds.
  - Depends on T1c (same `pasteText` hunk, uses its reservation settling).
  - On win32, when `writeResult.verified` is false, `pasteText` sends no keystroke, lets
    the T1c `finally` settle the reservation (re-arm a carried snapshot, else release),
    emits the `"Windows paste"` debug record with `method: "skipped"`, and returns
    `{ pasted: false, reason: "clipboard_unverified" }`. Every other path returns what it
    returns today.
  - `src/helpers/ipcHandlers.js` `paste-text` handler: skip AutoLearn `startMonitoring`
    when `result?.pasted === false` — the text never reached the target field, so
    monitoring it would learn from foreign content. Scope extension (+1 file), decided
    with finding 7.
  - Finding 8: the "before trusting it" comment now states the gate it describes.
  - Tests in `test/helpers/clipboardManagerRestore.test.js`: unverified → no `spawn`,
    returns `{ pasted: false, reason: "clipboard_unverified" }`; unverified with a carried
    snapshot → the carried restore is armed and O comes back; verified → the keystroke is
    sent as before. Also the exact sequence T1c-A names: carried O + a write that does not
    land (clipboard keeps T1) + a keystroke path that WOULD succeed → no keystroke, and
    after the restore delay O is back on the clipboard (today it arms with T2, reads
    `foreign` and loses O).
  - TDD: RED 72 / 69 / 3 ((3b), (7a), (7b) resolved `undefined` instead of
    `{ pasted: false, … }`) → GREEN 72/72. (3b)'s premise changed: an unverified write no
    longer sends the keystroke, so it now expects `{ pasted: false }`, no second spawn, and
    O restored. Coverage: (7a) unverified → no spawn + return value; (7b) T1c-A exact
    sequence → O back; (7c) verified → one spawn, resolves `undefined`; (5a)-(5d) NR-1
    return values on darwin/linux unchanged, including an unlanded write there.
  - `ipcHandlers.js`: AutoLearn guard `result?.pasted !== false`, verified by read-back
    (no harness for that file). The renderer (`audioManager.js:2202`) ignores the value,
    so a skipped paste looks like a completed one in the UI — accepted per the user's
    "no notice" decision; the `"Windows paste"` record carries `method: "skipped"`.
  - Verification observed: focused 72/72 (parent re-ran); `node --test` 200 / 198 / 2 (the
    `extractArchive` pair); typecheck and i18n:check clean; verifier module 0 `require(`.
  - Commit: `fix(clipboard): skip the Windows paste keystroke when the clipboard write is unverified`
  - [x] work-unit commit recorded: `f4366811`
  - [x] `gentle-ai review assess` recorded (2026-12-07): base `e1e52f01`, committed-only,
        4 paths / 209 lines, risk **medium** (`executable_change` on `clipboard.js`),
        `review_due: false` / `under_budget`; no independent verifier (no high-risk item).
        No native review run. Reviewed boundary stays `e1e52f01`.

- [x] **T1e — serialize Windows pastes** (T1c-B and the documented known limit)
  - User decision 2026-12-07, verbatim: "Pegados de a uno en Windows, después T2".
  - Route: delegated writer (context backstop). Files: `src/helpers/clipboard.js`,
    `test/helpers/clipboardManagerRestore.test.js`.
  - On win32 only, `pasteText` runs after the previous win32 `pasteText` call has SETTLED
    (resolved or rejected) — it never waits for the previous paste's restore timer. Shape:
    move today's body into an internal `_pasteTextNow(text, options)`; keep a
    `_windowsPasteChain` promise on `ClipboardManager` (initially resolved); `pasteText`
    on win32 chains `_pasteTextNow` after it and stores a never-rejecting continuation so
    one failed paste does not block the next; it returns the call's own result or
    rejection unchanged. On every other platform `pasteText` calls `_pasteTextNow`
    directly (NR-1: no queueing, no behaviour change).
  - Every in-flight interleaving T1c-B describes becomes unreachable through `pasteText`.
    The T1c ownership code (reservation before the write, superseded arming, the
    `finally`'s "still current" check) stays as defence in depth; tests that exercised it
    through overlapping `pasteText` calls (4c, 3f) keep exercising it by calling
    `_pasteTextNow` directly, with a comment saying why.
  - Tests (public interface): a second win32 `pasteText` started while the first is in
    flight (deferred spawn) performs no clipboard read/write until the first settles;
    a first paste that rejects does not block the second, and each caller gets its own
    result/rejection; the T1c-B sequence (first write contended and retrying when the
    second paste starts) ends with O restored exactly once; on darwin/linux two
    overlapping calls are NOT queued.
  - The `"Windows paste"` record's `totalMs` keeps measuring from the start of the
    paste itself (queue wait excluded); queue-wait telemetry, if wanted, belongs to T2.
  - Bounded wait (added 2026-12-07 after the writer flagged that a never-settling paste
    would block every later paste): a queued paste waits for its predecessor at most
    `WINDOWS_PASTE_QUEUE_MAX_WAIT_MS = 15000` (above today's worst case of ~9 s: fast-paste
    2 s + nircmd 2 s + PowerShell 5 s timeouts plus paste delays), then runs anyway and
    `debugLogger.warn`s that the previous paste did not settle. Only the first paste after
    a hang pays the wait; later ones chain on their own predecessor. Test: a predecessor
    that never settles → the next paste starts after 15 s and completes.
  - Revised after verify (2026-12-07): the 15 s cap counts from the moment the
    predecessor STARTED running, not from when this paste was queued. Counting from
    enqueue let a third queued paste start while a slow-but-settling second one was still
    in flight (A, B, C queued together at ~9 s each → `start1 end1 start2 start3 end2
    end3`). Test (8h): that sequence must be `start1 end1 start2 end2 start3 end3`.
    Done (amended into the T1e commit): chain links are `{ started, settled }`; RED 81 /
    79 / 2 ((8h), (8i) saw `start3` before `end2`) → GREEN 81/81; (8i) covers the hung
    predecessor with C queued at t=1 s. Mutations: no cap → (8f)+(8i); no
    `clearTimeout(capTimer)` → (8f)-(8i). `node --test` 209 / 207 / 2 (the `extractArchive`
    pair); typecheck and i18n:check clean. `waitedMs` now measures from the predecessor's
    start.
  - TDD: RED 77 / 72 / 5 ((3f), (4c) `_pasteTextNow is not a function`; (8a), (8b), (8c))
    → GREEN 77/77; bounded wait RED 79 / 78 / 1 ((8f): second paste never started) →
    GREEN 79/79. Coverage: (8a) no clipboard I/O or spawn by the second paste until the
    first settles; (8b) a rejected first paste does not block the second, each caller
    gets its own outcome; (8c) T1c-B sequence → O restored once; (8d)/(8e) darwin/linux
    not queued; (8f) hung predecessor → next paste starts after 15 s with one warn, a
    third paste does not wait; (8g) no stray 15 s timer. (3f)/(4c) now call
    `_pasteTextNow` directly to keep covering the T1c ownership defence. Mutations still
    killed: M9 → (3f); superseded-arming guard → (4b); missing `clearTimeout(capTimer)` →
    (8f)+(8g).
  - Verification observed: focused 79/79 (parent re-ran); `node --test` 207 / 205 / 2 (the
    `extractArchive` pair); typecheck and i18n:check clean; verifier module 0 `require(`.
  - Commit: `fix(clipboard): run Windows pastes one at a time`
  - [x] work-unit commit recorded: `87e2103e`
  - [x] `gentle-ai review assess` recorded (2026-12-07): base `024d5a1a`, committed-only,
        3 paths / 387 lines, risk **high** (agent escalation item 4 + `executable_change`),
        independent verifier run (PARTIAL → cap-from-enqueue fixed and amended). Review
        granted by the user, lineage `review-cb0bb2929368fdf1`, 2 lenses (resilience,
        reliability), state **approved**, authority **burned**. Reviewed boundary advances
        to `87e2103e`. 2 converging non-blocking findings → T1f.

- [x] **T1f — count the queue cap from the predecessor's real start time**
  - Findings `R3-queue-cap-counts-from-observation-not-predecessor-start` and
    `R4-queue-cap-counts-from-handler-not-predecessor-start` (both WARNING,
    `clipboard.js:802-813`): `predecessorStartedAt = Date.now()` is sampled inside the
    `previous.started.then` handler, which runs at enqueue time when the predecessor had
    already started. A paste queued 60 s into a hang still waits the full 15 s, and the
    warn's `waitedMs` understates the hang. No overlap, no data loss.
  - Fix: the link records the predecessor's actual start timestamp (`markStarted` stores
    `Date.now()` where the next paste can read it); the cap timer runs for
    `max(0, WINDOWS_PASTE_QUEUE_MAX_WAIT_MS - (now - predecessorStartedAt))`, and
    `waitedMs` reports `now - predecessorStartedAt` when it fires. Doc comment matches.
  - Tests: predecessor hung since t=0, next paste queued at t=10 s → starts at t=15 s,
    `waitedMs` ≈ 15000; queued at t=60 s → starts immediately (cap already elapsed) with
    one warn whose `waitedMs` ≈ 60000. (8a)-(8i) stay green.
  - Delivered: links carry `startedAt` (set just before `markStarted`); the initial link has
    `startedAt: null` meaning "no cap" (no timer at all — a sentinel like `Infinity`
    would make `setTimeout` fire after 1 ms). TDD: RED 84 / 82 / 2 ((8j), (8k)) → GREEN
    84/84; (8l) locks "no warn after a settled predecessor". Mutations: flat 15000 →
    (8j)+(8k); no `clearTimeout` → (8g)-(8i)+(8l). `node --test` 212 / 210 / 2 (the
    `extractArchive` pair); typecheck and i18n:check clean; parent re-ran focused 84/84.
  - Commit: `fix(clipboard): count the Windows paste queue cap from the predecessor's start`
  - [x] work-unit commit recorded: `52dcb562`
  - [x] `gentle-ai review assess` recorded (2026-12-07): base `87e2103e`, committed-only,
        3 paths / 167 lines, risk **medium**, `review_due: false` / `under_budget`; no
        verifier (no high-risk item). Reviewed boundary stays `87e2103e`.

- [x] **T2 — Slice B: Windows paste telemetry** (TM-1..TM-6)
  - **Delivered 2026-12-07** (delegated writer; two work-unit commits: pure builders, then
    wiring). TDD: module RED = both test files failing to load (`MODULE_NOT_FOUND`); wiring
    RED 113 / 106 / 7 ((9a)-(9g)); GREEN 113/113 (verifier 47, manager 46, telemetry 20).
    `node --test` 241 / 239 / 2 (the `extractArchive` pair); typecheck and i18n:check
    clean; both pure modules 0 `require(`. Parent read-back: every warn payload is built
    from allow-listed record fields; no stderr, error message or transcript reaches
    `debugLogger` (only `textLength`); tests spawn a fake stderr containing
    `C:\Users\someone\…` and assert nothing leaks. Writer decisions accepted: one
    "non-zero exit" warn per paste (last non-zero attempt), so an exit-code fallback logs
    two warns; `restoreSkipReason` domain `foreign` / `no_original`; `pasteId` must match
    `[A-Za-z0-9-]{1,64}`, `windowClass` capped at 256 chars, durations rounded, an
    unexpected keystroke token parses as `unknown`; telemetry calls are wrapped in
    try/catch so logging can never replace a paste's result or break a restore;
    `restoreState: "superseded"` when an unarmed reservation was taken over. Size ~970
    authored lines against ~360-400 estimated, mostly tests (~590) and per-field
    validation — hence the two-commit split.
  - [x] work-unit commits recorded: `cd149c57` (builders + tests), `5741d103` (wiring +
        wiring tests + this record).
  - [x] `gentle-ai review assess` recorded (2026-12-07): base `7a42a484`, committed-only,
        5 paths / 1112 lines, risk **medium** (`executable_change` on `clipboard.js`),
        `review_due: false` / `under_budget`; no verifier (no high-risk item escalated).
        Reviewed boundary stays `87e2103e`.
  - **Reconciled spec (2026-12-07, normative; supersedes the October bullets below where
    they differ).** Requirements quoted verbatim from spec #938:
    - TM-1: "Windows paste path MUST emit TWO correlated structured records per paste via
      `debugLogger` (scope `"clipboard"`, debug level), sharing a common `pasteId`: (a) a
      MAIN record emitted at promise-resolve time with fields `pasteId, method,
      fallbackFrom, fallbackReason, textLength, writeVerified, writeAttempts,
      writeMismatchKind, spawnMs, exitCode, stdoutToken, windowClass, keystroke,
      restoreDelayMs, totalMs`; and (b) a RESTORE FOLLOW-UP record emitted when the restore
      decision is made […] with fields `pasteId, restoreSkipped, restoreSkipReason,
      restoreType`." `writeMismatchKind` domain: `none`/`eol_only`/`empty`/`content`/
      `io_error`. TM-4 applies to both records.
    - TM-2: "Anomalies (unverified write, restore skipped, fallback taken, non-zero exit)
      MUST additionally emit `debugLogger.warn`."
    - TM-3: "`parseFastPasteStdout` MUST NEVER throw." `""`/whitespace → `token: "empty"`;
      non-string/garbage → `token: "unknown"`; `PASTE_OK <class> <keystroke>` →
      `{ token: "PASTE_OK", windowClass, keystroke }`; `token` populates record key
      `stdoutToken`.
    - TM-4: "`buildPasteRecord` MUST enforce a fixed key allow-list; any
      `text`/transcript-like input field MUST be dropped, never emitted; only integer
      `textLength` is allowed."
    - TM-5: "Telemetry MUST log `windowClass` only; it MUST NOT capture or log the
      foreground exe name."
    - TM-6: "This change MUST NOT alter `debugLogger`'s existing file-creation gate (default
      log level stays silent; telemetry is reachable only when the user enables debug
      logging)."
  - **Adjustments against today's code** (T1c-T1f changed `clipboard.js`):
    - TM-1(a) is emitted from the win32 `finally` of `_pasteTextNow`, not only at resolve
      time, so a fully failed paste still logs (finding 4). It replaces the T1d inline
      `"Windows paste"` record (keep the message `"Windows paste"`).
    - `method` is the method whose keystroke ran last (`sendinput` / `nircmd` /
      `powershell`), or `"skipped"` for the T1d path; `fallbackFrom` is the first method
      attempted when a fallback happened, else `null`; `fallbackReason` is an enum
      (`exit_nonzero` / `spawn_error` / `timeout`) of why it was left; `exitCode` and
      `spawnMs` belong to the method that ran last. Each helper records its own attempt on
      `ctx` instead of last-writer-wins `ctx.exitCode` (finding 3).
    - Additive keys on the MAIN record (allow-listed like the rest): `outcome`
      (`pasted` / `skipped` / `failed`), `writeElapsedMs`, `snapshotPlan` (`fresh` /
      `carry_forward` / `foreign`), `restoreState` (`armed` / `superseded` / `released` /
      `rearmed_carried` / `none`) for T1c-C, and `queueWaitMs` (time waited in the win32
      queue; `totalMs` keeps excluding it). Unknown enum input normalizes to `null`.
    - TM-1(b) is emitted by the `_armWindowsRestore` timer callback from the
      `{ restored, reason }` that `_restoreClipboard` returns: `restoreSkipped =
      !restored`, `restoreSkipReason = restored ? null : reason`, `restoreType =
      original.type`. `_restoreClipboard` itself stays unlogged (shared with macOS/Linux,
      NR-1). No follow-up record when no timer fires (superseded/released are in the MAIN
      record's `restoreState`).
    - TM-2 warns: `"Windows paste: write unverified"` (also covers the skipped keystroke),
      `"Windows paste: fallback taken"`, `"Windows paste: non-zero exit"`, `"Windows paste:
      restore skipped"`; each carries only `pasteId` plus the relevant allow-listed enums.
      The existing queue-cap warn gains `pasteId`.
    - `pasteId` is generated in `pasteText` (win32) with `crypto.randomUUID()` in
      `clipboard.js` and passed to `_pasteTextNow` with `queueWaitMs` as an internal third
      argument `meta`; the telemetry module stays require-free (NR-4).
    - Error messages and stderr never enter a record or warn (they can carry user paths);
      only the enums above.
    - The free-form Windows-path `safeLog` lines stay as they are (dev-only console, never
      on disk). Decision 2026-12-07: converting them would add volume and privacy surface
      (PowerShell stderr) without a requirement asking for it; the structured records and
      warns are the packaged-build telemetry.
  - Files: `src/helpers/windowsPasteTelemetry.js` (new; `parseFastPasteStdout`,
    `buildPasteRecord`, `buildRestoreRecord`, frozen `PASTE_RECORD_KEYS`,
    `RESTORE_RECORD_KEYS`), `test/helpers/windowsPasteTelemetry.test.js` (new),
    `src/helpers/clipboard.js`, and wiring tests in
    `test/helpers/clipboardManagerRestore.test.js` (scope extension, same as T1c).
  - Tests: parser cases (complete, empty, whitespace, non-string, garbage, class with
    spaces → documented token choice); `buildPasteRecord` emits exactly
    `PASTE_RECORD_KEYS` with or without input, drops `text` and any unknown key (scenario
    13: `{text:"<transcript>", textLength:12}` → `textLength:12`, no `text`, no transcript
    substring), normalizes unknown enums; `buildRestoreRecord` exact keys. Wiring (spy
    `debugLogger.debug` / `.warn`): a successful fast-paste emits a MAIN record and,
    ~500 ms later, a correlated RESTORE record with the same `pasteId` (scenario 9); a
    fallback sendinput→nircmd yields `method: "nircmd"`, `fallbackFrom: "sendinput"`, its
    exit code, and a fallback warn; every path failing still emits a MAIN record with
    `outcome: "failed"`; an unverified write emits `outcome: "skipped"` plus the
    unverified warn (scenario 10); a foreign clipboard at restore time emits
    `restoreSkipped: true, restoreSkipReason: "foreign"` and a warn; no record or warn ever
    contains the transcript string; darwin/linux emit none of these records.
  - Estimate ~360-400 authored lines (module ~100, its tests ~150, `clipboard.js`
    ~+80/-30, wiring tests ~+60).
  - Original October bullets (superseded where they differ):
  - Route: delegated direct (3 files).
  - TDD: RED first in `test/helpers/windowsPasteTelemetry.test.js`.
  - Deliver `parseFastPasteStdout`, `buildPasteRecord`, `PASTE_RECORD_KEYS`; add `pasteId`,
    the `"Windows paste restore"` follow-up record, and convert the 15 Windows-path
    `safeLog` calls to `debugLogger`.
  - Est. 208-268 authored lines. Depends on T1 (same hunks of `clipboard.js`).
  - Commit: `feat(clipboard): add Windows paste telemetry records`
  - [ ] work-unit commit recorded: _pending_
  - [ ] `gentle-ai review assess` on that commit recorded: _pending_

## Authorized scope
Implementation of Slice A and Slice B as specified above, on branch `build/local-unsigned`.
Push, PR creation and merge remain the user's decision.

## Delivery
Forecast ~518 authored changed lines (A ~280 + B ~238) — above the ~400 budget, which is why
the design mandates the A→B split. Each slice ships as its own work-unit commit, each within
budget with 30-40% headroom. RDD is **on** (global), so each commit is assessed with
`gentle-ai review assess --cwd . --agent claude-code --base-ref <last reviewed boundary> --committed-only --json`.
First boundary: `06af7cdc`.

## Acceptance criteria
Spec #938 scenarios 1-18. Scenarios 5, 7, 9, 14 are not unit-testable and are verified
manually on Windows after both slices land.

## Progress
- 2026-10-04: feature document created; design #939 line references re-verified against the
  working tree (all match). RDD confirmed on. Next: T1.
- 2026-10-04: T1 (Slice A) implemented under strict TDD. RED observed before implementation,
  then GREEN at 26/26. Three files changed: `src/helpers/clipboardWriteVerifier.js` (new),
  `test/helpers/clipboardWriteVerifier.test.js` (new), `src/helpers/clipboard.js` (edited).
  NR-1..NR-5 held: no diff on `pasteMacOS`, `pasteMacOSWithOsascript`, `pasteLinux`,
  `_saveClipboard`, `_writeClipboardWayland`, `_writePrimarySelection`,
  `_readPrimarySelection`; no settings/toasts/locales; `resources/windows-fast-paste.c` and
  `scripts/build-windows-fast-paste.js` untouched; no paste-success claim and no keystroke
  auto-retry. Uncommitted — the parent orchestrator owns the work-unit commit.

- 2026-10-04: parent spot check re-ran the focused suite (26/26) and reviewed the writer's
  three flagged decisions. Accepted `ctx.exitCode`/`ctx.restoreDelayMs` mutation (Slice B's
  record builder replaces it) and the line-budget overage. CORRECTED the third: the guard's
  `clipboard.readText()` now runs only when `expectedText !== undefined`, so the three 1-arg
  macOS/Linux call sites (785, 851, 1171) keep their exact old syscall cost instead of paying
  for a re-read whose result `unguarded` ignores. Tightens NR-1 from "same outcome" to "same
  work". Re-verified after the change: focused 26/26; `node --test` 154/152/2 (same two
  pre-existing `extractArchive` environmental failures); typecheck clean; i18n:check clean;
  NR-4 module load clean.


- 2026-10-08: T1b implemented under strict TDD (RED 41/33/8 → GREEN 41/41). Closes review
  findings 1 (R4-restore-window-snapshot-race), 2 (R3-restore-guard-nontext-foreign) and
  6 (R2-003). Four files changed: `src/helpers/clipboardWriteVerifier.js`,
  `test/helpers/clipboardWriteVerifier.test.js`, `src/helpers/clipboard.js` and this
  document. NR-1..NR-5 held: the carry-forward is gated on `platform === "win32"` and the
  formats read sits behind the same `typeof expectedText === "string"` guard, so
  `pasteMacOS`, `pasteMacOSWithOsascript`, `pasteLinux`, `_saveClipboard`,
  `_writeClipboardWayland`, `_writePrimarySelection` and `_readPrimarySelection` are
  untouched and the three 1-arg `_restoreClipboard` call sites (877, 943, 1293) stay 1-arg
  and still perform zero clipboard reads; no settings/toasts/locales;
  `resources/windows-fast-paste.c` and its scripts untouched; no paste-success claim and no
  keystroke auto-retry. Findings 3, 4, 5, 7 and 8 remain open and are explicitly out of
  T1b's scope. Uncommitted — the parent orchestrator owns the work-unit commit.

- 2026-12-04: T1b committed as `31dc4c01`; `scripts/build-local.js` committed as `82a84dd0`.
  Branch pushed; PR OpenWhispr/openwhispr#3585 opened against upstream `main` with all 8
  branch commits.

- 2026-12-07: T1b review approved (lineage `review-cf45641fc433b4f9`, authority burned).
  All three lenses independently found that the carry-forward can lose a copy the user made
  inside the restore window (finding T1b-A) — a regression against T1 on that path.
  Docs commit `cae22ebc`. User decisions: T1b-A..C now, before T2 ("Ahora, antes de T2
  (recomendado)") → T1c; finding 7 → "No pegar (recomendado)" → T1d. Found while
  preparing T1d: a resolved `pasteText` starts AutoLearn monitoring in `ipcHandlers.js`, so
  a skipped paste must say so in its return value.

## Review findings — T1 (all non-blocking, carried forward as separate work)

The approved receipt stands; none of these opened a correction. Ordered by what actually
matters:

1. **R4-restore-window-snapshot-race** (WARNING, *worsened by this change*,
   `clipboard.js:61-63`). Two dictations starting within ~500 ms: the second `pasteText`
   snapshots while the first restore timer is still pending, so its "original" is the FIRST
   transcript. The first restore sees the second transcript, calls it `foreign` and correctly
   skips; the second restore then writes the first transcript back as the user's clipboard.
   The user's pre-dictation clipboard is lost permanently. The guard cannot detect this — the
   snapshot is already poisoned. Widening 80 ms → 500 ms made this likelier.
2. **R3-restore-guard-nontext-foreign** (WARNING, `clipboardWriteVerifier.js:172-174`).
   The guard only reads `clipboard.readText()`. If the user copies an IMAGE or FILES during
   the restore window, `readText()` returns `""`, the guard classifies it `cleared`, and the
   restore overwrites exactly the third-party content the feature exists to protect. The
   500 ms delay widens this window too. No test covers non-text foreign content.
3. **R2-001** (WARNING, `clipboard.js:771-785`). `method` is chosen before `pasteWindows`
   runs, but `ctx.exitCode` / `ctx.restoreDelayMs` are overwritten last-writer-wins by each
   fallback stage. On a fallback the record pairs the ORIGINAL method with the FALLBACK's
   exit code — the diagnostic can attribute the outcome to the wrong paste path. Slice B's
   record builder should fix this, not inherit it.
4. **R4-telemetry-skipped-on-failure** (WARNING, `clipboard.js:771-785`). The record is only
   emitted after `pasteWindows` RESOLVES. If every fallback fails and PowerShell rejects, no
   record is written — precisely the field failure this change exists to diagnose. Slice B
   should emit from a `finally`/`catch` path.
5. **R3-clipboard-wiring-untested** (WARNING, `clipboard.js:631-649`). All 26 tests cover the
   pure helpers; nothing exercises the wiring. Unproved: `ctx.text` threading on all three
   Windows paths, the `readText()` skip for macOS/Linux (the NR-1 "same work" claim), the
   `foreign` skip returning `{restored, reason}`, and fail-open on a throwing `readText`.
   Cheapest fix: unit-test `ClipboardManager._restoreClipboard` with a stubbed clipboard.
6. **R2-003** (SUGGESTION, `clipboard.js:636-645`). `_restoreClipboard` guards on
   `expectedText !== undefined` while `shouldRestoreClipboard` tests
   `typeof expectedText !== "string"`. A `null` expectedText pays for the re-read and then
   resolves `unguarded` anyway, contradicting the adjacent comment. Use one check.
7. **R1-001 / R3-unverified-write-still-pastes / R4-unverified-write-still-pastes**
   (SUGGESTIONS, `clipboard.js:724-732`). Nothing branches on `writeResult.verified`: an
   unverified write still sends the keystroke, so the Outlook/Teams symptom still occurs —
   now merely diagnosable. NR-5 forbids auto-RETRYING the keystroke; it does not forbid
   SKIPPING it. Worth a product decision.
8. **R2-002** (SUGGESTION, `clipboard.js:724-732`). The comment says "before trusting it"
   but nothing gates on the result; a maintainer could misread it as gating.

## Review findings — T1c (all non-blocking, carried forward as separate work)

- **T1c-A — carried snapshot + unverified write + successful keystroke loses O**
  (WARNING, pre-existing, all three lenses: `R1-carried-unverified-write-arms-wrong-expected-text`,
  `R3-carried-unverified-write-successful-keystroke`,
  `R4-unverified-write-success-arms-with-wrong-expected`; `clipboard.js:1124-1129`). The
  success branch arms O with `expectedText = ctx.text` (T2) while the clipboard still holds
  T1, so the guard reads `foreign` and O is lost; the `finally` re-arm with
  `carried.expectedText` only runs when every keystroke fails. Same at the T1b baseline.
  Closed by T1d (skip the keystroke, let the `finally` re-arm); T1d's tests cover this
  exact sequence.
- **T1c-B — an in-flight reservation is judged before its write lands** (WARNING, not a
  regression; `R1-superseded-inflight-reservation-loses-original`,
  `R4-inflight-reservation-judged-before-its-write-lands`; `clipboard.js:712-715`,
  `clipboardWriteVerifier.js:265-272`). A reservation is published with the transcript it
  is ABOUT to write. A paste that takes it while that write is still retrying reads the old
  clipboard, classifies it `foreign` against the unwritten transcript, snapshots fresh, and
  the original can be lost (worst case when the first paste's retry later lands over the
  second transcript). This is the documented known limit (pastes racing before the first
  write verifies) seen from the reservation side. Candidate systemic fix: serialize win32
  `pasteText` calls (each waits for the previous paste to settle, not for its restore),
  which removes every in-flight interleaving instead of adding another case to the planner.
  → Accepted by the user 2026-12-07 as T1e.
- **T1c-C — ownership decisions invisible in packaged builds** (SUGGESTION;
  `R4-ownership-decisions-invisible-in-packaged-builds`; `clipboard.js:713-716`). The
  `superseded` / `foreign` / `carry_forward` / released outcomes only reach `safeLog`
  (development only). T2 should carry these reasons when it converts the Windows `safeLog`
  calls.

## Review findings — T1b (all non-blocking, carried forward as separate work)

The approved receipt stands; none of these opened a correction. Grouped by root cause, with
the reviewer IDs that converged on each:

- **T1b-A — carry-forward loses an intervening copy** (WARNING, *regression against T1*;
  `R1-carry-forward-ignores-foreign-clipboard`, `R3-carry-forward-discards-intervening-copy`,
  `R4-carry-forward-overrides-intervening-copy`; `clipboard.js:737-744`,
  `clipboardWriteVerifier.js:236-261`). `planClipboardSnapshot` inherits the pending
  snapshot without reading the clipboard; `pending.expectedText` is stored but never used.
  Dictation A pastes T1 and schedules restoring O; the user copies X inside the 500 ms
  window; dictation B cancels A's timer, inherits O, pastes T2, and its restore sees T2
  (`ours`) and writes O over X. At T1 the pending restore would have seen T2, skipped as
  `foreign`, and B would have snapshotted and restored X. The rationale comment ("the
  pending restore would have put that same older content back anyway") is false under the
  T1 guard. Fix: carry forward only when the live clipboard text still matches
  `normalizeForCompare(pending.expectedText)`; otherwise take a fresh snapshot.
- **T1b-B — carried snapshot dropped when the next paste fails** (WARNING;
  `R3-carry-forward-lost-on-paste-failure`, `R4-pending-restore-cancelled-before-rearm`;
  `clipboard.js:738-743`). The pending timer is cleared at snapshot time, before the new
  write; the inherited restore is re-armed only on the success branches of the three
  Windows paths. A throwing write or a rejected fallback chain leaves the transcript on the
  clipboard for good; at T1 the old timer would have fired and restored O. Fix: defer the
  cancellation until the write succeeds, or re-arm the inherited restore from catch/finally.
- **T1b-C — pending slot has no ownership** (WARNING; `R3-pending-slot-clobber-inflight`,
  `R4-timer-clears-newer-pending-slot`; `clipboard.js:1024-1025` and the two equivalent
  nircmd/PowerShell timer blocks). The slot is published only after the paste helper
  succeeds, so a second `pasteText` that starts while the first is still in flight finds it
  empty and snapshots T1 — finding 1 is still reachable on that path. Each timer callback
  also nulls the slot unconditionally, wiping a newer paste's entry. Fix: null the slot only
  if it still holds this timer's entry, and reserve it before the async paste starts.
- **T1b-D — pending-restore wiring untested** (WARNING; `R3-pending-restore-wiring-untested`;
  `clipboard.js:731-747`). The 15 new tests cover only the pure helpers. Unproved: the timer
  clear + reuse on win32, registration on all three paths and null-out on fire, NR-1 (no
  slot use off win32), `availableFormats()` pass-through and its skip for 1-arg callers,
  fail-open on a throwing `availableFormats()`. Same gap as T1 finding 5, now larger.
  Cheapest proof: a `ClipboardManager` test with a stubbed clipboard and fake timers.
- **T1b-E — `build-local.js` argument quoting** (WARNING; `R3-build-local-arg-quoting`;
  `scripts/build-local.js:25-29`). Pass-through args are joined into one shell string for
  `execSync`, so an argument with spaces (for example `-c.directories.output` under a
  profile path with a space) is re-split. Use `execFileSync`/`spawnSync` with an array.
  Outside this feature's scope.

## Next step
2026-12-07 (end of session): Slice A and Slice B are both implemented. T1c `e1e52f01`
(reviewed), T1d `f4366811`, T1e `87e2103e` (reviewed), T1f `52dcb562`, T2 `cd149c57` +
`5741d103`. Remaining: the manual Windows checks of spec scenarios 5, 7, 9, 14 (needs a
real Windows session with debug logging on); T1b-E (`scripts/build-local.js` argument
quoting, outside this feature, not yet authorized). Nothing from 2026-12-07 is pushed; a
push lands every commit since `82a84dd0` in PR OpenWhispr/openwhispr#3585.

Earlier note: T1c (`e1e52f01`, reviewed) and T1d (`f4366811`, assessed medium, not due) are
shipped. Open: T2 (now also carrying T1c-C's ownership reasons into the packaged-build
records), the T1c-B decision (serialize win32 `pasteText` to remove in-flight races), and
T1b-E. Not pushed: `cae22ebc`, `e1e52f01`, `f4366811` and this docs commit; a push lands
them in PR OpenWhispr/openwhispr#3585.

Previous (superseded) next step: T1 and T1b are shipped and reviewed. T1b closed findings 1, 2 and 6 but its carry-forward
introduced T1b-A (a regression on the intervening-copy path) and left T1b-B and T1b-C open;
these three share the `_pendingRestore` wiring and should be fixed together before T2, with
T1b-D (a `ClipboardManager` test with a stubbed clipboard and fake timers) as the proof that
also closes T1 finding 5. Finding 7 (skipping the keystroke on an unverified write) is still
an open product decision. Findings 3 and 4 are Slice B's to fix rather than inherit. T1b-E
is a separate small fix to `scripts/build-local.js`. Then T2.
