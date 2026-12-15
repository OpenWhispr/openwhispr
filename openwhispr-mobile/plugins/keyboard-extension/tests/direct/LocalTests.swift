import Foundation

extension DirectDictationTests {
  static func testLocal() {
    testWavHeader()
    testBudget()
    testResidency()
    testLoadRetry()
    testUnneededModelReleased()
    testLocalModelLog()
    testLanguageCode()
    testLocalCleanupConfigAndText()
    testLocalCleanupBudgetAndResidency()
    testLocalCleanupEndToEnd()
  }

  static func testLoadRetry() {
    var retry = ParakeetLoadRetry()
    expect(retry.mayLoad(.parakeetV2, now: 0), true, "retry: loads before any failure")
    retry.failed(.parakeetV2, now: 1_000)
    expect(retry.mayLoad(.parakeetV2, now: 1_059), false, "retry: waits a minute after a failure")
    expect(retry.mayLoad(.parakeetV2, now: 1_060), true, "retry: loads a minute later")
    expect(retry.mayLoad(.parakeetV3, now: 1_001), true, "retry: another model isn't held back")
    retry.failed(.parakeetV2, now: 1_060)
    expect(retry.mayLoad(.parakeetV2, now: 1_179), false, "retry: the second failure waits two minutes")
    expect(retry.mayLoad(.parakeetV2, now: 1_180), true, "retry: then loads")
    for attempt in 0..<10 { retry.failed(.parakeetV2, now: 2_000 + Double(attempt)) }
    expect(retry.mayLoad(.parakeetV2, now: 2_009 + 1_799), false, "retry: the wait stops growing at half an hour")
    expect(retry.mayLoad(.parakeetV2, now: 2_009 + 1_800), true, "retry: and loads after it")
    retry.failed(.parakeetV3, now: 5_000)
    expect(retry.mayLoad(.parakeetV3, now: 5_060), true, "retry: a newly failing model starts at a minute")
    retry.loaded()
    expect(retry.mayLoad(.parakeetV3, now: 5_000), true, "retry: a load that worked clears the wait")
  }

  static func testUnneededModelReleased() {
    let h = Harness()
    defer { h.cleanup() }
    h.useLocal(.parakeetV2)
    _ = h.dictation.isEligible
    expect(h.transcriber.releases, 0, "release: the named model stays")
    h.configJSON = DirectDictationTests.validConfig
    _ = h.dictation.isEligible
    expect(h.transcriber.releases, 1, "release: a Cloud snapshot lets the model go")

    let off = Harness()
    defer { off.cleanup() }
    off.useLocal(.parakeetV2)
    off.configJSON = nil
    _ = off.dictation.isEligible
    expect(off.transcriber.releases, 1, "release: no usable snapshot lets the model go")

    let busy = Harness()
    defer { busy.cleanup() }
    busy.useLocal(.parakeetV2)
    busy.record(seconds: 1)
    busy.configJSON = DirectDictationTests.validConfig
    _ = busy.dictation.isEligible
    expect(busy.transcriber.releases, 0, "release: never under a take")
  }

  static func testLanguageCode() {
    expect(DirectLocalLanguage.code(from: "de"), "de", "language: bare code")
    expect(DirectLocalLanguage.code(from: "de-DE"), "de", "language: hyphen region")
    expect(DirectLocalLanguage.code(from: "de_CH"), "de", "language: underscore region")
    expect(DirectLocalLanguage.code(from: "DE"), "de", "language: uppercase")
    expect(DirectLocalLanguage.code(from: ""), nil, "language: empty")
    expect(DirectLocalLanguage.code(from: nil), nil, "language: nil")
  }

  static func testLocalModelLog() {
    let folder = tempFolder("model-log")
    defer { try? FileManager.default.removeItem(at: folder) }
    // The store's folder may not exist yet when the first load is logged.
    let log = DirectLocalModelLog(url: folder.appendingPathComponent("direct-dictations/local-model.log"))
    let start = Date(timeIntervalSince1970: 1_800_000_000)
    log.append("load parakeet-v2 ready in 0.5 s", at: start)
    func lines() -> [String] {
      ((try? String(contentsOf: log.url, encoding: .utf8)) ?? "").split(separator: "\n").map(String.init)
    }
    expect(lines(), ["2027-01-15T08:00:00Z load parakeet-v2 ready in 0.5 s"], "model log: one stamped line")
    log.append("two\nlines", at: start)
    expect(lines().last, "2027-01-15T08:00:00Z two lines", "model log: a line stays one line")
    for index in 0..<(DirectLocalModelLog.maxLines + 5) {
      log.append("line \(index)", at: start)
    }
    let kept = lines()
    expect(kept.count, DirectLocalModelLog.maxLines, "model log: capped")
    expect(kept.last, "2027-01-15T08:00:00Z line \(DirectLocalModelLog.maxLines + 4)", "model log: newest kept")
    expect(kept.first, "2027-01-15T08:00:00Z line 5", "model log: oldest dropped first")
  }

