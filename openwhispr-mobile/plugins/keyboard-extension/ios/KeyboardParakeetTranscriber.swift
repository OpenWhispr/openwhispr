// FluidAudio is linked into the keyboard target only; the Mac Catalyst touch tests compile every
// keyboard source without it.
#if canImport(FluidAudio)
import CoreML
import Darwin
import FluidAudio
import Foundation

/// Parakeet on the Neural Engine inside the keyboard's own process, reading the model the app
/// downloaded into the App Group. The approach follows Hex (github.com/anomalyco/hex, MIT).
///
/// Never touches the network or the model files: it loads each Core ML bundle with
/// `MLModel(contentsOf:configuration:)` and hands them to `AsrManager.loadModels(_:)`, which
/// only stores them. FluidAudio's own loaders (`AsrModels.load`, `downloadAndLoad`, via
/// `DownloadUtils.loadModels`) download a missing model and delete and re-download a folder
/// they fail to load, so none of them is called here.
///
/// The take's audio and text stay on the device, and the text is never logged.
@available(iOS 26.0, *)
@MainActor
final class KeyboardParakeetTranscriber: @preconcurrency DirectLocalTranscriber {
  nonisolated private static let megabyte = 1024 * 1024
  /// The neural ledger rose ~468 MB for v2 in the spike; a model left on the CPU raises it by
  /// nothing.
  private static let neuralRiseThreshold = 100 * megabyte
  /// Below iOS 27 the ledger doesn't count the Neural Engine's memory, so Core ML's plan for
  /// the encoder decides instead.
  private static let neuralShareThreshold = 0.5

  private(set) var readyModel: DirectLocalModel? {
    didSet {
      guard readyModel != oldValue else { return }
      notifyReadyChange()
    }
  }
  /// One line per load and per transcription: timings and MB only.
  var log: ((String) -> Void)?
  /// `readyModel` changed: the keyboard attaches its microphone page and redraws the pill.
  var onReadyChange: (() -> Void)?

  private let speechModels: URL?
  private var manager: AsrManager?
  private var loading: DirectLocalModel?
  /// Bumped by every release, so a load that finishes after one is dropped.
  private var generation = 0
  /// Models that loaded off the Neural Engine: not retried in this process.
  private var offNeuralEngine: Set<DirectLocalModel> = []
  private var residency = ParakeetResidency()
  private var lastRefusalKey: String?
  private var loadRetry = ParakeetLoadRetry()
  private var readyWaiters = ParakeetReadyWaiters()

  /// `appGroupContainer` is nil without an App Group, and then nothing ever loads.
  init(appGroupContainer: URL?) {
    speechModels = appGroupContainer?.appendingPathComponent(
      "Library/Application Support/SpeechModels", isDirectory: true
    )
  }

  // MARK: - DirectLocalTranscriber

  func canLoad(_ model: DirectLocalModel) -> Bool {
    if readyModel == model || loading == model { return true }
    guard loading == nil, !residency.isTranscribing else { return false }
    return loadPreflight(for: model, recordRefusal: false) != nil
  }

  func waitUntilReady(_ model: DirectLocalModel, completion: @escaping (Bool) -> Void) -> DirectCancellable {
    if readyModel == model {
      var cancelled = false
      DispatchQueue.main.async {
        if !cancelled { completion(true) }
      }
      return ClosureCancellable { cancelled = true }
    }
    if loading != model {
      _ = prepare(model)
    }
    guard loading == model else {
      var cancelled = false
      DispatchQueue.main.async {
        if !cancelled { completion(false) }
      }
      return ClosureCancellable { cancelled = true }
    }
    var cancelled = false
    let id = readyWaiters.add(model: model, generation: generation) { ready in
      if !cancelled { completion(ready) }
    }
    return ClosureCancellable { [weak self] in
      cancelled = true
      self?.readyWaiters.remove(id)
    }
  }

