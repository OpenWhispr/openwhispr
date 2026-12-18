# Local builds and smoke tests (macOS)

Three npm scripts build the packaged app on your Mac:

| Command                        | What it does                                                                                                  |
| ------------------------------ | ------------------------------------------------------------------------------------------------------------- |
| `npm run local:setup-signing`  | One time. Creates the self-signed "OpenWhispr Local" code signing identity in your login keychain.            |
| `npm run local:install`        | Builds `origin/main` and replaces `/Applications/OpenWhispr.app` with it.                                     |
| `npm run local:smoke -- [ref]` | Builds a branch or commit and runs it on a throwaway profile. Your installed app and its data are left alone. |

The scripts live in [`scripts/local/`](../scripts/local/). They need macOS, Node 24 (`.nvmrc`), the Xcode command line tools and a few GB of disk space.

## How a build works

Every build runs in a separate git worktree next to the repo, `../openwhispr-build` (override with `OPENWHISPR_BUILD_DIR`). It is checked out detached at the commit being built, so:

- your own checkout, its branch and its `node_modules` are never touched;
- you can keep editing while a build runs;
- only committed changes are built.

The first build runs `npm ci`, rebuilds `better-sqlite3` for Electron and downloads the bundled binaries (about 400 MB), which takes a while. Later builds reinstall dependencies only when `package-lock.json`, `patches/` or the Node version change, and recompile only the native helpers whose sources changed.

Each build is stamped with its commit in `Info.plist` (`OpenWhisprGitCommit`):

```bash
defaults read /Applications/OpenWhispr.app/Contents/Info.plist OpenWhisprGitCommit
```

Only one build runs at a time; a second one stops with "another local build is running".

## Signing

Builds are not notarized. With the "OpenWhispr Local" identity in your keychain, every build is signed with it, so macOS sees the same app from build to build and keeps its Microphone, Accessibility and Screen Recording permissions. Without it, builds are signed ad hoc and macOS asks for those permissions again after every install.

`local:setup-signing` asks for your keychain password if macOS needs it. Running it again is safe: it only checks that signing works.

## Install `main`

```bash
npm run local:install
```

It fetches `origin`, builds `origin/main`, quits the running app, backs up your data, installs the new app and opens it. If that commit is already installed it does nothing.

| Option        | Effect                                          |
| ------------- | ----------------------------------------------- |
| `--ref REF`   | Install another branch, tag or commit           |
| `--force`     | Rebuild and reinstall the same commit           |
| `--no-fetch`  | Build from what `origin/main` already points to |
| `--no-launch` | Don't open the app afterwards                   |

Before replacing anything it copies your profile, `~/Library/Application Support/open-whispr`, to `~/Library/Application Support/open-whispr-backups/<date>-<commit>/` (the last 10 are kept) and moves the old app to `open-whispr-backups/previous-app/`.

To roll back:

```bash
pkill -TERM -f "^/Applications/OpenWhispr.app/Contents/MacOS/OpenWhispr"
rm -rf /Applications/OpenWhispr.app
mv ~/Library/Application\ Support/open-whispr-backups/previous-app/OpenWhispr.app /Applications/
```

and, if the data needs to go back too, replace `~/Library/Application Support/open-whispr` with the `open-whispr` folder from the backup you want. A newer build may have upgraded the database, which an older build can't always read.

## Smoke-test a branch

```bash
npm run local:smoke -- feat/my-branch --solo
```

It builds the branch (or reuses an earlier build of the same commit, kept under `~/.openwhispr-smoke/apps/`, last 3) and runs it in the foreground on a fresh profile in `/private/tmp/openwhispr-smoke.*` with debug logging. Ctrl-C quits it. The profile folder is printed at the start and kept afterwards; its `logs/` folder holds the debug log.

| Option           | Effect                                                                                         |
| ---------------- | ---------------------------------------------------------------------------------------------- |
| `REF`            | Branch, tag or commit to build (default: `HEAD` of your checkout)                              |
| `--solo`         | Quit the installed app for the run and reopen it afterwards, so the global hotkeys don't clash |
| `--profile DIR`  | Use and keep this profile folder, for example one where you've finished onboarding             |
| `--rebuild`      | Build again even if this commit was built before                                               |
| `--debug-port N` | Open the Chrome DevTools Protocol on port `N`                                                  |
| `-- ARGS`        | Pass further arguments to the app                                                              |

To try changes you haven't committed, build a stash commit; it changes no branch or ref:

```bash
npm run local:smoke -- $(git stash create)
```

A fresh profile shows onboarding. To skip it, set `localStorage.onboardingCompleted = "true"` in the control panel window (through DevTools, or CDP with `--debug-port`) and reload.

What a throwaway profile doesn't separate from your installed app:

- downloaded models in `~/.cache/openwhispr`;
- the keychain item that encrypts API keys (the keys themselves are in the profile);
- the CLI bridge token in `~/.openwhispr/cli-bridge.json`;
- the `openwhispr://` link handler, which the smoke build can take over until the installed app starts again;
- the global hotkeys, unless you use `--solo`.

## Troubleshooting

- **`[meeting-aec-helper] Unexpected error: The "path" argument must be of type string`** during the build: a known problem with that download script. The build carries on without the echo cancellation helper.
- **The app dies at startup with "Database initialization failed" or a `NODE_MODULE_VERSION` mismatch**: `better-sqlite3` was built for plain Node. The scripts check for this; delete `../openwhispr-build/node_modules/.openwhispr-local-build` to force a fresh install and rebuild.
- **A build says another build is running when none is**: the lock is taken over automatically once its process is gone. If it still blocks, remove `../openwhispr-build.lock`.
- **Full build output**: `../openwhispr-build/.local-build.log`.
- **Don't copy `resources/bin` from your checkout into the build worktree.** Its Swift module cache is tied to the original path, and its compiled helpers come from another branch's sources.
