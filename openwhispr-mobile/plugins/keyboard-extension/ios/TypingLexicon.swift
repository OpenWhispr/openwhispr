import Foundation

/// The bundled word list and language model for one language: words with their frequency,
/// a trie over their keys, and word-pair frequencies. The file (built by
/// tools/build-lexicon.py, which documents the layout) is mapped, never read into memory, so
/// it costs the keyboard's memory budget only the pages a lookup touches.
final class TypingLexicon {
  private let data: NSData
  private let base: UnsafeRawPointer
  let wordCount: Int
  private let nodeCount: Int
  private let stringOffsets: UnsafePointer<UInt32>
  private let stringBlob: UnsafePointer<UInt8>
  private let unigram: UnsafePointer<UInt8>
  private let cumulative: UnsafePointer<Float32>
  private let lastCharacters: UnsafePointer<UInt16>
  private let nodes: UnsafeRawPointer
  private let pairOffsets: UnsafePointer<UInt32>
  private let pairs: UnsafePointer<UInt32>
  /// The file's words are filed under their letters without accents (version 2: Spanish,
  /// French), so "ete" finds "été".
  let foldsAccents: Bool

  /// The file's words are Chinese, filed under their pinyin (version 3, built by
  /// tools/build-pinyin-lexicon.py): a word's key is its reading, not its letters.
  let readingKeys: Bool
  /// Version 3: the word ids sorted by the words' UTF-8 bytes.
  private let idsByText: UnsafePointer<UInt32>?

  /// Swiss spelling, which has no ß: every ß of the word list is typed, found and written as ss.
  var writesDoubleS = false

  /// How much a word pair counts against the word's own frequency.
  static let pairWeight = 0.7

  init?(url: URL) {
    guard let data = try? NSData(contentsOf: url, options: .alwaysMapped), data.length >= 44 else { return nil }
    self.data = data
    base = data.bytes
    let header = base.assumingMemoryBound(to: UInt32.self)
    // "OWLX"; version 2 folds accents out of the keys.
    guard header[0] == 0x584C_574F, (1...3).contains(header[1]) else { return nil }
    foldsAccents = header[1] == 2
    readingKeys = header[1] == 3
    wordCount = Int(header[2])
    nodeCount = Int(header[3])
    guard !readingKeys || data.length >= 48 else { return nil }
    let offsets = (0..<(readingKeys ? 7 : 6)).map { Int(header[5 + $0]) }
    guard offsets.allSatisfy({ $0 < data.length }), wordCount > 0, nodeCount > 0 else { return nil }
    guard !readingKeys || offsets[6] + 4 * wordCount <= data.length else { return nil }
    idsByText = readingKeys ? (base + offsets[6]).assumingMemoryBound(to: UInt32.self) : nil
    stringOffsets = (base + offsets[0]).assumingMemoryBound(to: UInt32.self)
    stringBlob = (base + offsets[0] + 4 * (wordCount + 1)).assumingMemoryBound(to: UInt8.self)
    unigram = (base + offsets[1]).assumingMemoryBound(to: UInt8.self)
    cumulative = (base + offsets[2]).assumingMemoryBound(to: Float32.self)
    lastCharacters = (base + offsets[3]).assumingMemoryBound(to: UInt16.self)
    nodes = base + offsets[4]
    pairOffsets = (base + offsets[5]).assumingMemoryBound(to: UInt32.self)
    pairs = (base + offsets[5] + 4 * (wordCount + 1)).assumingMemoryBound(to: UInt32.self)
  }

  /// Asks the kernel to read the whole file ahead, so the first lookups after the keyboard
  /// opens don't each wait on the disk. Only a hint: false when it was refused, and lookups
  /// work the same either way. Safe off the main thread (the mapping is read-only).
  @discardableResult
  func prefetch() -> Bool {
    madvise(UnsafeMutableRawPointer(mutating: base), data.length, MADV_WILLNEED) == 0
  }

