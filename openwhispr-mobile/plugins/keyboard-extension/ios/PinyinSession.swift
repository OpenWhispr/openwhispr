import Foundation

/// The pinyin being typed and what it stands for: the letters not yet turned into Chinese,
/// the candidates for them, and the word before them. The keyboard shows the letters as
/// marked text and the candidates in its bar; nothing here touches the text field.
final class PinyinSession {
  let lexicon: TypingLexicon
  let decoder: PinyinDecoder

  /// The letters typed and not yet committed, a–z.
  private(set) var letters: [UInt16] = []
  /// Where each was tapped, when known.
  private(set) var points: [CGPoint?] = []
  /// The word before the letters: `TypingLexicon.sentenceStart` at the start of a sentence,
  /// nil when unknown (after a comma, a digit, Latin text).
  private(set) var previousID: Int? = TypingLexicon.sentenceStart
  private var cached: PinyinDecoding?

  /// The most letters one composition holds: a long sentence's worth. Typing past it commits
  /// what is there first (`insert` says so).
  static let maxLetters = 60
  /// What ends a sentence, in either width.
  private static let sentenceEnders: Set<Character> = ["。", "！", "？", "；", "…", "!", "?", ";", ".", "\n"]

  init(lexicon: TypingLexicon, decoder: PinyinDecoder) {
    self.lexicon = lexicon
    self.decoder = decoder
  }

  var isComposing: Bool { !letters.isEmpty }

  /// Whether a typed character is a letter of a reading.
  static func isReadingLetter(_ text: String) -> Bool {
    guard text.utf16.count == 1, let unit = text.utf16.first else { return false }
    return unit >= 0x61 && unit <= 0x7A
  }

  // MARK: Typing

  /// Adds a letter to the reading. False when the composition is full: commit it first.
  @discardableResult
  func insert(_ letter: UInt16, at point: CGPoint? = nil) -> Bool {
    guard letters.count < PinyinSession.maxLetters else { return false }
    letters.append(letter)
    points.append(point)
    cached = nil
    return true
  }

  /// Takes the last letter back. False when there was none.
  @discardableResult
  func backspace() -> Bool {
    guard !letters.isEmpty else { return false }
    letters.removeLast()
    points.removeLast()
    cached = nil
    return true
  }

  /// Forgets the letters without committing them.
  func cancel() {
    letters.removeAll()
    points.removeAll()
    cached = nil
  }

  private func decoding() -> PinyinDecoding {
    if let cached { return cached }
    let decoding = decoder.decode(letters: letters, points: points, previousID: previousID)
    cached = decoding
    return decoding
  }

  /// What the bar offers for the letters, best first; empty when nothing is being typed.
  func candidates() -> [PinyinCandidate] { isComposing ? decoding().candidates : [] }

  /// The letters as typed.
  var rawText: String { String(utf16CodeUnits: letters, count: letters.count) }

  /// The letters as the text field shows them while they are typed: a space between the
  /// words of the best reading, as the iOS pinyin keyboard does.
  var markedText: String {
    guard isComposing else { return "" }
    let boundaries = Set(decoding().boundaries)
    var units: [UInt16] = []
    for (index, letter) in letters.enumerated() {
      if index > 0, boundaries.contains(index) { units.append(0x20) }
      units.append(letter)
    }
    return String(utf16CodeUnits: units, count: units.count)
  }

  /// Takes a candidate: its text goes into the field, and the letters it doesn't cover stay
  /// to be typed on.
  @discardableResult
  func pick(_ candidate: PinyinCandidate) -> String {
    let consumed = min(candidate.consumed, letters.count)
    letters.removeFirst(consumed)
    points.removeFirst(consumed)
    previousID = candidate.lastID ?? context(before: candidate.text)
    cached = nil
    return candidate.text
  }

  /// The best reading of everything typed, taken; nil when nothing is being typed.
  func commitBest() -> String? {
    guard let best = candidates().first else { return nil }
    return pick(best)
  }

  /// The letters themselves, taken as Latin text.
  func commitRaw() -> String {
    let raw = rawText
    cancel()
    previousID = nil
    return raw
  }

  // MARK: Context

  /// Reads the word before the cursor from the field's text. Only while nothing is being
  /// typed: a reading keeps the context it started with.
  func resync(before text: String) {
    guard !isComposing else { return }
    previousID = context(before: text)
    cached = nil
  }

