# Renaming OpenWhispr to LocalWhispr: investigation

Investigated on 2026-12-18 against `origin/main` at `5e49f37a` (this fork after the account removal and the People merge). Nothing has been changed; this is the map of what a rename and a zero-connection build would touch, and what it would cost users.

## Bottom line

- **The installed fork talks to OpenWhispr today without being asked.** It checks OpenWhispr's GitHub releases for updates 3 s after launch and every 4 h, with no way to turn the check off, and polls OpenWhispr's signed model catalog every 15 minutes. On Windows and Linux AppImage an upstream release can install over the fork on quit. Fixing these is independent of the rename and is the most urgent item.
- **Renaming is large but mostly mechanical:** 853 files and 5,619 lines mention OpenWhispr. 2,438 of those lines are UI strings in 12 locales, 1,982 are test fixtures, and only about 400 are in shipped code outside the locales.
- **What the rename costs depends on which name you change.** Changing `appId` and `productName` alone only resets OS permissions; your data stays. Renaming the package `name`, the cache folder or the keychain service orphans the profile, 6.6 GB of models on this Mac and every stored API key, unless a one-time migration runs.
- **Some things will be lost outright:** the founder demo in onboarding, the Yowza brand font, and the `@openwhispr/cli` integration. The OpenWhispr-trained models stay available (section 6). Calendar, Gmail, GitHub and Salesforce sign-in need your own OAuth apps; this fork's builds already lack the IDs, so those rows are hidden today (section 13).
- **Decided 2026-12-18: LocalWhispr is for one user (you), with no migration.** It starts on a fresh profile. Section 12 is the cut-over checklist for this Mac, and the migration and compatibility work in sections 4, 9 and 10 is dropped.
- **Decided 2026-12-18: no auto-update.** The updater is removed, and LocalWhispr updates only through `npm run local:install` (section 14).
- **Decided 2026-12-18: macOS only.** Windows and Linux leave the build; their 133 platform-only files can be deleted ("What macOS only changes").
- **Decided 2026-12-18: register LocalWhispr's own OAuth apps** for Google, Microsoft, GitHub and Salesforce. Their IDs go in the `.env` built into the app (section 13).
- **Decided 2026-12-18: the OpenWhispr- and Gizmo-trained models stay as models you can choose.** Nothing downloads from their repos unless you pick a model, and their names and IDs stay as credit for who made them (section 6).
- **Decided 2026-12-18: clean break from upstream.** LocalWhispr won't merge OpenWhispr again, so the full rename, internals included, is a one-time cost. The trade is that LocalWhispr owns all future maintenance; see "What the clean break changes" below.
- **"Remove every reference" can't be literal:** the MIT licence requires keeping the `Copyright (c) 2024 OpenWhispr Team` notice.

## What the clean break changes

**Easier:**
- **Rename everything in one pass.** No need for a re-runnable codemod or an exception list kept for future merges. Internal identifiers (section 8), test fixtures and docs can all be renamed.
- **Delete rather than rename.** Dead cloud code goes instead of being carried along: 46 files in `src/` and `test/` reference hosted STT, `gizmovoice`, policy headers, the Gemini gateway or `openwhisprCloudModels`. So does the dead "OpenWhispr Cloud" copy (17 strings per locale).
- **Shrink `model-registry/`.** Of its 84 files, `compat/` (40 files) and the publish scripts only exist to stay compatible with OpenWhispr's signed publications. With a frozen catalog they can go; `registry/` and `lib/` stay as the source of the bundled catalog.
- **Rewrite `CLAUDE.md`** for LocalWhispr, and archive `CHANGELOG.md` as OpenWhispr history.

**Harder: LocalWhispr owns what upstream used to fix.** Upstream landed 363 commits in the month before the fork. From now on these are yours:
- Electron and Chromium security updates. The app is on Electron 41; plan a regular upgrade.
- Provider API changes: cloud models retired or renamed by OpenAI, Anthropic, Google and the others, and STT protocol changes. With a frozen catalog, every change ships in an app release.
- Model catalog curation: new local models, hashes and download URLs.
- Platform breakage from OS updates (macOS TCC and accessibility, Wayland compositors, Windows Smart App Control).

Fixes can still be ported by hand from upstream, but after the rename every port needs manual translation.

## What macOS only changes

**Decided 2026-12-18: LocalWhispr is built for macOS only.** Windows and Linux leave the build, and their code can go.

**What can be deleted:** 133 files, about 31,000 lines, exist only for Windows or Linux:
- 32 in `src/`:
  - GNOME, KDE, Hyprland and COSMIC shortcuts
  - the D-Bus service
  - Linux paste and key listeners
  - the Windows key manager, loopback audio and PowerShell helpers
- 11 native helpers in `resources/` (`windows-*.c`, `linux-*.c`, `linux-text-monitor.py`)
- 20 scripts, among them the Windows helper downloads, `verify-linux-sqlite.js`, the Linux launcher and `pe-imports.js`
- 69 tests
- the `win`, `linux`, `flatpak`, `deb`, `rpm` and `nsis` sections of `electron-builder.json`
- `electron-builder.unsigned-win.json`, `resources/nsis/`, `flake.nix`, `flake.lock` and `nix/`

