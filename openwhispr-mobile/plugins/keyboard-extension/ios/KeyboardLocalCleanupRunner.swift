#if OPENWHISPR_KEYBOARD_EXTENSION
import Darwin
import Foundation

/// Runs OpenWhispr Text Edit GGUF models directly inside the keyboard extension process using
/// CPU-only mmap + disabled extra buffer types (no Metal GPU, no CPU_REPACK dirty weight copies).
///
/// Reads downloaded GGUFs from `<AppGroup>/Library/Application Support/CleanupModels/`, enforces
/// `os_proc_available_memory()` headroom before loading/running (releasing Ribbon 1 first if
/// needed), logs timings and memory (never transcript text) to `DirectLocalModelLog`, and falls
/// back cleanly to raw text on any failure so dictation never hands over to the app.
@available(iOS 26.0, *)
@MainActor
final class KeyboardLocalCleanupRunner: @preconcurrency DirectLocalCleaner {
  private static let idleUnloadSeconds: TimeInterval = 60
  nonisolated private static let megabyte = 1024 * 1024

  var log: ((String) -> Void)?

  private let cleanupModelsDir: URL?
  private var loadedModel: DirectLocalCleanupModel?
  private var context: OWKeyboardLlamaContext?
  private var residency = CleanupResidency()
  private var idleWorkItem: DispatchWorkItem?
  private var activeContext: OWKeyboardLlamaContext?

  init(appGroupContainer: URL?) {
    cleanupModelsDir = appGroupContainer?.appendingPathComponent(
      "Library/Application Support/CleanupModels", isDirectory: true
    )
  }

  func clean(
    rawText: String,
    spec: DirectLocalCleanupSpec,
    releaseSpeechModel: @escaping () -> Void,
    completion: @escaping (Result<String, Error>) -> Void
  ) -> DirectCancellable {
    guard OWKeyboardLlamaContext.isAvailable() else {
      log?("cleanup skip \(spec.model.rawValue): rnllama unavailable")
      return Self.failLater(.unavailable, completion)
    }
    guard let modelURL = verifiedModelURL(for: spec.model) else {
      log?("cleanup skip \(spec.model.rawValue): model file missing in App Group")
      return Self.failLater(.modelMissing, completion)
    }
    guard residency.mayLoad(now: Self.uptime) else {
      log?("cleanup skip \(spec.model.rawValue): cooling down after memory warning")
      return Self.failLater(.memoryCooldown, completion)
    }

    cancelIdleUnload()
    residency.runStarted()
    let started = Self.uptime
    let timeout = DirectLocalCleanupText.timeoutSeconds(for: rawText)
    let cancelBox = CancelBox()

    let task = Task { [weak self] in
      guard let self else { return }
      var releasedSpeech = false
      let outcome: Result<String, Error>
      do {
        let ctx = try await self.ensureLoaded(
          model: spec.model,
          modelURL: modelURL,
          releaseSpeechModel: {
            releasedSpeech = true
            releaseSpeechModel()
          },
          cancelBox: cancelBox
        )
        if cancelBox.isCancelled {
          throw CleanupError.cancelled
        }

        let memBeforeRun = Self.memory()
        guard KeyboardCleanupBudget.allowsInference(footprint: memBeforeRun.footprint, available: memBeforeRun.available) else {
          self.log?(String(
            format: "cleanup skip %@: low headroom before infer (footprint %.0f MB, avail %.0f MB)",
            spec.model.rawValue, Self.mb(memBeforeRun.footprint), Self.mb(memBeforeRun.available)
          ))
          throw CleanupError.noRoom
        }

        self.activeContext = ctx
        let timeoutWork = DispatchWorkItem { [weak ctx] in
          cancelBox.markTimedOut()
          ctx?.stopCompletion()
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + timeout, execute: timeoutWork)
        defer {
          timeoutWork.cancel()
          self.activeContext = nil
        }

        let cleaned = try await Self.runChunkedCleanup(
          ctx: ctx,
          rawText: rawText,
          spec: spec,
          cancelBox: cancelBox
        )
        let memAfter = Self.memory()
        let elapsed = max(0.001, Self.uptime - started)
        let tps = cleaned.predictedTokens > 0 ? Double(cleaned.predictedTokens) / elapsed : 0
        self.log?(String(
          format: "cleanup %@ ok in %.2fs (%d prompt, %d pred, %.1f tok/s, footprint %.0f MB, avail %.0f MB)",
          spec.model.rawValue, elapsed, cleaned.promptTokens, cleaned.predictedTokens, tps,
          Self.mb(memAfter.footprint), Self.mb(memAfter.available)
        ))
        outcome = .success(cleaned.text)
      } catch {
        let memErr = Self.memory()
        self.log?(String(
          format: "cleanup %@ failed in %.2fs (%@, footprint %.0f MB, avail %.0f MB)",
          spec.model.rawValue, Self.uptime - started, String(describing: error),
          Self.mb(memErr.footprint), Self.mb(memErr.available)
        ))
        outcome = .failure(error)
      }

      self.finishRun(releaseImmediately: releasedSpeech)
      if !cancelBox.isCancelled {
        completion(outcome)
      }
    }

    return RunnerCancellable(task: task, cancelBox: cancelBox) { [weak self] in
      self?.activeContext?.stopCompletion()
    }
  }

