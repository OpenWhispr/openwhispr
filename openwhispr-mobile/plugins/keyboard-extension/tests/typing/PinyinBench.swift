import Foundation

/// The Chinese benchmarks' data and helpers. A sentence is its words with their pinyin, nil for
/// a token that is typed as it is (punctuation, digits, Latin).
struct PinyinBenchData {
  typealias Token = (form: String, reading: [UInt16]?)

  let environment: BenchEnvironment
  let lexicon: TypingLexicon
  let geometry: KeyGeometry
  /// "zh" for the treebank sentences, "zh-chat" for the everyday ones.
  let set: String

  init(_ environment: BenchEnvironment, chat: Bool) {
    self.environment = environment
    lexicon = environment.lexicon()
    geometry = environment.geometry()
    set = chat ? "zh-chat" : "zh"
  }

  func decoder() -> PinyinDecoder {
    let decoder = PinyinDecoder(lexicon: lexicon, geometry: geometry)
    for (name, value) in environment.overrides where !PinyinBenchData.ownSettings.contains(name) {
      decoder.parameters.set(name, value)
    }
    return decoder
  }

  /// `name=value` arguments that are the benchmark's own, not the decoder's.
  static let ownSettings: Set<String> = ["noise"]

  func sentences() -> [[Token]] {
    environment.lines("sentences.\(set).\(environment.split).tsv").compactMap { line in
      let columns = line.split(separator: "\t", omittingEmptySubsequences: false)
      guard columns.count == 2 else { return nil }
      let forms = columns[0].split(separator: " "), readings = columns[1].split(separator: " ")
      guard forms.count == readings.count else { return nil }
      return zip(forms, readings).map { (String($0), $1 == "-" ? nil : Array($1.utf16)) }
    }
  }

  /// The runs of words between tokens that are typed as they are, each with what the
  /// keyboard knows before it: the start of a sentence, or nothing after a comma.
  func clauses(of sentence: [Token]) -> [(previousID: Int?, words: [(form: String, reading: [UInt16])])] {
    var result: [(previousID: Int?, words: [(form: String, reading: [UInt16])])] = []
    var current: [(form: String, reading: [UInt16])] = []
    var before: Int? = TypingLexicon.sentenceStart
    for token in sentence {
      if let reading = token.reading {
        current.append((token.form, reading))
        continue
      }
      if !current.isEmpty { result.append((before, current)) }
      current = []
      before = token.form.last.map { "。！？；…!?;".contains($0) } == true ? TypingLexicon.sentenceStart : nil
    }
    if !current.isEmpty { result.append((before, current)) }
    return result
  }

  static func distance(_ a: [Character], _ b: [Character]) -> Int {
    guard !a.isEmpty else { return b.count }
    guard !b.isEmpty else { return a.count }
    var row = Array(0...b.count)
    for i in 1...a.count {
      var diagonal = row[0]
      row[0] = i
      for j in 1...b.count {
        let above = row[j]
        row[j] = min(above + 1, row[j - 1] + 1, diagonal + (a[i - 1] == b[j - 1] ? 0 : 1))
        diagonal = above
      }
    }
    return row[b.count]
  }

  static func summary(_ times: [Double]) -> String {
    let sorted = times.sorted()
    let mean = sorted.reduce(0, +) / Double(max(sorted.count, 1))
    let p95 = sorted.isEmpty ? 0 : sorted[min(sorted.count - 1, Int(Double(sorted.count) * 0.95))]
    return String(format: "mean %.2f ms  p95 %.2f ms  max %.2f ms", mean, p95, sorted.last ?? 0)
  }
}

