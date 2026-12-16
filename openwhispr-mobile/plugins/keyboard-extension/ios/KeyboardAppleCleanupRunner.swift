import Foundation
#if canImport(FoundationModels)
import FoundationModels
#endif

/// Runs dictation cleanup inside the keyboard extension using Apple Intelligence
/// (`FoundationModels`). Inference runs out-of-process in the iOS system daemon, so it adds no
/// model memory to the keyboard extension's Jetsam footprint.
@available(iOS 26.0, *)
@MainActor
final class KeyboardAppleCleanupRunner: @preconcurrency DirectAppleCleaner {
  private enum CleanupError: Error {
    case unavailable
    case exceedsContextBudget
    case timedOut
  }

  #if canImport(FoundationModels)
  @MainActor
  private final class ActiveCleanup: @preconcurrency DirectCancellable {
    private var settled = false
    private var timeoutWork: DispatchWorkItem?
    private var task: Task<Void, Never>?
    private var completion: ((Result<String, Error>) -> Void)?

    init(
      text: String,
      instructions: String,
      maxResponseTokens: Int,
      timeoutSeconds: TimeInterval,
      completion: @escaping (Result<String, Error>) -> Void
    ) {
      self.completion = completion
      scheduleTimeout(after: timeoutSeconds)

      let userPrompt = DirectAppleCleanup.buildUserPrompt(text)
      self.task = Task {
        do {
          let model = SystemLanguageModel.default
          guard model.isAvailable else { throw CleanupError.unavailable }
          let budget = await KeyboardAppleCleanupRunner.checkModelBudget(
            model: model,
            instructions: instructions,
            rawText: text,
            userPrompt: userPrompt
          )
          guard budget.fits else { throw CleanupError.exceedsContextBudget }
          try Task.checkCancellation()
          if let measuredTokens = budget.measuredRawTokens {
            let measuredTimeout = DirectAppleCleanup.timeoutSeconds(
              estimatedTranscriptTokens: measuredTokens
            )
            if measuredTimeout > timeoutSeconds {
              self.scheduleTimeout(after: measuredTimeout)
            }
          }

          let session = LanguageModelSession(instructions: instructions)
          let response = try await session.respond(
            to: userPrompt,
            options: GenerationOptions(maximumResponseTokens: maxResponseTokens)
          )
          try Task.checkCancellation()
          self.finish(.success(response.content))
        } catch {
          self.finish(.failure(error))
        }
      }
    }

    private func scheduleTimeout(after seconds: TimeInterval) {
      guard !settled else { return }
      timeoutWork?.cancel()
      let work = DispatchWorkItem { [weak self] in
        MainActor.assumeIsolated {
          self?.timedOut()
        }
      }
      timeoutWork = work
      DispatchQueue.main.asyncAfter(deadline: .now() + seconds, execute: work)
    }

    func cancel() {
      guard !settled else { return }
      settled = true
      timeoutWork?.cancel()
      timeoutWork = nil
      task?.cancel()
      task = nil
      completion = nil
    }

    private func timedOut() {
      task?.cancel()
      finish(.failure(CleanupError.timedOut))
    }

    private func finish(_ result: Result<String, Error>) {
      guard !settled else { return }
      settled = true
      timeoutWork?.cancel()
      timeoutWork = nil
      task = nil
      let handler = completion
      completion = nil
      handler?(result)
    }
  }
  #endif

  var isAvailable: Bool {
    #if canImport(FoundationModels)
    return SystemLanguageModel.default.isAvailable
    #else
    return false
    #endif
  }

  func clean(
    text: String,
    instructions: String,
    maxResponseTokens: Int,
    timeoutSeconds: TimeInterval,
    completion: @escaping (Result<String, Error>) -> Void
  ) -> DirectCancellable {
    #if canImport(FoundationModels)
    guard SystemLanguageModel.default.isAvailable else {
      return failAsync(.unavailable, completion: completion)
    }
    return ActiveCleanup(
      text: text,
      instructions: instructions,
      maxResponseTokens: maxResponseTokens,
      timeoutSeconds: timeoutSeconds,
      completion: completion
    )
    #else
    return failAsync(.unavailable, completion: completion)
    #endif
  }

  private func failAsync(
    _ error: CleanupError,
    completion: @escaping (Result<String, Error>) -> Void
  ) -> DirectCancellable {
    var cancelled = false
    DispatchQueue.main.async {
      if !cancelled { completion(.failure(error)) }
    }
    return ClosureCancellable { cancelled = true }
  }

  #if canImport(FoundationModels)
  private static func checkModelBudget(
    model: SystemLanguageModel,
    instructions: String,
    rawText: String,
    userPrompt: String
  ) async -> (fits: Bool, measuredRawTokens: Int?) {
    let contextSize = model.contextSize > 0 ? model.contextSize : DirectAppleCleanup.contextFallbackSize
    if #available(iOS 26.4, *) {
      do {
        let rawTokens = try await model.tokenCount(for: rawText)
        guard rawTokens <= DirectAppleCleanup.maxTranscriptTokens else { return (false, rawTokens) }
        var inputTokens = try await model.tokenCount(for: userPrompt)
        if !instructions.isEmpty {
          inputTokens += try await model.tokenCount(for: instructions)
        }
        return (inputTokens < DirectAppleCleanup.inputTokenBudget(contextSize: contextSize), rawTokens)
      } catch {
        // Fall back to character estimate if token counting fails.
      }
    }
    let fits = DirectAppleCleanup.fitsBudget(
      instructions: instructions,
      rawText: rawText,
      contextSize: contextSize
    )
    return (fits, nil)
  }
  #endif
}
