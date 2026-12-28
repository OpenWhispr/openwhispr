import CoreGraphics
import Foundation

/// Costs and thresholds of the correction model, in log10 units so they add to the language
/// model's log10 probabilities. Tuned on the benchmark dev splits only. The defaults are
/// English's; `init(language:)` has what the other languages change.
struct AutocorrectParameters {
  /// A neighbouring key hit instead (distance up to ~1.3 key pitches).
  var adjacentSubstitution = 1.5
  /// Any other letter typed instead.
  var farSubstitution = 4.2
  /// A vowel for another vowel: a spelling mistake more than a slip.
  var vowelSubstitution = 2.8
  /// u typed for ü, a for ä, o for ö, ss for ß: the quick way to type them on a keyboard
  /// that has them only behind a held key.
  var accentSubstitution = 0.6
  /// The same where the umlauts have no key of their own: the plain letter is then how they are
  /// typed, and no edit at all.
  var heldUmlaut = 0.1
  /// …and how much likelier the word with the umlaut has to be when the plain letters are a
  /// word too ("schon" → "schön").
  var heldUmlautMargin = 0.3
  /// A letter for one that sounds the same in the language (English c/s, i/y; German d/t,
  /// ä/e; Spanish b/v, c/s/z; French s/x, d/t). English spelling is the least regular of the four, so the
  /// sound says least there.
  var soundAlikeSubstitution = 2.4
  /// The Spanish h, which is silent, left out ("ito" for "hito").
  var missedSilentLetter = 1.2
  var transposition = 1.4
  var missedLetter = 1.5
  /// The second of a double letter missed ("accomodate").
  var missedDoubleLetter = 0.5
  var extraLetter = 3.3
  /// An extra letter on a key next to the one before or after it.
  var extraNeighbour = 2.3
  /// A letter typed twice ("sufferring").
  var extraDoubleLetter = 1.3
  /// Added to an edit of the first letter, which is rarely the wrong one.
  var firstLetterPenalty = 0.3
  /// A second edit in the same word costs this much more.
  var secondEditPenalty = 0.6
  /// log10 P that a typed word the lexicon lacks is what the user meant.
  var unknownWord = -8.8
  /// The same for a capitalised word at the start of a sentence, which may be a name.
  var unknownSentenceStart = -8.0
  /// The same for a capitalised word mid-sentence, which is usually a name.
  var unknownName = -7.4
  /// Per letter beyond four, taken off the unknown-word thresholds above: the longer an
  /// unknown word, the less likely it sits one slip from a real word by chance.
  var unknownLengthPenalty = 0.4
  var nameLengthPenalty = 0.5
  /// A known word with a regular ending the lexicon happens to lack ("shuttles", "googled")
  /// scores as its stem less this…
  var inflectedPenalty = 1.0
  /// …but never above this: a form more frequent than the lexicon's rarest words would be in
  /// the lexicon, so "woulds" is no likelier than they are, and "arguement" gives way to
  /// "argument".
  var inflectedCeiling = -8.8
  /// Typed with a capital mid-sentence, a correction to a word the lexicon writes in lower
  /// case costs this: the capital says name (or, in German, noun).
  var lowerCaseForCapitalised = 1.2
  /// Typed in lower case, a correction to a word the lexicon only has capitalised costs this.
  var capitalisedForLowerCase = 0.9
  /// A correction has to beat the typed word by this much.
  var margin = 0.05
  /// …and by this much when the typed word is a word itself ("form" → "from").
  var realWordMargin = 1.0
  /// A typed word rarer than this (log10 frequency) gives way without the word before
  /// vouching for its replacement, when that is commoner by `rareRealWordLead` ("teh", which
  /// the word list has, for "the"). Off in German, where `unsupportedRealWordMargin` does it.
  var rareRealWord = -5.4
  var rareRealWordLead = 3.0
  /// What reading one typed word as two with a missed space costs.
  var missedSpace = 2.0
  /// What reading one typed word as a French elision and the word after it costs
  /// ("jai" → "j'ai"): the apostrophe is the keystroke most often skipped.
  var missedApostrophe = 1.0
  /// …and by how much that reading has to beat the typed word when it is a word itself
  /// ("quelle" → "qu'elle").
  var elisionMargin = 0.6
  /// A correction that leaves out an accent the user typed costs this ("crdó" is "creó", not
  /// "creo").
  var droppedAccent = 2.0
  /// Added to either margin when the correction is the typed word with another regular
  /// ending.
  var otherFormMargin = 1.4
  /// …and this as well when the typed word is itself a regular form the lexicon lacks
  /// (so regular inflections stay, whatever `inflectedCeiling` makes of them against other words).
  var inflectedFormMargin = 1.2
  /// log10 P of a German compound of known words that the lexicon lacks: only a listed
  /// word a slip away and far likelier replaces it ("Lebenstil" → "Lebensstil").
  var compoundWord = -7.0
  /// Taken off a German compound mended in one part ("Hundeschuke" → "Hundeschule"), which
  /// scores as the mended part.
  var compoundPenalty = 2.0
  /// A real word is only swapped for a much more frequent form of the same key ("ill" →
  /// "I'll"; in Spanish and French, the same letters with an accent: "esta" → "está").
  var sameKeyMargin = 1.2
  /// How much less a completion counts than a correction of the same probability, when
  /// ranking the bar's alternatives.
  var completionPenalty = 0.4
  /// Typed in lower case, letters the lexicon only has as a name ("emil" beside "Emil") give
  /// way to another word that beats the name by this much, without the word before having
  /// to vouch for it ("teo" → "two"). English and German.
  var lowerCaseNameMargin = 1.6
  /// The same where the word before does vouch for the other word, against the noun as if it
  /// had its capital: "der wein" is no slip for "der sein". German only, whose nouns all have
  /// one that is often left out.
  var lowerCaseNounMargin = -Double.infinity
  /// A correction of an unknown word typed with a capital mid-sentence that only doubles a
  /// letter or drops one of a pair costs this: names double letters as they please
  /// ("Masoud" is not "Massoud"). English only.
  var nameDoubleLetter = 2.2
  /// A typed real word gives way to a word the word before it has not been seen with when
  /// that word beats it by this much, the sentence's say being the candidates' own scores.
  /// English and German; elsewhere the word before has to vouch.
  var unsupportedRealWordMargin = 1.4
  /// A real word typed with a capital mid-sentence reads as a name and stays, unless the word
  /// before it has been seen with the correction, which then has to beat it by this much
  /// ("the Untied States"). English and German.
  var nameRealWordMargin = 1.0
  /// A run of two or three letters typed twice ("oppositition", "admininistrative").
  var repeatedChunk = 2.0
  /// Two vowels swapped: the commonest misspelling of all ("recieve", "wierd", "peice").
  var vowelTransposition = 0.7
  /// Two letters swapped around the one between them ("nessecary", "precedessor").
  var distantTransposition = 3.0
  /// Log10 penalty per unit of normalized squared pitch distance excess from the nearest key.
  var spatialWeight = 2.6
  /// Spatial excess below this means the tap landed near a key border (outside the drawn
  /// keycap): only then does where the finger landed make another letter cheaper to read.
  var spatialAmbiguousThreshold = 0.35
  /// Margin (in log10 units) required for a retroactive 2-word revision on space when the
  /// previous word's alternative was spatially ambiguous.
  var retroactiveSpatialMargin = 0.55

  init(language: TypingLanguage = .english) {
    switch language {
    case .english, .chinese: return
    case .german: break
    case .spanish, .french:
      missedLetter = 2.1
      lowerCaseForCapitalised = 0.9
      soundAlikeSubstitution = 1.4
      realWordMargin = 0.6
      inflectedFormMargin = 0
      lowerCaseNameMargin = .infinity
      nameDoubleLetter = 0
      unsupportedRealWordMargin = .infinity
      nameRealWordMargin = .infinity
      repeatedChunk = .infinity
      vowelTransposition = .infinity
      distantTransposition = .infinity
      // The plain letters are how an accented word is typed, so the form with the accent
      // needs less of a lead than an apostrophe does in English. French asks for more: "a"
      // and "à" are both everywhere, and the word before often can't tell them apart.
      sameKeyMargin = language == .spanish ? 0.2 : 0.3
      // The word lists are larger than the English one, as the German is: fewer strangers,
      // and more rare words that a slip in a common one happens to spell.
      unknownWord = -8.5
      unknownSentenceStart = -8.5
      unknownName = -7.5
      rareRealWord = -5.5
      rareRealWordLead = 1.6
      inflectedCeiling = language == .spanish ? -8.8 : -8.2
      if language == .spanish { otherFormMargin = 1.0 }
      return
    }
    soundAlikeSubstitution = 2.1
    otherFormMargin = 1.0
    inflectedFormMargin = 0
    rareRealWord = -.infinity
    // Every noun has a capital, so letters without theirs are usually still that noun ("wein"
    // is not "sein"), seldom only a name.
    lowerCaseNameMargin = 2.0
    lowerCaseNounMargin = 1.0
    nameDoubleLetter = 0
    // The German keyboard has umlaut keys, and "schon" and "schön" are both words.
    accentSubstitution = 1.8
    missedLetter = 1.7
    // Double letters are everywhere in German, so one typed is less often a slip.
    extraDoubleLetter = 2.3
    // The lexicon is larger and the words longer: fewer strangers.
    unknownWord = -8.8
    unknownSentenceStart = -8.8
    unknownLengthPenalty = 0.6
    inflectedCeiling = -9.4
    margin = 0.3
    // A capital mid-sentence is a noun, not a name: no reason to leave the word alone, and
    // every reason to correct it to a noun.
    unknownName = -7.9
    lowerCaseForCapitalised = 1.5
    compoundWord = -9.0
    compoundPenalty = 3.5
  }
}