/// Pinyin typed without a slip: how much of the text comes out as the right characters.
/// Twice over: a whole clause typed before anything is picked, the hardest way to use the
/// keyboard, and word by word, each word picked before the next is typed.
enum PinyinBench {
  static func run(_ environment: BenchEnvironment, chat: Bool, verbose: Bool) {
    let data = PinyinBenchData(environment, chat: chat)
    let lexicon = data.lexicon, decoder = data.decoder()
    var clauses = 0, clausesRight = 0, characters = 0, characterErrors = 0
    var words = 0, unknown = 0, top1 = 0, top3 = 0, top5 = 0, listed = 0
    var times: [Double] = []

    for sentence in data.sentences() {
      for clause in data.clauses(of: sentence) {
        let gold = clause.words.map(\.form).joined()
        let letters = clause.words.flatMap(\.reading)
        let started = DispatchTime.now().uptimeNanoseconds
        let decoding = decoder.decode(letters: letters, previousID: clause.previousID)
        times.append(Double(DispatchTime.now().uptimeNanoseconds - started) / 1e6)
        let best = decoding.candidates.first?.text ?? ""
        clauses += 1
        characters += gold.count
        let errors = PinyinBenchData.distance(Array(best), Array(gold))
        characterErrors += errors
        if errors == 0 { clausesRight += 1 } else if verbose { print("CLAUSE \(gold) → \(best)") }

        var previousID = clause.previousID
        for word in clause.words {
          words += 1
          let id = lexicon.id(of: word.form)
          if id == nil { unknown += 1 }
          let candidates = decoder.decode(letters: word.reading, previousID: previousID).candidates.map(\.text)
          if let rank = candidates.firstIndex(of: word.form) {
            listed += 1
            if rank == 0 { top1 += 1 }
            if rank < 3 { top3 += 1 }
            if rank < 5 { top5 += 1 }
          }
          if verbose, candidates.first != word.form {
            print("WORD \(word.form) → \(candidates.prefix(5).joined(separator: " "))")
          }
          previousID = id
        }
      }
    }
    print("Pinyin \(data.set) \(environment.split): \(clauses) clauses, \(characters) characters, \(words) words (\(percent(unknown, words)) not in the lexicon)")
    print("  whole clause  characters wrong \(percent(characterErrors, characters))  clauses right \(percent(clausesRight, clauses))")
    print("  word by word  top-1 \(percent(top1, words))  top-3 \(percent(top3, words))  top-5 \(percent(top5, words))  offered \(percent(listed, words))")
    print("  decode a clause  \(PinyinBenchData.summary(times))")
  }
}

/// One slip in a word's pinyin (tests/benchmarks/typos.zh-qwerty.*.tsv): how often the word
/// still comes first, beside how often it does when typed right, which is the most a slip
/// can be repaired to since many words share a reading.
enum PinyinTyposBench {
  static func run(_ environment: BenchEnvironment, verbose: Bool) {
    let data = PinyinBenchData(environment, chat: false)
    let lexicon = data.lexicon, decoder = data.decoder()
    var rows = 0, clean1 = 0, top1 = 0, top3 = 0, readingRight = 0, known = 0, knownTop1 = 0, knownClean1 = 0
    for line in environment.lines("typos.zh-\(environment.layout.rawValue).\(environment.split).tsv") {
      let fields = line.split(separator: "\t", omittingEmptySubsequences: false).map(String.init)
      guard fields.count == 4 else { continue }
      let previousID: Int?
      switch fields[0] {
      case "^": previousID = TypingLexicon.sentenceStart
      case "": previousID = nil
      default: previousID = fields[0].split(separator: " ").last.flatMap { lexicon.id(of: String($0)) }
      }
      let form = fields[2], reading = Array(fields[3].utf16)
      rows += 1
      let inLexicon = lexicon.id(of: form) != nil
      if inLexicon { known += 1 }
      let clean = decoder.decode(letters: reading, previousID: previousID).candidates.first?.text == form
      if clean {
        clean1 += 1
        if inLexicon { knownClean1 += 1 }
      }
      let candidates = decoder.decode(letters: Array(fields[1].utf16), previousID: previousID).candidates
      if candidates.first?.text == form {
        top1 += 1
        if inLexicon { knownTop1 += 1 }
      }
      if candidates.prefix(3).contains(where: { $0.text == form }) { top3 += 1 }
      // The reading was put right, whichever of its words came first.
      if let first = candidates.first, first.consumed == fields[1].utf16.count,
        lexicon.ids(forKey: reading).contains(where: { lexicon.word($0) == first.text })
      {
        readingRight += 1
      }
      if verbose, clean, candidates.first?.text != form {
        print("MISS \(fields[1]) (\(fields[3]) \(form)) → \(candidates.prefix(3).map(\.text).joined(separator: " "))")
      }
    }
    print("Pinyin typos \(environment.split): \(rows) words with one slip (\(percent(known, rows)) in the lexicon)")
    print("  typed right     top-1 \(percent(clean1, rows))")
    print("  with the slip   top-1 \(percent(top1, rows))  top-3 \(percent(top3, rows))  reading put right \(percent(readingRight, rows))")
    print("  of the words that come first when typed right, still first with the slip: \(percent(top1, clean1))")
    print("  in-lexicon      typed right \(percent(knownClean1, known))  with the slip \(percent(knownTop1, known))")
  }
}

