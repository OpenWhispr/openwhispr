import Foundation

/// The weights of the swipe decoder. Distances are in key pitches, scores in log10 units.
struct SwipeParameters {
  /// How far the path's two ends may be from a word's first and last key.
  var endRadius = 1.25
  /// A word is considered when its ideal length is within these bounds of the path's:
  /// corner cutting makes the path shorter than the ideal one, wobble makes it longer.
  var shortestRatio = 0.6
  var longestRatio = 1.5
  var lengthSlack = 1.2
  /// Cost of the mean squared distance between path and word once both are laid over each
  /// other (their shapes), and of the offset between them (where the path was drawn).
  var shapeWeight = 9.0
  var offsetWeight = 5.0
  /// A longer path says more about its word: the fit counts 1 + this × the path's length
  /// times, so a long word isn't outvoted by a short common one that fits a little worse.
  /// Kept small: tuned on simulated paths it was 0.3, and real fingers then lost common
  /// words to rarer, longer ones of a similar shape ("message" → "meagre").
  var lengthEvidence = 0.1
  /// Paths further than this from a word (mean squared distance) are dropped unscored.
  var farthest = 1.1
  /// How much a word's frequency counts against how well it fits the path.
  /// Doubled after replaying swipes recorded on a phone: at 1.0 the right word was usually
  /// second to a rare word that fitted the wobble of a real path a little better
  /// ("nice" → "Noyce", "that" → "Thar").
  var languageWeight = 2.0
  /// Cost of the squared distance (in key pitches) between the path's two ends and the
  /// word's first and last keys. A swipe's ends are aimed at, unlike its middle, and they are
  /// what tells "hello" from "help" and "have" from "gave".
  var endWeight = 3.0
  /// How far a word's template cuts each corner, as a fraction of the shorter leg. Fingers
  /// round corners, so a template through the exact key centres fits long words badly.
  var cornerCut = 0.25
  /// Weight of elastic monotonic key-to-path alignment in Stage 2 rescoring, eliminating
  /// arc-length phase shifts when one leg is stretched or cut.
  var alignWeight = 1.0
  /// Penalty for sharp turning points (corners) in the trajectory that no key of the
  /// candidate word explains.
  var cornerWeight = 2.5
  /// Blend factor applied to Stage 1 SHARK2 shape+offset fit when combining with Stage 2
  /// elastic alignment and corner coverage (1.0 keeps full SHARK2 weight).
  var sharkBlend = 0.90
  /// Assumed log10 prior frequency for user-learned words and contacts outside the lexicon.
  var supplementaryFrequency = -5.6
  /// Maximum number of supplementary (learned/contact) words indexed for swipe decoding.
  var maxSupplementaryWords = 250
  /// Run open-vocabulary CTC + compound decoding when no lexicon word achieves a mean
  /// squared template error below this threshold (or endpoint squared error below
  /// `oovTriggerEndSq`).
  var oovTriggerMSE = 0.26
  var oovTriggerEndSq = 0.55
  /// Whether open-vocabulary fallback decoding is enabled. Off by default so ordinary swipes
  /// never pay OOV latency or surface non-words; when enabled, OOV candidates still never
  /// displace a lexicon candidate from slot 1.
  var openVocabularyEnabled = false
}

/// Turns a swipe across the letter keys into words (after SHARK2: Kristensson & Zhai 2004).
/// A word's template is the line through its keys' centres; path and template are resampled
/// to the same number of points and compared point by point, and the fit is weighed against
/// the word's probability. Not thread-safe: use it from one queue.
final class SwipeDecoder {
  var parameters = SwipeParameters()

  private let lexicon: TypingLexicon
  private let language: TypingLanguage
  private let pitch: Float
  private let keyX: [Float]
  private let keyY: [Float]
  /// UTF-16 code for each key index `0..<keyX.count` (for reconstructing open-vocabulary words).
  private let keyCode: [UInt16]
  /// Key index by UTF-16 code, `noKey` for letters the layout can't type.
  private var keyByCode: [UInt16: UInt8] = [:]
  private static let noKey = UInt8.max
  /// Lazily built character 4-gram LM over the bundled lexicon for open-vocabulary CTC decoding.
  private var charLM: CharacterLanguageModel?

  /// One trie node that ends a word: the keys it passes through and their path's length.
  private struct Entry {
    let node: UInt32
    let keysStart: UInt32
    let length: Float
    let keyCount: UInt8
  }
  /// Entries by first and last key, shortest first, built per first key when a swipe first
  /// starts near it: templates for every word up front would cost memory the keyboard
  /// extension doesn't have.
  private var buckets: [Int: [Entry]] = [:]
  private var builtFirstKeys = Set<UInt8>()
  /// Every entry's keys, repeated letters collapsed ("hello" → h e l o).
  private var entryKeys: [UInt8] = []

  /// User-learned words and contacts outside the bundled lexicon, indexed lazily by first/last key.
  private struct SupplementaryEntry {
    let word: String
    let folded: String
    let keys: [UInt8]
    let length: Float
  }
  private var supplementaryBuckets: [Int: [SupplementaryEntry]] = [:]
  private var supplementarySeen = Set<String>()
  private var supplementaryCount = 0

  /// Registers user-learned words and system contacts so they can be swiped even when absent
  /// from the bundled lexicon, up to `parameters.maxSupplementaryWords`.
  func setSupplementaryWords<S: Sequence>(_ words: S) where S.Element == String {
    supplementaryBuckets.removeAll(keepingCapacity: true)
    supplementarySeen.removeAll(keepingCapacity: true)
    supplementaryCount = 0
    for word in words {
      if supplementaryCount >= parameters.maxSupplementaryWords { break }
      addSupplementaryWord(word)
    }
  }

  /// Incrementally registers a single learned word so mid-session learning is swipeable at once.
  func addSupplementaryWord(_ word: String) {
    guard supplementaryCount < parameters.maxSupplementaryWords else { return }
    let lower = word.lowercased()
    guard !supplementarySeen.contains(lower) else { return }
    let codes = lexicon.key(of: word)
    guard codes.count >= 2 else { return }
    // Skip words already present in the bundled lexicon with the same spelling.
    if lexicon.ids(forKey: codes).contains(where: { lexicon.word($0).lowercased() == lower }) { return }
    var keys: [UInt8] = []
    var length: Float = 0
    for code in codes {
      guard let key = keyByCode[code] else { return }
      if keys.last != key {
        if let last = keys.last {
          let dx = keyX[Int(key)] - keyX[Int(last)], dy = keyY[Int(key)] - keyY[Int(last)]
          length += (dx * dx + dy * dy).squareRoot()
        }
        keys.append(key)
      }
    }
    guard keys.count >= 2, keys.count < SwipeDecoder.longestWord else { return }
    supplementarySeen.insert(lower)
    supplementaryCount += 1
    let bucket = Int(keys[0]) << 8 | Int(keys[keys.count - 1])
    supplementaryBuckets[bucket, default: []].append(
      SupplementaryEntry(word: word, folded: lower, keys: keys, length: length)
    )
  }

  /// Drops the lazily built swipe index so the extension can reclaim its heap on memory
  /// pressure; the next swipe rebuilds only the buckets it needs.
  func releaseIndex() {
    buckets.removeAll(keepingCapacity: false)
    builtFirstKeys.removeAll(keepingCapacity: false)
    entryKeys.removeAll(keepingCapacity: false)
    charLM = nil
  }

  private static let sampleCount = 32
  private let pathSamples: UnsafeMutablePointer<Float>
  private let templateSamples: UnsafeMutablePointer<Float>
  private let corners: UnsafeMutablePointer<Float>
  private static let longestWord = 64
  /// Points a template has at most: each corner becomes a short curve.
  private static let curveSteps = 4
  private static let cornerCapacity = longestWord * (curveSteps + 1) + 2

  init(lexicon: TypingLexicon, geometry: KeyGeometry, language: TypingLanguage = .english) {
    self.lexicon = lexicon
    self.language = language
    pitch = Float(geometry.pitch)
    var xs: [Float] = [], ys: [Float] = [], codes: [UInt16] = []
    var indexByCentre: [String: UInt8] = [:]
    // Sorted so key indices don't depend on dictionary order.
    for (code, centre) in geometry.centresByCode.sorted(by: { $0.key < $1.key }) {
      indexByCentre["\(centre.x),\(centre.y)"] = UInt8(xs.count)
      keyByCode[code] = UInt8(xs.count)
      xs.append(Float(centre.x) / pitch)
      ys.append(Float(centre.y) / pitch)
      codes.append(code)
    }
    // Letters typed on another letter's key (ß on s; ä on a where there's no ä key).
    for code: UInt16 in 0xC0...0x17F where keyByCode[code] == nil {
      if let centre = geometry.centre(code), let index = indexByCentre["\(centre.x),\(centre.y)"] {
        keyByCode[code] = index
      }
    }
    keyX = xs
    keyY = ys
    keyCode = codes
    pathSamples = .allocate(capacity: 2 * SwipeDecoder.sampleCount)
    templateSamples = .allocate(capacity: 2 * SwipeDecoder.sampleCount)
    corners = .allocate(capacity: 2 * SwipeDecoder.cornerCapacity)
  }