struct WordHypothesis {
  var word: String
  var id: Int
  /// Log10 score given left context minus edit/spatial cost.
  var score: Double
  var cost: Double
  var allSpatialAmbiguous: Bool
}

struct CorrectionResult {
  /// The typed word is one the keyboard knows, as typed.
  var typedIsKnown = false
  /// What to replace the typed word with at a word boundary; nil leaves it.
  var replacement: String?
  /// Other words worth offering, best first (corrections, then completions).
  var alternatives: [String] = []
  /// Top candidate readings of the word (including the typed word when known), used by
  /// retroactive multi-word context correction on the following space.
  var hypotheses: [WordHypothesis] = []
}

/// Words the user has taught the keyboard and words iOS supplies (contacts, text
/// replacements): known words outside the bundled lexicon.
struct SupplementaryWords {
  /// Key → the word as written.
  private(set) var words: [[UInt16]: String] = [:]
  /// Whether keys leave accents out, as the word list's do (`TypingLexicon.foldsAccents`).
  let folding: Bool

  init(folding: Bool = false) { self.folding = folding }

  mutating func insert(_ word: String) {
    let key = TypingLexicon.key(of: word, folding: folding)
    guard !key.isEmpty else { return }
    words[key] = word
  }

  mutating func remove(_ word: String) { words[TypingLexicon.key(of: word, folding: folding)] = nil }
  mutating func removeAll() { words.removeAll() }
  func word(forKey key: [UInt16]) -> String? { words[key] }
  var isEmpty: Bool { words.isEmpty }
}

final class Autocorrector {
  let lexicon: TypingLexicon
  let language: TypingLanguage
  var geometry: KeyGeometry {
    didSet { rebuildKeyCentres() }
  }
  var parameters: AutocorrectParameters
  var learned: SupplementaryWords
  /// Words whose correction the user undid: never corrected again this session.
  var keptAsTyped: Set<String> = []
  private let soundAlikes: Set<UInt32>
  private var keyCentres: [(code: UInt16, x: Double, y: Double)] = []

  /// The user turned down a correction of this word; however it is capitalised next time,
  /// it stays as typed.
  func keepAsTyped(_ word: String) {
    keptAsTyped.insert(word.replacingOccurrences(of: "\u{2019}", with: "'").lowercased())
  }

  init(lexicon: TypingLexicon, language: TypingLanguage, geometry: KeyGeometry) {
    self.lexicon = lexicon
    self.language = language
    self.geometry = geometry
    learned = SupplementaryWords(folding: lexicon.foldsAccents)
    parameters = AutocorrectParameters(language: language)
    soundAlikes = Autocorrector.soundAlikePairs(language)
    rebuildKeyCentres()
  }

  private func rebuildKeyCentres() {
    keyCentres = geometry.centresByCode.sorted { $0.key < $1.key }.map {
      ($0.key, Double($0.value.x), Double($0.value.y))
    }
  }

  /// ä, ö, ü and ß are typed as a, o, u and s.
  private var holdsUmlauts: Bool { language == .german && geometry.lacksUmlautKeys }

  /// Whether two words are typed the same way here: they differ at most in letters the
  /// keys don't tell apart, "fur" and "fuer" for "für" where ü has no key.
  func areTypedAlike(_ first: String, _ second: String) -> Bool {
    let a = lexicon.key(of: first), b = lexicon.key(of: second)
    return a == b || (holdsUmlauts && (isTyped(a, for: b) || isTyped(b, for: a)))
  }

  /// Whether `typed` is `word` with its umlauts and ß typed as plain letters or spelled out.
  private func isTyped(_ typed: [UInt16], for word: [UInt16]) -> Bool {
    var position = 0
    for letter in word {
      guard position < typed.count else { return false }
      if typed[position] != letter {
        guard KeyGeometry.unaccented(letter) == typed[position] else { return false }
        if isSpelledOut(letter, in: typed, at: position) { position += 1 }
      }
      position += 1
    }
    return position == typed.count
  }

  // MARK: Correction

  private struct Found {
    var cost: Double
    var edits: Int
    var hasRepeatedChunk = false
    var allSpatialAmbiguous = false
  }

  private struct Candidate {
    var id: Int
    var score: Double
    var cost: Double
    var edits: Int
    var allSpatialAmbiguous: Bool
  }

  private struct SpatialInfo {
    let points: [CGPoint?]
    /// The centre of each typed letter's key.
    let typedCentres: [CGPoint?]
    let minD2: [Double]
    let typedExcess: [Double]
    let isAmbiguous: [Bool]
    let totalTypedExcess: Double
    let ambiguousCount: Int
  }

  /// Squared distance in key pitches; `spatialInfo` only exists when both pitches are positive.
  private func normalizedSquaredDistance(from point: CGPoint, to centre: CGPoint) -> Double {
    let dx = Double(point.x - centre.x) / Double(geometry.pitch)
    let dy = Double(point.y - centre.y) / Double(geometry.rowPitch)
    return dx * dx + dy * dy
  }

  private func spatialInfo(for key: [UInt16], tapPoints: [CGPoint?]?) -> SpatialInfo? {
    guard let tapPoints, tapPoints.count == key.count, !keyCentres.isEmpty,
      geometry.pitch > 0, geometry.rowPitch > 0,
      tapPoints.contains(where: { $0 != nil })
    else { return nil }
    let invPitch = 1.0 / Double(geometry.pitch)
    let invRowPitch = 1.0 / Double(geometry.rowPitch)
    let weight = parameters.spatialWeight
    var typedCentres = [CGPoint?](repeating: nil, count: key.count)
    var minD2 = [Double](repeating: 0, count: key.count)
    var typedExcess = [Double](repeating: 0, count: key.count)
    var isAmbiguous = [Bool](repeating: false, count: key.count)
    var totalTypedExcess = 0.0
    var ambiguousCount = 0

    for i in key.indices {
      guard let point = tapPoints[i] else { continue }
      let px = Double(point.x), py = Double(point.y)
      var best = Double.infinity
      var second = Double.infinity
      var bestCode: UInt16 = 0
      for entry in keyCentres {
        let dx = (px - entry.x) * invPitch
        let dy = (py - entry.y) * invRowPitch
        let d2 = dx * dx + dy * dy
        if d2 < best {
          second = best
          best = d2
          bestCode = entry.code
        } else if d2 < second {
          second = d2
        }
      }
      minD2[i] = best
      let typedCode = key[i]
      typedCentres[i] = geometry.centre(typedCode)
      let typedD2 = typedCentres[i].map { normalizedSquaredDistance(from: point, to: $0) } ?? best
      let tExcess = weight * max(0, typedD2 - best)
      typedExcess[i] = tExcess
      totalTypedExcess += tExcess
      let otherD2 = bestCode == typedCode ? second : best
      let oExcess = weight * max(0, otherD2 - best)
      if oExcess < parameters.spatialAmbiguousThreshold {
        isAmbiguous[i] = true
        ambiguousCount += 1
      }
    }
    return SpatialInfo(
      points: tapPoints,
      typedCentres: typedCentres,
      minD2: minD2,
      typedExcess: typedExcess,
      isAmbiguous: isAmbiguous,
      totalTypedExcess: totalTypedExcess,
      ambiguousCount: ambiguousCount
    )
  }

