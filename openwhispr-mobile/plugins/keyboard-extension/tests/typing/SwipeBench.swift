import Foundation

extension SwipeParameters {
  /// For tuning runs: `name=value` on the command line.
  mutating func set(_ name: String, _ value: Double) {
    switch name {
    case "endRadius": endRadius = value
    case "shortestRatio": shortestRatio = value
    case "longestRatio": longestRatio = value
    case "lengthSlack": lengthSlack = value
    case "shapeWeight": shapeWeight = value
    case "offsetWeight": offsetWeight = value
    case "lengthEvidence": lengthEvidence = value
    case "farthest": farthest = value
    case "languageWeight": languageWeight = value
    case "cornerCut": cornerCut = value
    case "endWeight": endWeight = value
    case "alignWeight": alignWeight = value
    case "cornerWeight": cornerWeight = value
    case "sharkBlend": sharkBlend = value
    case "supplementaryFrequency": supplementaryFrequency = value
    case "maxSupplementaryWords": maxSupplementaryWords = Int(value)
    case "oovTriggerMSE": oovTriggerMSE = value
    case "oovTriggerEndSq": oovTriggerEndSq = value
    case "openVocabularyEnabled": openVocabularyEnabled = value != 0
    default: fatalError("Unknown parameter \(name)")
    }
  }
}

/// A finger's path across the keys of a word, as the swipe benchmark and tests draw it.
enum SwipeSimulator {
  /// The path for `word`, or nil when a letter has no key. Each key is aimed at with Gaussian
  /// noise (`noise` key widths, standard deviation), corners are cut, and the finger is
  /// sampled at 60–120 Hz while its speed varies by ±30%.
  static func path(
    for word: String, geometry: KeyGeometry, noise: Double = 0.2, folding: Bool = false,
    generator: inout SeededGenerator
  ) -> [CGPoint]? {
    var aims: [CGPoint] = []
    var lastKey: CGPoint?
    // `folding`: the keyboard has no accent keys, so an accented letter is swiped over its
    // plain one (`TypingLexicon.foldsAccents`).
    for code in TypingLexicon.key(of: word, folding: folding) {
      guard let centre = geometry.centre(code) else { return nil }
      // A double letter is one stop on its key.
      if let lastKey, lastKey.x == centre.x, lastKey.y == centre.y { continue }
      lastKey = centre
      let spread = noise * Double(geometry.keySize.width)
      aims.append(CGPoint(
        x: Double(centre.x) + spread * generator.gaussian(), y: Double(centre.y) + spread * generator.gaussian()
      ))
    }
    guard !aims.isEmpty else { return nil }

    // The line the finger follows: straight between aims, each corner replaced by a curve
    // that starts and ends 10–40% of the shorter leg away from it.
    var line: [CGPoint] = [aims[0]]
    for index in aims.indices.dropFirst().dropLast() {
      let before = aims[index - 1], corner = aims[index], after = aims[index + 1]
      let inLength = distance(before, corner), outLength = distance(corner, after)
      let reach = (0.1 + 0.3 * generator.unit()) * min(inLength, outLength)
      guard inLength > 0, outLength > 0 else {
        line.append(corner)
        continue
      }
      let from = mix(corner, before, reach / inLength), to = mix(corner, after, reach / outLength)
      for step in 0...8 {
        let t = Double(step) / 8
        let a = (1 - t) * (1 - t), b = 2 * t * (1 - t), c = t * t
        line.append(CGPoint(
          x: a * Double(from.x) + b * Double(corner.x) + c * Double(to.x),
          y: a * Double(from.y) + b * Double(corner.y) + c * Double(to.y)
        ))
      }
    }
    if aims.count > 1 { line.append(aims[aims.count - 1]) }

    // Walk the line at about 25 keys a second, the speed swinging ±30% along the way.
    let interval = 1 / (60 + 60 * generator.unit())
    let baseSpeed = 25 * Double(geometry.pitch)
    let phase = 2 * Double.pi * generator.unit()
    let wavelength = (3 + 5 * generator.unit()) * Double(geometry.pitch)
    var samples: [CGPoint] = [line[0]]
    var segment = 1
    var along = 0.0  // Distance into the current segment.
    var travelled = 0.0
    while segment < line.count {
      var step = baseSpeed * (1 + 0.3 * sin(phase + 2 * .pi * travelled / wavelength)) * interval
      travelled += step
      while segment < line.count {
        let length = distance(line[segment - 1], line[segment])
        if along + step <= length {
          along += step
          samples.append(mix(line[segment - 1], line[segment], length > 0 ? along / length : 0))
          break
        }
        step -= length - along
        along = 0
        segment += 1
      }
    }
    // The finger lifts where the path ends, between two samples.
    if line.count > 1 { samples.append(line[line.count - 1]) }
    return samples
  }

