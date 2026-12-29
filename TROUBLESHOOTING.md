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

**Platform-specific fixes:**

**macOS:**

1. Open System Settings → Privacy & Security → Microphone
2. Ensure OpenWhispr is listed and enabled
3. If not listed, click "Grant Access" in the app to trigger the permission prompt
4. You can also click "Open Microphone Privacy" button in the app

**Windows:**

1. Open Settings → Privacy → Microphone
2. Ensure "Allow apps to access your microphone" is ON
3. Ensure OpenWhispr is listed and enabled
4. You can also click "Open Privacy Settings" button in the app

**Linux:**

1. Check your audio settings (e.g., `pavucontrol`)
2. Ensure the correct input device is selected
3. Linux doesn't have app-level microphone permissions like macOS/Windows

### Auto-Paste Permissions on macOS 27.3+

**Symptoms:** Dictation works, but text is only copied to the clipboard instead of pasting automatically, or an antivirus suite alerts when opening Privacy & Security.

**Setting up auto-paste (selected apps or all apps):**

1. In OpenWhispr, click **Grant Access** on the **Auto-paste** permission card (this registers OpenWhispr under _Recently Requested_).
2. Open **System Settings → Privacy & Security → System & App Protection Override**.
3. Click **`+`** and select **OpenWhispr** (under _Recently Requested_, or from `/Applications`).
4. Choose either:
   - **Choose Apps** to allow OpenWhispr to auto-paste only into specific apps (such as Word, Excel, TextEdit, or Safari), set to **At Any Time**, or
   - **Override System Protections** to auto-paste into any app.
5. In apps you did not include under **Choose Apps**, OpenWhispr leaves the transcription on your clipboard so you can paste manually with **⌘V**.

**Antivirus / Ransomware Shield alerts mentioning `SecurityPrivacyExtension` and `Photos.sqlite`:**

- OpenWhispr **never** accesses `Photos.sqlite` or your Photos library.
- `SecurityPrivacyExtension` is Apple's built-in macOS extension that renders the **Privacy & Security** pane in System Settings. Some antivirus Ransomware Shields (such as Avast One protecting `~/Pictures`) can trigger a false positive against Apple's `SecurityPrivacyExtension` simply from opening **Privacy & Security**.
- If you prefer not to change antivirus settings or grant app-control permissions, set **After dictation** to **Copy to clipboard** (or keep **Paste at cursor** without granting app control) and paste manually with **⌘V**.

### A model rejects the recording format

For OpenRouter and Custom dictation, OpenWhispr retries the same recording once
if the model rejects its audio format. It remembers the format that works.
If the model rejects both WebM/Opus and 16 kHz mono WAV, select a different
model in **Settings → Speech to Text → Dictation** and retry from History.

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
3. **Windows:** check that antivirus / Windows Defender hasn't quarantined the bundled FFmpeg binary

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
2. If running from source, download the current-platform binary: `npm run download:whisper-cpp`
3. If bundled binary fails, install via package manager:
   - macOS: `brew install whisper-cpp`
   - Linux: Build from source at https://github.com/ggml-org/whisper.cpp
4. Clear model cache: `rm -rf ~/.cache/openwhispr/whisper-models`
5. Try cloud transcription as fallback

**GPU acceleration (CUDA / Vulkan):** CUDA and Vulkan runtime packs download directly from GitHub's release asset CDN (`release-assets.githubusercontent.com`). If the GPU-accelerated whisper-server crashes at startup (unsupported GPU, out of VRAM), OpenWhispr automatically restarts it on CPU, retries the same request, and shows a "using CPU instead" notice — the dictation still completes. GPU acceleration can be toggled off from the GPU card in the transcription model picker. That card also shows the error line that caused the fallback (for example `vk::PhysicalDevice::createDevice: ErrorDeviceLost`); include it, or a screenshot of the card, when you report a GPU problem. Recordings longer than two minutes automatically disable decoder context carryover (`max_context=0`) so local Whisper does not loop on repeated phrases.

### Wayland Clipboard Issues (Linux)