  /// The correction for `typed` at a word boundary, and alternatives for the suggestion bar.
  /// `previous` is the word before it; nil at the start of a sentence. `tapPoints`, when
  /// present, gives where the finger actually landed for each letter of `typed` in `geometry`
  /// coordinates.
  func correct(
    _ typed: String, previous: String?, sentenceStart: Bool,
    tapPoints: [CGPoint?]? = nil, wantsAlternatives: Bool = true
  ) -> CorrectionResult
  {
    var result = CorrectionResult()
    let key = lexicon.key(of: typed)
    guard !key.isEmpty, key.count <= 28 else { return result }
    let spatial = spatialInfo(for: key, tapPoints: tapPoints)
    let previousID = sentenceStart ? TypingLexicon.sentenceStart : previous.flatMap { lexicon.id(of: $0) }
    let shape = CaseShape(of: typed)

    // The typed word itself. Smart quotes turn "'" into "\u{2019}"; match against the
    // lexicon's straight apostrophes so "aujourd’hui" and "don’t" stay known.
    let normalizedTyped = typed.contains("\u{2019}") ? typed.replacingOccurrences(of: "\u{2019}", with: "'") : typed
    let sameKey = lexicon.allIDs(forKey: key)
    var typedScore: Double
    var typedID: Int?
    for id in sameKey where matchesAsTyped(normalizedTyped, form: lexicon.word(id), shape: shape, sentenceStart: sentenceStart) {
      typedID = id
      break
    }
    // Shouting and inner capitals are deliberate: acronyms, names, "iPhone".
    if typedID == nil, shape == .upper || shape == .mixed {
      result.typedIsKnown = !sameKey.isEmpty
      return result
    }
    // "group's", "dogs'": a known word with a possessive is a known word.
    let apostrophes = typed.filter { $0 == "'" || $0 == "\u{2019}" }.count
    if typedID == nil, apostrophes > 0 {
      for suffix in ["'s", "\u{2019}s", "'", "\u{2019}"] where typed.hasSuffix(suffix) {
        let stem = String(typed.dropLast(suffix.count))
        if !stem.isEmpty, !lexicon.ids(forKey: lexicon.key(of: stem)).isEmpty || learned.word(forKey: lexicon.key(of: stem)) != nil {
          result.typedIsKnown = true
          return result
        }
      }
    }
    // Learned and system-supplied words only stand in where the lexicon has nothing under
    // this spelling. iOS's own word list (contacts, replacements) can carry entries like "i",
    // which must not shadow the lexicon's "I".
    if typedID == nil, sameKey.isEmpty, let learnedWord = learned.word(forKey: key) {
      result.typedIsKnown = true
      if learnedWord != typed, shape == .lower, learnedWord.lowercased() != typed {
        // Learned with capitals or an apostrophe of its own.
        result.replacement = learnedWord
      }
      return result
    }
    // Swiss spelling has no ß, so one was held for on purpose.
    if lexicon.writesDoubleS, key.contains(0xDF) {
      result.typedIsKnown = true
      return result
    }
    // The typed word in its other capitalisation ("Hell" and "hell") is the same word: its
    // forms count together, and none of them is a correction of another.
    let typedLower = normalizedTyped.lowercased()
    var typedForms: [Int] = []
    if typedID != nil {
      typedForms = sameKey.filter { lexicon.word($0).lowercased() == typedLower }
    }
    let capitalisedMidSentence = shape == .capitalised && !sentenceStart
    // An accent the user went to the trouble of typing on a word that has it stays: "más" is
    // never turned into "mas", nor "où" into "ou". In German the same goes for a letter held
    // for ("ißt", "muß" as it was spelled before 1996, and "sähen" without umlaut keys).
    let keepsHeldLetters = typedID != nil && key.contains { geometry.heldLetters.values.contains($0) }
    let keepsAccents = typedID != nil && (keepsHeldLetters || lexicon.hasAccents(typed))
    let learnedAsTyped = learned.word(forKey: key).map {
      $0.replacingOccurrences(of: "\u{2019}", with: "'").lowercased() == typedLower
    } ?? false
    // A capital mid-sentence on a word that is a noun says which was meant: "Ware" is not "wäre".
    let typedNoun = capitalisedMidSentence && typedForms.contains(where: hasCapital)
    var inflected = false
    if typedID != nil {
      result.typedIsKnown = true
      typedScore = log10(typedForms.reduce(0) { $0 + pow(10, lexicon.log10Probability(of: $1, after: previousID)) })
    } else if isCompound(key) {
      result.typedIsKnown = true
      typedScore = parameters.compoundWord
    } else if let stem = inflectionStem(of: key) {
      inflected = true
      typedScore = min(lexicon.log10Frequency(stem) - parameters.inflectedPenalty, parameters.inflectedCeiling)
    } else {
      let extra = Double(max(0, key.count - 4))
      typedScore = capitalisedMidSentence
        ? parameters.unknownName - parameters.nameLengthPenalty * extra
        : (shape == .capitalised ? parameters.unknownSentenceStart : parameters.unknownWord)
          - parameters.unknownLengthPenalty * extra
    }
    if keptAsTyped.contains(typedLower) {
      result.typedIsKnown = true
      typedScore = 0
    } else if let spatial {
      typedScore -= spatial.totalTypedExcess
    }
    // All capitals are typed on purpose, also for a word the lexicon has.
    let deliberate = shape == .upper

    // "Alqn's": a possessive of a word the lexicon has no possessive for is corrected as
    // that word.
    if typedID == nil, typedScore < 0, apostrophes == 1, !deliberate {
      for suffix in ["'s", "\u{2019}s"] where typed.hasSuffix(suffix) {
        let stem = String(typed.dropLast(suffix.count))
        guard stem.count >= 3 else { continue }
        let stemPoints: [CGPoint?]? = tapPoints.map { Array($0.prefix(lexicon.key(of: stem).count)) }
        let inner = correct(stem, previous: previous, sentenceStart: sentenceStart, tapPoints: stemPoints, wantsAlternatives: false)
        if let replacement = inner.replacement, !replacement.contains("'") {
          result.replacement = replacement + suffix
          return result
        }
      }
    }

    var found: [Int: Found] = [:]
    let normalMaxEdits = key.count <= 2 ? 0 : (key.count <= 4 ? 1 : 2)
    let budget = key.count <= 4 ? 3.2 : 6.5
    // Taps on a key border can each be read as the neighbouring letter, beyond the usual
    // number of edits, as long as nothing else about the word changes.
    let maxSpatialEdits = key.count < 2 ? 0 : min(key.count == 2 ? 1 : 3, spatial?.ambiguousCount ?? 0)
    if max(normalMaxEdits, maxSpatialEdits) > 0 || holdsUmlauts, typedScore < 0 || wantsAlternatives {
      search(
        key: key, maxEdits: normalMaxEdits, maxSpatialEdits: maxSpatialEdits, budget: budget,
        spatial: spatial, into: &found
      )
    }
    let zeroEditCost = spatial?.totalTypedExcess ?? 0
    for id in sameKey { found[id] = Found(cost: zeroEditCost, edits: 0, allSpatialAmbiguous: false) }

    // Accents the user went to the trouble of typing were typed on purpose.
    let typedAccents = lexicon.hasAccents(typed) ? accentedLetters(of: typedLower) : []
    let sameKeyMargin = holdsUmlauts
      ? parameters.heldUmlautMargin : parameters.sameKeyMargin
    var scored: [Candidate] = []
    scored.reserveCapacity(found.count)
    for (id, hit) in found where !typedForms.contains(id) {
      // An apostrophe the user typed is never taken away.
      if apostrophes > 0, !lexicon.utf8(id).contains(0x27) { continue }
      if keepsAccents, hit.edits == 0 { continue }
      if holdsUmlauts, hit.edits == 0, !sameKey.contains(id) {
        if learnedAsTyped || (typedNoun && !hasCapital(id)) || isOldSpelling(id) { continue }
      }
      // An elision is typed with its apostrophe: "m" is never "m'".
      if apostrophes == 0, lexicon.utf8(id).last == 0x27 { continue }
      let keepsTypedAccents = typedAccents.isEmpty || holds(typedAccents, in: accentedLetters(of: lexicon.word(id).lowercased()))
      // Two typed letters dropped is not a slip: it is usually a missed space ("Kimis" is
      // "Kim is", not "Kim"), which the split below handles. A single repeated-chunk edit
      // drops 2–3 letters on purpose, so allow it to combine with one other edit.
      if !hit.hasRepeatedChunk, hit.edits >= 2, key.count - lexicon.key(of: lexicon.word(id)).count >= 2 { continue }
      var score = lexicon.log10Probability(of: id, after: previousID) - hit.cost
      if !keepsTypedAccents { score -= hit.edits == 0 ? parameters.droppedAccent / 2 : parameters.droppedAccent }
      // How the word was capitalised says what kind of word was meant.
      if capitalisedMidSentence {
        if hit.edits > 0 || holdsUmlauts, !hasCapital(id) { score -= parameters.lowerCaseForCapitalised }
        if hit.edits == 1, sameKey.isEmpty, parameters.nameDoubleLetter > 0,
          Autocorrector.differByADoubledLetter(key, lexicon.key(of: lexicon.word(id)))
        {
          score -= parameters.nameDoubleLetter
        }
      } else if shape == .lower, hasCapital(id) {
        score -= parameters.capitalisedForLowerCase
      }
      scored.append(Candidate(
        id: id, score: score, cost: hit.cost, edits: hit.edits,
        allSpatialAmbiguous: hit.allSpatialAmbiguous
      ))
    }
    scored.sort { $0.score != $1.score ? $0.score > $1.score : $0.id < $1.id }
    mergeCaseForms(&scored, typedInLowerCase: shape == .lower)

    // A word the lexicon has under this spelling (in any capitalisation) is a real word. It
    // usually gives way only on evidence from the sentence ("away form" → "from"): elsewhere
    // only a much stronger margin (`unsupportedRealWordMargin`, `nameRealWordMargin`,
    // `lowerCaseNameMargin`, or `rareRealWord`) overrides it, and never a word the user
    // explicitly accented or taught/has in contacts.
    // Typed in lower case, letters the lexicon only has as an acronym ("ets" beside "ETS")
    // are no word.
    let onlyShouted = shape == .lower && typedID == nil && sameKey.allSatisfy {
      let form = lexicon.word($0)
      return form.count > 1 && form == form.uppercased()
    }
    var best = scored.first
    var gateMargin: Double?
    // "grosse" beside the surname "Grosse": typed in lower case it is "große" without its ß.
    let spellsOutSharpS = language == .german && shape == .lower && typedID == nil && best.map {
      let word = lexicon.word($0.id)
      return word.contains("ß") && lexicon.key(of: word.replacingOccurrences(of: "ß", with: "ss")) == key
    } ?? false
    // The umlaut reading of letters that are a noun without its capital ("ohr" beside "Ohr")
    // has to beat the noun.
    let bareNoun = holdsUmlauts && typedID == nil
      ? scored.first { $0.edits == 0 && lexicon.word($0.id).lowercased() == typedLower } : nil
    let otherForm = scored.first {
      $0.edits == 0 && lexicon.word($0.id).lowercased() != typedLower
        && $0.score > (bareNoun?.score ?? -.infinity) + (bareNoun == nil ? 0 : sameKeyMargin)
    }
    if let top = best, top.edits > 0, !sameKey.isEmpty, !onlyShouted, !spellsOutSharpS {
      let typedAsName = shape == .capitalised && !sentenceStart
      let contextSupports = previousID.map { lexicon.pairLog10(previous: $0, word: top.id) != nil } ?? false
      // …unless the typed word is one of the lexicon's rarest and the other far commoner:
      // more words in the list means more slips that happen to be one ("pro" for "por").
      // Never override a word the user explicitly accented or taught/has in contacts.
      let typedFrequency = sameKey.first.map(lexicon.log10Frequency) ?? 0
      let protected = keepsAccents || learnedAsTyped
      let rare = !protected
        && typedFrequency < parameters.rareRealWord
        && lexicon.log10Frequency(top.id) > typedFrequency + parameters.rareRealWordLead
      // When actual tap coordinates landed right on the border (or closer to `top` than to
      // `typed`), the physical touch itself is evidence that `typed` may be a slip.
      let spatialEvidence = !protected && !typedAsName && top.allSpatialAmbiguous
        && (top.cost - zeroEditCost) < parameters.spatialAmbiguousThreshold
      // Letters that are only a name or a German noun ("teo" beside "Teo"), typed without the
      // capital. Not when `sameKey` also holds an apostrophe form ("D'oh" beside "DOH").
      let name = !protected && typedID == nil && shape == .lower
        && sameKey.allSatisfy({ lexicon.word($0).lowercased() == typedLower })
        ? scored.first { $0.edits == 0 }
        : nil
      let beatsNoun = name.map {
        top.score > $0.score + parameters.capitalisedForLowerCase + parameters.lowerCaseNounMargin
      } ?? true
      if keepsHeldLetters {
        best = nil
      } else if contextSupports, !beatsNoun {
        best = otherForm
      } else if spatialEvidence && contextSupports {
        gateMargin = min(parameters.realWordMargin, 0.55)
      } else if typedAsName || !(contextSupports || rare) {
        // A name without its capital is weaker evidence of a word: one that beats it clearly
        // stays the correction.
        if name.map({ top.score > $0.score + parameters.lowerCaseNameMargin }) != true {
          let spatialAllowed: Double
          if parameters.unsupportedRealWordMargin.isFinite,
            spatialEvidence, (top.cost - zeroEditCost) < 0.25
          {
            spatialAllowed = min(parameters.unsupportedRealWordMargin, 1.0)
          } else {
            spatialAllowed = parameters.unsupportedRealWordMargin
          }
          let allowed = protected
            ? .infinity
            : (typedAsName
              ? (contextSupports ? parameters.nameRealWordMargin : .infinity)
              : spatialAllowed)
          if typedID != nil, allowed < .infinity {
            // The slip stays in the running, but has to win by this much.
            gateMargin = allowed
          } else {
            // Fall back to the best 0-edit form ("epica" → "épica", "dont" → "don't",
            // "donnes" → "donnés") instead of letting a rejected slip block it.
            best = otherForm
          }
        }
      }
    }
    var replacementScore = -Double.infinity
    func tryCandidate(_ candidate: Candidate) {
      var needed: Double
      if typedID != nil {
        needed = candidate.edits == 0 ? sameKeyMargin : (gateMargin ?? parameters.realWordMargin)
      } else {
        needed = parameters.margin
      }
      // "shuttles" for "shuttle": another form of the same word is rarely a slip, and the
      // word before says little about which form was meant.
      if candidate.edits > 0, areFormsOfOneWord(key, lexicon.key(of: lexicon.word(candidate.id))) {
        needed += parameters.otherFormMargin
        if inflected { needed += parameters.inflectedFormMargin }
      }
      if candidate.score > typedScore + needed {
        let replacement = shape.apply(to: lexicon.word(candidate.id), sentenceStart: sentenceStart)
        if replacement != typed {
          result.replacement = replacement
          replacementScore = candidate.score
        }
      }
    }
    if let best, typedScore < 0, !deliberate {
      tryCandidate(best)
      if result.replacement == nil, best.edits > 0, let otherForm { tryCandidate(otherForm) }
    }
    // A missed space: two known words run together ("withthis"). Offered only for a word the
    // lexicon doesn't have, and only when it beats both leaving the word and any single-word
    // correction.
    // The letters of a word the lexicon has can still be an elision and its word with the
    // apostrophe left out ("quelle" for "qu'elle"), which has to be much the likelier reading.
    let unknown = typedID == nil && sameKey.isEmpty
    if unknown || (!language.elisions.isEmpty && !capitalisedMidSentence), typedScore < 0, apostrophes == 0, !deliberate,
      let split = splitCorrection(
        of: typed, key: key, previousID: previousID,
        elisionsOnly: !unknown, capitalisedMidSentence: capitalisedMidSentence
      ),
      split.score > typedScore + (unknown ? parameters.margin : parameters.elisionMargin),
      split.score > replacementScore
    {
      result.replacement = split.text
    }
    if result.replacement == nil, typedID == nil, typedScore < 0, shape == .capitalised, apostrophes == 0,
      !inflected, !result.typedIsKnown,
      let compound = compoundCorrection(of: key), compound.score > typedScore + parameters.margin
    {
      result.replacement = shape.apply(to: compound.text, sentenceStart: sentenceStart)
    }

    // "Johannesburger" is a form of "Johannesburg", not a burgher.
    if result.replacement == nil, unknown, typedScore < 0, !deliberate, apostrophes == 0, inflectionStem(of: key) == nil,
      let compound = umlautCompound(of: key, isKnown: result.typedIsKnown, noun: capitalisedMidSentence)
    {
      result.replacement = shape.apply(to: compound, sentenceStart: sentenceStart)
    }

    // Collect top hypotheses for retroactive multi-word context correction on the next space.
    if !deliberate, apostrophes == 0, !keepsAccents {
      var hypotheses: [WordHypothesis] = []
      hypotheses.reserveCapacity(5)
      if let typedID {
        hypotheses.append(WordHypothesis(
          word: typed, id: typedID, score: typedScore, cost: zeroEditCost,
          allSpatialAmbiguous: false
        ))
      }
      for candidate in scored.prefix(4) {
        let word = shape.apply(to: lexicon.word(candidate.id), sentenceStart: sentenceStart)
        if hypotheses.contains(where: { $0.id == candidate.id || $0.word == word }) { continue }
        hypotheses.append(WordHypothesis(
          word: word, id: candidate.id, score: candidate.score, cost: candidate.cost,
          allSpatialAmbiguous: candidate.allSpatialAmbiguous
        ))
      }
      result.hypotheses = hypotheses
    }

    if wantsAlternatives {
      var seen: Set<String> = [typed]
      if let replacement = result.replacement { seen.insert(replacement) }
      // Corrections and completions compete on one scale, so "Hel" offers "Hello" and
      // "Help" ahead of unlikely respellings.
      var offers = scored.prefix(6).map { (id: Int, score: Double)($0.id, $0.score) }
      for completion in scoredCompletions(ofKey: key, previousID: previousID, limit: 4) {
        offers.append((completion.id, completion.score - parameters.completionPenalty))
      }
      offers.sort { $0.score != $1.score ? $0.score > $1.score : $0.id < $1.id }
      for offer in offers {
        let word = shape.apply(to: lexicon.word(offer.id), sentenceStart: sentenceStart)
        if seen.insert(word).inserted { result.alternatives.append(word) }
      }
    }
    return result
  }

