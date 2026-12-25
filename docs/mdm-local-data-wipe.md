# Wiping OpenWhispr Local Data on Offboarding

When a team member leaves, IT can remove OpenWhispr's local data from their device in three ways:

1. **MDM policy key (`WipeLocalDataOnLaunch`)** — wipes on the app's next launch.
2. **Workspace removal** — when an admin removes a member (or SCIM deprovisions them) from a managed workspace, OpenWhispr wipes on that device and restarts as a fresh install.
3. **MDM scripts** — remove local data folders without opening OpenWhispr (useful when nobody will sign back in to the leaver's account).

## Device policy keys

Deploy these alongside OpenWhispr's other device policy keys (macOS managed preferences for `com.gizmolabs.openwhispr`, `HKLM\SOFTWARE\Policies\OpenWhispr` on Windows, or `/etc/openwhispr/device.json` on Linux):

| Key                           | Type                     | Effect                                                                                                                                                                    |
| ----------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `WipeLocalDataOnLaunch`       | string                   | Any non-blank token string. On launch, if the token differs from the last completed wipe token, OpenWhispr deletes its local data, records the token, and restarts fresh. |
| `WipeLocalDataIncludesModels` | boolean, default `false` | Also delete downloaded local speech/LLM models (`installed-models.json` and model cache folders). Applies to both `WipeLocalDataOnLaunch` and workspace-removal wipes.    |

- **Scope on shared devices:** A device-wide token (`HKLM`, `/etc/openwhispr/device.json`, or a device-level macOS profile) wipes OpenWhispr's data for **every OS user on that device** who launches the app, not only the departing user. On macOS, deploy a user-level configuration profile to target a single user, or pass explicit homes/profiles to the offline scripts.
- **Type validation:** On Windows, `WipeLocalDataOnLaunch` is `REG_SZ` and `WipeLocalDataIncludesModels` is `REG_DWORD` (`0` or `1`). A wrongly typed value makes the device policy invalid, and an invalid or unreadable device policy never triggers a wipe.
- **Clearing the token:** Setting `WipeLocalDataOnLaunch` to an empty string or removing it stops future wipes. Deploying a new token string triggers another wipe.
- **Incomplete wipes:** If any local store cannot be deleted (for example, a file locked by another process), OpenWhispr records `local-data.wiped` with `reason: "incomplete"`, shows an error dialog listing what remained, and exits without marking the token complete. The next launch retries, and launch at login stays on until a wipe completes.
- **Mirrored notes that cannot be removed:** If a note in a user-chosen Markdown folder is locked or unreadable, or the database that lists them is damaged, OpenWhispr retries once on the next launch. After that retry, or right away if the drive is unplugged or the folder is now a symlink, it deletes its database, logs `reason: "incomplete"`, and opens as a fresh install without an error dialog. Those notes stay in the folder and later wipes cannot find them, so check it by hand.

## Workspace removal

When an admin removes a member from a managed workspace (with **Wipe OpenWhispr data on their devices** enabled) or SCIM removes them, the OpenWhispr desktop app detects the removal on its next policy or session check, records the pending wipe, restarts, deletes its local data before any window loads, and shows:

> "Your organization removed this device's OpenWhispr data"

A wipe will **not** trigger when:

- The user simply signs out (plain sign-out never wipes).
- The workspace never managed the account on that device (e.g. a personal workspace).
- The admin unchecked **Wipe OpenWhispr data on their devices** during removal.
- The user was re-added to the workspace before the device reconnected.
- The user had already signed out of OpenWhispr, or their sign-in had expired, when they were removed. A signed-out device never hears about the removal, so its data stays: use `WipeLocalDataOnLaunch` or a script.

> **Personal devices are wiped too.** This wipe follows the workspace account, not MDM enrollment: it covers every computer where the member is signed in to the managed workspace, including their own.

## What is deleted vs. preserved

**Deleted:**

- Local SQLite databases (`transcriptions.db`, `meta-activation.db`, and journals)
- Recordings (`audio/`), default notes (`notes/`), and unmodified mirrored notes inside a user-chosen Markdown folder (user-edited files and non-OpenWhispr files are preserved)
- Settings, encrypted secrets, tokens, caches (`~/.cache/openwhispr` search/yt-dlp data), logs (`logs/`), connectors, skills, CLI files (`~/.openwhispr/cli-bridge.json`, `~/.openwhispr/cli-config.json`), and OpenWhispr temp files
- Chromium storage/cache (`localStorage`, cookies, IndexedDB)
- Launch-at-login entry and (in production builds) the OS keychain master key
- Downloaded models only when `WipeLocalDataIncludesModels` is `true`

**Preserved:**

- Local audit log (`audit/` or configured `AuditLogPath`) — each wipe appends a `local-data.wiped` entry, in `audit/` if `AuditLogPath` does not answer within 5 seconds
- Wipe state record (`local-data-wipe.json`) so the same token does not wipe twice
- Downloaded models by default (so a reassigned device avoids re-downloading them)

## Offline MDM scripts

For devices where the departing user will not launch OpenWhispr again, run the platform script from your MDM tool (Jamf, Kandji, Intune). **Without explicit home/profile arguments, both scripts clean every home under `/Users`, or every profile in the Windows profiles folder (`C:\Users`), that contains OpenWhispr data.** They exit with code `1` when anything was skipped or could not be removed.

```bash
# macOS (run as root; supports Jamf $1-$3 arguments; quits OpenWhispr and removes files as each home's owner)
scripts/mdm/wipe-local-data-macos.sh [--include-models] [/Users/username ...]
```

```powershell
# Windows (run as SYSTEM; skips signed-in profiles and exits 1 for retry after sign-out)
scripts\mdm\wipe-local-data-windows.ps1 [-IncludeModels] [-UserProfile C:\Users\username]
```

> **Note:** The offline scripts remove OpenWhispr's standard app data, cache, CLI files, and temp folders while keeping default audit logs (`audit/`) and models (unless `--include-models` / `-IncludeModels` is passed). On macOS, a home where OpenWhispr is still running 10 seconds after being asked to quit is skipped; re-run the script. On Windows, signed-in profiles (and OpenWhispr files in shared folders while anyone is signed in) are skipped so a live session is not disrupted or raced; re-run after sign-out or deploy `WipeLocalDataOnLaunch`. The scripts do not clean custom user-chosen Markdown notes folders, write `local-data.wiped` audit lines, remove per-user launch-at-login items, or unlock a logged-out user's keychain/Credential Manager (though all encrypted blobs on disk are deleted); they also do not read device policy, so avoid pointing `AuditLogPath` inside OpenWhispr's data folder outside `audit/`. If you need mirrored notes in a custom folder cleaned, deploy `WipeLocalDataOnLaunch` **before** running an offline script—once a script deletes the SQLite database, the mirror's file ledger is gone.