  static func testWavHeader() {
    let folder = tempFolder("wav")
    defer { try? FileManager.default.removeItem(at: folder) }
    let pcm = folder.appendingPathComponent("take.pcm")
    let wav = folder.appendingPathComponent("take.wav")
    let samples = Data((0..<32_000).map { UInt8(truncatingIfNeeded: $0) })
    try! samples.write(to: pcm)
    try! Data("stale".utf8).write(to: wav)  // a leftover is replaced, not appended to
    try! PcmWav.wrap(pcmURL: pcm, into: wav)
    let data = (try? Data(contentsOf: wav)) ?? Data()

    func uint32(at offset: Int) -> UInt32 {
      data.subdata(in: offset..<offset + 4).withUnsafeBytes { UInt32(littleEndian: $0.loadUnaligned(as: UInt32.self)) }
    }
    func uint16(at offset: Int) -> UInt16 {
      data.subdata(in: offset..<offset + 2).withUnsafeBytes { UInt16(littleEndian: $0.loadUnaligned(as: UInt16.self)) }
    }
    func text(at offset: Int) -> String { String(decoding: data.subdata(in: offset..<offset + 4), as: UTF8.self) }

    expect(data.count, 32_044, "wav: 44-byte header + the PCM")
    guard data.count == 32_044 else { return }
    expect(text(at: 0), "RIFF", "wav: RIFF")
    expect(uint32(at: 4), 32_036, "wav: RIFF size")
    expect(text(at: 8), "WAVE", "wav: WAVE")
    expect(text(at: 12), "fmt ", "wav: fmt chunk")
    expect(uint16(at: 20), 1, "wav: PCM format")
    expect(uint16(at: 22), 1, "wav: mono")
    expect(uint32(at: 24), 16_000, "wav: 16 kHz")
    expect(uint32(at: 28), 32_000, "wav: byte rate")
    expect(uint16(at: 34), 16, "wav: 16-bit")
    expect(text(at: 36), "data", "wav: data chunk")
    expect(uint32(at: 40), 32_000, "wav: data size")
    expect(data.subdata(in: 44..<data.count), samples, "wav: the PCM follows unchanged")
  }

  static func testBudget() {
    let mb = 1024 * 1024
    typealias B = KeyboardParakeetBudget
    // An iPhone 16 Pro keyboard: 177 MB limit.
    expect(B.allowsLoad(footprint: 27 * mb, available: 150 * mb), true, "budget: 177 MB limit, 150 available loads")
    expect(B.allowsLoad(footprint: 20 * mb, available: 80 * mb), false, "budget: 100 MB limit refuses")
    expect(B.allowsLoad(footprint: 127 * mb, available: 50 * mb), false, "budget: 50 MB available refuses a load")
    expect(B.allowsTranscription(footprint: 127 * mb, available: 50 * mb), true, "budget: 50 MB available transcribes")
    expect(B.allowsTranscription(footprint: 150 * mb, available: 27 * mb), false, "budget: 27 MB available refuses a transcription")
    expect(B.allowsLoad(footprint: 30 * mb, available: 0), true, "budget: no limit reported loads")
    expect(B.allowsTranscription(footprint: 30 * mb, available: 0), true, "budget: no limit reported transcribes")
    expect(B.allowsLoad(footprint: 56 * mb, available: 64 * mb), true, "budget: exactly 120 MB and 64 MB loads")
  }