  private func loadPreflight(
    for model: DirectLocalModel,
    recordRefusal: Bool
  ) -> (directory: URL, before: (footprint: Int, available: Int, neural: Int))? {
    func fail(_ key: String, _ reason: String? = nil) -> (directory: URL, before: (footprint: Int, available: Int, neural: Int))? {
      if recordRefusal { refuse(model, key: key, reason: reason ?? key) }
      return nil
    }
    guard let directory = speechModels?.appendingPathComponent(model.folderName, isDirectory: true) else {
      return fail("no App Group")
    }
    guard !offNeuralEngine.contains(model) else { return fail("not on the Neural Engine") }
    guard Self.hasNeuralEngine else { return fail("no Neural Engine") }
    guard Self.modelFilesPresent(in: directory, model: model) else { return fail("model not on the device") }
    guard residency.mayLoad(now: Self.uptime) else { return fail("cooling down after a memory warning") }
    guard loadRetry.mayLoad(model, now: Self.uptime) else { return fail("waiting to retry a failed load") }
    let before = Self.memory()
    // A model still loaded is checked for full headroom once it's gone (below): counting its
    // footprint here would refuse a swap the keyboard has room for, though a limit below the
    // minimum can never fit regardless.
    if manager == nil {
      guard KeyboardParakeetBudget.allowsLoad(footprint: before.footprint, available: before.available) else {
        return fail(
          "no room",
          String(format: "no room (limit %.0f MB, available %.0f MB)",
                 Self.mb(before.footprint + before.available), Self.mb(before.available))
        )
      }
    } else if before.available != 0,
      before.footprint + before.available < KeyboardParakeetBudget.minimumLimit
    {
      return fail(
        "no room",
        String(format: "no room (limit %.0f MB, available %.0f MB)",
               Self.mb(before.footprint + before.available), Self.mb(before.available))
      )
    }
    return (directory, before)
  }

  /// Called on every eligibility read while idle and the model isn't ready, so it returns at once
  /// while a load is under way, and a refusal costs a few `fileExists` and one memory read.
  @discardableResult
  func prepare(_ model: DirectLocalModel) -> Bool {
    if readyModel == model || loading == model { return true }
    guard loading == nil else { return false }
    // A running transcription holds the loaded model; swapping it now could leave the take
    // without one. The next eligibility read asks again.
    guard !residency.isTranscribing else { return false }
    guard let preflight = loadPreflight(for: model, recordRefusal: true) else { return false }
    let directory = preflight.directory
    let before = preflight.before

    lastRefusalKey = nil
    let replaced = detachModel()
    loading = model
    let loadGeneration = generation
    let started = Self.uptime
    Task { [weak self] in
      let outcome: Result<(AsrManager, onNeuralEngine: Bool, detail: String), Error>
      do {
        // Measured once the replaced model is gone, or a swap would count the old model's Neural
        // Engine memory against the new one and read a model on the Neural Engine as off it.
        var baseline = before
        if let replaced {
          await replaced.cleanup()
          baseline = Self.memory()
          guard KeyboardParakeetBudget.allowsLoad(footprint: baseline.footprint, available: baseline.available) else {
            throw TranscriberError.noRoom
          }
        }
        let models = try await Task.detached(priority: .userInitiated) {
          try Self.loadModels(from: directory, model: model)
        }.value
        // Ribbon 1 loads as v3 with a longer vocabulary, so its blank ID follows the vocabulary.
        let blankId =
          model == .ribbon1 ? (models.vocabulary.keys.max() ?? -1) + 1 : models.version.blankId
        let asr = AsrManager(
          config: ASRConfig(tdtConfig: TdtConfig(blankId: blankId), parallelChunkConcurrency: 1)
        )
        try await asr.loadModels(models)
        let rise = Self.memory().neural - baseline.neural
        if rise >= Self.neuralRiseThreshold {
          outcome = .success((asr, true, String(format: "neural +%.0f MB", Self.mb(rise))))
        } else {
          let share = await Task.detached(priority: .userInitiated) {
            await Self.encoderNeuralShare(in: directory, model: model)
          }.value
          // A plan that can't be read says nothing about where the model runs: treat it as a
          // failed load (retried later), never as proof that the model is off the Neural Engine.
          guard let share else {
            await asr.cleanup()
            throw TranscriberError.computePlanUnreadable
          }
          outcome = .success((asr, share >= Self.neuralShareThreshold,
                              String(format: "neural +%.0f MB, encoder plan %.0f%% Neural Engine", Self.mb(rise), share * 100)))
        }
      } catch {
        outcome = .failure(error)
      }
      self?.loadFinished(model, generation: loadGeneration, started: started, outcome: outcome)
    }
    return true
  }

