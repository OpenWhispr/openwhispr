import Darwin
import Foundation

/// Unit tests for autocorrect: what a word becomes when a space follows it, typed through a
/// session against the bundled lexicon as the keyboard would.
extension TypingTests {
  static func runAutocorrectTests(plugin: URL) {
    runEnglishAutocorrectTests(BenchEnvironment(plugin: plugin, language: .english, layout: .qwerty, split: "dev"))
    runGermanAutocorrectTests(BenchEnvironment(plugin: plugin, language: .german, layout: .qwertz, split: "dev"))
    runHeldUmlautTests(plugin: plugin)
    runSwissGermanTests(plugin: plugin)
    runSpanishTests(BenchEnvironment(plugin: plugin, language: .spanish, layout: .qwerty, split: "dev"))
    runFrenchTests(BenchEnvironment(plugin: plugin, language: .french, layout: .azerty, split: "dev"))
    runDocumentAndLearningTests(plugin: plugin)
    runSessionTests(BenchEnvironment(plugin: plugin, language: .english, layout: .qwerty, split: "dev"))
    // The keyboard asks for the word list to be read ahead as it appears.
    let commonWords: [TypingLanguage: String] = [.english: "the", .german: "der", .spanish: "que", .french: "que"]
    for language in TypingLanguage.alphabetic {
      let lexicon = BenchEnvironment(plugin: plugin, language: language, layout: .qwerty, split: "dev").lexicon()
      check("\(language.rawValue) lexicon accepts the read-ahead hint", lexicon.prefetch())
      check("\(language.rawValue) lexicon still answers after it", lexicon.id(of: commonWords[language] ?? "") != nil)
    }
  }

  private static func runDocumentAndLearningTests(plugin: URL) {
    let resources = plugin.appendingPathComponent("ios/Resources")
    let storage = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    do {
      try FileManager.default.createDirectory(at: storage, withIntermediateDirectories: true)
      defer { try? FileManager.default.removeItem(at: storage) }
      func engine() -> TypingEngine {
        TypingEngine(language: .english, layout: .qwerty, resources: resources, storage: storage)!
      }
      let wordsFile = TypingEngine.learnedWordsURL(in: storage, language: .english)
      try JSONEncoder().encode(["form": 2]).write(to: wordsFile)
      let first = engine()
      for letter in "He went away form " { _ = first.session.insert(String(letter)) }
      check("legacy learned counts do not suppress dictionary corrections", first.session.tail == "He went away from ")
      first.session.reset()
      first.session.resync(before: "Teh")
      first.session.resync(before: "")
      check("clearing the document clears composing text", first.session.insert(" ") == TextEdit(insert: " "))
      first.session.resync(before: "Teh")
      first.session.resync(before: "Te")
      check("moving the cursor left one character updates the composing text", first.session.tail == "Te")
      let longPrefix = String(repeating: "Already here. ", count: 30)
      first.session.resync(before: longPrefix)
      for letter in "Teh " { _ = first.session.insert(String(letter)) }
      first.session.resync(before: longPrefix + "The ")
      check("a matching host report preserves undo in a long document", first.session.backspace()?.insert == "Teh ")
      first.session.reset()
      for letter in "He went away form " { _ = first.session.insert(String(letter)) }
      _ = first.session.backspace()
      let reopened = engine()
      for letter in "He went away form " { _ = reopened.session.insert(String(letter)) }
      check("reopening preserves a rejected real-word correction", reopened.session.tail == "He went away form ")
      first.clearLearnedWords(storage: storage)
      reopened.learnedWords.learn("newword")
      check("a retained writer cannot resurrect cleared words", engine().learnedWords.words == ["newword"])
      let descriptor = open(wordsFile.appendingPathExtension("lock").path, O_RDWR)
      guard descriptor >= 0 else {
        check("can exercise a contended learned-word file", false)
        return
      }
      defer { close(descriptor) }
      _ = flock(descriptor, LOCK_EX)
      let released = DispatchSemaphore(value: 0)
      DispatchQueue.global().asyncAfter(deadline: .now() + 0.6) {
        flock(descriptor, LOCK_UN)
        released.signal()
      }
      let start = ProcessInfo.processInfo.systemUptime
      reopened.learnedWords.learn("busy")
      check("a suspended writer cannot stall typing", ProcessInfo.processInfo.systemUptime - start < 0.4)
      check("a contended clear remains pending", !reopened.learnedWords.removeAll())
      released.wait()
      check("a pending clear succeeds once storage is available", reopened.learnedWords.removeAll() && engine().learnedWords.words.isEmpty)
    } catch {
      check("can prepare temporary learned-word storage", false)
    }
  }

