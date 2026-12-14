import Foundation

extension TypingTests {
  static func runSwipeTests(plugin: URL) {
    runSwipeClassifierTests()
    for language in TypingLanguage.allCases {
      let layout = language.defaultLayout
      let environment = BenchEnvironment(plugin: plugin, language: language, layout: layout, split: "dev")
      runSwipeDecoderTests(environment)
    }
  }

  private static func runSwipeClassifierTests() {
    let pitch: CGFloat = 40
    func touch(to end: CGFloat, over duration: TimeInterval, steps: Int = 6) -> [(point: CGPoint, time: TimeInterval)] {
      (0...steps).map { step in
        let t = Double(step) / Double(steps)
        return (CGPoint(x: 100 + Double(end) * Double(pitch) * t, y: 20), duration * t)
      }
    }
    func isSwipe(_ samples: [(point: CGPoint, time: TimeInterval)], onLetter: Bool = true) -> Bool {
      SwipeGestureClassifier.isSwipe(samples: samples, pitch: pitch, startsOnLetter: onLetter)
    }

    check("a still tap is a tap", !isSwipe(touch(to: 0, over: 0.05)))
    check("a fast tap sliding 0.3 key is a tap", !isSwipe(touch(to: 0.3, over: 0.04)))
    check("a slow tap sliding 0.3 key is a tap", !isSwipe(touch(to: 0.3, over: 0.6)))
    check("a tap sliding half a key is a tap", !isSwipe(touch(to: 0.5, over: 0.08)))
    check("a slide across three keys is a swipe", isSwipe(touch(to: 3, over: 0.25)))
    check("a slide to the next key is a swipe", isSwipe(touch(to: 1, over: 0.12)))
    check("a slide that starts off the letters is a tap", !isSwipe(touch(to: 3, over: 0.25), onLetter: false))
    check("a slide after holding the key is a tap", !isSwipe(touch(to: 0.1, over: 0.4) + [(CGPoint(x: 220, y: 20), 0.6)]))

    // Two thumbs: the second key is hit before the first is let go, and the first then
    // slides away.
    var first = SwipeGestureClassifier(pitch: pitch, startsOnLetter: true)
    first.add(CGPoint(x: 100, y: 20), at: 0)
    first.add(CGPoint(x: 104, y: 21), at: 0.03)
    first.otherTouchBegan()
    check("an overlapped tap is never a swipe", first.add(CGPoint(x: 220, y: 20), at: 0.08) == .tap)
    var second = SwipeGestureClassifier(pitch: pitch, startsOnLetter: true)
    second.add(CGPoint(x: 300, y: 60), at: 0.03)
    second.add(CGPoint(x: 306, y: 62), at: 0.07)
    check("the overlapping tap is a tap", second.end() == .tap)

    var swipe = SwipeGestureClassifier(pitch: pitch, startsOnLetter: true)
    swipe.add(CGPoint(x: 100, y: 20), at: 0)
    check("a swipe is undecided before it has travelled", swipe.add(CGPoint(x: 110, y: 20), at: 0.02) == .undecided)
    check("a swipe is known once it has travelled", swipe.add(CGPoint(x: 140, y: 22), at: 0.06) == .swipe)
    swipe.otherTouchBegan()
    check("a swipe stays a swipe", swipe.end() == .swipe)
  }