  /// A word's key: lower case, apostrophes dropped ("Don't" → "dont"). With `folding`, accents
  /// go too ("Été" → "ete", "cœur" → "coeur"); ñ stays, a letter of its own with its own key.
  static func key(of word: String, folding: Bool = false) -> [UInt16] {
    let lowered = word.lowercased()
    let source = lowered.utf16.contains(where: { $0 >= 0x0300 && $0 <= 0x036F })
      ? lowered.precomposedStringWithCanonicalMapping : lowered
    var key: [UInt16] = []
    key.reserveCapacity(source.utf16.count)
    for unit in source.utf16 where unit != 0x27 && unit != 0x2019 {
      guard folding, unit >= 0xE0 else {
        key.append(unit)
        continue
      }
      switch unit {
      case 0xE6: key += [0x61, 0x65]  // æ
      case 0x153: key += [0x6F, 0x65]  // œ
      default: key.append(TypingLexicon.unaccented(unit))
      }
    }
    return key
  }

  /// The key this word list files a word under.
  func key(of word: String) -> [UInt16] { TypingLexicon.key(of: word, folding: foldsAccents) }

  /// Whether a word has letters its key in this word list writes differently.
  func hasAccents(_ word: String) -> Bool {
    foldsAccents && TypingLexicon.key(of: word) != key(of: word)
  }

  /// Whether a lower-cased NFC UTF-16 unit is folded out of keys when `foldsAccents` is true.
  static func isFolded(_ unit: UInt16) -> Bool {
    unit == 0xE6 || unit == 0x153 || (unit >= 0xE0 && unaccented(unit) != unit)
  }

  /// Kept in step with FOLD in tools/build-lexicon.py.
  private static func unaccented(_ unit: UInt16) -> UInt16 {
    switch unit {
    case 0xE0...0xE5: return 0x61  // à á â ã ä å
    case 0xE7: return 0x63  // ç
    case 0xE8...0xEB: return 0x65  // è é ê ë
    case 0xEC...0xEF: return 0x69  // ì í î ï
    case 0xF2...0xF6: return 0x6F  // ò ó ô õ ö
    case 0xF9...0xFC: return 0x75  // ù ú û ü
    case 0xFD, 0xFF: return 0x79  // ý ÿ
    default: return unit
    }
  }

  // MARK: Words

  func word(_ id: Int) -> String {
    let start = Int(stringOffsets[id]), end = Int(stringOffsets[id + 1])
    let word = String(decoding: UnsafeBufferPointer(start: stringBlob + start, count: end - start), as: UTF8.self)
    return writesDoubleS ? word.replacingOccurrences(of: "ß", with: "ss") : word
  }

  /// log10 of the word's own frequency.
  @inline(__always) func log10Frequency(_ id: Int) -> Double { -Double(unigram[id]) / 25 }

  @inline(__always) func lastCharacter(_ id: Int) -> UInt16 { lastCharacters[id] }

  /// The summed frequency of the words in a run of ids.
  @inline(__always) func mass(_ range: Range<Int>) -> Double {
    Double(cumulative[range.upperBound] - cumulative[range.lowerBound])
  }

  /// A word's UTF-8 bytes, without building a String.
  @inline(__always) func utf8(_ id: Int) -> UnsafeBufferPointer<UInt8> {
    let start = Int(stringOffsets[id]), end = Int(stringOffsets[id + 1])
    return UnsafeBufferPointer(start: stringBlob + start, count: end - start)
  }

  // MARK: Trie

  static let root = 0
  private static let sharpS: UInt16 = 0xDF
  private static let plainS: UInt16 = 0x73
  /// Added to the node of a ß: the place between the two letters when it is typed ss. No word
  /// ends there, and the only way on is the second s.
  private static let halfway = 1 << 40

  @inline(__always) private func node(_ index: Int) -> UnsafeRawPointer { nodes + 16 * index }
  @inline(__always) func character(of node: Int) -> UInt16 { self.node(node).load(as: UInt16.self) }
  @inline(__always) func childCount(of node: Int) -> Int { Int(self.node(node).load(fromByteOffset: 2, as: UInt8.self)) }
  @inline(__always) func firstChild(of node: Int) -> Int { Int(self.node(node).load(fromByteOffset: 4, as: UInt32.self)) }
  /// The words that end exactly at this node, most frequent first.
  @inline(__always) func terminals(of node: Int) -> Range<Int> {
    if node >= TypingLexicon.halfway {
      let start = words(under: node).lowerBound
      return start..<start
    }
    let lo = Int(self.node(node).load(fromByteOffset: 8, as: UInt32.self))
    return lo..<(lo + Int(self.node(node).load(fromByteOffset: 3, as: UInt8.self)))
  }
  /// Every word whose key starts with this node's prefix.
  @inline(__always) func words(under node: Int) -> Range<Int> {
    let node = node >= TypingLexicon.halfway ? node - TypingLexicon.halfway : node
    return Int(self.node(node).load(fromByteOffset: 8, as: UInt32.self))..<Int(self.node(node).load(fromByteOffset: 12, as: UInt32.self))
  }