/// Every letter of the sentences tapped at its key's centre plus Gaussian noise, a clause at
/// a time: the characters that come out wrong with fixed targets and exact reading, with the
/// dynamic targets, and with the decoder reading slips too.
enum PinyinTapsBench {
  static func run(_ environment: BenchEnvironment, chat: Bool, verbose: Bool) {
    let data = PinyinBenchData(environment, chat: chat)
    let lexicon = data.lexicon, geometry = data.geometry
    let noise = (environment.overrides["noise"] ?? 0.25) * Double(geometry.keySize.width)
    let model = HitTargetModel(lexicon: lexicon, geometry: geometry)
    let full = data.decoder()
    let exact = data.decoder()
    exact.parameters.allowsSlips = false
    var generator = SeededGenerator(seed: environment.split == "test" ? 0x7A95_7E57 : 0x7A95_D0E5)
    var characters = 0, cleanErrors = 0, fixedErrors = 0, dynamicErrors = 0, fullErrors = 0
    var letters = 0, fixedWrong = 0, dynamicWrong = 0
    var times: [Double] = []

    for sentence in data.sentences() {
      for clause in data.clauses(of: sentence) {
        let gold = Array(clause.words.map(\.form).joined())
        let intended = clause.words.flatMap(\.reading)
        characters += gold.count
        cleanErrors += PinyinBenchData.distance(Array(full.decode(letters: intended, previousID: clause.previousID).candidates.first?.text ?? ""), gold)

        // The same taps for every reading of them.
        let taps: [CGPoint] = intended.map { code in
          let centre = geometry.centre(code) ?? .zero
          return CGPoint(x: Double(centre.x) + noise * generator.gaussian(), y: Double(centre.y) + noise * generator.gaussian())
        }
        let fixed = taps.enumerated().map { model.fixedLetter(at: $0.element) ?? intended[$0.offset] }
        fixedErrors += PinyinBenchData.distance(Array(exact.decode(letters: fixed, previousID: clause.previousID).candidates.first?.text ?? ""), gold)

        // The dynamic targets go by what the session makes of the letters so far.
        func type(with decoder: PinyinDecoder, passPoints: Bool, count: Bool) -> [Character] {
          let session = PinyinSession(lexicon: lexicon, decoder: decoder)
          session.resync(before: clause.previousID == TypingLexicon.sentenceStart ? "" : "，")
          var committed = ""
          for (index, tap) in taps.enumerated() {
            let started = DispatchTime.now().uptimeNanoseconds
            let context = session.nextLetterContext()
            let letter = model.letter(at: tap, prefix: context.prefix, previousID: context.previousID) ?? intended[index]
            if !session.insert(letter, at: passPoints ? tap : nil) {
              while session.isComposing {
                committed += session.commitBest() ?? session.commitRaw()
              }
              session.insert(letter, at: passPoints ? tap : nil)
            }
            if count {
              _ = session.candidates()
              times.append(Double(DispatchTime.now().uptimeNanoseconds - started) / 1e6)
              letters += 1
              if fixed[index] != intended[index] { fixedWrong += 1 }
              if letter != intended[index] { dynamicWrong += 1 }
            }
          }
          while session.isComposing {
            committed += session.commitBest() ?? session.commitRaw()
          }
          return Array(committed)
        }
        dynamicErrors += PinyinBenchData.distance(type(with: exact, passPoints: false, count: false), gold)
        let typed = type(with: full, passPoints: true, count: true)
        let errors = PinyinBenchData.distance(typed, gold)
        fullErrors += errors
        if verbose, errors > 0 { print("TAPS \(String(gold)) → \(String(typed))") }
      }
    }
    print(String(format: "Pinyin taps %@ %@, noise %.2f of a key: %d characters, %d letters", data.set, environment.split, noise / Double(geometry.keySize.width), characters, letters))
    print("  letters wrong    fixed targets \(percent(fixedWrong, letters))  dynamic \(percent(dynamicWrong, letters))")
    print("  characters wrong typed without noise \(percent(cleanErrors, characters))")
    print("  characters wrong fixed \(percent(fixedErrors, characters))  dynamic only \(percent(dynamicErrors, characters))  full \(percent(fullErrors, characters))")
    print("  a key press (targets and decoding)  \(PinyinBenchData.summary(times))")
  }
}