  deinit {
    pathSamples.deallocate()
    templateSamples.deallocate()
    corners.deallocate()
  }

  /// Builds the index for every first key, so no swipe pays for it. Takes tens of
  /// milliseconds; meant for a background queue before the decoder is first used.
  func prepare() {
    for key in 0..<keyX.count { buildIndex(firstKey: UInt8(key)) }
  }

  /// The words a swipe most likely meant, best first, as the lexicon writes them; words that
  /// differ only in case come once. `path` is in the same coordinates as the geometry's key
  /// centres. Returns nothing for a path with no word near it, never loose letters.
  func decode(path: [CGPoint], previous: String? = nil, sentenceStart: Bool = false, limit: Int = 3) -> [String] {
    let previousID = sentenceStart ? TypingLexicon.sentenceStart : previous.flatMap { lexicon.id(of: $0) }
    return decode(path: path, previousID: previousID, limit: limit)
  }

  func decode(path: [CGPoint], previousID: Int?, limit: Int = 3) -> [String] {
    guard path.count >= 2, limit > 0, !keyX.isEmpty, pitch.isFinite, pitch > 0 else { return [] }
    let count = min(path.count, 4096)
    var points = [Float](repeating: 0, count: 2 * count)
    for index in 0..<count {
      let x = Float(path[index].x) / pitch
      let y = Float(path[index].y) / pitch
      guard x.isFinite, y.isFinite else { return [] }
      points[2 * index] = x
      points[2 * index + 1] = y
    }
    let pathLength = points.withUnsafeBufferPointer {
      SwipeDecoder.resample($0.baseAddress!, count: count, into: pathSamples)
    }
    guard pathLength.isFinite, pathLength > 0 else { return [] }

    let radius = Float(parameters.endRadius)
    let starts = keys(near: points[0], points[1], within: radius)
    let ends = keys(near: points[2 * count - 2], points[2 * count - 1], within: radius)
    let shortest = pathLength * Float(parameters.shortestRatio) - Float(parameters.lengthSlack)
    let longest = pathLength * Float(parameters.longestRatio) + Float(parameters.lengthSlack)
    let languageWeight = parameters.languageWeight
    let endWeight = parameters.endWeight
    let cutoff = Float(parameters.farthest) * Float(SwipeDecoder.sampleCount)
    let evidence = 1 + Float(parameters.lengthEvidence) * pathLength

    // Stage 1: fast SHARK2 scan to shortlist candidates. Keep both top combined-score nodes
    // and top pure-geometry nodes so context-favoured words aren't evicted before bigram
    // rescoring in Stage 2.
    struct Stage1Candidate {
      var rankScore: Double
      var sharkFit: Double
      var endDistSq: Double
      var meanSqErr: Double
      var node: Int
      var keysStart: Int
      var keyCount: Int
    }
    var bestCombined: [Stage1Candidate] = []
    var bestGeometry: [Stage1Candidate] = []
    let keepCombined = max(24, 6 * limit)
    let keepGeometry = previousID != nil ? 16 : 8

    for first in starts {
      buildIndex(firstKey: first)
      for last in ends {
        guard let bucket = buckets[Int(first) << 8 | Int(last)] else { continue }
        var lower = 0, upper = bucket.count
        while lower < upper {
          let middle = (lower + upper) / 2
          if bucket[middle].length < shortest { lower = middle + 1 } else { upper = middle }
        }
        var index = lower
        while index < bucket.count, bucket[index].length <= longest {
          let entry = bucket[index]
          index += 1
          template(for: entry)
          guard let metrics = sharkMetrics(cutoff: cutoff, evidence: evidence) else { continue }
          let fullFit = metrics.sharkFit - endWeight * metrics.endsSq
          let node = Int(entry.node)
          let unigram = lexicon.log10Frequency(lexicon.terminals(of: node).lowerBound)
          let score = fullFit + languageWeight * unigram

          if bestCombined.count < keepCombined || score > bestCombined[bestCombined.count - 1].rankScore {
            let candidate = Stage1Candidate(
              rankScore: score, sharkFit: metrics.sharkFit, endDistSq: metrics.endsSq, meanSqErr: metrics.meanSqErr,
              node: node, keysStart: Int(entry.keysStart), keyCount: Int(entry.keyCount)
            )
            let position = bestCombined.firstIndex { $0.rankScore < score } ?? bestCombined.count
            bestCombined.insert(candidate, at: position)
            if bestCombined.count > keepCombined { bestCombined.removeLast() }
          }
          if bestGeometry.count < keepGeometry || fullFit > bestGeometry[bestGeometry.count - 1].rankScore {
            let candidate = Stage1Candidate(
              rankScore: fullFit, sharkFit: metrics.sharkFit, endDistSq: metrics.endsSq, meanSqErr: metrics.meanSqErr,
              node: node, keysStart: Int(entry.keysStart), keyCount: Int(entry.keyCount)
            )
            let position = bestGeometry.firstIndex { $0.rankScore < fullFit } ?? bestGeometry.count
            bestGeometry.insert(candidate, at: position)
            if bestGeometry.count > keepGeometry { bestGeometry.removeLast() }
          }
        }
      }
    }

    // Merge combined and geometry shortlists without duplicates.
    var merged = bestCombined
    for candidate in bestGeometry where !merged.contains(where: { $0.node == candidate.node }) {
      merged.append(candidate)
    }

    // Stage 2: elastic monotonic key-to-path alignment + salient corner coverage + bigram rescoring.
    let salientCorners = extractSalientCorners()
    let alignWeight = parameters.alignWeight
    let cornerWeight = parameters.cornerWeight
    let sharkBlend = parameters.sharkBlend

    var words: [(score: Double, word: String, folded: String, node: Int)] = []
    var bestGeometricFit = -Double.infinity
    var bestLexiconMSE = Double.infinity
    var bestLexiconEndSq = Double.infinity
    for candidate in merged {
      let elasticFit = elasticAlignmentFit(
        keysStart: candidate.keysStart, keyCount: candidate.keyCount,
        salientCorners: salientCorners,
        alignWeight: alignWeight, cornerWeight: cornerWeight
      )
      let fit = sharkBlend * candidate.sharkFit + elasticFit - endWeight * candidate.endDistSq
      if fit > bestGeometricFit {
        bestGeometricFit = fit
        bestLexiconMSE = candidate.meanSqErr
        bestLexiconEndSq = candidate.endDistSq
      } else if candidate.meanSqErr < bestLexiconMSE {
        bestLexiconMSE = candidate.meanSqErr
      }
      for id in lexicon.terminals(of: candidate.node) where lexicon.utf8(id).last != 0x27 {
        let word = lexicon.word(id)
        let score = fit + languageWeight * lexicon.log10Probability(of: id, after: previousID)
        words.append((score, word, word.lowercased(), candidate.node))
      }
    }

    // Also score user-learned words and system contacts in matching buckets.
    if !supplementaryBuckets.isEmpty {
      for first in starts {
        for last in ends {
          guard let bucket = supplementaryBuckets[Int(first) << 8 | Int(last)] else { continue }
          for entry in bucket where entry.length >= shortest && entry.length <= longest {
            if let scored = scoreCustomKeys(
              entry.keys, evidence: evidence, cutoff: cutoff,
              salientCorners: salientCorners
            ) {
              if scored.fit > bestGeometricFit {
                bestGeometricFit = scored.fit
                bestLexiconMSE = min(bestLexiconMSE, scored.meanSqErr)
                bestLexiconEndSq = min(bestLexiconEndSq, scored.endsSq)
              }
              let score = scored.fit + languageWeight * parameters.supplementaryFrequency
              words.append((score, entry.word, entry.folded, -1))
            }
          }
        }
      }
    }

    // Optional open-vocabulary fallback when no lexicon word fits cleanly. Even when enabled,
    // open-vocabulary candidates never displace a lexicon/supplementary word from slot 1.
    if parameters.openVocabularyEnabled,
      bestLexiconMSE > parameters.oovTriggerMSE || bestLexiconEndSq > parameters.oovTriggerEndSq,
      pathLength >= 2.5, !starts.isEmpty, !ends.isEmpty
    {
      let bestKnownScore = words.map(\.score).max()
      let openVocab = decodeOpenVocabulary(
        points: points, count: count, pathLength: pathLength,
        starts: starts, ends: ends,
        evidence: evidence, cutoff: cutoff,
        salientCorners: salientCorners,
        bestLexiconFit: bestGeometricFit,
        bestLexiconMSE: bestLexiconMSE,
        bestLexiconEndSq: bestLexiconEndSq
      )
      for candidate in openVocab {
        let cappedScore = bestKnownScore.map { min(candidate.score, $0 - 1e-4) } ?? candidate.score
        words.append((cappedScore, candidate.word, candidate.folded, -1))
      }
    }

    words.sort { $0.score > $1.score }
    var result: [String] = []
    var seen = Set<String>()
    // Where keys leave accents out, one path can be several words ("esta", "está", "ésta"):
    // two of them at most, so a word with other keys ("estas") still gets a place.
    var perNode: [Int: Int] = [:]
    for entry in words where seen.insert(entry.folded).inserted {
      if lexicon.foldsAccents, entry.node >= 0 {
        guard perNode[entry.node, default: 0] < 2 else { continue }
        perNode[entry.node, default: 0] += 1
      }
      result.append(entry.word)
      if result.count == limit { break }
    }
    return result
  }

