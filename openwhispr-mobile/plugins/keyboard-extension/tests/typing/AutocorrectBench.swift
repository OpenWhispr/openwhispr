import Foundation

/// Criterion 4. The candidate generator is the bundled lexicon alone (no UITextChecker), so
/// the figures are the same on every machine.
enum AutocorrectBench {
  /// The text before a word: its context and a space, or none after a French elision
  /// ("l'", "qu'"), which the word follows directly.
  static func before(_ context: String, language: TypingLanguage) -> String {
    guard !context.isEmpty else { return "" }
    if context.hasSuffix("'"), !language.elisions.isEmpty {
      let token = context.split(separator: " ").last ?? ""
      if language.elisions.contains(token.dropLast().lowercased()) {
        return context
      }
    }
    return context + " "
  }

  /// Types `word` after `context` and returns what stands in its place after a space.
  static func typed(
    _ word: String, after context: String, session: TypingSession, centerPoints: Bool = false
  ) -> String {
    session.reset()
    var document = BenchDocument()
    session.noteInserted(context)
    document.text = context
    let geometry = session.corrector.geometry
    for character in word + " " {
      let point: CGPoint?
      if centerPoints, character.isLetter, let code = String(character).lowercased().utf16.first {
        point = geometry.centre(code)
      } else {
        point = nil
      }
      document.apply(session.insert(String(character), at: point))
    }
    return String(document.text.dropFirst(context.count).dropLast())
  }

  /// The length of the longest run of words the two share in order.
  static func commonWords(_ a: [Substring], _ b: [Substring]) -> Int {
    var previous = [Int](repeating: 0, count: b.count + 1)
    for word in a {
      var current = [0]
      current.reserveCapacity(b.count + 1)
      for (index, other) in b.enumerated() {
        current.append(word == other ? previous[index] + 1 : max(previous[index + 1], current[index]))
      }
      previous = current
    }
    return previous[b.count]
  }

