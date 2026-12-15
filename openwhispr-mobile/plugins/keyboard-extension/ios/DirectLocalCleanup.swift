import Foundation

/// The on-device OpenWhispr Text Edit GGUF model named by a Local snapshot.
/// Raw values, file names, and byte sizes mirror `src/lib/localCleanupCatalog.ts`.
enum DirectLocalCleanupModel: String, Equatable {
  case textEdit0_8B = "openwhispr-text-edit-0.8b-v1-q8_0"
  case textEdit2B = "openwhispr-text-edit-2b-v1-q4_k_m"
  case textEdit4B = "openwhispr-text-edit-4b-v1-q4_k_m"

  var fileName: String {
    switch self {
    case .textEdit0_8B: return "openwhispr-text-edit-0.8b-v1-Q8_0.gguf"
    case .textEdit2B: return "openwhispr-text-edit-2b-v1-Q4_K_M.gguf"
    case .textEdit4B: return "openwhispr-text-edit-4b-v1-Q4_K_M.gguf"
    }
  }

  var sizeBytes: Int64 {
    switch self {
    case .textEdit0_8B: return 811_843_616
    case .textEdit2B: return 1_274_396_960
    case .textEdit4B: return 2_708_804_800
    }
  }
}

/// Snapshot payload for running OpenWhispr Text Edit inside the keyboard extension.
struct DirectLocalCleanupSpec: Equatable {
  let model: DirectLocalCleanupModel
  let systemPrompt: String
  let isDefaultProfile: Bool

  func userPrompt(for chunk: String) -> String {
    if isDefaultProfile {
      return "<transcript>\n\(chunk)\n</transcript>"
    }
    return "<transcript>\n\(chunk)\n</transcript>\n\nOutput only the cleaned transcript."
  }
}

/// On-device GGUF text cleanup inside the keyboard. `KeyboardLocalCleanupRunner` in the
/// extension; a fake in tests. Every call happens on the main thread, and completions come back on it.
protocol DirectLocalCleaner: AnyObject {
  func clean(
    rawText: String,
    spec: DirectLocalCleanupSpec,
    releaseSpeechModel: @escaping () -> Void,
    completion: @escaping (Result<String, Error>) -> Void
  ) -> DirectCancellable

  func release()
  func releaseWhenIdle()
}

/// Memory budget for loading and running CPU-only mmap + no-extra-bufts GGUF cleanup in `.appex`.
struct KeyboardCleanupBudget {
  static let megabyte = 1024 * 1024
  static let minimumLimit = 120 * megabyte
  /// Headroom needed to keep the speech model resident while loading cleanup.
  static let loadHeadroom = 115 * megabyte
  /// Headroom required after releasing the speech model to safely load & run cleanup.
  static let postReleaseLoadHeadroom = 80 * megabyte
  /// Headroom needed to run a completion on an already-loaded context.
  static let inferenceHeadroom = 28 * megabyte

  /// `available == 0` means no limit is reported (the simulator).
  static func allowsLoad(footprint: Int, available: Int) -> Bool {
    guard available != 0 else { return true }
    return footprint + available >= minimumLimit && available >= loadHeadroom
  }

  static func allowsLoadAfterRelease(footprint: Int, available: Int) -> Bool {
    guard available != 0 else { return true }
    return footprint + available >= minimumLimit && available >= postReleaseLoadHeadroom
  }

  static func allowsInference(footprint: Int, available: Int) -> Bool {
    guard available != 0 else { return true }
    return available >= inferenceHeadroom
  }
}

/// Residency and memory-warning cooldown for the keyboard's GGUF cleanup context.
struct CleanupResidency {
  static let cooldownAfterWarning: TimeInterval = 300

  private var activeRuns = 0
  private var releasePending = false
  private var lastWarning: TimeInterval?

  var isRunning: Bool { activeRuns > 0 }

  mutating func memoryWarning(now: TimeInterval) -> Bool {
    lastWarning = now
    guard isRunning else { return true }
    releasePending = true
    return false
  }

  mutating func runStarted() {
    activeRuns += 1
  }

  mutating func runEnded() -> Bool {
    activeRuns = max(0, activeRuns - 1)
    guard !isRunning, releasePending else { return false }
    releasePending = false
    return true
  }