  // MARK: Elastic monotonic alignment & corners

  /// Compares `pathSamples` against `templateSamples` using SHARK2 shape, offset, and endpoint terms.
  @inline(__always)
  private func sharkMetrics(cutoff: Float, evidence: Float) -> (sharkFit: Double, meanSqErr: Double, endsSq: Double)? {
    let samples = SwipeDecoder.sampleCount
    var sumX: Float = 0, sumY: Float = 0, sumSquares: Float = 0
    var sample = 0
    while sample < samples, sumSquares <= cutoff {
      let dx = pathSamples[2 * sample] - templateSamples[2 * sample]
      let dy = pathSamples[2 * sample + 1] - templateSamples[2 * sample + 1]
      sumX += dx
      sumY += dy
      sumSquares += dx * dx + dy * dy
      sample += 1
    }
    guard sumSquares <= cutoff else { return nil }
    let count = Float(samples)
    let meanSqErr = Double(sumSquares / count)
    let offset = (sumX * sumX + sumY * sumY) / (count * count)
    let shape = max(0, sumSquares / count - offset)
    // Where the finger came down and where it lifted are aimed at; the middle is not.
    let lastIndex = 2 * (samples - 1)
    let startX = pathSamples[0] - templateSamples[0], startY = pathSamples[1] - templateSamples[1]
    let endX = pathSamples[lastIndex] - templateSamples[lastIndex]
    let endY = pathSamples[lastIndex + 1] - templateSamples[lastIndex + 1]
    let endsSq = Double(startX * startX + startY * startY + endX * endX + endY * endY)
    let sharkFit = Double(-(Float(parameters.shapeWeight) * shape + Float(parameters.offsetWeight) * offset) * evidence)
    return (sharkFit, meanSqErr, endsSq)
  }

  private struct SalientCorner {
    let x: Float
    let y: Float
    /// Turning sharpness in (0, 1], where 1 is a 180° hairpin reversal and 0.5 is a 90° bend.
    let weight: Float
  }

  /// Multi-scale turning sharpness in [0, 1] at every interior sample of a resampled trajectory.
  private static func curvatureSharpness(
    points: UnsafePointer<Float>, count: Int, maxWindow: Int
  ) -> [Float] {
    var sharpness = [Float](repeating: 0, count: count)
    guard count >= 3 else { return sharpness }
    for t in 1..<(count - 1) {
      let x = points[2 * t], y = points[2 * t + 1]
      var bestSharp: Float = 0
      for window in 1...maxWindow {
        let t0 = max(0, t - window), t1 = min(count - 1, t + window)
        guard t0 < t, t1 > t else { continue }
        let ax = x - points[2 * t0], ay = y - points[2 * t0 + 1]
        let bx = points[2 * t1] - x, by = points[2 * t1 + 1] - y
        let lengthA = (ax * ax + ay * ay).squareRoot()
        let lengthB = (bx * bx + by * by).squareRoot()
        guard lengthA > 0.05, lengthB > 0.05 else { continue }
        let cosAngle = max(-1, min(1, (ax * bx + ay * by) / (lengthA * lengthB)))
        let sharp = (1 - cosAngle) * 0.5
        if sharp > bestSharp { bestSharp = sharp }
      }
      sharpness[t] = bestSharp
    }
    return sharpness
  }

  /// Finds interior turning points (local curvature peaks) in `pathSamples`.
  private func extractSalientCorners() -> [SalientCorner] {
    let sampleCount = SwipeDecoder.sampleCount
    let sharpness = SwipeDecoder.curvatureSharpness(points: pathSamples, count: sampleCount, maxWindow: 2)
    var result: [SalientCorner] = []
    for t in 2..<(sampleCount - 2) {
      let value = sharpness[t]
      // > ~45° turn and local maximum in a ±2 window.
      guard value > 0.15,
        value >= sharpness[t - 1], value >= sharpness[t + 1],
        value >= sharpness[t - 2], value > sharpness[t + 2]
      else { continue }
      result.append(SalientCorner(x: pathSamples[2 * t], y: pathSamples[2 * t + 1], weight: value))
    }
    return result
  }

  /// Exact Viterbi monotonic alignment of `keys` onto the 32 resampled path frames, plus
  /// corner-coverage penalty for unexplained sharp turns in the path.
  private func elasticAlignmentFit(
    keysStart: Int, keyCount: Int,
    salientCorners: [SalientCorner],
    alignWeight: Double, cornerWeight: Double
  ) -> Double {
    entryKeys.withUnsafeBufferPointer { buffer in
      elasticAlignmentMetrics(
        keys: UnsafeBufferPointer(start: buffer.baseAddress! + keysStart, count: keyCount),
        salientCorners: salientCorners,
        alignWeight: alignWeight, cornerWeight: cornerWeight
      ).fit
    }
  }

  /// Scores an arbitrary collapsed key sequence with the hybrid SHARK2 + elastic model,
  /// returning raw geometric diagnostics used to gate open-vocabulary candidates.
  private func scoreCustomKeys(
    _ keys: [UInt8], evidence: Float, cutoff: Float, salientCorners: [SalientCorner]
  ) -> (fit: Double, meanSqErr: Double, endsSq: Double, alignMean: Double)? {
    guard keys.count >= 2, keys.count < SwipeDecoder.longestWord else { return nil }
    template(forKeys: keys)
    guard let metrics = sharkMetrics(cutoff: cutoff, evidence: evidence) else { return nil }
    let elastic = keys.withUnsafeBufferPointer {
      elasticAlignmentMetrics(
        keys: $0, salientCorners: salientCorners,
        alignWeight: parameters.alignWeight, cornerWeight: parameters.cornerWeight
      )
    }
    let fit = parameters.sharkBlend * metrics.sharkFit + elastic.fit - parameters.endWeight * metrics.endsSq
    return (fit, metrics.meanSqErr, metrics.endsSq, elastic.alignMean)
  }

  /// Minimum total squared distance of a monotonic alignment of `(targetX, targetY)` onto
  /// `samples`, anchoring the first target at sample 0 and the last target at the final sample.
  private static func monotonicAlignmentTotal(
    targetX: [Float], targetY: [Float], samples: UnsafePointer<Float>, sampleCount: Int
  ) -> Double {
    let keyCount = targetX.count
    guard keyCount >= 2, sampleCount >= 2 else { return 0 }
    var previous = [Float](repeating: .infinity, count: sampleCount)
    var current = [Float](repeating: .infinity, count: sampleCount)
    do {
      let dx = samples[0] - targetX[0], dy = samples[1] - targetY[0]
      previous[0] = dx * dx + dy * dy
    }
    if keyCount > 2 {
      for j in 1..<(keyCount - 1) {
        let kx = targetX[j], ky = targetY[j]
        var runningMin: Float = .infinity
        for t in 0..<sampleCount {
          if previous[t] < runningMin { runningMin = previous[t] }
          let dx = samples[2 * t] - kx, dy = samples[2 * t + 1] - ky
          current[t] = runningMin + dx * dx + dy * dy
        }
        swap(&previous, &current)
      }
    }
    let lastIndex = 2 * (sampleCount - 1)
    let endDX = samples[lastIndex] - targetX[keyCount - 1]
    let endDY = samples[lastIndex + 1] - targetY[keyCount - 1]
    var bestBeforeEnd: Float = .infinity
    for t in 0..<sampleCount where previous[t] < bestBeforeEnd { bestBeforeEnd = previous[t] }
    return Double(bestBeforeEnd + endDX * endDX + endDY * endDY)
  }

