# HANDOVER: local desktop without OpenWhispr accounts

**Draft. Do not merge. Delete this file before the PR leaves draft.**

PR: https://github.com/johadahl/openwhispr/pull/1 (branch `codex/local-desktop`). This replaces the first handover, written for checkpoint `f979267a`; its scope and remaining steps are carried over below.

## Scope (unchanged)

**Remove:**
- desktop sign-in and account services: hosted inference, sync/backup/sharing, billing, referrals, leaderboards
- workspaces and teamspaces
- administrator policy, including MDM

**Keep:**
- local and self-hosted models
- personal provider credentials (BYOK)
- third-party OAuth and API keys, calendar, connectors
- local CLI, recording, notes, chat
- local Insights, Wrapped, updates

Leave mobile and `model-registry/` unchanged.

## Where it stands

The commit with this file is a work-in-progress checkpoint on top of `f979267a`. It was paused on request, part way through step 2.

- **Typecheck** (`cd src && npx tsc --noEmit -p .`): 4 errors left, down from 151. All four are imports of files deleted in `f979267a`:
  - `src/types/electron.ts:66-74` imports `./sharedDictionary` and `../utils/sharedDictionaryHints`. Delete those imports and every `electronAPI` declaration that uses `SharedDictionary*`, `ScopedSharedHintWords` or `SharedHintWords`, then check `preload.js` has no matching entries.
  - `src/components/ControlPanel.tsx:106` imports `./SharedDictionaryArrivalToastListener`. Delete the import and its JSX use.
- **Main process:** `node --check` passes. `node .superpowers/tools/undef.cjs src/helpers src/models src/config src/utils src/services scripts main.js preload.js src/updater.js` reports 0 findings across 480 files. `.superpowers/` is git-ignored, so that scanner exists only on the machine that made this checkpoint. To rebuild it: an ESLint flat config with `no-undef` and `no-unused-vars` for Node and browser globals.
- **Not run yet:** `npm run build:renderer`, an Electron launch, `npm test`, check-i18n, lint, the full prettier pass.

### Done since `f979267a`

- **Notes:** recorder, owner and lost-note logic no longer depends on an account. Cross-space drag and drop removed. Upload and recording policy checks removed.
- **Local setup and onboarding:** organisation and policy inputs removed (`buildLocalSetupPlan({ profile, spokenLanguages })`). Pending local models are always allowed. `LocalOffInstalledModels` deleted.
- **Settings and pickers:** policy refusals removed from model download, upload, inference config, LLM, skills and CLI panes.
- **Updates:** `updater.js`, `useUpdater` and `SystemUpdates` no longer read update policy. `new UpdateManager()` takes no arguments.
- **Auth leftovers removed from renderer code:** `TestConnectionButton`, `calendarConnect`, `snippetRuntimeContext`, `actionProcessingStore`, `ConversationList`, `useSourceNote`, `chatTurnStore`, `ConnectorLoginRow`, `transcriptionStore`, `ReasoningService`, `fileTranscription`.
- **IPC types:** 170 `electronAPI` declarations in `src/types/electron.ts` that `preload.js` never exposed are removed.
- **Managed (workspace) Anthropic relay removed** from `enterpriseProviderErrors.js`, the enterprise handlers in `ipcHandlers.js` (`test-enterprise-connection`, `process-enterprise-reasoning`, `enterprise-stream-start`) and the renderer (`EnterpriseTextProvider` is now just `EnterpriseProvider`: bedrock, azure, vertex). Personal Anthropic BYOK (`process-anthropic-reasoning`) is untouched.
- **Note write guard removed** end to end: `NoteWriteGuard`, `matchesNoteDestination`, the `writeGuard`/`sharedCloudId` options of `saveNote`, `updateNote`, `createFolder` and `updateNoteWithUndo`.
- **`database.js`:** 22 `{ sql: "1", params: [] }` account-scope stubs removed.
- **Shared dictionary in main:** `_sharedDictionaryHints` and `_dictionaryHotwordHints` removed. `_getDictionaryTiers()` now returns `[personal, [], []]` so its callers and `dictionaryPromptCap` keep their shape.
- **Connectors:** unused `connectorAccountScopeFrom` and its test removed. `connectorIpc.test.js` passes (29/29).
- **Deleted:** `confirmActionFlow` and its tests, `useAskOwner`, `EnterpriseConsoleRow`, `updatePolicyMessage.test.js`, `updaterPolicy.test.js`.

