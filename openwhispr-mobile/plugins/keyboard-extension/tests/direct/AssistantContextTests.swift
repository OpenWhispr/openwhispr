import Foundation

// The user's calendar in the keyboard's own requests: the block the app leaves in the snapshot,
// which instructions get it, and how long a session keeps it.

extension DirectDictationTests {
  static let contextCue = #"\bmy\s+(?:calendar|next\s+meeting|\d{1,2}\s*pm)\b"#
  static let contextSkipCue = #"\bask\s+\w+\s+when\b"#

  /// A snapshot read at the test clock's start, with one meeting an hour on and one a day on.
  static func contextConfig(atMs: Int64 = 1_800_000_000_000) -> String {
    let events = [
      #"{"line":"- Standup · Thu, Jan 14 · 2:00 PM–2:30 PM","endMs":\#(atMs + 3_600_000)}"#,
      #"{"line":"- Design review · Fri, Jan 15 · 10:00 AM–11:00 AM","endMs":\#(atMs + 86_400_000)}"#,
    ].joined(separator: ",")
    let context =
      #""context":{"heading":"USER CONTEXT:\nRules.","cue":\#(jsonString(contextCue)),"skipCue":\#(jsonString(contextSkipCue)),"until":"Thu, Jan 21","atMs":\#(atMs),"events":[\#(events)]}"#
    return assistantConfig.replacingOccurrences(of: #""tones":{"formal":"Be formal."}}"#, with: #""tones":{"formal":"Be formal."}},\#(context)"#)
  }

  static func jsonString(_ text: String) -> String {
    String(data: (try? JSONEncoder().encode(text)) ?? Data(), encoding: .utf8) ?? "\"\""
  }

  static func testAssistantContext() {
    assistantContextDecodes()
    assistantContextBlock()
    assistantContextCueVectors()
    assistantContextInRequests()
  }

  static func assistantContextDecodes() {
    let context = DirectDictationConfig.decode(contextConfig())?.assistant?.context
    expect(context?.heading, "USER CONTEXT:\nRules.", "context: heading decoded")
    expect(context?.events.count, 2, "context: events decoded")
    expect(context?.until, "Thu, Jan 21", "context: last day decoded")
    expect(context?.atMs, 1_800_000_000_000, "context: read time decoded")
    expect(DirectDictationConfig.decode(assistantConfig)?.assistant?.context == nil, true, "context: absent block is off")
    // A calendar without its rules is never sent.
    let noHeading = contextConfig().replacingOccurrences(of: #""heading":"USER CONTEXT:\nRules.","#, with: "")
    expect(DirectDictationConfig.decode(noHeading)?.assistant != nil, true, "context: a broken block keeps the assistant")
    expect(DirectDictationConfig.decode(noHeading)?.assistant?.context == nil, true, "context: a broken block is off")
  }

  static func assistantContextBlock() {
    let now: Int64 = 1_800_000_000_000
    guard let context = DirectDictationConfig.decode(contextConfig())?.assistant?.context,
      let utc = TimeZone(identifier: "UTC")
    else {
      expect("missing", "decoded", "context: fixture decodes")
      return
    }
    func block(_ instruction: String, field: DirectAssistantField = .empty, at nowMs: Int64 = now) -> String? {
      DirectAssistantRequests.userContext(context, instruction: instruction, field: field, nowMs: nowMs, timeZone: utc)
    }
    expect(
      block("Tell Sam I'm free after my 2pm"),
      "USER CONTEXT:\nRules.\n\nNOW:\nFriday, January 15, 2027 at 8:00 AM\n\nCALENDAR (through Thu, Jan 21):\n<calendar>\n- Standup · Thu, Jan 14 · 2:00 PM–2:30 PM\n- Design review · Fri, Jan 15 · 10:00 AM–11:00 AM\n</calendar>",
      "context: block for an instruction about the user's time"
    )
    expect(block("WHAT'S ON MY CALENDAR") != nil, true, "context: cue ignores case")
    expect(block("Say yes") == nil, true, "context: none without a cue")
    expect(block("Ask Sam when my next meeting is") == nil, true, "context: none for a question put to someone else")
    expect(block("Move my 2pm", field: DirectAssistantField(selectedText: "see you then")) == nil, true,
           "context: none for a rewrite")
    expect(
      block("When is my next meeting", at: now + 3_600_000)?.contains("Standup"), false,
      "context: a meeting that has ended is dropped"
    )
    expect(
      block("When is my next meeting", at: now + 86_400_000)?.contains("<calendar>\nNo meetings listed.\n</calendar>"), true,
      "context: every meeting ended"
    )
    expect(block("When is my next meeting", at: now + 86_400_001) == nil, true, "context: none once a day old")
    expect(
      DirectAssistantRequests.userContext(nil, instruction: "my calendar", field: .empty, nowMs: now) == nil, true,
      "context: none when the app left none"
    )
    // A pattern this side can't compile matches nothing.
    let broken = DirectDictationConfig.Assistant.Context(
      heading: "H", cue: "(", skipCue: "x", events: [], until: "Thu, Jan 21", atMs: now
    )
    expect(
      DirectAssistantRequests.userContext(broken, instruction: "my calendar", field: .empty, nowMs: now) == nil, true,
      "context: none for a pattern that doesn't compile"
    )

    expect(
      DirectAssistantRequests.systemPrompt(
        assistantParts, tone: "formal", field: DirectAssistantField(contextBefore: "Hi"), userContext: "USER CONTEXT:\nX"
      ),
      "BASE\n\nFIELD CONTEXT:\nThe following is text near the cursor — match its tone and thread, don't repeat it.\nBefore cursor: Hi\n\nUSER CONTEXT:\nX\n\nBe formal.\n\nOutput in language code: en",
      "context: after the field, before the tone"
    )
    expect(
      DirectAssistantRequests.systemPrompt(
        assistantParts, tone: nil, field: DirectAssistantField(selectedText: "old"), userContext: "USER CONTEXT:\nX"
      ).contains("USER CONTEXT"), false,
      "context: never in a rewrite's prompt"
    )
  }

  /// The app's own patterns, written for JavaScript, must pick the same instructions here.
  static func assistantContextCueVectors() {
    struct Vectors: Decodable {
      struct Case: Decodable {
        let text: String
        let attaches: Bool
      }

      let cue: String
      let skipCue: String
      let cases: [Case]
    }
    let url = fixtures.appendingPathComponent("schedule-cue-vectors.json")
    guard let data = try? Data(contentsOf: url), let vectors = try? JSONDecoder().decode(Vectors.self, from: data) else {
      expect("unreadable", "readable", "schedule-cue-vectors.json at \(url.path)")
      return
    }
    let context = DirectDictationConfig.Assistant.Context(
      heading: "H", cue: vectors.cue, skipCue: vectors.skipCue, events: [], until: "Thu, Jan 21", atMs: 0
    )
    expect(vectors.cases.isEmpty, false, "cue vectors: has cases")
    for vector in vectors.cases {
      let block = DirectAssistantRequests.userContext(context, instruction: vector.text, field: .empty, nowMs: 0)
      expect(block != nil, vector.attaches, "cue vectors: \(vector.text)")
    }
  }

  static func assistantContextInRequests() {
    let a = AssistantHarness(config: contextConfig())
    let h = a.h
    defer { h.cleanup() }
    func prompt() -> String { sentJSON(h.transport.sends.last)["systemPrompt"] as? String ?? "" }

    a.instruct("Tell Sam I'm free after my 2pm")
    expect(prompt().contains("<calendar>\n- Standup"), true, "context request: compose carries the calendar")
    h.transport.sends.last?.complete(200, stream(["v1"]))
    let sessionId = a.results.last?.sessionId ?? ""

    expect(h.dictation.regenerateAssistant(sessionId: sessionId) == nil, true, "context request: regenerate asked")
    expect(prompt().contains("<calendar>\n- Standup"), true, "context request: regenerate keeps it")
    h.transport.sends.last?.complete(200, stream(["v2"]))

    a.instruct("make it shorter", followUpOf: sessionId)
    expect(prompt().contains("<calendar>\n- Standup"), true, "context request: a follow-up without a cue keeps it")
    h.transport.sends.last?.complete(200, stream(["v3"]))

    // The app stopped letting the assistant read the calendar: the session drops it for good.
    h.configJSON = assistantConfig
    expect(h.dictation.regenerateAssistant(sessionId: sessionId) == nil, true, "context request: regenerate after switch-off")
    expect(prompt().contains("USER CONTEXT"), false, "context request: dropped once the app withdraws it")
    h.transport.sends.last?.complete(200, stream(["v4"]))
    h.configJSON = contextConfig()
    expect(h.dictation.regenerateAssistant(sessionId: sessionId) == nil, true, "context request: regenerate after switch-on")
    expect(prompt().contains("USER CONTEXT"), false, "context request: not brought back")
    h.transport.sends.last?.complete(200, stream(["v5"]))

    let b = AssistantHarness(config: contextConfig())
    defer { b.h.cleanup() }
    b.instruct("write a hello")
    expect(
      sentJSON(b.h.transport.sends.last)["systemPrompt"] as? String, "BASE\n\nOutput in language code: en",
      "context request: an instruction without a cue is sent as before"
    )
  }
}
