# Hosted STT cloud dictation

Hosted STT uploads audio during recording and returns one final transcript on release. The desktop uses the existing cloud login, dictation controls, fallback recording, cleanup and paste pipeline. There are no interim words or new settings to configure for managed users.

## Enable the managed route

The desktop supports this server-controlled `/api/stt-config` response for dictation:

```json
{
  "dictation": { "mode": "streaming" },
  "streamingProvider": "orukeet"
}
```

Keep the flag off until the private Cloud backend implements `POST /api/stt/orukeet/session`. That backend is maintained separately from this desktop repository. Before issuing a session, it must apply the existing account authentication, workspace policy, entitlement, allowance, rate and concurrency checks. Return the existing structured error format for denials; the desktop preserves auth refresh, policy and upgrade metadata.

Session minting, service credentials and operational deployment commands belong in the private Cloud backend and deployment handoff. The desktop receives only the authenticated session response.

The response contains `baseUrl`, `websocketUrl`, `clientToken`, `protocol`, `expiresIn`, `singleUse`, and `model`. The main process validates all fields, pins the destination to exact approved paths at `https://orukeet.gizmovoice.ai`, `https://orukeet.openwhispr.com` or `https://inference.gizmovoice.ai`, and connects using `orukeet.pcm.v1` and `auth.<clientToken>` WebSocket subprotocols. A renderer-selected URL cannot redirect managed credentials. Token issuance and connection are bound to the current account; cancellation or credential changes cannot reopen a stale session.

**Usage enforcement:** current GPU tokens are single-use connection credentials with a 60-second connection expiry, not per-user billing grants. An established socket can last longer. Token issuance checks alone do not enforce paid audio duration. Before a paid rollout, the private backend and gateway must provide trusted user/session metering or proxy sessions through an authenticated metered backend. Client duration telemetry is not a trusted billing receipt. Rebenchmark if a proxy hop is introduced.

**Account concurrency:** account-bound sessions share one active recording and one idle/warm socket across the three regions. The default role is `warm`; receiving audio promotes it to `active`. A second concurrent recording is rejected before transcription, and the desktop retains its audio for the existing authorized fallback. Account-bound sockets accept one finalized utterance, then close after delivering it; clearing cannot refund the cumulative audio budget. A coordinator outage rejects new sessions and closes existing sessions after their lease expires. This bounds concurrency, not billable usage. Calls without `accountId` remain legacy-compatible and do not enforce a per-account cap. The private backend must supply the ID to enable this protection; the desktop PR alone cannot do that.

## Recording lifecycle

The renderer holds PCM on the managed route until the session has started, because the start cue plays before then and main can replace a connection that is still warming up. On other routes the main process creates the adapter before requesting the session so initial PCM is buffered there. The existing AudioWorklet emits mono PCM16 at 16 kHz. On release it sends its final PCM and a flush acknowledgement; only then does the desktop commit. Final acknowledgement replaces fixed settling delays. Successful silence is accepted without a second transcription. A flush failure closes the incomplete stream and preserves the existing recording fallback.

The desktop closes the used adapter after each recording and creates a new warm connection; it only reuses a socket that has carried no audio. An unused Hosted STT connection closes after 60 seconds; recording startup cancels that timer. Cancellation closes without commit. Pending audio is bounded to 2 MiB; setup and final waits are bounded. Application heartbeats run every 15 seconds. The server allows at most 600 seconds of audio and uses overlapped windows above 60 seconds; an individual socket has a 20-minute lifetime.

A `capacity` response means the server retained the audio. Managed Cloud closes that attempt immediately and uploads the complete retained capture through the existing authorized batch fallback, including recordings under two seconds; it does not keep the active socket retrying until the final deadline. A self-hosted BYOK connection still retries only the commit after `retry_after_ms`, within the original final deadline. Connection loss closes the adapter and uses the existing retained-audio fallback. Duplicate final responses are ignored. The fallback does not replace the configured batch model or bypass its account checks.

The rollout applies to dictation. Local Orukeet, meetings and existing BYOK providers retain their behavior. For an operator's custom endpoint, selecting `orukeet-v0.1.0` with a custom URL and key opts into the same PCM transport; other custom models retain their existing route.

## Validation and rollout

Automated tests cover real WebSocket transport, the registered Electron IPC handlers, startup buffering, token authentication, endpoint pinning, allowance and policy denials, account changes, cancellation, duplicate finals, silence, capture flush ordering, retry and timeout. [Streaming benchmark results](hosted-stt-benchmarks.md) report the deployed infrastructure measurements separately from desktop tests.

Before enabling the flag, accept the private backend route and metering, then verify microphone, hotkey, cleanup and single-paste behavior on signed macOS, Windows and Linux release builds. Automated Electron-boundary tests do not claim native OS acceptance. Roll back by restoring the previous `streamingProvider`; let active recordings finish. Track setup, stop-to-final, release-to-paste, queue time and fallback rate separately.

## Routing policy (OpenWhispr)

Hosted STT transcribes 25 languages (`bg cs da de el en es et fi fr hr hu it lt lv mt nl pl pt ro ru sk sl sv uk`) and renders any other language as confident nonsense. Those dictations stay on the existing Cloud batch provider:

- An explicitly selected language outside the 25 never starts a Hosted STT stream. The dictation records in batch, tagged `language_unsupported`.
- With the language set to "auto", the desktop reads the estimate in Hosted STT's `final` message, never the early `language` events. An estimate outside the 25 with a score of at least 0.90 on at least 3 seconds of audio discards Hosted STT's text. This applies to managed OpenWhispr Cloud dictation only.
- Opt-in supported-score modes add a fallback when the six-second supported total is at or below the configured cutoff; they never remove a fallback selected by the existing rule. Shadow mode keeps the existing decision and records both candidates.
- The retained recording is then uploaded to `/api/transcribe`, tagged `language_detected_unsupported` for the legacy rule or `language_supported_score_low` for a group-only decision. Like any "auto" dictation it sends no `language`, never the detected one, because `/api/transcribe` picks its model by declared language. Cleanup runs once, on the batch transcript.
- Hosted STT's text is never kept. If the upload fails, the dictation ends with a transcription error, as a batch recording would. If Cloud finds no speech or returns no text, it ends empty. Either way the recording is kept in History for a retry.
- Every Hosted STT dictation reports the final estimate as `sttDetectedLanguage`, `sttDetectedLanguageConfidence`, `sttDetectedLanguageAudioSeconds` and `sttDetectedLanguageStatus` on its usage, cleanup or batch request. A final without a `language` key (an older gateway) reports nothing.
- The backend stores the estimate in `transcription_logs.metadata`. Once enough of a user's recent dictations are outside the 25, `/api/stt-config` stops offering Hosted STT and `/api/stt/orukeet/session` refuses with 403 `FEATURE_NOT_ENABLED` and `reason: "language_unsupported"`. The desktop treats that refusal as its `feature_disabled` batch fallback. Allowlisted testers skip this gate. The private API owns rollout and telemetry persistence.
- With cloud cleanup on, a re-transcribed wake-word command or selection edit writes no transcription log, so the gate never sees its estimate. The Cloud batch path decides whether to log before it knows the route, and only cleanup writes the combined log.

The default 0.90 threshold and opt-in supported-total scores are classifier scores, not calibrated probabilities. See the separate three/six-second panels and sample counts in [streaming language metadata](hosted-stt-streaming-language.md). The final carries the latest completed estimate, so a longer recording can still use a three-second estimate if the later pass is not ready. The desktop acts on it rather than waiting because a false flag costs one batch round trip and counts once toward the backend gate, while a miss pastes nonsense.

## Combined cloud cleanup

An updated backend can return `hostedSttPipeline: "gemma12"` (wire alias `orukeetPipeline: "gemma12"`) with the normal
Hosted STT streaming configuration. This desktop declares `orukeet-pipeline-v2`
and uses it only for ordinary managed cloud cleanup. Local/BYOK, voice-agent,
translation and the separate supported-language-score cohort keep their paths.

The main process calls `POST /api/stt/orukeet/pipeline-session` with cleanup
options (dictionary, custom prompt, language, locale and agent name). The backend
builds the same prompt as `/api/reason`, applies account/policy/usage checks, and
returns a single-use, 60-second grant. The desktop accepts only the
`orukeet.gizmovoice.ai`, `orukeet.openwhispr.com` and `inference.gizmovoice.ai` hostnames and the documented regional paths. Both the grant
and WebSocket `ready` must confirm account limits.

Audio streams while recording. The one final result carries raw ASR and cleaned
text separately; ordinary cleanup reuses the latter only if it completed and the
captured cleanup options match. Otherwise it uses the existing cleanup call. Language
fallback keeps its own transcript and cleanup. Duplicate finals cannot paste or
submit usage twice, and a canceled recording cannot return a final.

Completed GPU cleanup includes a signed, account-bound token-usage receipt.
The main process relays it to `/api/stt/orukeet/pipeline-usage`, making at most three attempts (two retries) for transient
failures without holding up paste. The backend verifies the signature
and deduplicates its UUID. This is token telemetry, not an extra word charge or a
durable offline billing channel; when the combined cleanup is the pasted text,
its raw ASR words go through the existing idempotent `/api/streaming-usage`
request. A dictation cleaned any other way meters its processed text.

Ordinary non-pipeline streaming continues metering its processed text. Pipeline logs carry `orukeetCleanup` status, model, token counts and timings, with ASR latency measured separately when the raw transcript arrives. A request whose text isn't the combined cleanup (a language fallback, a cleanup redone through `/api/reason`, an agent command) omits a completed status, so Gemma is never credited with cleanup it didn't deliver.

The final deadline allows the ASR budget plus 15 seconds for cleanup/queueing and a 2-second margin, capped at 30 seconds. If cleanup misses that deadline, the gateway errors or the socket drops after the raw transcript arrived, that transcript is pasted without cleanup and the usual "Cleanup failed" notice appears, as for any failed cleanup; the recording isn't transcribed again. A pipeline-only policy refusal or invalid cleanup options retries the authorized plain-ASR session; transcription policy and quota refusals still stop the request. When only the Gemma side fails, the backend answers the pipeline request with a plain `orukeet.pcm.v1` session itself, and the desktop connects to it as ordinary streaming with the normal cleanup route, reporting the cleanup as `fallback` so `/api/reason` doesn't retry Gemma. Warmup may send the eligible cleanup prompt and dictionary before a recording begins; this enables prompt-cache reuse and respects the same local policy guard as recording.

The combined configuration refreshes after 30 seconds. Disabling the backend
pipeline flag refuses new grants immediately; the desktop retains captured audio
and uses its existing authorized fallback. Active recordings retain their original provider, routing policy and cleanup options. Already active recordings can finish.