/// Swipes the pinyin of every word of the swipe list once, as `SwipeBench` does for the
/// other languages. A word comes first only if it is the likeliest of those that share its
/// reading, so the reading alone is counted too.
enum PinyinSwipeBench {
  static func run(_ environment: BenchEnvironment, verbose: Bool) {
    let data = PinyinBenchData(environment, chat: false)
    let lexicon = data.lexicon, geometry = data.geometry
    let decoder = SwipeDecoder(lexicon: lexicon, geometry: geometry)
    for (name, value) in environment.overrides { decoder.parameters.set(name, value) }
    var generator = SeededGenerator(seed: SwipeBench.seed(for: environment.split))
    var words = 0, missing = 0, top1 = 0, top3 = 0, reading1 = 0
    var weight = 0.0, weightedTop1 = 0.0, weightedTop3 = 0.0, weightedReading1 = 0.0
    var times: [Double] = []
    for line in environment.lines("swipe-words.zh.tsv") {
      let fields = line.split(separator: "\t")
      guard fields.count == 3, let count = Double(fields[1]) else { continue }
      let word = String(fields[0]), reading = Array(fields[2].utf16)
      words += 1
      weight += count
      let path = SwipeSimulator.path(forKey: reading, geometry: geometry, generator: &generator)
      let sharers = lexicon.ids(forKey: reading).map { lexicon.word($0) }
      guard sharers.contains(word), let path else {
        missing += 1
        if verbose { print("MISSING \(word) \(String(fields[2]))") }
        continue
      }
      let started = DispatchTime.now().uptimeNanoseconds
      let candidates = decoder.decode(path: path, previousID: nil, limit: 3)
      times.append(Double(DispatchTime.now().uptimeNanoseconds - started) / 1e6)
      if candidates.first == word {
        top1 += 1
        weightedTop1 += count
      }
      if candidates.contains(word) {
        top3 += 1
        weightedTop3 += count
      }
      if let first = candidates.first, sharers.contains(first) {
        reading1 += 1
        weightedReading1 += count
      } else if verbose {
        print("MISS \(word) \(String(fields[2])) → \(candidates.joined(separator: " "))")
      }
    }
    print("Pinyin swipe \(environment.split): \(words) words, \(missing) not in the lexicon under that reading (counted as failures)")
    print(String(format: "  weighted  reading top-1 %.2f%%  word top-1 %.2f%%  top-3 %.2f%%", 100 * weightedReading1 / weight, 100 * weightedTop1 / weight, 100 * weightedTop3 / weight))
    print("  uniform   reading top-1 \(percent(reading1, words))  word top-1 \(percent(top1, words))  top-3 \(percent(top3, words))")
    print("  decode    \(PinyinBenchData.summary(times))")
  }
}