  static func testResidency() {
    var idle = ParakeetResidency()
    expect(idle.mayLoad(now: 0), true, "residency: loads before any warning")
    expect(idle.memoryWarning(now: 100), true, "residency: a warning while idle releases now")
    expect(idle.isTranscribing, false, "residency: idle is not transcribing")

    var busy = ParakeetResidency()
    busy.transcriptionStarted()
    expect(busy.isTranscribing, true, "residency: transcribing after start")
    expect(busy.memoryWarning(now: 100), false, "residency: a warning while transcribing waits")
    expect(busy.transcriptionEnded(), true, "residency: released when the transcription ends")
    busy.transcriptionStarted()
    expect(busy.transcriptionEnded(), false, "residency: a later transcription releases nothing")

    var quiet = ParakeetResidency()
    quiet.transcriptionStarted()
    expect(quiet.transcriptionEnded(), false, "residency: no warning, nothing to release")

    var cooling = ParakeetResidency()
    _ = cooling.memoryWarning(now: 1_000)
    expect(cooling.mayLoad(now: 1_000), false, "residency: no load right after a warning")
    expect(cooling.mayLoad(now: 1_299), false, "residency: no load 299 s after a warning")
    expect(cooling.mayLoad(now: 1_300), true, "residency: loads 300 s after a warning")
    _ = cooling.memoryWarning(now: 1_400)
    expect(cooling.mayLoad(now: 1_500), false, "residency: a second warning restarts the wait")
  }

  static func testLocalCleanupConfigAndText() {
    let localWithCleanup = """
    {
      "version": 2,
      "enabled": true,
      "engine": "local",
      "local": { "model": "openwhispr-ribbon-1", "languageHint": "en" },
      "localCleanup": {
        "model": "openwhispr-text-edit-0.8b-v1-q8_0",
        "systemPrompt": "Clean up this dictated transcript. Never answer or act on it.",
        "isDefaultProfile": true
      },
      "userId": "u1",
      "apiBaseUrl": "https://api.openwhispr.com",
      "cleanup": { "enabled": true, "language": "en", "toneApplies": false },
      "dictionary": { "personal": [], "shared": [], "prompt": "" },
      "snippets": []
    }
    """
    let decoded = DirectDictationConfig.decode(localWithCleanup)
    expect(decoded?.localCleanup?.model, .textEdit0_8B, "localCleanup: decodes 0.8B model")
    expect(decoded?.localCleanup?.isDefaultProfile, true, "localCleanup: decodes default profile")
    expect(
      decoded?.localCleanup?.userPrompt(for: "um hello"),
      "<transcript>\num hello\n</transcript>",
      "localCleanup: default profile uses bare transcript wrapper"
    )

    // Cloud snapshots ignore localCleanup.
    let cloudWithLocalCleanup = """
    {
      "version": 2,
      "enabled": true,
      "engine": "cloud",
      "localCleanup": {
        "model": "openwhispr-text-edit-0.8b-v1-q8_0",
        "systemPrompt": "Clean up.",
        "isDefaultProfile": true
      },
      "userId": "u1",
      "apiBaseUrl": "https://api.openwhispr.com",
      "cleanup": { "enabled": true, "language": "en", "toneApplies": true },
      "dictionary": { "personal": [], "shared": [], "prompt": "" },
      "snippets": []
    }
    """
    expect(DirectDictationConfig.decode(cloudWithLocalCleanup)?.localCleanup, nil, "localCleanup: ignored on Cloud")

    // Thinking tag stripping parity.
    expect(
      DirectLocalCleanupText.stripThinkingTags("<think>plan</think>Hello world."),
      "Hello world.",
      "stripThinkingTags: closed"
    )
    expect(
      DirectLocalCleanupText.stripThinkingTags("<think>outer<think>inner</think>rest</think>Hi."),
      "Hi.",
      "stripThinkingTags: nested"
    )
    expect(
      DirectLocalCleanupText.stripThinkingTags("Hello</think> world<think>cut off"),
      "Hello world",
      "stripThinkingTags: orphan + unclosed"
    )

    // Output plausibility guards parity.
    expect(
      DirectLocalCleanupText.validatedOutput(
        rawText: "please send the quarterly report to sarah today",
        output: ""
      ),
      nil,
      "validatedOutput: rejects empty on 4+ spoken words"
    )
    expect(
      DirectLocalCleanupText.validatedOutput(
        rawText: "hello there",
        output: "hello there I would be happy to assist you with whatever question you have today friend"
      ),
      nil,
      "validatedOutput: rejects runaway output"
    )
    expect(
      DirectLocalCleanupText.validatedOutput(
        rawText: "please schedule the meeting with alex for tomorrow morning",
        output: "Please schedule the meeting with Alex for tomorrow morning. Please schedule the meeting with Alex for tomorrow morning."
      ),
      nil,
      "validatedOutput: rejects duplicated transcript"
    )
    expect(
      DirectLocalCleanupText.validatedOutput(
        rawText: "um please send the quarterly report to sarah today",
        output: "Please send the quarterly report to Sarah today."
      ),
      "Please send the quarterly report to Sarah today.",
      "validatedOutput: accepts valid cleaned text"
    )

    // Chunking & joining.
    expect(
      DirectLocalCleanupText.splitChunks("One two three. Four five six. Seven eight nine.", maxWords: 6, maxChars: 100),
      ["One two three. Four five six.", "Seven eight nine."],
      "splitChunks: splits on sentence boundary"
    )
    expect(
      DirectLocalCleanupText.joinChunks(["今天天气非常好。", "明天去公园。"]),
      "今天天气非常好。明天去公园。",
      "joinChunks: omits ASCII space for CJK"
    )
  }