  func release() {
    cancelIdleUnload()
    guard !residency.isRunning else { return }
    releaseLoadedContext(reason: "snapshot no longer names local cleanup")
  }

  func releaseWhenIdle() {
    cancelIdleUnload()
    guard residency.memoryWarning(now: Self.uptime) else {
      log?("cleanup memory warning: release after active run")
      return
    }
    releaseLoadedContext(reason: "memory warning")
  }

  // MARK: - Private

  private func ensureLoaded(
    model: DirectLocalCleanupModel,
    modelURL: URL,
    releaseSpeechModel: @escaping () -> Void,
    cancelBox: CancelBox
  ) async throws -> OWKeyboardLlamaContext {
    if let existing = context, loadedModel == model {
      return existing
    }

    if context != nil {
      releaseLoadedContext(reason: "switching model")
    }

    var mem = Self.memory()
    if !KeyboardCleanupBudget.allowsLoad(footprint: mem.footprint, available: mem.available) {
      log?(String(
        format: "cleanup %@ releasing speech model for headroom (footprint %.0f MB, avail %.0f MB)",
        model.rawValue, Self.mb(mem.footprint), Self.mb(mem.available)
      ))
      releaseSpeechModel()
      // Give FluidAudio's async cleanup up to 300ms to drop CoreML buffers before re-sampling.
      for _ in 0..<6 {
        try? await Task.sleep(nanoseconds: 50_000_000)
        if cancelBox.isCancelled { throw CleanupError.cancelled }
        mem = Self.memory()
        if KeyboardCleanupBudget.allowsLoad(footprint: mem.footprint, available: mem.available) {
          break
        }
      }
      guard KeyboardCleanupBudget.allowsLoadAfterRelease(footprint: mem.footprint, available: mem.available) else {
        log?(String(
          format: "cleanup %@ refused: no room after speech release (limit %.0f MB, avail %.0f MB)",
          model.rawValue, Self.mb(mem.footprint + mem.available), Self.mb(mem.available)
        ))
        throw CleanupError.noRoom
      }
    }

    let loadStarted = Self.uptime
    let path = modelURL.path
    let loaded = try await Task.detached(priority: .userInitiated) {
      try OWKeyboardLlamaContext(
        modelPath: path,
        contextSize: DirectLocalCleanupText.contextSize,
        batchSize: DirectLocalCleanupText.batchSize,
        threads: 0
      )
    }.value

    if cancelBox.isCancelled {
      loaded.invalidate()
      throw CleanupError.cancelled
    }

    let afterLoad = Self.memory()
    let delta = afterLoad.footprint - mem.footprint
    log?(String(
      format: "cleanup load %@ ready in %.2fs (footprint %.0f MB, delta %+.0f MB, avail %.0f MB)",
      model.rawValue, Self.uptime - loadStarted,
      Self.mb(afterLoad.footprint), Self.mb(delta), Self.mb(afterLoad.available)
    ))
    context = loaded
    loadedModel = model
    return loaded
  }

