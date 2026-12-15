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
  }
}