  /// The accented UTF-16 code units of a lower-cased word, in order, where the lexicon's keys
  /// leave accents out.
  private func accentedLetters(of word: String) -> [UInt16] {
    guard lexicon.foldsAccents else { return [] }
    let source = word.utf16.contains(where: { $0 >= 0x0300 && $0 <= 0x036F })
      ? word.precomposedStringWithCanonicalMapping : word
    return source.utf16.filter(TypingLexicon.isFolded)
  }

  /// Whether `letters` are among `others`, in the same order.
  private func holds(_ letters: [UInt16], in others: [UInt16]) -> Bool {
    var rest = others[...]
    for letter in letters {
      guard let index = rest.firstIndex(of: letter) else { return false }
      rest = rest[rest.index(after: index)...]
    }
    return true
  }

  /// "Masoud" and "Massoud": one key is the other with a single letter doubled (not tripled).
  static func differByADoubledLetter(_ a: [UInt16], _ b: [UInt16]) -> Bool {
    let (short, long) = a.count < b.count ? (a, b) : (b, a)
    guard long.count == short.count + 1 else { return false }
    var index = 0
    while index < short.count, short[index] == long[index] { index += 1 }
    // `index` is the first place they part: the extra letter sits there, after its twin,
    // and not as a third copy in a row ("Mattt" is a slip, not a spelling variant).
    guard index > 0, long[index] == long[index - 1],
      index < 2 || long[index - 2] != long[index]
    else { return false }
    return long[(index + 1)...].elementsEqual(short[index...])
  }

  /// Whether the lexicon writes the word with a capital ("Monday", "iPhone", German nouns).
  private func hasCapital(_ id: Int) -> Bool {
    let word = lexicon.word(id)
    return word != word.lowercased()
  }

  /// "Department" and "department" are one word to correct to: among the best candidates,
  /// forms that differ only in capitals pool their scores, and the form that goes in is the
  /// lower-case one when the word was typed in lower case, else the likelier one.
  /// `scored` is sorted best first and stays so.
  private func mergeCaseForms(_ scored: inout [Candidate], typedInLowerCase: Bool) {
    var changed = false
    var index = 0
    while index < min(scored.count, 3) {
      let first = scored[index]
      let lower = lexicon.word(first.id).lowercased()
      var forms = [first]
      for sibling in lexicon.ids(forKey: lexicon.key(of: lower)) where sibling != first.id {
        guard lexicon.word(sibling).lowercased() == lower,
          let other = scored.firstIndex(where: { $0.id == sibling && $0.edits == first.edits })
        else { continue }
        // Always further down: a likelier form would have taken this one in already.
        forms.append(scored.remove(at: other))
      }
      if forms.count > 1 {
        // `first` was the likeliest of them.
        var chosen = first
        if typedInLowerCase, let plain = forms.first(where: { lexicon.word($0.id) == lower }) { chosen = plain }
        chosen.score = log10(forms.reduce(0) { $0 + pow(10, $1.score) })
        scored[index] = chosen
        changed = true
      }
      index += 1
    }
    if changed { scored.sort { $0.score != $1.score ? $0.score > $1.score : $0.id < $1.id } }
  }

