<p align="center">
  <img src="src/assets/logo.svg" alt="" width="120" />
</p>

<h1 align="center">LocalWhispr</h1>

<p align="center">
  Voice dictation, meeting notes and an AI assistant for macOS that run on your own Mac, with your own API keys when you want a cloud model.
</p>

---

LocalWhispr turns your voice into text, notes and actions. Press a hotkey, speak, and your words appear at your cursor. Transcription can stay entirely on your Mac with local models (Ribbon 1, Whisper, NVIDIA Parakeet, Cohere Transcribe, Orukeet), or go to a provider you bring your own key for.

There are no accounts, no paid plan, no sync and no telemetry. Everything is stored in one local space on the Mac, and the app makes no network request you didn't ask for: models download when you pick them, and cloud providers are contacted only with your own keys.

LocalWhispr is a fork of [OpenWhispr](https://github.com/OpenWhispr/openwhispr). See [NOTICE](NOTICE).

## Features

- **Voice dictation**: a global hotkey dictates into any app and pastes the text
- **Dictation translation**: a hotkey to dictate in one language and paste in another
- **AI assistant**: talk to OpenAI, Anthropic, Gemini, Groq, Tinfoil, Corti, OpenRouter or local models through the Voice Assistant hotkey; highlighted text is edited in place, and you can opt in to sharing a screenshot as context
- **Meeting transcription**: detects Zoom, Teams and FaceTime calls, with live speaker labels, voice recognition and Google, Microsoft or Apple Calendar integration
- **Notes**: folders, semantic search and AI actions over your notes and transcripts
- **Audio import**: transcribe files, batches or a YouTube/audio URL, with optional speaker detection
- **Local or your own keys**: transcription, AI cleanup, speaker diarization and semantic search all work with local models, including Core ML acceleration for Ribbon 1 and Parakeet on Apple Silicon and Metal for local Whisper and llama.cpp

## Build and run

Requires macOS, Node.js 24 (`.nvmrc`) and the Xcode command line tools.

```bash
npm install
npm run dev
```

To build the packaged app and install it in `/Applications`, or try a branch on a throwaway profile, see [Local builds and smoke tests](docs/local-builds.md). LocalWhispr has no releases and never checks for updates: `npm run local:install` is how a new version gets installed.

Calendar and connector sign-in use your own OAuth apps; their client IDs go in `~/.config/localwhispr/oauth.env` (see the same document).

The models the app offers live in [`model-registry`](model-registry/); see its [`CONTRIBUTING.md`](model-registry/CONTRIBUTING.md) to add or correct one.

[examples/custom-asr-shim](examples/custom-asr-shim/) shows how to put a non-OpenAI-compatible speech API behind Self-Hosted transcription.

## Tech stack

React 19, TypeScript, Tailwind CSS v4, Electron 43, better-sqlite3, Core ML, whisper.cpp, sherpa-onnx, onnxruntime-node, llama.cpp, shadcn/ui

## License

[MIT](LICENSE). LocalWhispr keeps OpenWhispr's copyright notice, as the licence requires; see [NOTICE](NOTICE).

## Acknowledgments

- **[OpenWhispr](https://github.com/OpenWhispr/openwhispr)**: the app LocalWhispr is forked from, and the maker of the Ribbon 1 and Text Edit models
- **[OpenAI Whisper](https://github.com/openai/whisper)** and **[whisper.cpp](https://github.com/ggml-org/whisper.cpp)**: speech recognition and its local runtime
- **[NVIDIA Parakeet](https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3)**: multilingual ASR model
- **[FluidAudio](https://github.com/FluidInference/FluidAudio)**: Core ML runtime for Parakeet and Ribbon 1
- **[sherpa-onnx](https://github.com/k2-fsa/sherpa-onnx)**: ONNX runtime for transducer inference
- **[llama.cpp](https://github.com/ggml-org/llama.cpp)**: local LLM inference
- **[Electron](https://www.electronjs.org/)**, **[React](https://react.dev/)** and **[shadcn/ui](https://ui.shadcn.com/)**
