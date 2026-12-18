# Local Whisper Setup

LocalWhispr supports local speech-to-text processing using whisper.cpp. This keeps your audio completely private—nothing leaves your device.

## Quick Start

1. Open the **Control Panel** (right-click tray icon or click the overlay)
2. Go to **Settings** → **Speech to Text Processing**
3. Enable **Use Local Whisper**
4. Select a model (recommended: `base`)
5. Click **Save**

The first transcription will download the model automatically.

## Model Selection

| Model  | Size  | Speed   | Quality | RAM   | Best For         |
| ------ | ----- | ------- | ------- | ----- | ---------------- |
| tiny   | 75MB  | Fastest | Basic   | ~1GB  | Quick notes      |
| base   | 142MB | Fast    | Good    | ~1GB  | **Recommended**  |
| small  | 466MB | Medium  | Better  | ~2GB  | Professional use |
| medium | 1.5GB | Slow    | High    | ~5GB  | High accuracy    |
| large  | 3GB   | Slowest | Best    | ~10GB | Maximum quality  |
| turbo  | 1.6GB | Fast    | High    | ~6GB  | Fast + accurate  |

## GPU Acceleration

Local Whisper uses Metal on Apple Silicon, with no setup needed. If the GPU fails, LocalWhispr falls back to the CPU, so dictation keeps working.

## How It Works

LocalWhispr uses whisper.cpp, a high-performance C++ implementation of OpenAI's Whisper model:

1. whisper.cpp binary is bundled with the app (or uses system installation as fallback)
2. GGML models are downloaded on first use to `~/.cache/localwhispr/whisper-models/`
3. Audio is processed locally using FFmpeg (bundled with the app)

## Requirements

- **Disk Space**: 75MB–3GB depending on model
- **RAM**: 1GB–10GB depending on model

## Running From Source

If you're running LocalWhispr from a git checkout (not a packaged app), build whisper-server for your Mac from upstream whisper.cpp:

```bash
npm run compile:whisper-server
```

This puts the binary in `resources/bin/`. It needs `cmake` on your PATH, or `uv`, which fetches cmake for the build.

## File Locations

Models are stored in `~/.cache/localwhispr/whisper-models/`.

## Troubleshooting

### "Not Found" Status

1. Click **Recheck Installation** in Control Panel
2. Restart the app
3. If the bundled binary fails, install whisper.cpp with `brew install whisper-cpp`

### Transcription Fails

1. Verify microphone permissions
2. Try a smaller model (tiny/base)
3. Check disk space for model downloads

### Slow Performance

1. Use smaller models (tiny or base)
2. Close resource-intensive apps
3. Consider a cloud provider with your own key for large files

## Privacy Comparison

| Mode       | Audio Leaves Device                 | Internet Required       | Cost                        |
| ---------- | ----------------------------------- | ----------------------- | --------------------------- |
| Local      | No                                  | Only for model download | Free                        |
| BYOK cloud | Yes, to the provider you configured | Yes                     | Your provider's API pricing |

BYOK cloud mode uses your own provider key and is billed by that provider.

## Optional local model residency

Turn on **Keep model loaded** in **Settings → Speech Models** (for local speech-to-text) or **Settings → Language Models** (for local cleanup, chat, and note formatting) to keep the active local model loaded in memory after idle periods. The default remains the five-minute idle unload.

Residency avoids the next model reload at the cost of keeping the model's RAM/VRAM allocated, and does not change inference speed once loaded. Explicit shutdown, model changes, and context growth still release or restart the server normally. Turn it off to restore the five-minute idle unload.