**Symptoms:** Paste simulation succeeds but target app shows "clipboard is empty", "no image on clipboard", or "contents not available in the requested format"

**Cause:** Electron's main-process clipboard API uses X11 selections (via XWayland), which native Wayland apps cannot read.

**Fix:**

1. Install `wl-clipboard` for the most reliable Wayland clipboard support:
   - Debian/Ubuntu: `sudo apt install wl-clipboard`
   - Fedora/RHEL: `sudo dnf install wl-clipboard`
   - Arch: `sudo pacman -S wl-clipboard`
2. OpenWhispr uses `/dev/uinput` natively where permitted (configured out of the box on `.deb` and `.rpm`), or chooses a compositor-specific paste method:
   - Hyprland: `wtype`, then `hyprctl dispatch sendshortcut`
   - Sway and other wlroots compositors: `wtype`
   - COSMIC: `/dev/uinput` (`Shift+Insert`) or `ydotool` (not `wtype`)
   - GNOME and KDE Plasma: the RemoteDesktop keyboard portal
   - `ydotool` is a fallback and requires the `ydotoold` daemon (the `.deb` package recommends `ydotool` without blocking installation on Debian 13)
3. Restart OpenWhispr after installing

OpenWhispr tries clipboard methods in order: `wl-copy` (most reliable) → renderer `navigator.clipboard` → X11 fallback.

On GNOME and KDE, the first automatic paste can show a remote-interaction permission dialog. Approval is remembered in `~/.cache/openwhispr/portal-paste-token`; revoking permission or invalidating that token makes the prompt return. If automatic paste fails, the transcription remains in the clipboard for manual paste.

### Linux Window Flicker

**Symptoms:** The dictation pill or other transparent windows flicker

**Cause:** OpenWhispr composites on the GPU, except whenever an NVIDIA driver is loaded, where it already composites on the CPU. Some other drivers can flicker transparent windows too.

**Fix:**