  private func elasticAlignmentMetrics(
    keys: UnsafeBufferPointer<UInt8>,
    salientCorners: [SalientCorner],
    alignWeight: Double, cornerWeight: Double
  ) -> (fit: Double, alignMean: Double) {
    let keyCount = keys.count
    guard keyCount >= 2 else { return (0, 0) }
    let cut = Float(parameters.cornerCut)
    var targetX = [Float](repeating: 0, count: keyCount)
    var targetY = [Float](repeating: 0, count: keyCount)
    for j in 0..<keyCount {
      let keyIndex = Int(keys[j])
      let x = keyX[keyIndex], y = keyY[keyIndex]
      if cut > 0, j > 0, j < keyCount - 1 {
        let before = Int(keys[j - 1]), after = Int(keys[j + 1])
        let inX = keyX[before] - x, inY = keyY[before] - y
        let outX = keyX[after] - x, outY = keyY[after] - y
        let inLength = (inX * inX + inY * inY).squareRoot()
        let outLength = (outX * outX + outY * outY).squareRoot()
        if inLength > 0, outLength > 0 {
          let reach = cut * min(inLength, outLength)
          let fromX = x + inX * (reach / inLength), fromY = y + inY * (reach / inLength)
          let toX = x + outX * (reach / outLength), toY = y + outY * (reach / outLength)
          targetX[j] = 0.25 * fromX + 0.5 * x + 0.25 * toX
          targetY[j] = 0.25 * fromY + 0.5 * y + 0.25 * toY
          continue
        }
      }
      targetX[j] = x
      targetY[j] = y
    }
    let alignTotal = SwipeDecoder.monotonicAlignmentTotal(
      targetX: targetX, targetY: targetY, samples: pathSamples, sampleCount: SwipeDecoder.sampleCount
    )
    var cornerMiss: Double = 0
    if !salientCorners.isEmpty, cornerWeight > 0 {
      for corner in salientCorners {
        var nearestSq: Float = .infinity
        for j in 0..<keyCount {
          let dx = corner.x - targetX[j], dy = corner.y - targetY[j]
          let d2 = dx * dx + dy * dy
          if d2 < nearestSq { nearestSq = d2 }
        }
        let excess = max(0, nearestSq - 0.12)
        cornerMiss += Double(corner.weight * excess)
      }
    }
    return (-(alignWeight * alignTotal + cornerWeight * cornerMiss), alignTotal / Double(keyCount))
  }

  // MARK: Open-vocabulary CTC + compound decoding

  /// Compact character 4-gram language model built lazily from the mapped lexicon for
  /// open-vocabulary CTC beam search and double-letter restoration.
  private final class CharacterLanguageModel {
    let boundary: UInt8
    private let alphabetSize: Int
    private var unigram: [Double] = []
    private var biCounts: [UInt32: Int] = [:]
    private var biTotals: [UInt32: Int] = [:]
    private var triCounts: [UInt32: Int] = [:]
    private var triTotals: [UInt32: Int] = [:]
    private var quadCounts: [UInt32: Int] = [:]
    private var quadTotals: [UInt32: Int] = [:]

    init(lexicon: TypingLexicon, keyByCode: [UInt16: UInt8], keyCount: Int) {
      let b = UInt8(min(keyCount, 60))
      boundary = b
      alphabetSize = Int(b) + 1
      var uni = [Int](repeating: 1, count: alphabetSize)
      var uniTotal = alphabetSize

      // Scan common words in the lexicon to learn language-specific character phonotactics.
      let limit = lexicon.wordCount
      var keys: [UInt8] = []
      keys.reserveCapacity(32)
      for id in 1..<limit {
        let freq = lexicon.log10Frequency(id)
        guard freq > -5.5 else { continue }
        let word = lexicon.word(id)
        let codes = lexicon.key(of: word)
        guard codes.count >= 2, codes.count <= 24 else { continue }
        keys.removeAll(keepingCapacity: true)
        var valid = true
        for code in codes {
          guard let k = keyByCode[code], k < b else { valid = false; break }
          keys.append(k)
        }
        guard valid else { continue }
        let weight = max(1, Int(((freq + 6.0) * 3.0).rounded()))
        var c1 = b, c2 = b, c3 = b
        for k in keys {
          uni[Int(k)] += weight
          uniTotal += weight
          add(c1: c1, c2: c2, c3: c3, next: k, weight: weight)
          c1 = c2; c2 = c3; c3 = k
        }
        add(c1: c1, c2: c2, c3: c3, next: b, weight: weight)
      }
      unigram = uni.map { log10(Double($0) / Double(uniTotal)) }
    }

    private func add(c1: UInt8, c2: UInt8, c3: UInt8, next: UInt8, weight: Int) {
      let k2 = UInt32(c3)
      biTotals[k2, default: 0] += weight
      biCounts[(k2 << 6) | UInt32(next), default: 0] += weight

      let k3 = (UInt32(c2) << 6) | UInt32(c3)
      triTotals[k3, default: 0] += weight
      triCounts[(k3 << 6) | UInt32(next), default: 0] += weight

      let k4 = (UInt32(c1) << 12) | k3
      quadTotals[k4, default: 0] += weight
      quadCounts[(k4 << 6) | UInt32(next), default: 0] += weight
    }

    /// Smoothed stupid-backoff log10 P(next | c1, c2, c3).
    func log10P(next: UInt8, c1: UInt8, c2: UInt8, c3: UInt8) -> Double {
      let k2 = UInt32(c3)
      let k3 = (UInt32(c2) << 6) | k2
      let k4 = (UInt32(c1) << 12) | k3
      if let tot = quadTotals[k4], tot >= 4, let cnt = quadCounts[(k4 << 6) | UInt32(next)], cnt > 0 {
        return log10(Double(cnt) / Double(tot))
      }
      if let tot = triTotals[k3], tot >= 3, let cnt = triCounts[(k3 << 6) | UInt32(next)], cnt > 0 {
        return log10(0.45 * Double(cnt) / Double(tot))
      }
      if let tot = biTotals[k2], tot > 0, let cnt = biCounts[(k2 << 6) | UInt32(next)], cnt > 0 {
        return log10(0.20 * Double(cnt) / Double(tot))
      }
      let idx = Int(next)
      return (idx < unigram.count ? unigram[idx] : -2.0) - 1.1
    }

    /// Total and per-character log10 probability of `keys` (bounded by start/end sentinels).
    func score(_ keys: [UInt8]) -> (total: Double, meanPerChar: Double) {
      guard !keys.isEmpty else { return (-100, -100) }
      var c1 = boundary, c2 = boundary, c3 = boundary
      var total = 0.0
      for k in keys {
        total += log10P(next: k, c1: c1, c2: c2, c3: c3)
        c1 = c2; c2 = c3; c3 = k
      }
      total += log10P(next: boundary, c1: c1, c2: c2, c3: c3)
      return (total, total / Double(keys.count + 1))
    }
  }

  private func ensureCharLM() -> CharacterLanguageModel {
    if let existing = charLM { return existing }
    let built = CharacterLanguageModel(lexicon: lexicon, keyByCode: keyByCode, keyCount: keyX.count)
    charLM = built
    return built
  }

  private func wordString(fromKeys keys: [UInt8]) -> String {
    var units: [UInt16] = []
    units.reserveCapacity(keys.count)
    for k in keys {
      let idx = Int(k)
      guard idx < keyCode.count else { continue }
      units.append(keyCode[idx])
    }
    return String(utf16CodeUnits: units, count: units.count)
  }

  private static let vowelCodes: Set<UInt16> = Set("aeiouyäöüáéíóúàèìòùâêîôû".utf16)

  private static func hasVowel(_ word: String) -> Bool {
    word.lowercased().utf16.contains { vowelCodes.contains($0) }
  }

  /// Looks up a lexicon word matching `keys` directly, with one doubled letter restored,
  /// or with one key snapped to a close neighbour key.
  private func matchLexiconPart(_ keys: [UInt8], minFreq: Double = -5.4) -> (word: String, freq: Double)? {
    guard keys.count >= 3 else { return nil }
    func lookup(_ seq: [UInt8]) -> (word: String, freq: Double)? {
      var codes: [UInt16] = []
      codes.reserveCapacity(seq.count)
      for k in seq {
        guard Int(k) < keyCode.count else { return nil }
        codes.append(keyCode[Int(k)])
      }
      let ids = lexicon.ids(forKey: codes)
      guard let first = ids.first else { return nil }
      let freq = lexicon.log10Frequency(first)
      guard freq >= minFreq else { return nil }
      let w = lexicon.word(first)
      guard !w.contains("'"), SwipeDecoder.hasVowel(w) else { return nil }
      return (w.lowercased(), freq)
    }
    if let exact = lookup(keys) { return exact }
    // Swipe paths collapse double letters.
    var best: (word: String, freq: Double)?
    for i in keys.indices {
      var expanded = keys
      expanded.insert(keys[i], at: i)
      if let hit = lookup(expanded), best == nil || hit.freq > best!.freq {
        best = hit
      }
    }
    if let best { return best }
    // Single close-neighbour snap for CTC near-misses.
    for i in keys.indices {
      let orig = Int(keys[i])
      let ox = keyX[orig], oy = keyY[orig]
      for k in 0..<keyX.count where k != orig && keyCode[k] != 0x27 {
        let dx = keyX[k] - ox, dy = keyY[k] - oy
        guard dx * dx + dy * dy <= 1.35 else { continue }
        var swapped = keys
        swapped[i] = UInt8(k)
        if let hit = lookup(swapped), best == nil || hit.freq > best!.freq {
          best = hit
        }
      }
    }
    return best
  }

