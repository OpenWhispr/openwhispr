import Foundation

/// On-device Apple Intelligence (`FoundationModels`) cleanup runner for the keyboard extension.
/// `KeyboardAppleCleanupRunner` in production; a fake in tests. Every call happens on the main
/// thread and completions come back on it.
protocol DirectAppleCleaner: AnyObject {
  /// Synchronous availability check (`SystemLanguageModel.default.isAvailable`).
  var isAvailable: Bool { get }
  func clean(
    text: String,
    instructions: String,
    maxResponseTokens: Int,
    timeoutSeconds: TimeInterval,
    completion: @escaping (Result<String, Error>) -> Void
  ) -> DirectCancellable
}

/// Pure prompt, budget, timeout, and output-validation helpers for Apple Intelligence cleanup
/// inside the keyboard extension. Mirrors `src/lib/localReasoning.ts`, `src/lib/cleanupTranscript.ts`,
/// `src/lib/cleanupOutput.ts`, and `src/services/reasoning/buildProviderPrompt.ts`.
enum DirectAppleCleanup {
  static let contextFallbackSize = 4096
  static let maxOutputTokens = 900
  static let contextSafetyTokens = 300
  /// Cleanup writes back about as many tokens as it reads; keep a 20% margin for punctuation and
  /// capitalization so Apple Intelligence does not truncate at `maxOutputTokens`.
  static let maxTranscriptTokens = Int(Double(maxOutputTokens) * 0.8)  // 720
  static let tokenCharRatio = 3.5

  static let minTimeoutSeconds: TimeInterval = 12
  static let startupSeconds: TimeInterval = 5
  static let tokensPerSecond = 25.0

