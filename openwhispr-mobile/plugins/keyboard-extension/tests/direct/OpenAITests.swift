import Foundation

/// Takes sent to OpenAI with the user's own key: what the app changes meanwhile, interruptions,
/// refusals and the cleanup prompt.
extension DirectDictationTests {
  static let openAIText = #"{"text":"hello there"}"#
  static let openAICleaned = #"{"choices":[{"finish_reason":"stop","message":{"content":"Hello there."}}]}"#
  static let outOfCredit = #"{"error":{"type":"insufficient_quota","code":"insufficient_quota"}}"#
  static let failedFiles = ["job-1.json", "job-1.m4a"]

  static func testOpenAIMachine() {
    openAITakeKeepsItsSnapshot()
    openAIRouteWithdrawnKeepsTheTake()
    openAITextIsKeptOnceTranscribed()
    openAIInterruptedTakeResumes()
    openAIInterruptedTakeWaitsForItsModels()
    openAIRecoversAfterKill()
    openAIRefusals()
    openAIRateLimit()
    openAICleanupRetriesOnce()
    openAIAppleCleanup()
    openAIHandsOffWhatOnlyTheAppCanDo()
    openAICleanupPrompt()
    openAIResponses()
  }

  private static func openAIHarness() -> Harness {
    let h = Harness()
    h.configJSON = openAIConfig
    h.cookie = nil
    h.openAIKey = "fixture-key"
    return h
  }

  private static func edited(_ from: String, _ to: String) -> String {
    let json = openAIConfig.replacingOccurrences(of: from, with: to)
    expect(json == openAIConfig, false, "fixture edit applies: \(from)")
    return json
  }

