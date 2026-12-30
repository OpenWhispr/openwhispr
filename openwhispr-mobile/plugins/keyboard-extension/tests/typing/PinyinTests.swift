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
    lexicon.prefetch()
    check("zh Traditional device languages get no Chinese", TypingLanguage.from(identifier: "zh-Hant-TW") == nil)
    check("zh Traditional bare/CN/HK/MO get no Chinese",
          TypingLanguage.from(identifier: "zh-Hant") == nil
            && TypingLanguage.from(identifier: "zh-Hant-CN") == nil
            && TypingLanguage.from(identifier: "zh-TW") == nil
            && TypingLanguage.from(identifier: "zh-HK") == nil
            && TypingLanguage.from(identifier: "zh-MO") == nil)
    check("zh Simplified device languages do, including HK/TW/MO",
          TypingLanguage.from(identifier: "zh-Hans-CN") == .chinese
            && TypingLanguage.from(identifier: "zh-Hans") == .chinese
            && TypingLanguage.from(identifier: "zh-Hans-US") == .chinese
            && TypingLanguage.from(identifier: "zh-Hans-HK") == .chinese
            && TypingLanguage.from(identifier: "zh-Hans-TW") == .chinese
            && TypingLanguage.from(identifier: "zh-Hans-MO") == .chinese
            && TypingLanguage.from(identifier: "zh-CN") == .chinese
            && TypingLanguage.from(identifier: "zh-SG") == .chinese
            && TypingLanguage.from(identifier: "zh") == .chinese)
    check("zh lexicon has no polluted single-letter 'n' key", lexicon.ids(forKey: TypingLexicon.key(of: "n")).isEmpty)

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
    check("zh colloquial shei → 谁 and nishishei → 你是谁", best("shei") == "谁" && best("nishishei") == "你是谁")
    check("zh adverbial de offers 地 and manmande offers 慢慢地", offers("de", "地") && offers("manmande", "慢慢地"))
    check("zh colloquial dei → 得 and en offers 嗯", best("dei") == "得" && offers("en", "嗯"))
    check("zh secondary readings liao/kuai/zeng/shen", offers("liao", "了") && offers("kuai", "会") && offers("zeng", "曾") && offers("shen", "参"))
    check("zh ü as v (nv, lvse, lue/lve, nue/nve)",
          offers("nv", "女") && best("lvse") == "绿色"
            && best("zhanlue") == "战略" && best("zhanlve") == "战略"
            && offers("nue", "虐") && offers("nve", "虐"))
    check("zh offers homophones", offers("shi", "是") && offers("shi", "时") && offers("shi", "事"))
    check("zh offers the first word of a longer reading", offers("nihaoma", "你好") && offers("nihaoma", "你"))
    check("zh a reading still being typed", best("zhonggu") == "中国" && offers("zhongg", "中国"))
    check("zh a slip to the key beside", best("nihso") == "你好")
    check("zh letters swapped", best("zhognguo") == "中国")
    check("zh a letter missed", best("xiexi") == "谢谢" || offers("xiexi", "谢谢"))
    decoder.parameters.allowsSlips = false
    check("zh disabling slips turns off typo repair", best("nihso") != "你好")
    decoder.parameters.allowsSlips = true
    check("zh nothing typed, nothing offered", decoder.decode(letters: [], previousID: nil).candidates.isEmpty)
    let odd = decoder.decode(letters: Array("qqqq".utf16), previousID: nil).candidates
    check("zh letters no reading fits still come out", odd.first.map { $0.consumed == 4 } ?? false)
    // Direct decoder call with >= 256 letters must not collide 8-bit edge-end keys.
    let longInput = Array(String(repeating: "ni", count: 130).utf16)
    check("zh decoder handles 260 letters without key collision",
          decoder.decode(letters: longInput, previousID: nil).candidates.first?.consumed == 260)

    // The session: typing, taking part of a reading, backspace, context, tap points, swipe alternatives.
    let session = PinyinSession(lexicon: lexicon, decoder: decoder)
    check("zh session starts idle", !session.isComposing && session.candidates().isEmpty)
    for letter in "nihaoma".utf16 { session.insert(letter, at: CGPoint(x: 10, y: 20)) }
    check("zh session composes", session.isComposing && session.rawText == "nihaoma")
    check("zh marked text shows the words apart", session.markedText.contains(" ") && session.markedText.replacingOccurrences(of: " ", with: "") == "nihaoma")
    session.clearTapPoints()
    check("zh clearTapPoints clears stored coordinates while keeping letters",
          session.rawText == "nihaoma" && session.points.allSatisfy { $0 == nil })
    let prevBeforeResync = session.previousID
    session.resync(before: "hello")
    check("zh resync is ignored while composing", session.previousID == prevBeforeResync)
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
    let preds = session.predictions()
    check("zh predicts after a word with unique texts", !preds.isEmpty && Set(preds.map(\.text)).count == preds.count)
    session.resync(before: "他说：“好了。”")
    check("zh resync after sentence-ending quote resets to sentence start", session.previousID == TypingLexicon.sentenceStart)
    session.resync(before: "hello")
    check("zh no prediction after Latin text", session.predictions().isEmpty)
    session.noteInserted("我们")
    check("zh noteInserted updates recentContext and previousID", session.recentContext.hasSuffix("我们") && session.previousID == lexicon.id(of: "我们"))
    session.noteDeletedBackward(1)
    check("zh noteDeletedBackward updates recentContext and previousID", session.recentContext.hasSuffix("我") && session.previousID == lexicon.id(of: "我"))
    session.noteSwiped("时间", alternatives: ["事件", "实践"])
    let swipePreds = session.predictions()
    check("zh swipe alternatives appear first with replacement length",
          swipePreds.first?.text == "事件" && swipePreds.first?.replaces == 2)
    if let alt = swipePreds.first {
      _ = session.pick(alt)
      check("zh picking swipe alternative updates context", session.recentContext.hasSuffix("事件") && session.previousID == lexicon.id(of: "事件"))
    }
    session.resync(before: "")
    for _ in 0..<(PinyinSession.maxLetters) { session.insert(0x61) }
    check("zh a reading has a longest", !session.insert(0x61))
    session.cancel()

    // Field traits: search/autocorrect-off fields still compose pinyin (while Latin TypingFieldPolicy stays .none);
    // passwords/URLs/ASCII don't compose pinyin.
    var searchTraits = FieldTraits()
    searchTraits.autocorrectionOff = true
    searchTraits.spellCheckingOff = true
    searchTraits.hidesText = true
    check("zh allowsReadingComposition stays on for autocorrect-off / lagging hosts while Latin policy is .none",
          searchTraits.allowsReadingComposition && TypingFieldPolicy(traits: searchTraits) == .none)
    var asciiTraits = FieldTraits()
    asciiTraits.keyboard = .ascii
    check("zh allowsReadingComposition turns off for ASCII-capable fields", !asciiTraits.allowsReadingComposition)
    var secureTraits = FieldTraits()
    secureTraits.isSecure = true
    check("zh allowsReadingComposition turns off for secure fields", !secureTraits.allowsReadingComposition)

    check("zh comma", PinyinEngine.punctuation(for: ",", before: "") == "，")
    check("zh full stop", PinyinEngine.punctuation(for: ".", before: "") == "。")
    check("zh exclamation/colon/semicolon/parens/enumeration",
          PinyinEngine.punctuation(for: "!", before: "") == "！"
            && PinyinEngine.punctuation(for: ":", before: "") == "："
            && PinyinEngine.punctuation(for: ";", before: "") == "；"
            && PinyinEngine.punctuation(for: "(", before: "") == "（"
            && PinyinEngine.punctuation(for: ")", before: "") == "）"
            && PinyinEngine.punctuation(for: "\\", before: "") == "、")
    check("zh opening and closing quotes (double and single)",
          PinyinEngine.punctuation(for: "\"", before: "他说") == "“"
            && PinyinEngine.punctuation(for: "\"", before: "他说“好") == "”"
            && PinyinEngine.punctuation(for: "'", before: "他说") == "‘"
            && PinyinEngine.punctuation(for: "'", before: "他说‘好") == "’")
    check("zh digits stay", PinyinEngine.punctuation(for: "7", before: "") == "7")
    check("zh decimal/time/thousands punctuation stays ASCII after digits",
          PinyinEngine.punctuation(for: ".", before: "3") == "."
            && PinyinEngine.punctuation(for: ":", before: "10") == ":"
            && PinyinEngine.punctuation(for: ",", before: "1") == ",")

    // Swipes and hit targets run over the same lexicon.
    let swipe = SwipeDecoder(lexicon: lexicon, geometry: geometry)
    var generator = SeededGenerator(seed: 7)
    if let path = SwipeSimulator.path(forKey: Array("women".utf16), geometry: geometry, generator: &generator) {
      check("zh swipe women", swipe.decode(path: path, previousID: TypingLexicon.sentenceStart, limit: 3).contains("我们"))
      check("zh swipe limit: 1 returns at most 1", swipe.decode(path: path, previousID: nil, limit: 1).count <= 1)
    }
    check("zh swipe handles empty, single-point and non-finite paths safely",
          swipe.decode(path: [], previousID: nil, limit: 3).isEmpty
            && swipe.decode(path: [CGPoint(x: 10, y: 10)], previousID: nil, limit: 3).isEmpty
            && swipe.decode(path: [CGPoint(x: CGFloat.nan, y: CGFloat.infinity), CGPoint(x: 1e300, y: -1e300)], previousID: nil, limit: 3).isEmpty)
    swipe.releaseIndex()
    let model = HitTargetModel(lexicon: lexicon, geometry: geometry)
    for letter in "abcdefghijklmnopqrstuvwxyz".utf16 {
      guard let centre = geometry.centre(letter) else { continue }
      for prefix in ["", "n", "ni", "zh", "nihao"] {
        check("zh a key's centre is its own after \(prefix)", model.letter(at: centre, prefix: Array(prefix.utf16), previousID: nil) == letter)
      }
    }

    // Emoji catalog Chinese localization & English search fallback.
    check("zh emoji categories are localized", EmojiCategoryID.smileys.title(language: .chinese) == "表情符号与人物")
    check("zh emoji dataLanguage falls back to English", EmojiCatalog.dataLanguage(.chinese) == .english)
    if let emojiCatalog = EmojiCatalog(url: plugin.appendingPathComponent("ios/Resources/emoji.bin")) {
      check("zh emoji search finds results via English keywords", !emojiCatalog.search("smile", language: .chinese, limit: 5).isEmpty)
    }
  }
}