  /// Language-specific regular suffixes for open-vocabulary inflection snapping and extension.
  private func inflectionRules() -> (
    beamSuffixes: [String],
    tailConfigs: [(suffix: String, dropE: Bool, tailFracs: [Double])]
  ) {
    switch language {
    case .english:
      return (
        ["s", "es", "ed", "d", "ing", "er", "ers", "ly"],
        [
          ("s", false, [0.07, 0.14]), ("d", false, [0.07, 0.14]), ("ed", true, [0.16, 0.24]),
          ("es", false, [0.16, 0.24]), ("ing", true, [0.24, 0.34]), ("er", true, [0.16, 0.24]),
          ("ly", false, [0.16, 0.24]),
        ]
      )
    case .german:
      return (
        ["en", "er", "es", "em", "e", "s", "n", "ung"],
        [
          ("e", false, [0.07, 0.14]), ("n", false, [0.07, 0.14]), ("s", false, [0.07, 0.14]),
          ("en", false, [0.14, 0.22]), ("er", false, [0.14, 0.22]), ("es", false, [0.14, 0.22]),
          ("ung", false, [0.22, 0.32]),
        ]
      )
    case .spanish:
      return (
        ["s", "es", "ado", "ido", "ando", "iendo", "mente"],
        [
          ("s", false, [0.07, 0.14]), ("es", false, [0.14, 0.22]),
          ("ado", false, [0.22, 0.32]), ("ido", false, [0.22, 0.32]),
        ]
      )
    case .french:
      return (
        ["s", "es", "er", "ez", "ant", "ment"],
        [
          ("s", false, [0.07, 0.14]), ("es", false, [0.14, 0.22]),
          ("er", false, [0.14, 0.22]), ("ez", false, [0.14, 0.22]),
        ]
      )
    }
  }