  private static func openAITakeKeepsItsSnapshot() {
    let h = openAIHarness()
    defer { h.cleanup() }
    h.record()
    h.configJSON = edited(#""prompt":"Gizmo""#, #""prompt":"Gizmo, Ribbon""#)
    h.dictation.confirm()
    expect(h.transport.uploads.count, 1, "openai: a word added mid-take doesn't stop the upload")
    h.configJSON = edited("Clean.", "Clean well.")
    h.transport.uploads.first?.complete(200, openAIText)
    expect(h.transport.sends.count, 1, "openai: nor its cleanup")
    h.configJSON = openAIConfig
    h.transport.sends.first?.complete(200, openAICleaned)
    expect(h.texts, ["Hello there."], "openai: and the text is typed")
  }

  private static func openAIRouteWithdrawnKeepsTheTake() {
    let changes: [(String, (Harness) -> Void)] = [
      ("key removed", { $0.openAIKey = nil }),
      ("key replaced", { $0.openAIKey = "other-key" }),
      ("route off (policy)", { $0.configJSON = edited(#""enabled":true"#, #""enabled":false"#) }),
      ("other account", { $0.configJSON = edited(#""userId":"u1""#, #""userId":"u2""#); $0.cookieUser = "u2" }),
    ]
    for (name, change) in changes {
      let h = openAIHarness()
      defer { h.cleanup() }
      h.record()
      change(h)
      h.dictation.confirm()
      expect(h.networkCalls, 0, "openai, \(name): nothing sent")
      expect(h.state, .failed(.tryAgain), "openai, \(name): try again")
      expect(h.store.record(jobId: "job-1")?.status, .failed, "openai, \(name): a failed take for History")
      expect(h.files(), failedFiles, "openai, \(name): audio kept")
    }
  }

  private static func openAITextIsKeptOnceTranscribed() {
    let h = openAIHarness()
    defer { h.cleanup() }
    h.record()
    h.dictation.confirm()
    h.openAIKey = nil
    h.transport.uploads.first?.complete(200, openAIText)
    expect(h.transport.sends.count, 0, "openai, key gone: no cleanup request")
    expect(h.texts, ["hello there"], "openai, key gone: the text already paid for is typed")
    expect(h.store.record(jobId: "job-1")?.cleanupApplied, false, "openai, key gone: recorded as not cleaned up")

    let signedOut = openAIHarness()
    defer { signedOut.cleanup() }
    signedOut.record()
    signedOut.dictation.confirm()
    signedOut.transport.uploads.first?.complete(200, openAIText)
    signedOut.configJSON = edited(#""userId":"u1""#, #""userId":"u2""#)
    signedOut.transport.sends.first?.complete(200, openAICleaned)
    expect(signedOut.texts, [], "openai, other account: not typed")
    expect(signedOut.store.record(jobId: "job-1")?.text, "Hello there.", "openai, other account: kept for its History")
  }

  private static func openAIInterruptedTakeResumes() {
    let h = openAIHarness()
    defer { h.cleanup() }
    h.record(seconds: 2)
    h.dictation.keyboardWillDisappear()
    expect(h.store.record(jobId: "job-1")?.status, .pending, "openai, dismissed: take waits")
    expect(h.dictation.hasHeldDictation, true, "openai, dismissed: offered on the pill")
    h.configJSON = edited(#""prompt":"Gizmo""#, #""prompt":"Gizmo, Ribbon""#)
    h.scheduler.advance(seconds: 60)
    h.dictation.keyboardDidAppear()
    expect(h.transport.uploads.first?.request.value(forHTTPHeaderField: "Authorization"), "Bearer fixture-key",
           "openai, back: sent with the key")
    h.transport.uploads.first?.complete(200, openAIText)
    h.transport.sends.first?.complete(200, openAICleaned)
    expect(h.texts, ["Hello there."], "openai, back: typed")
    expect(h.store.record(jobId: "job-1")?.engine, "openai", "openai, back: still an OpenAI record")
  }

  private static func openAIInterruptedTakeWaitsForItsModels() {
    for (name, json) in [
      ("other model", edited("gpt-4o-transcribe", "whisper-1")),
      ("other cleanup", edited("gpt-5-mini", "gpt-4.1")),
      ("Cloud", validConfig),
      ("Local", localConfig),
      ("cleanup off", edited(#""cleanup":{"model":"gpt-5-mini","prompt":"Clean.","tones":{"casual":"Be casual."}}"#, #""cleanup":null"#)),
      ("on-device cleanup", edited(#""cleanup":{"model":"gpt-5-mini","prompt":"Clean.","tones":{"casual":"Be casual."}}"#, #""cleanup":null"#).replacingOccurrences(of: #""language":"de""#, with: #""appleCleanup":{"instructions":"On device.","required":true},"language":"de""#)),
    ] {
      let h = openAIHarness()
      defer { h.cleanup() }
      h.cookie = "session=1"
      h.record(seconds: 2)
      h.dictation.keyboardWillDisappear()
      h.configJSON = json
      expect(h.dictation.hasHeldDictation, false, "openai take, \(name) now: not offered, since it can't be sent")
      h.dictation.keyboardDidAppear()
      expect(h.networkCalls, 0, "openai take, \(name) now: never sent there")
      expect(h.store.record(jobId: "job-1")?.status, .pending, "openai take, \(name) now: left for the app")
      expect(h.files(), failedFiles, "openai take, \(name) now: audio kept")
    }
    let cloud = Harness()
    defer { cloud.cleanup() }
    cloud.openAIKey = "fixture-key"
    cloud.record(seconds: 2)
    cloud.dictation.keyboardWillDisappear()
    expect(cloud.dictation.hasHeldDictation, true, "Cloud take: offered on the pill")
    cloud.configJSON = openAIConfig
    expect(cloud.dictation.hasHeldDictation, false, "Cloud take, OpenAI now: not offered")
    cloud.dictation.keyboardDidAppear()
    expect(cloud.networkCalls, 0, "Cloud take, OpenAI now: never sent to OpenAI")
  }

  private static func openAIRecoversAfterKill() {
    let h = openAIHarness()
    defer { h.cleanup() }
    h.record(seconds: 2)
    h.restartProcess()
    h.dictation.keyboardDidAppear()
    expect(h.transport.uploads.count, 1, "openai, killed: sent when the keyboard is back")
  }

  private static func openAIRefusals() {
    let hardLimit = #"{"error":{"code":"billing_hard_limit_reached"}}"#
    for (status, body) in [(401, "{}"), (402, "{}"), (403, "{}"), (404, "{}"), (429, outOfCredit), (429, hardLimit)] {
      let h = openAIHarness()
      defer { h.cleanup() }
      h.record()
      h.dictation.confirm()
      h.transport.uploads.first?.complete(status, body)
      expect(h.state, .failed(.setUpInApp), "openai \(status): set up in app")
      expect(h.files(), failedFiles, "openai \(status): audio kept")
      expect(h.dictation.isEligible, false, "openai \(status): the app takes over")
      h.scheduler.advance(seconds: 11 * 60)
      expect(h.dictation.isEligible, true, "openai \(status): tried again after a while")
    }
    let replaced = openAIHarness()
    defer { replaced.cleanup() }
    replaced.record()
    replaced.dictation.confirm()
    replaced.transport.uploads.first?.complete(401, "{}")
    replaced.openAIKey = "new-key"
    expect(replaced.dictation.isEligible, true, "openai 401: a new key is tried at once")
  }

  private static func openAIRateLimit() {
    let h = openAIHarness()
    defer { h.cleanup() }
    let limited = #"{"error":{"code":"rate_limit_exceeded"}}"#
    h.record()
    h.dictation.confirm()
    h.transport.uploads.first?.complete(429, limited)
    expect(h.transport.uploads.count, 1, "openai rate limit: not retried at once")
    h.scheduler.advance(seconds: 1)
    expect(h.transport.uploads.count, 2, "openai rate limit: retried after a second")
    h.transport.uploads.last?.complete(429, limited)
    expect(h.state, .failed(.tryAgain), "openai rate limit: try again, not Limit reached")
    expect(h.dictation.isEligible, true, "openai rate limit: stays on")
    expect(h.files(), failedFiles, "openai rate limit: audio kept")

    let cancelled = openAIHarness()
    defer { cancelled.cleanup() }
    cancelled.record()
    cancelled.dictation.confirm()
    cancelled.transport.uploads.first?.complete(503, "")
    cancelled.dictation.cancel()
    cancelled.scheduler.advance(seconds: 5)
    expect(cancelled.transport.uploads.count, 1, "openai: cancelling during the wait sends nothing more")
  }

  private static func openAICleanupRetriesOnce() {
    let h = openAIHarness()
    defer { h.cleanup() }
    h.record()
    h.dictation.confirm()
    h.transport.uploads.first?.complete(200, openAIText)
    h.scheduler.advance(seconds: 4)
    h.transport.sends.first?.complete(500, "")
    expect(h.transport.sends.count, 1, "openai cleanup: not retried at once")
    h.scheduler.advance(seconds: 1)
    expect(h.transport.sends.count, 2, "openai cleanup: retried")
    expect(h.transport.sends.last?.request.timeoutInterval, 7, "openai cleanup: within the first request's time")
    h.transport.sends.last?.complete(500, "")
    expect(h.transport.sends.count, 2, "openai cleanup: only once")
    expect(h.texts, ["hello there"], "openai cleanup failed: raw text typed")
    expect(h.store.record(jobId: "job-1")?.cleanupApplied, false, "openai cleanup failed: recorded")

    for (status, body) in [(404, "{}"), (429, outOfCredit)] {
      let refused = openAIHarness()
      defer { refused.cleanup() }
      refused.record()
      refused.dictation.confirm()
      refused.transport.uploads.first?.complete(200, openAIText)
      refused.transport.sends.first?.complete(status, body)
      expect(refused.texts, ["hello there"], "openai cleanup \(status): raw text typed at once")
      expect(refused.transport.sends.count, 1, "openai cleanup \(status): not retried")
    }

    let timedOut = openAIHarness()
    defer { timedOut.cleanup() }
    timedOut.record()
    timedOut.dictation.confirm()
    timedOut.transport.uploads.first?.complete(200, openAIText)
    timedOut.scheduler.advance(seconds: 12)
    timedOut.transport.sends.first?.complete(0, "")
    expect(timedOut.transport.sends.count, 1, "openai cleanup timed out: no time left to retry")

    let tooLate = openAIHarness()
    defer { tooLate.cleanup() }
    tooLate.record()
    tooLate.dictation.confirm()
    tooLate.transport.uploads.first?.complete(200, openAIText)
    tooLate.scheduler.advance(seconds: 10.5)
    tooLate.transport.sends.first?.complete(500, "")
    tooLate.scheduler.advance(seconds: 2)
    expect(tooLate.transport.sends.count, 1, "openai cleanup: no retry when less than 1s remains after backoff")
    expect(tooLate.texts, ["hello there"], "openai cleanup: raw text typed when retry budget too small")

    let clockBack = openAIHarness()
    defer { clockBack.cleanup() }
    clockBack.record()
    clockBack.dictation.confirm()
    clockBack.transport.uploads.first?.complete(200, openAIText)
    clockBack.clock.ms -= 60_000
    clockBack.transport.sends.first?.complete(500, "")
    clockBack.scheduler.advance(seconds: 1)
    expect(clockBack.transport.sends.count, 2, "openai cleanup: retried after backward clock jump")
    expect(clockBack.transport.sends.last?.request.timeoutInterval, DirectDictationRequests.reasonTimeout,
           "openai cleanup: retry timeout clamped to reasonTimeout")

    let suspended = openAIHarness()
    defer { suspended.cleanup() }
    suspended.record()
    suspended.dictation.confirm()
    suspended.transport.uploads.first?.complete(200, openAIText)
    suspended.transport.sends.first?.complete(500, "")
    suspended.clock.ms += 30_000
    suspended.scheduler.advance(seconds: 0)
    expect(suspended.transport.sends.count, 1, "openai cleanup, keyboard suspended before the retry: not sent late")
    expect(suspended.texts, ["hello there"], "openai cleanup, keyboard suspended before the retry: raw text typed")
  }

  private static func openAIAppleCleanup() {
    let h = openAIHarness()
    defer { h.cleanup() }
    h.configJSON = edited(
      #""cleanup":{"model":"gpt-5-mini","prompt":"Clean.","tones":{"casual":"Be casual."}}"#,
      #""cleanup":null"#
    ).replacingOccurrences(of: #""language":"de""#, with: #""appleCleanup":{"instructions":"On device.","required":true},"language":"de""#)
    h.record()
    h.dictation.confirm()
    h.transport.uploads.first?.complete(200, openAIText)
    expect(h.appleCleaner.calls.last?.instructions, "On device.", "openai, on-device cleanup: runs here")
    h.appleCleaner.succeed("Hello there.")
    expect(h.transport.sends.count, 0, "openai, on-device cleanup: no OpenAI cleanup request")
    expect(h.texts, ["Hello there."], "openai, on-device cleanup: typed")
    expect(h.store.record(jobId: "job-1")?.openAIAppleCleanup, true, "openai, on-device cleanup: recorded for Retry")
  }

  private static func openAIHandsOffWhatOnlyTheAppCanDo() {
    let h = openAIHarness()
    defer { h.cleanup() }
    h.translation = (code: "es", label: "Spanish")
    expect(h.dictation.isEligible, false, "openai: translation goes to the app")
    h.configJSON = edited(#""language":"de""#, #""language":"de","translation":{"enabled":true,"prompt":"Translate to {{targetLanguage}}."}"#)
    expect(h.dictation.isEligible, false, "openai: translation goes to the app even if snapshot enables it")
    h.configJSON = openAIConfig
    h.translation = (code: "de", label: "German")
    h.record()
    expect(h.store.record(jobId: "job-1")?.translationTarget == nil, true, "openai: the dictation language is no target")
    h.dictation.cancel()
    h.translation = nil
    let rules: [(DirectStyleRule, Bool)] = [
      (DirectStyleRule(id: "r", mode: "custom", customStyle: "Pirate"), false),
      (DirectStyleRule(id: "r", mode: "default", language: "fr"), false),
      (DirectStyleRule(id: "r", mode: "raw", language: "fr"), true),
      (DirectStyleRule(id: "r", mode: "preset", tone: "casual"), true),
    ]
    for (rule, starts) in rules {
      h.styleRule = rule
      expect(h.dictation.isEligible, starts, "openai: \(rule.mode) rule, language \(rule.language ?? "none")")
    }
  }

  private static func openAICleanupPrompt() {
    typealias Cleanup = DirectDictationConfig.OpenAICleanup
    let casual = DirectStyleRule(id: "r", mode: "preset", tone: "casual")
    let raw = DirectStyleRule(id: "r", mode: "default")
    let standard = Cleanup(model: "m", prompt: "Default.", tones: ["casual": "Be casual.", "formal": "Be formal."])
    expect(standard.instructions(tone: "default", styleRule: nil), "Default.", "openai prompt: no tone")
    expect(standard.instructions(tone: "formal", styleRule: nil), "Default.\n\nBe formal.", "openai prompt: keyboard tone")
    expect(standard.instructions(tone: "formal", styleRule: casual), "Default.\n\nBe casual.", "openai prompt: the rule wins")
    expect(standard.instructions(tone: "formal", styleRule: raw), "Default.", "openai prompt: a rule without a tone")
    let custom = Cleanup(model: "m", prompt: "Mine.", presetPrompt: "Default.", tones: standard.tones)
    expect(custom.instructions(tone: "formal", styleRule: nil), "Mine.", "openai prompt: the user's own takes no tone")
    expect(custom.instructions(tone: "formal", styleRule: casual), "Default.\n\nBe casual.", "openai prompt: a preset rule replaces it")
    expect(custom.instructions(tone: "formal", styleRule: raw), "Mine.", "openai prompt: other rules keep it")
    let toneless = Cleanup(model: "m", prompt: "Mine.", presetPrompt: "Default.")
    expect(toneless.instructions(tone: "formal", styleRule: casual), "Mine.", "openai prompt: tones off")
  }

  private static func openAIResponses() {
    typealias R = DirectDictationRequests
    let cut = #"{"choices":[{"finish_reason":"length","message":{"content":"Hello"}}]}"#
    expect(R.parseReason(status: 200, body: json(cut), isOpenAI: true) == nil, true, "openai: a cut-off cleanup is dropped")
    let thinking = #"{"choices":[{"finish_reason":"stop","message":{"content":"<think>plan</think>\n  Hello there.  \n"}}]}"#
    expect(R.parseReason(status: 200, body: json(thinking), isOpenAI: true), "Hello there.", "openai: thinking tags stripped and trimmed")
    let thinkOnly = #"{"choices":[{"finish_reason":"stop","message":{"content":"<think>only thinking</think>"}}]}"#
    expect(R.parseReason(status: 200, body: json(thinkOnly), isOpenAI: true) == nil, true, "openai: thinking-only reply falls back to raw")
    expect(R.parseTranscribe(status: 200, body: json(#"{"text":"  hello there \n"}"#), isOpenAI: true),
           .success(text: "hello there", originalText: nil, cleanupApplied: nil), "openai: transcription text is trimmed")
    expect(R.parseTranscribe(status: 429, body: json("{}")), .limitReached, "Cloud 429 is still the word limit")
    expect(R.parseTranscribe(status: 404, body: json("{}")), .rejected, "Cloud 404 unchanged")
    func payload(_ config: String) -> [String: Any] {
      let context = DirectRequestContext(
        config: DirectDictationConfig.decode(config)!, jobId: "j", tone: "casual", cookie: "",
        translationTarget: nil, translationLabel: nil, providerKey: "fixture-key"
      )
      let request = try! R.makeReasonRequest(context, rawText: "hi")
      return (try! JSONSerialization.jsonObject(with: request.httpBody!)) as! [String: Any]
    }
    expect(payload(openAIConfig)["temperature"] == nil, true, "openai: no temperature for a model that refuses one")
    let system = (payload(openAIConfig)["messages"] as? [[String: String]])?.first?["content"]
    expect(system, "Clean.\n\nBe casual.", "openai: the tone reaches the request")
    let withTemperature = edited(#""prompt":"Clean.""#, #""temperature":0,"prompt":"Clean.""#)
    expect(payload(withTemperature)["temperature"] as? Double, 0, "openai: temperature as the app sends it")
    let ownPrompt = edited(#""prompt":"Clean.""#, #""prompt":"Mine.","presetPrompt":"Clean.""#)
    expect(DirectDictationConfig.decode(ownPrompt)?.openAICleanup?.presetPrompt, "Clean.", "openai: preset prompt decoded")
    let emptyTone = edited(#""tones":{"casual":"Be casual."}"#, #""tones":{"casual":"","formal":"Be formal."}"#)
    expect(DirectDictationConfig.decode(emptyTone)?.openAICleanup?.tones, ["formal": "Be formal."], "openai: empty tones filtered on decode")
    expect(DirectDictationConfig.decode(edited(#""prompt":"Clean.","#, "")) == nil, true, "openai: cleanup without a prompt is refused")
  }
}
