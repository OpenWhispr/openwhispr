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

- [ ] **T2 — Slice B: Windows paste telemetry** (TM-1..TM-6)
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

## Next step
T1 is shipped and reviewed. Before T2, decide whether findings 1, 2 and 7 become their own
task (they are behaviour, not telemetry) — T2 as specified does not address any of them.
Findings 3 and 4 are Slice B's to fix rather than inherit.
