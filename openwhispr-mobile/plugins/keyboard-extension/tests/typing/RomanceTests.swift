import Foundation

/// Unit tests for what Spanish and French add: word lists whose keys leave accents out (the
/// keyboards have no accent keys, so the accent is autocorrect's to add), the ñ key, the
/// AZERTY rows with their apostrophe key, and French elisions as words of their own.
extension TypingTests {
  /// Whole lines typed through a session, key by key.
  private static func typist(_ environment: BenchEnvironment) -> (String) -> String {
    let session = TypingSession(corrector: environment.corrector())
    session.policy = TypingFieldPolicy(autocorrects: true, suggests: false, learns: false)
    return { text in
      session.reset()
      var document = BenchDocument()
      for character in text { document.apply(session.insert(String(character))) }
      return document.text
    }
  }

  static func runRomanceLayoutTests() {
    let spanish = KeyRows.letters(language: .spanish, layout: .qwerty)
    check("es: ñ has a key after l", spanish[1] == Array("asdfghjklñ"))
    let french = KeyRows.letters(language: .french, layout: .azerty)
    check("fr: AZERTY rows", french[0] == Array("azertyuiop") && french[1] == Array("qsdfghjklm"))
    check("fr: AZERTY has an apostrophe key after n", french[2] == Array("wxcvbn'"))
    check("fr: QWERTY is the plain rows", KeyRows.letters(language: .french, layout: .qwerty)[2] == Array("zxcvbnm"))
    check("fr: France types AZERTY", TypingLanguage.french.defaultLayout(from: ["fr-FR", "en-US"]) == .azerty)
    check("fr: Canada types QWERTY", TypingLanguage.french.defaultLayout(from: ["en-CA", "fr-CA"]) == .qwerty)
    check("fr: Canada with Unicode extension types QWERTY", TypingLanguage.french.defaultLayout(from: ["fr-CA-u-hc-h23"]) == .qwerty)
    check("fr: Switzerland types QWERTZ", TypingLanguage.french.defaultLayout(from: ["fr_CH"]) == .qwertz)
    check("the first language with a word list wins", TypingLanguage.preferred(from: ["es-MX", "en-US"]) == .spanish)
    check("3-letter language subtags aren't matched by prefix", TypingLanguage.preferred(from: ["frr-DE", "esu", "de-DE"]) == .german)
    check("es: holding e offers é first", KeyRows.accents(for: "e", hasDedicatedUmlauts: false, language: .spanish).first == "é")
    check("es: ñ is not behind n, which has its own key", !KeyRows.accents(for: "n", hasDedicatedUmlauts: false, language: .spanish).contains("ñ"))
    check("fr: holding e offers é è ê ë first", Array(KeyRows.accents(for: "e", hasDedicatedUmlauts: false, language: .french).prefix(4)) == Array("éèêë"))
    check("fr: holding c offers ç first", KeyRows.accents(for: "c", hasDedicatedUmlauts: false, language: .french).first == "ç")
    check("en: accents are as they were", KeyRows.accents(for: "e", hasDedicatedUmlauts: false) == Array("èéêëēėę"))
    check("keys fold accents only when asked", TypingLexicon.key(of: "Été") == Array("été".utf16)
      && TypingLexicon.key(of: "Été", folding: true) == Array("ete".utf16))
    check("keys normalize NFD decomposed accents", TypingLexicon.key(of: "e\u{0301}te\u{0301}", folding: true) == Array("ete".utf16)
      && TypingLexicon.key(of: "tambie\u{0301}n", folding: true) == Array("tambien".utf16))
    check("œ and æ fold to two letters", TypingLexicon.key(of: "cœur", folding: true) == Array("coeur".utf16)
      && TypingLexicon.key(of: "ex æquo", folding: true) == Array("ex aequo".utf16))
    check("ñ is a letter of its own", TypingLexicon.key(of: "Año", folding: true) == Array("año".utf16))
  }