  private static func distance(_ a: CGPoint, _ b: CGPoint) -> Double {
    let dx = Double(a.x - b.x), dy = Double(a.y - b.y)
    return (dx * dx + dy * dy).squareRoot()
  }

  private static func mix(_ a: CGPoint, _ b: CGPoint, _ t: Double) -> CGPoint {
    CGPoint(x: Double(a.x) + (Double(b.x) - Double(a.x)) * t, y: Double(a.y) + (Double(b.y) - Double(a.y)) * t)
  }
}

/// Swipes every word of the swipe list once and counts how often the decoder gets it back.
enum SwipeBench {
  /// Dev is for tuning, test for reporting; the word list is the same.
  static func seed(for split: String) -> UInt64 {
    switch split {
    case "dev": return 0x5EED_0001_D0E5_CAFE
    case "test": return 0x7E57_0002_BEEF_F00D
    default: fatalError("Expected dev or test, not \(split)")
    }
  }

  static func run(_ environment: BenchEnvironment, verbose: Bool) {
    let lexicon = environment.lexicon()
    let geometry = environment.geometry()
    let decoder = SwipeDecoder(lexicon: lexicon, geometry: geometry, language: environment.language)
    for (name, value) in environment.overrides { decoder.parameters.set(name, value) }
    var generator = SeededGenerator(seed: seed(for: environment.split))
    // Both lists are lower-case ("john", "sie"), and capitals are the caller's job, so
    // results are compared without regard to case.

    var words = 0, top1 = 0, top3 = 0, missing = 0
    var weight = 0.0, weightedTop1 = 0.0, weightedTop3 = 0.0
    // Words that share their path with a likelier word ("está" with "esta", "it's" with
    // "its"): without a sentence, no decoder can put them first.
    var sharedWeight = 0.0, sharedTop1 = 0.0
    var times: [Double] = []
    for line in environment.lines("swipe-words.\(environment.language.rawValue).tsv") {
      let fields = line.split(separator: "\t")
      guard fields.count == 2, let count = Double(fields[1]) else { continue }
      let word = String(fields[0])
      words += 1
      weight += count
      // Drawn even for a word the lexicon lacks, so every word's path stays the same when
      // the lexicon changes.
      let path = SwipeSimulator.path(for: word, geometry: geometry, folding: lexicon.foldsAccents, generator: &generator)
      let known = lexicon.ids(forKey: lexicon.key(of: word)).contains { lexicon.word($0).lowercased() == word }
      guard known, let path else {
        missing += 1
        if verbose { print("MISSING \(word)") }
        continue
      }
      let started = DispatchTime.now().uptimeNanoseconds
      let decoded = decoder.decode(path: path, limit: 3)
      times.append(Double(DispatchTime.now().uptimeNanoseconds - started) / 1e6)
      let candidates = decoded.map { $0.lowercased() }
      let shared = lexicon.ids(forKey: lexicon.key(of: word)).first.map { lexicon.word($0).lowercased() != word } ?? false
      if shared { sharedWeight += count }
      if candidates.first == word {
        top1 += 1
        weightedTop1 += count
        if shared { sharedTop1 += count }
      }
      if candidates.contains(word) {
        top3 += 1
        weightedTop3 += count
      } else if verbose {
        print("MISS \(word) → \(candidates.joined(separator: " "))")
      }
      if verbose, candidates.first != word, candidates.contains(word) {
        print("SECOND \(word) → \(candidates.joined(separator: " "))")
      }
    }

    times.sort()
    let mean = times.reduce(0, +) / Double(max(times.count, 1))
    let p95 = times.isEmpty ? 0 : times[min(times.count - 1, Int(Double(times.count) * 0.95))]
    print("Swipe \(environment.language.rawValue)/\(environment.layout.rawValue) \(environment.split): \(words) words, \(missing) not in the lexicon (counted as failures)")
    print(String(format: "  weighted  top-1 %.2f%%  top-3 %.2f%%", 100 * weightedTop1 / weight, 100 * weightedTop3 / weight))
    print(String(
      format: "  weighted  top-1 %.2f%% of the words with a path of their own (%.2f%% of the weight is words whose path a likelier word shares)",
      100 * (weightedTop1 - sharedTop1) / (weight - sharedWeight), 100 * sharedWeight / weight
    ))
    print("  uniform   top-1 \(percent(top1, words))  top-3 \(percent(top3, words))")
    print(String(format: "  decode    mean %.2f ms  p95 %.2f ms  max %.2f ms", mean, p95, times.last ?? 0))
  }
}

