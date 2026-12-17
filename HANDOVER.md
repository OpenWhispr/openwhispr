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

Steps 1 to 4 are done; only the smoke test (step 5) is left. The remote branch ends at `ef438ff8`; everything after it is local.

- **Checks (Node 24):** `npm test` passes, 13,354 tests with 0 failures and 33 platform skips. Typecheck, `node scripts/check-i18n.js`, prettier and eslint (0 errors) are clean, and `npm run build:renderer` builds.
- **Migration:** `user_version` 8 (`_foldLocalData`) is covered by `test/helpers/spacesDatabase.test.js`: counts, links, running twice, rollback, the missing local space and non-ASCII casings.
- **Regressions the cleanup found and fixed:** meetings dropped native system audio (macOS tap, Windows helper); every connector action threw; a voice-assistant command came back as plain text when no cleanup could run; chat fork, note undo and the notes mirror called removed columns or methods; Cancel no longer aborted BYOK uploads; Whisper GPU flags could be undefined.
- **Removed:** the remaining Cloud skill backup code, the unused `OPENWHISPR_API_URL` plumbing, and the `better-auth`, `@better-auth/sso`, `agent-base`, `https-proxy-agent` and `espree` dependencies.
- **No OpenWhispr account server is contacted.** The only openwhispr.com addresses left are docs, terms and privacy links, the Salesforce sign-in's static callback page, and an unreachable hosted STT allowlist.

## Continue here

1. **Decide the update feed.** `src/updater.js` still points at `OpenWhispr/openwhispr` releases, unchanged from `main`. Repoint it at this fork's releases or turn auto-update off before shipping a packaged build.
2. **Smoke test** against a disposable profile (a fresh `--user-data-dir` and a temporary `HOME`), never the real one: first launch, settings, local dictation, BYOK, calendar, connectors, meeting capture. Check that an old OpenWhispr Cloud selection moves to the device, and that a previously connected connector asks to be reconnected (logins saved under an account id are not moved). Copy the Electron build of better-sqlite3 back before launching; the tests need the Node build.
3. **Before leaving draft:** delete this file.

Known small leftovers, all inert without accounts: `mode !== "byok"` streaming branches in `ipcHandlers.js`, `connectorManager` policy and `signed_out` states, `sync_status`/`account_id` writes in a few database paths, test stubs for deleted modules, and stale comments and type fields.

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