  /// Whole lines typed through a session, key by key.
  private static func runSessionTests(_ environment: BenchEnvironment) {
    let session = TypingSession(corrector: environment.corrector())
    session.policy = TypingFieldPolicy(autocorrects: true, suggests: false, learns: false)
    func typed(_ text: String) -> String {
      session.reset()
      var document = BenchDocument()
      for character in text { document.apply(session.insert(String(character))) }
      return document.text
    }
    // A capital at the start: the writer uses capitals, so the keyboard supplies the rest.
    check("capitals are added for someone who uses them", typed("I think i like french food ") == "I think I like French food ")
    // Lower case at the start means shift was turned off there: capitals are left out.
    check("lower-case writers keep lower-case names but still get the pronoun", typed("i think i like french food ") == "I think I like french food ")
    check("lower-case writing still gets real corrections", typed("i think teh food is good ") == "I think the food is good ")
    check("a new sentence with a capital brings capitals back", typed("ok. Then i left ") == "ok. Then I left ")
    // A real word is not swapped for a commoner one a key-slip away without support from the
    // sentence, least of all a name.
    check("a name stays: Kim is not I'm", typed("My friend Kim is here ") == "My friend Kim is here ")
    check("a name at the start of a sentence stays", typed("Kim is here ") == "Kim is here ")
    check("context still fixes a real-word slip", typed("He went away form here ") == "He went away from here ")
    // Corrected, deleted and typed again the same way: it is kept.
    do {
      session.reset()
      var document = BenchDocument()
      for character in "I saw teh " { document.apply(session.insert(String(character))) }
      let corrected = document.text
      // Delete the corrected word and the space, then type the original again.
      for _ in 0..<4 {
        if let edit = session.backspace() { document.apply(edit) } else { document.text.removeLast() }
      }
      for character in "teh " { document.apply(session.insert(String(character))) }
      check("a word typed again after its correction is kept (\(corrected) → \(document.text))", corrected == "I saw the " && document.text.hasSuffix("teh "))
    }
    // A missed space is put back; the second word is never dropped, and Backspace after the
    // split deletes the trailing space rather than gluing the two words back together.
    check("a missed space is put back", typed("I need help withthis now ") == "I need help with this now ")
    check("a missed space after a name is put back", typed("My friend Kimis here ") == "My friend Kim is here ")
    do {
      let splitSession = TypingSession(corrector: environment.corrector())
      splitSession.policy = TypingFieldPolicy(autocorrects: true, suggests: false, learns: false)
      var doc = BenchDocument()
      for ch in "I need help withthis " { doc.apply(splitSession.insert(String(ch))) }
      let undo = splitSession.backspace()
      check(
        "backspace after missed-space split does not remove the inserted space (\(doc.text) | \(String(describing: undo)))",
        doc.text == "I need help with this " && undo == nil && splitSession.tail == "I need help with this"
          && !splitSession.corrector.keptAsTyped.contains("withthis")
      )
      // Explicit iOS text replacements with spaces still undo on Backspace.
      splitSession.reset()
      splitSession.replacements = ["omw": "On my way!"]
      var replDoc = BenchDocument()
      for ch in "omw " { replDoc.apply(splitSession.insert(String(ch))) }
      let expandedRepl = replDoc.text
      let replUndo = splitSession.backspace()
      if let replUndo { replDoc.apply(replUndo) }
      check(
        "backspace still undoes multi-word text replacements (\(expandedRepl) → \(replDoc.text))",
        expandedRepl == "On my way! " && replUndo != nil && replDoc.text == "omw "
      )
      // "." + letter domain reversion still works for missed-space splits ("withthis.com").
      splitSession.reset()
      var domainDoc = BenchDocument()
      for ch in "withthis." { domainDoc.apply(splitSession.insert(String(ch))) }
      let splitBeforeDotLetter = domainDoc.text
      for ch in "com " { domainDoc.apply(splitSession.insert(String(ch))) }
      check(
        "missed-space split before full stop still reverts on following letter (\(splitBeforeDotLetter) → \(domainDoc.text))",
        splitBeforeDotLetter == "with this." && domainDoc.text == "withthis.com "
      )
      // tailTruncated tracks whether `tail` was trimmed from a long or multi-paragraph document
      // and clears once the host confirms the buffer is short/empty.
      splitSession.resync(before: "Short text")
      check("short resync leaves tailTruncated false", !splitSession.tailTruncated)
      splitSession.resync(before: "\nSecond paragraph")
      check("newline-prefixed resync sets tailTruncated true", splitSession.tailTruncated)
      splitSession.noteDeletedBackward(17)
      splitSession.resync(before: "")
      check("resync confirming drained empty buffer clears tailTruncated", !splitSession.tailTruncated)
      splitSession.resync(before: String(repeating: "a", count: 300))
      check("long resync sets tailTruncated true", splitSession.tailTruncated)
      splitSession.reset()
      check("reset clears tailTruncated", !splitSession.tailTruncated)
      for _ in 0..<485 { _ = splitSession.insert("a") }
      check("inserting past 2x tailLimit trims tail and sets tailTruncated true", splitSession.tailTruncated)
      splitSession.noteDeletedBackward(240)
      splitSession.resync(before: "", preservingTruncation: true)
      check("resync with preservingTruncation keeps tailTruncated true", splitSession.tailTruncated)
      splitSession.resync(before: "")
      check("subsequent host resync clears tailTruncated", !splitSession.tailTruncated)
    }
    // A letter straight after the full stop: an address or abbreviation, not a sentence end.
    check("a correction before a full stop is undone when a letter follows", typed("I asked i.e. him ") .hasPrefix("I asked i.e."))
    check("an address keeps its lower case", typed("Mail kent.shoemaker now ").contains("kent.shoemaker"))

    // Spatial tap-coordinate autocorrect & retroactive 2-word context within 24 chars.
    let geo = environment.geometry()
    func centre(_ c: Character) -> CGPoint { geo.centres[c]! }
    func midpoint(_ a: Character, _ b: Character, t: CGFloat = 0.5) -> CGPoint {
      let p = centre(a), q = centre(b)
      return CGPoint(x: p.x + (q.x - p.x) * t, y: p.y + (q.y - p.y) * t)
    }
    func typeWithPoints(_ steps: [(Character, CGPoint?)]) -> String {
      session.reset()
      var doc = BenchDocument()
      for (ch, pt) in steps { doc.apply(session.insert(String(ch), at: pt)) }
      return doc.text
    }
    // 2-letter spatial recovery when tap 2 landed on the i/o border ("ti" → "to").
    let tiTo = typeWithPoints([
      ("g", centre("g")), ("o", centre("o")), (" ", nil),
      ("t", centre("t")), ("i", midpoint("i", "o", t: 0.48)), (" ", nil),
    ])
    check("spatial: ambiguous 2-letter border tap fixes 'go ti ' → 'go to ' (\(tiTo))", tiTo == "go to ")
    // Off-centre taps still inside the drawn keycap (t = 0.35..0.40) preserve valid short words.
    let stateIf = typeWithPoints([
      ("s", centre("s")), ("t", centre("t")), ("a", centre("a")), ("t", centre("t")), ("e", centre("e")), (" ", nil),
      ("i", midpoint("i", "o", t: 0.40)), ("f", centre("f")), (" ", nil),
    ])
    check("spatial: in-key off-centre tap preserves 'state if ' (\(stateIf))", stateIf == "state if ")
    let outOr = typeWithPoints([
      ("o", centre("o")), ("u", centre("u")), ("t", centre("t")), (" ", nil),
      ("o", centre("o")), ("r", midpoint("r", "f", t: 0.40)), (" ", nil),
    ])
    check("spatial: in-key off-centre tap preserves 'out or ' (\(outOr))", outOr == "out or ")
    let iGave = typeWithPoints([
      ("I", centre("i")), (" ", nil),
      ("g", midpoint("g", "h", t: 0.40)), ("a", centre("a")), ("v", centre("v")), ("e", centre("e")), (" ", nil),
    ])
    check("spatial: in-key off-centre tap preserves 'I gave ' (\(iGave))", iGave == "I gave ")
    // Mid-word rotation clears cached tap points so pre-rotation coordinates are ignored.
    do {
      session.reset()
      var doc = BenchDocument()
      for (ch, pt) in [("g", centre("g")), ("o", centre("o")), (" ", nil), ("t", centre("t")), ("i", midpoint("i", "o", t: 0.48))] as [(Character, CGPoint?)] {
        doc.apply(session.insert(String(ch), at: pt))
      }
      session.clearTapPoints()
      doc.apply(session.insert(" "))
      check("spatial: clearTapPoints on rotation prevents stale coordinate correction (\(doc.text))", doc.text == "go ti ")
    }
    // Multi-slip 3-letter word ("rge" with r/t and g/h border taps → "the").
    let rgeThe = typeWithPoints([
      ("i", centre("i")), ("n", centre("n")), (" ", nil),
      ("r", midpoint("r", "t", t: 0.48)), ("g", midpoint("g", "h", t: 0.48)), ("e", centre("e")), (" ", nil),
    ])
    check("spatial: multi-slip 3-letter border taps fix 'in rge ' → 'in the ' (\(rgeThe))", rgeThe == "in the ")
    // VoiceOver / nil tap points never retroactively rewrite the previous word.
    let noPointRetro = typeWithPoints([
      ("t", nil), ("h", nil), ("e", nil), (" ", nil),
      ("f", nil), ("o", nil), ("o", nil), ("d", nil), (" ", nil),
      ("n", nil), ("e", nil), ("w", nil), ("s", nil), (" ", nil),
    ])
    check("retroactive: nil tap points never rewrite 'the food news ' (\(noPointRetro))", noPointRetro == "the food news ")
    // Retroactive 2-word context on space: "the food " stays on space 1 even with an f/g
    // border tap ("the food" is common), then "news " revises "food" → "good" via right-hand
    // bigram ("good news"), backspace undoes the 2-word revision, and the undo is sticky so
    // typing "the food news " again does not re-fire.
    do {
      let retroSession = TypingSession(corrector: environment.corrector())
      retroSession.policy = TypingFieldPolicy(autocorrects: true, suggests: false, learns: false)
      var doc = BenchDocument()
      let first: [(Character, CGPoint?)] = [
        ("t", centre("t")), ("h", centre("h")), ("e", centre("e")), (" ", nil),
        ("f", midpoint("f", "g", t: 0.48)), ("o", centre("o")), ("o", centre("o")), ("d", centre("d")), (" ", nil),
      ]
      for (ch, pt) in first { doc.apply(retroSession.insert(String(ch), at: pt)) }
      let afterFirst = doc.text
      let second: [(Character, CGPoint?)] = [
        ("n", centre("n")), ("e", centre("e")), ("w", centre("w")), ("s", centre("s")), (" ", nil),
      ]
      for (ch, pt) in second { doc.apply(retroSession.insert(String(ch), at: pt)) }
      let afterSecond = doc.text
      if let undo = retroSession.backspace() { doc.apply(undo) }
      let afterUndo = doc.text
      // Retyping the exact same sequence must NOT re-rewrite now that "food" is kept as typed.
      retroSession.reset()
      var repeatDoc = BenchDocument()
      for (ch, pt) in first + second { repeatDoc.apply(retroSession.insert(String(ch), at: pt)) }
      check(
        "retroactive: 'the food ' stays then 'news ' revises to 'the good news ', backspace undoes and stays sticky (\(afterFirst) | \(afterSecond) → \(afterUndo) | repeat: \(repeatDoc.text))",
        afterFirst == "the food " && afterSecond == "the good news " && afterUndo == "the food news " && repeatDoc.text == "the food news "
      )
    }
    // Undoing a two-word revision rejects the pair only: the current word's own correction
    // stays, its typo is not learned, and a second Backspace undoes that correction as usual.
    do {
      let pairSession = TypingSession(corrector: environment.corrector())
      pairSession.policy = TypingFieldPolicy(autocorrects: true, suggests: false, learns: true)
      pairSession.learnedWords = LearnedWordStore(url: nil)
      var learned: [String] = []
      pairSession.onWordLearned = { learned.append($0) }
      var doc = BenchDocument()
      let steps: [(Character, CGPoint?)] = [
        ("T", centre("t")), ("h", centre("h")), ("e", centre("e")), (" ", nil),
        ("g", midpoint("g", "f", t: 0.48)), ("o", centre("o")), ("o", centre("o")), ("d", centre("d")), (" ", nil),
        ("t", centre("t")), ("a", centre("a")), ("s", centre("s")), ("r", centre("r")), ("e", centre("e")),
        ("d", centre("d")), (" ", nil),
      ]
      for (ch, pt) in steps { doc.apply(pairSession.insert(String(ch), at: pt)) }
      let revised = doc.text
      if let undo = pairSession.backspace() { doc.apply(undo) }
      let afterUndo = doc.text
      let learnedByUndo = learned
      if let undo = pairSession.backspace() { doc.apply(undo) }
      check(
        "retroactive: undoing 'The food tasted ' keeps the typo's own correction and learns only 'good' (\(revised) → \(afterUndo), learned \(learnedByUndo) → \(doc.text))",
        revised == "The food tasted " && afterUndo == "The good tasted " && learnedByUndo == ["good"]
          && doc.text == "The good tasred "
      )
    }
    // A tap inside the drawn keycap reads as its own letter, however far off-centre.
    let padGas = typeWithPoints([
      ("p", centre("p")), ("a", centre("a")), ("d", centre("d")), (" ", nil),
      ("g", midpoint("g", "h", t: 0.30)), ("a", centre("a")), ("s", centre("s")), (" ", nil),
    ])
    check("spatial: in-key off-centre tap preserves 'pad gas ' (\(padGas))", padGas == "pad gas ")
    // A border tap is re-read on its own; it does not buy an extra edit elsewhere in the
    // word, whether or not another tap also landed on a border.
    func gvae(lastOnBorder: Bool) -> String {
      typeWithPoints([
        ("I", centre("i")), (" ", nil),
        ("g", midpoint("g", "h", t: 0.48)), ("v", centre("v")), ("a", centre("a")),
        ("e", lastOnBorder ? midpoint("e", "w", t: 0.48) : centre("e")), (" ", nil),
      ])
    }
    check(
      "spatial: an unrelated border tap does not change the correction of 'gvae' (\(gvae(lastOnBorder: false)) | \(gvae(lastOnBorder: true)))",
      gvae(lastOnBorder: false) == "I gave " && gvae(lastOnBorder: true) == "I gave "
    )
    // A letter deleted and tapped again dead-centre is judged by the new tap.
    do {
      let barSession = TypingSession(corrector: environment.corrector())
      barSession.policy = TypingFieldPolicy(autocorrects: true, suggests: true, learns: false)
      var doc = BenchDocument()
      for (ch, pt) in [
        ("a", centre("a")), (" ", nil), ("l", centre("l")), ("o", centre("o")), ("t", centre("t")), (" ", nil),
        ("o", centre("o")), ("r", midpoint("r", "f", t: 0.48)),
      ] as [(Character, CGPoint?)] {
        doc.apply(barSession.insert(String(ch), at: pt))
      }
      _ = barSession.suggestions()
      if let edit = barSession.backspace() { doc.apply(edit) } else { doc.text.removeLast() }
      doc.apply(barSession.insert("r", at: centre("r")))
      doc.apply(barSession.insert(" "))
      check("spatial: a letter retyped dead-centre is not judged by its earlier border tap (\(doc.text))", doc.text == "a lot or ")
    }
    // `onWordLearned` notifies listeners immediately when a word is learned mid-session.
    do {
      let learnSession = TypingSession(corrector: environment.corrector())
      learnSession.policy = TypingFieldPolicy(autocorrects: true, suggests: false, learns: true)
      learnSession.learnedWords = LearnedWordStore(url: nil)
      var learnedMidSession: [String] = []
      learnSession.onWordLearned = { learnedMidSession.append($0) }
      var doc = BenchDocument()
      for ch in "teh " { doc.apply(learnSession.insert(String(ch))) }
      if let undo = learnSession.backspace() { doc.apply(undo) }
      check("session: onWordLearned fires on undo learning (\(learnedMidSession))", learnedMidSession == ["teh"])
    }
  }