/// Swipes every word of the sentences in its place, with the word before it known.
enum PinyinSwipeSentencesBench {
  static func run(_ environment: BenchEnvironment, chat: Bool, verbose: Bool) {
    let data = PinyinBenchData(environment, chat: chat)
    let lexicon = data.lexicon, geometry = data.geometry
    let decoder = SwipeDecoder(lexicon: lexicon, geometry: geometry)
    for (name, value) in environment.overrides { decoder.parameters.set(name, value) }
    var generator = SeededGenerator(seed: SwipeBench.seed(for: environment.split) ^ 0x5E17)
    var words = 0, missing = 0, top1 = 0, top3 = 0, reading1 = 0
    var times: [Double] = []
    for sentence in data.sentences() {
      for clause in data.clauses(of: sentence) {
        var previousID = clause.previousID
        for word in clause.words {
          defer { previousID = lexicon.id(of: word.form) }
          // One key is a tap.
          guard Set(word.reading).count >= 2,
            let path = SwipeSimulator.path(forKey: word.reading, geometry: geometry, generator: &generator)
          else { continue }
          words += 1
          let sharers = lexicon.ids(forKey: word.reading).map { lexicon.word($0) }
          if !sharers.contains(word.form) { missing += 1 }
          let started = DispatchTime.now().uptimeNanoseconds
          let candidates = decoder.decode(path: path, previousID: previousID, limit: 3)
          times.append(Double(DispatchTime.now().uptimeNanoseconds - started) / 1e6)
          if candidates.first == word.form { top1 += 1 }
          if candidates.contains(word.form) { top3 += 1 }
          if let first = candidates.first, sharers.contains(first) { reading1 += 1 }
          if verbose, candidates.first != word.form { print("MISS \(word.form) → \(candidates.joined(separator: " "))") }
        }
      }
    }
    print("Pinyin swipe in sentences \(data.set) \(environment.split): \(words) words, \(percent(missing, words)) not in the lexicon under their reading")
    print("  reading top-1 \(percent(reading1, words))  word top-1 \(percent(top1, words))  top-3 \(percent(top3, words))")
    print("  decode   \(PinyinBenchData.summary(times))")
  }
}

/// Hit targets, as `TargetsBench` measures them: every letter tapped with noise of a quarter
/// of a key, read with the fixed targets and the dynamic ones.
enum PinyinTargetsBench {
  static func run(_ environment: BenchEnvironment, chat: Bool) {
    let data = PinyinBenchData(environment, chat: chat)
    let lexicon = data.lexicon, geometry = data.geometry
    let model = HitTargetModel(lexicon: lexicon, geometry: geometry)
    for (name, value) in environment.overrides { model.parameters.set(name, value) }
    let decoder = PinyinDecoder(lexicon: lexicon, geometry: geometry)
    guard let seed = TargetsBench.seeds[environment.split] else { fatalError("Expected a split: dev or test") }
    var generator = SeededGenerator(seed: seed)
    let noise = Double(geometry.keySize.width) / 4
    var taps = 0, fixedWrong = 0, dynamicWrong = 0, broken = 0
    for sentence in data.sentences() {
      for clause in data.clauses(of: sentence) {
        let session = PinyinSession(lexicon: lexicon, decoder: decoder)
        session.resync(before: clause.previousID == TypingLexicon.sentenceStart ? "" : "，")
        for code in clause.words.flatMap(\.reading) {
          guard let centre = geometry.centre(code) else { continue }
          let point = CGPoint(x: Double(centre.x) + noise * generator.gaussian(), y: Double(centre.y) + noise * generator.gaussian())
          let context = session.nextLetterContext()
          let fixed = model.fixedLetter(at: point)
          let dynamic = model.letter(at: point, prefix: context.prefix, previousID: context.previousID)
          taps += 1
          if fixed != code { fixedWrong += 1 }
          if dynamic != code {
            dynamicWrong += 1
            if fixed == code { broken += 1 }
          }
          // The letters before are the ones meant, as in `TargetsBench`.
          if !session.insert(code) {
            while session.isComposing {
              _ = session.commitBest() ?? session.commitRaw()
            }
            session.insert(code)
          }
        }
      }
    }
    let reduction = fixedWrong == 0 ? 0 : 100 * Double(fixedWrong - dynamicWrong) / Double(fixedWrong)
    print(
      "Pinyin targets \(data.set) \(environment.split): \(taps) taps, fixed \(percent(fixedWrong, taps)) wrong (\(fixedWrong)), "
        + "dynamic \(percent(dynamicWrong, taps)) wrong (\(dynamicWrong)), " + String(format: "reduction %.1f%%, ", reduction)
        + "\(broken) right taps made wrong"
    )
  }
}