  /// Runs CTC-style multi-scale corner encoding + prefix beam search over the trajectory,
  /// plus double-letter restoration, inflectional extension, and 2-word lexicon compound search.
  private func decodeOpenVocabulary(
    points: [Float], count: Int, pathLength: Float,
    starts: [UInt8], ends: [UInt8],
    evidence: Float, cutoff: Float,
    salientCorners: [SalientCorner],
    bestLexiconFit: Double,
    bestLexiconMSE: Double,
    bestLexiconEndSq: Double
  ) -> [(score: Double, word: String, folded: String)] {
    let lm = ensureCharLM()
    let languageWeight = parameters.languageWeight

    // Step 1: resample to T frames scaled to path length so long paths keep consistent resolution.
    let frameCount = min(64, max(24, Int((pathLength * 2.5).rounded())))
    var frames = [Float](repeating: 0, count: 2 * frameCount)
    _ = points.withUnsafeBufferPointer { src in
      frames.withUnsafeMutableBufferPointer { dst in
        SwipeDecoder.resampleTo(src.baseAddress!, count: count, into: dst.baseAddress!, sampleCount: frameCount)
      }
    }

    // Step 2: multi-scale curvature over the resampled frames.
    let sharpness = frames.withUnsafeBufferPointer {
      SwipeDecoder.curvatureSharpness(points: $0.baseAddress!, count: frameCount, maxWindow: 3)
    }
    var isPeak = [Bool](repeating: false, count: frameCount)
    for t in 2..<(frameCount - 2) {
      let s = sharpness[t]
      if s > 0.14, s >= sharpness[t - 1], s >= sharpness[t + 1], s >= sharpness[t - 2], s > sharpness[t + 2] {
        isPeak[t] = true
      }
    }

    // Step 3: CTC prefix beam search with character 4-gram LM.
    let lmWeight = 0.42
    struct Beam {
      var keys: [UInt8]
      var pBlank: Double
      var pNonBlank: Double
      var lmScore: Double
      func total(lmWeight: Double) -> Double { SwipeDecoder.logAdd(pBlank, pNonBlank) + lmWeight * lmScore }
    }
    let beamWidth = 32
    let keyCount = keyX.count
    let invTwoSigmaSq: Double = 1.0 / (2.0 * 0.34 * 0.34)

    let emptyKeys: [UInt8] = []
    var beams: [[UInt8]: Beam] = [emptyKeys: Beam(keys: emptyKeys, pBlank: 0, pNonBlank: -1e9, lmScore: 0)]
    var nearby: [(key: UInt8, logit: Double)] = []
    nearby.reserveCapacity(8)

    for t in 0..<frameCount {
      let fx = frames[2 * t], fy = frames[2 * t + 1]
      nearby.removeAll(keepingCapacity: true)
      for k in 0..<keyCount {
        // Ignore apostrophe key for open-vocabulary sounding out.
        if keyCode[k] == 0x27 { continue }
        let dx = Double(fx - keyX[k]), dy = Double(fy - keyY[k])
        let d2 = dx * dx + dy * dy
        if d2 <= 1.44 {
          nearby.append((UInt8(k), -d2 * invTwoSigmaSq))
        }
      }
      if nearby.count > 5 {
        nearby.sort { $0.logit > $1.logit }
        nearby.removeLast(nearby.count - 5)
      }
      let isEndpoint = t == 0 || t == frameCount - 1
      let blankLogit: Double
      if isEndpoint {
        blankLogit = -1e9
      } else if isPeak[t] {
        blankLogit = -0.7 - 2.4 * Double(sharpness[t])
      } else {
        blankLogit = 1.45 - 1.5 * Double(sharpness[t])
      }

      // Log-softmax normalization across blank + nearby keys.
      var maxLogit = blankLogit
      for item in nearby where item.logit > maxLogit { maxLogit = item.logit }
      var sumExp = blankLogit > -1e8 ? exp(blankLogit - maxLogit) : 0
      for item in nearby { sumExp += exp(item.logit - maxLogit) }
      guard sumExp > 0 else { continue }
      let logZ = maxLogit + log(sumExp)
      let logBlank = blankLogit - logZ

      var nextBeams: [[UInt8]: Beam] = [:]
      nextBeams.reserveCapacity(beamWidth * 4)

      for (_, beam) in beams {
        let pAny = SwipeDecoder.logAdd(beam.pBlank, beam.pNonBlank)
        // 1. Emit blank
        if !isEndpoint {
          let pb = pAny + logBlank
          if var existing = nextBeams[beam.keys] {
            existing.pBlank = SwipeDecoder.logAdd(existing.pBlank, pb)
            nextBeams[beam.keys] = existing
          } else {
            nextBeams[beam.keys] = Beam(keys: beam.keys, pBlank: pb, pNonBlank: -1e9, lmScore: beam.lmScore)
          }
        }
        // 2. Emit character key
        for item in nearby {
          let logEmit = item.logit - logZ
          let k = item.key
          if beam.keys.last == k {
            // Stay on same character (repeat without blank; at endpoint also allow staying).
            let pnb = (isEndpoint ? pAny : beam.pNonBlank) + logEmit
            if var existing = nextBeams[beam.keys] {
              existing.pNonBlank = SwipeDecoder.logAdd(existing.pNonBlank, pnb)
              nextBeams[beam.keys] = existing
            } else {
              nextBeams[beam.keys] = Beam(keys: beam.keys, pBlank: -1e9, pNonBlank: pnb, lmScore: beam.lmScore)
            }
          } else {
            guard beam.keys.count < 24 else { continue }
            var extended = beam.keys
            extended.append(k)
            let pnb = pAny + logEmit
            if var existing = nextBeams[extended] {
              existing.pNonBlank = SwipeDecoder.logAdd(existing.pNonBlank, pnb)
              nextBeams[extended] = existing
            } else {
              let n = beam.keys.count
              let c3 = n >= 1 ? beam.keys[n - 1] : lm.boundary
              let c2 = n >= 2 ? beam.keys[n - 2] : lm.boundary
              let c1 = n >= 3 ? beam.keys[n - 3] : lm.boundary
              let deltaLM = lm.log10P(next: k, c1: c1, c2: c2, c3: c3) * 2.302585
              nextBeams[extended] = Beam(keys: extended, pBlank: -1e9, pNonBlank: pnb, lmScore: beam.lmScore + deltaLM)
            }
          }
        }
      }

      if nextBeams.count > beamWidth {
        let sorted = nextBeams.values.sorted { $0.total(lmWeight: lmWeight) > $1.total(lmWeight: lmWeight) }
        var pruned: [[UInt8]: Beam] = [:]
        pruned.reserveCapacity(beamWidth)
        for b in sorted.prefix(beamWidth) { pruned[b.keys] = b }
        beams = pruned
      } else {
        beams = nextBeams
      }
    }

    // Add end-of-word LM score to beams.
    var finished: [(keys: [UInt8], ctcScore: Double)] = []
    for beam in beams.values where beam.keys.count >= 3 {
      let n = beam.keys.count
      let c3 = beam.keys[n - 1]
      let c2 = n >= 2 ? beam.keys[n - 2] : lm.boundary
      let c1 = n >= 3 ? beam.keys[n - 3] : lm.boundary
      let endLM = lm.log10P(next: lm.boundary, c1: c1, c2: c2, c3: c3) * 2.302585
      finished.append((beam.keys, beam.total(lmWeight: lmWeight) + lmWeight * endLM))
    }
    finished.sort { $0.ctcScore > $1.ctcScore }

    // Step 4: collect candidate OOV spellings from CTC beams, double-letter expansions,
    // compound snapping, inflectional suffixes, and direct trajectory compound splits.
    enum OOVKind { case compound(Double), inflection(Double), novel(Double) }
    var candidateMap: [String: (keys: [UInt8], kind: OOVKind)] = [:]

    func offer(_ word: String, keys: [UInt8], kind: OOVKind) {
      guard word.count >= 4 else { return }
      // Skip words already present in the bundled lexicon.
      let codes = lexicon.key(of: word)
      if lexicon.ids(forKey: codes).contains(where: { lexicon.word($0).lowercased() == word }) { return }
      if let existing = candidateMap[word] {
        // Prefer compound/inflection prior over pure novel prior for the same word.
        switch (existing.kind, kind) {
        case (.novel, .compound), (.novel, .inflection):
          candidateMap[word] = (keys, kind)
        case (.compound(let oldP), .compound(let newP)) where newP > oldP:
          candidateMap[word] = (keys, kind)
        default: break
        }
        return
      }
      candidateMap[word] = (keys, kind)
    }

    let rules = inflectionRules()
    let commonSuffixes = rules.beamSuffixes
    for entry in finished.prefix(18) {
      let rawKeys = entry.keys
      let baseLM = lm.score(rawKeys)
      let baseWord = wordString(fromKeys: rawKeys)
      offer(baseWord, keys: rawKeys, kind: .novel(baseLM.meanPerChar))

      // Double-letter restoration: try doubling any position where char LM improves.
      var bestDouble: (word: String, keys: [UInt8], total: Double, mean: Double)?
      for i in rawKeys.indices {
        var expanded = rawKeys
        expanded.insert(rawKeys[i], at: i)
        let s = lm.score(expanded)
        if s.total > baseLM.total + 0.15, bestDouble == nil || s.total > bestDouble!.total {
          bestDouble = (wordString(fromKeys: expanded), rawKeys, s.total, s.meanPerChar)
        }
      }
      if let dbl = bestDouble {
        offer(dbl.word, keys: dbl.keys, kind: .novel(dbl.mean))
      }

      // Inflection snapping: check if CTC beam is known lexicon stem + regular suffix.
      for suffix in commonSuffixes where baseWord.count > suffix.count + 2 && baseWord.hasSuffix(suffix) {
        let stemStr = String(baseWord.dropLast(suffix.count))
        let stemsToTry = language == .english ? [stemStr, stemStr + "e"] : [stemStr]
        for candidateStem in stemsToTry {
          let stemCodes = lexicon.key(of: candidateStem)
          if let id = lexicon.ids(forKey: stemCodes).first, lexicon.log10Frequency(id) > -5.8 {
            let prior = max(-6.8, lexicon.log10Frequency(id) - 1.6)
            offer(baseWord, keys: rawKeys, kind: .inflection(prior))
            break
          }
        }
      }

      // Compound snapping: split CTC beam into two known lexicon words (at least 3 letters each).
      let partMinFreq = bestLexiconFit > -1e8 ? -5.6 : -7.2
      if (language == .english || language == .german), rawKeys.count >= 6 {
        for cut in 3...(rawKeys.count - 3) {
          let leftKeys = Array(rawKeys[..<cut])
          let rightKeys = Array(rawKeys[cut...])
          if let left = matchLexiconPart(leftKeys, minFreq: partMinFreq),
            let right = matchLexiconPart(rightKeys, minFreq: partMinFreq)
          {
            // Avoid accidental doubled boundary when left already ends with right's first letter.
            if left.word.last == right.word.first,
              left.word.dropLast().last != left.word.last,
              lexicon.ids(forKey: lexicon.key(of: String(left.word.dropLast()))).first != nil
            { continue }
            let joined = left.word + right.word
            var joinedKeys: [UInt8] = []
            for code in lexicon.key(of: joined) {
              if let k = keyByCode[code], joinedKeys.last != k { joinedKeys.append(k) }
            }
            let avgFreq = 0.5 * (left.freq + right.freq)
            let prior = max(-6.5, -5.6 + 0.35 * (avgFreq + 4.5))
            offer(joined, keys: joinedKeys, kind: .compound(prior))
          }
        }
      }
    }

    // Inflectional extension: check if the path is a lexicon stem followed by a regular suffix.
    if pathLength >= 3.0 {
      let subSamples = 12
      var stemSub = [Float](repeating: 0, count: 2 * subSamples)
      let lastPeak = (4..<(frameCount - 2)).last(where: { isPeak[$0] })
      for cfg in rules.tailConfigs {
        guard let lastUnit = cfg.suffix.utf16.last, let suffixEndKey = keyByCode[lastUnit],
          ends.contains(suffixEndKey)
        else { continue }
        var splits: [Int] = cfg.tailFracs.map { max(4, min(frameCount - 2, Int(Double(frameCount - 1) * (1.0 - $0)))) }
        if cfg.suffix.count == 1, let lastPeak, !splits.contains(lastPeak) { splits.append(lastPeak) }
        for split in splits {
          let stemLen = frames.withUnsafeBufferPointer { src in
            stemSub.withUnsafeMutableBufferPointer { dst in
              SwipeDecoder.resampleTo(src.baseAddress!, count: split + 1, into: dst.baseAddress!, sampleCount: subSamples)
            }
          }
          guard stemLen >= 1.2 else { continue }
          let stemEnds = keys(near: frames[2 * split], frames[2 * split + 1], within: 1.2)
          guard !stemEnds.isEmpty else { continue }
          let stems = matchSubpath(
            subSamples: stemSub, sampleCount: subSamples, subLength: stemLen,
            starts: starts, ends: stemEnds, limit: 4
          )
          for st in stems where st.word.count >= 3 {
            let forms: [String] = (cfg.dropE && st.word.hasSuffix("e"))
              ? [String(st.word.dropLast()) + cfg.suffix, st.word + cfg.suffix]
              : [st.word + cfg.suffix]
            for form in forms {
              var formKeys: [UInt8] = []
              for code in lexicon.key(of: form) {
                if let k = keyByCode[code], formKeys.last != k { formKeys.append(k) }
              }
              let prior = max(-6.4, st.freq - 0.8)
              offer(form, keys: formKeys, kind: .inflection(prior))
            }
          }
        }
      }
    }

    // Direct 2-word trajectory compound search (English and German form closed compounds).
    if (language == .english || language == .german), pathLength >= 4.0 {
      var splitFrames: [Int] = []
      for t in 5..<(frameCount - 6) where isPeak[t] { splitFrames.append(t) }
      if splitFrames.count < 5 {
        for frac in [0.30, 0.40, 0.50, 0.60, 0.70] {
          let t = Int(Double(frameCount - 1) * frac)
          if !splitFrames.contains(t) { splitFrames.append(t) }
        }
      }
      if splitFrames.count > 14 {
        splitFrames.sort { sharpness[$0] > sharpness[$1] }
        splitFrames = Array(splitFrames.prefix(14))
      }
      let subSamples = 12
      var leftSub = [Float](repeating: 0, count: 2 * subSamples)
      var rightSub = [Float](repeating: 0, count: 2 * subSamples)
      for split in splitFrames {
        let leftCount = split + 1
        guard leftCount >= 4 else { continue }
        let leftLen = frames.withUnsafeBufferPointer { src in
          leftSub.withUnsafeMutableBufferPointer { dst in
            SwipeDecoder.resampleTo(src.baseAddress!, count: leftCount, into: dst.baseAddress!, sampleCount: subSamples)
          }
        }
        guard leftLen >= 0.8 else { continue }
        let leftEnds = keys(near: frames[2 * split], frames[2 * split + 1], within: 1.0)
        guard !leftEnds.isEmpty else { continue }
        let leftWords = matchSubpath(
          subSamples: leftSub, sampleCount: subSamples, subLength: leftLen,
          starts: starts, ends: leftEnds, limit: 4
        )
        guard !leftWords.isEmpty else { continue }

        // Find the next salient corner (or small step forward) where the second word begins.
        var nextCandidates: [Int] = []
        if let nextPeak = (split + 2 ..< frameCount - 3).first(where: { isPeak[$0] }) {
          nextCandidates.append(nextPeak)
        }
        let stepRight = min(frameCount - 4, split + 3)
        if !nextCandidates.contains(stepRight) { nextCandidates.append(stepRight) }
        if !nextCandidates.contains(split) { nextCandidates.append(split) }

        for rightStart in nextCandidates {
          let rightCount = frameCount - rightStart
          guard rightCount >= 4 else { continue }
          let rightLen = frames.withUnsafeBufferPointer { src in
            rightSub.withUnsafeMutableBufferPointer { dst in
              SwipeDecoder.resampleTo(src.baseAddress! + 2 * rightStart, count: rightCount, into: dst.baseAddress!, sampleCount: subSamples)
            }
          }
          guard rightLen >= 0.8 else { continue }
          let rightStarts = keys(near: frames[2 * rightStart], frames[2 * rightStart + 1], within: 1.0)
          guard !rightStarts.isEmpty else { continue }
          let rightWords = matchSubpath(
            subSamples: rightSub, sampleCount: subSamples, subLength: rightLen,
            starts: rightStarts, ends: ends, limit: 4
          )
          for lw in leftWords where lw.word.count >= 3 && SwipeDecoder.hasVowel(lw.word) {
            for rw in rightWords where rw.word.count >= 3 && SwipeDecoder.hasVowel(rw.word) {
              if bestLexiconFit > -1e8, (lw.freq < -5.6 || rw.freq < -5.6) { continue }
              let joined = lw.word + rw.word
              var joinedKeys = lw.keys
              for k in rw.keys where joinedKeys.last != k { joinedKeys.append(k) }
              let avgFreq = 0.5 * (lw.freq + rw.freq)
              let prior = max(-6.5, -5.6 + 0.35 * (avgFreq + 4.5))
              offer(joined, keys: joinedKeys, kind: .compound(prior))
            }
          }
        }
      }
    }

    // Step 5: score every OOV candidate with the exact same hybrid SHARK2 + elastic model,
    // applying strict absolute & relative geometric gates so known words and random noise
    // paths never emit OOV gibberish.
    var results: [(score: Double, word: String, folded: String)] = []
    let hasLexicon = bestLexiconFit > -1e8
    let longPathSlack = pathLength >= 30.0 ? 0.55 : (pathLength >= 20.0 ? 0.28 : (pathLength >= 14.0 ? 0.14 : 0.0))
    // For long paths, 32 uniform samples can skip short 1-pitch legs; verify key alignment
    // against the higher-resolution frames using the shared monotonic DP.
    func frameAlignMean(_ keys: [UInt8]) -> Double {
      guard keys.count >= 2 else { return 0 }
      let targetX = keys.map { keyX[Int($0)] }
      let targetY = keys.map { keyY[Int($0)] }
      let total = frames.withUnsafeBufferPointer {
        SwipeDecoder.monotonicAlignmentTotal(
          targetX: targetX, targetY: targetY, samples: $0.baseAddress!, sampleCount: frameCount
        )
      }
      return total / Double(keys.count)
    }

    for (word, info) in candidateMap {
      guard let scored = scoreCustomKeys(
        info.keys, evidence: evidence, cutoff: cutoff, salientCorners: salientCorners
      ) else { continue }
      let effectiveAlign = pathLength >= 18.0 ? min(scored.alignMean, frameAlignMean(info.keys)) : scored.alignMean
      let prior: Double
      switch info.kind {
      case .compound(let compoundPrior):
        if hasLexicon {
          guard scored.meanSqErr <= 0.17,
            effectiveAlign <= 0.17,
            scored.fit > bestLexiconFit + 4.0,
            scored.meanSqErr < bestLexiconMSE * 0.50
          else { continue }
        }
        guard scored.meanSqErr <= 0.26 + longPathSlack,
          effectiveAlign <= 0.24 + longPathSlack,
          scored.endsSq <= 0.45
        else { continue }
        prior = compoundPrior
      case .inflection(let inflPrior):
        if hasLexicon {
          let fixesEndpoint = bestLexiconEndSq > 0.55 && scored.endsSq < 0.22
          guard scored.meanSqErr <= 0.16,
            effectiveAlign <= 0.16,
            scored.fit > bestLexiconFit + (fixesEndpoint ? 2.5 : 3.8),
            fixesEndpoint || scored.meanSqErr < bestLexiconMSE * 0.55
          else { continue }
        }
        guard scored.meanSqErr <= 0.24 + longPathSlack,
          effectiveAlign <= 0.20 + longPathSlack,
          scored.endsSq <= 0.40
        else { continue }
        prior = inflPrior
      case .novel(let meanPerChar):
        // Pure novel words only compete when no lexicon word fits the path cleanly at all,
        // so real dictionary words ("message", "this", "please") are never displaced.
        if hasLexicon {
          guard bestLexiconMSE > 0.65,
            scored.fit > bestLexiconFit + 5.0,
            scored.meanSqErr < bestLexiconMSE * 0.42
          else { continue }
        }
        let maxMSE = hasLexicon ? 0.13 : (word.count <= 6 ? 0.15 : 0.24 + longPathSlack)
        let maxAlign = hasLexicon ? 0.13 : (word.count <= 6 ? 0.15 : 0.22 + longPathSlack)
        let lmFloor = hasLexicon ? -1.55 : (word.count <= 6 ? -1.45 : -2.25)
        guard SwipeDecoder.hasVowel(word),
          meanPerChar >= lmFloor,
          scored.meanSqErr <= maxMSE,
          effectiveAlign <= maxAlign,
          scored.endsSq <= 0.35
        else { continue }
        prior = max(-8.5, -7.2 + 1.5 * (meanPerChar + 1.2))
      }
      let total = scored.fit + languageWeight * prior
      results.append((total, word, word))
    }
    return results
  }

