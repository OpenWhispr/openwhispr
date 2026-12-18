# Troubleshooting

## Quick Diagnostics

| Check               | Command                                |
| ------------------- | -------------------------------------- |
| Host architecture   | `uname -m`                             |
| Node architecture   | `node -p "process.arch"`               |
| whisper.cpp install | `which whisper` or `which whisper-cpp` |
| FFmpeg availability | `ffmpeg -version`                      |

## Common Issues

### Architecture Mismatch (Apple Silicon)

**Symptoms:** Crashes on launch, "wrong architecture" errors

**Fix:**

1. Check if Node is x86_64 on arm64: `node -p "process.arch"` vs `uname -m`
2. Uninstall mismatched Node and reinstall native build
3. Run `rm -rf node_modules package-lock.json && npm ci`
4. Rebuild the app

### Microphone Permission Issues

**Symptoms:** "Permission denied", microphone prompt doesn't appear, or "No microphones detected"

1. Open System Settings → Privacy & Security → Microphone
2. Ensure LocalWhispr is listed and enabled
3. If not listed, click "Grant Access" in the app to trigger the permission prompt
4. You can also click "Open Microphone Privacy" button in the app

### Empty Transcriptions

**Symptoms:** History shows "you" or empty entries

**Causes:**

- Microphone permission revoked mid-session
- Stale Whisper cache with corrupted clips
- Hotkey triggering without audio input
- Wrong audio input device selected

**Fix:**

1. Check microphone permissions (see above)
2. Open sound settings and verify the correct input device is selected
3. Clear caches: `rm -rf ~/.cache/whisper`
4. Try a different hotkey
5. Re-run onboarding

### FFmpeg Not Found

**Symptoms:** "FFmpeg not found" error, transcription fails immediately

**Fix:**

1. Reinstall dependencies: `rm -rf node_modules && npm ci`
2. If using packaged app, try reinstalling

### Electron Failed to Install Correctly

**Symptoms:** Running `npm run dev` fails with "Electron failed to install correctly".

**Fix:**

1. Use Node.js 24: `node -v`
2. Ensure npm install scripts are enabled: `npm config set ignore-scripts false`
3. Rebuild Electron's platform binary: `npm rebuild electron`
4. If `ELECTRON_SKIP_BINARY_DOWNLOAD` is set, unset it and run `npm install` again

### whisper.cpp Issues

**Symptoms:** Local transcription fails, "whisper.cpp not found"

**Fix:**

1. The whisper.cpp binary is bundled with the app
2. If running from source, build the binary: `npm run compile:whisper-server`
3. If the bundled binary fails, install whisper.cpp with `brew install whisper-cpp`
4. Clear model cache: `rm -rf ~/.cache/localwhispr/whisper-models`
5. Try cloud transcription as fallback

Recordings longer than two minutes turn off decoder context carryover (`max_context=0`) so local Whisper does not loop on repeated phrases.

### Meeting Transcription Issues

**Symptoms:** Meeting detection not working, no transcription, audio not captured

1. Grant Screen & System Audio Recording permission: System Settings → Privacy & Security → Screen & System Audio Recording → enable LocalWhispr
2. Restart the app after granting permission if audio capture was already running
3. Connect Google Calendar, Microsoft Outlook, or Apple Calendar in Integrations if you want calendar-based meeting prompts
4. Check that meeting detection is enabled in Settings → Meetings
5. Verify your selected Note Recording transcription mode (an on-device speech model, a self-hosted endpoint, or a streaming BYOK/enterprise provider) is configured and ready
6. Ensure your meeting app (Zoom, Teams, Meet, Webex, Slack, FaceTime) is running — process and mic detection watch active calls
7. If auto-detection doesn't appear, start recording manually from Notes or the in-app meeting prompt (an always-on-top overlay card that never appears in screen shares)

### Voice Assistant Issues

**Symptoms:** Assistant panel not appearing, no AI responses, streaming errors

**Fix:**

1. Check the Voice Assistant model under Settings → AI Models → Voice Assistant
2. Check that you have a valid API key for your selected provider
3. Verify the Voice Assistant hotkey doesn't conflict with other global shortcuts
4. Press the Voice Assistant hotkey and speak: highlighted text is edited in place, and with auto-paste on, an answer to a question asked over a writable field is typed there. Any other answer stays in the assistant window
5. For local models: ensure the model is downloaded and llama-server is running
6. For Metal OOM on macOS: try a smaller local model

## Enable Debug Mode

For detailed diagnostics, see [DEBUG.md](DEBUG.md).

## Complete reset

`scripts/complete-uninstall.sh` removes the app, its profile, caches, keychain item and, if you ask, downloaded models, and prints the commands that reset its macOS permissions.
