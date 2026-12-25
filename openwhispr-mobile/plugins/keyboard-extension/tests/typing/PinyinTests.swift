import Foundation

/// Unit tests for Chinese: the pinyin lexicon, the decoder and the session.
extension TypingTests {
  static func runPinyinTests(plugin: URL) {
    let environment = BenchEnvironment(plugin: plugin, language: .chinese, layout: .qwerty, split: "dev")
    let lexicon = environment.lexicon()
    let geometry = environment.geometry()
    check("zh lexicon is keyed by reading", lexicon.readingKeys)
    check("zh finds a word by its characters", lexicon.id(of: "我们") != nil)
    if let id = lexicon.id(of: "我们") {
      check("zh word comes back as written", lexicon.word(id) == "我们")
      check("zh word is filed under its pinyin", lexicon.key(ofID: id) == Array("women".utf16))
    }
    check("zh has no word for Latin text", lexicon.id(of: "women") == nil)
    check("zh Traditional device languages get no Chinese", TypingLanguage.from(identifier: "zh-Hant-TW") == nil)
    check("zh Simplified device languages do", TypingLanguage.from(identifier: "zh-Hans-CN") == .chinese)

    let decoder = PinyinDecoder(lexicon: lexicon, geometry: geometry)
    func best(_ letters: String, after previous: Int? = TypingLexicon.sentenceStart) -> String? {
      decoder.decode(letters: Array(letters.utf16), previousID: previous).candidates.first?.text
    }
    func offers(_ letters: String, _ text: String) -> Bool {
      decoder.decode(letters: Array(letters.utf16), previousID: nil).candidates.contains { $0.text == text }
    }
    check("zh nihao", best("nihao") == "你好")
    check("zh women", best("women") == "我们")
    check("zh a sentence in one go", best("wojintianhenmang") == "我今天很忙")
    check("zh xiexieni", best("xiexieni") == "谢谢你")
    check("zh offers homophones", offers("shi", "是") && offers("shi", "时") && offers("shi", "事"))
    check("zh offers the first word of a longer reading", offers("nihaoma", "你好") && offers("nihaoma", "你"))
    check("zh a reading still being typed", best("zhonggu") == "中国" && offers("zhongg", "中国"))
    check("zh a slip to the key beside", best("nihso") == "你好")
    check("zh letters swapped", best("zhognguo") == "中国")
    check("zh a letter missed", best("xiexi") == "谢谢" || offers("xiexi", "谢谢"))
    check("zh nothing typed, nothing offered", decoder.decode(letters: [], previousID: nil).candidates.isEmpty)
    let odd = decoder.decode(letters: Array("qqqq".utf16), previousID: nil).candidates
    check("zh letters no reading fits still come out", odd.first.map { $0.consumed == 4 } ?? false)

    // The session: typing, taking part of a reading, backspace, context.
    let session = PinyinSession(lexicon: lexicon, decoder: decoder)
    check("zh session starts idle", !session.isComposing && session.candidates().isEmpty)
    for letter in "nihaoma".utf16 { session.insert(letter) }
    check("zh session composes", session.isComposing && session.rawText == "nihaoma")
    check("zh marked text shows the words apart", session.markedText.contains(" ") && session.markedText.replacingOccurrences(of: " ", with: "") == "nihaoma")
    if let part = session.candidates().first(where: { $0.text == "你好" }) {
      check("zh taking a part leaves the rest", session.pick(part) == "你好" && session.rawText == "ma")
      check("zh the rest goes on from the part", session.commitBest() == "吗" && !session.isComposing)
    } else {
      check("zh offers 你好 for nihaoma", false)
    }
    for letter in "wo".utf16 { session.insert(letter) }
    session.backspace()
    check("zh backspace takes a letter", session.rawText == "w")
    session.backspace()
    check("zh backspace to nothing", !session.isComposing && !session.backspace())
    for letter in "abc".utf16 { session.insert(letter) }
    check("zh return keeps the letters", session.commitRaw() == "abc" && !session.isComposing)
    session.resync(before: "我")
    check("zh predicts after a word", !session.predictions().isEmpty)
    session.resync(before: "hello")
    check("zh no prediction after Latin text", session.predictions().isEmpty)
    session.resync(before: "")
    for _ in 0..<(PinyinSession.maxLetters) { session.insert(0x61) }
    check("zh a reading has a longest", !session.insert(0x61))
    session.cancel()

    check("zh comma", PinyinEngine.punctuation(for: ",", before: "") == "，")
    check("zh full stop", PinyinEngine.punctuation(for: ".", before: "") == "。")
    check("zh opening quote", PinyinEngine.punctuation(for: "\"", before: "他说") == "“")
    check("zh closing quote", PinyinEngine.punctuation(for: "\"", before: "他说“好") == "”")
    check("zh digits stay", PinyinEngine.punctuation(for: "7", before: "") == "7")
    check("zh a decimal point stays", PinyinEngine.punctuation(for: ".", before: "3") == "." && PinyinEngine.punctuation(for: ":", before: "10") == ":")

    // Swipes and hit targets run over the same lexicon.
    let swipe = SwipeDecoder(lexicon: lexicon, geometry: geometry)
    var generator = SeededGenerator(seed: 7)
    if let path = SwipeSimulator.path(forKey: Array("women".utf16), geometry: geometry, generator: &generator) {
      check("zh swipe women", swipe.decode(path: path, previousID: TypingLexicon.sentenceStart, limit: 3).contains("我们"))
    }
    let model = HitTargetModel(lexicon: lexicon, geometry: geometry)
    for letter in "abcdefghijklmnopqrstuvwxyz".utf16 {
      guard let centre = geometry.centre(letter) else { continue }
      for prefix in ["", "n", "ni", "zh", "nihao"] {
        check("zh a key's centre is its own after \(prefix)", model.letter(at: centre, prefix: Array(prefix.utf16), previousID: nil) == letter)
      }
    }
  }
}