### Partial work from two stopped background agents (review before building on it)

They were stopped mid-task. Their edits are in this commit and are **unreviewed**.

- **Dictionary personal-only:**
  - Files: `DictionaryView.tsx`, `SnippetsView.tsx`, `src/components/dictionary/*` (`DictionaryListPicker.tsx` deleted), locale keys in all 12 languages (about 1,750 lines removed), and the dictionary tests.
  - The agent stopped while rewriting `test/components/dictionaryView.test.js`, so that test is probably incomplete.
  - It had not yet fixed the four type errors above.
- **Meeting recording policy removal:**
  - Files: `meetingRecordingStore.ts`, `meetingModelRecovery.ts`, `MeetingRecordingMount.tsx`, `MeetingSettings.tsx`, `UpcomingMeetings.tsx`.
  - Tests: `meetingSignInRequiredToast.test.js` and `meetingRecordingStoreManagedRoute.test.js` deleted; `meetingStartFailureToast.test.js` added; other meeting tests edited.
  - It stopped while running its tests, so their state is unknown.
  - `meetingRecoveryCandidates.ts` was in its scope but is not modified.

## Continue here

1. **Finish step 1.** Fix the 4 type errors above. Then:
   - Run `npm run build:renderer`.
   - Launch Electron main against a disposable profile (a fresh `--user-data-dir` or a temporary `HOME`), never the real one.
2. **Finish step 2 (auth leftovers in main).** Known remaining items:
   - `retry-transcription` in `ipcHandlers.js` (around line 7004): `accountId` / `assertRetryCurrent()` compare `databaseManager.activeAccountId`, which no longer exists. They are no-ops; remove them, including the `activeAccountId !== accountId` check in the `setImmediate` broadcast (around line 7373).
   - `database.js` `saveTranscription`: `const spokenUnder = null`, the `account_id` insert column, and a dead `if (spokenUnder === null && null) this.claimSignedOutLocalRows()`.
   - The `AUTH_CONTEXT_CHANGED` / `changedDictationAccount` paths around the Sarvam capture (`ipcHandlers.js` around lines 1700-1760, 5215, 12897-12990). Decide whether any of it still means anything without accounts.
   - Calendar scoping helpers in `database.js` (`_calendarLoginScope`, `_calendarScope`, `_calendarEventScope`, `_contactSourcesInScope`): v8 sets `legacy_unattributed = 0` and `account_id = NULL` on every login, so they always pass. Simplify only if it's safe.
   - `connectorIpc.js` / `ipcHandlers.js`: connectors run as the fixed account `local-device` (`LOCAL_CONNECTOR_ACCOUNT_ID`); the `getAccountScope` lambda in `ipcHandlers.js` hard-codes the string.
   - The dead `policyBlocked` / `policyRefusal` props on the model pickers.
   - Run `npx prettier --write src/helpers/ipcHandlers.js` (not run after the last edits).
   - Grep for `workspace`, `teamspace`, `policy`, `authGeneration`, `accountId`, `cloud_id`, `sync` in `src/` and decide each hit.
   - Sync IPC names across `ipcHandlers.js`, `preload.js` and `src/types/electron.ts`.
3. **v7 → v8 migration:** `_foldLocalData()` in `database.js`, run when `user_version < 8`. Test on copies of v7 databases with:
   - several private and team spaces
   - duplicate folder names and subfolders
   - chats, snippets, dictionary and transcripts
   - the "Missing local space" case

   Check counts, links, that running it twice changes nothing, that a failure rolls back, and what becomes visible together. Never test on a live profile.
