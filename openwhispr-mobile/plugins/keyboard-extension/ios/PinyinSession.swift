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
  /// Recent committed text before the cursor (last `recentLimit` chars), so punctuation and
  /// context updates do not depend on a lagging `UITextDocumentProxy`.
  private(set) var recentContext = ""
  /// Homophone alternatives for the most recently swiped Chinese word, cleared on any edit.
  private var swipeAlternatives: (text: String, alternatives: [String])?
  private var cached: PinyinDecoding?

  /// The most letters one composition holds: a long sentence's worth. Typing past it commits
  /// what is there first (`insert` says so).
  static let maxLetters = 60
  private static let recentLimit = 64
  /// What ends a sentence, in either width.
  private static let sentenceEnders: Set<Character> = ["。", "！", "？", "；", "…", "!", "?", ";", ".", "\n"]
  private static let closingWrappers: Set<Character> = ["”", "’", "）", "》", "」", "】", "\"", "'", ")"]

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
    swipeAlternatives = nil
    cached = nil
    return true
  }

  /// Takes the last letter back. False when there was none.
  @discardableResult
  func backspace() -> Bool {
    guard !letters.isEmpty else { return false }
    letters.removeLast()
    points.removeLast()
    swipeAlternatives = nil
    cached = nil
    return true
  }

  /// Drops cached tap coordinates (e.g. after keyboard resize/rotation) while keeping the reading.
  func clearTapPoints() {
    guard !points.isEmpty else { return }
    for index in points.indices { points[index] = nil }
    cached = nil
  }

  /// Clears the cached decode (e.g. after toggling slip tolerance).
  func invalidateCache() {
    cached = nil
  }

  /// Forgets the letters without committing them.
  func cancel() {
    letters.removeAll()
    points.removeAll()
    swipeAlternatives = nil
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
    if candidate.replaces > 0 {
      let drop = min(candidate.replaces, recentContext.count)
      recentContext.removeLast(drop)
    }
    appendRecent(candidate.text)
    previousID = candidate.lastID ?? context(before: recentContext)
    swipeAlternatives = nil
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
    appendRecent(raw)
    previousID = nil
    return raw
  }

  // MARK: Context

  /// Reads the word before the cursor from the field's text. Only while nothing is being
  /// typed: a reading keeps the context it started with.
  func resync(before text: String) {
    guard !isComposing else { return }
    recentContext = String(text.suffix(PinyinSession.recentLimit))
    previousID = context(before: recentContext)
    swipeAlternatives = nil
    cached = nil
  }

  /// Notes text that went into the field without the session (punctuation, dictation, Latin).
  func noteInserted(_ text: String) {
    guard !isComposing else { return }
    appendRecent(text)
    previousID = context(before: recentContext)
    swipeAlternatives = nil
    cached = nil
  }

  /// Notes characters removed from before the cursor while idle.
  func noteDeletedBackward(_ count: Int = 1) {
    guard !isComposing else { return }
    let drop = min(count, recentContext.count)
    if drop > 0 { recentContext.removeLast(drop) }
    previousID = context(before: recentContext)
    swipeAlternatives = nil
    cached = nil
  }

  private func appendRecent(_ text: String) {
    guard !text.isEmpty else { return }
    recentContext.append(text)
    if recentContext.count > PinyinSession.recentLimit {
      recentContext.removeFirst(recentContext.count - PinyinSession.recentLimit)
    }
  }

  private func context(before text: String) -> Int? {
    var trimmed = Substring(text)
    while trimmed.last == " " { trimmed = trimmed.dropLast() }
    guard let last = trimmed.last else {
      return text.isEmpty ? TypingLexicon.sentenceStart : nil
    }
    if PinyinSession.sentenceEnders.contains(last) { return TypingLexicon.sentenceStart }
    var unwrapped = trimmed
    while let tail = unwrapped.last, PinyinSession.closingWrappers.contains(tail) {
      unwrapped = unwrapped.dropLast()
    }
    if let innerLast = unwrapped.last, PinyinSession.sentenceEnders.contains(innerLast) {
      return TypingLexicon.sentenceStart
    }
    guard PinyinSession.isChinese(last) else { return nil }
    // The longest word of the lexicon the text ends with.
    var run: [Character] = []
    for character in trimmed.reversed() {
      guard PinyinSession.isChinese(character), run.count < 8 else { break }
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

  /// What usually comes next, for the bar while nothing is being typed. Includes homophone
  /// alternatives right after a swiped word.
  func predictions(limit: Int = 12) -> [PinyinCandidate] {
    guard !isComposing, limit > 0 else { return [] }
    var seen = Set<String>()
    var result: [PinyinCandidate] = []
    if let swipe = swipeAlternatives {
      seen.insert(swipe.text)
      for alternative in swipe.alternatives where seen.insert(alternative).inserted {
        result.append(PinyinCandidate(
          text: alternative, consumed: 0, lastID: lexicon.id(of: alternative), replaces: swipe.text.count
        ))
        if result.count == limit { return result }
      }
    }
    guard let previousID else { return result }
    // Keep only the top followers in a single pass instead of sorting tens of thousands of entries.
    let poolLimit = max(limit * 4, 32)
    var top: [(id: Int, log10: Double)] = []
    top.reserveCapacity(poolLimit + 1)
    var lowest = -Double.infinity
    for index in lexicon.followers(of: previousID) {
      let follower = lexicon.follower(at: index)
      guard top.count < poolLimit || follower.log10 > lowest else { continue }
      top.append(follower)
      if top.count >= poolLimit {
        top.sort { ($0.log10, $1.id) > ($1.log10, $0.id) }
        if top.count > poolLimit { top.removeLast() }
        lowest = top.last?.log10 ?? lowest
      }
    }
    if top.count < poolLimit {
      top.sort { ($0.log10, $1.id) > ($1.log10, $0.id) }
    }
    for follower in top {
      let text = lexicon.word(follower.id)
      guard seen.insert(text).inserted else { continue }
      result.append(PinyinCandidate(text: text, consumed: 0, lastID: follower.id))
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
  func noteSwiped(_ text: String, alternatives: [String] = []) {
    appendRecent(text)
    previousID = lexicon.id(of: text)
    let others = alternatives.filter { $0 != text }
    swipeAlternatives = others.isEmpty ? nil : (text, others)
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