  func transcribe(
    wavURL: URL, languageHint: String?, completion: @escaping (Result<String, Error>) -> Void
  ) -> DirectCancellable {
    let memory = Self.memory()
    guard let manager, let model = readyModel else {
      return Self.failLater(.notReady, completion)
    }
    guard KeyboardParakeetBudget.allowsTranscription(footprint: memory.footprint, available: memory.available) else {
      log?(String(format: "transcription refused: available %.0f MB", Self.mb(memory.available)))
      return Self.failLater(.noRoom, completion)
    }
    // v2 and the 110M are English only and take no hint; v3 and Ribbon 1 use it to keep tokens in the language's script.
    let supportsLanguageHint = model == .parakeetV3 || model == .ribbon1
    let language = supportsLanguageHint ? DirectLocalLanguage.code(from: languageHint).flatMap { Language(rawValue: $0) } : nil
    // The decoder state's shape follows the model: two LSTM layers, one for the 110M.
    let decoderLayers = Self.fileNames(for: model).version.decoderLayers
    residency.transcriptionStarted()
    let started = Self.uptime
    let task = Task { [weak self] in
      let result: Result<String, Error>
      do {
        var decoderState = TdtDecoderState.make(decoderLayers: decoderLayers)
        let asr = try await manager.transcribe(wavURL, decoderState: &decoderState, language: language)
        let text = asr.text.trimmingCharacters(in: .whitespacesAndNewlines)
        // The meter already caught silence, so no words is a failure, not an empty insert.
        result = text.isEmpty ? .failure(TranscriberError.emptyText) : .success(text)
      } catch {
        result = .failure(error)
      }
      self?.transcriptionFinished(started: started, footprintBefore: memory.footprint, result: result)
      completion(result)
    }
    return TaskCancellable(task: task)
  }

  /// The snapshot stopped naming a Local model: let go of the loaded one, or of a load under way.
  func release() {
    guard manager != nil || loading != nil, !residency.isTranscribing else { return }
    log?("released: no Local snapshot names it")
    releaseModel()
  }

  // MARK: - Memory

  /// A memory warning: the model goes now, or when the running transcription ends. A take
  /// being recorded loses it too, and then fails at stop with Try again, which keeps its audio.
  func releaseWhenIdle() {
    guard residency.memoryWarning(now: Self.uptime) else {
      log?("memory warning: release after the running transcription")
      return
    }
    log?("memory warning: released")
    releaseModel()
  }