  /// Typed with shift held, a word still counts as typed: "Sie" for "sie", "HELLO" for "hello".
  private func matchesAsTyped(_ typed: String, form: String, shape: CaseShape, sentenceStart: Bool) -> Bool {
    if form == typed { return true }
    // An apostrophe the user left out, or capitals the word has of its own, is a correction.
    guard form.utf16.count == typed.utf16.count else { return false }
    switch shape {
    case .lower: return false
    case .capitalised: return form.lowercased() == typed.lowercased() && form == form.lowercased()
    case .upper: return form.uppercased() == typed
    case .mixed: return false
    }
  }

  // MARK: Candidate search

  private static let vowels: Set<UInt16> = Set("aeiouyäöü".utf16)

  private func substitutionCost(
    typed: UInt16, intended: UInt16, at position: Int, spatial: SpatialInfo?
  ) -> (cost: Double, spatialAmbiguous: Bool) {
    // One way only: the plain letter is the quick way to type the accented one, but nobody
    // holds a key for ü and means u.
    let accent = KeyGeometry.unaccented(intended) == typed
    let soundsAlike = soundAlikes.contains(UInt32(typed) << 16 | UInt32(intended))
    let plain: Double
    if accent {
      plain = parameters.accentSubstitution
    } else if geometry.areNeighbours(typed, intended) {
      plain = soundsAlike ? min(parameters.adjacentSubstitution, parameters.soundAlikeSubstitution) : parameters.adjacentSubstitution
    } else if soundsAlike {
      plain = parameters.soundAlikeSubstitution
    } else if Autocorrector.vowels.contains(typed), Autocorrector.vowels.contains(intended) {
      plain = parameters.vowelSubstitution
    } else {
      plain = parameters.farSubstitution
    }
    // Letters on one physical key (s and ß, e and é without an accent key) cannot be told
    // apart by where the finger landed.
    guard let spatial, let point = spatial.points[position], let centre = geometry.centre(intended),
      centre != spatial.typedCentres[position]
    else { return (plain, false) }
    let excess = parameters.spatialWeight
      * max(0, normalizedSquaredDistance(from: point, to: centre) - spatial.minD2[position])
    guard excess < parameters.spatialAmbiguousThreshold else { return (plain, false) }
    return (min(excess, plain), true)
  }

  /// Letters written for each other because they sound alike: a spelling mistake, where a
  /// neighbouring key is a slip. English c/s, s/z, c/k, i/y ("dispence", "nuisanse",
  /// "lazyness", "hyjack"); Spanish b/v, c/s/z, g/j, s/x, i/y, c/k/q, m/n
  /// ("nesesario", "dirije", "estremo"); German b/p, d/t, g/k, f/v, ä/e, s/z, s/ß, c/k, i/y
  /// ("verteitigt", "Nachvolger", "Beweiß"); French s/x, c/s/z, g/j, d/t, c/k/q, m/n, i/y
  /// ("bijous", "bizard"). Typed code << 16 | intended code, both ways.
  private static func soundAlikePairs(_ language: TypingLanguage) -> Set<UInt32> {
    let pairs: [String]
    switch language {
    case .english, .chinese: pairs = ["cs", "sz", "ck", "iy"]
    case .german: pairs = ["bp", "dt", "gk", "fv", "äe", "sz", "sß", "ck", "iy"]
    case .spanish: pairs = ["bv", "cs", "sz", "cz", "gj", "sx", "iy", "ck", "kq", "mn"]
    case .french: pairs = ["sx", "cs", "sz", "gj", "dt", "ck", "kq", "mn", "iy"]
    }
    var result = Set<UInt32>()
    for pair in pairs {
      let units = Array(pair.utf16)
      result.insert(UInt32(units[0]) << 16 | UInt32(units[1]))
      result.insert(UInt32(units[1]) << 16 | UInt32(units[0]))
    }
    return result
  }

  /// Whether `letter` is written as two plain ones here: ß as ss and, in German, ü as ue.
  private func isSpelledOut(_ letter: UInt16, in key: [UInt16], at position: Int) -> Bool {
    guard position + 1 < key.count, KeyGeometry.unaccented(letter) == key[position] else { return false }
    switch letter {
    case 0xDF: return key[position + 1] == 0x73
    case 0xE4, 0xF6, 0xFC: return language == .german && key[position + 1] == 0x65
    default: return false
    }
  }

  /// "muß", "Fluß": a spelling from before 1996, which the lexicon has beside the commoner one
  /// with ss. Typed, it stays; nothing else is turned into it.
  private func isOldSpelling(_ id: Int) -> Bool {
    let word = lexicon.word(id).lowercased()
    guard word.contains("ß") else { return false }
    let modern = lexicon.ids(forKey: lexicon.key(of: word.replacingOccurrences(of: "ß", with: "ss")))
    return modern.first.map { lexicon.log10Frequency($0) > lexicon.log10Frequency(id) } ?? false
  }

  private enum LastEdit { case none, extra, missed }

  private func search(
    key: [UInt16], maxEdits: Int, maxSpatialEdits: Int = 0, budget: Double,
    spatial: SpatialInfo? = nil,
    into found: inout [Int: Found]
  ) {
    let count = key.count
    let ambiguousThreshold = max(parameters.spatialAmbiguousThreshold, 0.01)
    func record(_ node: Int, _ cost: Double, _ edits: Int, _ chunked: Bool, _ allAmbiguous: Bool) {
      for id in lexicon.terminals(of: node) {
        if let existing = found[id], existing.cost <= cost { continue }
        found[id] = Found(cost: cost, edits: edits, hasRepeatedChunk: chunked, allSpatialAmbiguous: allAmbiguous)
      }
    }
    func editCost(_ base: Double, at position: Int, edits: Int, spatialAmbiguous: Bool = false) -> Double {
      let scale = spatialAmbiguous ? min(1.0, base / ambiguousThreshold) : 1.0
      return base
        + scale * (position == 0 ? parameters.firstLetterPenalty : 0)
        + scale * (edits > 0 ? parameters.secondEditPenalty : 0)
    }
    func visit(
      _ node: Int, _ position: Int, _ cost: Double, _ edits: Int,
      _ last: LastEdit, _ previous: UInt16, _ chunked: Bool, _ allAmbiguous: Bool
    ) {
      if position == count {
        if edits > 0 || holdsUmlauts { record(node, cost, edits, chunked, allAmbiguous) }
        // A letter missed at the very end.
        if edits < maxEdits, last != .extra {
          lexicon.forEachChild(of: node) { child, character in
            let base = character == previous ? parameters.missedDoubleLetter : parameters.missedLetter
            let next = cost + editCost(base, at: position, edits: edits)
            if next <= budget { record(child, next, edits + 1, chunked, false) }
          }
        }
        return
      }
      let typed = key[position]
      let stayCost = spatial?.typedExcess[position] ?? 0
      let canNonSpatial = edits < maxEdits
      let canSpatialHere = (canNonSpatial || (allAmbiguous && edits < maxSpatialEdits))
        && (spatial?.isAmbiguous[position] ?? false)
      lexicon.forEachChild(of: node) { child, character in
        if character == typed {
          let next = cost + stayCost
          if next <= budget {
            visit(child, position + 1, next, edits, .none, character, chunked, allAmbiguous)
          }
          return
        }
        // "fur" and "fuer" for "für", "gross" for "groß" (not "gros": ß is written ss) where those letters have
        // no key: how the word is typed, not a slip. It stays as open as a tap on a key border
        // (`allAmbiguous`), so the word after it can still say "schön" was meant.
        if holdsUmlauts, KeyGeometry.unaccented(character) == typed {
          let next = cost + stayCost + parameters.heldUmlaut
          if next <= budget {
            if character != 0xDF { visit(child, position + 1, next, edits, .none, character, chunked, allAmbiguous) }
            let spelled = next + (position + 1 < count ? spatial?.typedExcess[position + 1] ?? 0 : 0)
            if spelled <= budget, isSpelledOut(character, in: key, at: position) {
              visit(child, position + 2, spelled, edits, .none, character, chunked, allAmbiguous)
            }
          }
          if character != 0xDF { return }
        }
        guard canNonSpatial || canSpatialHere else { return }
        // ß typed for ss, as it was spelled before 1996 ("gepaßt").
        if canNonSpatial, typed == 0xDF, character == 0x73, let second = lexicon.child(of: child, character: 0x73) {
          let next = cost + parameters.accentSubstitution
          if next <= budget {
            visit(second, position + 1, next, edits + 1, .none, 0x73, chunked, false)
          }
        }
        // ss typed for ß, ue for ü.
        if canNonSpatial, isSpelledOut(character, in: key, at: position) {
          let next = cost + parameters.accentSubstitution
          if next <= budget {
            visit(child, position + 2, next, edits + 1, .none, character, chunked, false)
          }
        }
        // Another letter typed instead of this one.
        let substitution = substitutionCost(typed: typed, intended: character, at: position, spatial: spatial)
        if substitution.spatialAmbiguous {
          if canSpatialHere {
            let substituted = cost + editCost(substitution.cost, at: position, edits: edits, spatialAmbiguous: true)
            if substituted <= budget {
              visit(child, position + 1, substituted, edits + 1, .none, character, chunked, allAmbiguous)
            }
          }
        } else if canNonSpatial {
          let substituted = cost + editCost(substitution.cost, at: position, edits: edits, spatialAmbiguous: false)
          if substituted <= budget {
            visit(child, position + 1, substituted, edits + 1, .none, character, chunked, false)
          }
        }
        // This letter missed.
        if canNonSpatial, last != .extra {
          var base = character == previous ? parameters.missedDoubleLetter : parameters.missedLetter
          if character == 0x68, language == .spanish { base = min(base, parameters.missedSilentLetter) }
          let missed = cost + editCost(base, at: position, edits: edits)
          if missed <= budget {
            visit(child, position, missed, edits + 1, .missed, character, chunked, false)
          }
        }
      }
      guard canNonSpatial else { return }
      // An extra letter typed here.
      if last != .missed {
        let nextTyped = position + 1 < count ? key[position + 1] : 0
        let base: Double
        if typed == previous || typed == nextTyped {
          base = parameters.extraDoubleLetter
        } else if (previous != 0 && geometry.areNeighbours(typed, previous)) || (nextTyped != 0 && geometry.areNeighbours(typed, nextTyped)) {
          base = parameters.extraNeighbour
        } else {
          base = parameters.extraLetter
        }
        let extra = cost + editCost(base, at: position, edits: edits)
        if extra <= budget {
          visit(node, position + 1, extra, edits + 1, .extra, previous, chunked, false)
        }
        // A run of two or three letters typed twice ("oppositition"). Require letters outside
        // the repeated run so whole-word reduplications ("dodo", "hehe", "bonbon") stay intact.
        if !chunked, parameters.repeatedChunk < .infinity {
          for length in 2...3 where count > 2 * length && position >= length && position + length <= count {
            if (0..<length).allSatisfy({ key[position + $0] == key[position - length + $0] }) {
              let chunk = cost + editCost(parameters.repeatedChunk, at: position, edits: edits)
              if chunk <= budget {
                visit(node, position + length, chunk, edits + 1, .extra, previous, true, false)
              }
            }
          }
        }
      }
      // Two letters swapped.
      if position + 1 < count, key[position + 1] != typed {
        let bothVowels = Autocorrector.vowels.contains(typed) && Autocorrector.vowels.contains(key[position + 1])
        let swapped = cost + editCost(bothVowels ? min(parameters.transposition, parameters.vowelTransposition) : parameters.transposition, at: position, edits: edits)
        if swapped <= budget {
          lexicon.forEachChild(of: node, typing: key[position + 1], doubleS: lexicon.writesDoubleS) { first in
            lexicon.forEachChild(of: first, typing: typed, doubleS: lexicon.writesDoubleS) { second in
              visit(second, position + 2, swapped, edits + 1, .none, typed, chunked, false)
            }
          }
        }
      }
      // Two letters swapped around the one between them ("nessecary", "precedessor").
      if parameters.distantTransposition < .infinity, position + 2 < count, key[position + 2] != typed,
        let first = lexicon.child(of: node, character: key[position + 2]),
        let middle = lexicon.child(of: first, character: key[position + 1]),
        let last = lexicon.child(of: middle, character: typed)
      {
        let swapped = cost + editCost(parameters.distantTransposition, at: position, edits: edits)
        if swapped <= budget {
          visit(last, position + 3, swapped, edits + 1, .none, typed, chunked, false)
        }
      }
    }
    visit(TypingLexicon.root, 0, 0, 0, .none, 0, false, true)
  }

