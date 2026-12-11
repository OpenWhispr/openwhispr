# Windows DirectML transcription on the RTX 2070

Cohere Transcribe 2 Nano and 2B each returned both expected transcripts in the packaged OpenWhispr worker. Each model kept the same worker process for both clips, reported `gpuBackend: dml`, and emitted zero CPU fallback events. Windows GPU counters recorded activity for both worker processes. [Nano run](nano.json) · [2B run](2b.json)

Tested on 2026-12-11 with Windows 10 x64 build 19045, an NVIDIA GeForce RTX 2070, driver 32.0.16.2147, OpenWhispr 1.12.6, Electron 43.8.3 and ONNX Runtime 1.27.0. The local fix was built on `71641ae99f24fafdc35781f77f8a3fc8c5a3ddd1`. [PR #3687](https://github.com/OpenWhispr/openwhispr/pull/3687)

## Packaged transcription results

| Model | 3.375 s clip | 6.020 s clip | Final provider | CPU retries |
| ----- | -----------: | -----------: | -------------- | ----------: |
| Nano  |       1.91 s |       1.64 s | DirectML       |           0 |
| 2B    |       2.80 s |       3.55 s | DirectML       |           0 |

Times are the worker's transcription durations for individual runs after model load. Both models returned the following text.

1. “The quick brown fox jumps over the lazy dog.”
2. “A small green bird landed on the garden fence. It spread its wings and flew away.”

An Electron harness loaded the model manager, server, worker and ONNX Runtime from the packaged application and supplied 16 kHz mono PCM to the transcription API. Automatic fallback was enabled. The harness checked each transcript, the final provider, worker PID continuity, fallback events and per-process GPU engine time. The models ran sequentially with an isolated test profile and the original downloads. Both clips also passed against the source checkout. The test covered file-based transcription through the production worker. Microphone capture and the settings UI were outside its scope.

## Reshape failure and correction

Before the fix, the unmodified PR failed DirectML session initialization. A GPU-encoder/CPU-decoder build reproduced the encoder's `node_view` failure (`0x8007023E`) on both models. For a 338-frame input, the CPU and DirectML shape subgraphs both produced `[1, 43, -1]`. The bundled DirectML reshape helper copied the inferred dimension literally when `allowzero=1`. [DirectML reshape implementation](https://github.com/microsoft/onnxruntime/blob/v1.27.0/onnxruntime/core/providers/dml/OperatorAuthorHelper/OperatorHelper.cpp)

The fix sets `allowzero=0` in memory for known Reshape nodes whose target always contains `-1`. ONNX disallows a literal zero in those shapes when `allowzero=1`, so the change preserves the meaning of valid inputs. The worker verifies SHA-256 before and after applying the correction and loads external weights from the existing download. [ONNX Reshape specification](https://onnx.ai/onnx/operators/onnx__Reshape.html) · [Patch generator](../../../scripts/generate-cohere-dml-reshapes.py)

Separate native profiles from the corrected graphs recorded the following kernel events attributed to `DmlExecutionProvider`. ONNX Runtime also placed individual operations, including some concatenations and slices, on CPU within the active DirectML sessions.

| Model | Encoder | Cache initializer | Decoder |
| ----- | ------: | ----------------: | ------: |
| Nano  |   5,226 |               100 |   3,190 |
| 2B    |  10,752 |               196 |   6,006 |

## Build verification

All 149 focused tests passed across 19 files. The packaged worker, DirectML helper and generated patch table matched their source files byte for byte. The unsigned Windows x64 installer used the matching native SQLite binary from the official 1.12.6 release. The build reported the optional meeting echo-cancellation helper missing. All 320 installer payload files matched the tested unpacked application in size and CRC. The local installer SHA-256 was `43f10e68500092de16fca1f27482ee801c9c844c1b4933e25897407c1afbaa89`.