Only 251 of the rename's 5,619 lines are in those files, so deleting them saves little renaming. The bigger gain is what no longer needs deciding or building:
- **The rename list shrinks.** These go: the AUMID, tray GUID, NSIS GUID and Windows Run entry; the D-Bus name; the `open-whispr` launcher and `open-whispr-flags.conf`; the XDG autostart entry; and the compositor shortcut names (section 4).
- **Build blockers go:** the download-only Windows helpers, the MSVC runtime DLLs, Windows signing and Nix (section 5).
- **Runtime downloads go:** the CUDA and Vulkan GPU packs from `OpenWhispr/whisper.cpp`, and llama.cpp's Vulkan packs, are Windows and Linux only (section 2).
- **`CLAUDE.md` loses most of its length**, which is Windows and Linux detail.

**The hard part is the shared code.** 39 files that also run on macOS branch on Windows or Linux 276 times, among them `ipcHandlers.js`, `clipboard.js`, `hotkeyManager.js` and `windowManager.js`. Many of those branches import the platform modules, so deleting a module means editing its callers. Do it in two steps:
1. **Drop the targets** (no risk to macOS): the build config, packaging, download and compile scripts, native sources and their tests. The platform modules stay, but never run on a Mac.
2. **Delete the platform modules one at a time**, each together with its callers' branches, running the tests after each. Deleting them all at once in those large shared files risks breaking macOS code that shares their functions.

Keep `windowsReservedName.js`: despite its name, the notes mirror and skill uploads use it on every platform.

## 1. Scale

| Area | Lines mentioning OpenWhispr | Notes |
|---|---|---|
| `src/locales` (12 × `translation.json`) | 2,438 | About 197 per locale. 17 per locale are "OpenWhispr Cloud" copy that is already dead in this fork and can be deleted. No prompt in `prompts.json` names the brand. |
| `test/` | 1,982 | Fixtures and assertions (bundle IDs, paths, dictionaries). |
| `src/helpers` | 210 | Paths, IDs, D-Bus, URLs, user agents. |
| `model-registry/` | 171 | Schema enum, compat floors, OpenWhispr-hosted model entries. |
| `docs/`, `README`, `CHANGELOG`, `CLAUDE.md` | about 150 | |
| Everything else in `src/` | about 200 | Components, config, stores, models. |
| `scripts/`, `resources/`, `nix/`, `.github` | about 110 | |

Gizmo appears in 24 files: the bundle ID `com.gizmolabs.openwhispr`, the Apple and Azure signing identities, the Windows publisher DN, the trusted Hugging Face publisher list and the `*.gizmovoice.ai` hosted-STT hosts.

## 2. Runtime contact with OpenWhispr and Gizmo

There is **no** telemetry, analytics or crash reporting in the app. `telemetryEnabled` exists but nothing reads it.

### On by default, no user action

| What | Where | When | Can the user turn it off? |
|---|---|---|---|
| Update feed: GitHub releases of `OpenWhispr/openwhispr` | `src/updater.js:47-52`, `electron-builder.json:289-295` | 3 s after launch, then every 4 h. Auto-download defaults to on (`settingsStore.ts:1944`), and the download installs on quit. | **No.** The toggle only stops the download; the check always runs (`updater.js:426`). **Decided: remove the updater** (section 14). |
| Model catalog: `raw.githubusercontent.com/OpenWhispr/openwhispr/model-registry-published` | `src/helpers/registryLoader.js:8-9, 65-68` | 5 s after launch, then every 15 min. Any publication signed by OpenWhispr's key that lists this build's reader **replaces the bundled catalog**, so OpenWhispr can add, retire or re-point models on your installs. | Yes: Settings → Privacy → Model list updates, default on. |
| Background model upgrades from HF `OpenWhispr/ribbon-1` and `oruk/orukeet` | `src/helpers/parakeet.js:206, 876-960`; `parakeetCoreMlCatalog.js` | At launch, for anyone who has these models installed: about 508 MB, plus CoreML bundles on Apple Silicon. | No |

What happens when an upstream release is published:

- **Windows:** with the unsigned config there is no publisher check; with the signed config the expected publisher is Gizmo Labs, which upstream builds match. Either way, upstream installs over the fork on quit.
- **Linux AppImage:** no signature check, so upstream replaces the fork.
- **macOS:** Squirrel.Mac refuses the install because the signer differs. The check and the download still happen every time.

### Only when the user acts

- **Local setup in onboarding** pre-picks Ribbon 1 (English and European languages) and OpenWhispr Text Edit 2B, both on Hugging Face under the OpenWhispr org. On Windows it also pulls the signed llama Vulkan pack from `OpenWhispr/openwhispr` releases (`localSetupTable.json:5-13`, `useLocalSetupDownloads.ts:108`).
- **GPU packs** (whisper CUDA/Vulkan) come from `OpenWhispr/whisper.cpp` releases (`whisperCudaManager.js:57`, `whisperVulkanManager.js:58`). The request also sends `GITHUB_TOKEN`/`GH_TOKEN` from the environment if either is set.
- **Links that open the browser:** `openwhispr.com/terms` and `/privacy` (onboarding), `docs.openwhispr.com` (help citations, Integrations, CLI pane), the GitHub repo (Help menu, star nudge), Discord, and `support@openwhispr.com`. The in-app help is bundled and fetches nothing.

### Dead code to delete rather than rename

These reach OpenWhispr hosts but nothing calls them in this fork:

- Hosted STT managed origins `orukeet.gizmovoice.ai`, `orukeet.openwhispr.com` and `inference.gizmovoice.ai` (`hostedSttProtocol.js:7-35`). The route still works against a URL the user types.
- The Gemini gateway allowlist (`geminiLiveStreaming.js:94-114`).
- `policyRequestHeaders.js` (`x-openwhispr-*` headers).
- The `openwhispr.com/auth/desktop-callback` fallback (`oauthLoopbackFlow.js:6`).
- `openwhisprCloudModels` in the catalog.
- Leftover CSP hosts in `src/index.html:17`: `lh*.googleusercontent.com` and two Vercel blob stores.

## 3. Third parties the user never opted into

The goal says none of these should happen without consent. Today they do:

| What | Where | What leaks |
|---|---|---|
| **Gravatar** | `PersonAvatar.tsx:38-50` | The MD5 of every email address shown: attendees, People, note participants (Apple Calendar attendees included). Always on. |
| **Qdrant anonymous telemetry** | `qdrantManager.js:119-130` | The generated config lacks `telemetry_disabled`. Qdrant's documented default sends usage stats to `telemetry.qdrant.io` from the first chat turn or note search. Fix: add `telemetry_disabled: true` or `QDRANT__TELEMETRY_DISABLED=true`. |
| **Chromium Hunspell dictionaries** (Google CDN) | `windowConfig.js` | Spellcheck is left on in the pill, agent, notification and permission-guide windows. Likely downloads on Linux, possibly on Windows. Based on Electron's documented behaviour; not observed. |
| **Fallback model downloads** at launch or first use | `main.js:1218-1228` (k2-fsa diarization); `localEmbeddings.js` (MiniLM from HF) | Only when not bundled. The per-platform `prebuild:*` chains don't bundle MiniLM. |
| **yt-dlp `--update-to nightly`** | `urlAudioDownloader.js:392-430` | During a YouTube import, at most once a day. |
| **Tinfoil model list** | `tinfoilCatalog.js:45` | Opening the Tinfoil tab fetches the list without a key. |
| **The brand sent to chosen providers** | `downloadUtils.js:13`, `urlAudioDownloader.js:29` (user agent `OpenWhispr/1.0`); `githubApi.js:18` (user agent); `zoomScribeProtocol.js:14` (tracking ID `zoom_ai_community_openwhispr_<uuid>`); `cortiTranscription.js:80` (`openwhispr-<uuid>`); referral UTM links for Corti and Tinfoil | Every Chromium request also carries `OpenWhispr/<version>` in Electron's default user agent. |

BYOK speech and LLM providers, calendar sync and connectors only run when the user sets them up, so they fit the "explicitly approved" rule.

## 4. Identity: which name controls what

| Name | Today | What it decides |
|---|---|---|
| `package.json` `name` | `open-whispr` | The production **userData folder** (`~/Library/Application Support/open-whispr`, `%APPDATA%\open-whispr`, `~/.config/open-whispr`); the Linux executable, `.desktop`, deb/rpm name and libsecret app name; the updater cache. |
| `productName` | `OpenWhispr` | The `.app` and install-folder names and the AppImage name. Through `app.setName("OpenWhispr")` (`main.js:285`) it also names the **macOS Safe Storage keychain item**. On this Mac that item is `OpenWhispr Safe Storage`; I checked. |
| `appId` | `com.gizmolabs.openwhispr` | The macOS bundle ID (TCC permissions, defaults domain, keychain ACLs, Squirrel updates), the NSIS GUID (UUIDv5 of appId, so a new appId means a side-by-side install) and the Flatpak ID. |
| Hard-coded constants | see below | Only matter if renamed. |

The hard-coded constants:

- Windows AppUserModelId `com.gizmolabs.openwhispr` (`main.js:57`, `autoStartPolicy.js:9`) and the tray GUID (`tray.js:11`).
- The keyring entry: service `OpenWhispr`, account `secrets-master-key` (`secretCrypto.js:7-8`). It exists on this Mac.
- `~/.cache/openwhispr`, which holds 6.6 GB of models on this Mac.
- `~/.openwhispr/cli-bridge.json`.
- `C:\ProgramData\OpenWhispr`.
- The D-Bus name `com.openwhispr.App` and the `openwhispr://` URL scheme.
- The GNOME, KDE, Hyprland and COSMIC shortcut names.
- `open-whispr-flags.conf`.
- The calendar listener's bundle ID `com.openwhispr.calendar-listener`.
- `OPENWHISPR_*` environment variables persisted in the userData `.env`.

### What an existing install loses

**(a) Rename only `appId`, `productName` and visible strings, and pin userData to `open-whispr`.** This repeats the 1.7.0 bundle-ID change (`com.herotools.openwispr` → `com.gizmolabs.openwhispr`). Data stays. What resets:

- **macOS:** Microphone, Accessibility, Screen Recording, System Audio, Calendars, Automation and Notifications permissions. There's a one-time keychain "allow" prompt. The login item and menu-bar position reset. The old app stays in /Applications, and both apps claim `openwhispr://`.
- **Windows:** the new app installs beside the old one unless `nsis.guid` is pinned to the old GUID. Taskbar pins, notification settings and the login Run entry reset.
- **Linux:** portal approvals (GlobalShortcuts, RemoteDesktop paste token, screencast) and the autostart toggle reset.

Two follow-ups:

- The re-grant dialog (`postMigrationDetector.js`) won't fire again: nearly every Mac already has its `.bundle-migrated` marker. It needs a new marker name.
- `.system-audio-permission` would wrongly report "granted".

