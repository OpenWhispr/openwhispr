import Foundation

extension DirectDictationTests {
  static func testLocal() {
    testWavHeader()
    testBudget()
    testResidency()
    testLoadRetry()
    testReadyWaitersGenerationTagging()
    testUnneededModelReleased()
    testLocalModelLog()
    testLanguageCode()
    testColdStartLocalSpeech()
    testAppleCleanup()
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

  static func testReadyWaitersGenerationTagging() {
    var waiters = ParakeetReadyWaiters()
    var gen1Results: [Bool] = []
    var gen2Results: [Bool] = []
    var otherModelResults: [Bool] = []

    _ = waiters.add(model: .ribbon1, generation: 1) { gen1Results.append($0) }
    // Release/swap drains generation 1 waiters up front.
    let dropped = waiters.takeAll()
    expect(dropped.count, 1, "waiters: takeAll drains generation 1 waiter")
    expect(waiters.isEmpty, true, "waiters: empty after takeAll")
    for completion in dropped { completion(false) }
    expect(gen1Results, [false], "waiters: generation 1 notified false")

    // A newer load for the same model registers generation 2 waiters.
    _ = waiters.add(model: .ribbon1, generation: 2) { gen2Results.append($0) }
    let otherId = waiters.add(model: .parakeetV2, generation: 2) { otherModelResults.append($0) }

    // Stale generation 1 finishing must never resolve generation 2 waiters.
    let stale = waiters.take(model: .ribbon1, generation: 1)
    expect(stale.count, 0, "waiters: stale generation matches no active waiter")
    expect(gen2Results, [], "waiters: generation 2 waiter stays untouched")

    // Generation 2 finishing resolves only matching (model, generation).
    let active = waiters.take(model: .ribbon1, generation: 2)
    expect(active.count, 1, "waiters: matching generation resolves active waiter")
    for completion in active { completion(true) }
    expect(gen2Results, [true], "waiters: generation 2 waiter notified true")
    expect(otherModelResults, [], "waiters: other model waiter unaffected")

    // Removing a waiter by id cancels it cleanly.
    waiters.remove(otherId)
    expect(waiters.take(model: .parakeetV2, generation: 2).count, 0, "waiters: removed waiter is not resolved")
    expect(waiters.isEmpty, true, "waiters: empty after removal")
  }

  static func testColdStartLocalSpeech() {
    let ribbonConfig = DirectDictationTests.localConfig(model: .ribbon1)

    // 1. Happy path: Ribbon 1 still loading -> starts recording immediately (zero handover),
    //    waits in .transcribing, then transcribes as soon as load finishes.
    let cold = Harness()
    defer { cold.cleanup() }
    cold.configJSON = ribbonConfig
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
    cold.transcriber.succeed("send it to my email")
    expect(cold.texts, ["send it to a@b.co"], "cold local: types snippet-expanded text with zero handover")
    expect(cold.state, .idle, "cold local: returns to idle")
    expect(cold.files(), ["job-1.json"], "cold local: cleans up audio files")
    expect(cold.networkCalls, 0, "cold local: no network")

    // 2. Cold start load failure -> fails cleanly with .tryAgain and preserves PCM for retry.
    let coldFail = Harness()
    defer { coldFail.cleanup() }
    coldFail.configJSON = ribbonConfig
    coldFail.transcriber.readyModel = nil
    coldFail.transcriber.loadableModels = [.ribbon1]
    coldFail.record(seconds: 1)
    coldFail.dictation.confirm()
    coldFail.transcriber.finishLoading(.ribbon1, ready: false)
    expect(coldFail.state, .failed(.tryAgain), "cold local fail: shows tryAgain")
    expect(coldFail.store.record(jobId: "job-1")?.status, .failed, "cold local fail: record failed")
    expect(coldFail.files(), ["job-1.json", "job-1.pcm"], "cold local fail: preserves PCM for retry")

    // 3. Cancel while waiting in transcribeLocally (waitUntilReady) -> waiter and timeout
    //    cancelled, files removed, late load ignored.
    let cancelled = Harness()
    defer { cancelled.cleanup() }
    cancelled.configJSON = ribbonConfig
    cancelled.transcriber.readyModel = nil
    cancelled.transcriber.loadableModels = [.ribbon1]
    cancelled.record(seconds: 1)
    cancelled.dictation.confirm()
    expect(cancelled.state, .transcribing, "cold local cancel: waiting in transcribing")
    expect(cancelled.transcriber.waiterHandles.count, 1, "cold local cancel: waiter registered")
    cancelled.dictation.cancel()
    expect(cancelled.transcriber.waiterHandles.first?.cancelled, true, "cold local cancel: waiter cancelled")
    expect(cancelled.state, .idle, "cold local cancel: returns to idle")
    expect(cancelled.files(), [], "cold local cancel: files removed")
    cancelled.scheduler.advance(seconds: 15)
    expect(cancelled.state, .idle, "cold local cancel: timeout was cancelled")
    cancelled.transcriber.finishLoading(.ribbon1, ready: true)
    expect(cancelled.transcriber.calls.count, 0, "cold local cancel: late load ignored")
    expect(cancelled.texts, [], "cold local cancel: nothing typed")

    // 4. 12s cold-start wait timeout -> .failed(.tryAgain), waiter cancelled, PCM preserved.
    let timedOut = Harness()
    defer { timedOut.cleanup() }
    timedOut.configJSON = ribbonConfig
    timedOut.transcriber.readyModel = nil
    timedOut.transcriber.loadableModels = [.ribbon1]
    timedOut.record(seconds: 1)
    timedOut.dictation.confirm()
    timedOut.scheduler.advance(seconds: 11.9)
    expect(timedOut.state, .transcribing, "cold local timeout: still waiting before 12s")
    expect(timedOut.transcriber.waiterHandles.first?.cancelled, false, "cold local timeout: waiter still active")
    timedOut.scheduler.advance(seconds: 0.2)
    expect(timedOut.state, .failed(.tryAgain), "cold local timeout: fails with tryAgain at 12s")
    expect(timedOut.transcriber.waiterHandles.first?.cancelled, true, "cold local timeout: cancels waiter")
    expect(timedOut.store.record(jobId: "job-1")?.status, .failed, "cold local timeout: record failed")
    expect(timedOut.files(), ["job-1.json", "job-1.pcm"], "cold local timeout: preserves PCM")
    timedOut.transcriber.finishLoading(.ribbon1, ready: true)
    expect(timedOut.transcriber.calls.count, 0, "cold local timeout: late load does not start transcription")

    // 5. keyboardWillDisappear() while recording during cold-start load -> finishes in background,
    //    sets held dictation before .idle, saves History record, and delivers on return.
    let hidden = Harness()
    defer { hidden.cleanup() }
    hidden.configJSON = ribbonConfig
    hidden.transcriber.readyModel = nil
    hidden.transcriber.loadableModels = [.ribbon1]
    var heldAtIdle = false
    hidden.onStateChangeHook = { [unowned hidden] state in
      if state == .idle { heldAtIdle = hidden.dictation.hasHeldDictation }
    }
    hidden.record(seconds: 1)
    hidden.dictation.keyboardWillDisappear()
    expect(hidden.capture.stopCount >= 1, true, "cold local hidden: capture stopped")
    expect(hidden.state, .transcribing, "cold local hidden: enters transcribing while waiting for load")
    expect(hidden.transcriber.calls.count, 0, "cold local hidden: waits until model ready")
    hidden.transcriber.finishLoading(.ribbon1, ready: true)
    expect(hidden.transcriber.calls.count, 1, "cold local hidden: transcribes once ready")
    hidden.transcriber.succeed("hello from cold start")
    expect(hidden.texts, [], "cold local hidden: nothing typed while hidden")
    expect(heldAtIdle, true, "cold local hidden: held dictation set before returning to idle")
    expect(hidden.dictation.hasHeldDictation, true, "cold local hidden: held dictation waiting")
    let hiddenRecord = hidden.store.record(jobId: "job-1")
    expect(hiddenRecord?.status, .completed, "cold local hidden: History record saved")
    expect(hiddenRecord?.text, "hello from cold start", "cold local hidden: History text saved")
    hidden.dictation.keyboardDidAppear()
    expect(hidden.texts, ["hello from cold start"], "cold local hidden: delivered on return")
    expect(hidden.dictation.hasHeldDictation, false, "cold local hidden: held cleared on delivery")
    expect(hidden.networkCalls, 0, "cold local hidden: no network")

    // 6. Synchronous waitUntilReady callback must not have its transcription inFlight handle overwritten.
    let syncWait = Harness()
    defer { syncWait.cleanup() }
    syncWait.configJSON = ribbonConfig
    syncWait.transcriber.readyModel = nil
    syncWait.transcriber.loadableModels = [.ribbon1]
    syncWait.transcriber.syncWaitReady = true
    syncWait.record(seconds: 1)
    syncWait.dictation.confirm()
    expect(syncWait.transcriber.calls.count, 1, "cold local sync wait: starts transcription synchronously")
    syncWait.dictation.cancel()
    expect(syncWait.transcriber.calls.first?.handle.cancelled, true, "cold local sync wait: cancel still cancels transcription")
    expect(syncWait.state, .idle, "cold local sync wait: returns to idle")
    expect(syncWait.files(), [], "cold local sync wait: files removed")

    // 7. Cold-start load completes BEFORE confirm() -> readyNow bypasses waitUntilReady.
    let readyBeforeConfirm = Harness()
    defer { readyBeforeConfirm.cleanup() }
    readyBeforeConfirm.configJSON = ribbonConfig
    readyBeforeConfirm.transcriber.readyModel = nil
    readyBeforeConfirm.transcriber.loadableModels = [.ribbon1]
    readyBeforeConfirm.record(seconds: 1)
    readyBeforeConfirm.transcriber.readyModel = .ribbon1
    readyBeforeConfirm.dictation.confirm()
    expect(readyBeforeConfirm.transcriber.waiterHandles.count, 0, "cold local ready early: skips waiter")
    expect(readyBeforeConfirm.transcriber.calls.count, 1, "cold local ready early: transcribes immediately")
    readyBeforeConfirm.transcriber.succeed("ready early")
    expect(readyBeforeConfirm.texts, ["ready early"], "cold local ready early: inserts text")

    // 8. Cold-start load fails BEFORE confirm() -> fails immediately without waiting 12s, preserves PCM.
    let failedBeforeConfirm = Harness()
    defer { failedBeforeConfirm.cleanup() }
    failedBeforeConfirm.configJSON = ribbonConfig
    failedBeforeConfirm.transcriber.readyModel = nil
    failedBeforeConfirm.transcriber.loadableModels = [.ribbon1]
    failedBeforeConfirm.record(seconds: 1)
    failedBeforeConfirm.transcriber.loadableModels = []
    failedBeforeConfirm.dictation.confirm()
    expect(failedBeforeConfirm.transcriber.waiterHandles.count, 0, "cold local failed early: does not wait 12s")
    expect(failedBeforeConfirm.state, .failed(.tryAgain), "cold local failed early: fails immediately")
    expect(failedBeforeConfirm.files(), ["job-1.json", "job-1.pcm"], "cold local failed early: preserves PCM")

    // 9. canAssist on a Local snapshot must NEVER trigger transcriber.prepare().
    let assistOnLocal = Harness()
    defer { assistOnLocal.cleanup() }
    assistOnLocal.configJSON = ribbonConfig
    assistOnLocal.transcriber.readyModel = nil
    assistOnLocal.transcriber.loadableModels = [.ribbon1]
    expect(assistOnLocal.dictation.canAssist, false, "canAssist local: false on Local snapshot")
    expect(assistOnLocal.transcriber.prepared, [], "canAssist local: never triggers prepare()")
  }

  static func testAppleCleanup() {
    // 1. Pure DirectAppleCleanup helpers: prompts, tones, budget, timeouts, and output validation.
    expect(
      DirectAppleCleanup.buildUserPrompt("um hello world"),
      "<transcript>\num hello world\n</transcript>\n\nOutput only the cleaned transcript.",
      "apple cleanup: user prompt wraps transcript"
    )
    expect(
      DirectAppleCleanup.buildInstructions(base: "Base prompt.", tone: "default", tones: ["formal": "Be formal."]),
      "Base prompt.",
      "apple cleanup: default tone keeps base instructions"
    )
    expect(
      DirectAppleCleanup.buildInstructions(base: "Base prompt.", tone: "formal", tones: ["formal": "Be formal."]),
      "Base prompt.\n\nBe formal.",
      "apple cleanup: named tone appends tone sentence"
    )
    expect(DirectAppleCleanup.timeoutSeconds(estimatedTranscriptTokens: 50), 12, "apple cleanup: minimum timeout 12s")
    expect(DirectAppleCleanup.timeoutSeconds(estimatedTranscriptTokens: 500), 25, "apple cleanup: scales timeout for long input")
    expect(DirectAppleCleanup.fitsBudget(instructions: "Clean.", rawText: "hello world"), true, "apple cleanup: short input fits")
    let tooLong = String(repeating: "word ", count: 800)
    expect(DirectAppleCleanup.fitsBudget(instructions: "Clean.", rawText: tooLong), false, "apple cleanup: >720-token transcript exceeds budget")
    expect(
      DirectAppleCleanup.validatedOutput(rawText: "um hello world", candidate: "Hello world."),
      "Hello world.",
      "apple cleanup: normal output accepted"
    )
    expect(
      DirectAppleCleanup.validatedOutput(rawText: "um hello", candidate: "<think>plan</think>\n<transcript>Hello.</transcript>"),
      "Hello.",
      "apple cleanup: strips thinking and echoed transcript tags"
    )
    expect(
      DirectAppleCleanup.validatedOutput(rawText: "hello", candidate: "<think>unclosed"),
      nil,
      "apple cleanup: unclosed thinking tag leaving empty output rejected"
    )
    expect(
      DirectAppleCleanup.validatedOutput(
        rawText: "schedule meeting tomorrow",
        candidate: "Sure! I would be happy to help you schedule a meeting for tomorrow afternoon at your earliest convenience."
      ),
      nil,
      "apple cleanup: runaway expansion rejected for default prompt"
    )
    expect(
      DirectAppleCleanup.validatedOutput(
        rawText: "schedule meeting tomorrow",
        candidate: "Hi team, let's schedule a meeting tomorrow afternoon. Best regards, Alex.",
        isCustomPrompt: true
      ),
      "Hi team, let's schedule a meeting tomorrow afternoon. Best regards, Alex.",
      "apple cleanup: custom prompt expansion accepted"
    )
    expect(
      DirectAppleCleanup.validatedOutput(rawText: "question mark", candidate: "?"),
      "?",
      "apple cleanup: short spoken punctuation accepted"
    )
    expect(
      DirectAppleCleanup.validatedOutput(rawText: "um uh like question mark", candidate: "?"),
      "?",
      "apple cleanup: short spoken punctuation with fillers accepted"
    )
    expect(
      DirectAppleCleanup.validatedOutput(
        rawText: "please send the quarterly report to alex before friday",
        candidate: "Please send the quarterly report to Alex before Friday. Please send the quarterly report to Alex before Friday."
      ),
      nil,
      "apple cleanup: duplicated output rejected"
    )

    let localOptionalApple = DirectDictationTests.localConfig(model: .ribbon1).replacingOccurrences(
      of: #""snippets":[{"trigger":"my email","replacement":"a@b.co"}]}"#,
      with: #""appleCleanup":{"instructions":"Clean up dictation.","required":false},"snippets":[{"trigger":"my email","replacement":"a@b.co"}]}"#
    )
    let localRequiredApple = localOptionalApple.replacingOccurrences(
      of: #""required":false"#,
      with: #""required":true"#
    )
    let cloudRequiredApple = """
      {"version":2,"enabled":true,"disabledReason":null,"engine":"cloud","local":null,"userId":"u1",
       "apiBaseUrl":"https://api.openwhispr.com","appVersion":"1.4.2","language":"en",
       "cleanup":{"enabled":false,"language":"en","toneApplies":false},
       "appleCleanup":{"instructions":"Clean up cloud speech.","required":true,"tones":{"formal":"Apply formal tone."}},
       "dictionary":{"personal":["Kubernetes"],"shared":["Gizmo"],"prompt":"Kubernetes, Gizmo"},
       "snippets":[{"trigger":"my email","replacement":"a@b.co"}]}
      """

    // 2. Local Mode + optional Apple Intelligence cleanup cleans Ribbon 1 text and expands snippets.
    let localClean = Harness()
    defer { localClean.cleanup() }
    localClean.configJSON = localOptionalApple
    localClean.transcriber.readyModel = .ribbon1
    localClean.record(seconds: 1)
    localClean.dictation.confirm()
    localClean.transcriber.succeed("um send it to my email")
    expect(localClean.state, .transcribing, "local apple: stays transcribing during cleanup")
    expect(localClean.appleCleaner.calls.count, 1, "local apple: invokes cleaner")
    expect(localClean.appleCleaner.calls.first?.instructions, "Clean up dictation.", "local apple: passes instructions")
    localClean.appleCleaner.succeed("Send it to my email.")
    expect(localClean.texts, ["Send it to a@b.co."], "local apple: expands snippets after cleanup")
    expect(localClean.state, .idle, "local apple: returns to idle")
    let localRecord = localClean.store.record(jobId: "job-1")
    expect(localRecord?.cleanupApplied, true, "local apple: marks cleanupApplied true")
    expect(localRecord?.originalText, "um send it to my email", "local apple: preserves raw originalText")
    expect(localClean.networkCalls, 0, "local apple: zero network calls")

    // 3. Local Mode + optional Apple Intelligence when unavailable still works and inserts raw text.
    let localUnavailable = Harness()
    defer { localUnavailable.cleanup() }
    localUnavailable.configJSON = localOptionalApple
    localUnavailable.transcriber.readyModel = .ribbon1
    localUnavailable.appleCleaner.isAvailable = false
    expect(localUnavailable.dictation.isEligible, true, "local apple optional: stays eligible when unavailable")
    localUnavailable.record(seconds: 1)
    localUnavailable.dictation.confirm()
    localUnavailable.transcriber.succeed("raw ribbon text")
    expect(localUnavailable.appleCleaner.calls.count, 0, "local apple optional: skips cleaner when unavailable")
    expect(localUnavailable.texts, ["raw ribbon text"], "local apple optional: falls back to raw text")
    expect(localUnavailable.store.record(jobId: "job-1")?.cleanupApplied, false, "local apple optional: cleanupApplied false")

    // 4. Local Mode + required Apple Intelligence (custom prompt) stands down when unavailable.
    let localRequiredOff = Harness()
    defer { localRequiredOff.cleanup() }
    localRequiredOff.configJSON = localRequiredApple
    localRequiredOff.transcriber.readyModel = .ribbon1
    localRequiredOff.appleCleaner.isAvailable = false
    expect(localRequiredOff.dictation.isEligible, false, "local apple required: ineligible when unavailable")
    expect(localRequiredOff.transcriber.releases, 1, "local apple required: releases unneeded local model")
    localRequiredOff.appleCleaner.isAvailable = true
    localRequiredOff.transcriber.readyModel = .ribbon1
    expect(localRequiredOff.dictation.isEligible, true, "local apple required: eligible when available")

    // 5. Cloud Mode + required Apple Intelligence cleanup: raw /api/transcribe -> Apple cleanup with tone, zero /api/reason.
    let cloudClean = Harness()
    defer { cloudClean.cleanup() }
    cloudClean.configJSON = cloudRequiredApple
    cloudClean.tone = "formal"
    expect(cloudClean.dictation.isEligible, true, "cloud apple: eligible when available")
    cloudClean.record(seconds: 1)
    cloudClean.dictation.confirm()
    expect(cloudClean.transport.uploads.count, 1, "cloud apple: uploads audio")
    let bodyFile = cloudClean.transport.uploads.first?.file
    let bodyText = bodyFile.flatMap { try? String(contentsOf: $0, encoding: .utf8) } ?? ""
    expect(bodyText.contains("name=\"cleanup\""), false, "cloud apple: does not ask server for cleanup")
    cloudClean.transport.uploads.first?.complete(200, #"{"text":"um can u send the report"}"#)
    expect(cloudClean.transport.sends.count, 0, "cloud apple: never calls /api/reason")
    expect(cloudClean.appleCleaner.calls.count, 1, "cloud apple: runs Apple cleanup")
    expect(
      cloudClean.appleCleaner.calls.first?.instructions,
      "Clean up cloud speech.\n\nApply formal tone.",
      "cloud apple: appends active tone instruction"
    )
    cloudClean.appleCleaner.succeed("Could you please send the report?")
    expect(cloudClean.texts, ["Could you please send the report?"], "cloud apple: types cleaned text")
    expect(cloudClean.store.record(jobId: "job-1")?.cleanupApplied, true, "cloud apple: marks cleanupApplied true")

    // Cloud + required Apple Intelligence stands down when unavailable.
    let cloudOff = Harness()
    defer { cloudOff.cleanup() }
    cloudOff.configJSON = cloudRequiredApple
    cloudOff.appleCleaner.isAvailable = false
    expect(cloudOff.dictation.isEligible, false, "cloud apple: ineligible when unavailable")

    // 6. Failure or invalid output from Apple Intelligence falls back to raw text (never loses speech).
    let failedCleanup = Harness()
    defer { failedCleanup.cleanup() }
    failedCleanup.configJSON = localOptionalApple
    failedCleanup.transcriber.readyModel = .ribbon1
    failedCleanup.record(seconds: 1)
    failedCleanup.dictation.confirm()
    failedCleanup.transcriber.succeed("keep my words")
    failedCleanup.appleCleaner.fail()
    expect(failedCleanup.texts, ["keep my words"], "apple cleanup failure: inserts raw text")
    expect(failedCleanup.store.record(jobId: "job-1")?.cleanupApplied, false, "apple cleanup failure: marks cleanupApplied false")
    expect(failedCleanup.state, .idle, "apple cleanup failure: returns to idle")

    let runawayCleanup = Harness()
    defer { runawayCleanup.cleanup() }
    runawayCleanup.configJSON = localOptionalApple
    runawayCleanup.transcriber.readyModel = .ribbon1
    runawayCleanup.record(seconds: 1)
    runawayCleanup.dictation.confirm()
    runawayCleanup.transcriber.succeed("check weather")
    runawayCleanup.appleCleaner.succeed("Here is the complete five day weather forecast for your current location with hourly updates.")
    expect(runawayCleanup.texts, ["check weather"], "apple cleanup runaway: inserts raw text")
    expect(runawayCleanup.store.record(jobId: "job-1")?.cleanupApplied, false, "apple cleanup runaway: marks cleanupApplied false")

    // 6b. Custom prompt allows intentional expansion without tripping default runaway rejection.
    let customPromptConfig = localRequiredApple.replacingOccurrences(
      of: #""required":true"#,
      with: #""required":true,"customPrompt":true"#
    )
    let customExpand = Harness()
    defer { customExpand.cleanup() }
    customExpand.configJSON = customPromptConfig
    customExpand.transcriber.readyModel = .ribbon1
    customExpand.record(seconds: 1)
    customExpand.dictation.confirm()
    customExpand.transcriber.succeed("tell alex thanks")
    customExpand.appleCleaner.succeed("Hi Alex, thank you so much for your help today. Best regards!")
    expect(
      customExpand.texts,
      ["Hi Alex, thank you so much for your help today. Best regards!"],
      "apple cleanup custom prompt: expanded output kept"
    )
    expect(customExpand.store.record(jobId: "job-1")?.cleanupApplied, true, "apple cleanup custom prompt: marks cleanupApplied true")

    // 7. Cancel mid-Apple-cleanup cancels inFlight handle and ignores late completion.
    let cancelledCleanup = Harness()
    defer { cancelledCleanup.cleanup() }
    cancelledCleanup.configJSON = localOptionalApple
    cancelledCleanup.transcriber.readyModel = .ribbon1
    cancelledCleanup.record(seconds: 1)
    cancelledCleanup.dictation.confirm()
    cancelledCleanup.transcriber.succeed("cancel me")
    expect(cancelledCleanup.appleCleaner.calls.count, 1, "apple cleanup cancel: started")
    cancelledCleanup.dictation.cancel()
    expect(cancelledCleanup.appleCleaner.calls.first?.handle.cancelled, true, "apple cleanup cancel: handle cancelled")
    expect(cancelledCleanup.state, .idle, "apple cleanup cancel: returns to idle")
    cancelledCleanup.appleCleaner.calls.first?.completion(.success("Should be ignored"))
    expect(cancelledCleanup.texts, [], "apple cleanup cancel: late completion ignored")

    // 8. Keyboard disappears mid-Apple-cleanup -> holds cleaned text and delivers on return.
    let hiddenCleanup = Harness()
    defer { hiddenCleanup.cleanup() }
    hiddenCleanup.configJSON = localOptionalApple
    hiddenCleanup.transcriber.readyModel = .ribbon1
    hiddenCleanup.record(seconds: 1)
    hiddenCleanup.dictation.confirm()
    hiddenCleanup.transcriber.succeed("um finish in background")
    hiddenCleanup.dictation.keyboardWillDisappear()
    expect(hiddenCleanup.state, .transcribing, "apple cleanup hidden: stays transcribing")
    hiddenCleanup.appleCleaner.succeed("Finish in background.")
    expect(hiddenCleanup.texts, [], "apple cleanup hidden: nothing typed while hidden")
    expect(hiddenCleanup.dictation.hasHeldDictation, true, "apple cleanup hidden: holds cleaned text")
    hiddenCleanup.dictation.keyboardDidAppear()
    expect(hiddenCleanup.texts, ["Finish in background."], "apple cleanup hidden: delivers on return")

    // 9. Cloud Voice Assistant stays available (including Regenerate) even if Apple Intelligence is unavailable.
    let cloudWithAssistant = """
      {"version":2,"enabled":true,"disabledReason":null,"engine":"cloud","local":null,"userId":"u1",
       "apiBaseUrl":"https://api.openwhispr.com","appVersion":"1.4.2","language":"en",
       "cleanup":{"enabled":false,"language":"en","toneApplies":false},
       "appleCleanup":{"instructions":"Clean up cloud speech.","required":true},
       "dictionary":{"personal":[],"shared":[],"prompt":""},"snippets":[],
       "assistant":{"prompt":{"prefix":"Compose text.","suffix":"","tones":{}}}}
      """
    let cloudAssist = Harness()
    defer { cloudAssist.cleanup() }
    cloudAssist.configJSON = cloudWithAssistant
    cloudAssist.appleCleaner.isAvailable = false
    expect(cloudAssist.dictation.isEligible, false, "cloud apple+assistant: dictation stands down when AI unavailable")
    expect(cloudAssist.dictation.canAssist, true, "cloud apple+assistant: pure-Cloud Voice Assistant stays available")
    expect(cloudAssist.dictation.startAssistant(field: DirectAssistantField(), followUpOf: nil), nil, "cloud apple+assistant: assistant starts")
    cloudAssist.capture.started()
    cloudAssist.feed(cloudAssist.loud(seconds: 1))
    cloudAssist.dictation.confirm()
    cloudAssist.transport.uploads.first?.complete(200, #"{"text":"write hello"}"#)
    expect(cloudAssist.appleCleaner.calls.count, 0, "cloud apple+assistant: assistant instruction skips Apple cleanup")
    expect(cloudAssist.transport.sends.count, 1, "cloud apple+assistant: streams to /api/agent/stream")
    cloudAssist.transport.sends.first?.complete(200, #"{"type":"content","text":"Hello!"}"# + "\n" + #"{"type":"done"}"# + "\n")
    guard let sessionId = cloudAssist.dictation.assistantResult?.sessionId else {
      expect(false, true, "cloud apple+assistant: review card session created")
      return
    }
    expect(cloudAssist.dictation.regenerateAssistant(sessionId: sessionId), nil, "cloud apple+assistant: regenerate succeeds while AI unavailable")
    expect(cloudAssist.transport.sends.count, 2, "cloud apple+assistant: regenerate sends second stream")

    // 10. Held suspended Cloud take still uploads on insertHeld() if Apple Intelligence becomes unavailable, falling back to raw.
    let suspendedCloud = Harness()
    defer { suspendedCloud.cleanup() }
    suspendedCloud.configJSON = cloudRequiredApple
    suspendedCloud.record(seconds: 1)
    suspendedCloud.dictation.keyboardWillDisappear()
    expect(suspendedCloud.dictation.hasHeldDictation, true, "suspended cloud apple: held after disappear")
    suspendedCloud.appleCleaner.isAvailable = false
    suspendedCloud.documentID = UUID()
    suspendedCloud.dictation.keyboardDidAppear()
    expect(suspendedCloud.dictation.hasHeldDictation, true, "suspended cloud apple: still offered on pill")
    suspendedCloud.dictation.insertHeld()
    expect(suspendedCloud.transport.uploads.count, 1, "suspended cloud apple: insertHeld uploads instead of vanishing")
    suspendedCloud.transport.uploads.first?.complete(200, #"{"text":"raw resumed speech"}"#)
    expect(suspendedCloud.appleCleaner.calls.count, 0, "suspended cloud apple: skips unavailable cleaner")
    expect(suspendedCloud.texts, ["raw resumed speech"], "suspended cloud apple: falls back cleanly to raw text")
    expect(suspendedCloud.store.record(jobId: "job-1")?.cleanupApplied, false, "suspended cloud apple: marks cleanupApplied false")
  }
}