  private static func runSwipeDecoderTests(_ environment: BenchEnvironment) {
    let lexicon = environment.lexicon()
    let geometry = environment.geometry()
    let decoder = SwipeDecoder(lexicon: lexicon, geometry: geometry, language: environment.language)
    let name = environment.language.rawValue
    var generator = SeededGenerator(seed: 11)

    // Repeated letters, a word along one row, a word that doubles back, umlauts and ß.
    // Spanish and French: accented letters are swiped over their plain keys, ñ over its own.
    let words: [String]
    switch environment.language {
    case .english: words = ["hello", "people", "there", "were", "letter", "quite", "all", "or", "wall", "pet"]
    case .german: words = ["hallo", "schön", "straße", "zwischen", "können", "für"]
    case .spanish: words = ["hola", "gracias", "también", "mañana", "pequeño", "tiempo"]
    case .french: words = ["bonjour", "merci", "voilà", "français", "déjà", "aujourd'hui"]
    }
    let folding = lexicon.foldsAccents
    for word in words {
      guard let path = SwipeSimulator.path(for: word, geometry: geometry, noise: 0, folding: folding, generator: &generator) else {
        check("\(name): \(word) has a path", false)
        continue
      }
      let decoded = decoder.decode(path: path)
      check("\(name): a clean swipe of \(word) gives it first, not \(decoded)", decoded.first?.lowercased() == word)
    }

    // Shipping default (openVocabularyEnabled == false) only ever returns words from the lexicon.
    check("\(name): openVocabularyEnabled is off by default", !decoder.parameters.openVocabularyEnabled)
    var onlyWords = true
    for _ in 0..<300 {
      let keys = Array(geometry.centres.values)
      var path: [CGPoint] = []
      for _ in 0..<(2 + Int(generator.unit() * 6)) {
        let centre = keys[Int(generator.unit() * Double(keys.count)) % keys.count]
        path.append(CGPoint(
          x: Double(centre.x) + 15 * generator.gaussian(), y: Double(centre.y) + 15 * generator.gaussian()
        ))
      }
      for word in decoder.decode(path: path, limit: 5) {
        let known = lexicon.ids(forKey: lexicon.key(of: word)).contains { lexicon.word($0) == word }
        if !known || lexicon.key(of: word).count < 2 { onlyWords = false }
      }
    }
    check("\(name): default swipe only ever gives lexicon words", onlyWords)

    // Non-finite coordinates return empty without trapping.
    check("\(name): NaN path gives nothing", decoder.decode(
      path: [CGPoint(x: CGFloat.nan, y: 20), CGPoint(x: 100, y: 20)]
    ).isEmpty)
    check("\(name): infinite path gives nothing", decoder.decode(
      path: [CGPoint(x: 50, y: 20), CGPoint(x: CGFloat.infinity, y: 20)]
    ).isEmpty)

    // Supplementary learned words (including incremental mid-session adds) and opt-in open-vocab mode.
    if environment.language == .english {
      // Deterministic noiseless path along exact key centres (no random corner/speed jitter).
      func exactPath(for word: String) -> [CGPoint] {
        var aims: [CGPoint] = []
        for code in TypingLexicon.key(of: word, folding: folding) {
          guard let centre = geometry.centre(code) else { continue }
          if let last = aims.last, last.x == centre.x && last.y == centre.y { continue }
          aims.append(centre)
        }
        var samples: [CGPoint] = []
        for index in 0..<(aims.count - 1) {
          let a = aims[index], b = aims[index + 1]
          for step in 0..<8 {
            let t = CGFloat(step) / 8
            samples.append(CGPoint(x: a.x + (b.x - a.x) * t, y: a.y + (b.y - a.y) * t))
          }
        }
        if let last = aims.last { samples.append(last) }
        return samples
      }

      decoder.addSupplementaryWord("OpenWhispr")
      let learnedDecoded = decoder.decode(path: exactPath(for: "openwhispr"), limit: 3)
      check("en: incrementally added learned word OpenWhispr swipes first (\(learnedDecoded))", learnedDecoded.first == "OpenWhispr")
      decoder.setSupplementaryWords([])

      // Opt-in open-vocabulary mode surfaces OOV compounds without displacing a lexicon slot 1.
      decoder.parameters.openVocabularyEnabled = true
      let cockerDecoded = decoder.decode(path: exactPath(for: "cockerspaniel"), limit: 3).map { $0.lowercased() }
      check("en: opt-in open-vocab recovers cockerspaniel (\(cockerDecoded))", cockerDecoded.contains("cockerspaniel"))
      let autoDecoded = decoder.decode(path: exactPath(for: "autoscroll"), limit: 3).map { $0.lowercased() }
      check("en: opt-in open-vocab surfaces autoscroll in top-3 (\(autoDecoded))", autoDecoded.contains("autoscroll"))
      // Verify a known word is never displaced from slot 1 by open-vocabulary mode.
      let knownDecoded = decoder.decode(path: exactPath(for: "happens"), limit: 3).map { $0.lowercased() }
      check("en: opt-in open-vocab never displaces 'happens' from slot 1 (\(knownDecoded))", knownDecoded.first == "happens")
      decoder.parameters.openVocabularyEnabled = false
    }
    check("\(name): a path of one point gives nothing", decoder.decode(path: [CGPoint(x: 50, y: 20)]).isEmpty)
    check("\(name): a path far from the keys gives nothing", decoder.decode(
      path: [CGPoint(x: -400, y: -400), CGPoint(x: -300, y: -400)]
    ).isEmpty)
    check("\(name): asking for one word gives one", decoder.decode(
      path: SwipeSimulator.path(for: words[0], geometry: geometry, noise: 0, folding: folding, generator: &generator) ?? [], limit: 1
    ).count == 1)
    decoder.releaseIndex()
    if let path = SwipeSimulator.path(for: words[0], geometry: geometry, noise: 0, folding: folding, generator: &generator) {
      check("\(name): decoding still works after releaseIndex()", decoder.decode(path: path).first?.lowercased() == words[0])
    }
  }
}