**(b) Also rename userData, cache, keyring and other storage names.** Everything above, plus everything below is orphaned unless a migration runs before `main.js:103`:

- **Gone for good:** the database, Local Storage (almost every setting), `.env` (hotkeys, model choices), skills, meeting recordings, voice clips and connector logins.
- **Re-downloadable:** the model cache, 6.6 GB on this Mac.
- **Every stored API key and connector token:** renaming the keyring service makes `_initKeychain` generate a fresh master key and overwrite `master-key-backup.enc`, after which nothing in `secure-keys/` or `connectors/` decrypts (`secretCrypto.js:72-88`). The migration must read the old item before the new code touches anything.
- **A plain folder copy is not enough:**
  - `voice_clips.file_path` stores absolute paths and `_insideClipsDir` rejects anything outside the new folder, so every People voice clip becomes unreadable (`voiceClips.js:406-409`).
  - `note_mirror_files.base_path` is absolute too, so "Save notes as files" would rename every file `edited-…` and write new copies (`markdownMirror.js:429-438`).
- **Old uninstallers delete the models folder:** NSIS (`installer.nsh:41-46`) and deb `after-remove.sh` remove `~/.cache/openwhispr/models`. If LocalWhispr still used that path, removing OpenWhispr would delete LocalWhispr's models.
- **Both apps can run at once:** the single-instance lock is per userData folder, so old and new compete for hotkeys and the D-Bus name.

**On this Mac** the profile is 9.2 MB and was created yesterday. **Decided: no migration**, because LocalWhispr has one user. Rename every storage name outright and follow the cut-over checklist in section 12. Everything in (b) then applies once, by hand, instead of through migration code.

### External configs that break with a full rename (mostly Linux)

- **Commands users bound in their compositor:** `open-whispr --toggle-dictation` and similar, plus scripts calling the D-Bus API. Mitigate by shipping an `open-whispr` alias and keeping a second D-Bus name for a while.
- **Shortcuts the app wrote itself** are matched by the old D-Bus string, so the new app won't recognise or remove them:
  - GNOME custom keybindings under `…/custom-keybindings/openwhispr*`
  - KDE component `openwhispr`, which then fails the conflict pre-check
  - Hyprland `openwhispr-binds.conf` and the `source =` line in the user's config
  - COSMIC "OpenWhispr Toggle" entries

  These need pruning code; `removeRetiredAgentKeybinding` in `gnomeShortcut.js:163` is the precedent.
- **Environment variables** like `OPENWHISPR_MODEL_REGISTRY_MODE=bundled`: the `.env` is rewritten from a list of persisted keys, so a renamed key silently drops the user's privacy choice. Read both names for a while.
- **NixOS** `programs.openwhispr` configs stop evaluating without a rename alias.

## 5. Build and release independence

The fork's release workflows were removed in `12863e21`; only `ci.yml` remains. To build without OpenWhispr (macOS only, decided, so the Windows and Linux blockers are gone):

| Blocker | Fix |
|---|---|
| `whisper-server` comes only from `OpenWhispr/whisper.cpp` release `0.0.12`, and every `prebuild*` fails without it (`download-whisper-cpp.js:19, 203-206`). | Build upstream `ggml-org/whisper.cpp`. **Unknown:** whether OpenWhispr's fork carries code patches; the app only uses stock `whisper-server` flags. |
| The AEC helper downloads the newest OpenWhispr tag. The source and build script (`native/meeting-aec-helper`, `build-meeting-aec-helper.js`) exist but aren't wired into any chain. | Wire it in. There is also a `t.binary` bug at `download-meeting-aec-helper.js:102`. |
| The Yowza brand fonts come from the private `OpenWhispr/brand-assets` repo under a commercial EULA, using your `gh auth token` silently. | Remove it; the UI falls back to Noto Sans. |
| Signing is configured as Gizmo Labs (`electron-builder.json:174-175, 195-201`; `sign-windows-binaries.ps1:20`). `test/scripts/afterSign.test.js:242` hard-codes the Gizmo DN. | Your self-signed certificate, as `scripts/local` already uses. Without auto-update, no Apple Developer ID or notarization is needed. Windows signing goes with Windows (macOS only, decided). |
| Model registry signatures: OpenWhispr holds the Ed25519 key; its public keys are in `src/models/registryTrustedKeys.json`. | **Freeze:** default to bundled and replace the trusted keys, so no outside publication is ever accepted. Or **self-host:** your own key and published branch, re-pointing `registryLoader.js:9`, `sync-model-registry.mjs:24-26`, `published.cjs:5` and `publish.cjs:24`. |
| `extraResources` bundles whatever `.env` exists at build time (`electron-builder.json:105`). | It now carries LocalWhispr's OAuth client IDs on purpose (section 13). Keep everything else out of it: personal keys or debug flags in it would ship. |

## 6. OpenWhispr-trained models