  /// Bytes: the process footprint, what's left before the keyboard's limit (0 on the
  /// simulator), and the Neural Engine memory charged outside the footprint.
  nonisolated static func memory() -> (footprint: Int, available: Int, neural: Int) {
    var info = task_vm_info_data_t()
    var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
    let status = withUnsafeMutablePointer(to: &info) {
      $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
        task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count)
      }
    }
    let available = os_proc_available_memory()
    guard status == KERN_SUCCESS else { return (0, available, 0) }
    return (
      Int(info.phys_footprint),
      available,
      Int(info.ledger_tag_neural_nofootprint + info.ledger_tag_neural_nofootprint_compressed)
    )
  }

  // MARK: - Private

  private enum TranscriberError: Error {
    case notReady
    case noRoom
    case emptyText
    case computePlanUnreadable
  }

  private func loadFinished(
    _ model: DirectLocalModel,
    generation loadGeneration: Int,
    started: TimeInterval,
    outcome: Result<(AsrManager, onNeuralEngine: Bool, detail: String), Error>
  ) {
    let seconds = Self.uptime - started
    let memory = Self.memory()
    let footprint = Self.mb(memory.footprint)
    guard loadGeneration == generation else {
      // Released while loading (a memory warning): dropping the result frees it.
      // detachModel() already bumped generation and failed waiters for that generation.
      log?(String(format: "load %@ dropped after release (%.1f s)", model.rawValue, seconds))
      if case let .success((asr, _, _)) = outcome { Task { await asr.cleanup() } }
      return
    }
    loading = nil
    switch outcome {
    case let .success((asr, onNeuralEngine, detail)):
      guard onNeuralEngine else {
        offNeuralEngine.insert(model)
        Task { await asr.cleanup() }
        log?(String(format: "load %@ off the Neural Engine, released (%.1f s, %@)", model.rawValue, seconds, detail))
        resolveWaiters(for: model, generation: loadGeneration, ready: false)
        notifyReadyChange()
        return
      }
      manager = asr
      readyModel = model
      loadRetry.loaded()
      log?(String(format: "load %@ ready in %.1f s; footprint %.1f MB; %@", model.rawValue, seconds, footprint, detail))
      resolveWaiters(for: model, generation: loadGeneration, ready: true)
    case let .failure(error):
      loadRetry.failed(model, now: Self.uptime)
      log?(String(format: "load %@ failed in %.1f s: %@", model.rawValue, seconds, String(describing: type(of: error))))
      resolveWaiters(for: model, generation: loadGeneration, ready: false)
      notifyReadyChange()
    }
  }

  private func transcriptionFinished(started: TimeInterval, footprintBefore: Int, result: Result<String, Error>) {
    let outcome: String
    switch result {
    case .success: outcome = "ok"
    case let .failure(error): outcome = "failed (\(type(of: error)))"
    }
    log?(String(format: "transcription %@ in %.2f s; footprint %.1f → %.1f MB",
                outcome, Self.uptime - started, Self.mb(footprintBefore), Self.mb(Self.memory().footprint)))
    if residency.transcriptionEnded() {
      log?("released after the transcription")
      releaseModel()
    }
  }

  /// Only called while no transcription runs (`ParakeetResidency` sees to it). Returns the
  /// released manager, for the caller to clean up.
  private func detachModel() -> AsrManager? {
    let wasLoading = loading != nil
    let hadReadyModel = readyModel != nil
    let old = manager
    manager = nil
    generation += 1
    loading = nil
    readyModel = nil
    failAllWaiters()
    if wasLoading && !hadReadyModel {
      notifyReadyChange()
    }
    return old
  }

  private func notifyReadyChange() {
    // Deferred: a release happens inside prepare(), which an eligibility read (a pill
    // refresh) calls, and the listener refreshes the pill.
    DispatchQueue.main.async { [weak self] in self?.onReadyChange?() }
  }

  private func resolveWaiters(for model: DirectLocalModel, generation loadGeneration: Int, ready: Bool) {
    for completion in readyWaiters.take(model: model, generation: loadGeneration) {
      completion(ready)
    }
  }

  private func failAllWaiters() {
    let pending = readyWaiters.takeAll()
    guard !pending.isEmpty else { return }
    DispatchQueue.main.async {
      for completion in pending {
        completion(false)
      }
    }
  }

  private func releaseModel() {
    if let old = detachModel() { Task { await old.cleanup() } }
  }

  private func refuse(_ model: DirectLocalModel, key: String, reason: String) {
    // prepare runs on every eligibility read: log a reason category once, not on every MB fluctuation.
    let refusalKey = "\(model.rawValue):\(key)"
    guard refusalKey != lastRefusalKey else { return }
    lastRefusalKey = refusalKey
    log?("load \(model.rawValue) refused: \(reason)")
  }

  private static func failLater(
    _ error: TranscriberError, _ completion: @escaping (Result<String, Error>) -> Void
  ) -> DirectCancellable {
    // Never call back before the caller has stored the returned cancellable.
    DispatchQueue.main.async { completion(.failure(error)) }
    return TaskCancellable(task: nil)
  }

  private static let hasNeuralEngine = MLModel.availableComputeDevices.contains {
    if case .neuralEngine = $0 { return true }
    return false
  }

  /// The 110M model has no separate encoder: Preprocessor.mlmodelc holds it, so that bundle stands
  /// in as the encoder for the presence check and the Neural Engine plan.
  nonisolated private static func fileNames(for model: DirectLocalModel) -> (encoder: String, joint: String, version: AsrModelVersion) {
    switch model {
    case .ribbon1: return (ModelNames.ASR.encoderFile, ModelNames.ASR.jointV3File, .v3)
    case .parakeetV2: return (ModelNames.ASR.encoderFile, ModelNames.ASR.jointFile, .v2)
    // The app downloads v3's int8 encoder (ParakeetASRModule's encoderPrecision).
    case .parakeetV3: return (ParakeetEncoderPrecision.int8.encoderFileName, ModelNames.ASR.jointV3File, .v3)
    case .parakeet110m: return (ModelNames.ASR.preprocessorFile, ModelNames.ASR.jointFile, .tdtCtc110m)
    }
  }

  /// Read-only presence check (`fileExists` only: FluidAudio's own check now reads every bundle,
  /// too slow for each eligibility read). The app swaps a model in by deleting the folder and
  /// renaming a complete staging folder into place, so files that are present are never
  /// half-written.
  private static func modelFilesPresent(in directory: URL, model: DirectLocalModel) -> Bool {
    let names = fileNames(for: model)
    let required = [
      ModelNames.ASR.preprocessorFile,
      names.encoder,
      ModelNames.ASR.decoderFile,
      names.joint,
      ModelNames.ASR.vocabularyFile,
    ]
    return required.allSatisfy {
      FileManager.default.fileExists(atPath: directory.appendingPathComponent($0).path)
    }
  }

  nonisolated private static func loadModels(from directory: URL, model: DirectLocalModel) throws -> AsrModels {
    let names = fileNames(for: model)
    func load(_ name: String, _ units: MLComputeUnits) throws -> MLModel {
      let configuration = AsrModels.defaultConfiguration()
      configuration.computeUnits = units
      return try MLModel(contentsOf: directory.appendingPathComponent(name), configuration: configuration)
    }
    // Never the GPU: a keyboard may only use it in the background role.
    // A fused preprocessor carries the encoder, so it goes on the Neural Engine and stands alone.
    let fused = names.version.hasFusedEncoder
    let preprocessor = try load(ModelNames.ASR.preprocessorFile, fused ? .cpuAndNeuralEngine : .cpuOnly)
    let encoder = fused ? nil : try load(names.encoder, .cpuAndNeuralEngine)
    let decoder = try load(ModelNames.ASR.decoderFile, .cpuAndNeuralEngine)
    let joint = try load(names.joint, .cpuAndNeuralEngine)
    return AsrModels(
      encoder: encoder, preprocessor: preprocessor, decoder: decoder, joint: joint,
      configuration: AsrModels.defaultConfiguration(),
      vocabulary: try loadVocabulary(directory.appendingPathComponent(ModelNames.ASR.vocabularyFile)),
      version: names.version
    )
  }

  /// The vocabularies map token id strings to tokens.
  nonisolated private static func loadVocabulary(_ url: URL) throws -> [Int: String] {
    guard let entries = try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: String] else {
      throw CocoaError(.fileReadCorruptFile)
    }
    var vocabulary: [Int: String] = [:]
    for (key, token) in entries {
      if let id = Int(key) { vocabulary[id] = token }
    }
    return vocabulary
  }

  /// The share of the encoder's estimated cost Core ML plans on the Neural Engine; nil when the
  /// plan can't be read or carries no costs.
  nonisolated private static func encoderNeuralShare(in directory: URL, model: DirectLocalModel) async -> Double? {
    let configuration = AsrModels.defaultConfiguration()
    configuration.computeUnits = .cpuAndNeuralEngine
    let encoder = directory.appendingPathComponent(fileNames(for: model).encoder)
    guard let plan = try? await MLComputePlan.load(contentsOf: encoder, configuration: configuration),
      case let .program(program) = plan.modelStructure
    else { return nil }
    var neural = 0.0
    var total = 0.0
    func visit(_ block: MLModelStructure.Program.Block) {
      for operation in block.operations {
        let weight = plan.estimatedCost(of: operation)?.weight ?? 0
        total += weight
        if case .neuralEngine = plan.deviceUsage(for: operation)?.preferred { neural += weight }
        operation.blocks.forEach(visit)
      }
    }
    program.functions.values.forEach { visit($0.block) }
    return total > 0 ? neural / total : nil
  }

  nonisolated private static var uptime: TimeInterval { ProcessInfo.processInfo.systemUptime }

  nonisolated private static func mb(_ bytes: Int) -> Double { Double(bytes) / Double(megabyte) }
}

private struct TaskCancellable: DirectCancellable {
  let task: Task<Void, Never>?
  func cancel() { task?.cancel() }
}
#elseif OPENWHISPR_KEYBOARD_EXTENSION
// The keyboard target sets OPENWHISPR_KEYBOARD_EXTENSION (withKeyboardExtension.js), and the
// swiftc test harnesses don't. Without this, a keyboard built with FluidAudio unlinked would
// still succeed, with no transcriber, and every Local snapshot would hand off forever.
#error("FluidAudio must be linked into the keyboard target")
#endif