  /// Notes text that went into the field without the session (punctuation, a prediction).
  func noteInserted(_ text: String) {
    guard !isComposing else { return }
    previousID = context(before: text)
  }

  private func context(before text: String) -> Int? {
    let trimmed = text.last == " " ? text.dropLast() : Substring(text)
    guard let last = trimmed.last else {
      return text.isEmpty ? TypingLexicon.sentenceStart : nil
    }
    if PinyinSession.sentenceEnders.contains(last) { return TypingLexicon.sentenceStart }
    guard PinyinSession.isChinese(last) else { return nil }
    // The longest word of the lexicon the text ends with.
    var run: [Character] = []
    for character in trimmed.reversed() {
      guard PinyinSession.isChinese(character), run.count < 6 else { break }
      run.insert(character, at: 0)
    }
    for start in run.indices {
      if let id = lexicon.id(of: String(run[start...])) { return id }
    }
    return nil
  }

  static func isChinese(_ character: Character) -> Bool {
    character.unicodeScalars.allSatisfy { $0.value >= 0x4E00 && $0.value <= 0x9FFF }
  }

  /// What usually comes next, for the bar while nothing is being typed.
  func predictions(limit: Int = 12) -> [PinyinCandidate] {
    guard !isComposing, let previousID else { return [] }
    var followers: [(id: Int, log10: Double)] = []
    for index in lexicon.followers(of: previousID) { followers.append(lexicon.follower(at: index)) }
    followers.sort { ($0.log10, $1.id) > ($1.log10, $0.id) }
    var seen = Set<String>()
    var result: [PinyinCandidate] = []
    for follower in followers {
      let text = lexicon.word(follower.id)
      guard seen.insert(text).inserted else { continue }
      result.append(PinyinCandidate(text: text, consumed: 0, lastID: follower.id, exact: true))
      if result.count == limit { break }
    }
    return result
  }

  /// For the hit targets: the letters of the word being typed (those after the best
  /// reading's last word boundary) and the word before it.
  func nextLetterContext() -> (prefix: [UInt16], previousID: Int?) {
    guard isComposing else { return ([], previousID) }
    let decoding = decoding()
    return (Array(letters[decoding.lastWordStart...]), decoding.beforeLastID)
  }

  /// A word swiped while nothing is being typed went into the field.
  func noteSwiped(_ text: String) {
    previousID = lexicon.id(of: text)
    cached = nil
  }
}

/// Everything the keyboard needs to type Chinese: the pinyin lexicon, the decoder over it and
/// the session that holds the reading being typed.
final class PinyinEngine {
  let lexicon: TypingLexicon
  let decoder: PinyinDecoder
  let session: PinyinSession

  /// `resources` holds lexicon-zh.bin.
  init?(layout: KeyLayoutKind, resources: URL) {
    let file = resources.appendingPathComponent("lexicon-\(TypingLanguage.chinese.rawValue).bin")
    guard let lexicon = TypingLexicon(url: file), lexicon.readingKeys else { return nil }
    self.lexicon = lexicon
    decoder = PinyinDecoder(lexicon: lexicon, geometry: .nominal(language: .chinese, layout: layout))
    session = PinyinSession(lexicon: lexicon, decoder: decoder)
  }

  /// Chinese punctuation for the marks the symbol keys type, as the iOS pinyin keyboard
  /// types them. Brackets and quotes pair up, so the quote keys take the side from what is
  /// before the cursor.
  static func punctuation(for text: String, before context: String) -> String {
    // Inside a number the marks stay as they are: 3.5, 10:30, 1,000.
    if [".", ":", ","].contains(text), let last = context.last, last.isASCII, last.isNumber { return text }
    switch text {
    case ",": return "，"
    case ".": return "。"
    case "?": return "？"
    case "!": return "！"
    case ":": return "："
    case ";": return "；"
    case "(": return "（"
    case ")": return "）"
    case "\\": return "、"
    case "\"": return opensQuote("“", "”", in: context) ? "“" : "”"
    case "'": return opensQuote("‘", "’", in: context) ? "‘" : "’"
    default: return text
    }
  }

  private static func opensQuote(_ open: Character, _ close: Character, in context: String) -> Bool {
    for character in context.reversed() {
      if character == open { return false }
      if character == close { return true }
    }
    return true
  }
}