  // MARK: Retroactive 2-word context

  /// Jointly evaluates the previous word's spatially ambiguous hypotheses with the current word's
  /// hypotheses using right-hand bigram context. Returns a revised `(previous, current)` pair
  /// only when the previous word should change on bidirectional evidence.
  func jointCorrection(
    previousCommitted: String,
    previousHypotheses: [WordHypothesis],
    currentCommitted: String,
    currentTyped: String,
    currentHypotheses: [WordHypothesis],
    currentShape: CaseShape
  ) -> (previous: String, current: String)? {
    guard previousHypotheses.count >= 2, !currentHypotheses.isEmpty,
      !keptAsTyped.contains(previousCommitted.lowercased()),
      let committedPrevious = previousHypotheses.first(where: { $0.word == previousCommitted })
    else { return nil }

    let previousKey = lexicon.key(of: previousCommitted)
    guard learned.word(forKey: previousKey) == nil else { return nil }
    let committedCurrent = currentHypotheses.first(where: { $0.word == currentCommitted })
      ?? currentHypotheses.first(where: { $0.word == currentTyped })
    guard let baseCurrent = committedCurrent else { return nil }
    let currentKept = keptAsTyped.contains(currentTyped.lowercased())

    // Baseline joint score: previous word's left-context score + current word given previous.
    let baseJoint = committedPrevious.score
      + lexicon.log10Probability(of: baseCurrent.id, after: committedPrevious.id)
      - baseCurrent.cost

    var bestPair: (previous: WordHypothesis, current: WordHypothesis, score: Double)?
    let needed = parameters.retroactiveSpatialMargin
    for alternativePrevious in previousHypotheses
    where alternativePrevious.id != committedPrevious.id
      && alternativePrevious.word != previousCommitted
      && alternativePrevious.allSpatialAmbiguous
    {
      for candidateCurrent in currentHypotheses.prefix(3) {
        // Respect a current word the user explicitly chose to keep.
        if currentKept, candidateCurrent.word != currentTyped { continue }
        // The following word must explicitly vouch for `alternativePrevious` via a known bigram.
        guard lexicon.pairLog10(previous: alternativePrevious.id, word: candidateCurrent.id) != nil else { continue }
        // Only allow changing the current word too if it was already the committed replacement
        // or spatially ambiguous.
        if candidateCurrent.word != currentCommitted
          && candidateCurrent.word != currentTyped
          && !candidateCurrent.allSpatialAmbiguous
        { continue }
        let joint = alternativePrevious.score
          + lexicon.log10Probability(of: candidateCurrent.id, after: alternativePrevious.id)
          - candidateCurrent.cost
        if joint > baseJoint + needed, bestPair == nil || joint > bestPair!.score {
          bestPair = (alternativePrevious, candidateCurrent, joint)
        }
      }
    }
    guard let winner = bestPair else { return nil }
    let currentText = winner.current.word == currentTyped || winner.current.word == currentCommitted
      ? winner.current.word
      : currentShape.apply(to: lexicon.word(winner.current.id), sentenceStart: false)
    return (winner.previous.word, currentText)
  }

  // MARK: Missed spaces

  private static let frenchElisionKeys: Set<[UInt16]> = Set(
    TypingLanguage.frenchElisions.map { Array($0.utf16) }
  )
  private static let maxElisionKeyLength = TypingLanguage.frenchElisions.map(\.utf16.count).max() ?? 0

  /// The likeliest way to read `typed` as two known words with a space or elision apostrophe
  /// left out, keeping the letters' case and any accents the user typed.
  private func splitCorrection(
    of typed: String, key: [UInt16], previousID: Int?,
    elisionsOnly: Bool = false, capitalisedMidSentence: Bool = false
  ) -> (text: String, score: Double)? {
    let letters = Array(typed)
    let elisions = language.elisions
    // Apostrophes are not in the key, so positions only line up for plain letters (which
    // also leaves out œ and æ, two letters in a folded key).
    guard letters.count == key.count, key.count >= (elisions.isEmpty ? 4 : 3) else { return nil }
    let single = Autocorrector.singleLetterWords(language)
    var best: (text: String, score: Double)?
    for cut in 1..<key.count {
      let left = Array(key[..<cut]), right = Array(key[cut...])
      // "jai" → "j'ai": the left part is an elision, which joins on with its apostrophe.
      var elision: Int?
      if !elisions.isEmpty, cut <= Autocorrector.maxElisionKeyLength,
        Autocorrector.frenchElisionKeys.contains(left)
      {
        elision = lexicon.ids(forKey: left).first { lexicon.utf8($0).last == 0x27 }
      }
      guard right.count >= 2 || (right.count == 1 && single.contains(right[0])) else { continue }
      let leftIDs: [Int]
      if let elision {
        leftIDs = [elision]
      } else {
        // Few words have one letter; anything else needs two on each side.
        guard !elisionsOnly, key.count >= 4, left.count >= 2 || single.contains(left[0]) else { continue }
        leftIDs = lexicon.ids(forKey: left).filter { lexicon.utf8($0).last != 0x27 }
        guard !leftIDs.isEmpty else { continue }
      }
      let rightIDs = lexicon.ids(forKey: right).filter { lexicon.utf8($0).last != 0x27 }
      guard !rightIDs.isEmpty else { continue }
      let leftText = String(letters[..<cut]), rightText = String(letters[cut...])
      let leftTypedAccents = elision == nil && lexicon.hasAccents(leftText) ? accentedLetters(of: leftText.lowercased()) : []
      let rightTypedAccents = lexicon.hasAccents(rightText) ? accentedLetters(of: rightText.lowercased()) : []
      for leftID in leftIDs {
        let leftProbability = lexicon.log10Probability(of: leftID, after: previousID)
        let leftWord = lexicon.word(leftID)
        let keepsLeftAccents = leftTypedAccents.isEmpty || holds(leftTypedAccents, in: accentedLetters(of: leftWord.lowercased()))
        for rightID in rightIDs {
          // A mid-sentence capitalised word followed by a lower-case noun ("monsieur Lavenir")
          // is a name, not a capitalised elision ("L'avenir").
          if elision != nil, capitalisedMidSentence, !hasCapital(rightID) { continue }
          // Only a pair the lexicon has seen together: two words that merely exist make a
          // split out of any unknown word ("Kimberly" is not "Kim be rly").
          guard lexicon.pairLog10(previous: leftID, word: rightID) != nil else { continue }
          var score = leftProbability
            + lexicon.log10Probability(of: rightID, after: leftID)
            - (elision == nil ? parameters.missedSpace : parameters.missedApostrophe)
          if capitalisedMidSentence, !hasCapital(leftID), !hasCapital(rightID) {
            score -= parameters.lowerCaseForCapitalised
          }
          let rightWord = lexicon.word(rightID)
          let keepsRightAccents = rightTypedAccents.isEmpty || holds(rightTypedAccents, in: accentedLetters(of: rightWord.lowercased()))
          if !keepsLeftAccents { score -= parameters.droppedAccent }
          if !keepsRightAccents { score -= parameters.droppedAccent }
          if best == nil || score > best!.score {
            // The typed letters keep their case and typed accents; the lexicon supplies
            // capitals of its own ("I") and, where its keys leave them out, accents ("cetait" → "c'était").
            let leftPart: String
            if elision != nil {
              leftPart = leftText + "'"
            } else if !keepsLeftAccents {
              leftPart = leftText
            } else if lexicon.foldsAccents, CaseShape(of: leftText) == .capitalised {
              leftPart = CaseShape.capitalisingFirst(leftWord)
            } else if leftText == leftText.lowercased(), lexicon.foldsAccents || leftText == leftWord.lowercased() {
              leftPart = leftWord
            } else {
              leftPart = leftText
            }
            let rightPart = (rightText == rightText.lowercased() && keepsRightAccents) ? rightWord : rightText
            best = (leftPart + (elision == nil ? " " : "") + rightPart, score)
          }
        }
      }
    }
    return best
  }