| Model | Status | Licence | If cut |
|---|---|---|---|
| **Ribbon 1** (`OpenWhispr/ribbon-1`) | Onboarding default for English and European users; recommended; first tab | AGPL-3.0 | NVIDIA `parakeet-tdt-0.6b-v3` from k2-fsa: same 25 languages, likely slightly worse dictation. |
| **OpenWhispr Text Edit 0.8B/2B/4B** (`OpenWhispr/openwhispr-text-edit-*-GGUF`) | 2B is the onboarding cleanup default and the provider's default tab | None declared in the catalog | Base Qwen 3.5 2B (bartowski) with the generic cleanup prompt. Expect **noticeably weaker cleanup on small local models**: the tuned profile (one-line prompt, 600-word chunks, output check) only applies to these models. |
| **Cohere Transcribe 2 / Nano** (`whisperian/*`) | Nano is the onboarding default for ja, zh, ko, ar, vi | Apache-2.0 | `whisperian` is probably OpenWhispr-run but unconfirmed. Alternative: legacy Cohere 03-2026 from k2-fsa (2.7 GB, no language detection) or Whisper. |
| **Orukeet**, **Fourier 2B** (`oruk/*`) | Optional | CC-BY-SA; **CC-BY-NC** | Fourier's non-commercial licence rules it out of a product you sell. |

**Decided 2026-12-18: keep them as models you can choose.** All of them stay in the catalog, including Gizmo's `oruk` models and the `whisperian` Cohere builds. What changes is that nothing reaches OpenWhispr's or Gizmo's Hugging Face repos unless you picked the model:

- **Downloads only on your choice.** A model downloads when you pick it in Settings or accept it among onboarding's recommendations. Hugging Face serves the files, but the repos are OpenWhispr's and Gizmo's, so they see the download counts.
- **No unasked downloads at launch.** Today, at launch, the app:
  - re-downloads Ribbon and Orukeet whenever the catalog lists a newer file (`hasDesktopUpgrade`)
  - on Apple Silicon, fetches a CoreML build of any downloaded Parakeet-type model in the background: from `OpenWhispr/ribbon-1` for Ribbon, and from `FluidInference/*-coreml` on Hugging Face for NVIDIA's Parakeet models (`parakeet.js:840-870`)

  With the catalog frozen to the bundled copy, the re-download has nothing newer to fetch. Keep the CoreML builds, since they run on the Neural Engine and are the fast path on your Mac, but fetch them as part of the download you start, not as a separate job at launch.
- **Their names stay.** They credit who made the model, like "Qwen" or "Gemma", and the IDs name downloaded files and saved choices. So the rename needs an exception list after all, for:
  - the model IDs (`openwhispr-ribbon-1`, `openwhispr-text-edit-*`)
  - the "OpenWhispr" provider tab (`openwhispr-local`)
  - the model descriptions ("OpenWhispr's fast 25-language speech model")
  - the download URLs
  - the trusted publishers `OpenWhispr`, `gizmolabs`, `oruk` and `whisperian`, which the download check needs
  - the tuned cleanup profile in `cleanupPromptProfiles.ts`
- **Licences** only matter if LocalWhispr is ever distributed. In particular, Fourier 2B's non-commercial licence (CC-BY-NC) would rule it out of anything sold.

**Decided 2026-12-18: onboarding keeps them as its defaults.** It still recommends:
- Ribbon 1 for English and European languages
- Text Edit 2B for cleanup
- Cohere Transcribe 2 Nano for Arabic, Japanese, Korean, Vietnamese and Chinese

You see and confirm these rows before anything downloads, so the choice stays with you, and `localSetupTable.json` needs no change. Open models (Parakeet, Qwen 3.5 2B, Whisper) stay one pick away in Settings.

## 7. Branding, text and legal

- **Licence:** keep `LICENSE` with its OpenWhispr copyright; add your own copyright and a NOTICE. Bundled third-party licences (MediaRemoteAdapter and the rest) stay as they are.
- **Trademark:** renaming away from "OpenWhispr" and its logo is the right call for a redistributed fork. Check "LocalWhispr" for collisions before committing, particularly with the "Wispr Flow" dictation app.
- **Assets to replace:**
  - App icon set: `icon.icns`, `.ico`, `.png`, `iconTemplate@3x.png`, `logo.svg` and the Icon Composer file `openwhispr.icon` (compiled to `Assets.car`)
  - `CFBundleIconName: "openwhispr"` and the five macOS permission strings in `electron-builder.json`
  - `onboarding-notes-meeting-detected.webp`, which shows the OpenWhispr icon
  - The DMG title and the Windows publisher
- **The founder demo must go:** onboarding shows a photo and the line "Hey, I'm Gabe, the founder" (`DemoStep.tsx:29, 89`; `onboarding.rehaul.dictationDemo.founder`). Keeping a real person's face and name in someone else's product isn't acceptable.
- **UI strings:** about 197 per locale × 12. Most are a mechanical substitution. Review possessives ("OpenWhispr's"), German compounds ("OpenWhispr-Hilfe") and the Arabic, Japanese and Chinese strings. Deleting the dead Cloud copy first shrinks the job.
- **The default assistant name and wake word is "OpenWhispr"** (`settingsStore.ts:1805`, `agentName.ts:5`), and no UI changes it any more. Renaming changes what every user says ("Hey LocalWhispr"), and speech models may hear "Local Whisper". The name is auto-added to the dictionary, but `ensureAgentNameInDictionary` never removes the old word, so existing users keep a stale "OpenWhispr" entry.
- **Terms and Privacy links** in onboarding point to OpenWhispr's legal pages. A distributed product needs its own pages, or no links.
- **The CLI:** Integrations → CLI tells users to install `@openwhispr/cli`, which is OpenWhispr's npm package; its source isn't in this repo. Its agent skill points at `api.openwhispr.com`. Either drop the pane and skill, or write your own CLI. The bridge file path is what that external CLI reads.

## 8. Internal identifiers (source cleanliness, not user-visible)