/// Swipes every word of the benchmark sentences in its place, so the decoder has the word
/// before it to go on, as it does in the keyboard. The word list above has no sentences, and
/// words that share a path ("its" and "it's"; "esta" and "está", "ou" and "où", of which
/// Spanish and French have many among their commonest words) can only be told apart by one.
enum SwipeSentencesBench {
  static func run(_ environment: BenchEnvironment, verbose: Bool) {
    let lexicon = environment.lexicon()
    let geometry = environment.geometry()
    let decoder = SwipeDecoder(lexicon: lexicon, geometry: geometry, language: environment.language)
    for (name, value) in environment.overrides { decoder.parameters.set(name, value) }
    var generator = SeededGenerator(seed: SwipeBench.seed(for: environment.split) ^ 0x5E17)
    let elisions = environment.language.elisions
    let edges = CharacterSet.punctuationCharacters.union(.symbols)
    var words = 0, top1 = 0, top3 = 0, missing = 0
    var inLexTop1 = 0, inLexTop3 = 0, oovTop1 = 0, oovTop3 = 0
    var times: [Double] = []

    for sentence in environment.lines("sentences.\(environment.language.rawValue).\(environment.split).txt") {
      var previousID: Int? = TypingLexicon.sentenceStart
      for token in sentence.split(separator: " ") {
        defer { previousID = TargetsBench.previous(after: token, lexicon: lexicon, elisions: elisions) }
        var word = token.trimmingCharacters(in: edges.subtracting(CharacterSet(charactersIn: "'\u{2019}")))
          .replacingOccurrences(of: "\u{2019}", with: "'")
        var before = previousID
        // What follows an elision is the word that is swiped; the elision is typed.
        while let apostrophe = word.firstIndex(of: "'"), elisions.contains(word[..<apostrophe].lowercased()) {
          before = lexicon.id(of: word[..<apostrophe].lowercased() + "'")
          word = String(word[word.index(after: apostrophe)...])
        }
        word = word.trimmingCharacters(in: CharacterSet(charactersIn: "'"))
        // Shouting is typed, and one key is a tap.
        guard word.count >= 2, word.allSatisfy({ $0.isLetter || $0 == "'" }), !(word.count > 1 && word == word.uppercased()),
          let path = SwipeSimulator.path(for: word, geometry: geometry, folding: lexicon.foldsAccents, generator: &generator),
          Set(lexicon.key(of: word)).count >= 2
        else { continue }
        let lower = word.lowercased()
        words += 1
        let inLexicon = lexicon.ids(forKey: lexicon.key(of: word)).contains(where: { lexicon.word($0).lowercased() == lower })
        if !inLexicon { missing += 1 }
        let started = DispatchTime.now().uptimeNanoseconds
        let candidates = decoder.decode(path: path, previousID: before, limit: 3).map { $0.lowercased() }
        times.append(Double(DispatchTime.now().uptimeNanoseconds - started) / 1e6)
        if candidates.first == lower {
          top1 += 1
          if inLexicon { inLexTop1 += 1 } else { oovTop1 += 1 }
        }
        if candidates.contains(lower) {
          top3 += 1
          if inLexicon { inLexTop3 += 1 } else { oovTop3 += 1 }
        }
        if verbose, candidates.first != lower {
          print("\(inLexicon ? "" : "OOV-")\(candidates.contains(lower) ? "SECOND" : "MISS") \(lower) → \(candidates.joined(separator: " "))")
        }
      }
    }
    times.sort()
    let mean = times.reduce(0, +) / Double(max(times.count, 1))
    let p95 = times.isEmpty ? 0 : times[min(times.count - 1, Int(Double(times.count) * 0.95))]
    print("Swipe in sentences \(environment.language.rawValue)/\(environment.layout.rawValue) \(environment.split): \(words) words, \(percent(missing, words)) not in the lexicon")
    print("  overall  top-1 \(percent(top1, words))  top-3 \(percent(top3, words))")
    print("  in-lex   top-1 \(percent(inLexTop1, words - missing))  top-3 \(percent(inLexTop3, words - missing))")
    print("  oov      top-1 \(percent(oovTop1, missing)) (\(oovTop1)/\(missing))  top-3 \(percent(oovTop3, missing)) (\(oovTop3)/\(missing))")
    print(String(format: "  decode   mean %.2f ms  p95 %.2f ms  max %.2f ms", mean, p95, times.last ?? 0))
  }
}