  private nonisolated static func runChunkedCleanup(
    ctx: OWKeyboardLlamaContext,
    rawText: String,
    spec: DirectLocalCleanupSpec,
    cancelBox: CancelBox
  ) async throws -> (text: String, promptTokens: Int, predictedTokens: Int) {
    let maxChars = DirectLocalCleanupText.maxChunkChars(text: rawText, systemPrompt: spec.systemPrompt)
    let chunks = DirectLocalCleanupText.splitChunks(rawText, maxChars: maxChars)
    guard !chunks.isEmpty else { return ("", 0, 0) }

    return try await Task.detached(priority: .userInitiated) {
      var cleanedParts: [String] = []
      var totalPrompt = 0
      var totalPredicted = 0

      for part in chunks {
        if cancelBox.isCancelled { throw CleanupError.cancelled }
        if cancelBox.isTimedOut { throw CleanupError.timedOut }

        let userPrompt = spec.userPrompt(for: part)
        let maxTokens = DirectLocalCleanupText.calculateMaxTokens(for: part)
        let result: OWKeyboardLlamaCompletionResult
        do {
          result = try ctx.complete(
            withSystemPrompt: spec.systemPrompt,
            userPrompt: userPrompt,
            maxTokens: maxTokens
          )
        } catch {
          if cancelBox.isTimedOut { throw CleanupError.timedOut }
          if cancelBox.isCancelled { throw CleanupError.cancelled }
          throw error
        }

        if cancelBox.isTimedOut { throw CleanupError.timedOut }
        if result.interrupted || cancelBox.isCancelled { throw CleanupError.cancelled }
        if result.truncated { throw CleanupError.outputTruncated }

        totalPrompt += result.promptTokens
        totalPredicted += result.predictedTokens

        let stripped = DirectLocalCleanupText.stripThinkingTags(result.text)
        if spec.isDefaultProfile {
          guard let valid = DirectLocalCleanupText.validatedOutput(rawText: part, output: stripped) else {
            throw CleanupError.invalidOutput
          }
          if !valid.isEmpty {
            cleanedParts.append(valid)
          } else if chunks.count > 1 && DirectLocalCleanupText.hasSpokenContent(part) {
            cleanedParts.append(part.trimmingCharacters(in: .whitespacesAndNewlines))
          }
        } else if !stripped.isEmpty {
          cleanedParts.append(stripped)
        }
      }

      let joined = DirectLocalCleanupText.joinChunks(cleanedParts)
      if spec.isDefaultProfile && !joined.isEmpty {
        guard let valid = DirectLocalCleanupText.validatedOutput(rawText: rawText, output: joined) else {
          throw CleanupError.invalidOutput
        }
        return (valid, totalPrompt, totalPredicted)
      }
      return (joined, totalPrompt, totalPredicted)
    }.value
  }

  private func finishRun(releaseImmediately: Bool) {
    if residency.runEnded() {
      releaseLoadedContext(reason: "deferred memory warning")
    } else if releaseImmediately {
      releaseLoadedContext(reason: "released speech model for headroom")
    } else if context != nil {
      scheduleIdleUnload()
    }
  }

  private func scheduleIdleUnload() {
    cancelIdleUnload()
    let item = DispatchWorkItem { [weak self] in
      guard let self, !self.residency.isRunning else { return }
      self.releaseLoadedContext(reason: "idle timeout")
    }
    idleWorkItem = item
    DispatchQueue.main.asyncAfter(deadline: .now() + Self.idleUnloadSeconds, execute: item)
  }