- **Tool names and markers sent to LLMs:** `search_openwhispr_help`, `read_openwhispr_help`, `get_openwhispr_context`, and the caret markers `__OPENWHISPR_CARET_*__`. Safe to rename together (`productHelpTools.ts`, `prompts.ts`, `prompts/registry.ts`, `caretResponse.ts`, i18n tool labels).
- **Persisted values** need a migration or must be left alone:
  - provider and mode values `openwhispr` and `openwhispr-local`
  - `openwhispr:snippet-editor-expanded`
  - the IndexedDB name `openwhispr-recording-spool`
  - the scrypt salt `openwhispr-paid-key-check`
  - `com.openwhispr.paste-session`, which must change in the JS and the Swift helper together
- **In-memory names** like `openwhispr-models-cleared` events are free to rename.
- **Self-detection:** `installedApps.js:7` hides apps whose name contains "openwhispr". Add "localwhispr" and keep the old token.
- **Tests** (1,982 lines), `docs/`, `CLAUDE.md` (which is mostly about OpenWhispr and should be rewritten for the fork), `CHANGELOG.md` (history; keep it as an archive or start a new one) and `.oss-scanner/threat_model.md`.

## 9. Consequences ranked by user impact

With one user and no migration (decided), items 1, 6 and 8 shrink to the one-off steps in section 12. Item 5 is a single re-grant on this Mac.