  /// `expect("teh", "the", after: "this is")` checks the correction; a word expected to stay
  /// is its own expectation.
  static func checker(_ environment: BenchEnvironment) -> (String, String, String) -> Void {
    let session = TypingSession(corrector: environment.corrector())
    session.policy = TypingFieldPolicy(autocorrects: true, suggests: false, learns: false)
    let language = environment.language.rawValue
    return { word, expected, context in
      let before = AutocorrectBench.before(context, language: environment.language)
      let result = AutocorrectBench.typed(word, after: before, session: session)
      let label = word == expected ? "\"\(word)\" stays" : "\"\(word)\" → \"\(expected)\""
      check("\(language): \(label)\(context.isEmpty ? "" : " after \"\(context)\"")\(result == expected ? "" : " (got \"\(result)\")")", result == expected)
    }
  }

  private static func runEnglishAutocorrectTests(_ environment: BenchEnvironment) {
    let expect = checker(environment)
    // Slips and misspellings of unknown words.
    expect("teh", "the", "this is")
    expect("wierd", "weird", "that was")
    expect("definately", "definitely", "it is")
    expect("controled", "controlled", "it is")
    expect("Teh", "The", "")
    // Apostrophes: put in, never taken out, and a dangling one left alone.
    expect("dont", "don't", "I")
    expect("it'", "it'", "what")
    expect("don't", "don't", "I")
    // A word typed for another, where the word before makes it clear, and not otherwise.
    expect("form", "from", "far away")
    expect("form", "form", "fill in the")
    expect("jot", "not", "agree and")
    // The form the lexicon writes in lower case when the word was typed so.
    expect("deparment", "department", "the")
    expect("Deparment", "Department", "the State")
    // Names, capitals and regular forms the lexicon lacks stay.
    expect("Kowalczyk", "Kowalczyk", "ask Mr")
    expect("MSN", "MSN", "on")
    expect("TEH", "TEH", "this is")
    expect("shuttles", "shuttles", "the space")
    expect("Street", "Street", "on Main")
    expect("street", "street", "the")
    // …while a capitalised word a slip from a known one is mended.
    expect("Lodnon", "London", "flew to")
    expect("Hixden", "Hidden", "to")
    // Sound-alike, doubled-letter, and lowercase-name misspellings with no usable context.
    expect("dispence", "dispense", "1")
    expect("hyjack", "hijack", "1")
    expect("cynik", "cynic", "1")
    expect("wass", "was", "1")
    expect("ned", "need", "1")
    // Same-key apostrophe forms stay preferred over 1-edit words when an acronym shares the key.
    expect("doh", "D'oh", "1")
    expect("kod", "KO'd", "1")
    // A lexicon entry that is far rarer than the word one swap away gives way to it.
    expect("teh", "the", "1")
    // A regular ending the spelling rules do not allow does not protect the word.
    expect("lazyness", "laziness", "1")
    expect("automaticly", "automatically", "1")
    expect("interchangable", "interchangeable", "1")
    // Inflected ceiling keeps unlikely regular forms from beating a common correction.
    expect("arguement", "argument", "1")
    // Valid regular forms the lexicon lacks stay as typed (soft c/g + -able, monosyllabic y, i → y).
    let lexicon = environment.lexicon()
    check("en: \"renames\" is not in the lexicon", lexicon.ids(forKey: lexicon.key(of: "renames")).isEmpty)
    expect("renames", "renames", "he")
    expect("bridgeable", "bridgeable", "a")
    expect("pronounceable", "pronounceable", "is")
    expect("placeable", "placeable", "a")
    expect("slyness", "slyness", "the")
    expect("shyest", "shyest", "the")
    expect("fussiness", "fussiness", "his")
    expect("crankily", "crankily", "spoke")
    // A syllable typed twice (including with a second edit); whole-word reduplications stay.
    expect("oppositition", "opposition", "1")
    expect("opposititoin", "opposition", "1")
    expect("dodo", "dodo", "a")
    expect("hehe", "hehe", "1")
    expect("bonbon", "bonbon", "a")
    // Two vowels swapped, and two letters swapped around a third.
    expect("peice", "piece", "1")
    expect("prevelant", "prevalent", "1")
    expect("precedessor", "predecessor", "1")
    expect("probalibity", "probability", "1")
    // A real word gives way without bigram support when beaten clearly, and a capitalised one
    // only when the word before vouches for the correction.
    expect("mya", "may", "1")
    expect("Untied", "United", "in the")
    expect("Untied", "Untied", "1")
    // Words added by the larger word list, and doubled-letter misspellings excluded from it.
    for word in ["gerbil", "liquefy", "parakeets", "griddles"] {
      check("en: larger lexicon contains \"\(word)\"", lexicon.id(of: word) != nil)
    }
    expect("parrakeets", "parakeets", "two")
    expect("gridles", "griddles", "the")
    expect("occassion", "occasion", "1")
    expect("harrassment", "harassment", "1")
    expect("embarassing", "embarrassing", "1")
    expect("accomodation", "accommodation", "1")
    expect("targetting", "targeting", "1")
    expect("recommmendations", "recommendations", "1")
    // Unknown names stay at sentence start and mid-sentence (except obvious triple letters).
    expect("Jarek", "Jarek", "")
    expect("Masoud", "Masoud", "in")
    expect("Mattt", "Matt", "ask")
    // Direct checks on differByADoubledLetter (including triple-letter rejection).
    let key = lexicon.key(of:)
    check("differByADoubledLetter matches doubled consonant", Autocorrector.differByADoubledLetter(key("Masoud"), key("Massoud")))
    check("differByADoubledLetter matches leading double", Autocorrector.differByADoubledLetter(key("Arons"), key("Aarons")))
    check("differByADoubledLetter rejects triple letters", !Autocorrector.differByADoubledLetter(key("Matt"), key("Mattt")))
    check("differByADoubledLetter rejects unrelated insertion", !Autocorrector.differByADoubledLetter(key("Masoud"), key("Masound")))
    check("differByADoubledLetter rejects equal keys", !Autocorrector.differByADoubledLetter(key("Masoud"), key("Masoud")))
    // User contacts / learned words are never overridden by the new English real-word or name gates.
    let learnedCorrector = environment.corrector()
    for contact in ["Teo", "Mya", "teh"] { learnedCorrector.learned.insert(contact) }
    check("learned contact stays mid-sentence with context", learnedCorrector.correct("Teo", previous: "ask", sentenceStart: false).replacement == nil)
    check("learned contact stays in lower case", learnedCorrector.correct("teo", previous: "hi", sentenceStart: false).replacement == nil)
    check("learned contact stays against unsupported real-word margin", learnedCorrector.correct("Mya", previous: "with", sentenceStart: false).replacement == nil)
    check("learned word stays against rare/unsupported real-word gates", learnedCorrector.correct("teh", previous: "1", sentenceStart: false).replacement == nil)
    // Spanish and French disable every English-only parameter and keep their sound-alike cost.
    for language: TypingLanguage in [.spanish, .french] {
      let params = AutocorrectParameters(language: language)
      let unchanged = params.soundAlikeSubstitution == 1.4
        && params.inflectedFormMargin == 0
        && params.lowerCaseNameMargin == .infinity
        && params.nameDoubleLetter == 0
        && params.unsupportedRealWordMargin == .infinity
        && params.nameRealWordMargin == .infinity
        && params.repeatedChunk == .infinity
        && params.vowelTransposition == .infinity
        && params.distantTransposition == .infinity
      check("\(language.rawValue): English-only parameters remain disabled", unchanged)
    }
  }

