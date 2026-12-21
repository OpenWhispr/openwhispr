# OpenWhispr Mobile

Native iOS and Android companion app for [OpenWhispr](https://openwhispr.com). Fast on-device or cloud transcription, AI-powered cleanup, notes, and a system-wide dictation keyboard.

The mobile app lives in the main [`OpenWhispr/openwhispr`](https://github.com/OpenWhispr/openwhispr) repository under `openwhispr-mobile/`. It currently remains self-contained, with its own dependencies, lockfile, CI checks, and release process. Run all mobile commands from this directory.

## Highlights

- **Cloud, Local Mode, or Bring Your Own Key** — choose hosted transcription, on-device inference, or your own provider key on iOS
- **iOS dictation keyboard** — dictate from any text field system-wide via a custom keyboard extension
- **Markdown notes** — folders, full-text search, AI-assisted cleanup
- **Note sharing** — web links, email invitations, organization domains, and viewer/editor access; Markdown and plain-text exports remain available offline
- **Native iOS feel** — Liquid Glass tab bar and headers on iOS 26+, blur fallback on iOS 18

## Sharing notes

Open a note’s menu and choose **Share**. Creating a link or inviting someone uploads the latest saved draft through normal cloud sync, then uses the existing notes website for recipients. Opening the sheet does not publish a note. Private notes require an explicit cloud-sync opt-in; exports work without an account or cloud sync.

Full link tokens stay in account-scoped secure storage on the device that creates them. They survive sign-out and guest mode, and are removed when a different account signs in on the device or the account is deleted. **Invited only** sharing offers the same sign-in link invitation emails carry, so it works on any device. For link and organization sharing, a link created on another device may require **Replace link**, which invalidates the previous link, including links already sent in invitation emails. Sharing modes your organization's policy blocks are hidden, and sharing a personal note that has never been uploaded requires Pro. **Disable external sharing** permanently invalidates the link and pauses invitations and people added to the note; sharing again creates a new link and restores people added (resend invitations so their emailed links work). Access through a team space or workspace is unaffected, and grant records are kept. If cloud deletion is pending after making a note private, **Disable previous link** can revoke its old external link separately.

Sharing changes do not advance the note's content version on the server, so they never turn later edits into sync conflicts. This requires an `openwhispr-api` release that stops sharing changes from updating `notes.updated_at`; against an older API, editing a note with unsynced changes right after a sharing change can still show a sync conflict. Native device and cross-device acceptance are still required before release.

For a custom API, configure its paired notes viewer as described in [CONTRIBUTING.md](./CONTRIBUTING.md).

## Tech stack

Expo SDK 55 · React 19 · expo-router (NativeTabs) · NativeWind · Zustand · Drizzle + expo-sqlite · whisper.rn · Sentry

## Platform status

- **iOS** is the active release target. The keyboard extension and several native features require a development build; they do not run in Expo Go.
- **Android** can be built locally from the checked-in source, but native Android build and release validation are not yet part of CI.

## Platform and plan parity

The mobile app is MIT-licensed. Local transcription and BYOK are free; OpenWhispr Cloud has a free weekly allowance and paid plans. Both platforms cover the same ground with different native pieces:

| Capability                                   | iOS                                    | Android                                                       |
| -------------------------------------------- | -------------------------------------- | ------------------------------------------------------------- |
| OpenWhispr Cloud (free allowance, then paid) | Yes                                    | Yes                                                           |
| On-device transcription                      | Yes (Whisper, Parakeet)                | Yes (Ribbon 1, Parakeet, Moonshine)                           |
| Bring Your Own Key provider setup            | Yes (OpenAI, Groq, OpenRouter, Custom) | Yes (the same, plus Gemini, Deepgram, AssemblyAI, ElevenLabs) |
| On-device text cleanup                       | Yes (Apple Intelligence)               | Yes (downloaded OpenWhispr Text Edit or Qwen models)          |
| System-wide dictation                        | Yes (keyboard extension)               | Yes (floating bubble)                                         |
| Google Calendar integration                  | Yes                                    | Yes                                                           |

On Android, the floating bubble needs the **Display over other apps** permission and the OpenWhispr Accessibility service, which inserts dictated text into the focused field. A fully free setup works on both platforms: on-device transcription with on-device text cleanup, or BYOK, where your provider bills you.

## Quick start

```bash
git clone https://github.com/<your-fork>/openwhispr.git
cd openwhispr/openwhispr-mobile
npm install
cp .env.example .env.local
```

For iOS, install the locked Ruby dependencies before building:

```bash
bundle install
npm run ios
```

For Android:

```bash
npm run android
```

The npm script above uses POSIX environment-variable syntax. On Windows, add
`OPENWHISPR_APP_ENV=development` to `.env.local`, then run `npx expo run:android` from
PowerShell or Command Prompt.

See [CONTRIBUTING.md](./CONTRIBUTING.md) for platform prerequisites, configuration details, and the signing steps required to build on a physical iOS device.

## Personal provider setup (iOS)

Open **AI Models** and tap a workflow. Each workflow (dictation/keyboard, uploads, cleanup, note formatting/titles, note chat, and the keyboard's voice assistant) has its own mode; choose **Bring Your Own Key**, then a provider and model, and save. The list shows what each workflow currently runs. OpenWhispr Cloud and On-Device apply as soon as you tap them, and On-Device dictation and uploads can each use a specific downloaded model or Automatic. This release supports OpenAI, Groq, OpenRouter (text), and any OpenAI-compatible Custom server. Other providers are not offered on mobile yet.

Enter a provider API key and save. No OpenWhispr account or Pro subscription is required for personal provider use; your provider bills requests separately. Hosted inference and sync retain their existing account requirements. Provider credentials live in device-local secure storage, are not synced, and survive sign-out. Deleting your OpenWhispr account removes them. Remove credential deletes one key; Remove all provider keys deletes every saved key, including keys for Custom endpoints you no longer use. Deleting the app leaves them in the Keychain until the app is installed again; the first launch after a reinstall erases them. After a member of a managed organization signs out, that organization's provider policy keeps applying until another account (not a guest session) signs in and its policy loads, or until Remove all provider keys is used. Removing keys one at a time does not lift it.

**Check connection** uses the entered key without saving it and reports what it verified. Text checks make a small, potentially billable inference request. Transcription checks verify the model catalog; they do not prove transcription access. Custom and OpenRouter configurations also offer model discovery and manual model IDs. Discovery never silently switches your selected model.

For an OpenAI-compatible server, choose **Custom** and enter its base URL and model ID. Credentials are optional. Public servers require HTTPS; private-network HTTP is validated in both the app and the native transport. On an iPhone, `localhost` means that iPhone, not your computer. Use the server's LAN address and allow Local Network access when prompted. If access fails, check **Settings → Privacy & Security → Local Network**, the server binding, firewall, and address. Platform ATS restrictions may still require HTTPS for LAN IP or Tailscale hosts.

Bring Your Own Key runs remote inference. Privacy settings and organization policy still apply. Changing settings does not change a job's captured route, and failed cleanup preserves the original transcript. This section describes the iOS screens. Android has its own provider setup under **Settings → Models**.

A developer build that only uses your own keys needs no OpenWhispr production credentials; the `.env.local` copied during setup works as is. Native modules require a development build rather than Expo Go. Configure your own signing identifiers as described in [CONTRIBUTING.md](./CONTRIBUTING.md). Provider keys belong in the app's secure credential fields, never in `EXPO_PUBLIC_` variables.

## Project layout

```
app/                      Expo Router routes (NativeTabs root + 5 group stacks)
src/
  components/{ui,features,notes}   Reusable components
  screens/                Screen-level components
  hooks/                  Custom React hooks
  store/                  Zustand stores
  services/               Transcription, reasoning, storage
  lib/                    Auth, API clients, helpers
  data/, db/              Drizzle SQLite schema and repository
  config/                 Constants
modules/app-group-storage iOS native module bridging the keyboard extension and the main app
plugins/keyboard-extension Expo config plugin + iOS keyboard target
```

## Native modules

- [`modules/app-group-storage`](./modules/app-group-storage/README.md) — iOS App Group `UserDefaults` bridge
- [`plugins/keyboard-extension`](./plugins/keyboard-extension/README.md) — system-wide iOS dictation keyboard

## Environment variables

Copy [.env.example](./.env.example) to `.env.local`. It documents the hosted-service defaults, optional integrations, and local app-identity overrides. Optional services remain disabled when their values are empty.

Variables prefixed with `EXPO_PUBLIC_` are bundled into the application. Never put secrets in them or commit local environment files.

## Dependency security checks

`npm run test:security` runs after dependency patches during installation and in CI.
It checks the signing dependency and Zod's rejection of oversized arrays before
element validation. Zod is pinned to 4.6.6 for
[GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5).
Expo CLI 55.0.37 still requests Zod 3, so a version-scoped override makes it use
the same patched Zod as the app. Tests exercise Expo's actual plugin descriptors,
command schemas and output parser to check compatibility across that major-version
change. Review and remove the override when upgrading Expo CLI to a release that
depends on patched Zod; the audit and regression must continue to pass. No Zod
advisory is allowlisted.

## Contributing

Bug reports, PRs, and ideas are welcome. Read [CONTRIBUTING.md](./CONTRIBUTING.md) before opening a PR. For security issues, see [SECURITY.md](./SECURITY.md).

## License

[MIT](./LICENSE)