  func child(of node: Int, character: UInt16) -> Int? {
    guard node < TypingLexicon.halfway else {
      return character == TypingLexicon.plainS ? node - TypingLexicon.halfway : nil
    }
    var lo = firstChild(of: node)
    var hi = lo + childCount(of: node)
    while lo < hi {
      let mid = (lo + hi) / 2
      let value = self.character(of: mid)
      if value == character { return mid }
      if value < character { lo = mid + 1 } else { hi = mid }
    }
    return nil
  }

  /// Every child of a node with the letter that types it.
  @inline(__always) func forEachChild(of node: Int, _ body: (_ child: Int, _ character: UInt16) -> Void) {
    if node >= TypingLexicon.halfway { return body(node - TypingLexicon.halfway, TypingLexicon.plainS) }
    let first = firstChild(of: node)
    for child in first..<(first + childCount(of: node)) {
      let character = self.character(of: child)
      if writesDoubleS, character == TypingLexicon.sharpS {
        body(child + TypingLexicon.halfway, TypingLexicon.plainS)
      } else {
        body(child, character)
      }
    }
  }

  /// The children one typed letter leads to: one, or two where an s may also be the first
  /// half of a ß (`doubleS`).
  @inline(__always) func forEachChild(of node: Int, typing character: UInt16, doubleS: Bool, _ body: (Int) -> Void) {
    if let child = child(of: node, character: character) { body(child) }
    if doubleS, character == TypingLexicon.plainS, node < TypingLexicon.halfway,
      let sharp = child(of: node, character: TypingLexicon.sharpS)
    {
      body(sharp + TypingLexicon.halfway)
    }
  }

  func node(forKey key: [UInt16]) -> Int? {
    var node = TypingLexicon.root
    for character in key {
      guard let next = child(of: node, character: character) else { return nil }
      node = next
    }
    return node
  }

  /// The nodes of a key in which any letter of `held` may stand for the one held on its key:
  /// "fu" is the start of "für" too where ü has no key. `doubleS`: so may ss for ß.
  func nodes(forKey key: [UInt16], held: [UInt16: UInt16], doubleS: Bool = false) -> [Int] {
    var nodes = [TypingLexicon.root]
    for character in key {
      var next: [Int] = []
      for node in nodes {
        forEachChild(of: node, typing: character, doubleS: doubleS || writesDoubleS) { next.append($0) }
        if let other = held[character], !writesDoubleS || other != TypingLexicon.sharpS,
          let child = child(of: node, character: other)
        {
          next.append(child)
        }
      }
      guard !next.isEmpty else { return [] }
      nodes = next
    }
    return nodes
  }

  /// The ids of the words with exactly this key ("sie" → sie, Sie). Where ß is written ss,
  /// those the list has with ss come before those it has with ß.
  func ids(forKey key: [UInt16]) -> Range<Int> {
    guard !key.isEmpty else { return 0..<0 }
    if let node = node(forKey: key) {
      let ids = terminals(of: node)
      if !ids.isEmpty { return ids }
    }
    guard writesDoubleS else { return 0..<0 }
    return nodes(forKey: key, held: [:]).lazy.map { self.terminals(of: $0) }.first { !$0.isEmpty } ?? 0..<0
  }

  /// Every word written with this key: Swiss "Busse" is both "Busse" and "Buße".
  func allIDs(forKey key: [UInt16]) -> [Int] {
    guard writesDoubleS else { return Array(ids(forKey: key)) }
    return key.isEmpty ? [] : nodes(forKey: key, held: [:]).flatMap { terminals(of: $0) }
  }