  private static func runGermanAutocorrectTests(_ environment: BenchEnvironment) {
    let expect = checker(environment)
    expect("fur", "für", "danke")
    expect("Leistungn", "Leistungen", "einige")
    expect("nciht", "nicht", "ich kann")
    // Nouns: a capital mid-sentence is no sign of a name.
    expect("Problel", "Problem", "ohne")
    // Compounds the lexicon lacks stand, and a slip in one part is mended.
    expect("Hundeschulbesitzer", "Hundeschulbesitzer", "der")
    expect("Wunschgewicht", "Wunschgewicht", "mein")
    expect("Musukhaus", "Musikhaus", "das")
    expect("Lebenstil", "Lebensstil", "der")
    // The old spelling is the user's to keep, and ü is not a slip for u.
    expect("daß", "daß", "sagte,")
    expect("muß", "muß", "er")
    // One the lexicon lacks becomes today's spelling, not another word.
    expect("gepaßt", "gepasst", "hat")
    // ss for ß, sounds written as they are heard, and swapped vowels.
    expect("heisst", "heißt", "das")
    expect("Strasse", "Straße", "der")
    expect("Masse", "Masse", "die")
    expect("verteitigt", "verteidigt", "hat")
    expect("vorraussichtlich", "voraussichtlich", "ist")
    expect("schon", "schon", "ist")
    expect("Müller", "Müller", "Herr")
    // Dead-centre taps match nil-point behaviour even when ß shares the s key, and border taps
    // win over a far rarer real word.
    let corrector = environment.corrector()
    let geometry = corrector.geometry
    for word in ["Fus", "sas"] {
      let nilResult = corrector.correct(word, previous: nil, sentenceStart: false, tapPoints: nil, wantsAlternatives: false).replacement
      let points: [CGPoint?] = word.lowercased().map { geometry.centres[$0] }
      let centreResult = corrector.correct(word, previous: nil, sentenceStart: false, tapPoints: points, wantsAlternatives: false).replacement
      check("de: dead-centre taps on '\(word)' match nil points (\(String(describing: centreResult)))", nilResult == centreResult)
    }
    if let r = geometry.centres["r"], let t = geometry.centres["t"] {
      let border = CGPoint(x: r.x + (t.x - r.x) * 0.48, y: r.y + (t.y - r.y) * 0.48)
      let points: [CGPoint?] = [
        geometry.centres["h"], geometry.centres["a"], border,
        geometry.centres["t"], geometry.centres["e"], geometry.centres["n"],
      ]
      let noContext = corrector.correct("harten", previous: "1", sentenceStart: false, tapPoints: points, wantsAlternatives: false).replacement
      check("de: border tap without context reads 'harten' as 'hatten' (\(String(describing: noContext)))", noContext == "hatten")
      let centred: [CGPoint?] = "harten".map { geometry.centres[$0] }
      let kept = corrector.correct("harten", previous: "1", sentenceStart: false, tapPoints: centred, wantsAlternatives: false).replacement
      check("de: dead-centre taps keep 'harten' (\(String(describing: kept)))", kept == nil)
    }
    // Nouns typed without their capital are still themselves, not a slip for a commoner word.
    for word in ["bus", "wind", "wein", "mut", "bein", "ohr", "wolken", "saft", "uhren", "kassen", "genre", "wirt", "fass", "seil"] {
      expect(word, word, "1")
    }
    for word in ["bus", "wirt", "bach", "bier"] { expect(word, word, "der") }
    for word in ["see", "ernte"] { expect(word, word, "eine") }
    // A held ß or a typed umlaut was meant; the surname "Grosse" doesn't vouch for "grosse".
    for word in ["ißt", "biß", "sähen"] { expect(word, word, "1") }
    expect("grosse", "große", "eine")
    expect("Füssen", "Füssen", "in")
    // “ closes a German quotation, so the sentence after it starts with a capital.
    for (text, starts) in [("„Das ist gut.“ ", true), ("Das ist „gut“ ", false)] {
      let session = TypingSession(corrector: corrector)
      for letter in text { _ = session.insert(String(letter)) }
      check("de: \(starts ? "a" : "no") sentence starts after \(text)", session.nextLetterContext().sentenceStart == starts)
    }
  }