  private func cancelIdleUnload() {
    idleWorkItem?.cancel()
    idleWorkItem = nil
  }

  private func releaseLoadedContext(reason: String) {
    guard let existing = context else { return }
    let modelName = loadedModel?.rawValue ?? "unknown"
    context = nil
    loadedModel = nil
    existing.invalidate()
    let mem = Self.memory()
    log?(String(
      format: "cleanup released %@ (%@, footprint %.0f MB, avail %.0f MB)",
      modelName, reason, Self.mb(mem.footprint), Self.mb(mem.available)
    ))
  }

  private func verifiedModelURL(for model: DirectLocalCleanupModel) -> URL? {
    guard let url = cleanupModelsDir?.appendingPathComponent(model.fileName) else { return nil }
    guard let attrs = try? FileManager.default.attributesOfItem(atPath: url.path),
      let size = attrs[.size] as? NSNumber,
      size.int64Value == model.sizeBytes
    else { return nil }
    return url
  }

  private nonisolated static func memory() -> (footprint: Int, available: Int) {
    var info = task_vm_info_data_t()
    var count = mach_msg_type_number_t(MemoryLayout<task_vm_info_data_t>.size / MemoryLayout<natural_t>.size)
    let status = withUnsafeMutablePointer(to: &info) {
      $0.withMemoryRebound(to: integer_t.self, capacity: Int(count)) {
        task_info(mach_task_self_, task_flavor_t(TASK_VM_INFO), $0, &count)
      }
    }
    let footprint = status == KERN_SUCCESS ? Int(info.phys_footprint) : 0
    return (footprint, Int(os_proc_available_memory()))
  }

  private nonisolated static func mb(_ bytes: Int) -> Double {
    Double(bytes) / Double(megabyte)
  }

  private nonisolated static var uptime: TimeInterval {
    ProcessInfo.processInfo.systemUptime
  }

  private static func failLater(
    _ error: CleanupError,
    _ completion: @escaping (Result<String, Error>) -> Void
  ) -> DirectCancellable {
    var cancelled = false
    DispatchQueue.main.async {
      if !cancelled { completion(.failure(error)) }
    }
    return ClosureCancellable { cancelled = true }
  }

  private enum CleanupError: Error, CustomStringConvertible {
    case unavailable
    case modelMissing
    case memoryCooldown
    case noRoom
    case loadFailed
    case inferenceFailed
    case outputTruncated
    case invalidOutput
    case timedOut
    case cancelled

    var description: String {
      switch self {
      case .unavailable: return "unavailable"
      case .modelMissing: return "modelMissing"
      case .memoryCooldown: return "memoryCooldown"
      case .noRoom: return "noRoom"
      case .loadFailed: return "loadFailed"
      case .inferenceFailed: return "inferenceFailed"
      case .outputTruncated: return "outputTruncated"
      case .invalidOutput: return "invalidOutput"
      case .timedOut: return "timedOut"
      case .cancelled: return "cancelled"
      }
    }
  }
}

private final class CancelBox: @unchecked Sendable {
  private let lock = NSLock()
  private var cancelled = false
  private var timedOut = false

  var isCancelled: Bool {
    lock.lock(); defer { lock.unlock() }
    return cancelled
  }

  var isTimedOut: Bool {
    lock.lock(); defer { lock.unlock() }
    return timedOut
  }

  func markCancelled() {
    lock.lock(); defer { lock.unlock() }
    cancelled = true
  }

  func markTimedOut() {
    lock.lock(); defer { lock.unlock() }
    timedOut = true
  }
}

private struct RunnerCancellable: DirectCancellable {
  let task: Task<Void, Never>
  let cancelBox: CancelBox
  let onCancel: () -> Void

  func cancel() {
    cancelBox.markCancelled()
    onCancel()
    task.cancel()
  }
}

private struct ClosureCancellable: DirectCancellable {
  let onCancel: () -> Void
  func cancel() { onCancel() }
}
#endif