  static func testLocalCleanupBudgetAndResidency() {
    let mb = 1024 * 1024
    expect(KeyboardCleanupBudget.allowsLoad(footprint: 60 * mb, available: 117 * mb), true, "cleanup budget: 117 MB available loads without releasing speech")
    expect(KeyboardCleanupBudget.allowsLoad(footprint: 74 * mb, available: 103 * mb), false, "cleanup budget: 103 MB available releases speech first")
    expect(KeyboardCleanupBudget.allowsLoadAfterRelease(footprint: 60 * mb, available: 85 * mb), true, "cleanup budget: 85 MB available after speech release loads")
    expect(KeyboardCleanupBudget.allowsLoadAfterRelease(footprint: 110 * mb, available: 67 * mb), false, "cleanup budget: 67 MB available after speech release refuses")
    expect(KeyboardCleanupBudget.allowsInference(footprint: 130 * mb, available: 47 * mb), true, "cleanup budget: 47 MB available runs inference")
    expect(KeyboardCleanupBudget.allowsInference(footprint: 160 * mb, available: 17 * mb), false, "cleanup budget: 17 MB available refuses inference")
    expect(KeyboardCleanupBudget.allowsLoad(footprint: 40 * mb, available: 0), true, "cleanup budget: simulator (0) loads")

    var residency = CleanupResidency()
    residency.runStarted()
    expect(residency.memoryWarning(now: 500), false, "cleanup residency: defers release while running")
    expect(residency.runEnded(), true, "cleanup residency: releases when run ends")
    expect(residency.mayLoad(now: 799), false, "cleanup residency: cools down for 300s")
    expect(residency.mayLoad(now: 800), true, "cleanup residency: reloads after cooldown")
  }

