// Darwin requests can arrive before JS restores local preferences. Keep only
// the latest original job, and never revive one stopped or replaced while waiting.
struct KeyboardRecordingStartupGate {
  private var pendingJobId: String?

  mutating func requestStart(
    jobId: String, isReady: Bool, stopRequested: Bool = false, cancelled: Bool = false
  ) -> Bool {
    if stopRequested || cancelled {
      pendingJobId = nil
      return false
    }
    pendingJobId = isReady ? nil : jobId
    return isReady
  }

  mutating func release(currentJobId: String?, stopRequested: Bool, cancelled: Bool) -> Bool {
    defer { pendingJobId = nil }
    guard let pendingJobId else { return false }
    return pendingJobId == currentJobId && !stopRequested && !cancelled
  }

  mutating func reset() {
    pendingJobId = nil
  }
}

// Any app can post the startRecording Darwin name, so a post is honoured only
// for a start request the keyboard or hotkey stamped in the App Group (which
// other apps can't write) just before posting. Each stamp starts one recording.
enum DarwinStartRequest {
  static let maxAgeMs: Int64 = 10_000
  // How long the start observer keeps looking for a stamp that hasn't reached
  // the app's process yet: about 1 s, well inside the keyboard's 2.4 s wait
  // for the recording before it falls back.
  static let recheckIntervalMs = 100
  static let maxRechecks = 10

  static func isFresh(stampMs: String?, nowMs: Int64, maxAgeMs: Int64 = DarwinStartRequest.maxAgeMs) -> Bool {
    guard let stampMs, let requestedAtMs = Int64(stampMs) else { return false }
    let ageMs = nowMs - requestedAtMs
    return ageMs >= 0 && ageMs <= maxAgeMs
  }
}