  /// The keys of the words a language writes with one letter.
  private static func singleLetterWords(_ language: TypingLanguage) -> Set<UInt16> {
    switch language {
    case .english, .german, .chinese: return Set("ai".utf16)
    case .spanish: return Set("aeouy".utf16)
    case .french: return Set("ay".utf16)
    }
  }

  // MARK: Inflections

  private static let englishEndings = ["s", "es", "ed", "d", "ing", "ly", "er", "ers", "est", "ness", "less", "ful", "able", "ment", "ments", "ings"]
  private static let germanEndings = ["e", "en", "er", "es", "em", "n", "s", "st", "t", "te", "ten", "test", "tet", "ung", "ungen", "heit", "keit", "lich", "isch", "chen", "in", "innen"]

  // Spanish and French endings are written as the folded keys have them, without accents.
  private static let spanishEndings = ["s", "es", "a", "o", "as", "os", "mente", "ito", "ita", "itos", "itas", "ando", "iendo", "ado", "ada", "ados", "adas", "ido", "ida", "idos", "idas", "ar", "er", "ir", "an", "en", "aba", "aban", "aron", "ieron", "ara", "aran", "cion", "ciones", "isimo", "isima", "le", "lo", "la", "los", "las", "se", "me", "te", "nos"]
  private static let frenchEndings = ["s", "e", "es", "ee", "ees", "er", "ez", "ent", "ant", "ais", "ait", "aient", "ons", "ions", "iez", "era", "ont", "ment", "ement", "tion", "tions", "eur", "eurs", "euse", "euses", "ique", "iques", "able", "ables", "ite", "ites", "ne", "nes", "le", "les"]

  private static let endings: [TypingLanguage: [String]] = [
    .english: englishEndings, .german: germanEndings, .spanish: spanishEndings, .french: frenchEndings,
  ]
  private static let endingKeys: [TypingLanguage: Set<[UInt16]>] = endings.mapValues { Set($0.map { Array($0.utf16) }) }

  /// The most frequent known word that `key` is a regular form of, when there is one: the
  /// word plus an ending, with English's dropped e ("hoping") and y → i ("tried") allowed.
  private func inflectionStem(of key: [UInt16]) -> Int? {
    let endings = Autocorrector.endings[language] ?? []
    var best: Int?
    func offer(_ stem: [UInt16]) {
      guard stem.count >= 3, let id = lexicon.ids(forKey: stem).first else { return }
      if best == nil || lexicon.log10Frequency(id) > lexicon.log10Frequency(best!) { best = id }
    }
    for ending in endings {
      let units = Array(ending.utf16)
      guard key.count > units.count + 2, Array(key.suffix(units.count)) == units else { continue }
      let stem = Array(key.dropLast(units.count))
      if language != .english || Autocorrector.englishTakes(ending, after: stem) { offer(stem) }
      guard language == .english else { continue }
      if ["ed", "ing", "er", "ers", "est", "able", "ings"].contains(ending) {
        // hop(e) + ing; a soft c or g keeps its e before "-able" ("changeable").
        if !(ending == "able" && (stem.last == 0x63 || stem.last == 0x67)) { offer(stem + [0x65]) }
        // A doubled consonant: "stopped" → stop.
        if stem.count >= 4, stem[stem.count - 1] == stem[stem.count - 2] { offer(Array(stem.dropLast())) }
      }
      if Autocorrector.iToYEndings.contains(ending), stem.last == 0x69 {
        offer(Array(stem.dropLast()) + [0x79])  // tri(y) + ed, laz(y) + ness, happ(y) + ly
      }
    }
    return best
  }

  private static let yToIEndings: Set<String> = ["s", "ed", "er", "ers", "est", "ness", "ly", "ful", "less", "ment", "ments"]
  private static let iToYEndings: Set<String> = ["es", "ed", "er", "ers", "est", "ness", "ly", "ful", "less", "ment", "ments"]
  private static let monosyllableYEndings: Set<String> = ["er", "ers", "est", "ness", "ly"]

  /// English spelling's say in which ending a word takes as it stands: "-d" only after e
  /// ("googled", never "wheeld"), "-es" after a sibilant or o and "-s" elsewhere, no vowel
  /// ending straight after e ("hoping", never "hopeing"; soft c/g keeps e before "-able"),
  /// y to i after a consonant (except monosyllables like "shyer"/"slyness"), and "-ally"
  /// after "-ic".
  private static func englishTakes(_ ending: String, after stem: [UInt16]) -> Bool {
    guard let last = stem.last else { return false }
    let before = stem.count > 1 ? stem[stem.count - 2] : 0
    // A y after a consonant turns to i before an ending ("laziness", "dictionaries",
    // "happily"), all but "-ing": "lazyness" is a misspelling, not a form. Short stems with
    // no earlier vowel ("shy", "sly", "wry", "dry") keep their y before comparative/adverb
    // endings ("shyer", "slyness", "spryly").
    if last == 0x79, !vowels.contains(before), yToIEndings.contains(ending) {
      let monosyllable = !stem.dropLast().contains(where: { vowels.contains($0) })
      if !(monosyllable && monosyllableYEndings.contains(ending)) { return false }
    }
    // "-ic" takes "-ally" ("automatically", never "automaticly").
    if ending == "ly", last == 0x63, before == 0x69 { return false }
    // s, x, z, ch, sh
    let sibilant = last == 0x73 || last == 0x78 || last == 0x7A || (last == 0x68 && (before == 0x63 || before == 0x73))
    switch ending {
    case "d": return last == 0x65
    case "s": return !sibilant
    case "es": return sibilant || last == 0x6F
    case "able": return last != 0x65 || before == 0x63 || before == 0x67
    case "ed", "ing", "er", "ers", "est", "ings": return last != 0x65
    default: return true
    }
  }

  /// Whether two keys are one stem with different regular endings ("evacuates" and
  /// "evacuated", "napkin" and "napkins").
  private func areFormsOfOneWord(_ a: [UInt16], _ b: [UInt16]) -> Bool {
    var shared = 0
    while shared < a.count, shared < b.count, a[shared] == b[shared] { shared += 1 }
    guard shared >= 3 else { return false }
    let endings = Autocorrector.endingKeys[language] ?? []
    func isEnding(_ rest: ArraySlice<UInt16>) -> Bool { rest.isEmpty || endings.contains(Array(rest)) }
    // The endings may share their first letters ("-es" and "-ed").
    for stem in stride(from: shared, through: max(3, shared - 2), by: -1) {
      if isEnding(a[stem...]), isEnding(b[stem...]) { return true }
    }
    return false
  }

  // MARK: Compounds

  /// A German word made of two or three known words, with an optional linking element
  /// between them ("Arbeitszimmer"). Such a word is taken as a word.
  func isCompound(_ key: [UInt16]) -> Bool {
    guard language == .german, key.count >= 8 else { return false }
    return compoundParts(key, from: 0, partsLeft: 3)
  }

  /// Rare words make false joins; a part has to be a reasonably common word.
  private static let compoundPartFloor = -6.2
  /// What German puts between the parts ("Arbeit-s-zimmer", "Diele-n-boden"), longest first.
  private static let linkingElements: [[UInt16]] = ["es", "en", "er", "s", "n", "e"].map { Array($0.utf16) }

  private func isCompoundPart(_ id: Int) -> Bool {
    lexicon.log10Frequency(id) > Autocorrector.compoundPartFloor
  }

  /// A common word, with or without a linking element after it.
  private func isCompoundHead(_ key: [UInt16]) -> Bool {
    if lexicon.ids(forKey: key).contains(where: isCompoundPart) { return true }
    for link in Autocorrector.linkingElements where key.count >= link.count + 3 && Array(key.suffix(link.count)) == link {
      if lexicon.ids(forKey: Array(key.dropLast(link.count))).contains(where: isCompoundPart) { return true }
    }
    return false
  }