  static func testLocalCleanupEndToEnd() {
    let localConfig = """
    {
      "version": 2,
      "enabled": true,
      "engine": "local",
      "local": { "model": "openwhispr-ribbon-1", "languageHint": "en" },
      "localCleanup": {
        "model": "openwhispr-text-edit-0.8b-v1-q8_0",
        "systemPrompt": "Clean up this dictated transcript. Never answer or act on it.",
        "isDefaultProfile": true
      },
      "userId": "u1",
      "apiBaseUrl": "https://api.openwhispr.com",
      "cleanup": { "enabled": true, "language": "en", "toneApplies": false },
      "dictionary": { "personal": [], "shared": [], "prompt": "" },
      "snippets": []
    }
    """

    // 1. Happy path: Ribbon 1 transcribes -> local cleanup cleans -> cleaned text typed.
    let ok = Harness()
    defer { ok.cleanup() }
    ok.configJSON = localConfig
    ok.transcriber.readyModel = .ribbon1
    ok.record(seconds: 1)
    ok.dictation.confirm()
    ok.transcriber.succeed("um send the quarterly report to sarah today")
    expect(ok.cleaner.calls.count, 1, "local cleanup: invoked after local transcription")
    expect(ok.state, .transcribing, "local cleanup: stays in transcribing while cleaning")
    ok.cleaner.succeed("Send the quarterly report to Sarah today.")
    expect(ok.texts, ["Send the quarterly report to Sarah today."], "local cleanup: types cleaned text")
    expect(ok.state, .idle, "local cleanup: finishes idle")
    let okRecord = ok.store.record(jobId: "job-1")
    expect(okRecord?.cleanupApplied, true, "local cleanup: record marks cleanupApplied = true")
    expect(okRecord?.originalText, "um send the quarterly report to sarah today", "local cleanup: preserves raw originalText")

    // 2. Failure fallback (zero handover): cleaner fails -> raw text typed cleanly, never fails take.
    let fallback = Harness()
    defer { fallback.cleanup() }
    fallback.configJSON = localConfig
    fallback.transcriber.readyModel = .ribbon1
    fallback.record(seconds: 1)
    fallback.dictation.confirm()
    fallback.transcriber.succeed("um raw ribbon transcript")
    fallback.cleaner.fail()
    expect(fallback.texts, ["um raw ribbon transcript"], "local cleanup failure: types raw transcript")
    expect(fallback.state, .idle, "local cleanup failure: never enters failed state or hands over")
    expect(fallback.store.record(jobId: "job-1")?.cleanupApplied, false, "local cleanup failure: marks cleanupApplied = false")

    // 3. Speech model eviction for headroom -> re-warms speech model once cleanup finishes.
    let tight = Harness()
    defer { tight.cleanup() }
    tight.configJSON = localConfig
    tight.transcriber.readyModel = .ribbon1
    tight.record(seconds: 1)
    tight.dictation.confirm()
    tight.transcriber.succeed("um tighten headroom")
    tight.cleaner.calls.last?.releaseSpeechModel()
    expect(tight.transcriber.releases, 1, "local cleanup headroom: releases speech model")
    tight.cleaner.succeed("Tighten headroom.")
    expect(tight.transcriber.prepared, [.ribbon1], "local cleanup headroom: re-warms speech model after cleanup")
    expect(tight.texts, ["Tighten headroom."], "local cleanup headroom: types cleaned text")

    // 4. Switching away from local releases cleanup runner.
    let releaseCheck = Harness()
    defer { releaseCheck.cleanup() }
    releaseCheck.configJSON = localConfig
    releaseCheck.transcriber.readyModel = .ribbon1
    _ = releaseCheck.dictation.isEligible
    expect(releaseCheck.cleaner.releases, 0, "local cleanup release: kept while localCleanup is set")
    releaseCheck.configJSON = DirectDictationTests.validConfig
    _ = releaseCheck.dictation.isEligible
    expect(releaseCheck.cleaner.releases, 1, "local cleanup release: released when switching to Cloud")

    // 5. Cold start: Ribbon 1 still loading -> starts recording immediately (zero handover),
    //    waits briefly in .transcribing, then transcribes + cleans as soon as load finishes.
    let cold = Harness()
    defer { cold.cleanup() }
    cold.configJSON = localConfig
    cold.transcriber.readyModel = nil
    cold.transcriber.loadableModels = [.ribbon1]
    expect(cold.dictation.isEligible, true, "cold local: eligible while model is loadable")
    expect(cold.transcriber.prepared, [.ribbon1], "cold local: starts prepare in parallel")
    cold.record(seconds: 1)
    cold.dictation.confirm()
    expect(cold.state, .transcribing, "cold local: enters transcribing while waiting for load")
    expect(cold.transcriber.calls.count, 0, "cold local: waits until load finishes")
    cold.transcriber.finishLoading(.ribbon1, ready: true)
    expect(cold.transcriber.calls.count, 1, "cold local: transcribes once load completes")
    cold.transcriber.succeed("um cold start worked")
    cold.cleaner.succeed("Cold start worked.")
    expect(cold.texts, ["Cold start worked."], "cold local: types cleaned text with zero handover")
    expect(cold.state, .idle, "cold local: returns to idle")

    // 6. Cold start load failure -> fails cleanly with .tryAgain and preserves PCM for retry.
    let coldFail = Harness()
    defer { coldFail.cleanup() }
    coldFail.configJSON = localConfig
    coldFail.transcriber.readyModel = nil
    coldFail.transcriber.loadableModels = [.ribbon1]
    coldFail.record(seconds: 1)
    coldFail.dictation.confirm()
    coldFail.transcriber.finishLoading(.ribbon1, ready: false)
    expect(coldFail.state, .failed(.tryAgain), "cold local fail: shows tryAgain")
    expect(coldFail.files().contains("job-1.pcm"), true, "cold local fail: preserves PCM for retry")
  }
}
