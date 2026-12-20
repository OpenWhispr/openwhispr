# Security

LocalWhispr is a personal fork with no releases. Report a problem privately to the repository owner through GitHub's private vulnerability reporting on this repository, not in a public issue.

## Security Model

- **Local-first audio processing**: in Local mode, audio is transcribed and cleaned up on the Mac with Ribbon 1, Whisper, NVIDIA Parakeet, Cohere Transcribe, Orukeet and local GGUF language models (`whisper.cpp`, `sherpa-onnx`, Core ML and `llama.cpp`). Recordings go to a server only when a BYOK, self-hosted or enterprise provider is configured.
- **No accounts and no unasked contact**: there is no sign-in, sync or updater, and the model list is built into the app. Models download only when picked, and cloud providers are reached only with the user's own keys.
- **Credential storage**: BYOK API keys and connector tokens are encrypted at rest with Electron's `safeStorage`, which uses the macOS Keychain, and stored as encrypted files under `userData/secure-keys/`. Calendar and connector sign-in use PKCE with a loopback redirect.
- **Native binaries**: the macOS helpers (key listener, paste, text monitor, calendar and microphone listeners), whisper-server and the meeting echo-cancellation helper are compiled from source during the build.
- **Context isolation**: the Electron renderer runs with context isolation and a restricted preload bridge.

## In scope

- Remote code execution through crafted audio files, transcripts, notes or model output
- Privilege escalation through native helpers
- Credential exposure (API keys, OAuth tokens)
- Cross-site scripting in the Electron renderer
- Insecure IPC between main and renderer
- Supply chain attacks through dependencies or native compilation