  static func run(_ environment: BenchEnvironment, verbose: Bool) {
    let centerPoints = (environment.overrides["centerPoints"] ?? 0) != 0
    var correctorEnv = environment
    correctorEnv.overrides.removeValue(forKey: "centerPoints")
    let corrector = correctorEnv.corrector()
    let session = TypingSession(corrector: corrector)
    session.policy = TypingFieldPolicy(autocorrects: true, suggests: false, learns: false)
    let language = environment.language.rawValue
    let layout = environment.layout.rawValue
    let started = Date()

    /// Whether the lexicon has the word as written: when it doesn't, no setting can produce it.
    func known(_ word: String) -> Bool {
      let ids = corrector.lexicon.ids(forKey: corrector.lexicon.key(of: word))
      return ids.contains { corrector.lexicon.word($0) == word || corrector.lexicon.word($0) == word.lowercased() }
    }

    // Real misspellings, mid-sentence with no usable word before them.
    var right = 0, total = 0, unchanged = 0, missing = 0
    for list in environment.language == .german ? ["misspellings", "misspellings-common"] : ["misspellings"] {
      right = 0; total = 0; unchanged = 0; missing = 0
      for line in environment.lines("\(list).\(language).\(environment.split).tsv") {
        let fields = line.components(separatedBy: "\t")
        guard fields.count == 2 else { continue }
        let result = typed(fields[0], after: "1 ", session: session, centerPoints: centerPoints)
        total += 1
        let inLexicon = known(fields[1])
        if !inLexicon { missing += 1 }
        if result == fields[1] { right += 1 } else if verbose { print("  miss\(inLexicon ? "" : "-oov")  \(fields[0]) → \(result)  (want \(fields[1]))") }
        if result == fields[0] { unchanged += 1 }
      }
      print("\(list) \(language) \(environment.split): top-1 \(percent(right, total)) (\(right)/\(total)), left unchanged \(percent(unchanged, total)), correction not in the lexicon \(percent(missing, total))")
    }

    // Near-miss typos, in their sentence.
    right = 0; total = 0; unchanged = 0; missing = 0
    for line in environment.lines("typos.\(language)-\(layout).\(environment.split).tsv") {
      let fields = line.components(separatedBy: "\t")
      guard fields.count == 3 else { continue }
      let result = typed(fields[1], after: before(fields[0], language: environment.language), session: session, centerPoints: centerPoints)
      total += 1
      let inLexicon = known(fields[2])
      if !inLexicon { missing += 1 }
      if result == fields[2] { right += 1 } else if verbose { print("  typo\(inLexicon ? "" : "-oov")  \(fields[0]) | \(fields[1]) → \(result)  (want \(fields[2]))") }
      if result == fields[1] { unchanged += 1 }
    }
    print("typos \(language)-\(layout) \(environment.split): top-1 \(percent(right, total)) (\(right)/\(total)), left unchanged \(percent(unchanged, total)), intended word not in the lexicon \(percent(missing, total))")

    // Accents: words typed with their plain letters, as a keyboard without accent keys
    // (Spanish, French, German's without umlaut keys) is typed, in their sentence.
    if corrector.lexicon.foldsAccents || corrector.geometry.lacksUmlautKeys {
      right = 0; total = 0; unchanged = 0; missing = 0
      for line in environment.lines("accents.\(language).\(environment.split).tsv") {
        let fields = line.components(separatedBy: "\t")
        guard fields.count == 3 else { continue }
        let result = typed(fields[1], after: before(fields[0], language: environment.language), session: session, centerPoints: centerPoints)
        total += 1
        let inLexicon = known(fields[2])
        if !inLexicon { missing += 1 }
        if result == fields[2] { right += 1 } else if verbose { print("  accent\(inLexicon ? "" : "-oov")  \(fields[0]) | \(fields[1]) → \(result)  (want \(fields[2]))") }
        if result == fields[1] { unchanged += 1 }
      }
      print("accents \(language) \(environment.split): top-1 \(percent(right, total)) (\(right)/\(total)), left unchanged \(percent(unchanged, total)), intended word not in the lexicon \(percent(missing, total))")
    }

    // Over-correction: type every sentence as written and count the words that change. The
    // headline figure is strict: every changed word counts. Changes that only add a capital
    // ("i" → "I", "french" → "French") are also counted on their own, since the source text
    // is informal and a keyboard is meant to make them.
    var changed = 0, words = 0, caseOnly = 0, pronoun = 0
    for sentence in environment.lines("sentences.\(language).\(environment.split).txt") {
      session.reset()
      var document = BenchDocument()
      for character in sentence + " " {
        let point: CGPoint?
        if centerPoints, character.isLetter, let code = String(character).lowercased().utf16.first {
          point = corrector.geometry.centre(code)
        } else {
          point = nil
        }
        document.apply(session.insert(String(character), at: point))
      }
      let original = sentence.split(separator: " ")
      let produced = document.text.split(separator: " ")
      words += original.count
      if original.count == produced.count {
        for (before, after) in zip(original, produced) where before != after {
          changed += 1
          if before.lowercased() == after.lowercased() {
            caseOnly += 1
            if before.lowercased().hasPrefix("i") && (before.count == 1 || before.dropFirst().first == "'" || before.dropFirst().first == "\u{2019}") { pronoun += 1 }
          }
          if verbose { print("  over  \(before) → \(after)") }
        }
      } else {
        // A word split in two (a missed space put back) or joined shifts every later word:
        // the words are lined up first, so it counts as the one word that changed.
        changed += original.count - commonWords(original, produced)
        if verbose { print("  over-split  \(sentence)\n           →  \(document.text)") }
      }
    }
    print("over-correction \(language) \(environment.split): \(percent(changed, words)) of words changed (\(changed)/\(words)); capitalisation only \(percent(caseOnly, words)) (\(caseOnly), of which the pronoun I \(pronoun)); other changes \(percent(changed - caseOnly, words)) (\(changed - caseOnly))")

    // The same sentences typed all in lower case, as in a chat: a word still may gain its
    // capital, but not become another word ("wein" → "sein").
    changed = 0; words = 0
    for sentence in environment.lines("sentences.\(language).\(environment.split).txt") {
      session.reset()
      var document = BenchDocument()
      for character in sentence.lowercased() + " " { document.apply(session.insert(String(character))) }
      let original = sentence.lowercased().split(separator: " ")
      words += original.count
      changed += original.count - commonWords(original, document.text.lowercased().split(separator: " "))
      if verbose, document.text.lowercased() != sentence.lowercased() + " " { print("  over-lower  \(sentence)\n           →  \(document.text)") }
    }
    print("over-correction in lower case \(language) \(environment.split): \(percent(changed, words)) of words became another (\(changed)/\(words))")
    print(String(format: "autocorrect bench took %.1f s", Date().timeIntervalSince(started)))
  }
}

/// End-to-end noisy-tap sentence benchmark: every letter of every sentence is tapped with
/// Gaussian spatial noise around its key centre, routed through HitTargetModel and
/// TypingSession/Autocorrector, and compared word-by-word against the intended sentence.
enum TapSentencesBench {
  static let seeds: [String: UInt64] = ["dev": 0x7A95_D0E5_0001, "test": 0x7A95_7E57_0002]