  /// German as Switzerland and Liechtenstein write it: every ß is ss, typed, offered and swiped.
  static func runSwissGermanTests(plugin: URL) {
    check("Swiss spelling: by region", ["CH", "LI", "ch"].allSatisfy { TypingLanguage.german.writesDoubleS(in: $0) })
    check(
      "Swiss spelling: nowhere else",
      !["DE", "AT", "LU", nil].contains { TypingLanguage.german.writesDoubleS(in: $0) }
        && !TypingLanguage.french.writesDoubleS(in: "CH")
    )
    for layout in [KeyLayoutKind.qwertz, .qwertzWithoutUmlauts] {
      let environment = BenchEnvironment(plugin: plugin, language: .german, layout: layout, split: "dev")
      let corrector = environment.corrector()
      let lexicon = corrector.lexicon
      lexicon.writesDoubleS = true
      let name = "de-CH-\(layout.rawValue)"
      func correct(_ word: String) -> CorrectionResult {
        corrector.correct(word, previous: nil, sentenceStart: false)
      }
      for word in ["gross", "heiss", "weiss", "Strasse", "heisst", "grosse", "Strassenfussball"] {
        let result = correct(word)
        check("\(name): \(word) stays", result.typedIsKnown && result.replacement == nil)
        check("\(name): \(word) offers no ß", !result.alternatives.contains { $0.contains("ß") })
      }
      for (typed, meant) in [("Strase", "Strasse"), ("strasse", "Strasse"), ("nciht", "nicht"), ("gorsse", "grosse")] {
        let got = correct(typed).replacement
        check("\(name): \(typed) → \(meant) (\(got ?? "stays"))", got == meant)
      }
      check("\(name): a held ß stays", correct("Straße").replacement == nil)
      for start in ["Stra", "gros", "gross", "Fuss"] {
        let completions = corrector.completions(
          ofKey: lexicon.key(of: start), previousID: nil, shape: .lower, sentenceStart: false, limit: 5
        )
        check(
          "\(name): \(start)… completes without ß (\(completions))",
          !completions.isEmpty && !completions.contains { $0.contains("ß") }
        )
      }
      if layout == .qwertzWithoutUmlauts {
        for (typed, meant) in [("grosste", "grösste"), ("suss", "süss"), ("aussern", "äussern"), ("Begrussung", "Begrüssung")] {
          let got = correct(typed).replacement
          check("\(name): \(typed) → \(meant) (\(got ?? "stays"))", got == meant)
        }
      }
      let geometry = environment.geometry()
      let decoder = SwipeDecoder(lexicon: lexicon, geometry: geometry)
      var generator = SeededGenerator(seed: 5)
      if let path = SwipeSimulator.path(for: "strasse", geometry: geometry, noise: 0, folding: false, generator: &generator) {
        let decoded = decoder.decode(path: path)
        check("\(name): swiping Strasse gives it without ß (\(decoded))", decoded.first == "Strasse" && !decoded.contains { $0.contains("ß") })
      }
    }
  }

