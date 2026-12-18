---
name: local-builds
description: Build, run or smoke-test the packaged LocalWhispr app on macOS, or install main over the app in /Applications. Use when asked to try a branch or PR in the real app, smoke-test a change, check that a build starts, or update the user's installed LocalWhispr to main.
---

# Local builds and smoke tests

Full reference: `docs/local-builds.md`. Scripts: `scripts/local/`. macOS only.

## Smoke-test a change (safe to run)

```bash
npm run local:smoke -- <branch-or-commit> --debug-port 9333
```

- Builds in the separate worktree `../localwhispr-build`, so it never touches the checkout you're working in. Only committed changes are built. For uncommitted work, build a stash commit: `npm run local:smoke -- $(git stash create)`.
- Runs the app in the foreground on a new profile in `/private/tmp/localwhispr-smoke.*`, so start it with `run_in_background` and watch its output. The profile path is printed after `==> Profile:`; the debug log is in its `logs/` folder.
- The first build takes a long time (npm ci, about 400 MB of downloads, packing). Later builds of a new commit take a few minutes, and a commit built before starts at once.
- Check a start: the log's `userDataPath` is the smoke profile, `transcriptions.db` appears in the profile, and the log has no `[ERROR]` or `Failed to start`.
- Drive it with CDP on the debug port (`/json/list`, then `Runtime.evaluate` over a WebSocket; `ws` is in `node_modules`). A fresh profile shows onboarding until `localStorage.onboardingCompleted = "true"` is set and the page reloaded.
- Quit it with `pkill -TERM -f "^$HOME/.localwhispr-smoke/apps/.*/MacOS/LocalWhispr"`.
- `--solo` quits the user's installed app for the run and reopens it afterwards. Use it only when the hotkeys matter, and say so, since it closes the app the user is working with.
- Don't use `npm run dev` for this: development builds use another profile name and register as a different URL handler.

## Install main (ask first)

```bash
npm run local:install
```

This quits and replaces the user's daily app in /Applications and upgrades their data in place. Run it only when the user asks for it in this conversation. It backs up the profile to `~/Library/Application Support/localwhispr-backups/` and keeps the old app there as `previous-app/`; `docs/local-builds.md` has the rollback steps.

## Don't

- Don't run `npm run pack` in the user's checkout to get a build; use these scripts.
- Don't copy `resources/bin` between checkouts.
- Don't run `npm run local:setup-signing` yourself: it creates a signing identity in the user's keychain. Suggest it if a build warns that it was signed ad hoc.
- Don't start a second build while one runs; the scripts refuse with "another local build is running".
