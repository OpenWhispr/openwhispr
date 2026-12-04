import Foundation

@main
struct AgentOneShotFreshnessTests {
  static let now: Double = 1_800_000_000_000

  static func main() {
    freshRequestSurvivesAColdLaunch()
    staleOrUnreadableRequestIsRemoved()
    freshActionSurvivesAColdLaunch()
    staleOrIncompleteActionIsRemoved()
    print("AgentOneShotFreshnessTests: all passed")
  }

  static func expect(_ condition: Bool, _ message: String) {
    precondition(condition, message)
  }

  static func request(atMs: Double) -> String {
    "{\"kind\":\"compose\",\"requestedAtMs\":\(Int64(atMs))}"
  }

  static func freshRequestSurvivesAColdLaunch() {
    expect(AgentOneShotFreshness.isFreshRequest(request(atMs: now - 800), nowMs: now), "just written")
    expect(AgentOneShotFreshness.isFreshRequest(request(atMs: now - 15_000), nowMs: now), "at the TTL")
    expect(
      AgentOneShotFreshness.isFreshRequest(
        "{\"kind\":\"follow_up\",\"sessionId\":\"s\",\"requestedAtMs\":\(Int64(now))}", nowMs: now),
      "follow-up")
  }

  static func staleOrUnreadableRequestIsRemoved() {
    expect(!AgentOneShotFreshness.isFreshRequest(nil, nowMs: now), "absent")
    expect(!AgentOneShotFreshness.isFreshRequest(request(atMs: now - 15_001), nowMs: now), "past the TTL")
    expect(!AgentOneShotFreshness.isFreshRequest(request(atMs: now + 60_000), nowMs: now), "from the future")
    expect(!AgentOneShotFreshness.isFreshRequest("{\"kind\":\"compose\"}", nowMs: now), "no timestamp")
    expect(!AgentOneShotFreshness.isFreshRequest("{\"requestedAtMs\":\"soon\"}", nowMs: now), "timestamp not a number")
    expect(!AgentOneShotFreshness.isFreshRequest("{\"requestedAtMs\":0}", nowMs: now), "zero timestamp")
    expect(!AgentOneShotFreshness.isFreshRequest("not json", nowMs: now), "not JSON")
    expect(!AgentOneShotFreshness.isFreshRequest("[1]", nowMs: now), "not an object")
  }

  static func freshActionSurvivesAColdLaunch() {
    expect(
      AgentOneShotFreshness.isFreshAction("{}", atMs: String(Int64(now - 800)), nowMs: now),
      "just written")
  }

  static func staleOrIncompleteActionIsRemoved() {
    let fresh = String(Int64(now))
    expect(!AgentOneShotFreshness.isFreshAction(nil, atMs: fresh, nowMs: now), "twin without an action")
    expect(!AgentOneShotFreshness.isFreshAction("{}", atMs: nil, nowMs: now), "action without its twin")
    expect(!AgentOneShotFreshness.isFreshAction("{}", atMs: "soon", nowMs: now), "twin not a number")
    expect(
      !AgentOneShotFreshness.isFreshAction("{}", atMs: String(Int64(now - 15_001)), nowMs: now),
      "past the TTL")
  }
}