1. With the official AppImage, deb, rpm or tar.gz build, add this line to `~/.config/open-whispr-flags.conf` (`$XDG_CONFIG_HOME/open-whispr-flags.conf` if you set `XDG_CONFIG_HOME`; create the file if it doesn't exist, and save it with Unix (LF) line endings):

   ```text
   --disable-gpu-compositing
   ```

2. Quit OpenWhispr and start it again. Closing the window only hides it, so quit from the tray icon, or, if your desktop shows no tray icon (GNOME without the AppIndicator extension), run `pkill -x open-whispr-app`.

The interface then composites on the CPU, so hover effects and scrolling can feel slower. Delete the line to undo it.

When you report the flicker, add `--log-level=debug` on its own line in the same file, restart, and attach the newest `~/.config/open-whispr/logs/debug-*.log` (under `$XDG_CONFIG_HOME` if you set it). Its "Linux GPU compositing" line shows which mode OpenWhispr started in.

### Linux System Audio PipeWire Issues

**Symptoms:** Meeting transcription captures the microphone but not other participants, browser audio, or other system audio.

**Fix:**

1. Install PipeWire runtime libraries if they are not already present:
   - Debian/Ubuntu: `sudo apt install pipewire libpipewire-0.3-0`
   - Fedora/RHEL: `sudo dnf install pipewire pipewire-libs`
   - Arch: `sudo pacman -S pipewire`
2. Make sure the PipeWire user service is running for the current session
3. Sign out and back in after installing or updating PipeWire packages
4. Restart OpenWhispr and start meeting transcription again
5. No screen-share chooser is expected for Linux system audio; OpenWhispr captures the default sink monitor directly through PipeWire using the `Music` media role so Bluetooth headphones stay in high-quality A2DP playback mode during meetings

### GNOME Hold Keeps Recording (Linux)

GNOME doesn't report the release when you let go of a modifier before the shortcut's main key. With Ctrl+Shift+D, letting go of Ctrl first leaves recording on.

OpenWhispr stops recording in any release order once it can read your keyboard. Add your user to the `input` group, then log out and back in:

```bash
sudo usermod -aG input $USER
```

Until then, release the main key first: for Ctrl+Shift+D, lift D while Ctrl and Shift are still down. A single-key shortcut such as F8 also works with Hold.

### Meeting Transcription Issues

**Symptoms:** Meeting detection not working, no transcription, audio not captured

**macOS:**

1. Grant Screen & System Audio Recording permission: System Settings → Privacy & Security → Screen & System Audio Recording → enable OpenWhispr
2. Restart the app after granting permission if audio capture was already running
3. Connect Google Calendar, Microsoft Outlook, or Apple Calendar in Integrations if you want calendar-based meeting prompts

**Windows:**

1. `windows-system-audio-helper.exe` captures media and call audio directly from each active Windows output device using WASAPI loopback. It follows devices as they connect or disconnect and needs no permission prompt
2. If the helper is unavailable, OpenWhispr falls back to Chromium loopback. Set your meeting app to play through the default Windows output device so Chromium can hear it
3. If no output device can be captured for a few seconds mid-meeting, OpenWhispr starts Chromium loopback beside the helper and switches to it once it hears audio the helper is missing; the debug log shows `Windows system audio helper captured only silence, starting renderer loopback beside it`
4. Everything played on your output devices is recorded, including OpenWhispr's own sounds: answers you have the assistant read aloud during a meeting appear in its transcript
5. If transcription shows "Continuing with microphone only", check the debug logs for `windows-system-audio-helper` errors

**All Platforms:**

1. Check that meeting detection is enabled in Settings → Meetings
2. Verify your selected Note Recording transcription mode (OpenWhispr Cloud, an on-device speech model, a self-hosted endpoint, or a streaming BYOK/enterprise provider) is configured and ready
3. Ensure your meeting app (Zoom, Teams, Meet, Webex, Slack, FaceTime) is running — process and mic detection watch active calls
4. If auto-detection doesn't appear, start recording manually from Notes or the in-app meeting prompt (an always-on-top overlay card that never appears in screen shares)

### Voice Assistant Issues

**Symptoms:** Assistant panel not appearing, no AI responses, streaming errors

**Fix:**

1. Check your chat model under Settings → AI Models → Chat (the panel runs on the chat scope); the Voice Assistant toggle only gates in-place selection edits
2. Check that you have a valid API key for your selected provider
3. Verify the Voice Assistant hotkey doesn't conflict with other global shortcuts
4. Remember there is no separate assistant window. Press the Voice Assistant hotkey (or use the pill) and speak: highlighted text is edited in place; with auto-paste enabled, an answer pastes at a focused writable cursor. Without a writable cursor—or if the target changes while the answer is generated—OpenWhispr leaves the field untouched, opens the floating panel attached to the dictation pill, and copies the completed answer to the clipboard for manual paste
5. For local models: ensure the model is downloaded and llama-server is running
6. For Metal OOM on macOS: try a smaller local model

### Windows Sandbox Startup Error

**Symptoms:** OpenWhispr won't start on Windows. Older versions show "OpenWhispr Startup Error: Failed to start the application: ERR_FAILED (-2) loading '…\resources\app.asar\src\dist\index.html'". Newer versions show "OpenWhispr can't start" and list the processes Windows stopped, often `GPU: crashed, exit code 0x80000003`.

**Cause:** OpenWhispr runs its windows, graphics and networking in Chromium's sandbox, which needs read access to the OpenWhispr folder for ALL RESTRICTED APPLICATION PACKAGES (`S-1-15-2-2`). An install for just you, under `%LOCALAPPDATA%\Programs\OpenWhispr`, copies that folder's permissions, and they may not include it. Permissions that other apps left behind there can also break the sandbox.

If OpenWhispr is installed in Program Files, the folder already has this permission: Windows gives it to Program Files, and the installer adds it too. No repair is offered, and reinstalling won't help. Report it with the log below.

If the dialog says Smart App Control or an App Control policy blocked part of OpenWhispr, the folder's permissions aren't the cause and no repair is offered. Check Windows Security → App & browser control → Smart App Control, or ask your IT team about App Control policies, and report it with the log below.

**Per-user installs with a GPU or renderer crash (0x80000003)**

If the dialog shows a different error or no process exit, skip the permission changes and report the failure below.

1. Click **Repair permissions and restart** in the error dialog. It adds the permission to the OpenWhispr folder and starts OpenWhispr again.
2. Or run this in Command Prompt, then start OpenWhispr:

   ```batch
   icacls "%LOCALAPPDATA%\Programs\OpenWhispr" /grant "*S-1-15-2-2:(OI)(CI)(RX)"
   ```

   If you installed OpenWhispr somewhere else, use that folder instead.

3. Or install the latest version over the current one. The installer adds the permission on every install and update. A copy that can't start can't update itself, so download the installer from [the releases page](https://github.com/OpenWhispr/openwhispr/releases/latest).

**Still failing?** OpenWhispr always keeps the sandbox on, so there is no option to start without it. Review the log for personal information before sharing it. Attach `%APPDATA%\open-whispr\logs\startup-failure.log`, your Windows version and build, and where OpenWhispr is installed to [issue #2555](https://github.com/OpenWhispr/openwhispr/issues/2555). The log records which processes stopped and their exit codes, and it is written at every log level.

### Windows-Specific Issues

**No window appears (process running in Task Manager but invisible):**

1. Check the system tray (click the `^` caret) for the OpenWhispr icon
2. Run with debug logging: `OpenWhispr.exe --log-level=debug`
3. Try disabling GPU acceleration: `OpenWhispr.exe --disable-gpu`
4. If OpenWhispr shows an `ERR_FAILED (-2)` or "OpenWhispr can't start" error instead, see [Windows Sandbox Startup Error](#windows-sandbox-startup-error)

**Antivirus / Windows Defender blocking binaries:**

`whisper-server`, `sherpa-onnx`, `llama-server`, and FFmpeg may be quarantined silently. Add OpenWhispr to exclusions: Settings → Virus & threat protection → Exclusions.

**Permission errors:**

Right-click OpenWhispr → Run as administrator (or set permanently in Properties → Compatibility).

**Firewall blocking cloud mode:**

Allow OpenWhispr through Windows Firewall when using cloud transcription providers.

**Firewall prompt for sherpa-onnx (local Ribbon 1, Parakeet, and Cohere transcription):**

Windows may ask whether to allow `sherpa-onnx-ws-win32-x64` on public and private networks the first time local ONNX speech transcription starts. The bundled sherpa-onnx server only serves OpenWhispr itself over `127.0.0.1`, but it has no loopback-only bind option, so Windows sees it listening on all interfaces. Either choice is safe — Windows never filters loopback traffic, so transcription works even if you click Cancel. All-users installs register a firewall rule that blocks outside access and suppresses the prompt entirely; per-user installs may still see it once.

**Complete reset (after uninstalling):**

```batch
rd /s /q "%APPDATA%\open-whispr"
rd /s /q "%LOCALAPPDATA%\open-whispr-updater"
rd /s /q "%USERPROFILE%\.cache\openwhispr"
del "%USERPROFILE%\.openwhispr\cli-bridge.json"
```

The third line removes downloaded models and the local search index. If your user folder path has spaces or non-ASCII characters, models are in `C:\ProgramData\OpenWhispr\cache` (or `C:\OpenWhispr\cache`) instead.

Then reinstall.

**Logs location:** `%APPDATA%\open-whispr\logs\` (development and staging builds use `%APPDATA%\OpenWhispr-development` and `%APPDATA%\OpenWhispr-staging`)

## Enable Debug Mode

For detailed diagnostics, see [DEBUG.md](DEBUG.md).

## Getting Help

1. Enable debug mode and reproduce the issue
2. Collect diagnostic output from commands above
3. Open an issue at https://github.com/OpenWhispr/openwhispr/issues with:
   - OS version
   - OpenWhispr version
   - Relevant log sections
   - Steps to reproduce
