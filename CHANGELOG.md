# Changelog

LocalWhispr's changes. OpenWhispr's history up to the fork (1.12.7) is in [docs/history/openwhispr-changelog.md](docs/history/openwhispr-changelog.md).

## [Unreleased]

LocalWhispr forks OpenWhispr 1.12.7 as a macOS-only app with no accounts and no contact with OpenWhispr.

- **New name and identity:** the app is LocalWhispr (`com.localwhispr`), with its own icon, `localwhispr://` links, profile folder (`~/Library/Application Support/localwhispr`), model cache (`~/.cache/localwhispr`) and keychain item. It starts on a fresh profile; nothing is carried over from an OpenWhispr install.
- **No contact without asking:** the updater and the live model catalog are gone (the catalog is built into the app), Parakeet, Ribbon, diarization and embedding models download only when picked or are bundled, yt-dlp no longer updates itself, and Gravatar, Qdrant telemetry and spellcheck dictionaries no longer reach out. Requests carry a neutral user agent.
- **macOS only:** the Windows and Linux builds and their platform code are removed.
- **Built from source:** whisper-server is built from upstream whisper.cpp and the meeting echo-cancellation helper from its sources; the licensed brand fonts are gone.
- **OpenWhispr's pages removed:** onboarding's legal links and founder demo, the Help menu, support links and the GitHub star card.
- **Local builds:** `npm run local:install` and `npm run local:smoke` build LocalWhispr, sign it with a "LocalWhispr Signing" identity and build in your own OAuth client IDs from `~/.config/localwhispr/oauth.env`.
- **Default assistant name:** "LocalWhispr".
- **Built-in help:** the assistant answers product questions from help that ships with the app and from your current settings; it no longer reads docs.openwhispr.com.
- **No Cloud leftovers:** OpenWhispr Cloud transcription and diarization paths, the Gemini gateway, the Hosted STT language rollout and about 300 unused Cloud, billing and account strings are gone.