  func mayLoad(now: TimeInterval) -> Bool {
    guard let lastWarning else { return true }
    return now - lastWarning >= Self.cooldownAfterWarning
  }
}

/// Prompt, chunking, thinking-tag stripping, and plausibility guards mirroring
/// `src/services/reasoning/buildProviderPrompt.ts`, `src/lib/cleanupOutput.ts`, and
/// `src/lib/splitAtSentenceEnds.ts`.
enum DirectLocalCleanupText {
  static let contextSize = 768
  static let batchSize = 128
  static let maxChunkWords = 220
  private static let templateTokens = 64
  private static let minChunkTokens = 160
  private static let minSpokenWordsForEmptyCheck = 4
  private static let runawayWordRatio = 1.5
  private static let runawayMinWords = 8
  private static let fillerWords: Set<String> = [
    "um", "uh", "er", "erm", "ah", "hmm", "mm", "mhm", "like", "so", "yeah", "okay", "ok", "well", "right",
  ]

  private static let innermostThinkRegex = try! NSRegularExpression(
    pattern: "<think>(?:(?!<think>)[\\s\\S])*?</think>",
    options: [.caseInsensitive]
  )
  private static let trailingThinkRegex = try! NSRegularExpression(
    pattern: "<think>[\\s\\S]*$",
    options: [.caseInsensitive]
  )
  private static let orphanCloseThinkRegex = try! NSRegularExpression(
    pattern: "</think>",
    options: [.caseInsensitive]
  )
  private static let cleanupLabelRegex = try! NSRegularExpression(
    pattern: "^(?:Cleaned transcript:|\\*\\*Cleaned transcript:\\*\\*|\\*\\*Cleaned transcript\\*\\*:)$",
    options: [.caseInsensitive]
  )
  private static let sentenceEndRegex = try! NSRegularExpression(
    pattern: "(?:[。！？][」』）】》〉\"'”’)\\]]*\\s*|[.!?…؟][\"'”’)\\]}»›]*\\s+)",
    options: []
  )

  static func stripThinkingTags(_ text: String) -> String {
    var out = text
    while true {
      let range = NSRange(out.startIndex..., in: out)
      let next = innermostThinkRegex.stringByReplacingMatches(in: out, options: [], range: range, withTemplate: "")
      if next == out { break }
      out = next
    }
    let afterTrailing = trailingThinkRegex.stringByReplacingMatches(
      in: out, options: [], range: NSRange(out.startIndex..., in: out), withTemplate: ""
    )
    let afterOrphan = orphanCloseThinkRegex.stringByReplacingMatches(
      in: afterTrailing, options: [], range: NSRange(afterTrailing.startIndex..., in: afterTrailing), withTemplate: ""
    )
    return afterOrphan.trimmingCharacters(in: .whitespacesAndNewlines)
  }

  static func calculateMaxTokens(for text: String) -> Int {
    max(128, min(text.count * 2, 768))
  }

  static func timeoutSeconds(for rawText: String) -> TimeInterval {
    let trimmed = rawText.trimmingCharacters(in: .whitespacesAndNewlines)
    let words = trimmed.split(whereSeparator: { $0.isWhitespace }).count
    let effectiveUnits = max(words, (trimmed.count + 3) / 4)
    return min(60, max(20, 12 + Double(effectiveUnits) / 4.0))
  }

  static func estimateTokens(_ text: String) -> Int {
    var nonAscii = 0
    for scalar in text.unicodeScalars where scalar.value >= 0x80 {
      nonAscii += 1
    }
    let ascii = max(0, text.unicodeScalars.count - nonAscii)
    return nonAscii + (ascii + 2) / 3
  }

  static func maxChunkChars(text: String, systemPrompt: String) -> Int {
    let chunkTokens = max(minChunkTokens, (contextSize - estimateTokens(systemPrompt) - templateTokens) / 2)
    let tokensPerChar = Double(max(1, estimateTokens(text))) / Double(max(1, text.count))
    return min(maxChunkWords * 6, max(1, Int(Double(chunkTokens) / tokensPerChar)))
  }