  static func runSpanishTests(_ environment: BenchEnvironment) {
    let expect = checker(environment)
    // Accents: typed without, put in; typed with, never taken out.
    expect("tambien", "también", "yo")
    expect("mas", "más", "un poco")
    expect("más", "más", "un poco")
    expect("esta", "está", "la casa")
    expect("esta", "esta", "en")
    expect("está", "está", "en")
    expect("Tambien", "También", "")
    // ñ has its own key, and n is still the usual slip for it.
    expect("anos", "años", "diez")
    expect("Espana", "España", "en")
    expect("niño", "niño", "el")
    // Slips.
    expect("qeu", "que", "creo")
    expect("graciss", "gracias", "muchas")
    expect("tiemop", "tiempo", "mucho")
    // The same letters are a word only with their accent, whatever else is a slip away.
    expect("epica", "épica", "una historia")
    // Letters that sound alike, and the silent h.
    expect("nesesario", "necesario", "es")
    expect("dirije", "dirige", "se")
    expect("estremo", "extremo", "el")
    expect("ito", "hito", "un")
    // An accent that was typed is kept in the correction, and rare accented words stay.
    expect("crdó", "creó", "se")
    for word in ["acostó", "alquilé", "enteré", "gruñó", "partí", "nadé"] {
      expect(word, word, "")
    }
    // A rejected 1-edit slip does not block a 0-edit accent restoration.
    expect("lucho", "luchó", "")
    expect("lei", "leí", "")
    // Missed spaces keep accents on the split words.
    expect("dondeesta", "dónde está", "")
    // Learned / contact words matching rare lexicon entries are never overwritten.
    let learnedCorrector = environment.corrector()
    learnedCorrector.learned.insert("aber")
    check("es: learned rare word stays as typed", learnedCorrector.correct("aber", previous: nil, sentenceStart: false).replacement == nil)
    // Names and capitals stay.
    expect("Kowalczyk", "Kowalczyk", "el señor")
    expect("ONU", "ONU", "la")

    let typed = typist(environment)
    check("es: a question keeps its opening mark and its words (\(typed("¿Qué hora es? ")))", typed("¿Qué hora es? ") == "¿Qué hora es? ")
    check("es: the word after ¿ is corrected like any other (\(typed("¿Dónde esta la casa? ")))", typed("¿Dónde esta la casa? ") == "¿Dónde está la casa? ")
    check("es: a sentence typed with its accents stays (\(typed("El niño está aquí y también mañana ")))",
      typed("El niño está aquí y también mañana ") == "El niño está aquí y también mañana ")

    // Undoing an accent correction restores the typed form without blacklisting it for future context.
    let undoSession = TypingSession(corrector: environment.corrector())
    undoSession.policy = TypingFieldPolicy(autocorrects: true, suggests: true, learns: false)
    var undoDoc = BenchDocument()
    for ch in "un poco mas " { undoDoc.apply(undoSession.insert(String(ch))) }
    check("es: mas autocorrects to más", undoDoc.text == "un poco más ")
    if let undoEdit = undoSession.backspace() { undoDoc.apply(undoEdit) }
    check("es: backspace undoes accent correction (got \(undoDoc.text))", undoDoc.text == "un poco mas ")
    check("es: undoing accent correction does not blacklist folded word", !undoSession.corrector.keptAsTyped.contains("mas"))

    // Live emoji suggestions while typing unaccented Spanish words.
    let emojiURL = environment.plugin.appendingPathComponent("ios/Resources/emoji.bin")
    if let catalog = EmojiCatalog(url: emojiURL) {
      let emojiSession = TypingSession(corrector: environment.corrector())
      emojiSession.emojiForWord = { catalog.emoji(forWord: $0, language: .spanish)?.string }
      for ch in "corazon" { _ = emojiSession.insert(String(ch)) }
      check("es: typing corazon offers ❤️ live in the bar", emojiSession.suggestions().contains { $0.kind == .emoji && $0.text == "❤️" })
      emojiSession.reset()
      for ch in "cafe" { _ = emojiSession.insert(String(ch)) }
      check("es: typing cafe offers ☕ live in the bar", emojiSession.suggestions().contains { $0.kind == .emoji && $0.text == "☕" })
    }
  }

