# TinyASR on Android

`tinyasr` is Telegram's small speech model, an optional choice for dictation and uploads. It is never the default. Meetings do not use it: see [Meetings](#meetings).

- **Runtime:** [dkaraush/tinyasr](https://github.com/dkaraush/tinyasr) at commit `c2e03f26442ab2e4b9e14c3919a85eede2f86d84`, Apache-2.0. Do not take the crate from crates.io: version 0.1.0 there is GPL-3.0. `scripts/build-android-speech.py` downloads the source files with fixed SHA-256 hashes, compiles them and links our own bridge (`src/main/cpp/tinyasr_jni.c`). The library is Rust without dependencies.
- **Build:** install Rust 1.85 or newer and run `rustup target add aarch64-linux-android`. Only `arm64-v8a` builds contain TinyASR. Builds for other ABIs do not need Rust, and the app does not list the model there.
- **Model:** `TelegramMessenger/TinyASR` on Hugging Face, revision `0b8ad96c026b90e3d47e20fa2b3d7b0c87a68239`, Apache-2.0 (Silero VAD is MIT). The 70 MB download holds `en-es-it-pt`, `fr-de`, the language detector `tinylid` and Silero VAD. Hashes are in `src/android/tinyAsrModels.ts`. `TinyAsrEngine` unpacks the files on first use, which takes up to another 81 MB. The download checks that there is room for both.
- **Memory:** the engine loads the model for each recording and frees it after.

## Languages

The model knows English, Spanish, Italian, Portuguese, French and German, and takes exactly one of them per recording.

- One language set: that one is used, without detection.
- Several languages set, or auto-detect: `tinylid` listens to the first minute that holds speech. A recording that changes language is transcribed in the first one.
- Several languages set, but none is heard with a confidence of 0.7: `tinylid` listens again for any language. If it hears one of the six with 0.7 or more, that one is used, also when the user did not set it.
- Clearly a language that TinyASR does not know (0.7 or more): the recording fails with a message that names the six languages. Below that, the likeliest language that the user set and TinyASR knows is used, because clips of a few seconds can be heard as a wrong language.
- No speech heard: the text is empty. In clips of 2 seconds or less, the detector can miss a single word.

## Known limits

- The default beam search can find no words in fast speech ([tinyasr#91](https://github.com/dkaraush/tinyasr/issues/91)) or when a recording starts in the middle of speech ([tinyasr#107](https://github.com/dkaraush/tinyasr/issues/107)). If the decoder finds no words at all, the engine decodes the recording again with half a second of silence in front, and then without beam search. A very short clip can still stay empty.
- The engine does not notice words that are lost inside a longer text. Upstream users report this for fast speech (#91) and for speech after a pause (#107).
- There is no live text while the user speaks.

## Meetings

Meetings do not use TinyASR, for three reasons:

- Speech that is lost inside a long recording is not noticed.
- Each recording has one language, and a meeting can have several.
- Meetings need word times. The library returns them, but the engine does not pass them on.

Long real meetings are not tested.

`TinyAsrEngineTest` checks the language rules. `SpeechRuntimeTest.tinyAsrDetectsTheSpokenLanguage` runs the real models on a phone.