  /// Fast subpath matcher used by direct 2-word compound decoding against the existing buckets.
  private func matchSubpath(
    subSamples: [Float], sampleCount: Int, subLength: Float,
    starts: [UInt8], ends: [UInt8], limit: Int
  ) -> [(word: String, keys: [UInt8], freq: Double, score: Double)] {
    let shortest = subLength * 0.60 - 0.9
    let longest = subLength * 1.50 + 0.9
    let cutoff = 0.95 * Float(sampleCount)
    var tempSamples = [Float](repeating: 0, count: 2 * sampleCount)
    var best: [(word: String, keys: [UInt8], freq: Double, score: Double)] = []

    for first in starts {
      buildIndex(firstKey: first)
      for last in ends {
        guard let bucket = buckets[Int(first) << 8 | Int(last)] else { continue }
        var lo = 0, hi = bucket.count
        while lo < hi {
          let mid = (lo + hi) / 2
          if bucket[mid].length < shortest { lo = mid + 1 } else { hi = mid }
        }
        var idx = lo
        while idx < bucket.count, bucket[idx].length <= longest {
          let entry = bucket[idx]
          idx += 1
          let node = Int(entry.node)
          let firstID = lexicon.terminals(of: node).lowerBound
          let freq = lexicon.log10Frequency(firstID)
          guard freq >= -7.2 else { continue }
          // Resample entry's polyline to `sampleCount` points.
          let keyCount = Int(entry.keyCount)
          let start = Int(entry.keysStart)
          var poly = [Float](repeating: 0, count: 2 * keyCount)
          for j in 0..<keyCount {
            let k = Int(entryKeys[start + j])
            poly[2 * j] = keyX[k]
            poly[2 * j + 1] = keyY[k]
          }
          poly.withUnsafeBufferPointer { src in
            tempSamples.withUnsafeMutableBufferPointer { dst in
              _ = SwipeDecoder.resampleTo(src.baseAddress!, count: keyCount, into: dst.baseAddress!, sampleCount: sampleCount)
            }
          }
          var sumSq: Float = 0
          var s = 0
          while s < sampleCount, sumSq <= cutoff {
            let dx = subSamples[2 * s] - tempSamples[2 * s]
            let dy = subSamples[2 * s + 1] - tempSamples[2 * s + 1]
            sumSq += dx * dx + dy * dy
            s += 1
          }
          guard sumSq <= cutoff else { continue }
          let mse = Double(sumSq / Float(sampleCount))
          let score = -8.0 * mse + 1.2 * freq
          if best.count < limit || score > best[best.count - 1].score {
            let word = lexicon.word(firstID).lowercased()
            guard !word.contains("'"), word.count >= 2 else { continue }
            let kSlice = Array(entryKeys[start..<(start + keyCount)])
            let pos = best.firstIndex { $0.score < score } ?? best.count
            best.insert((word, kSlice, freq, score), at: pos)
            if best.count > limit { best.removeLast() }
          }
        }
      }
    }
    return best
  }

  @inline(__always)
  private static func logAdd(_ a: Double, _ b: Double) -> Double {
    if a <= -1e8 { return b }
    if b <= -1e8 { return a }
    let m = max(a, b)
    return m + log(exp(a - m) + exp(b - m))
  }