/// Benchmarks swiping unfamiliar / out-of-vocabulary compounds and novel words that are not in
/// the bundled lexicon. Runs at standard 0.20 key-width noise unless overridden with `noise=...`.
enum SwipeOOVBench {
  static let englishNovelWords = [
    "superwall", "openwhispr", "substack", "autoscroll", "retyping", "cockerspaniel",
    "kraxton", "velora", "zephyra", "nordex", "vibecoding", "voiceover",
    "backchannel", "codebase", "screencast", "workstream", "deepfake", "microblog",
    "playtest", "sidequest", "timeblock", "wireframe", "daydreaming", "brainfreeze",
  ]

  static func run(_ environment: BenchEnvironment, verbose: Bool) {
    let lexicon = environment.lexicon()
    let geometry = environment.geometry()
    let decoder = SwipeDecoder(lexicon: lexicon, geometry: geometry, language: environment.language)
    let noise = environment.overrides["noise"] ?? 0.2
    for (name, value) in environment.overrides where name != "noise" {
      decoder.parameters.set(name, value)
    }
    var generator = SeededGenerator(seed: SwipeBench.seed(for: environment.split) ^ 0x00F0_00F0)

    let novel = environment.language == .english
      ? englishNovelWords.filter { word in
        !lexicon.ids(forKey: lexicon.key(of: word)).contains { lexicon.word($0).lowercased() == word }
      }
      : []

    if !novel.isEmpty {
      var top1 = 0, top3 = 0
      for word in novel {
        guard let path = SwipeSimulator.path(for: word, geometry: geometry, noise: noise, folding: lexicon.foldsAccents, generator: &generator) else { continue }
        let decoded = decoder.decode(path: path, limit: 3).map { $0.lowercased() }
        if decoded.first == word { top1 += 1 }
        if decoded.contains(word) { top3 += 1 }
        if verbose || decoded.first != word {
          print("  \(decoded.first == word ? "ok  " : (decoded.contains(word) ? "2nd " : "MISS")) \(word) → \(decoded)")
        }
      }
      print(String(format: "Swipe OOV novel (%@/%@, noise=%.2f, openVocab=%@): top-1 %@ (%d/%d)  top-3 %@ (%d/%d)",
        environment.language.rawValue, environment.layout.rawValue, noise,
        decoder.parameters.openVocabularyEnabled ? "on" : "off",
        percent(top1, novel.count), top1, novel.count, percent(top3, novel.count), top3, novel.count
      ))
    }
  }
}

/// Real swipes recorded on a phone (tests/benchmarks/swipe-traces.real.<lang>.jsonl): each
/// line has the word that was meant, the key positions at the time and the finger's path.
/// The simulated benchmark says whether the decoder works; this says whether it works on
/// fingers.
enum SwipeRealBench {
  static func run(_ environment: BenchEnvironment, verbose: Bool) {
    let lexicon = environment.lexicon()
    var top1 = 0, top3 = 0, total = 0
    for line in environment.lines("swipe-traces.real.\(environment.language.rawValue).jsonl") {
      guard let record = (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any],
        let intended = record["intended"] as? String,
        let rawCentres = record["centres"] as? [String: [Double]],
        let points = record["points"] as? [[Double]],
        let pitch = record["pitch"] as? Double, let rowPitch = record["rowPitch"] as? Double
      else { continue }
      var centres: [Character: CGPoint] = [:]
      for (letter, point) in rawCentres where point.count == 2 {
        if let character = letter.first { centres[character] = CGPoint(x: point[0], y: point[1]) }
      }
      let geometry = KeyGeometry(
        centres: centres, pitch: CGFloat(pitch), keySize: CGSize(width: pitch - 6, height: rowPitch - 11),
        rowPitch: CGFloat(rowPitch)
      )
      let decoder = SwipeDecoder(lexicon: lexicon, geometry: geometry, language: environment.language)
      for (name, value) in environment.overrides { decoder.parameters.set(name, value) }
      let path = points.map { CGPoint(x: $0[0], y: $0[1]) }
      let words = decoder.decode(path: path, previous: nil, sentenceStart: false, limit: 3).map { $0.lowercased() }
      total += 1
      if words.first == intended { top1 += 1 }
      if words.contains(intended) { top3 += 1 }
      if verbose || words.first != intended { print("  \(words.first == intended ? "ok  " : "MISS") \(intended) → \(words)") }
    }
    print("real swipes \(environment.language.rawValue): top-1 \(top1)/\(total), top-3 \(top3)/\(total)")
  }
}