  static func splitChunks(_ text: String, maxWords: Int = maxChunkWords, maxChars: Int) -> [String] {
    let trimmed = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !trimmed.isEmpty, maxWords > 0, maxChars > 0 else { return trimmed.isEmpty ? [] : [trimmed] }
    if wordUnits(of: trimmed) <= maxWords && trimmed.count <= maxChars {
      return [trimmed]
    }

    var parts: [String] = []
    var sentences: [String] = []
    var unitCount = 0
    var charCount = 0

    func flush() {
      guard !sentences.isEmpty else { return }
      parts.append(joinChunks(sentences))
      sentences.removeAll(keepingCapacity: true)
      unitCount = 0
      charCount = 0
    }

    for sentence in splitIntoSentences(trimmed) {
      let units = wordUnits(of: sentence)
      if units > maxWords || sentence.count > maxChars {
        flush()
        parts.append(contentsOf: splitOversizedSentence(sentence, maxWords: maxWords, maxChars: maxChars))
        continue
      }
      let addedChars = sentences.isEmpty ? sentence.count : sentence.count + 1
      if unitCount + units > maxWords || charCount + addedChars > maxChars {
        flush()
      }
      sentences.append(sentence)
      unitCount += units
      charCount += sentences.count == 1 ? sentence.count : sentence.count + 1
    }
    flush()
    return parts
  }

  static func joinChunks(_ parts: [String]) -> String {
    guard parts.count > 1 else { return parts.first ?? "" }
    var result = ""
    for part in parts where !part.isEmpty {
      guard !result.isEmpty else {
        result = part
        continue
      }
      let prev = result.unicodeScalars.last
      let next = part.unicodeScalars.first
      let omitSpace =
        (prev.map(isNoSpaceCJK) ?? false) ||
        (next.map(isNoSpaceCJK) ?? false) ||
        ((prev.map(isThai) ?? false) && (next.map(isThai) ?? false))
      result += omitSpace ? part : " \(part)"
    }
    return result
  }

  static func hasSpokenContent(_ text: String) -> Bool {
    comparisonTokens(text).contains { !fillerWords.contains($0) }
  }

  /// Validates a cleaned output against the raw transcript; returns nil if empty, runaway, or duplicated.
  static func validatedOutput(rawText: String, output: String) -> String? {
    let rawTokens = comparisonTokens(rawText)
    let outputTokens = comparisonTokens(output)

    if outputTokens.isEmpty {
      let spoken = rawTokens.filter { !fillerWords.contains($0) }.count
      return spoken < minSpokenWordsForEmptyCheck ? "" : nil
    }

    if outputTokens.count > runawayMinWords && Double(outputTokens.count) > Double(rawTokens.count) * runawayWordRatio {
      return nil
    }

    if isDuplicatedTranscript(rawText: rawText, output: output) {
      return nil
    }

    return output
  }

  private static func isDuplicatedTranscript(rawText: String, output: String) -> Bool {
    let raw = comparisonTokens(rawText)
    var originalTokens: [String] = []
    for token in raw where originalTokens.last != token {
      originalTokens.append(token)
    }

    var tokens: [String] = []
    for line in output.components(separatedBy: .newlines) {
      let trimmed = line.trimmingCharacters(in: .whitespaces)
      let range = NSRange(trimmed.startIndex..., in: trimmed)
      if cleanupLabelRegex.firstMatch(in: trimmed, options: [], range: range) != nil {
        continue
      }
      tokens.append(contentsOf: comparisonTokens(line))
    }

    guard tokens.count.isMultiple(of: 2) else { return false }
    let half = tokens.count / 2
    guard half >= 6 else { return false }
    for i in 0..<half where tokens[i] != tokens[i + half] {
      return false
    }

    var rawCounts: [String: Int] = [:]
    for token in originalTokens { rawCounts[token, default: 0] += 1 }
    var saidTwice = 0
    for i in 0..<half {
      let token = tokens[i]
      let remaining = rawCounts[token] ?? 0
      guard remaining >= 2 else { continue }
      rawCounts[token] = remaining - 2
      saidTwice += 1
    }
    return saidTwice * 2 <= half
  }

  private static func comparisonTokens(_ text: String) -> [String] {
    let normalized = text
      .precomposedStringWithCompatibilityMapping
      .lowercased()
      .replacingOccurrences(of: "'", with: "")
      .replacingOccurrences(of: "’", with: "")

    var tokens: [String] = []
    var run = ""
    func flushRun() {
      if !run.isEmpty {
        tokens.append(run)
        run.removeAll(keepingCapacity: true)
      }
    }

    for scalar in normalized.unicodeScalars {
      if CharacterSet.whitespacesAndNewlines.contains(scalar) || CharacterSet.punctuationCharacters.contains(scalar) {
        flushRun()
      } else if isUnspacedScript(scalar) {
        flushRun()
        tokens.append(String(scalar))
      } else {
        run.unicodeScalars.append(scalar)
      }
    }
    flushRun()
    return tokens
  }

