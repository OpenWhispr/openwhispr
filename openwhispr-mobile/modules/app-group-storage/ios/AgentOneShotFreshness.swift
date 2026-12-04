import Foundation

/// Whether the keyboard's one-shot agent keys are still worth keeping when the
/// app (re)initializes shared state. The keyboard writes them and then opens the
/// app, so on a cold launch they must survive until JS consumes them; anything
/// older than the TTL is a leftover from an earlier session and is removed.
/// The TTL matches FRESH_REQUEST_TTL_MS in src/lib/keyboardAgentSync.ts, which
/// applies the same check when it consumes the keys.
enum AgentOneShotFreshness {
  static let ttlMs: Double = 15_000

  /// `keyboard_agent_request`: JSON carrying `requestedAtMs`.
  static func isFreshRequest(_ json: String?, nowMs: Double) -> Bool {
    guard let data = json?.data(using: .utf8),
          let payload = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let requestedAtMs = (payload["requestedAtMs"] as? NSNumber)?.doubleValue
    else { return false }
    return isFresh(atMs: requestedAtMs, nowMs: nowMs)
  }

  /// `keyboard_agent_action`: dated by its `keyboard_agent_action_at_ms` twin.
  static func isFreshAction(_ action: String?, atMs: String?, nowMs: Double) -> Bool {
    guard action != nil, let atMs, let value = Double(atMs) else { return false }
    return isFresh(atMs: value, nowMs: nowMs)
  }

  /// A timestamp well ahead of the clock (the clock was set back) is stale too,
  /// so it can't stay fresh for as long as the clock takes to catch up.
  private static func isFresh(atMs: Double, nowMs: Double) -> Bool {
    atMs > 0 && abs(nowMs - atMs) <= ttlMs
  }
}