  static func run(_ environment: BenchEnvironment, verbose: Bool) {
    let language = environment.language.rawValue
    let layout = environment.layout.rawValue
    let noiseLevels: [Double] = environment.overrides["noise"].map { [$0] } ?? [0.0, 0.25, 0.35]
    let passSpatialPoints = (environment.overrides["spatial"] ?? 1) != 0
    let sentences = environment.lines("sentences.\(language).\(environment.split).txt")

    for noiseRatio in noiseLevels {
      let lexicon = environment.lexicon()
      let geometry = environment.geometry()
      let targets = HitTargetModel(lexicon: lexicon, geometry: geometry)
      let corrector = Autocorrector(lexicon: lexicon, language: environment.language, geometry: geometry)
      for (name, value) in environment.overrides where name != "noise" && name != "spatial" {
        corrector.parameters.set(name, value)
      }
      let session = TypingSession(corrector: corrector)
      session.policy = TypingFieldPolicy(autocorrects: true, suggests: false, learns: false)
      guard let seed = seeds[environment.split] else { fatalError("Expected dev or test") }
      var generator = SeededGenerator(seed: seed ^ UInt64((noiseRatio * 1000).rounded()))
      let sigma = noiseRatio * Double(geometry.keySize.width)
      let started = Date()

      var totalWords = 0, fixedWrongWords = 0, dynamicWrongWords = 0, correctedWrongWords = 0
      var correctedWrongIgnoreCase = 0

      for sentence in sentences {
        session.reset()
        var document = BenchDocument()
        var fixedDoc = ""
        var dynamicDoc = ""
        let chars = Array((sentence + " ").map(geometry.plainlyTyped).joined())
        for ch in chars {
          let lower = String(ch).lowercased()
          let isUpper = ch.isLetter && ch.isUppercase
          let codes = lexicon.key(of: lower)
          if ch.isLetter, codes.count == 1, let code = codes.first, let centre = geometry.centresByCode[code] {
            let point = CGPoint(
              x: Double(centre.x) + sigma * generator.gaussian(),
              y: Double(centre.y) + sigma * generator.gaussian()
            )
            let fixedCode = targets.fixedLetter(at: point) ?? code
            let fixedChar = UnicodeScalar(fixedCode).map { isUpper ? String(Character($0)).uppercased() : String(Character($0)) } ?? String(ch)
            fixedDoc += fixedChar

            let ctx = session.nextLetterContext()
            let prevID = ctx.sentenceStart ? TypingLexicon.sentenceStart : ctx.previous.flatMap { lexicon.id(of: $0) }
            let dynCode = targets.letter(at: point, prefix: lexicon.key(of: ctx.prefix), previousID: prevID) ?? fixedCode
            let dynChar = UnicodeScalar(dynCode).map { isUpper ? String(Character($0)).uppercased() : String(Character($0)) } ?? String(ch)
            dynamicDoc += dynChar
            document.apply(session.insert(dynChar, at: passSpatialPoints ? point : nil))
          } else {
            let s = String(ch)
            fixedDoc += s
            dynamicDoc += s
            document.apply(session.insert(s))
          }
        }
        let orig = sentence.split(separator: " ")
        let fixed = fixedDoc.split(separator: " ")
        let dyn = dynamicDoc.split(separator: " ")
        let corr = document.text.split(separator: " ")
        totalWords += orig.count
        fixedWrongWords += orig.count - AutocorrectBench.commonWords(orig, fixed)
        dynamicWrongWords += orig.count - AutocorrectBench.commonWords(orig, dyn)
        let corrWrong = orig.count - AutocorrectBench.commonWords(orig, corr)
        correctedWrongWords += corrWrong
        let origLower = orig.map { Substring($0.lowercased()) }
        let corrLower = corr.map { Substring($0.lowercased()) }
        correctedWrongIgnoreCase += orig.count - AutocorrectBench.commonWords(origLower, corrLower)
        if verbose, corrWrong > 0 {
          print("  tap-err  want: \(sentence)\n           got:  \(document.text.trimmingCharacters(in: .whitespaces))")
        }
      }
      let reduction = fixedWrongWords == 0 ? 0 : 100 * Double(fixedWrongWords - correctedWrongWords) / Double(fixedWrongWords)
      print(String(
        format: "tap-sentences %@-%@ %@ noise=%.2f: %d words | fixed WER %@ (%d) | dyn-only WER %@ (%d) | full WER %@ (%d, ignore-case %@) | reduction %.1f%% (%.1f s)",
        language, layout, environment.split, noiseRatio, totalWords,
        percent(fixedWrongWords, totalWords), fixedWrongWords,
        percent(dynamicWrongWords, totalWords), dynamicWrongWords,
        percent(correctedWrongWords, totalWords), correctedWrongWords,
        percent(correctedWrongIgnoreCase, totalWords), reduction,
        Date().timeIntervalSince(started)
      ))
    }
  }
}