  /// "Hundeschuke" → "hundeschule": a noun compound the lexicon lacks, with one slip in one
  /// of its two parts and the other part standing as typed. The score is on the candidates'
  /// scale. A compound is what its last part is, so that part has to be a noun.
  private func compoundCorrection(of key: [UInt16]) -> (text: String, score: Double)? {
    guard language == .german, key.count >= 8 else { return nil }
    var best: (text: String, score: Double)?
    func mended(_ part: [UInt16], noun: Bool) -> (word: String, score: Double)? {
      // A part that is a word, however rare, was not mistyped.
      guard lexicon.ids(forKey: part).isEmpty else { return nil }
      var found: [Int: Found] = [:]
      search(key: part, maxEdits: 1, budget: 3.2, into: &found)
      var top: (id: Int, score: Double)?
      for (id, hit) in found where isCompoundPart(id) && (!noun || hasCapital(id)) {
        let score = lexicon.log10Frequency(id) - hit.cost
        if top == nil || score > top!.score || (score == top!.score && id < top!.id) { top = (id, score) }
      }
      return top.map { (lexicon.word($0.id).lowercased(), $0.score - parameters.compoundPenalty) }
    }
    func offer(_ text: String, _ score: Double) {
      if best == nil || score > best!.score { best = (text, score) }
    }
    for split in 4...(key.count - 4) {
      let head = Array(key[..<split]), tail = Array(key[split...])
      if isCompoundHead(head), let fix = mended(tail, noun: true) {
        offer(String(utf16CodeUnits: head, count: head.count) + fix.word, fix.score)
      }
      if lexicon.ids(forKey: tail).contains(where: { isCompoundPart($0) && hasCapital($0) }),
        let fix = mended(head, noun: false)
      {
        offer(fix.word + String(utf16CodeUnits: tail, count: tail.count), fix.score)
      }
    }
    return best
  }

  /// "friedenslosung" → "Friedenslösung" where the umlauts have no key: the likeliest reading
  /// of a compound the lexicon lacks as two common words, when that has an umlaut the typed
  /// letters leave out.
  /// `isKnown`: the word as typed is already a compound. `noun`: it was
  /// typed with a capital mid-sentence.
  private func umlautCompound(of key: [UInt16], isKnown: Bool, noun: Bool) -> String? {
    guard holdsUmlauts, key.count >= 8 else { return nil }
    func likeliest(_ part: [UInt16], asTyped: Bool) -> (id: Int, score: Double)? {
      let nodes = asTyped
        ? lexicon.node(forKey: part).map { [$0] } ?? []
        : lexicon.nodes(forKey: part, held: geometry.heldUmlauts, doubleS: true)
      return nodes.flatMap { Array(lexicon.terminals(of: $0)) }.filter(isCompoundPart)
        .map { (id: $0, score: lexicon.log10Frequency($0)) }
        .max { $0.score != $1.score ? $0.score < $1.score : $0.id > $1.id }
    }
    func reading(asTyped: Bool) -> (text: String, score: Double, noun: Bool)? {
      var best: (text: String, score: Double, noun: Bool)?
      for split in 3...(key.count - 4) {
        guard let tail = likeliest(Array(key[split...]), asTyped: asTyped) else { continue }
        for link in [[]] + Autocorrector.linkingElements
        where split >= link.count + 3 && Array(key[(split - link.count)..<split]) == link {
          guard let head = likeliest(Array(key[..<(split - link.count)]), asTyped: asTyped) else { continue }
          // "gros" is "groß" only with nothing after it: the s of "gross" is no link.
          if link.first == 0x73, lexicon.word(head.id).last == "ß" { continue }
          let score = head.score + tail.score
          if let best, best.score >= score { continue }
          let text = lexicon.word(head.id).lowercased()
            + String(utf16CodeUnits: link, count: link.count) + lexicon.word(tail.id).lowercased()
          // A compound is the kind of word its last part is.
          let isNoun = hasCapital(tail.id)
          best = (isNoun ? CaseShape.capitalisingFirst(text) : text, score, isNoun)
        }
      }
      return best
    }
    guard let best = reading(asTyped: false), lexicon.key(of: best.text) != key, best.noun || !noun else { return nil }
    guard let typed = reading(asTyped: true) else { return isKnown ? nil : best.text }
    // "Holzware" is not "holzwäre": the umlaut makes another word, not another kind of word.
    return best.noun == typed.noun && best.score > typed.score + parameters.heldUmlautMargin ? best.text : nil
  }

  private func compoundParts(_ key: [UInt16], from start: Int, partsLeft: Int) -> Bool {
    func walk(_ node: Int, _ position: Int) -> Bool {
      if position - start >= 3, let first = lexicon.terminals(of: node).first, isCompoundPart(first) {
        if position == key.count { return start > 0 }
        if partsLeft > 1 {
          if compoundParts(key, from: position, partsLeft: partsLeft - 1) { return true }
          for link in Autocorrector.linkingElements
          where position + link.count < key.count && Array(key[position..<(position + link.count)]) == link {
            if compoundParts(key, from: position + link.count, partsLeft: partsLeft - 1) { return true }
          }
        }
      }
      guard position < key.count else { return false }
      var found = false
      lexicon.forEachChild(of: node, typing: key[position], doubleS: lexicon.writesDoubleS) { child in
        found = found || walk(child, position + 1)
      }
      return found
    }
    return walk(TypingLexicon.root, start)
  }

  // MARK: Completions and predictions

  /// The likeliest words that start with `key`, longer than it.
  func completions(ofKey key: [UInt16], previousID: Int?, shape: CaseShape, sentenceStart: Bool, limit: Int)
    -> [String]
  {
    scoredCompletions(ofKey: key, previousID: previousID, limit: limit)
      .map { shape.apply(to: lexicon.word($0.id), sentenceStart: sentenceStart) }
  }

  private func scoredCompletions(ofKey key: [UInt16], previousID: Int?, limit: Int) -> [(id: Int, score: Double)] {
    guard !key.isEmpty else { return [] }
    let nodes = language == .german
      ? lexicon.nodes(forKey: key, held: geometry.heldLetters, doubleS: true) : lexicon.node(forKey: key).map { [$0] } ?? []
    // The words that end at the node come first in its range.
    let ranges = nodes.map { lexicon.terminals(of: $0).upperBound..<lexicon.words(under: $0).upperBound }
    var best: [(id: Int, score: Double)] = []
    func offer(_ id: Int, _ score: Double) {
      if best.count == limit * 2, let last = best.last, score <= last.score { return }
      if best.contains(where: { $0.id == id }) { return }
      let index = best.firstIndex { $0.score < score } ?? best.count
      best.insert((id, score), at: index)
      if best.count > limit * 2 { best.removeLast() }
    }
    for id in ranges.joined() where lexicon.utf8(id).last != 0x27 {
      offer(id, lexicon.log10Frequency(id) + log10(1 - TypingLexicon.pairWeight))
    }
    if let previousID {
      for index in lexicon.followers(of: previousID) {
        let follower = lexicon.follower(at: index)
        guard ranges.contains(where: { $0.contains(follower.id) }), lexicon.utf8(follower.id).last != 0x27 else { continue }
        best.removeAll { $0.id == follower.id }
        offer(follower.id, lexicon.log10Probability(of: follower.id, after: previousID))
      }
    }
    return Array(best.prefix(limit))
  }

  /// The likeliest next words after `previous` (nil: at the start of a sentence).
  func predictions(after previous: String?, sentenceStart: Bool, limit: Int = 3) -> [String] {
    let previousID = sentenceStart ? TypingLexicon.sentenceStart : previous.flatMap { lexicon.id(of: $0) }
    guard let previousID else { return [] }
    var best: [(id: Int, score: Double)] = []
    for index in lexicon.followers(of: previousID) {
      let follower = lexicon.follower(at: index)
      if best.count == limit, let last = best.last, follower.log10 <= last.score { continue }
      let position = best.firstIndex { $0.score < follower.log10 } ?? best.count
      best.insert((follower.id, follower.log10), at: position)
      if best.count > limit { best.removeLast() }
    }
    // A prediction opens the sentence, so it takes the capital shift would have given it.
    return best.map { sentenceStart ? CaseShape.capitalisingFirst(lexicon.word($0.id)) : lexicon.word($0.id) }
  }
}

/// How a typed word used shift, carried over to what replaces it.
enum CaseShape {
  case lower, capitalised, upper, mixed

  init(of word: String) {
    let letters = word.filter(\.isLetter)
    guard let first = letters.first else {
      self = .lower
      return
    }
    if letters.count > 1, letters.allSatisfy(\.isUppercase) {
      self = .upper
    } else if first.isUppercase, letters.dropFirst().allSatisfy(\.isLowercase) {
      self = .capitalised
    } else if letters.allSatisfy(\.isLowercase) {
      self = .lower
    } else {
      self = .mixed
    }
  }

  /// `word` is a lexicon word, which may have capitals of its own ("Monday", "iPhone").
  func apply(to word: String, sentenceStart: Bool) -> String {
    switch self {
    case .upper: return word.uppercased()
    case .capitalised, .mixed: return CaseShape.capitalisingFirst(word)
    // Typed in lower case at the start of a sentence means shift was turned off on purpose
    // (the keyboard turns it on there by itself), so the word stays as the lexicon has it.
    case .lower: return word
    }
  }

  static func capitalisingFirst(_ word: String) -> String {
    guard let first = word.first, first.isLowercase else { return word }
    return first.uppercased() + word.dropFirst()
  }
}
