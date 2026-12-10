import Foundation

/// The app's background session as the keyboard sees it, and what the dictation pill does when it
/// can't be trusted.
///
/// While its background session can record, the app sets `background_session_ready` to "1" and
/// writes an epoch-ms heartbeat (a decimal string) to the App Group every second
/// (modules/app-group-storage/ios/AppGroupStorageModule.swift). An app the user swipes away is
/// killed without running any code, so the flag stays "1" and only the heartbeat's age shows the
/// app is gone. Pinned by tests/direct/BackgroundSessionTests.swift.
enum KeyboardBackgroundSession {
  static let readyKey = "background_session_ready"
  static let heartbeatKey = "background_session_heartbeat"
  /// Five missed heartbeats: a backgrounded app's timer can run late, and a ready app read as
  /// gone would only cost the in-place route, never a take.
  static let heartbeatFreshMs: Double = 5_000

  static func isReady(readyFlag: String?, heartbeat: String?, nowMs: Double) -> Bool {
    guard readyFlag == "1", let heartbeatMs = heartbeat.flatMap({ Double($0) }) else { return false }
    return nowMs - heartbeatMs <= heartbeatFreshMs
  }

  /// A dictation start the app never acknowledged. When the app is gone (its heartbeat went stale
  /// while the keyboard waited) and the keyboard can record the take itself now, the same tap
  /// records there, instead of asking the user to tap again. A start that merely timed out with
  /// the app alive, and an instruction for the assistant (its request was written for the app),
  /// keep the issue.
  static func recordsDirectAfterUnansweredStart(
    appGone: Bool, agentRecording: Bool, routeNow: KeyboardMicTapRoute
  ) -> Bool {
    appGone && !agentRecording && routeNow == .direct
  }
}