4. **Cleanup and tests.**
   - Remove obsolete modules, dependencies, docs (including the account, sync, workspace and billing sections of `CLAUDE.md`) and locale keys.
   - Run `node scripts/check-i18n.js`, lint, prettier and `npm test` on Node 24, with better-sqlite3 built for the test runtime.
   - The pre-removal baseline was 19,800 tests: 73 failed, 8 cancelled. Recheck failures on `main` before calling them pre-existing.
   - Tests known to need updating:
     - `test/hooks/useNoteDragAndDrop.test.js` (`onCrossSpaceDrop` is gone)
     - `test/helpers/pendingLocalModels.test.js` (`judgePendingLocalModel` is gone)
     - `test/helpers/enterpriseAiProvidersAzureHosts.test.js`
     - updater, `useUpdater`, `systemUpdates`, `retentionSettings`, `localSetup`, `snippetRuntimeContext`, `noteRecorder`
     - `test/lib/settingsPageOwnerHarness.js`
     - anything that exercised managed Anthropic, `writeGuard` or `matchesNoteDestination`
5. **Smoke test:** first launch, settings, local dictation, BYOK, calendar, connectors, meeting capture. Check that old hosted model selections migrate safely and that no OpenWhispr account server is contacted. Keep the PR a draft until this is done.

## Decisions taken (provisional; there is no spec beyond the PR body)

Each decision is followed by what it costs if it's wrong.

- **One local space:** the internal `space_id` stays, and `getPrivateSpaceId()` returns the one local space.
  - If wrong: a later schema change to drop `space_id` is still possible.
- **Connector logins** are pinned to the local account id `local-device`.
  - If wrong: logins made under an old account id stop showing until reconnected.
- **Every note counts as recorded by the user** (`resolveNoteRecorder({ recordedByUser: true })`).
  - If wrong: transcripts of notes someone else recorded label the user as the note taker.
- **Managed Anthropic, Azure and Bedrock removed;** personal Bedrock, Azure and Vertex are kept.
  - If wrong: anyone who relied on a workspace-managed provider must enter their own keys.
- **Hosted AssemblyAI and Deepgram tokens** are replaced by a `NO_API` failure. Personal keys still work.
  - If wrong: those realtime paths fail until a key is saved.
- **The note-receipt hold is kept.**
  - If wrong: a little dead code.
- **Reset app data deletes `auth-token.bin`.**
  - If wrong: none; the file is unused.
- **Snippet profile variables** (name or email from the account) stay unfilled.
  - If wrong: snippets that used them print the placeholder.
- **Pending local models are always allowed.**
  - If wrong: none without a policy source.
- **Update policy removed;** install-on-quit follows only `installDeferred`.
  - If wrong: MDM can no longer pin or block updates. This is in scope.
- **Gemini Smart output and the AssemblyAI provider rewrite** are always allowed (`providerLlmAllowed: true`; the parameter can be removed later).
  - If wrong: none without a policy source.
- **Lost-note rescue** copies the note without an ownership check.
  - If wrong: none on a single-user device.
- **170 `electronAPI` declarations removed** because preload never exposed them.
  - If wrong: a caller that used one now fails typecheck rather than at runtime.
- **Note write guard removed,** including destination checks for approved teamspace writes.
  - If wrong: none without teamspaces. Note approval cards for "notes others read" can be removed in step 4.
- **`_getDictionaryTiers()` keeps the three-tier shape** with empty shared tiers.
  - If wrong: only extra plumbing, which can be collapsed in step 4.
- **The picker `policyBlocked` / `policyRefusal` props remain** as dead plumbing for step 4.
  - If wrong: only noise.

## Useful commands

```bash
cd src && npx tsc --noEmit -p . ; cd ..
```

```bash
node --check src/helpers/ipcHandlers.js
```

```bash
npm run build:renderer
```

```bash
node --test test/helpers/connectors/connectorIpc.test.js
```
