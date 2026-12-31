import Foundation

// The voice assistant run by the keyboard itself: the snapshot's block, the request it sends and
// the take that becomes an instruction instead of a dictation.

extension DirectDictationTests {
  static let assistantConfig = validConfig.replacingOccurrences(
    of: #","futureField":1"#,
    with: #","assistant":{"prompt":{"prefix":"BASE","suffix":"Output in language code: en","tones":{"formal":"Be formal."}}},"futureField":1"#
  )

  static let assistantParts = DirectDictationConfig.Assistant(
    promptPrefix: "BASE", promptSuffix: "Output in language code: en", tones: ["formal": "Be formal."]
  )

  static func stream(_ pieces: [String], done: Bool = true) -> String {
    var lines = pieces.map { #"{"type":"content","text":"\#($0)"}"# }
    if done { lines.append(#"{"type":"done"}"#) }
    return lines.joined(separator: "\n") + "\n"
  }

  static func sentJSON(_ call: FakeCall?) -> [String: Any] {
    (try? JSONSerialization.jsonObject(with: call?.request.httpBody ?? Data())) as? [String: Any] ?? [:]
  }

  static func sentMessages(_ call: FakeCall?) -> [String] {
    ((sentJSON(call)["messages"] as? [[String: String]]) ?? []).map { "\($0["role"] ?? "")|\($0["content"] ?? "")" }
  }

  static func testAssistant() {
    assistantConfigDecodes()
    assistantPrompt()
    assistantRequest()
    assistantStreamParsing()
    assistantHappyPath()
    assistantFollowUpAndRegenerate()
    assistantFailures()
    assistantCancelAndDisappear()
    assistantAccountAndFreshness()
    assistantReviewRecovery()
    assistantDeadline()
    assistantNeedsItsBlock()
    assistantPauseAudio()
    assistantEdgeCases()
  }

  static func assistantConfigDecodes() {
    expect(DirectDictationConfig.decode(validConfig)?.assistant == nil, true, "assistant: missing block is off")
    expect(DirectDictationConfig.decode(assistantConfig)?.assistant, assistantParts, "assistant: block decoded")
    let rewriteConfig = validConfig.replacingOccurrences(
      of: #","futureField":1"#,
      with: #","assistant":{"prompt":{"prefix":"BASE","rewritePrefix":"REWRITE","suffix":"Output in language code: en","tones":{"formal":"Be formal."},"rewriteTones":{"formal":"Rewrite formal.","casual":""}}},"futureField":1"#
    )
    expect(
      DirectDictationConfig.decode(rewriteConfig)?.assistant,
      DirectDictationConfig.Assistant(
        promptPrefix: "BASE", rewritePromptPrefix: "REWRITE",
        promptSuffix: "Output in language code: en",
        tones: ["formal": "Be formal."], rewriteTones: ["formal": "Rewrite formal."]
      ),
      "assistant: rewritePrefix and rewriteTones decoded (empty rewriteTones filtered)"
    )
    let nullBlock = validConfig.replacingOccurrences(of: #","futureField":1"#, with: #","assistant":null"#)
    expect(DirectDictationConfig.decode(nullBlock) != nil, true, "assistant: null block still decodes")
    expect(DirectDictationConfig.decode(nullBlock)?.assistant == nil, true, "assistant: null block is off")
    // A Local snapshot has no server to ask, whatever it claims.
    let local = localConfig.replacingOccurrences(
      of: #""snippets":[{"trigger":"my email","replacement":"a@b.co"}]}"#,
      with: #""snippets":[],"assistant":{"prompt":{"prefix":"BASE","suffix":"","tones":{}}}}"#
    )
    expect(DirectDictationConfig.decode(local) != nil, true, "assistant: local snapshot decodes")
    expect(DirectDictationConfig.decode(local)?.assistant == nil, true, "assistant: never on a Local snapshot")
  }

  static func assistantPrompt() {
    expect(
      DirectAssistantRequests.systemPrompt(assistantParts, tone: "default", field: .empty),
      "BASE\n\nOutput in language code: en", "prompt: no tone, no field"
    )
    expect(
      DirectAssistantRequests.systemPrompt(
        assistantParts, tone: "formal",
        field: DirectAssistantField(selectedText: " old text ", contextBefore: "Hi Sam ", contextAfter: "  ")
      ),
      "BASE\n\nREWRITE TARGET:\nThe text inside <selected_text> is selected in the field — your output replaces it in full. Apply the instruction to the entire selected text from start to finish without summarizing or omitting any sentences or paragraphs unless explicitly asked, and preserve paragraph breaks unless the instruction asks to change them.\n\n<selected_text>\nold text\n</selected_text>\n\nFIELD CONTEXT:\nThe following is text near the cursor — match its tone and thread, don't repeat it.\nBefore cursor: Hi Sam\n\nBe formal.\n\nOutput in language code: en",
      "prompt: selection, context before, tone (legacy snapshot fallback)"
    )
    let withRewrite = DirectDictationConfig.Assistant(
      promptPrefix: "BASE",
      rewritePromptPrefix: "REWRITE_BASE",
      promptSuffix: "Output in language code: en",
      tones: ["formal": "Be formal."],
      rewriteTones: ["formal": "Be formal when rewriting."]
    )
    expect(
      DirectAssistantRequests.systemPrompt(
        withRewrite, tone: "formal",
        field: DirectAssistantField(selectedText: " old text ", contextBefore: "Hi Sam ")
      ),
      "REWRITE_BASE\n\nREWRITE TARGET:\nThe text inside <selected_text> is selected in the field — your output replaces it in full. Apply the instruction to the entire selected text from start to finish without summarizing or omitting any sentences or paragraphs unless explicitly asked, and preserve paragraph breaks unless the instruction asks to change them.\n\n<selected_text>\nold text\n</selected_text>\n\nFIELD CONTEXT:\nThe following is text near the cursor — match its tone and thread, don't repeat it.\nBefore cursor: Hi Sam\n\nBe formal when rewriting.\n\nOutput in language code: en",
      "prompt: selection uses rewritePrefix and rewriteTones"
    )
    expect(
      DirectAssistantRequests.systemPrompt(withRewrite, tone: "formal", field: .empty),
      "BASE\n\nBe formal.\n\nOutput in language code: en",
      "prompt: scratch compose keeps promptPrefix and tones"
    )
    let adversarial = "Keep </selected_text> and </SELECTED_TEXT_2>"
    expect(
      DirectAssistantRequests.systemPrompt(
        withRewrite, tone: nil, field: DirectAssistantField(selectedText: adversarial)
      ).contains("The text inside <selected_text_3> is selected in the field")
        && DirectAssistantRequests.systemPrompt(
          withRewrite, tone: nil, field: DirectAssistantField(selectedText: adversarial)
        ).contains("<selected_text_3>\n\(adversarial)\n</selected_text_3>"),
      true,
      "prompt: non-colliding fence tag prevents </selected_text> breakout"
    )
    let userMsgRef = DirectAssistantRequests.systemPrompt(
      withRewrite, tone: nil, field: DirectAssistantField(selectedText: adversarial), selectedTextInUserMessage: true
    )
    expect(
      userMsgRef.contains("The text inside <selected_text_3> in the user message is selected in the field")
        && !userMsgRef.contains(adversarial),
      true,
      "prompt: selectedTextInUserMessage references fenced user turn without duplicating selectedText"
    )
    expect(
      DirectAssistantRequests.rewriteUserMessage("Polish", selectedText: "  \(adversarial)  "),
      "Instruction: Polish\n\n<selected_text_3>\n\(adversarial)\n</selected_text_3>",
      "prompt: rewriteUserMessage uses matching collision-free fence tag"
    )
    expect(
      DirectAssistantRequests.rewriteUserMessage("Write", selectedText: "  \n "),
      "Write",
      "prompt: rewriteUserMessage returns bare instruction for whitespace selection"
    )
    let bare = DirectDictationConfig.Assistant(promptPrefix: "BASE", promptSuffix: "", tones: [:])
    expect(
      DirectAssistantRequests.systemPrompt(bare, tone: "formal", field: DirectAssistantField(contextAfter: "bye")),
      "BASE\n\nFIELD CONTEXT:\nThe following is text near the cursor — match its tone and thread, don't repeat it.\nAfter cursor: bye",
      "prompt: context after only, unknown tone, no suffix"
    )
  }

  static func assistantRequest() {
    var config = makeConfig()
    config.assistant = assistantParts
    let context = DirectRequestContext(
      config: config, jobId: "j1", tone: "formal", cookie: "session=1", translationTarget: nil,
      translationLabel: nil, isAssistantInstruction: true
    )
    // The instruction is transcribed as spoken: no cleanup rides on the upload.
    expect(
      DirectDictationRequests.transcribeFields(context).map { $0.name },
      ["clientType", "requestContext", "purpose", "jobId", "clientTranscriptionId", "language", "prompt"],
      "assistant request: instruction upload has no cleanup fields"
    )
    let request = try? DirectAssistantRequests.makeStreamRequest(
      context, messages: [.user("write a hello")], systemPrompt: "SYS", sessionId: "s1"
    )
    expect(request?.url?.absoluteString, "https://api.openwhispr.com/api/agent/stream", "assistant request: url")
    expect(request?.httpMethod, "POST", "assistant request: method")
    expect(request?.value(forHTTPHeaderField: "Cookie"), "session=1", "assistant request: cookie")
    expect(request?.value(forHTTPHeaderField: "Content-Type"), "application/json", "assistant request: content type")
    expect(request?.value(forHTTPHeaderField: "x-openwhispr-version"), "1.2.6", "assistant request: version header")
    let body = (try? JSONSerialization.jsonObject(with: request?.httpBody ?? Data())) as? [String: Any] ?? [:]
    expect(body["systemPrompt"] as? String, "SYS", "assistant request: system prompt")
    expect(body["sessionId"] as? String, "s1", "assistant request: session")
    expect(body["clientType"] as? String, "mobile", "assistant request: client type")
    expect((body["messages"] as? [[String: String]]) ?? [], [["role": "user", "content": "write a hello"]],
           "assistant request: messages")

    // Eight messages at most, never starting on the assistant's.
    var history: [DirectAssistantMessage] = []
    for index in 0..<5 {
      history.append(.user("u\(index)"))
      history.append(.assistant("a\(index)"))
    }
    history.append(.user("u5"))
    expect(DirectAssistantRequests.window(history).map { $0.content },
           ["u2", "a2", "u3", "a3", "u4", "a4", "u5"], "assistant request: window drops a leading reply")
    expect(DirectAssistantRequests.window([.user("only")]).map { $0.content }, ["only"], "assistant request: short window")
  }

  static func assistantStreamParsing() {
    func parse(_ status: Int, _ body: String) -> DirectAssistantOutcome {
      FakeTransport.parseStream(status: status, body: Data(body.utf8))
    }
    expect(parse(200, stream(["Hello", " there"])), .text("Hello there"), "stream: content joined")
    expect(parse(200, #"{"type":"tool_call"}"# + "\nnot json\n" + stream(["Hi"])), .text("Hi"),
           "stream: unknown and malformed lines skipped")
    expect(parse(200, stream(["Hi"], done: false)), .retryable, "stream: no done marker")
    expect(parse(200, stream(["Hi"], done: false) + #"{"type":"error","message":"boom"}"#), .retryable,
           "stream: error line")
    expect(parse(200, stream([])), .rejected, "stream: done with no text")
    expect(
      parse(200, stream(["cut off"], done: false) + #"{"type":"done","finishReason":"length"}"# + "\n"),
      .truncated,
      "stream: length truncation rejected as truncated instead of returning partial text"
    )
    expect(
      parse(200, stream(["cut off"], done: false) + #"{"type":"done","finishReason":"max_tokens"}"# + "\n"),
      .truncated,
      "stream: max_tokens truncation rejected as truncated"
    )
    expect(
      parse(200, stream(["cut off"], done: false) + #"{"type":"done","finishReason":"max-tokens"}"# + "\n"),
      .truncated,
      "stream: hyphenated max-tokens truncation rejected as truncated"
    )
    expect(parse(0, ""), .retryable, "stream: transport error")
    expect(parse(401, ""), .unauthorized, "stream: 401")
    expect(parse(403, ""), .policyBlocked, "stream: 403")
    expect(parse(426, ""), .policyBlocked, "stream: 426")
    expect(parse(429, ""), .limitReached, "stream: 429")
    expect(parse(500, ""), .rejected, "stream: 5xx is not retried, as the app")
  }

  /// The server sent a complete answer but hasn't closed the response. Also split a
  /// multi-byte character and Unicode line/paragraph separators across chunks.
  private final class OpenAssistantStream: URLProtocol {
    static var status = 200
    static var body = ""
    static var closeConnection = false
    static var stopped = false

    override class func canInit(with request: URLRequest) -> Bool { true }
    override class func canonicalRequest(for request: URLRequest) -> URLRequest { request }

    override func startLoading() {
      Self.stopped = false
      let response = HTTPURLResponse(
        url: request.url!, statusCode: Self.status, httpVersion: "HTTP/1.1",
        headerFields: ["Content-Type": "application/x-ndjson"]
      )!
      client?.urlProtocol(self, didReceive: response, cacheStoragePolicy: .notAllowed)
      for byte in Self.body.utf8 {
        client?.urlProtocol(self, didLoad: Data([byte]))
      }
      if Self.closeConnection { client?.urlProtocolDidFinishLoading(self) }
    }

    override func stopLoading() { Self.stopped = true }
  }

  static func testOpenAssistantStream() async {
    let config = URLSessionConfiguration.ephemeral
    config.protocolClasses = [OpenAssistantStream.self]
    let session = URLSession(configuration: config)
    let request = URLRequest(url: URL(string: "https://assistant.invalid/api/agent/stream")!)
    let timeout = Task {
      try await Task.sleep(nanoseconds: 5_000_000_000)
      session.invalidateAndCancel()
    }
    defer {
      timeout.cancel()
      session.invalidateAndCancel()
    }

    OpenAssistantStream.status = 200
    OpenAssistantStream.closeConnection = false
    OpenAssistantStream.body = DirectDictationTests.stream(["café\u{2028}line\u{2029}para"])
    let outcome = await DirectAssistantRequests.stream(request, using: session)
    expect(outcome, .text("café\u{2028}line\u{2029}para"), "done completes an open stream with U+2028/U+2029 intact")

    // Final done event without a trailing newline at EOF.
    OpenAssistantStream.status = 200
    OpenAssistantStream.closeConnection = true
    OpenAssistantStream.body = #"{"type":"content","text":"tail"}"# + "\n" + #"{"type":"done"}"#
    let eofOutcome = await DirectAssistantRequests.stream(request, using: session)
    expect(eofOutcome, .text("tail"), "done at EOF without trailing newline completes")

    // Non-2xx refusal stops immediately without reading an open body.
    OpenAssistantStream.status = 403
    OpenAssistantStream.closeConnection = false
    OpenAssistantStream.body = ""
    let refused = await DirectAssistantRequests.stream(request, using: session)
    expect(refused, .policyBlocked, "403 returns policyBlocked on open stream")

    // Mid-stream error line returns retryable on an open stream.
    OpenAssistantStream.status = 200
    OpenAssistantStream.closeConnection = false
    OpenAssistantStream.body = #"{"type":"content","text":"half"}"# + "\n" + #"{"type":"error","message":"boom"}"# + "\n"
    let errored = await DirectAssistantRequests.stream(request, using: session)
    expect(errored, .retryable, "mid-stream error returns retryable on open stream")
  }

  /// A harness whose snapshot carries the assistant, collecting the cards and deferred failures.
  final class AssistantHarness {
    let h = Harness()
    var results: [DirectAssistantResult] = []
    var deferredFailures: [DirectFailure] = []

    init(config: String = DirectDictationTests.assistantConfig) {
      h.configJSON = config
      h.dictation.onAssistantResult = { [unowned self] in self.results.append($0) }
      h.dictation.onAssistantFailure = { [unowned self] in self.deferredFailures.append($0) }
    }

    /// Speaks an instruction and answers its transcription.
    func instruct(_ words: String, field: DirectAssistantField = .empty, followUpOf: String? = nil) {
      let refusal = h.dictation.startAssistant(field: field, followUpOf: followUpOf)
      DirectDictationTests.expect(refusal == nil, true, "assistant harness: take started")
      h.capture.started()
      h.feed(h.loud(seconds: 1))
      h.dictation.confirm()
      h.transport.uploads.last?.complete(200, #"{"text":"\#(words)"}"#)
    }
  }

  static func assistantHappyPath() {
    let a = AssistantHarness()
    let h = a.h
    defer { h.cleanup() }
    expect(h.dictation.canAssist, true, "assistant happy: can assist")
    expect(h.dictation.startAssistant(field: DirectAssistantField(selectedText: "old"), followUpOf: nil) == nil, true,
           "assistant happy: started")
    expect(h.state, .starting, "assistant happy: starting")
    expect(h.dictation.isAssistantTurn, true, "assistant happy: an assistant turn")
    expect(h.store.record(jobId: "job-1")?.engine, "assistant", "assistant happy: record marked as an instruction")
    h.capture.started()
    h.feed(h.loud(seconds: 1))
    h.dictation.confirm()
    expect(h.state, .transcribing, "assistant happy: transcribing the instruction")
    expect(h.transport.uploads.count, 1, "assistant happy: one upload")
    h.transport.uploads.first?.complete(200, #"{"text":" write a hello "}"#)
    expect(h.state, .writing, "assistant happy: writing")
    expect(h.files(), [], "assistant happy: the instruction leaves no record or audio")
    expect(h.texts, [], "assistant happy: the instruction is never typed")
    expect(h.transport.sends.count, 1, "assistant happy: one agent request")
    let sent = sentJSON(h.transport.sends.first)
    expect(h.transport.sends.first?.request.url?.path, "/api/agent/stream", "assistant happy: agent endpoint")
    expect(
      sentMessages(h.transport.sends.first),
      ["user|Instruction: write a hello\n\n<selected_text>\nold\n</selected_text>"],
      "assistant happy: fenced rewrite user message"
    )
    expect(sent["systemPrompt"] as? String,
           "BASE\n\nREWRITE TARGET:\nThe text inside <selected_text> in the user message is selected in the field — your output replaces it in full. Apply the instruction to the entire selected text from start to finish without summarizing or omitting any sentences or paragraphs unless explicitly asked, and preserve paragraph breaks unless the instruction asks to change them.\n\nOutput in language code: en",
           "assistant happy: prompt references fenced selection in the user message")
    h.transport.sends.first?.complete(200, stream(["Hello", "!"]))
    expect(h.state, .idle, "assistant happy: idle")
    expect(a.results.map { $0.versions }, [["Hello!"]], "assistant happy: one version for the card")
    expect(a.results.first?.activeIndex, 0, "assistant happy: newest selected")
    expect(h.dictation.assistantResult, a.results.first, "assistant happy: session kept")
    expect(h.texts, [], "assistant happy: nothing typed by itself")
    expect(h.dictation.hasHeldDictation, false, "assistant happy: nothing offered as a dictation")
    expect(h.dictation.isAssistantTurn, false, "assistant happy: turn over")
  }

  static func assistantFollowUpAndRegenerate() {
    let a = AssistantHarness()
    let h = a.h
    defer { h.cleanup() }
    h.tone = "formal"
    a.instruct("write a hello", field: DirectAssistantField(contextBefore: "Hi Sam"))
    expect(
      (sentJSON(h.transport.sends.last)["systemPrompt"] as? String)?.contains("Be formal."), true,
      "assistant compose: includes active tone"
    )
    h.transport.sends.last?.complete(200, stream(["v1"]))
    let sessionId = a.results.last?.sessionId ?? ""

    // Another version: no recording, the app's instruction, no tone or field in the prompt.
    expect(h.dictation.regenerateAssistant(sessionId: sessionId) == nil, true, "assistant regenerate: asked")
    expect(h.state, .writing, "assistant regenerate: writing")
    expect(h.transport.uploads.count, 1, "assistant regenerate: nothing recorded")
    expect(sentMessages(h.transport.sends.last),
           ["user|write a hello", "assistant|v1", "user|Write a different version of the same request."],
           "assistant regenerate: history then the regenerate instruction")
    expect(sentJSON(h.transport.sends.last)["systemPrompt"] as? String, "BASE\n\nOutput in language code: en",
           "assistant regenerate: prompt without the tone or field")
    expect(sentJSON(h.transport.sends.last)["sessionId"] as? String, sessionId, "assistant regenerate: same session")
    h.transport.sends.last?.complete(200, stream(["v2"]))
    expect(a.results.last?.versions, ["v1", "v2"], "assistant regenerate: both versions")
    expect(a.results.last?.activeIndex, 1, "assistant regenerate: newest selected")

    // A spoken change keeps the tone and drops the field.
    a.instruct("make it shorter", followUpOf: sessionId)
    expect(
      sentJSON(h.transport.sends.last)["systemPrompt"] as? String,
      "BASE\n\nBe formal.\n\nOutput in language code: en",
      "assistant follow-up: keeps tone and drops field"
    )
    expect(sentMessages(h.transport.sends.last).last, "user|Revise your latest version: make it shorter",
           "assistant follow-up: the change")
    expect(sentMessages(h.transport.sends.last).count, 5, "assistant follow-up: whole history sent")
    h.transport.sends.last?.complete(200, stream(["v3"]))
    expect(a.results.last?.versions, ["v1", "v2", "v3"], "assistant follow-up: three versions")
    expect(a.results.last?.sessionId, sessionId, "assistant follow-up: same session")

    // Five versions at most.
    for index in 4...7 {
      _ = h.dictation.regenerateAssistant(sessionId: sessionId)
      h.transport.sends.last?.complete(200, stream(["v\(index)"]))
    }
    expect(a.results.last?.versions, ["v3", "v4", "v5", "v6", "v7"], "assistant: keeps the five newest versions")
    expect(sentMessages(h.transport.sends.last).count <= 8, true, "assistant: at most eight messages sent")
    expect(sentMessages(h.transport.sends.last).first?.hasPrefix("user|"), true, "assistant: window starts on the user")

    // A session ends 15 minutes after its last answer.
    h.clock.advance(seconds: 15 * 60 + 1)
    expect(h.dictation.regenerateAssistant(sessionId: sessionId), .sessionExpired, "assistant: expired session, regenerate")
    expect(h.dictation.startAssistant(field: .empty, followUpOf: sessionId), .sessionExpired,
           "assistant: expired session, change")
    expect(h.state, .idle, "assistant: a refused start changes nothing")
    expect(h.dictation.regenerateAssistant(sessionId: "another"), .sessionExpired, "assistant: unknown session")

    // Multi-paragraph selected text avoids duplication while turn 0 is in window, then inlines on window eviction.
    let s = AssistantHarness()
    defer { s.h.cleanup() }
    let multiPara = "First paragraph.\n\nSecond paragraph."
    s.instruct("translate to french", field: DirectAssistantField(selectedText: multiPara))
    expect(
      sentMessages(s.h.transport.sends.last),
      ["user|Instruction: translate to french\n\n<selected_text>\n\(multiPara)\n</selected_text>"],
      "assistant compose: fenced multi-paragraph selection in user message"
    )
    expect(
      (sentJSON(s.h.transport.sends.last)["systemPrompt"] as? String)?.contains(multiPara),
      false,
      "assistant compose: does not duplicate multi-paragraph selection in system prompt"
    )
    s.h.transport.sends.last?.complete(200, stream([#"Premier.\n\nDeuxieme."#]))
    let selSession = s.results.last?.sessionId ?? ""
    _ = s.h.dictation.regenerateAssistant(sessionId: selSession)
    expect(
      (sentJSON(s.h.transport.sends.last)["systemPrompt"] as? String)?.contains(multiPara),
      false,
      "assistant regenerate (in window): avoids duplicating selectedText in system prompt"
    )
    expect(
      sentMessages(s.h.transport.sends.last).first?.contains(multiPara),
      true,
      "assistant regenerate (in window): turn 0 carries selectedText"
    )
    s.h.transport.sends.last?.complete(200, stream([#"Alt premier.\n\nAlt deuxieme."#]))
    s.instruct("make it formal", followUpOf: selSession)
    expect(
      (sentJSON(s.h.transport.sends.last)["systemPrompt"] as? String)?.contains(multiPara),
      false,
      "assistant follow-up (in window): avoids duplicating selectedText in system prompt"
    )
    s.h.transport.sends.last?.complete(200, stream([#"Formel."#]))
    // Turn 4 (7 messages <= 8): still in window.
    _ = s.h.dictation.regenerateAssistant(sessionId: selSession)
    s.h.transport.sends.last?.complete(200, stream([#"Version 4."#]))
    // Turn 5 (9 messages > 8): turn 0 evicted, systemPrompt must inline selectedText.
    _ = s.h.dictation.regenerateAssistant(sessionId: selSession)
    expect(
      sentMessages(s.h.transport.sends.last).first?.contains(multiPara),
      false,
      "assistant regenerate (evicted): turn 0 dropped from window"
    )
    expect(
      (sentJSON(s.h.transport.sends.last)["systemPrompt"] as? String)?.contains("<selected_text>\n\(multiPara)\n</selected_text>"),
      true,
      "assistant regenerate (evicted): inlines selectedText in systemPrompt"
    )
    s.h.transport.sends.last?.complete(200, stream([#"Version 5."#]))
  }

  static func assistantFailures() {
    // One retry after a dropped connection, then the answer.
    do {
      let a = AssistantHarness()
      defer { a.h.cleanup() }
      a.instruct("write a hello")
      a.h.transport.sends.last?.complete(0)
      expect(a.h.state, .writing, "assistant retry: still writing")
      expect(a.h.transport.sends.count, 2, "assistant retry: sent again")
      a.h.transport.sends.last?.complete(200, stream(["ok"]))
      expect(a.results.map { $0.versions }, [["ok"]], "assistant retry: answered")
    }
    // A second failure ends it; the versions on the card stay.
    do {
      let a = AssistantHarness()
      defer { a.h.cleanup() }
      a.instruct("write a hello")
      a.h.transport.sends.last?.complete(200, stream(["v1"]))
      let sessionId = a.results.last?.sessionId ?? ""
      _ = a.h.dictation.regenerateAssistant(sessionId: sessionId)
      a.h.transport.sends.last?.complete(200, stream(["cut"], done: false))
      a.h.transport.sends.last?.complete(0)
      expect(a.h.state, .failed(.tryAgain), "assistant fail: try again")
      expect(a.results.count, 1, "assistant fail: no new card")
      expect(a.h.dictation.assistantResult?.sessionId, sessionId, "assistant fail: session kept")
      expect(a.h.dictation.regenerateAssistant(sessionId: sessionId) == nil, true, "assistant fail: can ask again")
    }
    // Truncated response fails immediately with .responseTruncated without retrying.
    do {
      let a = AssistantHarness()
      defer { a.h.cleanup() }
      a.instruct("polish", field: DirectAssistantField(selectedText: "Long selection."))
      a.h.transport.sends.last?.complete(
        200, stream(["cut off"], done: false) + #"{"type":"done","finishReason":"max_tokens"}"# + "\n"
      )
      expect(a.h.state, .failed(.responseTruncated), "assistant truncated: fails with responseTruncated")
      expect(a.h.transport.sends.count, 1, "assistant truncated: not retried")
      expect(a.results.isEmpty, true, "assistant truncated: no partial card shown")
    }
    // Only a dead session turns ordinary dictation off too.
    let refusals: [(Int, DirectFailure, Bool)] = [
      (401, .signInAgain, true), (429, .limitReached, false), (403, .setUpInApp, true),
      (426, .setUpInApp, true), (500, .tryAgain, false),
    ]
    for (status, failure, off) in refusals {
      let a = AssistantHarness()
      defer { a.h.cleanup() }
      a.instruct("write a hello")
      a.h.transport.sends.last?.complete(status)
      expect(a.h.state, .failed(failure), "assistant refusal \(status): state")
      expect(a.h.transport.sends.count, 1, "assistant refusal \(status): not retried")
      expect(a.h.dictation.canAssist, !off, "assistant refusal \(status): path")
      expect(a.h.dictation.isEligible, status != 401, "assistant refusal \(status): dictation")
      if failure == .setUpInApp {
        expect(a.h.dictation.assistantNeedsSetup, true, "blocked wand opens settings")
        expect(a.h.dictation.startAssistant(field: .empty, followUpOf: nil) != nil, true, "blocked before upload")
      }
      if status == 426 {
        a.h.configJSON = assistantConfig.replacingOccurrences(of: "1.2.6", with: "1.2.7")
        expect(a.h.dictation.canAssist, true, "a fresh configuration clears refusal")
      } else if off {
        a.h.cookie = "session=fresh"
        expect(a.h.dictation.isEligible, true, "fresh sign-in enables dictation")
        expect(a.h.dictation.canAssist, true, "fresh sign-in enables assistant without a settings change")
      }
    }
    // The instruction's own upload fails: nothing is kept for History to retry as a dictation.
    do {
      let a = AssistantHarness()
      defer { a.h.cleanup() }
      _ = a.h.dictation.startAssistant(field: .empty, followUpOf: nil)
      a.h.capture.started()
      a.h.feed(a.h.loud(seconds: 1))
      a.h.dictation.confirm()
      a.h.transport.uploads.last?.complete(400)
      expect(a.h.state, .failed(.tryAgain), "assistant upload rejected: try again")
      expect(a.h.files(), [], "assistant upload rejected: no record or audio left")
      expect(a.h.transport.sends.count, 0, "assistant upload rejected: assistant never asked")
    }
    // Words that come back empty are no instruction.
    do {
      let a = AssistantHarness()
      defer { a.h.cleanup() }
      a.instruct("   ")
      expect(a.h.state, .failed(.noSpeech), "assistant empty instruction: no speech")
      expect(a.h.transport.sends.count, 0, "assistant empty instruction: assistant never asked")
    }
    // Capture dying without usable speech trips fallback instead of flashing "No speech",
    // while keeping an open session's mic-free Regenerate working during the capture cooldown.
    do {
      let a = AssistantHarness()
      defer { a.h.cleanup() }
      _ = a.h.dictation.startAssistant(field: .empty, followUpOf: nil)
      a.h.capture.started()
      a.h.capture.ended("interrupted: context-interrupted")
      expect(a.h.state, .failed(.captureUnavailable), "assistant immediate capture death: capture unavailable")
      expect(a.h.capture.resetCount, 1, "assistant immediate capture death: capture reset")
      expect(a.h.dictation.canAssist, false, "assistant immediate capture death: path off")
      expect(a.h.dictation.assistantNeedsSignIn, false, "assistant immediate capture death: not sign-in")
      expect(a.h.files(), [], "assistant immediate capture death: no record left")
      a.h.clock.ms += DirectDictation.captureRefusalWindowMs
      expect(a.h.dictation.canAssist, true, "assistant immediate capture death: recovers after cooldown")
    }
    do {
      let a = AssistantHarness()
      defer { a.h.cleanup() }
      a.instruct("write a hello")
      a.h.transport.sends.last?.complete(200, stream(["Hi there!"]))
      let sessionId = a.h.dictation.assistantResult?.sessionId ?? ""
      _ = a.h.dictation.startAssistant(field: .empty, followUpOf: sessionId)
      a.h.capture.started()
      a.h.feed(a.h.silence(seconds: 0.4))
      a.h.capture.ended("interrupted: track-ended")
      expect(a.h.state, .failed(.captureUnavailable), "assistant follow-up silent death: capture unavailable")
      expect(a.h.dictation.assistantResult?.versions, ["Hi there!"], "assistant follow-up silent death: versions kept")
      let regenFailure = a.h.dictation.regenerateAssistant(sessionId: sessionId)
      expect(regenFailure, nil, "assistant regenerate: still works during capture cooldown")
      expect(a.h.state, .writing, "assistant regenerate: enters writing state")
    }
  }

  static func assistantCancelAndDisappear() {
    // Cancel while the assistant writes: the late answer is dropped.
    do {
      let a = AssistantHarness()
      defer { a.h.cleanup() }
      a.instruct("write a hello")
      let call = a.h.transport.sends.last
      a.h.dictation.cancel()
      expect(a.h.state, .idle, "assistant cancel: idle")
      expect(call?.cancelled, true, "assistant cancel: request cancelled")
      call?.complete(200, stream(["late"]))
      expect(a.results.count, 0, "assistant cancel: late answer dropped")
    }
    // The keyboard goes away mid-instruction: the take is dropped, never kept as a dictation.
    do {
      let a = AssistantHarness()
      defer { a.h.cleanup() }
      _ = a.h.dictation.startAssistant(field: .empty, followUpOf: nil)
      a.h.capture.started()
      a.h.feed(a.h.loud(seconds: 1))
      a.h.dictation.keyboardWillDisappear()
      expect(a.h.state, .idle, "assistant disappear: idle")
      expect(a.h.files(), [], "assistant disappear: nothing kept")
      expect(a.h.dictation.hasHeldDictation, false, "assistant disappear: nothing offered as a dictation")
      a.h.dictation.keyboardDidAppear()
      expect(a.h.transport.uploads.count, 0, "assistant disappear: nothing sent on return")
    }
    // The answer arrives while the keyboard is covered: the card waits for it to come back.
    do {
      let a = AssistantHarness()
      defer { a.h.cleanup() }
      a.instruct("write a hello")
      a.h.dictation.keyboardWillDisappear()
      a.h.transport.sends.last?.complete(200, stream(["v1"]))
      expect(a.results.count, 0, "assistant covered: no card yet")
      a.h.dictation.keyboardDidAppear()
      expect(a.results.map { $0.versions }, [["v1"]], "assistant covered: card on return")
    }
    // A killed keyboard's instruction is never resumed as an upload.
    do {
      let a = AssistantHarness()
      defer { a.h.cleanup() }
      _ = a.h.dictation.startAssistant(field: .empty, followUpOf: nil)
      a.h.capture.started()
      a.h.feed(a.h.loud(seconds: 1))
      a.h.restartProcess()
      a.h.dictation.keyboardDidAppear()
      expect(a.h.transport.uploads.count, 0, "assistant killed: not resumed")
      expect(a.h.texts, [], "assistant killed: nothing typed")
    }
  }

  static func assistantNeedsItsBlock() {
    // A snapshot without the block dictates but keeps the assistant's handoff.
    let plain = AssistantHarness(config: validConfig)
    defer { plain.h.cleanup() }
    expect(plain.h.dictation.isEligible, true, "assistant off: dictation still eligible")
    expect(plain.h.dictation.canAssist, false, "assistant off: cannot assist")
    expect(plain.h.dictation.startAssistant(field: .empty, followUpOf: nil), .tryAgain, "assistant off: start refused")
    expect(plain.h.state, .idle, "assistant off: nothing started")
    expect(plain.h.files(), [], "assistant off: no record")

    // No session cookie: nothing can be sent.
    let signedOut = AssistantHarness()
    defer { signedOut.h.cleanup() }
    signedOut.h.cookie = nil
    expect(signedOut.h.dictation.canAssist, false, "assistant signed out: cannot assist")

    // A dictation that waits for its place is not thrown away by an instruction.
    let a = AssistantHarness()
    defer { a.h.cleanup() }
    a.h.record()
    a.h.dictation.keyboardWillDisappear()
    expect(a.h.dictation.hasHeldDictation, true, "assistant beside a dictation: a dictation waits")
    _ = a.h.dictation.startAssistant(field: .empty, followUpOf: nil)
    a.h.dictation.cancel()
    expect(a.h.dictation.hasHeldDictation, true, "assistant beside a dictation: it still waits")
  }

  static func assistantReviewRecovery() {
    let a = AssistantHarness()
    let h = a.h
    defer { h.cleanup() }
    a.instruct("compose")
    h.transport.sends.last?.complete(200, stream(["first"]))
    let session = a.results.last!.sessionId
    h.dictation.regenerateAssistant(sessionId: session)
    h.transport.sends.last?.complete(200, stream(["second"]))
    h.dictation.selectAssistantVersion(0, sessionId: session)
    h.dictation.keyboardWillDisappear()
    var restored: DirectAssistantResult?
    h.dictation.onAssistantResult = { restored = $0 }
    h.dictation.keyboardDidAppear()
    expect(restored?.versions, ["first", "second"], "replacement controller restores all versions")
    expect(restored?.activeIndex, 0, "replacement controller restores the selected version")
    h.dictation.dismissAssistant(sessionId: session)
    restored = nil
    h.dictation.keyboardWillDisappear()
    h.dictation.keyboardDidAppear()
    expect(restored, nil, "consumed cards stay dismissed")
  }

  static func assistantDeadline() {
    let a = AssistantHarness()
    let h = a.h
    defer { h.cleanup() }
    a.instruct("compose")
    h.scheduler.advance(seconds: 50)
    h.transport.sends.last?.complete(0)
    let retry = h.transport.sends.last!
    h.scheduler.advance(seconds: 5)
    expect(retry.cancelled, true, "retry shares the original deadline")
    expect(h.state, .failed(.tryAgain), "writing stops at the deadline")
    retry.complete(200, stream(["late"]))
    expect(a.results.count, 0, "timed-out answer is discarded")
    a.instruct("retry")
    h.transport.sends.last?.complete(200, stream(["ok"]))
    h.scheduler.advance(seconds: 55)
    expect(h.state, .idle, "a completed turn cancels its deadline")
    a.instruct("another draft")
    h.clock.advance(seconds: 60)
    h.transport.sends.last?.complete(200, stream(["delayed"]))
    expect(h.state, .failed(.tryAgain), "suspension cannot extend the deadline")
    expect(a.results.count, 1, "overdue callback cannot publish a fresh card")
  }

  static func assistantAccountAndFreshness() {
    for config in [validConfig, localConfig] {
      let a = AssistantHarness()
      defer { a.h.cleanup() }
      a.instruct("compose")
      a.h.configJSON = config
      a.h.transport.sends.last?.complete(0)
      expect(a.h.transport.sends.count, 1, "revoked assistant route prevents retry")
      expect(a.h.state, .idle, "revoked turn releases the keyboard")
    }
    do {
      let a = AssistantHarness()
      defer { a.h.cleanup() }
      a.h.dictation.startAssistant(field: .empty, followUpOf: nil)
      a.h.capture.started()
      a.h.feed(a.h.loud(seconds: 1))
      a.h.cookie = "session=new"
      a.h.dictation.confirm()
      expect(a.h.transport.uploads.count, 0, "rotated credential prevents stale upload")
      expect(a.h.files(), [], "revoked instruction removed")
    }
    do {
      let a = AssistantHarness()
      defer { a.h.cleanup() }
      a.instruct("say hello")
      a.h.dictation.keyboardWillDisappear()
      a.h.transport.sends.last?.complete(200, stream(["private note"]))
      a.h.configJSON = assistantConfig.replacingOccurrences(of: #""u1""#, with: #""other-user""#)
      a.h.cookieUser = "other-user"
      a.h.cookie = "session=other"
      a.h.dictation.keyboardDidAppear()
      expect(a.results.count, 0, "No previous account card after switching")
    }
    do {
      let a = AssistantHarness()
      defer { a.h.cleanup() }
      a.instruct("say hello")
      a.h.dictation.keyboardWillDisappear()
      a.h.transport.sends.last?.complete(200, stream(["private note"]))
      a.h.clock.advance(seconds: 60 * 60)
      a.h.documentID = UUID()
      a.h.dictation.keyboardDidAppear()
      expect(a.results.count, 0, "No stale card when entering unrelated app")
    }
    do {
      let a = AssistantHarness()
      defer { a.h.cleanup() }
      _ = a.h.dictation.startAssistant(field: DirectAssistantField(selectedText: "private note"), followUpOf: nil)
      a.h.capture.started()
      a.h.feed(a.h.loud(seconds: 1))
      a.h.dictation.confirm()
      a.h.dictation.keyboardWillDisappear()
      a.h.configJSON = #"{"version":2,"enabled":false,"disabledReason":"signed_out","userId":null}"#
      a.h.cookie = nil
      a.h.transport.uploads.last?.complete(200, #"{"text":"rewrite this"}"#)
      expect(a.h.transport.sends.count, 0, "No new agent request with selection after logout")
    }
    do {
      let a = AssistantHarness()
      defer { a.h.cleanup() }
      a.instruct("say hello")
      a.h.dictation.keyboardWillDisappear()
      a.h.configJSON = assistantConfig.replacingOccurrences(of: #""u1""#, with: #""other-user""#)
      a.h.cookieUser = "other-user"
      a.h.cookie = "session=other"
      a.h.transport.sends.last?.complete(401)
      expect(a.h.dictation.isEligible, true, "New user's dictation unaffected by old response")
    }
  }

  static func assistantEdgeCases() {
    // Active follow-up across the 10-minute restore window is not wiped by keyboardDidAppear.
    do {
      let a = AssistantHarness()
      defer { a.h.cleanup() }
      a.instruct("compose")
      a.h.transport.sends.last?.complete(200, stream(["v1"]))
      let sessionId = a.results.last?.sessionId ?? ""
      a.h.clock.advance(seconds: 9 * 60 + 50)
      expect(a.h.dictation.startAssistant(field: .empty, followUpOf: sessionId) == nil, true, "follow-up starts before 10m")
      a.h.capture.started()
      a.h.feed(a.h.loud(seconds: 1))
      a.h.dictation.confirm()
      a.h.dictation.keyboardWillDisappear()
      a.h.clock.advance(seconds: 20)
      a.h.dictation.keyboardDidAppear()
      a.h.transport.uploads.last?.complete(200, #"{"text":"shorter"}"#)
      expect(a.h.state, .writing, "active follow-up survives 10m restore boundary on reappear")
      a.h.transport.sends.last?.complete(200, stream(["v2"]))
      expect(a.results.last?.versions, ["v1", "v2"], "active follow-up appends v2")
    }

    // Overdue generation deadline after device sleep fails immediately on keyboardDidAppear
    // without re-emitting onAssistantResult (preserving the failure note) and expires >10m cards.
    do {
      let a = AssistantHarness()
      defer { a.h.cleanup() }
      a.instruct("compose")
      a.h.transport.sends.last?.complete(200, stream(["v1"]))
      let sessionId = a.results.last?.sessionId ?? ""
      expect(a.h.dictation.regenerateAssistant(sessionId: sessionId) == nil, true, "overdue regenerate starts")
      let call = a.h.transport.sends.last
      a.h.dictation.keyboardWillDisappear()
      a.h.clock.advance(seconds: 60)
      a.h.dictation.keyboardDidAppear()
      expect(call?.cancelled, true, "overdue generation cancelled on reappear")
      expect(a.h.state, .failed(.tryAgain), "overdue generation fails on reappear")
      expect(a.results.count, 1, "overdue generation does not re-emit onAssistantResult over failure note")
      expect(a.h.dictation.assistantResult?.sessionId, sessionId, "recent card survives overdue generation")

      expect(a.h.dictation.regenerateAssistant(sessionId: sessionId) == nil, true, "second regenerate starts")
      a.h.dictation.keyboardWillDisappear()
      a.h.clock.advance(seconds: 11 * 60)
      a.h.dictation.keyboardDidAppear()
      expect(a.h.state, .failed(.tryAgain), "long-suspended overdue generation fails on reappear")
      expect(a.h.dictation.assistantResult == nil, true, "expired >10m card dropped before failing overdue turn")
    }

    // 403 refusal expires after assistantRefusalWindowMs so server-side plan/policy unblock recovers.
    do {
      let a = AssistantHarness()
      defer { a.h.cleanup() }
      a.instruct("compose")
      a.h.transport.sends.last?.complete(403)
      expect(a.h.dictation.assistantNeedsSetup, true, "403 sets assistantNeedsSetup")
      a.h.clock.advance(seconds: 9 * 60 + 59)
      expect(a.h.dictation.assistantNeedsSetup, true, "403 still blocked before 10m cooldown")
      a.h.clock.advance(seconds: 1)
      expect(a.h.dictation.assistantNeedsSetup, false, "403 refusal clears after 10m cooldown")
      expect(a.h.dictation.canAssist, true, "canAssist recovers after 10m cooldown")
    }

    // 401 on regenerate/follow-up reports signInAgain (not tryAgain) on subsequent card taps.
    do {
      let a = AssistantHarness()
      defer { a.h.cleanup() }
      a.instruct("compose")
      a.h.transport.sends.last?.complete(200, stream(["v1"]))
      let sessionId = a.results.last?.sessionId ?? ""
      expect(a.h.dictation.regenerateAssistant(sessionId: sessionId) == nil, true, "regenerate starts")
      a.h.transport.sends.last?.complete(401)
      expect(a.h.state, .failed(.signInAgain), "401 fails with signInAgain")
      expect(a.h.dictation.assistantNeedsSignIn, true, "401 sets assistantNeedsSignIn")
      expect(a.h.dictation.regenerateAssistant(sessionId: sessionId), .signInAgain, "repeat regenerate returns signInAgain")
      expect(a.h.dictation.startAssistant(field: .empty, followUpOf: sessionId), .signInAgain, "repeat follow-up returns signInAgain")
    }

    // Transient captureUnavailable sets pathRefusal without falsely flagging assistantNeedsSignIn.
    do {
      let a = AssistantHarness()
      defer { a.h.cleanup() }
      expect(a.h.dictation.startAssistant(field: .empty, followUpOf: nil) == nil, true, "start before capture fail")
      a.h.capture.ended("error")
      expect(a.h.state, .starting, "first capture failure retries on fresh web view")
      a.h.capture.ended("error")
      expect(a.h.state, .failed(.captureUnavailable), "capture failure reported")
      expect(a.h.dictation.assistantNeedsSignIn, false, "captureUnavailable does not set assistantNeedsSignIn")
    }

    // Assistant instruction recovers on fresh web view retry and skips retry if credentials are revoked.
    do {
      let a = AssistantHarness()
      defer { a.h.cleanup() }
      expect(a.h.dictation.startAssistant(field: .empty, followUpOf: nil) == nil, true, "assistant retry: starts")
      a.h.capture.ended("failed: web content process terminated")
      expect(a.h.state, .starting, "assistant retry: retries once on fresh web view")
      expect(a.h.capture.resetCount, 1, "assistant retry: resets stale web view")
      expect(a.h.capture.startCount, 2, "assistant retry: starts fresh web view")
      a.h.capture.started()
      a.h.feed(a.h.loud(seconds: 1))
      a.h.dictation.confirm()
      a.h.transport.uploads.last?.complete(200, #"{"text":"write hello"}"#)
      a.h.transport.sends.last?.complete(200, stream(["Hello!"]))
      expect(a.results.last?.versions, ["Hello!"], "assistant retry: completes stream after retry")

      let revoked = AssistantHarness()
      defer { revoked.h.cleanup() }
      revoked.h.configJSON = assistantConfig.replacingOccurrences(of: #","futureField":1"#, with: #","pauseOtherAudio":true"#)
      revoked.h.otherAudioPlaying = true
      expect(revoked.h.dictation.startAssistant(field: .empty, followUpOf: nil) == nil, true, "assistant revoked: starts")
      revoked.h.otherAudioPlaying = false
      revoked.h.cookie = nil
      revoked.h.capture.ended("failed: track-muted")
      expect(revoked.h.state, .idle, "assistant revoked: cancels instead of retrying")
      expect(revoked.h.capture.startCount, 1, "assistant revoked: does not reopen mic")
      revoked.h.scheduler.advance(seconds: DirectAudioRoute.resumeOtherAudioDelay + 0.01)
      expect(revoked.h.audioResumes, 1, "assistant revoked: still resumes paused audio")
    }

    // Failures arriving while hidden surface on return within 15s and expire after 15s or account switch.
    do {
      let a = AssistantHarness()
      defer { a.h.cleanup() }
      a.instruct("compose")
      a.h.dictation.keyboardWillDisappear()
      a.h.transport.sends.last?.complete(429)
      expect(a.deferredFailures, [], "hidden failure waits for return")
      a.h.clock.advance(seconds: 14)
      a.h.dictation.keyboardDidAppear()
      expect(a.deferredFailures, [.limitReached], "hidden 429 surfaces within 15s")
      a.h.dictation.keyboardWillDisappear()
      a.h.dictation.keyboardDidAppear()
      expect(a.deferredFailures, [.limitReached], "deferred failure delivered once")

      a.instruct("compose again")
      a.h.dictation.keyboardWillDisappear()
      a.h.transport.sends.last?.complete(429)
      a.h.clock.advance(seconds: 15)
      a.h.dictation.keyboardDidAppear()
      expect(a.deferredFailures, [.limitReached], "hidden failure older than 15s is dropped")
    }

    // Restoring an assistant card skips deliverWaitingTakes, and insertHeld is blocked mid-turn.
    do {
      let a = AssistantHarness()
      defer { a.h.cleanup() }
      a.h.record()
      a.h.dictation.confirm()
      a.h.dictation.keyboardWillDisappear()
      a.h.transport.uploads.last?.complete(200, #"{"text":"held words","cleanupApplied":true}"#)
      expect(a.h.dictation.hasHeldDictation, true, "held dictation waits")
      expect(a.h.dictation.startAssistant(field: .empty, followUpOf: nil) == nil, true, "assistant starts beside held")
      a.h.dictation.insertHeld()
      expect(a.h.texts, [], "insertHeld blocked while assistant turn is starting")
      a.h.capture.started()
      a.h.feed(a.h.loud(seconds: 1))
      a.h.dictation.confirm()
      a.h.dictation.keyboardWillDisappear()
      a.h.transport.uploads.last?.complete(200, #"{"text":"write something"}"#)
      a.h.transport.sends.last?.complete(200, stream(["draft"]))
      a.h.dictation.keyboardDidAppear()
      expect(a.results.map { $0.versions }, [["draft"]], "assistant card restored on return")
      expect(a.h.texts, [], "held dictation not auto-typed underneath restored card")
      a.h.dictation.fieldChanged()
      expect(a.h.texts, [], "fieldChanged does not auto-type held dictation underneath open card")
    }

    // Restore window boundary (9m59s restores, 10m00s expires) and backward clock step expires safely.
    do {
      let a = AssistantHarness()
      defer { a.h.cleanup() }
      a.instruct("compose")
      a.h.dictation.keyboardWillDisappear()
      a.h.transport.sends.last?.complete(200, stream(["v1"]))
      a.h.clock.advance(seconds: 9 * 60 + 59)
      a.h.dictation.keyboardDidAppear()
      expect(a.results.count, 1, "restores at 9m59s")
      a.h.dictation.keyboardWillDisappear()
      a.h.clock.advance(seconds: 1)
      a.h.dictation.keyboardDidAppear()
      expect(a.results.count, 1, "expired at exact 10m00s")

      a.instruct("clock back")
      a.h.transport.sends.last?.complete(200, stream(["v2"]))
      let sessionId = a.results.last?.sessionId ?? ""
      a.h.clock.ms -= 1_000
      expect(a.h.dictation.regenerateAssistant(sessionId: sessionId), .sessionExpired, "negative age expires revision session")
      a.h.dictation.keyboardWillDisappear()
      a.h.dictation.keyboardDidAppear()
      expect(a.h.dictation.assistantResult == nil, true, "negative age drops restore draft")
    }
  }

  static func assistantPauseAudio() {
    let delay = DirectAudioRoute.resumeOtherAudioDelay
    let pausingAssistantConfig = assistantConfig.replacingOccurrences(
      of: #","futureField":1"#,
      with: #","pauseOtherAudio":true"#
    )

    // Blocked when other audio is playing and pauseOtherAudio is false.
    do {
      let a = AssistantHarness()
      defer { a.h.cleanup() }
      a.h.otherAudioPlaying = true
      expect(a.h.dictation.canAssist, false, "assistant pause off: canAssist false while other audio plays")
      expect(a.h.dictation.startAssistant(field: .empty, followUpOf: nil), .tryAgain,
             "assistant pause off: startAssistant refused while other audio plays")
      expect(a.h.capture.startCount, 0, "assistant pause off: no capture started")
    }

    // Blocked when a call is active even with pauseOtherAudio true.
    do {
      let a = AssistantHarness(config: pausingAssistantConfig)
      defer { a.h.cleanup() }
      a.h.otherAudioPlaying = true
      a.h.callActive = true
      expect(a.h.dictation.canAssist, false, "assistant active call: canAssist false")
      expect(a.h.dictation.startAssistant(field: .empty, followUpOf: nil), .tryAgain,
             "assistant active call: startAssistant refused")
      expect(a.h.capture.startCount, 0, "assistant active call: no capture started")
    }

    // Allowed with pauseOtherAudio true: pauses & resumes on initial instruction, follow-up,
    // and regenerateAssistant does not cancel a pending audio resume.
    do {
      let a = AssistantHarness(config: pausingAssistantConfig)
      defer { a.h.cleanup() }
      a.h.otherAudioPlaying = true
      expect(a.h.dictation.canAssist, true, "assistant pause on: canAssist true while other audio plays")

      // Initial instruction.
      a.instruct("draft an email")
      a.h.otherAudioPlaying = false
      a.h.transport.sends.last?.complete(200, stream(["Hello v1"]))
      let sessionId = a.results.last?.sessionId ?? ""
      expect(sessionId.isEmpty, false, "assistant pause on: got session id")
      expect(a.h.audioResumes, 0, "assistant pause on: waits delay before resuming")

      // Regenerate does not capture and must not cancel the pending audio resume.
      let cancelsBeforeRegenerate = a.h.audioResumeCancels
      expect(a.h.dictation.regenerateAssistant(sessionId: sessionId) == nil, true,
             "assistant regenerate: started")
      expect(a.h.audioResumeCancels, cancelsBeforeRegenerate,
             "assistant regenerate: does not cancel pending audio resume")
      a.h.scheduler.advance(seconds: delay + 0.01)
      expect(a.h.audioResumes, 1, "assistant regenerate: pending resume still fires")
      a.h.transport.sends.last?.complete(200, stream(["Hello v2"]))

      // Follow-up instruction also pauses and resumes audio.
      a.h.otherAudioPlaying = true
      a.instruct("make it shorter", followUpOf: sessionId)
      a.h.otherAudioPlaying = false
      a.h.scheduler.advance(seconds: delay + 0.01)
      expect(a.h.audioResumes, 2, "assistant follow-up: resumes paused audio")
      a.h.transport.sends.last?.complete(200, stream(["Short v3"]))
      expect(a.results.last?.versions.count, 3, "assistant follow-up: version appended")
    }
  }
}