  /// German on the layout without umlaut keys, where the plain letters stand for them.
  private static func runHeldUmlautTests(plugin: URL) {
    let layout = KeyLayoutKind.qwertzWithoutUmlauts
    check("no umlaut keys: the stored value", KeyLayoutKind(rawValue: "qwertz_no_umlauts") == layout)
    for language in TypingLanguage.alphabetic where language != .german {
      check(
        "no umlaut keys: \(language.rawValue) has its QWERTZ rows",
        KeyRows.letters(language: language, layout: layout) == KeyRows.letters(language: language, layout: .qwertz)
      )
    }
    let rows = KeyRows.letters(language: .german, layout: layout)
    check("no umlaut keys: rows", rows.map { String($0) } == ["qwertzuiop", "asdfghjkl", "yxcvbnm"])
    for (letter, umlaut): (Character, Character) in [("a", "ä"), ("o", "ö"), ("u", "ü"), ("s", "ß")] {
      let accents = KeyRows.accents(for: letter, hasDedicatedUmlauts: false, language: .german)
      check("no umlaut keys: holding \(letter) offers \(umlaut) first", accents.first == umlaut)
    }

    let environment = BenchEnvironment(plugin: plugin, language: .german, layout: layout, split: "dev")
    let expect = checker(environment)
    expect("fur", "für", "danke")
    expect("fuer", "für", "danke")
    expect("uber", "über", "etwas")
    expect("schon", "schon", "ist")
    expect("schön", "schön", "ist")
    expect("grosse", "große", "eine")
    expect("Strasse", "Straße", "der")
    expect("nciht", "nicht", "ich kann")
    // Compounds the lexicon lacks get their umlauts too.
    expect("Friedenslosung", "Friedenslösung", "eine")
    expect("Hundeschulbesitzer", "Hundeschulbesitzer", "der")
    for (typed, meant) in [
      ("Grosshauser", "Großhäuser"), ("Grosstadt", "Großstadt"), ("grossbild", "Großbild"), ("fussleiste", "Fußleiste"),
      ("massanzug", "Maßanzug"), ("Masskruge", "Masskrüge"), ("Turgriff", "Türgriff"), ("Barlauch", "Bärlauch"),
    ] { expect(typed, meant, "1") }
    // A compound that is right as typed doesn't become another word.
    for word in ["Holzware", "Kurzhalt", "Blutgabe", "Terrassenfliesen", "Johannesburger"] { expect(word, word, "1") }
    // A capital mid-sentence says the noun was meant, not the umlaut of another word.
    for word in ["Ware", "Erhalt", "Halt", "Gabe", "Weisen", "Verrat", "Fliesen", "Hort", "Mus", "Langer", "Weiss"] {
      expect(word, word, "1")
    }
    for word in ["bus", "wein", "ohr", "wolken", "uhren", "kuss"] { expect(word, word, "1") }
    for word in ["bus", "wirt", "bach"] { expect(word, word, "der") }
    // ß is written ss when its key isn't held, so one s is an s.
    expect("Weise", "Weise", "eine")
    expect("weise", "Weise", "eine")
    expect("reisen", "reisen", "wir")
    // ae, oe and ue stand for umlauts only where the word list says so.
    expect("schoen", "schön", "sehr")
    expect("Maedchen", "Mädchen", "das")
    for word in ["neue", "Feuer", "Poesie", "aktuell", "Israel", "Duett"] { expect(word, word, "1") }
    // Between two words the one before decides.
    expect("schon", "schön", "sehr")
    expect("mochte", "möchte", "ich")

    // A letter only an umlaut continues still pulls on its key, and completions reach over it.
    let corrector = environment.corrector()
    let completions = corrector.completions(
      ofKey: corrector.lexicon.key(of: "mogl"), previousID: nil, shape: .lower, sentenceStart: false, limit: 3
    )
    check("no umlaut keys: mogl… completes to möglich (\(completions))", completions.contains("möglich"))

    // Taking an umlaut back says what was meant this once, not how the word is always spelled.
    let session = TypingSession(corrector: corrector)
    for letter in "danke fur " { _ = session.insert(String(letter)) }
    check("no umlaut keys: typed as für", session.tail == "danke für ")
    _ = session.backspace()
    check("no umlaut keys: backspace takes the umlaut back", session.tail == "danke fur ")
    check("no umlaut keys: fur is corrected again next time", !corrector.keptAsTyped.contains("fur"))
    for (first, second, alike) in [
      ("fur", "für", true), ("fuer", "für", true), ("grosse", "große", true), ("Maedchen", "Mädchen", true),
      ("schon", "schon", true), ("fur", "vor", false), ("fue", "für", false), ("Masse", "Maße", true),
    ] {
      check("no umlaut keys: \(first) and \(second) are \(alike ? "" : "not ")typed alike", corrector.areTypedAlike(first, second) == alike)
    }

    // Held letters are German's alone, and their words pull on the key they are held on.
    for language in TypingLanguage.alphabetic {
      let held = KeyGeometry.nominal(language: language, layout: layout).heldLetters
      check("held letters: \(language.rawValue)", held.isEmpty == (language != .german))
    }
    let geometry = environment.geometry()
    let model = HitTargetModel(lexicon: corrector.lexicon, geometry: geometry)
    if let u = geometry.centresByCode[0x75], let z = geometry.centresByCode[0x7A] {
      let between = CGPoint(x: (u.x + z.x) / 2 - 1, y: u.y)
      check("held letters: the fixed target is z", model.fixedLetter(at: between) == 0x7A)
      check(
        "held letters: after zur… the border leans to u for zurück",
        model.letter(at: between, prefix: corrector.lexicon.key(of: "zur"), previousID: nil) == 0x75
      )
    }
  }
}