  /// The id of a word as written, else of the most frequent word with its key. Chinese words
  /// are found by their characters, and one with several readings by its commonest.
  func id(of word: String) -> Int? {
    if readingKeys { return id(ofText: Array(word.utf8)) }
    let candidates = ids(forKey: key(of: word))
    guard !candidates.isEmpty else { return nil }
    for id in candidates where self.word(id) == word { return id }
    return candidates.lowerBound
  }

  /// Version 3: the commonest entry written with exactly these UTF-8 bytes.
  func id(ofText text: [UInt8]) -> Int? {
    guard let idsByText, !text.isEmpty else { return nil }
    // The first entry whose bytes are not below `text`.
    var lo = 0, hi = wordCount
    while lo < hi {
      let mid = (lo + hi) / 2
      if compare(utf8(Int(idsByText[mid])), text) < 0 { lo = mid + 1 } else { hi = mid }
    }
    var best: Int?
    while lo < wordCount, compare(utf8(Int(idsByText[lo])), text) == 0 {
      let id = Int(idsByText[lo])
      if best.map({ unigram[id] < unigram[$0] }) ?? true { best = id }
      lo += 1
    }
    return best
  }

  private func compare(_ a: UnsafeBufferPointer<UInt8>, _ b: [UInt8]) -> Int {
    let shared = min(a.count, b.count)
    for index in 0..<shared where a[index] != b[index] { return a[index] < b[index] ? -1 : 1 }
    return a.count == b.count ? 0 : (a.count < b.count ? -1 : 1)
  }

  /// The key a word id is filed under, read off the trie: a Chinese word's reading.
  func key(ofID id: Int) -> [UInt16] {
    var key: [UInt16] = []
    var node = TypingLexicon.root
    while !terminals(of: node).contains(id) {
      let first = firstChild(of: node)
      guard let child = (first..<(first + childCount(of: node))).first(where: { words(under: $0).contains(id) }) else {
        return []
      }
      key.append(character(of: child))
      node = child
    }
    return key
  }

  // MARK: Word pairs

  /// Id 0: the start of a sentence.
  static let sentenceStart = 0

  @inline(__always) func followers(of previous: Int) -> Range<Int> {
    Int(pairOffsets[previous])..<Int(pairOffsets[previous + 1])
  }
  @inline(__always) func follower(at index: Int) -> (id: Int, log10: Double) {
    let value = pairs[index]
    return (Int(value >> 8), -Double(value & 0xFF) / 25)
  }

  /// log10 P(word | previous) from the pair table alone; nil when the pair isn't there.
  func pairLog10(previous: Int, word: Int) -> Double? {
    var lo = Int(pairOffsets[previous]), hi = Int(pairOffsets[previous + 1])
    while lo < hi {
      let mid = (lo + hi) / 2
      let id = Int(pairs[mid] >> 8)
      if id == word { return -Double(pairs[mid] & 0xFF) / 25 }
      if id < word { lo = mid + 1 } else { hi = mid }
    }
    return nil
  }

  /// log10 P(word | previous): the pair frequency mixed with the word's own.
  func log10Probability(of word: Int, after previous: Int?) -> Double {
    let own = pow(10, log10Frequency(word))
    guard let previous else { return log10Frequency(word) }
    let pair = pairLog10(previous: previous, word: word).map { pow(10, $0) } ?? 0
    return log10(TypingLexicon.pairWeight * pair + (1 - TypingLexicon.pairWeight) * own)
  }

  /// P(the next word is in `range` | previous), mixed as above.
  func probability(ofWordsIn range: Range<Int>, after previous: Int?) -> Double {
    let own = mass(range)
    guard let previous else { return own }
    var lo = Int(pairOffsets[previous])
    let end = Int(pairOffsets[previous + 1])
    var hi = end
    while lo < hi {
      let mid = (lo + hi) / 2
      if Int(pairs[mid] >> 8) < range.lowerBound { lo = mid + 1 } else { hi = mid }
    }
    var pair = 0.0
    while lo < end, Int(pairs[lo] >> 8) < range.upperBound {
      pair += pow(10, -Double(pairs[lo] & 0xFF) / 25)
      lo += 1
    }
    return TypingLexicon.pairWeight * pair + (1 - TypingLexicon.pairWeight) * own
  }
}
