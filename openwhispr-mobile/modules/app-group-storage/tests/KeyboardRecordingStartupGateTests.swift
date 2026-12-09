import Foundation

@main
struct KeyboardRecordingStartupGateTests {
  static func main() {
    var gate = KeyboardRecordingStartupGate()
    precondition(!gate.requestStart(jobId: "cold", isReady: false), "cold start must wait for local startup")
    precondition(!gate.requestStart(jobId: "cold", isReady: false), "duplicate cold notification must still wait")
    precondition(gate.release(currentJobId: "cold", stopRequested: false, cancelled: false))
    precondition(!gate.release(currentJobId: "cold", stopRequested: false, cancelled: false), "ready is consumed once")

    precondition(gate.requestStart(jobId: "warm", isReady: true), "warm dictation must start immediately")
    precondition(!gate.release(currentJobId: "warm", stopRequested: false, cancelled: false))

    for reason in ["cancel", "stop", "new-job", "missing-job"] {
      precondition(!gate.requestStart(jobId: "pending", isReady: false))
      let currentJob = reason == "new-job" ? "replacement" : reason == "missing-job" ? nil : "pending"
      precondition(!gate.release(currentJobId: currentJob, stopRequested: reason == "stop", cancelled: reason == "cancel"), reason)
      precondition(!gate.release(currentJobId: "pending", stopRequested: false, cancelled: false), "discarded start must not revive")
    }

    precondition(!gate.requestStart(jobId: "older", isReady: false))
    precondition(!gate.requestStart(jobId: "newer", isReady: false))
    precondition(gate.release(currentJobId: "newer", stopRequested: false, cancelled: false))

    // The keyboard's existing startup timeout marks its job cancelled and idle.
    precondition(!gate.requestStart(jobId: "timed-out", isReady: false))
    precondition(!gate.release(currentJobId: "timed-out", stopRequested: false, cancelled: true))
    // A genuine new tap clears that marker and may record normally.
    precondition(gate.requestStart(jobId: "retry", isReady: true))

    // A delayed Darwin duplicate can arrive after readiness, after the user cancelled or stopped.
    for cancelled in [false, true] {
      precondition(!gate.requestStart(jobId: "late-duplicate", isReady: false))
      precondition(!gate.requestStart(jobId: "late-duplicate", isReady: true,
        stopRequested: !cancelled, cancelled: cancelled), "late duplicate must not revive a cancelled/stopped job")
      precondition(!gate.release(currentJobId: "late-duplicate", stopRequested: false, cancelled: false))
    }

    precondition(!gate.requestStart(jobId: "unmounted", isReady: false))
    gate.reset()
    precondition(!gate.release(currentJobId: "unmounted", stopRequested: false, cancelled: false))
    // A bare Darwin start post (no stamp) or a stale or garbled stamp starts nothing.
    let now: Int64 = 1_800_000_000_000
    precondition(!DarwinStartRequest.isFresh(stampMs: nil, nowMs: now), "no stamp, no start")
    precondition(!DarwinStartRequest.isFresh(stampMs: "", nowMs: now))
    precondition(!DarwinStartRequest.isFresh(stampMs: "abc", nowMs: now))
    precondition(!DarwinStartRequest.isFresh(stampMs: String(Int64.min), nowMs: now), "overflow-safe min")
    precondition(!DarwinStartRequest.isFresh(stampMs: String(Int64.max), nowMs: now), "overflow-safe max")
    precondition(DarwinStartRequest.isFresh(stampMs: String(now), nowMs: now))
    precondition(DarwinStartRequest.isFresh(stampMs: String(now - 10_000), nowMs: now))
    precondition(!DarwinStartRequest.isFresh(stampMs: String(now - 10_001), nowMs: now), "stale stamp")
    precondition(DarwinStartRequest.isFresh(stampMs: String(now + 1_000), nowMs: now), "minor NTP skew")
    precondition(!DarwinStartRequest.isFresh(stampMs: String(now + 1_001), nowMs: now), "stamp from the future")
    // The observer stops looking for a late stamp before the hotkey (2.0 s) or keyboard (2.4 s) gives up.
    precondition(
      DarwinStartRequest.recheckIntervalMs * DarwinStartRequest.maxRechecks < 2_000,
      "start rechecks outlast the hotkey/keyboard wait")

    // Stop requests stop only for stamps at or after clip start; missing timestamps wait rather than clear.
    let clipStart: Int64 = 1_800_000_005_000
    precondition(
      DarwinStopRequest.evaluate(stopRequested: nil, stopRequestedAtMs: nil, clipStartedAtMs: clipStart) == .none)
    precondition(
      DarwinStopRequest.evaluate(stopRequested: "0", stopRequestedAtMs: String(clipStart), clipStartedAtMs: clipStart) == .none)
    precondition(
      DarwinStopRequest.evaluate(stopRequested: "1", stopRequestedAtMs: nil, clipStartedAtMs: clipStart) == .waitingForStamp)
    precondition(
      DarwinStopRequest.evaluate(stopRequested: "1", stopRequestedAtMs: "", clipStartedAtMs: clipStart) == .waitingForStamp)
    precondition(
      DarwinStopRequest.evaluate(stopRequested: "1", stopRequestedAtMs: "0", clipStartedAtMs: clipStart) == .waitingForStamp)
    precondition(
      DarwinStopRequest.evaluate(stopRequested: "1", stopRequestedAtMs: "abc", clipStartedAtMs: clipStart) == .waitingForStamp)
    precondition(
      DarwinStopRequest.evaluate(stopRequested: "1", stopRequestedAtMs: "-1", clipStartedAtMs: clipStart) == .waitingForStamp)
    precondition(
      DarwinStopRequest.evaluate(stopRequested: "1", stopRequestedAtMs: String(clipStart - 1), clipStartedAtMs: clipStart) == .stale)
    precondition(
      DarwinStopRequest.evaluate(stopRequested: "1", stopRequestedAtMs: String(clipStart), clipStartedAtMs: clipStart) == .stop)
    precondition(
      DarwinStopRequest.evaluate(stopRequested: "1", stopRequestedAtMs: String(clipStart + 50), clipStartedAtMs: clipStart) == .stop)

    // Warm-mic stop outcomes: stalled 0-frame clips tear down the warm mic; user cancel avoids spurious errors.
    precondition(
      RecordingStopPolicy.evaluate(
        isAudioInterruption: false, cancelRequested: false, writtenFrames: 16_000,
        capturedAudioMs: 1_000, durationMs: 1_000, minSpeechDurationMs: 250, engineAgeMs: 60_000
      ) == .transcribe)
    precondition(
      RecordingStopPolicy.evaluate(
        isAudioInterruption: false, cancelRequested: false, writtenFrames: 0,
        capturedAudioMs: 0, durationMs: 120, minSpeechDurationMs: 250, engineAgeMs: 60_000
      ) == .transcribe, "brief <250ms stop keeps healthy warm mic")
    precondition(
      RecordingStopPolicy.evaluate(
        isAudioInterruption: false, cancelRequested: false, writtenFrames: 0,
        capturedAudioMs: 0, durationMs: 250, minSpeechDurationMs: 250, engineAgeMs: 60_000
      ) == .stalledZeroFrames, "0-frame clip past 250ms tears down stalled warm mic")
    precondition(
      RecordingStopPolicy.evaluate(
        isAudioInterruption: false, cancelRequested: true, writtenFrames: 0,
        capturedAudioMs: 0, durationMs: 800, minSpeechDurationMs: 250, engineAgeMs: 60_000
      ) == .cancelledBeforeSpeech(releaseWarmMic: true), "user cancel on stalled clip tears down mic without error")
    precondition(
      RecordingStopPolicy.evaluate(
        isAudioInterruption: true, cancelRequested: true, writtenFrames: 0,
        capturedAudioMs: 0, durationMs: 500, minSpeechDurationMs: 250, engineAgeMs: 60_000
      ) == .cancelledBeforeSpeech(releaseWarmMic: false), "user cancel during interruption avoids spurious error")
    precondition(
      RecordingStopPolicy.evaluate(
        isAudioInterruption: false, cancelRequested: true, writtenFrames: 8_000,
        capturedAudioMs: 500, durationMs: 500, minSpeechDurationMs: 250, engineAgeMs: 60_000
      ) == .transcribe, "normal user cancel with frames stays on JS cancel path")
    precondition(
      RecordingStopPolicy.evaluate(
        isAudioInterruption: true, cancelRequested: false, writtenFrames: 1_600,
        capturedAudioMs: 100, durationMs: 100, minSpeechDurationMs: 250, engineAgeMs: 60_000
      ) == .interruptedBeforeSpeech)
    precondition(
      RecordingStopPolicy.evaluate(
        isAudioInterruption: true, cancelRequested: false, writtenFrames: 8_000,
        capturedAudioMs: 500, durationMs: 500, minSpeechDurationMs: 250, engineAgeMs: 60_000
      ) == .transcribe)
    precondition(
      RecordingStopPolicy.evaluate(
        isAudioInterruption: false, cancelRequested: false, writtenFrames: 0,
        capturedAudioMs: 0, durationMs: 249, minSpeechDurationMs: 250, engineAgeMs: 60_000
      ) == .transcribe, "0-frame clip one ms short of 250ms is not stalled")
    precondition(
      RecordingStopPolicy.evaluate(
        isAudioInterruption: false, cancelRequested: true, writtenFrames: 0,
        capturedAudioMs: 0, durationMs: 120, minSpeechDurationMs: 250, engineAgeMs: 60_000
      ) == .transcribe, "quick user cancel with no frames stays on JS cancel path")
    precondition(
      RecordingStopPolicy.evaluate(
        isAudioInterruption: true, cancelRequested: false, writtenFrames: 0,
        capturedAudioMs: 0, durationMs: 800, minSpeechDurationMs: 250, engineAgeMs: 60_000
      ) == .interruptedBeforeSpeech, "interruption with no frames is an interruption, not a stall")
    precondition(
      RecordingStopPolicy.evaluate(
        isAudioInterruption: true, cancelRequested: false, writtenFrames: 4_000,
        capturedAudioMs: 250, durationMs: 250, minSpeechDurationMs: 250, engineAgeMs: 60_000
      ) == .transcribe, "interruption with exactly 250ms captured transcribes")
    precondition(
      RecordingStopPolicy.evaluate(
        isAudioInterruption: true, cancelRequested: true, writtenFrames: 8_000,
        capturedAudioMs: 500, durationMs: 500, minSpeechDurationMs: 250, engineAgeMs: 60_000
      ) == .transcribe, "user cancel during interruption with speech stays on JS cancel path")
    // An engine started moments ago may not have delivered its first buffer: a quick stop isn't a stall.
    precondition(
      RecordingStopPolicy.evaluate(
        isAudioInterruption: false, cancelRequested: false, writtenFrames: 0,
        capturedAudioMs: 0, durationMs: 600, minSpeechDurationMs: 250, engineAgeMs: 600
      ) == .transcribe, "fresh engine, 600ms with no frames is not yet a stall")
    precondition(
      RecordingStopPolicy.evaluate(
        isAudioInterruption: false, cancelRequested: true, writtenFrames: 0,
        capturedAudioMs: 0, durationMs: 600, minSpeechDurationMs: 250, engineAgeMs: 600
      ) == .transcribe, "fresh engine, quick cancel with no frames keeps the warm mic")
    precondition(
      RecordingStopPolicy.evaluate(
        isAudioInterruption: false, cancelRequested: false, writtenFrames: 0,
        capturedAudioMs: 0, durationMs: 1_000, minSpeechDurationMs: 250, engineAgeMs: 1_000
      ) == .stalledZeroFrames, "fresh engine, 1s with no frames is a stall")
    precondition(
      RecordingStopPolicy.evaluate(
        isAudioInterruption: false, cancelRequested: false, writtenFrames: 0,
        capturedAudioMs: 0, durationMs: 600, minSpeechDurationMs: 250, engineAgeMs: 2_501
      ) == .stalledZeroFrames, "engine past its grace, 600ms with no frames is a stall")
    print("Keyboard recording startup gate tests passed")
  }
}
