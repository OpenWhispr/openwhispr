import Foundation

/// The app's background session: whether the keyboard trusts it to record in place, and what the
/// pill does when a start it sent goes unanswered because the app was closed.
extension DirectDictationTests {
  static func testBackgroundSession() {
    backgroundSessionReadiness()
    backgroundSessionUnansweredStart()
  }

  static func backgroundSessionReadiness() {
    let now: Double = 1_800_000_000_000
    func ready(_ flag: String?, _ heartbeat: String?) -> Bool {
      KeyboardBackgroundSession.isReady(readyFlag: flag, heartbeat: heartbeat, nowMs: now)
    }
    expect(KeyboardBackgroundSession.readyKey, "background_session_ready", "background session: ready key")
    expect(KeyboardBackgroundSession.heartbeatKey, "background_session_heartbeat", "background session: heartbeat key")
    expect(KeyboardBackgroundSession.heartbeatFreshMs, 5_000, "background session: fresh for 5 s")
    expect(ready("1", String(Int64(now))), true, "background session: a fresh heartbeat is ready")
    expect(ready("1", String(Int64(now - 5_000))), true, "background session: exactly 5 s old is ready")
    // The device log: the swiped-away app left the flag set; its heartbeat was 7.4 s old.
    expect(ready("1", String(Int64(now - 7_351))), false, "background session: a closed app's flag isn't trusted")
    expect(ready("1", String(Int64(now - 5_001))), false, "background session: 5.001 s old is gone")
    expect(ready("1", nil), false, "background session: no heartbeat is gone")
    expect(ready("1", "garbage"), false, "background session: an unreadable heartbeat is gone")
    expect(ready("0", String(Int64(now))), false, "background session: the app said it can't record")
    expect(ready(nil, String(Int64(now))), false, "background session: no flag")
  }

  static func backgroundSessionUnansweredStart() {
    expect(
      KeyboardBackgroundSession.recordsDirectAfterUnansweredStart(appGone: true, agentRecording: false, routeNow: .direct),
      true, "unanswered start: a closed app's tap records in the keyboard"
    )
    expect(
      KeyboardBackgroundSession.recordsDirectAfterUnansweredStart(appGone: false, agentRecording: false, routeNow: .direct),
      false, "unanswered start: a start that timed out with the app alive keeps the issue"
    )
    expect(
      KeyboardBackgroundSession.recordsDirectAfterUnansweredStart(appGone: true, agentRecording: true, routeNow: .direct),
      false, "unanswered start: an instruction for the assistant keeps the issue"
    )
    for route in [KeyboardMicTapRoute.handoff, .inPlace, .meetingRecording] {
      expect(
        KeyboardBackgroundSession.recordsDirectAfterUnansweredStart(appGone: true, agentRecording: false, routeNow: route),
        false, "unanswered start: no take of the keyboard's own when the route is \(route)"
      )
    }
  }
}