  private static let minWordsForRunawayCheck = 8
  private static let runawayWordRatio = 1.5
  private static let minSpokenWordsForEmptyCheck = 4
  private static let minHalfLengthForDuplicationCheck = 6
  private static let fillerWords: Set<String> = [
    "um", "uh", "er", "erm", "ah", "hmm", "mm", "mhm",
    "like", "so", "yeah", "okay", "ok", "well", "right",
  ]
  private static let cleanupLabels: Set<String> = [
    "cleaned transcript:",
    "**cleaned transcript:**",
    "**cleaned transcript**:",
  ]
  private static let closedThinkRegex = try? NSRegularExpression(pattern: #"(?i)<think>(?:(?!<think>)[\s\S])*?</think>"#)
  private static let unclosedThinkRegex = try? NSRegularExpression(pattern: #"(?i)<think>[\s\S]*$"#)
  private static let orphanThinkRegex = try? NSRegularExpression(pattern: #"(?i)</think>"#)

  static func estimateTokens(_ text: String) -> Int {
    guard !text.isEmpty else { return 0 }
    return Int(ceil(Double(text.count) / tokenCharRatio))
  }

  static func inputTokenBudget(contextSize: Int = contextFallbackSize) -> Int {
    max(256, contextSize - maxOutputTokens - contextSafetyTokens)
  }

  /// Mirrors `buildProviderPrompt.ts`: wraps raw dictation in `<transcript>` tags.
  static func buildUserPrompt(_ rawText: String) -> String {
    "<transcript>\n\(rawText)\n</transcript>\n\nOutput only the cleaned transcript."
  }

  /// Appends the active custom style or keyboard tone sentence (with priority instruction) when present.
  static func buildInstructions(
    base: String, tone: String, tones: [String: String], customStyle: String? = nil
  ) -> String {
    let trimmedBase = base.trimmingCharacters(in: .whitespacesAndNewlines)
    if let custom = customStyle?.trimmingCharacters(in: .whitespacesAndNewlines), !custom.isEmpty {
      let block = DirectStyleRule.formatCleanupBlock(custom)
      return trimmedBase.isEmpty ? block : "\(trimmedBase)\n\n\(block)"
    }
    guard tone != "default", let sentence = tones[tone]?.trimmingCharacters(in: .whitespacesAndNewlines),
      !sentence.isEmpty
    else { return trimmedBase }
    return trimmedBase.isEmpty ? sentence : "\(trimmedBase)\n\n\(sentence)"
  }

  static func timeoutSeconds(estimatedTranscriptTokens: Int) -> TimeInterval {
    max(minTimeoutSeconds, startupSeconds + Double(max(0, estimatedTranscriptTokens)) / tokensPerSecond)
  }

  /// Conservative character-based check used before inference (and on iOS 26.0–26.3 where
  /// `SystemLanguageModel.tokenCount(for:)` is unavailable).
  static func fitsBudget(
    instructions: String,
    rawText: String,
    contextSize: Int = contextFallbackSize
  ) -> Bool {
    let rawTokens = estimateTokens(rawText)
    guard rawTokens <= maxTranscriptTokens else { return false }
    let promptTokens = estimateTokens(buildUserPrompt(rawText))
    let instructionTokens = estimateTokens(instructions)
    return instructionTokens + promptTokens < inputTokenBudget(contextSize: contextSize)
  }

  /// Strips `<think>...</think>` tags, optional echoed `<transcript>` wrappers, and rejects empty,
  /// runaway, or duplicated outputs (returning nil so callers keep the original raw transcript).
  /// Custom prompts may intentionally expand or restructure short dictations, so runaway and
  /// duplication heuristics are skipped when `isCustomPrompt` is true.
  static func validatedOutput(
    rawText: String, candidate: String, isCustomPrompt: Bool = false
  ) -> String? {
    var cleaned = stripThinkingTags(candidate)
    cleaned = stripEchoedTranscriptTags(cleaned)
    guard !cleaned.isEmpty else { return nil }
    if isCustomPrompt { return cleaned }

    let rawTokens = comparisonTokens(rawText)
    let outputTokens = comparisonTokens(cleaned)
    if outputTokens.isEmpty {
      // Short spoken punctuation (e.g. "um question mark" -> "?") is valid; longer inputs yielding
      // only punctuation are malformed.
      let spokenCount = rawTokens.filter { !fillerWords.contains($0) }.count
      return spokenCount < minSpokenWordsForEmptyCheck ? cleaned : nil
    }

    if outputTokens.count > minWordsForRunawayCheck,
      Double(outputTokens.count) > Double(rawTokens.count) * runawayWordRatio
    {
      return nil
    }

    if isDuplicatedOutput(rawTokens: rawTokens, output: cleaned) {
      return nil
    }

    return cleaned
  }

  static func stripThinkingTags(_ text: String) -> String {
    var out = text
    if let regex = closedThinkRegex {
      while true {
        let range = NSRange(out.startIndex..., in: out)
        let next = regex.stringByReplacingMatches(in: out, range: range, withTemplate: "")
        if next == out { break }
        out = next
      }
    }
    if let unclosed = unclosedThinkRegex {
      let range = NSRange(out.startIndex..., in: out)
      out = unclosed.stringByReplacingMatches(in: out, range: range, withTemplate: "")
    }
    if let orphan = orphanThinkRegex {
      let range = NSRange(out.startIndex..., in: out)
      out = orphan.stringByReplacingMatches(in: out, range: range, withTemplate: "")
    }
    return out.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private static func stripEchoedTranscriptTags(_ text: String) -> String {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    let lower = trimmed.lowercased()
    guard lower.hasPrefix("<transcript>"), lower.hasSuffix("</transcript>") else {
      return trimmed
    }
    let start = trimmed.index(trimmed.startIndex, offsetBy: "<transcript>".count)
    let end = trimmed.index(trimmed.endIndex, offsetBy: -"</transcript>".count)
    guard start <= end else { return trimmed }
    return String(trimmed[start..<end]).trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private static func isDuplicatedOutput(rawTokens: [String], output: String) -> Bool {
    var dedupedOriginal: [String] = []
    for token in rawTokens where dedupedOriginal.last != token {
      dedupedOriginal.append(token)
    }

    var outputTokens: [String] = []
    for line in output.split(whereSeparator: \.isNewline) {
      let trimmed = line.trimmingCharacters(in: .whitespaces).lowercased()
      if cleanupLabels.contains(trimmed) { continue }
      outputTokens.append(contentsOf: comparisonTokens(String(line)))
    }

    guard outputTokens.count % 2 == 0 else { return false }
    let half = outputTokens.count / 2
    guard half >= minHalfLengthForDuplicationCheck else { return false }
    let firstHalf = outputTokens[0..<half]
    let secondHalf = outputTokens[half..<(half * 2)]
    guard firstHalf.elementsEqual(secondHalf) else { return false }

    var rawCounts: [String: Int] = [:]
    for token in dedupedOriginal { rawCounts[token, default: 0] += 1 }
    var saidTwice = 0
    for token in firstHalf {
      let remaining = rawCounts[token, default: 0]
      guard remaining >= 2 else { continue }
      rawCounts[token] = remaining - 2
      saidTwice += 1
    }
    return saidTwice * 2 <= half
  }

  private static func comparisonTokens(_ text: String) -> [String] {
    let normalized = text.precomposedStringWithCompatibilityMapping.lowercased()
    var tokens: [String] = []
    var current = ""

    func flush() {
      if !current.isEmpty {
        tokens.append(current)
        current = ""
      }
    }

    for scalar in normalized.unicodeScalars {
      if scalar == "'" || scalar == "\u{2019}" {
        continue
      }
      if CharacterSet.punctuationCharacters.contains(scalar) || CharacterSet.whitespacesAndNewlines.contains(scalar) {
        flush()
        continue
      }
      if isUnspacedScript(scalar) {
        flush()
        tokens.append(String(scalar))
      } else {
        current.unicodeScalars.append(scalar)
      }
    }
    flush()
    return tokens
  }

  private static func isUnspacedScript(_ scalar: Unicode.Scalar) -> Bool {
    switch scalar.value {
    case 0x3040...0x30FF, 0x31F0...0x31FF, 0x3400...0x4DBF,
      0x4E00...0x9FFF, 0xAC00...0xD7AF, 0xF900...0xFAFF, 0x0E00...0x0E7F:
      return true
    default:
      return false
    }
  }
}