  private static func splitIntoSentences(_ text: String) -> [String] {
    let ns = text as NSString
    let matches = sentenceEndRegex.matches(in: text, options: [], range: NSRange(location: 0, length: ns.length))
    var sentences: [String] = []
    var start = 0
    for match in matches {
      let end = match.range.location + match.range.length
      let slice = ns.substring(with: NSRange(location: start, length: end - start))
        .trimmingCharacters(in: .whitespacesAndNewlines)
      if !slice.isEmpty { sentences.append(slice) }
      start = end
    }
    if start < ns.length {
      let tail = ns.substring(from: start).trimmingCharacters(in: .whitespacesAndNewlines)
      if !tail.isEmpty { sentences.append(tail) }
    }
    return sentences
  }

  private static func splitOversizedSentence(_ sentence: String, maxWords: Int, maxChars: Int) -> [String] {
    let words = sentence.split(whereSeparator: { $0.isWhitespace }).map(String.init)
    var parts: [String] = []
    var bucket: [String] = []
    var bucketUnits = 0
    var bucketChars = 0

    func flush() {
      guard !bucket.isEmpty else { return }
      parts.append(bucket.joined(separator: " "))
      bucket.removeAll(keepingCapacity: true)
      bucketUnits = 0
      bucketChars = 0
    }

    for word in words {
      let units = wordUnits(of: word)
      if units > maxWords || word.count > maxChars {
        flush()
        let chars = Array(word)
        let hasUnspaced = word.unicodeScalars.contains(where: isUnspacedScript)
        let step = max(1, hasUnspaced ? min(maxChars, maxWords * 2) : maxChars)
        var i = 0
        while i < chars.count {
          let end = min(i + step, chars.count)
          parts.append(String(chars[i..<end]))
          i = end
        }
        continue
      }
      let addedChars = bucket.isEmpty ? word.count : word.count + 1
      if bucketUnits + units > maxWords || bucketChars + addedChars > maxChars {
        flush()
      }
      bucket.append(word)
      bucketUnits += units
      bucketChars += bucket.count == 1 ? word.count : word.count + 1
    }
    flush()
    return parts
  }

  private static func wordUnits(of text: String) -> Int {
    var total = 0
    for word in text.split(whereSeparator: { $0.isWhitespace }) {
      var unspaced = 0
      var hasOther = false
      for scalar in word.unicodeScalars {
        if isUnspacedScript(scalar) {
          unspaced += 1
        } else if !CharacterSet.punctuationCharacters.contains(scalar) && !CharacterSet.symbols.contains(scalar) {
          hasOther = true
        }
      }
      if unspaced == 0 {
        total += 1
      } else {
        total += (unspaced + 1) / 2 + (hasOther ? 1 : 0)
      }
    }
    return total
  }

  private static func isUnspacedScript(_ scalar: UnicodeScalar) -> Bool {
    let v = scalar.value
    return (0x3040...0x30FF).contains(v) ||
      (0x31F0...0x31FF).contains(v) ||
      (0x3400...0x4DBF).contains(v) ||
      (0x4E00...0x9FFF).contains(v) ||
      (0xAC00...0xD7AF).contains(v) ||
      (0xF900...0xFAFF).contains(v) ||
      (0x0E00...0x0E7F).contains(v)
  }

  private static func isNoSpaceCJK(_ scalar: UnicodeScalar) -> Bool {
    let v = scalar.value
    return (0x3000...0x303F).contains(v) ||
      (0x3040...0x30FF).contains(v) ||
      (0x31F0...0x31FF).contains(v) ||
      (0x3400...0x4DBF).contains(v) ||
      (0x4E00...0x9FFF).contains(v) ||
      (0xF900...0xFAFF).contains(v) ||
      (0xFF01...0xFF60).contains(v)
  }

  private static func isThai(_ scalar: UnicodeScalar) -> Bool {
    (0x0E00...0x0E7F).contains(scalar.value)
  }
}