  static func runFrenchTests(_ environment: BenchEnvironment) {
    let expect = checker(environment)
    // Accents and ligatures.
    expect("etait", "était", "il")
    expect("ca", "ça", "comme")
    expect("francais", "français", "en")
    expect("coeur", "cœur", "mon")
    expect("où", "où", "la ville")
    expect("à", "à", "il va")
    expect("Etait", "Était", "")
    // Elisions: the apostrophe put back, and the word after one corrected on its own.
    expect("jai", "j'ai", "et")
    expect("cest", "c'est", "oui")
    expect("quil", "qu'il", "pense")
    expect("dou", "d'où", "vient")
    expect("doù", "d'où", "vient")
    expect("jusquou", "jusqu'où", "aller")
    expect("jusqua", "jusqu'à", "aller")
    expect("aujourdhui", "aujourd'hui", "")
    expect("aujourd\u{2019}hui", "aujourd\u{2019}hui", "")
    expect("ami", "ami", "l'")
    expect("hommr", "homme", "l'")
    expect("ecole", "école", "l'")
    expect("un", "un", "d'")
    // A word that is one with the apostrophe left out, when the sentence says so.
    expect("quelle", "qu'elle", "je pense")
    expect("quelle", "quelle", "à")
    // Rare accented words and 0-edit accent restorations.
    for word in ["erré", "maniée", "éprit", "conçurent", "Charmés"] {
      expect(word, word, "")
    }
    expect("donnes", "donnés", "1")
    expect("fauche", "fauché", "1")
    // An elision is typed with its apostrophe: a bare letter is left alone, and completions
    // and swipe never offer bare elisions.
    expect("M", "M", "le")
    let frCorrector = environment.corrector()
    check("fr: aujourd’hui with curly apostrophe is known", frCorrector.correct("aujourd\u{2019}hui", previous: nil, sentenceStart: false).typedIsKnown)
    check("fr: bare elisions are not offered as completions", !frCorrector.correct("jusq", previous: nil, sentenceStart: false).alternatives.contains("jusqu'"))
    // Letters that sound alike.
    expect("bijous", "bijoux", "des")
    // Slips.
    expect("maisno", "maison", "la")
    expect("bonjoir", "bonjour", "")
    // Names and capitals stay (including mid-sentence surnames starting with L/D).
    expect("Kowalczyk", "Kowalczyk", "monsieur")
    expect("Lamour", "Lamour", "monsieur")
    expect("Lhomme", "Lhomme", "monsieur")
    expect("Lavenir", "Lavenir", "monsieur")
    expect("SNCF", "SNCF", "la")

    let typed = typist(environment)
    check("fr: elisions typed right stay (\(typed("L'homme qu'il a vu n'est pas l'ami d'un voisin ")))",
      typed("L'homme qu'il a vu n'est pas l'ami d'un voisin ") == "L'homme qu'il a vu n'est pas l'ami d'un voisin ")
    check("fr: a missed apostrophe and accent are both put back (\(typed("Cest l'ete ")))", typed("Cest l'ete ") == "C'est l'été ")
    check("fr: curly apostrophe elisions and internal apostrophes stay (\(typed("l\u{2019}ete aujourd\u{2019}hui ")))",
      typed("l\u{2019}ete aujourd\u{2019}hui ") == "l\u{2019}été aujourd\u{2019}hui ")

    // What the hit targets and the bar see after an elision: a new word, with the elision before it.
    let session = TypingSession(corrector: environment.corrector())
    for character in "Je pense qu'i" { _ = session.insert(String(character)) }
    let context = session.nextLetterContext()
    check("fr: the word after an elision starts afresh", context.prefix == "i" && context.previous == "qu'" && !context.sentenceStart)
    session.reset()
    for character in "Voici l'" { _ = session.insert(String(character)) }
    check("fr: nothing is being typed right after an elision", session.composing.isEmpty)
    let swiped = session.insertSwiped("ami", alternatives: [])
    check("fr: a word swiped after an elision takes no space before it", swiped.insert == "ami " && session.tail == "Voici l'ami ")
    session.reset()
    for character in "Voici " { _ = session.insert(String(character)) }
    check("fr: a swiped elision takes no space after it", session.insertSwiped("l'", alternatives: []).insert == "l'")
    session.reset()
    for character in "«Bonjour !» " { _ = session.insert(String(character)) }
    check("fr: closing guillemet preserves sentence start", session.nextLetterContext().sentenceStart)
    session.reset()
    for character in "l' " { _ = session.insert(String(character)) }
    check("fr: standalone elision + space yields nil previous", session.nextLetterContext().previous == nil)

    // Live emoji suggestions while typing unaccented French words.
    let emojiURL = environment.plugin.appendingPathComponent("ios/Resources/emoji.bin")
    if let catalog = EmojiCatalog(url: emojiURL) {
      session.reset()
      session.emojiForWord = { catalog.emoji(forWord: $0, language: .french)?.string }
      for ch in "coeur" { _ = session.insert(String(ch)) }
      check("fr: typing coeur offers ❤️ live in the bar", session.suggestions().contains { $0.kind == .emoji && $0.text == "❤️" })
      session.reset()
      for ch in "noel" { _ = session.insert(String(ch)) }
      check("fr: typing noel offers 🎄 live in the bar", session.suggestions().contains { $0.kind == .emoji && $0.text == "🎄" })
    }

    // Swipe never returns bare elisions ("qu'").
    let decoder = SwipeDecoder(lexicon: environment.lexicon(), geometry: environment.geometry())
    var gen = SeededGenerator(seed: 42)
    if let quPath = SwipeSimulator.path(for: "qu", geometry: environment.geometry(), folding: true, generator: &gen) {
      check("fr: swiping q→u never returns bare elision qu'", !decoder.decode(path: quPath, limit: 3).contains("qu'"))
    }

    // The apostrophe key is a letter key on AZERTY: after "l" it is the likely next key.
    let lexicon = environment.lexicon(), geometry = environment.geometry()
    let model = HitTargetModel(lexicon: lexicon, geometry: geometry)
    if let n = geometry.centresByCode[0x6E], let apostrophe = geometry.centresByCode[0x27] {
      let between = CGPoint(x: (n.x + apostrophe.x) / 2 - 2, y: n.y)
      check("fr: fixed targets type the nearer key", model.fixedLetter(at: between) == 0x6E)
      check("fr: after l the boundary leans toward the apostrophe", model.letter(at: between, prefix: [0x6C], previousID: nil) == 0x27)
      check("fr: mid-word it does not", model.letter(at: between, prefix: Array("maiso".utf16), previousID: nil) == 0x6E)
    } else {
      check("fr: AZERTY geometry has n and the apostrophe", false)
    }
  }
}