1. **Losing secrets and data if storage names change without a migration.** Silent, permanent, and every API key and connector login goes with it. Avoid by keeping the storage names, or by a migration that reads the old keychain item first and rewrites the absolute paths.
2. **No more upstream fixes (decided: clean break).** Upstream merges are off the table, so the rename has no ongoing merge cost (72% of last month's upstream commits touched a renamed file). In exchange, security updates, provider API drift and model curation are LocalWhispr's to handle (see "What the clean break changes").
3. **"OpenWhispr" still shows in the model pickers (decided: its models stay selectable).** Model names, descriptions and the provider tab keep the name. Moving the defaults to open models would cost noticeably weaker cleanup and slightly weaker English and European dictation (section 6).
4. **Integrations need your own OAuth apps (decided: register them).** This is already true of this fork's builds, since the IDs were only injected by the deleted release workflows. With Google in production but unverified, connecting shows a warning screen each time. Section 13 has the setup.
   - **Google:** calendar and `gmail.send` are sensitive scopes. In the "Testing" publishing status, refresh tokens expire after 7 days, so users reconnect weekly. "In production" without verification avoids that but shows Google's unverified-app warning and caps the app at 100 users.
   - **Microsoft, GitHub and Salesforce** are free to register. Some Microsoft work tenants need admin consent.
5. **Re-granting every macOS permission once.** Unavoidable with a new bundle ID; it happened at 1.7.0 too. On your own Mac, a stable signing certificate keeps it to once. The local scripts sign with "OpenWhispr Local", and renaming that certificate also counts as a change.
6. **Stale OS leftovers on Linux and Windows:** shortcuts, autostart entries, URL handlers, side-by-side installs, old uninstallers deleting shared model folders. Handled by cleanup code and by not sharing paths with the old app.
7. **Losing the CLI integration, the brand font and the wake word users know.** Cosmetic, but visible.
8. **No auto-update at all (decided):** the updater is removed, and LocalWhispr updates only when you run `npm run local:install` (section 14).

## 10. Recommended sequence

1. **Stop the outbound traffic now, on the current name.**
   - Remove the updater (decided); `npm run local:install` is the update path (section 14).
   - Default the model catalog to bundled and replace the trusted keys.
   - Stop the background Ribbon/Orukeet upgrades.
   - Set `telemetry_disabled` for Qdrant.
   - Make Gravatar opt-in or remove it.
   - Turn spellcheck off in every window, or set a local dictionary URL.
   - Neutral user agent and no Zoom or Corti brand IDs.
   - Delete the dead OpenWhispr-host code listed in section 2.

   This delivers "zero connections" without the rename and has no data-loss risk.
2. **Make the build independent and macOS only:**
   - drop the Windows and Linux targets (step 1 in "What macOS only changes")
   - build upstream whisper.cpp
   - wire in the AEC helper
   - remove the brand fonts
   - sign with your own certificate
   - make `scripts/local` stop needing the "OpenWhispr Local" certificate name
3. **Keep the OpenWhispr models selectable (decided):**
   - download them only when picked
   - fetch CoreML builds with the download instead of at launch
   - keep their names, IDs and URLs out of the rename

   Section 6 has the details.
4. **Rename the product and OS identity:**
   - `appId` `com.localwhispr`, `productName`, package `name`
   - the `openwhispr://` protocol (the AUMID, tray GUID, NSIS, D-Bus, launcher and Linux names go with those platforms)
   - icons, strings, legal links, the founder demo, the default assistant name
   - **no migration (decided):** rename every storage name outright: package `name`, cache folder, keyring service, D-Bus name, `OPENWHISPR_*` variables, the CLI bridge path. Build none of the compatibility code: no `open-whispr` executable alias, no second D-Bus name, no reading both env var names, no pruning of old shortcuts, no re-grant dialog. Section 12 covers the one Mac this runs on.
   - the bundle-ID migration dialog (`postMigrationDetector.js`, `PostMigrationOnboarding.tsx`) has no purpose on a fresh profile and can be deleted. Older OpenWhispr profile upgrades (account-data fold, cloud-selection move, retired-prompt sweep, legacy model folders) become dead weight too. They can go later, after checking each one adds nothing to a fresh database's schema.
   - `scripts/local/` (untracked in the main checkout) is renamed with the rest: `OpenWhispr.app`, the `open-whispr` profile path, `OPENWHISPR_*` variables, the `OpenWhisprGitCommit` Info.plist key, and the "OpenWhispr Local" certificate name
5. **Rename internals in the same release, in one pass** (clean break decided). Delete dead cloud code, `model-registry/compat` and the publish scripts first, so less has to be renamed. Then rename tool names, markers, event names, test fixtures and docs. Persisted values (section 8) only change together with the migration.

## 11. Decisions needed

1. ~~**Will you keep merging upstream OpenWhispr?**~~ **Decided 2026-12-18: no, clean break.** Rename everything, internals included.
2. ~~**Will existing OpenWhispr users install LocalWhispr?**~~ **Decided 2026-12-18: no, just you, no migration.**
3. ~~**The OpenWhispr-trained models:** keep downloading, mirror, or replace?~~ **Decided 2026-12-18: keep them as models you can choose** (section 6). Onboarding keeps recommending them by default.
4. ~~**Updates:** own releases, or no auto-update?~~ **Decided 2026-12-18: remove the updater.** `npm run local:install` is the update path. No Apple Developer ID or notarization is needed; the self-signed certificate is enough (section 14).
5. ~~**Integrations:** register your own OAuth apps, or go without them?~~ **Decided 2026-12-18: register LocalWhispr's own OAuth apps** (section 13). Google's app is published unverified, which avoids the weekly reconnect.
6. ~~**Windows and Linux:** are they still build targets?~~ **Decided 2026-12-18: macOS only.** Drop the targets first, then delete the platform code module by module ("What macOS only changes").

## 12. Cut-over checklist for this Mac

On this Mac, the OpenWhispr build owns these:

| Item | Location | Size or contents |
|---|---|---|
| Profile | `~/Library/Application Support/open-whispr` | 9.2 MB |
| Downloaded models | `~/.cache/openwhispr` | 6.6 GB |
| Keychain items | `OpenWhispr Safe Storage` and `OpenWhispr` / `secrets-master-key` | Keys for your stored secrets |
| CLI bridge | `~/.openwhispr/` | |
| Profile backups | `~/Library/Application Support/open-whispr-backups` | Written by `local:install` |
| Smoke-test builds | `~/.openwhispr-smoke` | |
| The app | `/Applications/OpenWhispr.app` | |

1. **Before the switch**, note which API keys and providers you use; they don't carry over. If anything in the current profile is worth keeping, export it from the app first: notes as files, transcripts by copy. Copying the profile folder by hand breaks voice clips and the notes mirror (section 4b).
2. **Quit OpenWhispr** and turn off its launch at login.
3. **Move the models instead of downloading them again:** `mv ~/.cache/openwhispr ~/.cache/localwhispr`. It's the same volume, so the move is instant. Qdrant's index inside it is rebuilt on first search. Skip this if the cache folder isn't renamed.
4. **Create the new signing certificate** if it's renamed (for example "LocalWhispr Local") with the renamed `scripts/local/setup-signing.sh`. Then install with `local:install`.
   - Before installing, put the OAuth client IDs in the durable `.env` that `scripts/local` copies into each build (section 13).
   - Then connect each integration once from Settings.
5. **First launch of LocalWhispr:**
   - go through onboarding
   - grant Microphone, Accessibility, System Audio, Screen Recording and Calendars when asked
   - re-enter API keys
   - reconnect any connectors
6. **Once it works, remove OpenWhispr's leftovers:**
   - `/Applications/OpenWhispr.app` (or the `previous-app` copy kept by `local:install`)
   - `~/Library/Application Support/open-whispr` and `open-whispr-backups`
   - `~/.openwhispr`, `~/.openwhispr-smoke` and the `../openwhispr-build` worktree
   - the two keychain items, from Keychain Access
   - its TCC permissions: `tccutil reset All com.gizmolabs.openwhispr`, which removes every permission that bundle ID holds
   - the "OpenWhispr Local" certificate, if a new one replaced it
   - `~/Library/{Caches,HTTPStorages,Preferences,Saved Application State}/com.gizmolabs.openwhispr*`

   `scripts/complete-uninstall.sh` already covers most of these. It is itself one of the files to rename, so run it before renaming.
7. **Update the memory note** about local builds (`local-smoke-test-bundle`), which names the old paths.

## 13. Your own OAuth apps

**Decided 2026-12-18: register LocalWhispr's own OAuth apps.** Each integration's Settings row stays hidden until its values are set, so you can add them one at a time and skip any you don't use. Slack and Linear need nothing here: you paste your own Slack user token or Linear API key into their rows.

| Integration | Register | Settings in `.env` | What the app asks for |
|---|---|---|---|
| Google Calendar and Gmail | One Google Cloud project. Enable the Calendar and Gmail APIs and create an OAuth client of type **Desktop app**. Desktop clients accept the app's loopback redirect (`http://127.0.0.1` on a random port). | `GOOGLE_CALENDAR_CLIENT_ID`, `GOOGLE_CALENDAR_CLIENT_SECRET`. Gmail uses the same pair unless `GMAIL_CLIENT_ID`/`_SECRET` are set. | `openid email calendar.events.readonly calendar.calendarlist.readonly`; Gmail adds only `gmail.send` |
| Microsoft (Outlook) Calendar | Entra ID → App registrations. Account types: any organizational directory and personal Microsoft accounts, since the app signs in through `/common`. Platform **Mobile and desktop applications** with redirect `http://127.0.0.1`; Entra ignores the port for loopback addresses. If the portal refuses that address, add it in the app's manifest. No client secret. | `MICROSOFT_CALENDAR_CLIENT_ID` | Delegated Graph permissions `openid profile email offline_access User.Read Calendars.Read` |
| GitHub | A **GitHub App** under your account, with **Enable Device Flow** on and the webhook off. Keep "Expire user authorization tokens" on: the app expects 8-hour tokens that refresh. No client secret. | `GITHUB_APP_CLIENT_ID`, `GITHUB_APP_SLUG` (the name in the app's URL, used for its install page) | Repository permissions Issues: read and write, Pull requests: read and write, Metadata: read |
| Salesforce | An app in the Salesforce org you'll use, with PKCE, no secret, and callback `http://localhost:1718/salesforce/callback` | `SALESFORCE_CLIENT_ID` (the consumer key) | `api refresh_token openid` |

**Google: publish the app "In production", without verification.** In "Testing" status Google ends the login every 7 days, so you'd reconnect Calendar and Gmail weekly. An unverified app in production keeps its login. The cost is Google's "hasn't verified this app" screen each time you connect: choose Advanced, then continue. Unverified apps are capped at 100 users, which doesn't matter here.

**Google: one project for both is simplest.** One side effect: Google's revoke ends every grant to a project at once. So disconnecting Gmail while the calendar is connected only deletes the login on this Mac, and the Settings row says Google still lists the app (`sharesCalendarGrant`). A second project just for Gmail avoids that.

**Work accounts may need an admin.**
- **Microsoft:** an iBinder Microsoft 365 account can only connect if the tenant lets users consent to apps themselves. Otherwise an admin has to approve LocalWhispr.
- **GitHub:** installing the GitHub App on an organization's repositories needs an owner's approval. Your own repositories don't.

**Salesforce: create the app in the org you'll use.** Salesforce now steers new apps to External Client Apps. Unless packaged, those sign in only users of the org they were created in. Skip Salesforce if you don't use it.

**Where the values go: the `.env` built into the app, not the profile's.**
- **Use the repo-root `.env`.** It is git-ignored, and electron-builder copies it into the app's `Resources` (`extraResources`). The app reads it at launch (`environment.js:88-99`).
- **Not the profile's `.env`.** The app rewrites that file with only the keys it manages (`environment.js:236-260`), so client IDs put there vanish on the next settings change.
- **Local builds need one script change.** `scripts/local` builds in a separate worktree that `git clean -fdx` empties before each build, so a `.env` left there is deleted. Keep the file somewhere durable, for example `~/.config/localwhispr/oauth.env`. Have `common.sh` copy it in after the clean and before `npm run pack`.
- **None of these values is a real secret.** The Google desktop client's "secret" ships inside every desktop app by design, and the others are public clients. Anyone with your `.app` can read them; just keep them out of git.

Connecting talks only to the provider you chose: Google, Microsoft, GitHub or Salesforce. No step goes through openwhispr.com. The unused `openwhispr.com/auth/desktop-callback` fallback (`oauthLoopbackFlow.js:6`) is deleted with the rest of section 2.

## 14. Removing the updater

**Decided 2026-12-18: no auto-update.** LocalWhispr changes only when you run `npm run local:install`, which already backs up the profile and replaces the app in `/Applications`. This ends the release check 3 s after launch and every 4 h. It's one of two contacts with OpenWhispr that happen without asking; the other is the model catalog, which section 5 freezes.

**Delete:**
- `src/updater.js` (485 lines), `src/helpers/updateHttpExecutor.js`, `src/hooks/useUpdater.ts` and `src/components/settings/SystemUpdates.tsx`
- their tests: `updater.test.js`, `updateHttpExecutor.test.js`, `useUpdater.test.js`, `updaterOwner.test.js` and `systemUpdatesOwnership.test.js`
- the `electron-updater` dependency, and `publish` in `electron-builder.json`. Without `publish`, the build also stops writing the `app-update.yml` that names OpenWhispr's repo into the app.
- the `autoUpdatesEnabled` setting, and about 39 update strings in each of the 12 locales

**Edit:**
- `main.js`:
  - creating the update manager
  - the startup check (`checkForUpdatesOnStartup`)
  - the quit-for-update path in `before-quit`
  - its cleanup
- `ipcHandlers.js`:
  - delete the update IPC handlers
  - `relaunch-app` (Reset app data) stops handing the restart to Squirrel and always calls `app.relaunch()`
- `preload.js` and `src/types/electron.ts`: the update bridge
- `ControlPanel.tsx`: the "update downloaded" toast and the sidebar's update button
- `SettingsPage.tsx`: the System Updates panel
- tests that mock `useUpdater`: the `useChatStreaming*` and `controlPanel*` tests

**Keep `get-app-version`,** answered by `app.getVersion()` directly. Feedback reports the version with it, and the System Updates panel was where Settings showed the version, so give the version a new place, such as the bottom of Settings.

**What you give up:** nothing tells you a newer build exists; you decide when to build. With the clean break there is no upstream to be told about anyway. Electron's security fixes reach you only when you upgrade Electron and rebuild (see "What the clean break changes").