  // MARK: Index

  private func keys(near x: Float, _ y: Float, within radius: Float) -> [UInt8] {
    var found: [UInt8] = []
    for key in 0..<keyX.count {
      let dx = keyX[key] - x, dy = keyY[key] - y
      if dx * dx + dy * dy <= radius * radius { found.append(UInt8(key)) }
    }
    return found
  }

  private func buildIndex(firstKey: UInt8) {
    guard builtFirstKeys.insert(firstKey).inserted else { return }
    var touched = Set<Int>()
    var keys: [UInt8] = []
    let root = TypingLexicon.root
    let start = lexicon.firstChild(of: root)
    for child in start..<(start + lexicon.childCount(of: root))
    where keyByCode[lexicon.character(of: child)] == firstKey {
      keys.removeAll(keepingCapacity: true)
      visit(child, keys: &keys, length: 0, touched: &touched)
    }
    for bucket in touched {
      buckets[bucket]?.sort { $0.length < $1.length }
    }
  }

  private func visit(_ node: Int, keys: inout [UInt8], length: Float, touched: inout Set<Int>) {
    // A word with a letter the layout can't type (a digit, a hyphen) can't be swiped, nor
    // can anything longer that starts with it.
    guard let key = keyByCode[lexicon.character(of: node)], keys.count < SwipeDecoder.longestWord else { return }
    var length = length
    let pushed = keys.last != key
    if pushed {
      if let last = keys.last {
        let dx = keyX[Int(key)] - keyX[Int(last)], dy = keyY[Int(key)] - keyY[Int(last)]
        length += (dx * dx + dy * dy).squareRoot()
      }
      keys.append(key)
    }
    // One key is a tap, not a swipe.
    if keys.count >= 2, !lexicon.terminals(of: node).isEmpty {
      let bucket = Int(keys[0]) << 8 | Int(key)
      buckets[bucket, default: []].append(
        Entry(node: UInt32(node), keysStart: UInt32(entryKeys.count), length: length, keyCount: UInt8(keys.count))
      )
      entryKeys.append(contentsOf: keys)
      touched.insert(bucket)
    }
    let start = lexicon.firstChild(of: node)
    for child in start..<(start + lexicon.childCount(of: node)) {
      visit(child, keys: &keys, length: length, touched: &touched)
    }
    if pushed { keys.removeLast() }
  }

  // MARK: Templates

  /// Writes the entry's template, resampled, to `templateSamples`.
  private func template(for entry: Entry) {
    let count = Int(entry.keyCount)
    let start = Int(entry.keysStart)
    entryKeys.withUnsafeBufferPointer { keys in
      template(forKeys: UnsafeBufferPointer(start: keys.baseAddress! + start, count: count))
    }
  }

  private func template(forKeys keys: [UInt8]) {
    keys.withUnsafeBufferPointer { template(forKeys: $0) }
  }

  private func template(forKeys keys: UnsafeBufferPointer<UInt8>) {
    let count = keys.count
    let cut = Float(parameters.cornerCut)
    var written = 0
    @inline(__always) func add(_ x: Float, _ y: Float) {
      corners[2 * written] = x
      corners[2 * written + 1] = y
      written += 1
    }
    for index in 0..<count {
      let key = Int(keys[index])
      let x = keyX[key], y = keyY[key]
      guard cut > 0, index > 0, index < count - 1 else {
        add(x, y)
        continue
      }
      let before = Int(keys[index - 1]), after = Int(keys[index + 1])
      let inX = keyX[before] - x, inY = keyY[before] - y
      let outX = keyX[after] - x, outY = keyY[after] - y
      let reach = cut * min((inX * inX + inY * inY).squareRoot(), (outX * outX + outY * outY).squareRoot())
      let inScale = reach / (inX * inX + inY * inY).squareRoot()
      let outScale = reach / (outX * outX + outY * outY).squareRoot()
      let fromX = x + inX * inScale, fromY = y + inY * inScale
      let toX = x + outX * outScale, toY = y + outY * outScale
      // A quadratic curve from one leg to the other, pulled towards the key.
      for step in 0...SwipeDecoder.curveSteps {
        let t = Float(step) / Float(SwipeDecoder.curveSteps)
        let a = (1 - t) * (1 - t), b = 2 * t * (1 - t), c = t * t
        add(a * fromX + b * x + c * toX, a * fromY + b * y + c * toY)
      }
    }
    _ = SwipeDecoder.resample(corners, count: written, into: templateSamples)
  }

  /// Resamples a polyline (x, y pairs) to `sampleCount` points evenly spaced along it and
  /// returns its length.
  @discardableResult
  private static func resample(
    _ points: UnsafePointer<Float>, count: Int, into output: UnsafeMutablePointer<Float>
  ) -> Float {
    resampleTo(points, count: count, into: output, sampleCount: sampleCount)
  }

  @discardableResult
  private static func resampleTo(
    _ points: UnsafePointer<Float>, count: Int, into output: UnsafeMutablePointer<Float>, sampleCount: Int
  ) -> Float {
    var total: Float = 0
    for index in 1..<max(count, 1) {
      let dx = points[2 * index] - points[2 * index - 2], dy = points[2 * index + 1] - points[2 * index - 1]
      total += (dx * dx + dy * dy).squareRoot()
    }
    let step = total / Float(sampleCount - 1)
    output[0] = points[0]
    output[1] = points[1]
    var written = 1
    var segment = 1
    var walked: Float = 0  // Length of the segments before `segment`.
    while written < sampleCount - 1, segment < count, step > 0 {
      let fromX = points[2 * segment - 2], fromY = points[2 * segment - 1]
      let dx = points[2 * segment] - fromX, dy = points[2 * segment + 1] - fromY
      let length = (dx * dx + dy * dy).squareRoot()
      let target = step * Float(written)
      if target <= walked + length, length > 0 {
        let t = (target - walked) / length
        output[2 * written] = fromX + dx * t
        output[2 * written + 1] = fromY + dy * t
        written += 1
      } else {
        walked += length
        segment += 1
      }
    }
    // Rounding can leave the last few unwritten; they belong at the end.
    while written < sampleCount {
      output[2 * written] = points[2 * count - 2]
      output[2 * written + 1] = points[2 * count - 1]
      written += 1
    }
    return total
  }
}

/// Decides whether a touch on the keyboard is a swipe across the letters or a tap. Fed the
/// touch's samples as they arrive; once it answers `.tap` or `.swipe` the answer stays.
struct SwipeGestureClassifier {
  enum Verdict { case undecided, tap, swipe }

  /// A touch that never moves further than this from where it began is a tap, however long
  /// it lasts: fast typists slide a little on every key. In key pitches.
  static let tapSlop: CGFloat = 0.3
  /// A swipe has moved at least this far from where it began, enough to be on another key
  /// from anywhere on the first. In key pitches.
  static let swipeTravel: CGFloat = 0.8
  /// A finger that rests this long before moving is holding the key (for its accents), not
  /// starting a swipe. In seconds.
  static let holdDelay: TimeInterval = 0.3

  private let pitch: CGFloat
  private var start: (point: CGPoint, time: TimeInterval)?
  private(set) var verdict: Verdict

  /// `startsOnLetter`: whether the touch began on a letter key; only those start a swipe.
  init(pitch: CGFloat, startsOnLetter: Bool) {
    self.pitch = pitch
    verdict = startsOnLetter && pitch > 0 ? .undecided : .tap
  }

  @discardableResult
  mutating func add(_ point: CGPoint, at time: TimeInterval) -> Verdict {
    guard verdict == .undecided else { return verdict }
    guard let start else {
      self.start = (point, time)
      return verdict
    }
    let dx = point.x - start.point.x, dy = point.y - start.point.y
    let travel = (dx * dx + dy * dy).squareRoot() / pitch
    if travel <= SwipeGestureClassifier.tapSlop {
      if time - start.time >= SwipeGestureClassifier.holdDelay { verdict = .tap }
    } else if travel >= SwipeGestureClassifier.swipeTravel {
      verdict = .swipe
    }
    return verdict
  }

  /// Another finger came down while this one was undecided: two-thumb typing, where the
  /// next key is hit before the last is let go.
  mutating func otherTouchBegan() {
    if verdict == .undecided { verdict = .tap }
  }

  /// The finger lifted; anything not yet a swipe was a tap.
  @discardableResult
  mutating func end() -> Verdict {
    if verdict == .undecided { verdict = .tap }
    return verdict
  }

  /// A whole touch at once.
  static func isSwipe(
    samples: [(point: CGPoint, time: TimeInterval)], pitch: CGFloat, startsOnLetter: Bool
  ) -> Bool {
    var classifier = SwipeGestureClassifier(pitch: pitch, startsOnLetter: startsOnLetter)
    for sample in samples { classifier.add(sample.point, at: sample.time) }
    return classifier.end() == .swipe
  }
}
