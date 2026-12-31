// Appended after KeyboardTouchTests.swift by the runner: the typing-help features on the real
// controller (autocorrect, suggestions, layouts, trackpad, haptics, emoji, number pad, swipe),
// and the screenshot renderer.

import UIKit.UIGestureRecognizerSubclass

private let typingResources = URL(fileURLWithPath: #filePath)
  .deletingLastPathComponent().deletingLastPathComponent().appendingPathComponent("ios/Resources")

private final class KeyboardTypingTestDefaults: UserDefaults {
  private let suite: String

  init(suite: String = "keyboard-typing-ui-tests.\(UUID().uuidString)") {
    self.suite = suite
    super.init(suiteName: suite)!
  }

  deinit { removePersistentDomain(forName: suite) }
}

private final class TestAccentHold: UILongPressGestureRecognizer {
  private var simulatedState: UIGestureRecognizer.State = .possible

  override var state: UIGestureRecognizer.State {
    get { simulatedState }
    set { simulatedState = newValue }
  }
}

private extension KeyboardViewController {
  func uiTestKey(_ letter: Character) -> KeyButton? {
    characterButtons.first { $0.output == String(letter) }
  }

  func uiTestTapLetterKey(_ letter: Character) -> Bool {
    guard let key = uiTestKey(letter) else { return false }
    handleCharacterKeyTapped(key)
    return true
  }

  /// Types through the same handlers the keys call. Letters go through their keys (so
  /// shift applies); everything else is typed as its key would type it.
  func uiTestType(_ text: String) {
    for character in text {
      if character == " " {
        handleSpaceTapped()
      } else if let key = uiTestKey(Character(character.lowercased())), character.isLetter {
        let wantsUpper = character.isUppercase
        if wantsUpper != isShiftEnabled, !isCapsLocked { handleShiftTapped() }
        handleCharacterKeyTapped(key)
      } else if character == KeyRows.apostrophe, let key = uiTestKey(KeyRows.apostrophe) {
        handleCharacterKeyTapped(key)
      } else {
        typeText(String(character))
        refreshAfterEdit()
      }
    }
    uiTestPump()
  }

  /// Lets the coalesced suggestion refresh run: 20 ms, and longer while one is still queued,
  /// since a busy machine may not reach it in that time.
  func uiTestPump() {
    let deadline = Date().addingTimeInterval(2)
    repeat {
      RunLoop.main.run(until: Date().addingTimeInterval(0.02))
    } while suggestionRefreshScheduled && Date() < deadline
  }

  var uiTestSuggestions: [Suggestion] { suggestionBar.suggestions }
  func uiTestChangeFieldDuringTyping() {
    lastKeystrokeAt = CACurrentMediaTime()
    textDidChange(nil)
  }
  var uiTestFieldPolicy: TypingFieldPolicy? { typingEngine?.session.policy }
  var uiTestSessionTail: String? { typingEngine?.session.tail }
  var uiTestSessionTailTruncated: Bool { typingEngine?.session.tailTruncated == true }
  func uiTestBackdateLastKeystroke(by seconds: TimeInterval) { lastKeystrokeAt -= seconds }
  var uiTestEngineLoaded: Bool { didLoadTypingEngine && typingEngine != nil }
  var uiTestStripShowsSuggestions: Bool { isSuggestionBarShown && !suggestionBar.isHidden }
  var uiTestSuggestionBar: UIView { suggestionBar }
  var uiTestReturnDisabled: Bool { isReturnKeyDisabled }
  func uiTestTapReturn() { handleReturnTapped(touchTestReturn) }
  func uiTestShowFullAccessPanel() { showFullAccessPanel(animated: false) }
  var uiTestPillFrame: CGRect {
    // Off-window, a constraint change inside the toolbar isn't laid out until asked.
    topBar.layoutIfNeeded()
    return recordButton.convert(recordButton.bounds, to: view)
  }
  var uiTestOptionsFrame: CGRect {
    topBar.layoutIfNeeded()
    return optionsButton.convert(optionsButton.bounds, to: view)
  }
  var uiTestBarFrame: CGRect {
    (suggestionBar.superview ?? view).layoutIfNeeded()
    return suggestionBar.convert(suggestionBar.bounds, to: view)
  }
  var uiTestLetterRows: [[Character]] { letterRows }
  var uiTestEmojiKey: KeyButton? { emojiButton }
  var uiTestEmojiShown: Bool { isEmojiPanelShown }
  var uiTestEmojiSearching: Bool { isEmojiSearching }
  var uiTestEmojiPanel: EmojiPanelView? { emojiPanel }
  var uiTestNumberPadShown: Bool { isNumberPadShown }
  var uiTestLabelsFaded: Bool { characterButtons.first?.labelsFaded ?? false }
  var uiTestContentHeight: CGFloat { contentHeight }
  var uiTestGeometry: KeyGeometry? { laidOutKeyGeometry() }
  var uiTestTypingGeometry: KeyGeometry? { typingEngine?.corrector.geometry }
  func uiTestPick(_ index: Int) { handleSuggestionPicked(suggestionBar.suggestions[index]) }
  func uiTestPickSuggestion(_ suggestion: Suggestion) { handleSuggestionPicked(suggestion) }
  func uiTestTapEmojiKey() { handleEmojiKeyTapped() }
  var uiTestSpaceKey: UIButton? { spaceButton }
  func uiTestShowRecording() { showRecordingCanvas() }
  func uiTestSwipe(_ path: [CGPoint]) { commitSwipe(path: path) }
  func uiTestPickLanguage(_ language: TypingLanguage) { pickTypingLanguage(language) }
  func uiTestPickSwissFrench() { pickSwissFrench() }
  var uiTestTypingMenuTitles: [String] {
    func titles(_ element: UIMenuElement) -> [String] {
      [element.title] + ((element as? UIMenu)?.children.flatMap(titles) ?? [])
    }
    return titles(typingLanguageMenu())
  }
  func uiTestSymbolAlternates(for output: String) -> [String] { symbolAlternates(for: output) }
  func uiTestSwitchToNumbers() {
    layoutMode = .numbers
    typedOnSymbolPage = false
    refreshVisibleKeyboardMode()
  }
  func uiTestTypeAccent(_ text: String) { typeAccent(text) }
  var uiTestIsLettersMode: Bool { layoutMode == .letters }

  func uiTestLongPressOptions(for letter: Character) -> [String] {
    guard let key = uiTestKey(letter),
      key.gestureRecognizers?.contains(where: { $0 is UILongPressGestureRecognizer }) == true
    else { return [] }

    let hold = TestAccentHold()
    key.addGestureRecognizer(hold)
    defer {
      key.removeGestureRecognizer(hold)
      accentPopup.hide()
      accentKey = nil
    }
    hold.state = .began
    handleAccentHold(hold)
    guard !accentPopup.isHidden else { return [] }
    return accentPopup.subviews.compactMap { ($0 as? UILabel)?.text }
  }

  func uiTestSyncGeometry() {
    view.layoutIfNeeded()
    _ = loadedTypingEngine()
    _ = loadedPinyinEngine()
  }
  var uiTestPinyinCandidates: [String] { candidateBar.titles }
  var uiTestCandidateBarShown: Bool { !suggestionBar.isHidden && !candidateBar.isHidden && suggestionBar.superview != nil }
  var uiTestCandidateScrollCancelsButtons: Bool {
    guard let scroll = candidateBar.subviews.compactMap({ $0 as? UIScrollView }).first else { return false }
    return scroll.touchesShouldCancel(in: UIButton(type: .custom))
  }
  func uiTestSetAutocorrect(_ enabled: Bool) { setTypingAid(TypingSettings.autocorrectKey, enabled: enabled) }
  func uiTestPickPinyinCandidate(_ text: String) -> Bool {
    guard let index = candidateBar.titles.firstIndex(of: text) else { return false }
    handlePinyinCandidatePicked(index)
    return true
  }
  func uiTestSwipePinyin(_ word: String) {
    guard let geometry = loadedPinyinEngine()?.decoder.geometry else { return }
    let centres = word.utf16.compactMap { geometry.centre($0) }
    guard centres.count >= 2 else { return }
    var path: [CGPoint] = []
    for (from, to) in zip(centres, centres.dropFirst()) {
      for step in 0..<8 {
        let t = CGFloat(step) / 8
        path.append(CGPoint(x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t))
      }
    }
    path.append(centres.last!)
    commitSwipe(path: path)
  }
  func uiTestTapShortcut(_ output: String) -> Bool {
    guard let button = shortcutButtons.first(where: { !$0.isHidden && $0.output == output }) else { return false }
    handleShortcutTapped(button)
    return true
  }
  func uiTestPerformRepeatingDelete(times: Int) {
    deleteRepeatCount = 0
    for _ in 0..<times {
      performRepeatingDelete()
      deleteRepeatTimer?.invalidate()
      deleteRepeatTimer = nil
    }
  }
  func uiTestTrackpad(_ step: (inout TrackpadGesture) -> TrackpadOutput) {
    applyTrackpad(step(&trackpadGesture))
  }
  func uiTestPadKey(_ title: String) -> KeyButton? {
    var found: KeyButton?
    func visit(_ view: UIView) {
      if let key = view as? KeyButton, key.output == title { found = key }
      view.subviews.forEach(visit)
    }
    visit(numberPadStack)
    return found
  }
  func uiTestTapPad(_ title: String) {
    if let key = uiTestPadKey(title) { handlePadKeyTapped(key) }
  }
}

@MainActor
private func makeTypingKeyboard(
  language: TypingLanguage = .english, layout: KeyLayoutKind? = nil, barStyle: SuggestionBarStyle = .strip,
  haptics: Bool = true, suggestions: Bool = true, leftHanded: Bool = false, width: CGFloat = 402,
  swissFrench: Bool = false, region: String? = nil, configure: (TestTextProxy) -> Void = { _ in }
) -> (KeyboardViewController, TestTextProxy, CountingKeyFeedback) {
  let defaults = KeyboardTypingTestDefaults()
  if swissFrench {
    TypingSettings.storeSwissFrench(in: defaults)
  } else {
    TypingSettings.store(language: language, in: defaults)
  }
  if let layout { TypingSettings.store(layout: layout, in: defaults) }
  defaults.set(barStyle.rawValue, forKey: TypingSettings.barStyleKey)
  defaults.set(haptics ? "1" : "0", forKey: TypingSettings.hapticsKey)
  defaults.set(suggestions ? "1" : "0", forKey: TypingSettings.suggestionsKey)
  defaults.set(leftHanded ? "1" : "0", forKey: TypingSettings.leftHandedModeKey)
  KeyboardViewController.typingResourcesOverride = typingResources
  let proxy = TestTextProxy()
  proxy.tracksText = true
  proxy.documentContextBeforeInput = ""
  configure(proxy)
  TestEnvironment.proxy = proxy
  let keyboard = KeyboardViewController.makeLaidOutKeyboard(width: width) {
    $0.typingPreferencesOverride = (defaults, [language.rawValue], region)
  }
  let feedback = CountingKeyFeedback()
  keyboard.keyFeedback = feedback
  keyboard.viewWillAppear(false)
  keyboard.uiTestSyncGeometry()
  return (keyboard, proxy, feedback)
}

@MainActor
private func checkTypingHelp(_ checks: inout TouchChecks) {
  TestEnvironment.reset()
  defer {
    TestEnvironment.reset()
    KeyboardViewController.typingResourcesOverride = nil
  }

  // The engine loads as the keyboard appears, not on the first key.
  do {
    let defaults = KeyboardTypingTestDefaults()
    TypingSettings.store(language: .english, in: defaults)
    KeyboardViewController.typingResourcesOverride = typingResources
    let proxy = TestTextProxy()
    proxy.documentContextBeforeInput = ""
    TestEnvironment.proxy = proxy
    let keyboard = KeyboardViewController.makeLaidOutKeyboard(width: 402) {
      $0.typingPreferencesOverride = (defaults, ["en"], nil)
    }
    keyboard.viewWillAppear(false)
    let loadedEarly = keyboard.uiTestEngineLoaded
    keyboard.viewDidAppear(false)
    checks.check("the typing engine is ready when the keyboard appears", !loadedEarly && keyboard.uiTestEngineLoaded)
    checks.check("and nothing is typed or suggested by loading it", proxy.inserted.isEmpty)
  }

  // A host can resize the keyboard after the typing engine has cached the key centres.
  do {
    let (keyboard, _, _) = makeTypingKeyboard()
    keyboard.view.frame.size.height = 259
    keyboard.view.layoutIfNeeded()
    let homeKey = keyboard.uiTestKey("a")!
    let topKey = keyboard.uiTestKey("q")!
    let homeY = homeKey.convert(homeKey.bounds, to: keyboard.touchTestRows).midY
    let topY = topKey.convert(topKey.bounds, to: keyboard.touchTestRows).midY
    let face = homeKey.convert(homeKey.bounds, to: keyboard.view)
    let hit = keyboard.view.hitTest(CGPoint(x: face.midX, y: face.midY), with: nil)
    let geometry = keyboard.uiTestTypingGeometry
    let engineY = geometry?.centres["a"]?.y ?? -1
    let rowPitch = geometry?.rowPitch ?? 0
    checks.check(
      "typing engine follows the compressed rows (centre \(engineY) vs \(homeY), pitch \(rowPitch) vs \(homeY - topY))",
      hit === homeKey && abs(engineY - homeY) < 0.01 && abs(rowPitch - (homeY - topY)) <= 1
    )
    keyboard.view.frame.size.height = keyboard.uiTestContentHeight
    keyboard.view.layoutIfNeeded()
    keyboard.touchTestTapLetter(0)
    let restoredY = homeKey.convert(homeKey.bounds, to: keyboard.touchTestRows).midY
    checks.check("typing after the host restores the height uses the restored key centres",
                 keyboard.uiTestTypingGeometry?.centres["a"]?.y == restoredY)
  }

  // Chinese: pinyin is shown as marked text, candidates fill the bar, the space bar takes
  // the best one.
  do {
    let (keyboard, proxy, _) = makeTypingKeyboard(language: .chinese)
    checks.check("Chinese doesn't start with shift on", !keyboard.touchTestShift)
    keyboard.uiTestType("nihao")
    checks.check("pinyin shows as marked text (got \(proxy.markedText))", proxy.markedText.replacingOccurrences(of: " ", with: "") == "nihao" && proxy.inserted.isEmpty)
    checks.check("the bar offers what it may stand for (got \(keyboard.uiTestPinyinCandidates.prefix(5)))", keyboard.uiTestPinyinCandidates.first == "你好" && keyboard.uiTestPinyinCandidates.contains("你"))
    keyboard.uiTestType(" ")
    checks.check("space takes the best candidate (got \(proxy.documentContextBeforeInput ?? "nil"))", proxy.documentContextBeforeInput == "你好" && proxy.markedText.isEmpty)
    checks.check("then the bar predicts what comes next", !keyboard.uiTestPinyinCandidates.isEmpty)
    keyboard.uiTestType("wo")
    keyboard.touchTestTapDelete()
    checks.check("backspace takes a letter of the reading", proxy.markedText == "w" && proxy.documentContextBeforeInput == "你好w")
    keyboard.touchTestTapDelete()
    checks.check("and the last one leaves the text alone", proxy.markedText.isEmpty && proxy.documentContextBeforeInput == "你好")
    keyboard.touchTestTapDelete()
    checks.check("with nothing typed, backspace deletes a character", proxy.documentContextBeforeInput == "你")
    keyboard.uiTestType("haoma")
    checks.check("picking a part keeps the rest", keyboard.uiTestPickPinyinCandidate("好") && proxy.markedText == "ma" && proxy.documentContextBeforeInput == "你好ma")
    keyboard.uiTestType("?")
    checks.check("punctuation takes the reading and comes out Chinese (got \(proxy.documentContextBeforeInput ?? "nil"))", proxy.documentContextBeforeInput == "你好吗？")
    keyboard.uiTestType("ok")
    keyboard.uiTestTapReturn()
    checks.check("return keeps the letters as typed", proxy.documentContextBeforeInput == "你好吗？ok" && proxy.markedText.isEmpty)
    keyboard.uiTestType("  ")
    checks.check("two spaces stay two spaces", proxy.documentContextBeforeInput == "你好吗？ok  ")
  }
  // A password or ASCII-only field gets the letters, not Chinese; search/autocorrect-off fields still compose.
  do {
    let (keyboard, proxy, _) = makeTypingKeyboard(language: .chinese) { $0.isSecureTextEntry = true; $0.autocapitalizationType = .none }
    keyboard.uiTestType("ni ")
    checks.check("no pinyin in a password field (got \(proxy.documentContextBeforeInput ?? "nil"))", proxy.documentContextBeforeInput == "ni " && proxy.markedText.isEmpty)
  }
  do {
    let (keyboard, proxy, _) = makeTypingKeyboard(language: .chinese) { $0.keyboardType = .asciiCapable; $0.autocapitalizationType = .none }
    keyboard.uiTestType("ni ")
    checks.check("no pinyin in an ASCII-capable field", proxy.documentContextBeforeInput == "ni " && proxy.markedText.isEmpty)
  }
  do {
    let (keyboard, proxy, _) = makeTypingKeyboard(language: .chinese) {
      $0.autocorrectionType = .no
      $0.spellCheckingType = .no
    }
    keyboard.uiTestType("nihao ")
    checks.check("Chinese still composes when autocorrection and spell checking are off",
                 proxy.documentContextBeforeInput == "你好" && proxy.markedText.isEmpty)
  }
  // Async / non-reporting host: word 2 must keep composing Chinese without flipping Shift ON.
  do {
    let (keyboard, proxy, _) = makeTypingKeyboard(language: .chinese) {
      $0.tracksText = false
      $0.autocapitalizationType = .sentences
    }
    keyboard.uiTestType("ni ")
    checks.check("async host keeps Shift off after first Chinese word", !keyboard.touchTestShift)
    keyboard.uiTestType("hao")
    checks.check("async host keeps composing Chinese on word 2 (got \(proxy.markedText))",
                 proxy.markedText == "hao" && keyboard.uiTestPinyinCandidates.contains("好"))
  }
  // Candidate bar scroll view must cancel UIButton touches so horizontal scrolling works on iOS.
  do {
    let (keyboard, _, _) = makeTypingKeyboard(language: .chinese)
    checks.check("candidate bar scroll view cancels UIButton touches for horizontal scrolling",
                 keyboard.uiTestCandidateScrollCancelsButtons)
  }
  // Turning off Word suggestions still shows candidates while composing (both strip and row styles).
  for style in [SuggestionBarStyle.strip, .row] {
    let (keyboard, _, _) = makeTypingKeyboard(language: .chinese, barStyle: style, suggestions: false)
    keyboard.uiTestType("shi")
    checks.check("suggestions off (\(style.rawValue)): candidate bar still shows while composing",
                 keyboard.uiTestCandidateBarShown && keyboard.uiTestPinyinCandidates.contains("是"))
    keyboard.uiTestType(" ")
    checks.check("suggestions off (\(style.rawValue)): idle predictions stay hidden after commit",
                 keyboard.uiTestPinyinCandidates.isEmpty)
  }
  // Language switches sync Shift state in both directions (en → zh and zh → en).
  do {
    let (keyboard, _, _) = makeTypingKeyboard(language: .english)
    checks.check("English starts with Shift on", keyboard.touchTestShift)
    if let defaults = keyboard.typingPreferencesOverride?.defaults {
      TypingSettings.store(language: .chinese, in: defaults)
      keyboard.viewWillAppear(false)
      checks.check("switching English → Chinese turns Shift off", !keyboard.touchTestShift)
      TypingSettings.store(language: .english, in: defaults)
      keyboard.viewWillAppear(false)
      checks.check("switching Chinese → English turns Shift back on", keyboard.touchTestShift)
    } else {
      checks.check("typingPreferencesOverride provides defaults", false)
    }
  }
  // .allCharacters must not turn Shift on after the first pinyin letter.
  do {
    let (keyboard, proxy, _) = makeTypingKeyboard(language: .chinese) { $0.autocapitalizationType = .allCharacters }
    keyboard.uiTestType("nihao")
    checks.check(".allCharacters stays lowercase across pinyin letters (got \(proxy.markedText))",
                 !keyboard.touchTestShift && proxy.markedText.replacingOccurrences(of: " ", with: "") == "nihao")
  }
  // Chinese extras: ü accent → v, .webSearch "." stays ASCII, Return enabled while composing,
  // repeat delete doesn't wipe clause, trackpad commits & resyncs, autocorrect toggle controls slips,
  // swipe + homophone replacement, rapid field switch & disappear clear candidates.
  do {
    let (keyboard, proxy, _) = makeTypingKeyboard(language: .chinese)
    keyboard.uiTestType("l")
    keyboard.uiTestTypeAccent("ü")
    keyboard.uiTestPump()
    checks.check("long-press u → ü joins pinyin as v (got \(proxy.markedText))",
                 proxy.markedText == "lv" && keyboard.uiTestPinyinCandidates.contains("绿"))
    keyboard.uiTestType(" ")
    // Replacing selected text keeps candidates visible even while selectedText lags.
    proxy.selectedText = "old"
    keyboard.uiTestType("wo")
    checks.check("composing over lagging selection still shows candidates",
                 keyboard.uiTestPinyinCandidates.contains("我"))
    proxy.selectedText = nil
    // Return stays enabled while composing even if host reports hasText = false.
    proxy.enablesReturnKeyAutomatically = true
    proxy.hasText = false
    checks.check("return stays enabled while composing pinyin", !keyboard.uiTestReturnDisabled)
    proxy.hasText = true
    // Trackpad commits composition cleanly before moving cursor.
    keyboard.uiTestTrackpad { $0.began(at: .zero, time: 0) }
    keyboard.uiTestTrackpad { $0.holdTimerFired(time: TrackpadGesture.holdThreshold) }
    checks.check("trackpad .began commits active pinyin composition", proxy.markedText.isEmpty && (proxy.documentContextBeforeInput?.hasSuffix("我") == true))
    keyboard.uiTestTrackpad { $0.ended(at: .zero, time: TrackpadGesture.holdThreshold + 0.2) }
    // Repeat backspace past 18 ticks deletes character-by-character, not an entire Chinese clause.
    proxy.documentContextBeforeInput = "今天天气很好我们一起去公园散步然后吃晚饭吧开心极了真的"
    keyboard.uiTestPerformRepeatingDelete(times: 20)
    checks.check("repeat backspace in Chinese deletes one character per tick past 18 (left \(proxy.documentContextBeforeInput?.count ?? -1))",
                 proxy.documentContextBeforeInput?.count == 7)
    // Autocorrect toggle wires to PinyinDecoder.allowsSlips.
    keyboard.uiTestSetAutocorrect(false)
    keyboard.uiTestType("nihso")
    checks.check("turning off Autocorrect disables pinyin slip repair", keyboard.uiTestPinyinCandidates.first != "你好")
    keyboard.uiTestSetAutocorrect(true)
    keyboard.viewWillDisappear(false)
    checks.check("viewWillDisappear cancels composition and clears candidate bar",
                 proxy.markedText.isEmpty && keyboard.uiTestPinyinCandidates.isEmpty)
  }
  do {
    let (keyboard, proxy, _) = makeTypingKeyboard(language: .chinese)
    keyboard.uiTestType("ni")
    // Rapid field switch within 0.4s clears old candidates immediately.
    proxy.documentIdentifier = UUID()
    proxy.documentContextBeforeInput = ""
    keyboard.textDidChange(nil)
    checks.check("rapid field switch clears stale pinyin candidates", keyboard.uiTestPinyinCandidates.isEmpty)
    // Chinese swipe inserts a word and offers homophone alternatives.
    keyboard.uiTestSwipePinyin("shijian")
    let firstSwiped = proxy.documentContextBeforeInput ?? ""
    checks.check("Chinese swipe inserts a Chinese word", !firstSwiped.isEmpty && PinyinSession.isChinese(firstSwiped.first!))
    if let alt = keyboard.uiTestPinyinCandidates.first(where: { $0 != firstSwiped && $0.count == firstSwiped.count }) {
      checks.check("picking swipe alternative replaces the swiped word",
                   keyboard.uiTestPickPinyinCandidate(alt) && proxy.documentContextBeforeInput == alt)
    }
  }
  do {
    let (keyboard, proxy, _) = makeTypingKeyboard(language: .chinese) { $0.keyboardType = .webSearch }
    keyboard.uiTestType("baidu")
    checks.check(".webSearch dot shortcut stays ASCII '.'",
                 keyboard.uiTestTapShortcut(".") && proxy.documentContextBeforeInput?.hasSuffix(".") == true)
  }

  // Autocorrect at a word boundary, and backspace taking it back.
  do {
    let (keyboard, proxy, _) = makeTypingKeyboard()
    keyboard.uiTestType("Teh ")
    checks.check("autocorrect: Teh → The", proxy.documentContextBeforeInput == "The ")
    keyboard.touchTestTapDelete()
    checks.check("backspace undoes the correction (got \(proxy.documentContextBeforeInput ?? "nil"))", proxy.documentContextBeforeInput == "Teh ")
    keyboard.uiTestType("teh ")
    checks.check("an undone correction isn't made again", proxy.documentContextBeforeInput == "Teh teh ")
  }

  // Missed-space split: Backspace deletes the trailing space instead of removing the space
  // between the two words. Repeat & word-chunk delete keep `lastKeystrokeAt` fresh so lagging
  // host `textDidChange` callbacks never rewind `session.tail`.
  do {
    let (keyboard, proxy, _) = makeTypingKeyboard()
    keyboard.uiTestType("I need withthis ")
    checks.check("missed-space split inserts space", proxy.documentContextBeforeInput == "I need with this ")
    keyboard.touchTestPressDelete()
    keyboard.touchTestTapDelete()
    checks.check(
      "backspace after missed-space split keeps the space between words (got \(proxy.documentContextBeforeInput ?? "nil"))",
      proxy.documentContextBeforeInput == "I need with this"
    )
    // Backdate lastKeystrokeAt past fieldReportSettleDelay (0.40s), run a repeat tick, then fire
    // a lagging host textDidChange: session.tail must stay live (not rewound to stale host text).
    keyboard.uiTestBackdateLastKeystroke(by: 0.5)
    _ = keyboard.touchTestRunRepeatDeleteTick(atCount: 1) // deletes 's' -> "I need with thi"
    proxy.documentContextBeforeInput = "I need with thisextra"
    keyboard.touchTestTextDidChange()
    checks.check(
      "repeat delete stamps lastKeystrokeAt so lagging textDidChange does not rewind tail (\(keyboard.uiTestSessionTail ?? "nil"))",
      keyboard.uiTestSessionTail == "I need with thi"
    )
    let deletesBefore = proxy.deletes
    keyboard.touchTestDeleteWordChunk()
    // Should delete only "thi" (3 chars from live session tail), not "thisextra" (9 chars).
    checks.check(
      "word-chunk delete uses live session buffer over lagging host context (delta=\(proxy.deletes - deletesBefore), tail=\(keyboard.uiTestSessionTail ?? "nil"))",
      proxy.deletes == deletesBefore + 3 && keyboard.uiTestSessionTail == "I need with "
    )
    // When a short field drains to empty, lagging host text must not cause extra chunk deletes.
    let (shortBoard, shortProxy, _) = makeTypingKeyboard()
    shortBoard.uiTestType("Hi")
    shortBoard.touchTestDeleteWordChunk()
    shortProxy.documentContextBeforeInput = "Hi" // lagging host still reports old text
    let beforeEmptyChunk = shortProxy.deletes
    shortBoard.touchTestDeleteWordChunk()
    checks.check(
      "short field emptied to '' does not over-delete from lagging proxy (delta=\(shortProxy.deletes - beforeEmptyChunk))",
      shortBoard.uiTestSessionTail == "" && shortProxy.deletes == beforeEmptyChunk + 1
    )

    // Multi-paragraph field: resync starting with "\n" marks tailTruncated so draining the
    // current paragraph falls back to the proxy's previous paragraph.
    let (multiBoard, multiProxy, _) = makeTypingKeyboard()
    multiProxy.documentContextBeforeInput = "\nHi"
    multiBoard.uiTestBackdateLastKeystroke(by: 0.5)
    multiBoard.touchTestTextDidChange()
    multiBoard.touchTestTapDelete()
    multiBoard.touchTestTapDelete()
    multiBoard.touchTestTapDelete()
    multiProxy.documentContextBeforeInput = "Prior word"
    let deletesBeforeFallback = multiProxy.deletes
    multiBoard.touchTestDeleteWordChunk()
    checks.check(
      "multi-paragraph drained tail falls back to host proxy for word-chunk delete (delta=\(multiProxy.deletes - deletesBeforeFallback))",
      multiProxy.deletes == deletesBeforeFallback + 4
    )
    multiBoard.viewWillDisappear(false)
    shortBoard.viewWillDisappear(false)
    keyboard.viewWillDisappear(false)
  }

  // Chat Send clear, lagging delete-to-empty, lagging host reactivation, deferred settle,
  // live-session punctuation/quotes, trackpad paragraph boundary, and off-screen teardown.
  do {
    // 1. Chat Send clears the field immediately (0ms) for an already-reporting host without waiting 0.40s.
    let (chatBoard, chatProxy, _) = makeTypingKeyboard()
    chatBoard.uiTestType("Hello")
    let shiftAfterType = chatBoard.touchTestShift
    chatProxy.documentContextBeforeInput = ""
    chatProxy.hasText = false
    chatBoard.touchTestTextDidChange()
    let shiftImmediatelyAfterSend = chatBoard.touchTestShift
    let tailImmediatelyAfterSend = chatBoard.uiTestSessionTail
    // Tap letter keys directly (without uiTestType overriding Shift) to verify auto-Shift applies.
    _ = chatBoard.uiTestTapLetterKey("o")
    _ = chatBoard.uiTestTapLetterKey("k")
    checks.check(
      "chat send clearing field immediately resets tail and restores Shift (before=\(shiftAfterType), immediateShift=\(shiftImmediatelyAfterSend), immediateTail=\(tailImmediatelyAfterSend ?? "nil"), next=\(chatProxy.documentContextBeforeInput ?? "nil"))",
      !shiftAfterType && shiftImmediatelyAfterSend && tailImmediatelyAfterSend == "" && chatProxy.documentContextBeforeInput == "Ok"
    )
    chatBoard.viewWillDisappear(false)

    // 2. Lagging empty report right after keyboard deleted to empty and retyped must NOT rewind tail.
    let (delBoard, delProxy, _) = makeTypingKeyboard()
    delBoard.uiTestType("a")
    delBoard.touchTestTapDelete() // deletes to "" -> stamps lastDeletedToEmptyAt
    delBoard.touchTestTapLetter(15) // types "H"
    delProxy.documentContextBeforeInput = ""
    delProxy.hasText = false
    delBoard.touchTestTextDidChange()
    checks.check(
      "lagging empty textDidChange after delete-to-empty + retype does not rewind tail (\(delBoard.uiTestSessionTail ?? "nil"), shift=\(delBoard.touchTestShift))",
      delBoard.uiTestSessionTail == "H" && !delBoard.touchTestShift
    )
    delBoard.viewWillDisappear(false)

    // 3. Lagging host on a fresh empty field: policy temporarily flips to .none after first letter,
    //    then reactivates within 0.40s on first textDidChange -> must resync immediately so Shift stays OFF.
    let (lagBoard, lagProxy, _) = makeTypingKeyboard { proxy in
      proxy.tracksText = false
      proxy.hasText = false
      proxy.documentContextBeforeInput = nil
      proxy.documentContextAfterInput = nil
    }
    lagBoard.touchTestTapLetter(15) // inserts "H", lagging host still nil -> policy becomes .none
    let policyAfterLag = lagBoard.uiTestFieldPolicy
    lagProxy.hasText = true
    lagProxy.documentContextBeforeInput = "H"
    lagBoard.touchTestTextDidChange() // within 0.40s -> reactivated from .none
    checks.check(
      "lagging host reactivation from .none resyncs immediately and keeps Shift OFF (policy=\(String(describing: policyAfterLag)), tail=\(lagBoard.uiTestSessionTail ?? "nil"), shift=\(lagBoard.touchTestShift))",
      policyAfterLag == TypingFieldPolicy.none && lagBoard.uiTestSessionTail == "H" && !lagBoard.touchTestShift
    )
    lagBoard.viewWillDisappear(false)

    // 3b. Early lagging host with nil documentIdentifier must NOT treat nil == nil as clearedByHost.
    let (nilIdBoard, _, _) = makeTypingKeyboard { proxy in
      proxy.hidesDocumentIdentifier = true
      proxy.tracksText = false
      proxy.hasText = false
      proxy.documentContextBeforeInput = nil
      proxy.documentContextAfterInput = nil
    }
    nilIdBoard.touchTestTapLetter(15) // inserts "H" while host still reports nil/empty
    nilIdBoard.touchTestTextDidChange() // lagging empty textDidChange with nil documentIdentifier
    checks.check(
      "nil documentIdentifier lagging empty textDidChange does not trigger clearedByHost (\(nilIdBoard.uiTestSessionTail ?? "nil"), shift=\(nilIdBoard.touchTestShift))",
      nilIdBoard.uiTestSessionTail == "H" && !nilIdBoard.touchTestShift
    )
    nilIdBoard.viewWillDisappear(false)

    // 4. Deferred fieldSyncTimer restores Shift when host edits text to sentence end within 0.40s.
    let (deferBoard, deferProxy, _) = makeTypingKeyboard()
    deferBoard.uiTestType("Hello")
    deferProxy.documentContextBeforeInput = "Hello. "
    deferBoard.touchTestTextDidChange()
    let shiftBeforeSettle = deferBoard.touchTestShift
    let deadline = Date().addingTimeInterval(0.9)
    while !deferBoard.touchTestShift && Date() < deadline {
      RunLoop.main.run(until: Date().addingTimeInterval(0.05))
    }
    checks.check(
      "deferred fieldSyncTimer restores Shift once settle window elapses (before=\(shiftBeforeSettle), after=\(deferBoard.touchTestShift), tail=\(deferBoard.uiTestSessionTail ?? "nil"))",
      !shiftBeforeSettle && deferBoard.touchTestShift && deferBoard.uiTestSessionTail == "Hello. "
    )
    deferBoard.viewWillDisappear(false)

    // 5. Double-space period and smart quotes read live session.tail even when host proxy lags.
    let (liveBoard, liveProxy, _) = makeTypingKeyboard()
    liveBoard.uiTestType("Hello ")
    liveProxy.documentContextBeforeInput = "Hello" // lagging proxy missing the trailing space
    let openingQuote = liveBoard.touchTestQuote("\"")
    liveBoard.uiTestType(" ")
    checks.check(
      "smart quotes and double-space period use live session buffer over lagging proxy (quote=\(openingQuote ?? "nil"), tail=\(liveBoard.uiTestSessionTail ?? "nil"))",
      openingQuote == "\u{201C}" && liveBoard.uiTestSessionTail == "Hello. "
    )
    liveBoard.viewWillDisappear(false)

    // 6. Trackpad crossing a paragraph boundary resyncs from proxy on end, and dragging to the
    //    start of paragraph 2 preserves tailTruncated.
    let (tpBoard, tpProxy, _) = makeTypingKeyboard()
    tpBoard.uiTestType("Hi")
    let tpStart = CGPoint(x: 200, y: 250)
    tpBoard.uiTestTrackpad { $0.began(at: tpStart, time: 0) }
    tpBoard.uiTestTrackpad { $0.holdTimerFired(time: TrackpadGesture.holdThreshold) }
    tpBoard.uiTestTrackpad { $0.moved(to: CGPoint(x: 200 - 27, y: 250), time: TrackpadGesture.holdThreshold + 0.1) }
    tpBoard.uiTestTrackpad { $0.moved(to: CGPoint(x: 200 - 45, y: 250), time: TrackpadGesture.holdThreshold + 0.2) }
    tpProxy.documentContextBeforeInput = "Previous paragraph"
    tpBoard.uiTestTrackpad { $0.ended(at: CGPoint(x: 155, y: 250), time: TrackpadGesture.holdThreshold + 0.3) }
    checks.check(
      "trackpad crossing paragraph boundary resyncs session tail on end (\(tpBoard.uiTestSessionTail ?? "nil"))",
      tpBoard.uiTestSessionTail == "Previous paragraph"
    )
    tpProxy.documentContextBeforeInput = "\nHi"
    tpBoard.uiTestBackdateLastKeystroke(by: 0.5)
    tpBoard.touchTestTextDidChange()
    tpBoard.uiTestTrackpad { $0.began(at: tpStart, time: 1) }
    tpBoard.uiTestTrackpad { $0.holdTimerFired(time: 1 + TrackpadGesture.holdThreshold) }
    tpBoard.uiTestTrackpad { $0.moved(to: CGPoint(x: 200 - 27, y: 250), time: 1 + TrackpadGesture.holdThreshold + 0.1) }
    tpBoard.uiTestTrackpad { $0.ended(at: CGPoint(x: 173, y: 250), time: 1 + TrackpadGesture.holdThreshold + 0.2) }
    checks.check(
      "trackpad dragging to paragraph-2 start preserves tailTruncated (tail=\(tpBoard.uiTestSessionTail ?? "nil"), truncated=\(tpBoard.uiTestSessionTailTruncated))",
      tpBoard.uiTestSessionTail == "" && tpBoard.uiTestSessionTailTruncated
    )
    tpBoard.viewWillDisappear(false)

    // 7. Off-screen viewWillDisappear with loaded typing engine and active trackpad does not
    //    resurrect suggestionRestTimer on the next run-loop turn.
    let (disappearBoard, _, _) = makeTypingKeyboard()
    disappearBoard.uiTestType("Hello ")
    let hadSuggestionTimer = disappearBoard.touchTestHasSuggestionRestTimer
    disappearBoard.touchTestStartPendingSpaceWithTimer()
    let hadTrackpadTimer = disappearBoard.touchTestHasTrackpadTimer
    disappearBoard.uiTestTrackpad { $0.holdTimerFired(time: TrackpadGesture.holdThreshold) }
    disappearBoard.viewWillDisappear(false)
    disappearBoard.uiTestPump()
    checks.check(
      "viewWillDisappear with loaded engine cancels trackpad and does not resurrect suggestionRestTimer (beforeSug=\(hadSuggestionTimer), beforeTp=\(hadTrackpadTimer))",
      hadSuggestionTimer && hadTrackpadTimer && !disappearBoard.touchTestHasTrackpadTimer
        && !disappearBoard.touchTestIsTrackpadTracking && !disappearBoard.touchTestHasSuggestionRestTimer
    )
  }

  // "Other" language: the keyboard has no word list for it, so it leaves the text alone.
  do {
    let defaults = KeyboardTypingTestDefaults()
    TypingSettings.storeOtherLanguage(in: defaults)
    KeyboardViewController.typingResourcesOverride = typingResources
    let proxy = TestTextProxy()
    proxy.tracksText = true
    proxy.documentContextBeforeInput = ""
    TestEnvironment.proxy = proxy
    let keyboard = KeyboardViewController.makeLaidOutKeyboard(width: 402) {
      $0.typingPreferencesOverride = (defaults, ["en"], nil)
    }
    keyboard.viewWillAppear(false)
    keyboard.uiTestType("Teh lekker")
    checks.check(
      "other language: nothing is corrected (got \(proxy.documentContextBeforeInput ?? "nil"))",
      proxy.documentContextBeforeInput == "Teh lekker"
    )
    checks.check(
      "other language: no suggestions, pill stays put",
      keyboard.uiTestSuggestions.isEmpty && !keyboard.uiTestStripShowsSuggestions
    )
  }
  do {
    let defaults = UserDefaults(suiteName: "keyboard-other-language-test")!
    defer { defaults.removePersistentDomain(forName: "keyboard-other-language-test") }
    TypingSettings.storeOtherLanguage(in: defaults)
    checks.check("other language: stored value turns typing help off", !TypingSettings(defaults: defaults).typingHelpEnabled)
    checks.check(
      "unset on a device with no language the keyboard has a word list for: no typing help",
      !TypingSettings(defaults: nil, preferredLanguages: ["it-IT"]).typingHelpEnabled
        && !TypingSettings(defaults: nil, preferredLanguages: ["it-CH", "pt-PT"]).typingHelpEnabled
    )
    let frenchDevice = TypingSettings(defaults: nil, preferredLanguages: ["fr-FR", "en-US"])
    checks.check(
      "unset on a French device: French with typing help, on AZERTY",
      frenchDevice.typingHelpEnabled && frenchDevice.language == .french && frenchDevice.layout == .azerty
    )
    checks.check(
      "French is typed on QWERTY in Canada and QWERTZ in Switzerland",
      TypingSettings(defaults: nil, preferredLanguages: ["fr-CA"]).layout == .qwerty
        && TypingSettings(defaults: nil, preferredLanguages: ["fr-CH", "it-CH"]).layout == .qwertz
    )
    let spanishDevice = TypingSettings(defaults: nil, preferredLanguages: ["es-MX", "en-US"])
    checks.check(
      "unset on a Spanish device: Spanish with typing help, on QWERTY",
      spanishDevice.typingHelpEnabled && spanishDevice.language == .spanish && spanishDevice.layout == .qwerty
    )
    checks.check(
      "unset on a device that lists a language with a word list anywhere: typing help",
      TypingSettings(defaults: nil, preferredLanguages: ["en-ZA", "af-ZA"]).typingHelpEnabled
        && TypingSettings(defaults: nil, preferredLanguages: ["af-ZA", "en-ZA"]).typingHelpEnabled
        && TypingSettings(defaults: nil, preferredLanguages: ["it-IT", "de-DE"]).typingHelpEnabled
        && TypingSettings(defaults: nil, preferredLanguages: ["it-IT", "es-ES"]).typingHelpEnabled
        && TypingSettings(defaults: nil, preferredLanguages: ["it-IT", "fr-FR"]).typingHelpEnabled
    )
    let emptyDefaults = UserDefaults(suiteName: "keyboard-other-language-test-empty")!
    defer { emptyDefaults.removePersistentDomain(forName: "keyboard-other-language-test-empty") }
    TypingSettings.store(language: .english, in: emptyDefaults)
    let chosenOverUnsupported = TypingSettings(defaults: emptyDefaults, preferredLanguages: ["it-IT"])
    let chosenOverFrench = TypingSettings(defaults: emptyDefaults, preferredLanguages: ["fr-FR"])
    checks.check(
      "a chosen language wins over an unsupported or French-first device",
      chosenOverUnsupported.typingHelpEnabled && chosenOverUnsupported.language == .english
        && chosenOverFrench.typingHelpEnabled && chosenOverFrench.language == .english
    )
    TypingSettings.store(language: .german, in: defaults)
    let german = TypingSettings(defaults: defaults)
    checks.check("picking a language turns typing help back on", german.typingHelpEnabled && german.language == .german)
  }

  do {
    let (keyboard, proxy, _) = makeTypingKeyboard()
    keyboard.uiTestType("Teh")
    proxy.selectedText = " world"
    keyboard.uiTestType(" ")
    checks.check("space over a selection preserves preceding text", proxy.deletes == 0 && proxy.inserted.last == " ")
  }
  do {
    let (keyboard, proxy, _) = makeTypingKeyboard()
    keyboard.uiTestType("Teh ")
    let before = proxy.deletes
    proxy.selectedText = "next"
    keyboard.touchTestTapDelete()
    checks.check("backspace over a selection only removes that selection", proxy.deletes == before + 1)
  }
  do {
    let (keyboard, proxy, _) = makeTypingKeyboard()
    keyboard.uiTestType("Teh")
    proxy.documentIdentifier = UUID()
    proxy.documentContextBeforeInput = ""
    proxy.autocorrectionType = .no
    keyboard.uiTestChangeFieldDuringTyping()
    checks.check("privacy policy changes before the next key", keyboard.uiTestFieldPolicy == TypingFieldPolicy.none)
    keyboard.uiTestType("Teh ")
    checks.check("a new field immediately gets its own policy and context", proxy.documentContextBeforeInput == "Teh " && keyboard.uiTestSuggestions.isEmpty)
  }
  do {
    let (keyboard, proxy, _) = makeTypingKeyboard { proxy in
      proxy.hasText = true
      proxy.tracksText = false
      proxy.documentContextBeforeInput = nil
      proxy.documentContextAfterInput = nil
    }
    keyboard.uiTestType("Teh ")
    checks.check("a host that withholds its text gets plain typing", proxy.deletes == 0 && keyboard.uiTestSuggestions.isEmpty)
  }
  do {
    let (keyboard, _, _) = makeTypingKeyboard { proxy in
      proxy.tracksText = false
      proxy.documentContextBeforeInput = nil
      proxy.documentContextAfterInput = nil
    }
    keyboard.uiTestType("Zqx")
    checks.check("a silent host cannot offer its typed word for learning", keyboard.uiTestSuggestions.isEmpty)
  }

  // The pronoun, through the keys: mid-sentence, after a lower-case start, and typed again
  // after deleting it.
  do {
    let (keyboard, proxy, _) = makeTypingKeyboard()
    keyboard.uiTestType("Now i think i can ")
    checks.check("i mid-sentence becomes I (got \(proxy.documentContextBeforeInput ?? "nil"))", proxy.documentContextBeforeInput == "Now I think I can ")
    let (lower, lowerProxy, _) = makeTypingKeyboard { $0.autocapitalizationType = .none }
    lower.uiTestType("now i think ")
    checks.check("i becomes I in a field that doesn't capitalise (got \(lowerProxy.documentContextBeforeInput ?? "nil"))", lowerProxy.documentContextBeforeInput == "now I think ")
    let (again, againProxy, _) = makeTypingKeyboard()
    again.uiTestType("Now i ")
    // One backspace takes the capital back this once; it must not turn the correction off.
    again.touchTestTapDelete()
    checks.check("backspace after I undoes it once (got \(againProxy.documentContextBeforeInput ?? "nil"))", againProxy.documentContextBeforeInput == "Now i ")
    again.touchTestTapDelete()
    again.touchTestTapDelete()
    again.uiTestType("i am and i go ")
    checks.check("i is still capitalised afterwards (got \(againProxy.documentContextBeforeInput ?? "nil"))", againProxy.documentContextBeforeInput == "Now I am and I go ")
  }

  // The suggestion bar, strip style: the pill gives way to three slots and a mic button.
  do {
    let (keyboard, proxy, _) = makeTypingKeyboard()
    let restPill = keyboard.uiTestPillFrame
    checks.check("strip at rest: no suggestions showing", !keyboard.uiTestStripShowsSuggestions)
    keyboard.uiTestType("Hel")
    keyboard.view.layoutIfNeeded()
    checks.check("typing shows suggestions", keyboard.uiTestStripShowsSuggestions && !keyboard.uiTestSuggestions.isEmpty)
    let pill = keyboard.uiTestPillFrame
    checks.check("dictation stays a 44pt-wide target beside the suggestions ", abs(pill.width - 44) < 0.5 && pill.width < restPill.width)
    checks.check(
      "dictation pill trailing edge stays stationary when suggestions appear (rest=\(restPill.maxX), compact=\(pill.maxX))",
      abs(pill.maxX - restPill.maxX) < 0.5
    )
    let bar = keyboard.uiTestBarFrame
    checks.check(
      "suggestions sit between the options button and the mic button",
      bar.minX >= keyboard.uiTestOptionsFrame.maxX && bar.maxX <= pill.minX
    )
    if let excluded = keyboard.touchTestExcludedRegion {
      let excludedInRoot = keyboard.touchTestRows.convert(excluded, to: keyboard.view)
      checks.check(
        "compact pill excludedRegion tracks trailing pill frame",
        abs(excludedInRoot.minX - pill.minX) < 0.5 && abs(excludedInRoot.maxX - pill.maxX) < 0.5
      )
    } else {
      checks.check("compact pill sets excludedRegion on keyboardRowsStack", false)
    }
    // The pill's target reaches 4pt below the strip: 44pt tall.
    let below = CGPoint(x: pill.midX, y: pill.maxY + 3)
    let hit = keyboard.view.hitTest(below, with: nil)
    checks.check("the mic button's target is 44pt tall", hit != nil && !(hit is KeyButton) && hit !== keyboard.view)
    checks.check("the word as typed is offered first, in quotes' slot", keyboard.uiTestSuggestions.first?.kind == .typed)
    if let index = keyboard.uiTestSuggestions.firstIndex(where: { $0.kind == .word }) {
      let word = keyboard.uiTestSuggestions[index].text
      keyboard.uiTestPick(index)
      checks.check("picking a suggestion replaces the word", proxy.documentContextBeforeInput == word + " ")
    } else {
      checks.check("Hel offers a word (got \(keyboard.uiTestSuggestions.map(\.text)))", false)
    }
    let (emojiKeyboard, emojiProxy, _) = makeTypingKeyboard()
    emojiKeyboard.uiTestType("Pizza")
    checks.check(
      "a word with an emoji offers it (\(emojiKeyboard.uiTestSuggestions.map(\.text)))",
      emojiKeyboard.uiTestSuggestions.contains { $0.kind == .emoji && $0.text == "🍕" }
    )
    // Picking an emoji suggestion while Space is pending commits the space first ("Pizza 🍕").
    if let emojiIdx = emojiKeyboard.uiTestSuggestions.firstIndex(where: { $0.kind == .emoji && $0.text == "🍕" }) {
      emojiKeyboard.touchTestStartPendingSpaceWithTimer()
      emojiKeyboard.uiTestPick(emojiIdx)
      checks.check(
        "picking emoji suggestion mid-word with pending space keeps word and space (\(emojiProxy.documentContextBeforeInput ?? "nil"))",
        emojiProxy.documentContextBeforeInput == "Pizza 🍕" && !emojiKeyboard.touchTestHasTrackpadTimer
      )
    }
    // Next-word emoji pick when composing is already empty ("Pizza ") with pending Space must NOT
    // trigger double-space period ("Pizza. 🍕").
    let (nextEmojiBoard, nextEmojiProxy, _) = makeTypingKeyboard()
    nextEmojiBoard.uiTestType("Pizza ")
    nextEmojiBoard.touchTestStartPendingSpaceWithTimer()
    nextEmojiBoard.uiTestPickSuggestion(Suggestion(text: "🍕", kind: .emoji))
    checks.check(
      "picking next-word emoji with pending space does not trigger double-space period (\(nextEmojiProxy.documentContextBeforeInput ?? "nil"))",
      nextEmojiProxy.documentContextBeforeInput == "Pizza 🍕" && !nextEmojiBoard.touchTestHasTrackpadTimer
    )
    nextEmojiBoard.viewWillDisappear(false)
    // Apostrophe-ending .typed and composing elision suggestions with pending Space discard the
    // pending space instead of inserting a leading space first.
    let (typedAposBoard, typedAposProxy, _) = makeTypingKeyboard()
    typedAposBoard.typeTextForTest("rock'")
    typedAposBoard.touchTestStartPendingSpaceWithTimer()
    typedAposBoard.uiTestPickSuggestion(Suggestion(text: "rock'", kind: .typed))
    checks.check(
      "picking apostrophe-ending .typed suggestion with pending space inserts one space (\(typedAposProxy.documentContextBeforeInput ?? "nil"))",
      typedAposProxy.documentContextBeforeInput == "rock' " && !typedAposBoard.touchTestHasTrackpadTimer
    )
    typedAposBoard.viewWillDisappear(false)
    let (elisionBoard, elisionProxy, _) = makeTypingKeyboard(language: .french)
    elisionBoard.uiTestType("l")
    elisionBoard.touchTestStartPendingSpaceWithTimer()
    elisionBoard.uiTestPickSuggestion(Suggestion(text: "l'", kind: .word))
    checks.check(
      "picking composing French elision with pending space replaces instead of duplicating (\(elisionProxy.documentContextBeforeInput ?? "nil"))",
      elisionProxy.documentContextBeforeInput == "l'" && !elisionBoard.touchTestHasTrackpadTimer
    )
    elisionBoard.viewWillDisappear(false)
    // Picking a suggestion while text is selected returns early without mutating rollover state.
    let (selBoard, selProxy, _) = makeTypingKeyboard()
    selBoard.uiTestType("Hel")
    checks.check("selection guard setup: Hel has suggestions", !selBoard.uiTestSuggestions.isEmpty)
    selBoard.touchTestStartPendingSpaceWithTimer()
    selProxy.selectedText = "world"
    if !selBoard.uiTestSuggestions.isEmpty {
      selBoard.uiTestPick(0)
      checks.check(
        "suggestion pick with non-empty selection does not discard pending space (\(selProxy.documentContextBeforeInput ?? "nil"), timer=\(selBoard.touchTestHasTrackpadTimer))",
        selProxy.documentContextBeforeInput == "Hel" && selBoard.touchTestHasTrackpadTimer
      )
    }
    selBoard.viewWillDisappear(false)
    let (selLetterBoard, selLetterProxy, _) = makeTypingKeyboard()
    selLetterBoard.uiTestType("He")
    checks.check("selection guard setup: He has suggestions", !selLetterBoard.uiTestSuggestions.isEmpty)
    selLetterBoard.touchTestPressLetter(15)
    selLetterProxy.selectedText = "world"
    if !selLetterBoard.uiTestSuggestions.isEmpty {
      selLetterBoard.uiTestPick(0)
      checks.check(
        "suggestion pick with non-empty selection does not commit held letter (\(selLetterProxy.documentContextBeforeInput ?? "nil"), held=\(selLetterBoard.touchTestHeldLetterCount))",
        selLetterProxy.documentContextBeforeInput == "He" && selLetterBoard.touchTestHeldLetterCount == 1
      )
    }
    selLetterBoard.viewWillDisappear(false)
  }

  // Row style: the bar has its own row; the keyboard is taller and the pill never shrinks.
  do {
    let (strip, _, _) = makeTypingKeyboard()
    let (row, _, _) = makeTypingKeyboard(barStyle: .row)
    checks.check("row style is one row taller", abs(row.uiTestContentHeight - strip.uiTestContentHeight - 36) < 0.5)
    let rowTop = row.uiTestBarFrame.minY
    checks.check("suggestion row keeps the same top padding as the dictation pill",
                 rowTop > 0 && abs(rowTop - strip.uiTestPillFrame.minY) < 0.5)
    let restPill = row.uiTestPillFrame
    checks.check(
      "row style keeps the dictation pill pinned to the trailing edge",
      abs(restPill.maxX - strip.uiTestPillFrame.maxX) < 0.5
    )
    row.uiTestType("Hel")
    row.view.layoutIfNeeded()
    checks.check("row style keeps the full pill while typing", abs(row.uiTestPillFrame.width - restPill.width) < 0.5)
    checks.check("row style shows suggestions", !row.uiTestSuggestions.isEmpty)
  }

  // Trailing-pinned toolbar geometry: agent on the leading side, zero trailing jump, space
  // reclamation when agent is hidden, leading processingCancelButton inside stripGuide (with
  // hit-testing), width capping at 375pt and 320pt, landscape rotation while compact, and
  // Full Access off layout.
  do {
    if let sharedDefaults = KeyboardHandoffProvider.shared.sharedDefaults() {
      let keys = ["keyboard_agent_enabled", "keyboard_agent_applicable", "keyboard_translation_target"]
      let saved = keys.map { sharedDefaults.object(forKey: $0) }
      let savedDirectOwner = KeyboardViewController.touchTestDirectOwner
      defer {
        for (key, value) in zip(keys, saved) {
          if let value { sharedDefaults.set(value, forKey: key) }
          else { sharedDefaults.removeObject(forKey: key) }
        }
        KeyboardViewController.touchTestDirectOwner = savedDirectOwner
        TestEnvironment.reset()
      }
      sharedDefaults.set("1", forKey: "keyboard_agent_enabled")
      sharedDefaults.set("1", forKey: "keyboard_agent_applicable")

      func rounding(for keyboard: KeyboardViewController) -> CGFloat {
        0.5 / max(keyboard.view.contentScaleFactor, 1) + 0.01
      }

      func checkLeadingCancel(
        _ label: String,
        keyboard: KeyboardViewController,
        strip: CGRect,
        leftClearanceEdge: CGFloat,
        expectedPillMaxX: CGFloat
      ) {
        let eps = rounding(for: keyboard)
        let pill = keyboard.uiTestPillFrame
        let cancel = keyboard.touchTestProcessingCancelFrame
        let hit = keyboard.view.hitTest(CGPoint(x: cancel.midX, y: cancel.midY), with: nil)
        checks.check(
          "\(label): cancel X sits leading of pill, inside stripGuide, clears left buttons, and takes taps (shown=\(keyboard.touchTestProcessingCancelShown), cancel=\(cancel), pill=\(pill), strip=\(strip), left=\(leftClearanceEdge))",
          keyboard.touchTestProcessingCancelShown
            && cancel.maxX <= pill.minX - 8 + eps
            && cancel.minX >= strip.minX - eps
            && cancel.maxX <= strip.maxX + eps
            && cancel.minX >= leftClearanceEdge + 8 - eps
            && abs(pill.maxX - expectedPillMaxX) <= eps
            && hit === keyboard.touchTestProcessingCancelButton
        )
      }

      // 1. 375pt portrait: agent placement, zero trailing jump, space reclamation, truncation, cancel X.
      do {
        let (keyboard, _, _) = makeTypingKeyboard(width: 375)
        defer { keyboard.viewWillDisappear(false) }
        let eps = rounding(for: keyboard)
        let strip = keyboard.touchTestStripGuideFrame
        let options = keyboard.uiTestOptionsFrame
        let agent = keyboard.touchTestAgentFrame
        let restPill = keyboard.uiTestPillFrame
        checks.check(
          "375pt toolbar: agent sits to trailing side of options and clears resting pill (hidden=\(keyboard.touchTestAgentButton.isHidden), options=\(options), agent=\(agent), pill=\(restPill), strip=\(strip))",
          !keyboard.touchTestAgentButton.isHidden
            && agent.minX >= options.maxX + 8 - eps
            && restPill.minX >= agent.maxX + 8 - eps
            && abs(strip.maxX - restPill.maxX - 8) <= eps
            && keyboard.touchTestPillTitleLineBreakMode == .byTruncatingTail
        )

        keyboard.uiTestType("Hel")
        let compactPill = keyboard.uiTestPillFrame
        let barWithAgent = keyboard.uiTestBarFrame
        checks.check(
          "375pt toolbar with agent: pill trailing edge stays stationary and suggestions sit after agent (rest=\(restPill), compact=\(compactPill), bar=\(barWithAgent), agent=\(agent))",
          abs(compactPill.maxX - restPill.maxX) <= eps
            && abs(compactPill.width - 44) <= eps
            && barWithAgent.minX >= agent.maxX + 6 - eps
            && barWithAgent.maxX <= compactPill.minX - 6 + eps
        )

        sharedDefaults.removeObject(forKey: "keyboard_agent_enabled")
        keyboard.touchTestRefreshAgentButton()
        let barWithoutAgent = keyboard.uiTestBarFrame
        let compactPillNoAgent = keyboard.uiTestPillFrame
        checks.check(
          "375pt toolbar without agent: suggestions reclaim agent space while pill stays stationary (hidden=\(keyboard.touchTestAgentButton.isHidden), barWith=\(barWithAgent), barWithout=\(barWithoutAgent), options=\(options), pill=\(compactPillNoAgent))",
          keyboard.touchTestAgentButton.isHidden
            && barWithoutAgent.minX >= options.maxX + 6 - eps
            && barWithoutAgent.minX < barWithAgent.minX - 30
            && abs(barWithoutAgent.maxX - barWithAgent.maxX) <= eps
            && abs(compactPillNoAgent.maxX - restPill.maxX) <= eps
        )

        sharedDefaults.set("1", forKey: "keyboard_agent_enabled")
        keyboard.touchTestRefreshAgentButton()
        keyboard.touchTestApplyPillTitle(MeetingCaptureLease.unavailableHint)
        let cappedWithAgent = keyboard.uiTestPillFrame
        checks.check(
          "375pt long pill title: clears options+agent and keeps trailing edge (pill=\(cappedWithAgent), agent=\(agent), rest=\(restPill))",
          cappedWithAgent.minX >= agent.maxX + 8 - eps
            && abs(cappedWithAgent.maxX - restPill.maxX) <= eps
            && keyboard.touchTestPillTitleLineBreakMode == .byTruncatingTail
        )
        sharedDefaults.removeObject(forKey: "keyboard_agent_enabled")
        keyboard.touchTestRefreshAgentButton()
        let cappedWithoutAgent = keyboard.uiTestPillFrame
        checks.check(
          "375pt long pill title without agent: reclaims room while clearing options (with=\(cappedWithAgent), without=\(cappedWithoutAgent), options=\(options))",
          cappedWithoutAgent.minX >= options.maxX + 8 - eps
            && cappedWithoutAgent.minX < cappedWithAgent.minX - 30
            && abs(cappedWithoutAgent.maxX - restPill.maxX) <= eps
        )

        sharedDefaults.set("1", forKey: "keyboard_agent_enabled")
        keyboard.touchTestRefreshAgentButton()
        for stateTitle in ["Transcribing", "Cleaning up"] {
          keyboard.touchTestShowLongRunning(title: stateTitle)
          checkLeadingCancel("375pt \(stateTitle)", keyboard: keyboard, strip: strip, leftClearanceEdge: agent.maxX, expectedPillMaxX: restPill.maxX)
        }
        keyboard.touchTestShowAgentWriting()
        checkLeadingCancel("375pt Writing", keyboard: keyboard, strip: strip, leftClearanceEdge: agent.maxX, expectedPillMaxX: restPill.maxX)
      }

      // 2. 320pt narrowest width (floating iPad / Display Zoom): exercises the 46pt cancel clamp
      //    boundary with "Insert dictation" and verifies compact suggestions still fit cleanly.
      do {
        sharedDefaults.set("1", forKey: "keyboard_agent_enabled")
        let (narrowBoard, _, _) = makeTypingKeyboard(width: 320)
        defer { narrowBoard.viewWillDisappear(false) }
        let eps = rounding(for: narrowBoard)
        let strip = narrowBoard.touchTestStripGuideFrame
        let agent = narrowBoard.touchTestAgentFrame
        let restPill = narrowBoard.uiTestPillFrame

        narrowBoard.uiTestType("Hel")
        let compactPill = narrowBoard.uiTestPillFrame
        let bar = narrowBoard.uiTestBarFrame
        checks.check(
          "320pt narrow toolbar: compact suggestions fit with positive width and stationary pill (bar=\(bar), pill=\(compactPill), agent=\(agent))",
          abs(compactPill.maxX - restPill.maxX) <= eps
            && bar.minX >= agent.maxX + 6 - eps
            && bar.maxX <= compactPill.minX - 6 + eps
            && bar.width >= 150
        )

        let direct = FakeDirectDictation()
        narrowBoard.touchTestUseDirect(direct)
        direct.hasHeldDictation = true
        // End typing so held dictation renders at rest and clamps against agent + cancel X (46pt).
        narrowBoard.uiTestType(" ")
        narrowBoard.uiTestBackdateLastKeystroke(by: 4)
        narrowBoard.touchTestRefreshPill()
        narrowBoard.touchTestUpdateSuggestionBarVisibility()
        checkLeadingCancel("320pt Insert dictation clamp", keyboard: narrowBoard, strip: strip, leftClearanceEdge: agent.maxX, expectedPillMaxX: restPill.maxX)
        direct.hasHeldDictation = false
      }

      // 3. Held dictation at rest -> compact while typing -> translation change does not clobber
      //    -> real .strip rest-timer return restores cancel X and clears excludedRegion.
      do {
        sharedDefaults.set("1", forKey: "keyboard_agent_enabled")
        let (heldBoard, _, _) = makeTypingKeyboard(width: 375)
        defer { heldBoard.viewWillDisappear(false) }
        let eps = rounding(for: heldBoard)
        let strip = heldBoard.touchTestStripGuideFrame
        let agent = heldBoard.touchTestAgentFrame
        let heldRestPill = heldBoard.uiTestPillFrame
        let direct = FakeDirectDictation()
        heldBoard.touchTestUseDirect(direct)
        direct.hasHeldDictation = true
        heldBoard.touchTestRefreshPill()
        checkLeadingCancel("375pt held dictation at rest", keyboard: heldBoard, strip: strip, leftClearanceEdge: agent.maxX, expectedPillMaxX: heldRestPill.maxX)

        heldBoard.uiTestType("Hel ")
        checks.check(
          "375pt held dictation while typing: cancel X hides so suggestions stay unobstructed",
          heldBoard.uiTestStripShowsSuggestions
            && !heldBoard.touchTestProcessingCancelShown
            && abs(heldBoard.uiTestPillFrame.maxX - heldRestPill.maxX) <= eps
        )

        // Changing translation while held dictation is compacted must not clobber it (isRecordButtonAtRest == false).
        heldBoard.touchTestSelectTranslation("es")
        heldBoard.uiTestBackdateLastKeystroke(by: 4)
        heldBoard.touchTestUpdateSuggestionBarVisibility()
        checks.check(
          "375pt held dictation returning via strip rest timer: keeps Insert dictation, clears excludedRegion, restores cancel X",
          !heldBoard.uiTestStripShowsSuggestions
            && heldBoard.touchTestPillTitle == "Insert dictation"
            && heldBoard.touchTestExcludedRegion == nil
            && heldBoard.touchTestPillTitleLineBreakMode == .byTruncatingTail
        )
        checkLeadingCancel("375pt held dictation after rest timer", keyboard: heldBoard, strip: strip, leftClearanceEdge: agent.maxX, expectedPillMaxX: heldRestPill.maxX)
        direct.hasHeldDictation = false
      }

      // 4. Portrait -> landscape rotation while compact updates excludedRegion and hit-testing.
      do {
        sharedDefaults.set("1", forKey: "keyboard_agent_enabled")
        let (rotBoard, _, _) = makeTypingKeyboard(width: 402)
        defer {
          TestEnvironment.landscape = false
          rotBoard.viewWillDisappear(false)
        }
        rotBoard.uiTestType("Hel")
        TestEnvironment.landscape = true
        let landscapeHeight = rotBoard.touchTestKeyboardHeight
        rotBoard.view.frame = CGRect(x: 0, y: 0, width: 852, height: landscapeHeight)
        rotBoard.view.setNeedsLayout()
        rotBoard.view.layoutIfNeeded()
        let eps = rounding(for: rotBoard)
        let pill = rotBoard.uiTestPillFrame
        let excludedInRoot = rotBoard.touchTestExcludedRegion.map { rotBoard.touchTestRows.convert($0, to: rotBoard.view) }
        let belowHit = rotBoard.view.hitTest(CGPoint(x: pill.midX, y: pill.maxY + 3), with: nil)
        checks.check(
          "portrait -> landscape while compact: excludedRegion tracks new trailing pill and outset still hits pill (pill=\(pill), excluded=\(String(describing: excludedInRoot)))",
          excludedInRoot != nil
            && abs(excludedInRoot!.minX - pill.minX) <= eps
            && abs(excludedInRoot!.maxX - pill.maxX) <= eps
            && belowHit != nil && !(belowHit is KeyButton) && belowHit !== rotBoard.view
        )
        let strip = rotBoard.touchTestStripGuideFrame
        let agent = rotBoard.touchTestAgentFrame
        rotBoard.touchTestShowLongRunning(title: "Transcribing")
        checkLeadingCancel("852pt landscape Transcribing", keyboard: rotBoard, strip: strip, leftClearanceEdge: agent.maxX, expectedPillMaxX: pill.maxX)
      }

      // 5. Full Access off on 320pt: agent is hidden and amber pill clears options cleanly.
      do {
        sharedDefaults.set("1", forKey: "keyboard_agent_enabled")
        TestEnvironment.fullAccess = false
        let noAccessBoard = KeyboardViewController.makeLaidOutKeyboard(width: 320)
        defer {
          TestEnvironment.fullAccess = true
          noAccessBoard.viewWillDisappear(false)
        }
        let eps = rounding(for: noAccessBoard)
        let strip = noAccessBoard.touchTestStripGuideFrame
        let options = noAccessBoard.uiTestOptionsFrame
        let pill = noAccessBoard.uiTestPillFrame
        checks.check(
          "320pt Full Access off: agent hidden, Turn on Full Access pinned trailing and clears options (pill=\(pill), options=\(options), strip=\(strip))",
          noAccessBoard.touchTestAgentButton.isHidden
            && noAccessBoard.touchTestPillTitle == "Turn on Full Access"
            && pill.minX >= options.maxX + 8 - eps
            && abs(strip.maxX - pill.maxX - 8) <= eps
        )
      }

      // 6. Left-handed mode: dictation pill pinned leading, agent + options on trailing side,
      //    trailing cancel X, mirrored suggestion strip, and live preference toggling.
      do {
        checks.check(
          "a missing left-handed key keeps left-handed mode off",
          !TypingSettings(defaults: KeyboardTypingTestDefaults()).leftHandedMode
        )

        func checkTrailingCancel(
          _ label: String,
          keyboard: KeyboardViewController,
          strip: CGRect,
          rightClearanceEdge: CGFloat,
          expectedPillMinX: CGFloat
        ) {
          let eps = rounding(for: keyboard)
          let pill = keyboard.uiTestPillFrame
          let cancel = keyboard.touchTestProcessingCancelFrame
          let hit = keyboard.view.hitTest(CGPoint(x: cancel.midX, y: cancel.midY), with: nil)
          checks.check(
            "\(label): cancel X sits trailing of pill, inside stripGuide, clears right buttons, and takes taps (shown=\(keyboard.touchTestProcessingCancelShown), cancel=\(cancel), pill=\(pill), strip=\(strip), right=\(rightClearanceEdge))",
            keyboard.touchTestProcessingCancelShown
              && cancel.minX >= pill.maxX + 8 - eps
              && cancel.minX >= strip.minX - eps
              && cancel.maxX <= strip.maxX + eps
              && cancel.maxX <= rightClearanceEdge - 8 + eps
              && abs(pill.minX - expectedPillMinX) <= eps
              && hit === keyboard.touchTestProcessingCancelButton
          )
        }

        sharedDefaults.set("1", forKey: "keyboard_agent_enabled")
        let (leftBoard, _, _) = makeTypingKeyboard(leftHanded: true, width: 375)
        defer { leftBoard.viewWillDisappear(false) }
        let eps = rounding(for: leftBoard)
        let strip = leftBoard.touchTestStripGuideFrame
        let options = leftBoard.uiTestOptionsFrame
        let agent = leftBoard.touchTestAgentFrame
        let restPill = leftBoard.uiTestPillFrame
        checks.check(
          "375pt left-handed toolbar: pill pinned leading, options pinned trailing, agent leading of options (hidden=\(leftBoard.touchTestAgentButton.isHidden), pill=\(restPill), agent=\(agent), options=\(options), strip=\(strip))",
          !leftBoard.touchTestAgentButton.isHidden
            && abs(restPill.minX - strip.minX - 8) <= eps
            && abs(strip.maxX - options.maxX - 8) <= eps
            && agent.maxX <= options.minX - 8 + eps
            && restPill.maxX <= agent.minX - 8 + eps
            && leftBoard.touchTestPillTitleLineBreakMode == .byTruncatingTail
        )

        leftBoard.uiTestType("Hel")
        let compactPill = leftBoard.uiTestPillFrame
        let barWithAgent = leftBoard.uiTestBarFrame
        let excludedInRoot = leftBoard.touchTestExcludedRegion.map {
          leftBoard.touchTestRows.convert($0, to: leftBoard.view)
        }
        let belowHit = leftBoard.view.hitTest(CGPoint(x: compactPill.midX, y: compactPill.maxY + 3), with: nil)
        checks.check(
          "375pt left-handed toolbar with agent: pill leading edge stays stationary, suggestions sit between pill and agent, outset tracks leading pill (rest=\(restPill), compact=\(compactPill), bar=\(barWithAgent), agent=\(agent))",
          abs(compactPill.minX - restPill.minX) <= eps
            && abs(compactPill.width - 44) <= eps
            && barWithAgent.minX >= compactPill.maxX + 6 - eps
            && barWithAgent.maxX <= agent.minX - 6 + eps
            && excludedInRoot != nil
            && abs(excludedInRoot!.minX - compactPill.minX) <= eps
            && abs(excludedInRoot!.maxX - compactPill.maxX) <= eps
            && belowHit != nil && !(belowHit is KeyButton) && belowHit !== leftBoard.view
        )

        sharedDefaults.removeObject(forKey: "keyboard_agent_enabled")
        leftBoard.touchTestRefreshAgentButton()
        let barWithoutAgent = leftBoard.uiTestBarFrame
        let compactPillNoAgent = leftBoard.uiTestPillFrame
        checks.check(
          "375pt left-handed toolbar without agent: suggestions reclaim agent space while pill stays stationary (hidden=\(leftBoard.touchTestAgentButton.isHidden), barWith=\(barWithAgent), barWithout=\(barWithoutAgent), options=\(options), pill=\(compactPillNoAgent))",
          leftBoard.touchTestAgentButton.isHidden
            && barWithoutAgent.maxX <= options.minX - 6 + eps
            && barWithoutAgent.maxX > barWithAgent.maxX + 30
            && abs(barWithoutAgent.minX - barWithAgent.minX) <= eps
            && abs(compactPillNoAgent.minX - restPill.minX) <= eps
        )

        sharedDefaults.set("1", forKey: "keyboard_agent_enabled")
        leftBoard.touchTestRefreshAgentButton()
        leftBoard.touchTestApplyPillTitle(MeetingCaptureLease.unavailableHint)
        let cappedWithAgent = leftBoard.uiTestPillFrame
        checks.check(
          "375pt left-handed long pill title: clears agent+options and keeps leading edge (pill=\(cappedWithAgent), agent=\(agent), rest=\(restPill))",
          cappedWithAgent.maxX <= agent.minX - 8 + eps
            && abs(cappedWithAgent.minX - restPill.minX) <= eps
            && leftBoard.touchTestPillTitleLineBreakMode == .byTruncatingTail
        )
        sharedDefaults.removeObject(forKey: "keyboard_agent_enabled")
        leftBoard.touchTestRefreshAgentButton()
        let cappedWithoutAgent = leftBoard.uiTestPillFrame
        checks.check(
          "375pt left-handed long pill title without agent: reclaims room while clearing options (with=\(cappedWithAgent), without=\(cappedWithoutAgent), options=\(options))",
          cappedWithoutAgent.maxX <= options.minX - 8 + eps
            && cappedWithoutAgent.maxX > cappedWithAgent.maxX + 30
            && abs(cappedWithoutAgent.minX - restPill.minX) <= eps
        )

        sharedDefaults.set("1", forKey: "keyboard_agent_enabled")
        leftBoard.touchTestRefreshAgentButton()
        for stateTitle in ["Transcribing", "Cleaning up"] {
          leftBoard.touchTestShowLongRunning(title: stateTitle)
          checkTrailingCancel(
            "375pt left-handed \(stateTitle)",
            keyboard: leftBoard,
            strip: strip,
            rightClearanceEdge: agent.minX,
            expectedPillMinX: restPill.minX
          )
        }
        leftBoard.touchTestShowAgentWriting()
        checkTrailingCancel(
          "375pt left-handed Writing",
          keyboard: leftBoard,
          strip: strip,
          rightClearanceEdge: agent.minX,
          expectedPillMinX: restPill.minX
        )

        sharedDefaults.set("1", forKey: "keyboard_agent_enabled")
        let (narrowLeft, _, _) = makeTypingKeyboard(leftHanded: true, width: 320)
        defer { narrowLeft.viewWillDisappear(false) }
        let narrowEps = rounding(for: narrowLeft)
        let narrowStrip = narrowLeft.touchTestStripGuideFrame
        let narrowAgent = narrowLeft.touchTestAgentFrame
        let narrowRestPill = narrowLeft.uiTestPillFrame
        narrowLeft.uiTestType("Hel")
        let narrowCompactPill = narrowLeft.uiTestPillFrame
        let narrowBar = narrowLeft.uiTestBarFrame
        checks.check(
          "320pt narrow left-handed toolbar: compact suggestions fit with positive width and stationary leading pill (bar=\(narrowBar), pill=\(narrowCompactPill), agent=\(narrowAgent))",
          abs(narrowCompactPill.minX - narrowRestPill.minX) <= narrowEps
            && narrowBar.minX >= narrowCompactPill.maxX + 6 - narrowEps
            && narrowBar.maxX <= narrowAgent.minX - 6 + narrowEps
            && narrowBar.width >= 150
        )
        let direct = FakeDirectDictation()
        narrowLeft.touchTestUseDirect(direct)
        direct.hasHeldDictation = true
        narrowLeft.uiTestType(" ")
        narrowLeft.uiTestBackdateLastKeystroke(by: 4)
        narrowLeft.touchTestRefreshPill()
        narrowLeft.touchTestUpdateSuggestionBarVisibility()
        checkTrailingCancel(
          "320pt left-handed Insert dictation clamp",
          keyboard: narrowLeft,
          strip: narrowStrip,
          rightClearanceEdge: narrowAgent.minX,
          expectedPillMinX: narrowRestPill.minX
        )
        direct.hasHeldDictation = false

        // Portrait -> landscape rotation while compact in left-handed mode: excludedRegion
        // defeats the Q key's enlarged target and outset below the left-pinned pill hits the pill.
        do {
          sharedDefaults.set("1", forKey: "keyboard_agent_enabled")
          let (rotLeft, _, _) = makeTypingKeyboard(leftHanded: true, width: 402)
          defer {
            TestEnvironment.landscape = false
            rotLeft.viewWillDisappear(false)
          }
          rotLeft.uiTestType("Hel")
          TestEnvironment.landscape = true
          let landscapeHeight = rotLeft.touchTestKeyboardHeight
          rotLeft.view.frame = CGRect(x: 0, y: 0, width: 852, height: landscapeHeight)
          rotLeft.view.setNeedsLayout()
          rotLeft.view.layoutIfNeeded()
          let rotEps = rounding(for: rotLeft)
          let rotStrip = rotLeft.touchTestStripGuideFrame
          let rotPill = rotLeft.uiTestPillFrame
          let rotAgent = rotLeft.touchTestAgentFrame
          let rotExcluded = rotLeft.touchTestExcludedRegion.map {
            rotLeft.touchTestRows.convert($0, to: rotLeft.view)
          }
          let rotBelowHit = rotLeft.view.hitTest(CGPoint(x: rotPill.midX, y: rotPill.maxY + 3), with: nil)
          checks.check(
            "left-handed portrait -> landscape while compact: excludedRegion tracks left pill and outset hits pill (pill=\(rotPill), excluded=\(String(describing: rotExcluded)))",
            abs(rotPill.minX - rotStrip.minX - 8) <= rotEps
              && rotExcluded != nil
              && abs(rotExcluded!.minX - rotPill.minX) <= rotEps
              && abs(rotExcluded!.maxX - rotPill.maxX) <= rotEps
              && rotBelowHit != nil && !(rotBelowHit is KeyButton) && rotBelowHit !== rotLeft.view
          )
          rotLeft.touchTestShowLongRunning(title: "Transcribing")
          checkTrailingCancel(
            "852pt landscape left-handed Transcribing",
            keyboard: rotLeft,
            strip: rotStrip,
            rightClearanceEdge: rotAgent.minX,
            expectedPillMinX: rotPill.minX
          )
        }

        // Left-handed with suggestions off and with row bar style.
        do {
          sharedDefaults.set("1", forKey: "keyboard_agent_enabled")
          let (noSugLeft, _, _) = makeTypingKeyboard(suggestions: false, leftHanded: true, width: 375)
          defer { noSugLeft.viewWillDisappear(false) }
          let noSugEps = rounding(for: noSugLeft)
          let noSugRest = noSugLeft.uiTestPillFrame
          noSugLeft.uiTestType("Hel")
          noSugLeft.view.layoutIfNeeded()
          checks.check(
            "left-handed with suggestions off: full pill stays pinned left while typing",
            !noSugLeft.uiTestStripShowsSuggestions
              && abs(noSugLeft.uiTestPillFrame.minX - noSugRest.minX) <= noSugEps
              && abs(noSugLeft.uiTestPillFrame.width - noSugRest.width) <= noSugEps
          )

          let (rowLeft, _, _) = makeTypingKeyboard(barStyle: .row, leftHanded: true, width: 375)
          defer { rowLeft.viewWillDisappear(false) }
          let rowEps = rounding(for: rowLeft)
          let rowStrip = rowLeft.touchTestStripGuideFrame
          let rowPill = rowLeft.uiTestPillFrame
          let rowOptions = rowLeft.uiTestOptionsFrame
          let rowAgent = rowLeft.touchTestAgentFrame
          checks.check(
            "left-handed row bar style: pill pinned left and agent+options pinned right beneath suggestion row",
            abs(rowPill.minX - rowStrip.minX - 8) <= rowEps
              && abs(rowStrip.maxX - rowOptions.maxX - 8) <= rowEps
              && rowAgent.maxX <= rowOptions.minX - 8 + rowEps
          )
        }

        // Live toggle mid-word: switching left-handed mode on and off updates toolbar, strip, and excludedRegion.
        sharedDefaults.set("1", forKey: "keyboard_agent_enabled")
        let (live, _, _) = makeTypingKeyboard(width: 375)
        defer { live.viewWillDisappear(false) }
        let liveEps = rounding(for: live)
        let liveStrip = live.touchTestStripGuideFrame
        live.uiTestType("Hel")
        live.view.layoutIfNeeded()
        live.typingPreferencesOverride?.defaults.set("1", forKey: TypingSettings.leftHandedModeKey)
        live.viewWillAppear(false)
        live.view.layoutIfNeeded()
        let liveLeftPill = live.uiTestPillFrame
        let liveLeftOptions = live.uiTestOptionsFrame
        let liveLeftAgent = live.touchTestAgentFrame
        let liveLeftBar = live.uiTestBarFrame
        let liveLeftExcluded = live.touchTestExcludedRegion.map {
          live.touchTestRows.convert($0, to: live.view)
        }
        checks.check(
          "live toggle to left-handed mid-word: moves pill leading, options+agent trailing, strip between them, and excludedRegion to pill",
          live.uiTestStripShowsSuggestions
            && abs(liveLeftPill.minX - liveStrip.minX - 8) <= liveEps
            && abs(liveStrip.maxX - liveLeftOptions.maxX - 8) <= liveEps
            && liveLeftAgent.maxX <= liveLeftOptions.minX - 8 + liveEps
            && liveLeftBar.minX >= liveLeftPill.maxX + 6 - liveEps
            && liveLeftBar.maxX <= liveLeftAgent.minX - 6 + liveEps
            && liveLeftExcluded != nil
            && abs(liveLeftExcluded!.minX - liveLeftPill.minX) <= liveEps
            && abs(liveLeftExcluded!.maxX - liveLeftPill.maxX) <= liveEps
        )
        live.typingPreferencesOverride?.defaults.set("0", forKey: TypingSettings.leftHandedModeKey)
        live.viewWillAppear(false)
        live.view.layoutIfNeeded()
        let liveRightPill = live.uiTestPillFrame
        let liveRightOptions = live.uiTestOptionsFrame
        let liveRightAgent = live.touchTestAgentFrame
        let liveRightBar = live.uiTestBarFrame
        let liveRightExcluded = live.touchTestExcludedRegion.map {
          live.touchTestRows.convert($0, to: live.view)
        }
        checks.check(
          "live toggle back to right-handed mid-word: restores options+agent leading, pill trailing, and excludedRegion to pill",
          live.uiTestStripShowsSuggestions
            && abs(liveRightOptions.minX - liveStrip.minX - 8) <= liveEps
            && liveRightAgent.minX >= liveRightOptions.maxX + 8 - liveEps
            && abs(liveStrip.maxX - liveRightPill.maxX - 8) <= liveEps
            && liveRightBar.minX >= liveRightAgent.maxX + 6 - liveEps
            && liveRightBar.maxX <= liveRightPill.minX - 6 + liveEps
            && liveRightExcluded != nil
            && abs(liveRightExcluded!.minX - liveRightPill.minX) <= liveEps
            && abs(liveRightExcluded!.maxX - liveRightPill.maxX) <= liveEps
        )
      }
    } else {
      checks.check("toolbar geometry: App Group suite opens", false)
    }
  }

  // Word suggestions off: no strip, the pill keeps its place, autocorrect still works.
  do {
    checks.check("a missing suggestions key keeps suggestions on", TypingSettings(defaults: KeyboardTypingTestDefaults()).suggestionsEnabled)
    let (keyboard, _, _) = makeTypingKeyboard(suggestions: false)
    let restPill = keyboard.uiTestPillFrame
    keyboard.uiTestType("Hel")
    keyboard.view.layoutIfNeeded()
    checks.check(
      "suggestions off: pill stays full while typing",
      !keyboard.uiTestStripShowsSuggestions && abs(keyboard.uiTestPillFrame.width - restPill.width) < 0.5
        && abs(keyboard.uiTestPillFrame.midX - restPill.midX) < 0.5
    )
    let (correcting, correctingProxy, _) = makeTypingKeyboard(suggestions: false)
    correcting.uiTestType("Teh ")
    checks.check(
      "suggestions off: autocorrect still applies (got \(correctingProxy.documentContextBeforeInput ?? "nil"))",
      correctingProxy.documentContextBeforeInput == "The "
    )
    correcting.touchTestTapDelete()
    checks.check(
      "suggestions off: backspace undoes the correction (got \(correctingProxy.documentContextBeforeInput ?? "nil"))",
      correctingProxy.documentContextBeforeInput == "Teh "
    )
    let (strip, _, _) = makeTypingKeyboard()
    let (row, _, _) = makeTypingKeyboard(barStyle: .row, suggestions: false)
    checks.check(
      "row style with suggestions off adds no row",
      abs(row.uiTestContentHeight - strip.uiTestContentHeight) < 0.5
        && abs(row.uiTestPillFrame.minY - strip.uiTestPillFrame.minY) < 0.5
    )

    let (live, _, _) = makeTypingKeyboard()
    let livePill = live.uiTestPillFrame
    live.uiTestType("Hel")
    live.view.layoutIfNeeded()
    let shownBefore = live.uiTestStripShowsSuggestions
    live.typingPreferencesOverride?.defaults.set("0", forKey: TypingSettings.suggestionsKey)
    live.viewWillAppear(false)
    live.view.layoutIfNeeded()
    checks.check(
      "turning suggestions off mid-word hides the strip and restores the pill",
      shownBefore && !live.uiTestStripShowsSuggestions && abs(live.uiTestPillFrame.width - livePill.width) < 0.5
        && abs(live.uiTestPillFrame.midX - livePill.midX) < 0.5
    )
  }

  // Fields that ask for no help get none.
  let plainFields: [(String, (TestTextProxy) -> Void)] = [
    ("autocorrection off", { $0.autocorrectionType = .no }),
    ("spell checking off", { $0.spellCheckingType = .no }),
    ("URL keyboard", { $0.keyboardType = .URL }),
    ("email keyboard", { $0.keyboardType = .emailAddress }),
    ("username", { $0.textContentType = .username }),
    ("password", { $0.textContentType = .password }),
    ("one-time code", { $0.textContentType = .oneTimeCode }),
    ("email content", { $0.textContentType = .emailAddress }),
    ("secure entry", { $0.isSecureTextEntry = true; $0.autocapitalizationType = .none }),
  ]
  for (name, configure) in plainFields {
    let (keyboard, proxy, _) = makeTypingKeyboard { proxy in
      proxy.autocapitalizationType = .none
      configure(proxy)
    }
    keyboard.uiTestType("teh")
    checks.check("\(name): no suggestions", keyboard.uiTestSuggestions.isEmpty)
    keyboard.typeTextForTest(" ")
    checks.check("\(name): no autocorrect", proxy.documentContextBeforeInput == "teh ")
  }

  // Haptics: one light tap per key, none when switched off; clicks either way.
  do {
    let (keyboard, _, feedback) = makeTypingKeyboard()
    keyboard.uiTestType("Hi ")
    keyboard.touchTestTapDelete()
    checks.check("a haptic tap per key", feedback.taps == 4 && feedback.clicks == 4)
    let (quiet, _, quietFeedback) = makeTypingKeyboard(haptics: false)
    quiet.uiTestType("Hi ")
    checks.check("haptics off: clicks only", quietFeedback.taps == 0 && quietFeedback.clicks == 3)
  }

  // Layouts: German has umlaut keys on either layout; QWERTZ swaps Y and Z.
  do {
    let (german, proxy, _) = makeTypingKeyboard(language: .german)
    let rows = german.uiTestLetterRows
    checks.check("de/QWERTZ rows", String(rows[0]) == "qwertzuiopü" && String(rows[1]) == "asdfghjklöä" && String(rows[2]) == "yxcvbnm")
    german.uiTestType("Fur ")
    checks.check("German: fur → Für (umlaut restored)", proxy.documentContextBeforeInput == "Für ")
    let (englishZ, _, _) = makeTypingKeyboard(language: .english, layout: .qwertz)
    checks.check("en/QWERTZ rows", String(englishZ.uiTestLetterRows[0]) == "qwertzuiop" && String(englishZ.uiTestLetterRows[2]) == "yxcvbnm")
    let (germanY, _, _) = makeTypingKeyboard(language: .german, layout: .qwerty)
    checks.check("de/QWERTY rows", String(germanY.uiTestLetterRows[0]) == "qwertyuiopü")
    let (plain, plainProxy, _) = makeTypingKeyboard(language: .german, layout: .qwertzWithoutUmlauts)
    checks.check(
      "de/QWERTZ without umlaut keys: rows",
      plain.uiTestLetterRows.map { String($0) } == ["qwertzuiop", "asdfghjkl", "yxcvbnm"]
    )
    plain.uiTestType("Fur ")
    checks.check("de/QWERTZ without umlaut keys: fur → Für", plainProxy.documentContextBeforeInput == "Für ")
    checks.check("German: holding \" offers „ and “", german.uiTestSymbolAlternates(for: "\"") == ["\u{201E}", "\u{201C}"])

    // Only German has umlaut keys to leave out, so only it is offered the layout, unless it is on.
    let plainTitle = "QWERTZ (no umlaut keys)"
    checks.check("layout menu: German offers no umlaut keys", german.uiTestTypingMenuTitles.contains(plainTitle))
    checks.check("layout menu: English doesn't", !englishZ.uiTestTypingMenuTitles.contains(plainTitle))
    let (kept, _, _) = makeTypingKeyboard(language: .english, layout: .qwertzWithoutUmlauts)
    checks.check("layout menu: a chosen layout stays listed", kept.uiTestTypingMenuTitles.contains(plainTitle))

    // Switzerland writes ss for ß; held letters are German's alone.
    let (swissGerman, swissGermanProxy, _) = makeTypingKeyboard(language: .german, region: "CH")
    swissGerman.uiTestType("Die Strase ")
    checks.check("de in Switzerland: Strase → Strasse", swissGermanProxy.documentContextBeforeInput == "Die Strasse ")
    let (abroad, abroadProxy, _) = makeTypingKeyboard(language: .german, region: "AT")
    abroad.uiTestType("Die Strase ")
    checks.check("de in Austria: Strase → Straße", abroadProxy.documentContextBeforeInput == "Die Straße ")
    checks.check("held letters: German without umlaut keys", plain.uiTestGeometry?.heldLetters.count == 4)
    checks.check("held letters: none in English", englishZ.uiTestGeometry?.heldLetters.isEmpty == true)

    // Switching the typing language from the keyboard rebuilds the keys.
    let (switching, _, _) = makeTypingKeyboard()
    switching.uiTestPickLanguage(.german)
    switching.view.layoutIfNeeded()
    checks.check("language switch: German keys, QWERTZ by default", String(switching.uiTestLetterRows[0]) == "qwertzuiopü")
    switching.uiTestPickLanguage(.french)
    switching.view.layoutIfNeeded()
    checks.check(
      "language switch: French keys, AZERTY with its apostrophe key by default",
      String(switching.uiTestLetterRows[0]) == "azertyuiop" && String(switching.uiTestLetterRows[1]) == "qsdfghjklm"
        && String(switching.uiTestLetterRows[2]) == "wxcvbn'" && switching.uiTestKey("'") != nil
    )
    switching.uiTestPickLanguage(.spanish)
    switching.view.layoutIfNeeded()
    checks.check(
      "language switch: Spanish keys, QWERTY with ñ after l",
      String(switching.uiTestLetterRows[0]) == "qwertyuiop" && String(switching.uiTestLetterRows[1]) == "asdfghjklñ"
        && switching.uiTestKey("ñ") != nil
    )
    let (spanish, spanishProxy, _) = makeTypingKeyboard(language: .spanish)
    spanish.uiTestType("Tambien ")
    checks.check("es: the accent is put in at the space", spanishProxy.documentContextBeforeInput == "También ")
    checks.check(
      "es: symbol alternates offer ¿, ¡ and « »",
      spanish.uiTestSymbolAlternates(for: "?") == ["\u{00BF}"]
        && spanish.uiTestSymbolAlternates(for: "!") == ["\u{00A1}"]
        && spanish.uiTestSymbolAlternates(for: "\"") == ["\u{00AB}", "\u{00BB}"]
    )
    let (french, frenchProxy, _) = makeTypingKeyboard(language: .french, layout: .azerty)
    french.uiTestType("Cest l'ete aujourd'hui ")
    checks.check(
      "fr: AZERTY apostrophe key inserts smart quote, keeps aujourd’hui, and restores accents (got \(frenchProxy.documentContextBeforeInput ?? "nil"))",
      frenchProxy.documentContextBeforeInput == "C'est l\u{2019}été aujourd\u{2019}hui "
    )
    checks.check(
      "fr: holding AZERTY apostrophe offers curly quotes and backtick",
      Set(french.uiTestLongPressOptions(for: "'")) == Set(["'", "\u{2019}", "\u{2018}", "`"])
    )
    checks.check(
      "fr: symbol alternates offer « » behind \"",
      french.uiTestSymbolAlternates(for: "\"") == ["\u{00AB}", "\u{00BB}"]
    )
    french.uiTestSwitchToNumbers()
    french.uiTestTypeAccent("\u{00AB}")
    french.uiTestType(" ")
    checks.check("fr: Space after typing « from 123 returns to letters", french.uiTestIsLettersMode)

    // Non-French AZERTY has 6 keys on row 3; their width must match rows 1–2.
    let (englishAzerty, _, _) = makeTypingKeyboard(language: .english, layout: .azerty)
    let azertyWidths = englishAzerty.touchTestLetters.map(\.bounds.width)
    checks.check(
      "en/azerty: all 26 letter keys share one width",
      azertyWidths.count == 26 && azertyWidths.allSatisfy { abs($0 - azertyWidths[0]) < 0.5 }
    )

    // Switching language while the emoji panel is open updates its language immediately.
    french.uiTestTapEmojiKey()
    checks.check("emoji panel opens in French", french.uiTestEmojiPanel?.language == .french)
    french.uiTestPickLanguage(.spanish)
    checks.check("switching language updates open emoji panel to Spanish", french.uiTestEmojiPanel?.language == .spanish)

    // Swiss French: è, é and à where German has its umlauts, typed and capitalised like any
    // letter, with no typing help (Swiss French keys stay unassisted).
    let (swiss, swissProxy, _) = makeTypingKeyboard()
    swiss.uiTestPickSwissFrench()
    swiss.view.layoutIfNeeded()
    checks.check(
      "fr_CH: symbol alternates still offer « » behind \"",
      swiss.uiTestSymbolAlternates(for: "\"") == ["\u{00AB}", "\u{00BB}"]
    )
    let swissRows = swiss.uiTestLetterRows
    checks.check(
      "fr_CH rows are QWERTZ with è, é and à",
      String(swissRows[0]) == "qwertzuiopè" && String(swissRows[1]) == "asdfghjkléà" && String(swissRows[2]) == "yxcvbnm"
    )
    let swissLetters = swissRows.flatMap { $0 }
    checks.check("fr_CH has no repeated key", Set(swissLetters).count == swissLetters.count)
    let typedSwissKeys = "èéày".allSatisfy { swiss.uiTestTapLetterKey($0) }
    checks.check(
      "fr_CH types È at a sentence start, then é à y (got \(swissProxy.documentContextBeforeInput ?? "nil"))",
      typedSwissKeys && swissProxy.documentContextBeforeInput == "Èéày"
    )
    swiss.uiTestType(" teh ")
    checks.check(
      "fr_CH: nothing is corrected and nothing suggested (got \(swissProxy.documentContextBeforeInput ?? "nil"))",
      swissProxy.documentContextBeforeInput == "Èéày teh " && swiss.uiTestSuggestions.isEmpty
    )
    swiss.uiTestPickLanguage(.english)
    checks.check(
      "Swiss French → English restores automatic QWERTY and removes the Swiss keys",
      swiss.touchTestLetters.compactMap(\.output).joined() == "qwertyuiopasdfghjklzxcvbnm"
    )

    let (explicitQwerty, _, _) = makeTypingKeyboard(layout: .qwerty)
    explicitQwerty.uiTestPickSwissFrench()
    checks.check(
      "English → Swiss French preserves explicitly chosen QWERTY",
      explicitQwerty.touchTestLetters.compactMap(\.output).joined() == "qwertyuiopèasdfghjkléàzxcvbnm"
    )

    let (laidOut, _, _) = makeTypingKeyboard(swissFrench: true)
    let (english, _, _) = makeTypingKeyboard()
    let swissWidths = laidOut.touchTestLetters.map(\.bounds.width)
    let englishWidth = english.uiTestKey("q")?.bounds.width ?? 0
    checks.check(
      "fr_CH: 29 letter keys of one width, narrower than English (\(swissWidths.first ?? 0) vs \(englishWidth))",
      swissWidths.count == 29 && swissWidths[0] > 10 && swissWidths[0] < englishWidth
        && swissWidths.allSatisfy { abs($0 - swissWidths[0]) < 0.5 }
    )

    let swissDefaults = UserDefaults(suiteName: "keyboard-swiss-french-test")!
    defer { swissDefaults.removePersistentDomain(forName: "keyboard-swiss-french-test") }
    TypingSettings.storeSwissFrench(in: swissDefaults)
    let stored = TypingSettings(defaults: swissDefaults, preferredLanguages: ["en-US"])
    checks.check(
      "stored fr_CH: Swiss keys, French emoji/punctuation, QWERTZ, no typing help",
      stored.swissFrenchKeys && stored.language == .french && stored.layout == .qwertz && !stored.typingHelpEnabled
    )
    TypingSettings.store(layout: .qwerty, in: swissDefaults)
    checks.check("a chosen layout wins for fr_CH", TypingSettings(defaults: swissDefaults).layout == .qwerty)
  }

  do {
    let (swiss, _, _) = makeTypingKeyboard(language: .german, swissFrench: true) {
      $0.autocapitalizationType = .none
    }
    let (german, _, _) = makeTypingKeyboard(language: .german) {
      $0.autocapitalizationType = .none
    }
    let (plain, _, _) = makeTypingKeyboard(language: .german, layout: .qwertzWithoutUmlauts) {
      $0.autocapitalizationType = .none
    }
    checks.check("German without umlaut keys: holding s offers ß", plain.uiTestLongPressOptions(for: "s").contains("ß"))
    for (base, umlaut, alternate): (Character, String, String) in [("a", "ä", "à"), ("o", "ö", "ô"), ("u", "ü", "û")] {
      checks.check(
        "German without umlaut keys: holding \(base) offers \(umlaut)",
        plain.uiTestLongPressOptions(for: base).contains(umlaut) && plain.uiTestKey(Character(umlaut)) == nil
      )
      checks.check(
        "Swiss French with German device language: holding \(base) offers \(umlaut)",
        swiss.uiTestLongPressOptions(for: base).contains(umlaut)
      )
      let germanOptions = german.uiTestLongPressOptions(for: base)
      checks.check(
        "German: holding \(base) offers \(alternate) and keeps \(umlaut) on its dedicated key",
        germanOptions.contains(alternate) && !germanOptions.contains(umlaut) && german.uiTestKey(Character(umlaut)) != nil
      )
    }
  }

  // Every letter key's centre and inner 60% type that key on every layout and width, with a
  // word under way (dynamic hit targets in play).
  for (language, layout) in [
    (TypingLanguage.english, KeyLayoutKind.qwerty), (.german, .qwertz), (.german, .qwertzWithoutUmlauts), (.english, .qwertz),
    (.spanish, .qwerty), (.french, .azerty), (.english, .azerty),
  ] {
    for width: CGFloat in [375, 440] {
      let (keyboard, _, _) = makeTypingKeyboard(language: language, layout: layout, width: width)
      keyboard.uiTestType("th")
      var wrong = 0
      for key in keyboard.touchTestLetters {
        let frame = key.convert(key.bounds, to: keyboard.touchTestRows)
        for (fx, fy) in [(0.5, 0.5), (0.21, 0.21), (0.79, 0.21), (0.21, 0.79), (0.79, 0.79)] {
          let point = CGPoint(x: frame.minX + frame.width * fx, y: frame.minY + frame.height * fy)
          if keyboard.touchTestRows.hitTest(point, with: nil) !== key { wrong += 1 }
        }
      }
      checks.check("\(language.rawValue)/\(layout.rawValue) \(Int(width)) pt: the inner 60% of every key types it", wrong == 0)
    }
  }
  // The same for the Swiss French keys, which have no typing help to lean the targets.
  for width: CGFloat in [360, 402, 440] {
    let (keyboard, _, _) = makeTypingKeyboard(width: width, swissFrench: true)
    var wrong = 0
    for key in keyboard.touchTestLetters {
      let frame = key.convert(key.bounds, to: keyboard.touchTestRows)
      for (fx, fy) in [(0.5, 0.5), (0.21, 0.21), (0.79, 0.21), (0.21, 0.79), (0.79, 0.79)] {
        let point = CGPoint(x: frame.minX + frame.width * fx, y: frame.minY + frame.height * fy)
        if keyboard.touchTestRows.hitTest(point, with: nil) !== key { wrong += 1 }
      }
    }
    checks.check("fr_CH \(Int(width)) pt: the inner 60% of every key types it", keyboard.touchTestLetters.count == 29 && wrong == 0)
  }

  // Dynamic targets: after "th", a touch in the gap between W and E, nearer W, means E.
  do {
    let (keyboard, _, _) = makeTypingKeyboard()
    keyboard.uiTestType("th")
    if let w = keyboard.uiTestKey("w"), let e = keyboard.uiTestKey("e") {
      let wFrame = w.convert(w.bounds, to: keyboard.touchTestRows)
      let eFrame = e.convert(e.bounds, to: keyboard.touchTestRows)
      let point = CGPoint(x: wFrame.maxX + (eFrame.minX - wFrame.maxX) * 0.3, y: wFrame.midY)
      checks.check("after th, the W|E boundary leans to E", keyboard.touchTestRows.hitTest(point, with: nil) === e)
    }
  }

  // Swipe: a path through the keys types the word and a space; backspace removes it whole.
  do {
    let (keyboard, proxy, _) = makeTypingKeyboard()
    if let geometry = keyboard.uiTestGeometry {
      var path: [CGPoint] = []
      let stops = "hello".compactMap { geometry.centres[$0] }
      for (from, to) in zip(stops, stops.dropFirst()) {
        for step in 0..<12 {
          let t = CGFloat(step) / 12
          path.append(CGPoint(x: from.x + (to.x - from.x) * t, y: from.y + (to.y - from.y) * t))
        }
      }
      path.append(stops[stops.count - 1])
      keyboard.uiTestSwipe(path)
      checks.check("swipe types the word and a space", proxy.documentContextBeforeInput == "Hello ")
      keyboard.touchTestTapDelete()
      checks.check("backspace removes a swiped word whole", proxy.documentContextBeforeInput == "")
      keyboard.uiTestTapEmojiKey()
      if let panel = keyboard.uiTestEmojiPanel {
        keyboard.emojiPanelDidTapSearch(panel)
        keyboard.uiTestSwipe(path)
        checks.check("an emoji search swipe edits only the query", panel.searchText.lowercased() == "hello " && proxy.documentContextBeforeInput == "")
      }
    } else {
      checks.check("laid-out geometry is available", false)
    }
    // A fast tap that slid off its key arrives as a very short swipe: it types that key.
    let (sliding, slidingProxy, _) = makeTypingKeyboard()
    if let start = sliding.uiTestGeometry?.centres["h"] {
      sliding.uiTestSwipe([start, CGPoint(x: start.x + 12, y: start.y + 4), CGPoint(x: start.x + 34, y: start.y + 6)])
      checks.check("a short slide types the key it began on", slidingProxy.documentContextBeforeInput == "H")
    }
  }

  do {
    let (keyboard, proxy, _) = makeTypingKeyboard()
    checks.check(
      "assistive activation types a space",
      keyboard.uiTestSpaceKey?.accessibilityActivate() == true && proxy.documentContextBeforeInput == " "
    )
    #if targetEnvironment(simulator)
    // The simulator runs UIApplicationMain, which dispatches UIControl's target actions.
    keyboard.uiTestSpaceKey?.sendActions(for: .touchUpInside)
    checks.check("a touch-free space action types once", proxy.documentContextBeforeInput == "  ")
    #endif
  }

  // Space-bar trackpad.
  do {
    let (keyboard, proxy, feedback) = makeTypingKeyboard { proxy in
      proxy.documentContextBeforeInput = "Hello world"
    }
    let start = CGPoint(x: 200, y: 250)
    // A tap types a space.
    keyboard.uiTestTrackpad { $0.began(at: start, time: 0) }
    keyboard.uiTestTrackpad { $0.ended(at: start, time: 0.08) }
    checks.check("space tap types a space", proxy.documentContextBeforeInput == "Hello world ")
    // A press that slides across the bar still types its space (here the second in a row,
    // so the double-space full stop) and never starts the trackpad.
    keyboard.uiTestTrackpad { $0.began(at: start, time: 1) }
    keyboard.uiTestTrackpad { $0.moved(to: CGPoint(x: 260, y: 250), time: 1.05) }
    keyboard.uiTestTrackpad { $0.ended(at: CGPoint(x: 300, y: 250), time: 1.1) }
    checks.check("a slid press on space types a space and never starts the trackpad", proxy.documentContextBeforeInput == "Hello world. " && proxy.cursorMoves.isEmpty && !keyboard.uiTestLabelsFaded)
    // Hold, then drag left: labels fade, a tick plays, the cursor moves by graphemes.
    let ticks = feedback.ticks
    keyboard.uiTestTrackpad { $0.began(at: start, time: 2) }
    keyboard.uiTestTrackpad { $0.holdTimerFired(time: 2.36) }
    checks.check("hold starts trackpad mode: labels fade with a tick", keyboard.uiTestLabelsFaded && feedback.ticks == ticks + 1)
    keyboard.uiTestTrackpad { $0.moved(to: CGPoint(x: 200 - 22, y: 250), time: 2.6) }
    checks.check("dragging moves the cursor", proxy.cursorMoves.reduce(0, +) == -3)
    keyboard.uiTestTrackpad { $0.ended(at: CGPoint(x: 178, y: 250), time: 2.7) }
    checks.check("lifting ends trackpad mode and leaves the cursor", !keyboard.uiTestLabelsFaded && proxy.cursorMoves.reduce(0, +) == -3)
  }

  // Emoji: the key opens the panel, a pick goes into the document, search takes the keys.
  do {
    let (keyboard, proxy, feedback) = makeTypingKeyboard { proxy in
      proxy.enablesReturnKeyAutomatically = true
    }
    let baseHeight = keyboard.touchTestKeyboardHeight
    checks.check("the bottom row has an emoji key", keyboard.uiTestEmojiKey?.isHidden == false)
    keyboard.uiTestTapEmojiKey()
    keyboard.view.layoutIfNeeded()
    checks.check("the emoji key opens the panel", keyboard.uiTestEmojiShown)
    checks.check(
      "emoji panel covers the toolbar and grows portrait height",
      keyboard.touchTestToolbar.alpha == 0 && !keyboard.touchTestToolbar.isUserInteractionEnabled
        && keyboard.touchTestToolbar.accessibilityElementsHidden
        && keyboard.touchTestHeightConstant == baseHeight + EmojiPanelView.portraitExtraHeight
    )
    if let panel = keyboard.uiTestEmojiPanel {
      let portraitMetrics = EmojiPanelView.gridMetrics(for: CGSize(width: 402, height: 176), isSearching: false)
      let landscapeMetrics = EmojiPanelView.gridMetrics(for: CGSize(width: 852, height: 96), isSearching: false)
      let searchMetrics = EmojiPanelView.gridMetrics(for: CGSize(width: 402, height: 46), isSearching: true)
      checks.check(
        "portrait emoji grid fits 4 spacious rows (\(String(describing: portraitMetrics)))",
        portraitMetrics.map { $0.rows == 4 && $0.cellHeight >= 42 && $0.cellWidth >= 50 && $0.fontSize >= 33 } == true
      )
      checks.check(
        "landscape emoji grid fits 2 spacious rows (\(String(describing: landscapeMetrics)))",
        landscapeMetrics.map { $0.rows == 2 && $0.cellHeight >= 42 } == true
      )
      checks.check(
        "search emoji grid uses a single spacious row and zero size returns nil",
        searchMetrics.map { $0.rows == 1 && $0.cellWidth >= 50 && $0.cellHeight >= 44 } == true
          && EmojiPanelView.gridMetrics(for: .zero, isSearching: false) == nil
      )
      // Section selection edge cases: empty Recents ignored, valid jump fires once, duplicate ignored.
      let ticksBefore = feedback.ticks
      panel.selectSection(0, animated: false, haptic: true)
      checks.check("empty recents tab is ignored with no haptic", panel.selectedSection == 1 && feedback.ticks == ticksBefore)
      panel.selectSection(5, animated: false, haptic: true)
      checks.check(
        "selecting a category updates selectedSection, header, and fires feedback once",
        panel.selectedSection == 5 && panel.currentSectionTitle == "TRAVEL & PLACES" && feedback.ticks == ticksBefore + 1
      )
      panel.selectSection(5, animated: false, haptic: true)
      checks.check("re-selecting the same category fires no extra feedback", feedback.ticks == ticksBefore + 1)
      panel.selectSection(99, animated: false, haptic: true)
      checks.check("out-of-bounds category is ignored", panel.selectedSection == 5 && feedback.ticks == ticksBefore + 1)

      // Auto-return field is still EMPTY here: verify Return is disabled before search,
      // enabled during search, dismisses search without inserting "\n", and re-disables after.
      checks.check("auto-return field starts with return disabled while empty", keyboard.uiTestReturnDisabled)
      keyboard.emojiPanelDidTapSearch(panel)
      checks.check(
        "return enables during emoji search on an empty auto-return field",
        !keyboard.uiTestReturnDisabled && !keyboard.touchTestReturn.accessibilityTraits.contains(.notEnabled)
      )
      keyboard.uiTestType("piz")
      checks.check(
        "search takes the letter keys, not the document",
        keyboard.uiTestEmojiSearching && panel.searchText.lowercased() == "piz" && proxy.documentContextBeforeInput == ""
      )
      keyboard.uiTestTapReturn()
      checks.check(
        "return during emoji search exits search without inserting newline and resets header/tab",
        !keyboard.uiTestEmojiSearching && keyboard.uiTestEmojiShown && proxy.documentContextBeforeInput == ""
          && keyboard.uiTestReturnDisabled && panel.selectedSection == 1 && panel.currentSectionTitle == "SMILEYS & PEOPLE"
      )

      // VoiceOver accessibility checks: cancel button is a sibling of searchField (not trapped inside),
      // category tabs activate enabled sections and reject disabled Recents, delete activates cleanly.
      let cancelButton = panel.subviews.compactMap { $0 as? UIButton }.first { $0.accessibilityLabel == "Cancel" }
      checks.check(
        "cancel search button is a direct sibling of searchField with accessibilityLabel",
        cancelButton != nil && cancelButton?.superview === panel
      )
      if let strip = panel.subviews.flatMap(\.subviews).first(where: { ($0.accessibilityElements?.count ?? 0) == 9 }),
        let tabs = strip.accessibilityElements as? [UIButton]
      {
        checks.check(
          "VoiceOver category tabs reject empty Recents and activate Animals",
          !tabs[0].accessibilityActivate() && tabs[0].accessibilityTraits.contains(.notEnabled)
            && tabs[2].accessibilityActivate() && panel.selectedSection == 2
        )
      } else {
        checks.check("category strip exposes 9 VoiceOver tab elements", false)
      }

      keyboard.emojiPanel(panel, didPick: "🍕")
      checks.check("a picked emoji is typed", proxy.documentContextBeforeInput == "🍕")
      if let deleteBtn = panel.subviews.flatMap(\.subviews).compactMap({ $0 as? UIButton })
        .first(where: { $0.accessibilityLabel == "Delete" })
      {
        checks.check(
          "VoiceOver activation on emoji delete removes backward",
          deleteBtn.accessibilityActivate() && proxy.documentContextBeforeInput == ""
        )
      }

      // Tapping the emoji key while searching returns to the emoji browser.
      keyboard.emojiPanelDidTapSearch(panel)
      keyboard.uiTestTapEmojiKey()
      checks.check(
        "tapping emoji key during search returns to full emoji browser",
        !keyboard.uiTestEmojiSearching && keyboard.uiTestEmojiShown && keyboard.touchTestToolbar.alpha == 0
          && keyboard.touchTestHeightConstant == baseHeight + EmojiPanelView.portraitExtraHeight
      )
      // Re-entering search and dismissing via recording directly tears down search + restores toolbar.
      keyboard.emojiPanelDidTapSearch(panel)
      keyboard.uiTestShowRecording()
      checks.check(
        "recording from emoji search dismisses panel and restores toolbar and height",
        keyboard.touchTestCanvasShown && !keyboard.uiTestEmojiShown && !keyboard.uiTestEmojiSearching
          && panel.superview == nil && keyboard.touchTestToolbar.alpha == 1
          && keyboard.touchTestHeightConstant == baseHeight
      )
    }

    // Haptics disabled: category scrubbing triggers zero feedback ticks.
    let (quietBoard, _, quietFeedback) = makeTypingKeyboard(haptics: false)
    quietBoard.uiTestTapEmojiKey()
    if let quietPanel = quietBoard.uiTestEmojiPanel {
      let before = quietFeedback.ticks
      quietPanel.selectSection(4, animated: false, haptic: true)
      checks.check("haptics disabled fires no feedback on category selection", quietPanel.selectedSection == 4 && quietFeedback.ticks == before)
    }

    // Opening emoji from 123 and tapping ABC returns to letters.
    let (fromNumbers, _, _) = makeTypingKeyboard()
    fromNumbers.uiTestSwitchToNumbers()
    fromNumbers.uiTestTapEmojiKey()
    if let panel = fromNumbers.uiTestEmojiPanel {
      fromNumbers.emojiPanelDidTapLetters(panel)
      checks.check("ABC from numbers-opened emoji panel returns to letters", fromNumbers.uiTestIsLettersMode && !fromNumbers.uiTestEmojiShown)
    }

    // Switching to numberPad or URL dismisses emoji; twitter keeps it open; full-access panel & disappear dismiss it.
    let (fieldSwitch, fieldProxy, _) = makeTypingKeyboard()
    fieldSwitch.uiTestTapEmojiKey()
    fieldProxy.keyboardType = .numberPad
    fieldSwitch.touchTestTextDidChange()
    checks.check(
      "switching to numberPad dismisses the emoji panel and restores toolbar",
      !fieldSwitch.uiTestEmojiShown && fieldSwitch.uiTestNumberPadShown && fieldSwitch.touchTestToolbar.alpha == 1
    )

    let (urlSwitch, urlProxy, _) = makeTypingKeyboard()
    urlSwitch.uiTestTapEmojiKey()
    urlProxy.keyboardType = .URL
    urlSwitch.touchTestTextDidChange()
    checks.check("switching to URL dismisses the emoji panel", !urlSwitch.uiTestEmojiShown && urlSwitch.touchTestToolbar.alpha == 1)

    let (twitterBoard, _, _) = makeTypingKeyboard { $0.keyboardType = .twitter }
    twitterBoard.uiTestSwitchToNumbers()
    twitterBoard.uiTestTapEmojiKey()
    twitterBoard.touchTestTextDidChange()
    checks.check("twitter field keeps emoji panel open across textDidChange", twitterBoard.uiTestEmojiShown)

    let (fullAccessBoard, _, _) = makeTypingKeyboard()
    fullAccessBoard.uiTestTapEmojiKey()
    fullAccessBoard.uiTestShowFullAccessPanel()
    checks.check("showing full access panel dismisses the emoji panel", !fullAccessBoard.uiTestEmojiShown)

    let (disappearBoard, _, _) = makeTypingKeyboard()
    disappearBoard.uiTestTapEmojiKey()
    disappearBoard.viewWillDisappear(false)
    checks.check(
      "viewWillDisappear dismisses the emoji panel and restores toolbar",
      !disappearBoard.uiTestEmojiShown && disappearBoard.touchTestToolbar.alpha == 1
    )

    // Row suggestion bar style: suggestionBar hides behind emoji panel (browsing and search) without double-growing height.
    let (rowBoard, _, _) = makeTypingKeyboard(barStyle: .row)
    let rowBaseHeight = rowBoard.uiTestContentHeight
    rowBoard.uiTestTapEmojiKey()
    rowBoard.view.layoutIfNeeded()
    checks.check(
      "row barStyle hides suggestionBar behind emoji panel without double-growing height",
      rowBoard.uiTestSuggestionBar.alpha == 0 && !rowBoard.uiTestSuggestionBar.isUserInteractionEnabled
        && rowBoard.uiTestSuggestionBar.accessibilityElementsHidden
        && rowBoard.touchTestHeightConstant == rowBaseHeight
    )
    if let panel = rowBoard.uiTestEmojiPanel {
      rowBoard.emojiPanelDidTapSearch(panel)
      checks.check(
        "row barStyle keeps suggestionBar hidden during emoji search without double-growing height",
        rowBoard.uiTestSuggestionBar.alpha == 0 && rowBoard.touchTestRows.alpha == 1
          && rowBoard.touchTestHeightConstant == rowBaseHeight
      )
      rowBoard.emojiPanelDidTapLetters(panel)
      checks.check(
        "closing emoji panel in row barStyle restores suggestionBar",
        rowBoard.uiTestSuggestionBar.alpha == 1 && rowBoard.uiTestSuggestionBar.isUserInteractionEnabled
          && !rowBoard.uiTestSuggestionBar.accessibilityElementsHidden
      )
    }

    // Landscape browsing adds no portraitExtraHeight.
    do {
      let (landscapeBoard, _, _) = makeTypingKeyboard(width: 852)
      TestEnvironment.landscape = true
      defer { TestEnvironment.landscape = false }
      landscapeBoard.view.setNeedsLayout()
      landscapeBoard.view.layoutIfNeeded()
      let landscapeBaseHeight = landscapeBoard.touchTestKeyboardHeight
      landscapeBoard.uiTestTapEmojiKey()
      checks.check(
        "landscape emoji browsing adds no portraitExtraHeight",
        landscapeBoard.touchTestIsLandscape && landscapeBoard.touchTestHeightConstant == landscapeBaseHeight
      )
    }

    // iPhone Duo: landscape and wide inner portrait add no portraitExtraHeight; closed portrait
    // does, and emoji search disables the mic key so hidden-topBar actions cannot fire.
    do {
      let duoCases: [(String, CGSize, CGFloat, Bool, Bool, Bool)] = [
        ("closedPortrait", CGSize(width: 466, height: 678), 452, false, false, true),
        ("closedLandscape", CGSize(width: 678, height: 466), 528, false, true, false),
        ("openPortrait", CGSize(width: 669, height: 951), 655, true, false, false),
        ("openLandscape", CGSize(width: 951, height: 669), 801, true, false, false),
      ]
      for (name, screen, width, regularWidth, landscape, expectsExtra) in duoCases {
        let (duoBoard, _, _) = makeTypingKeyboard(width: width) { _ in }
        TestEnvironment.globe = true
        TestEnvironment.regularWidth = regularWidth
        TestEnvironment.landscape = landscape
        TestEnvironment.screen = screen
        defer {
          TestEnvironment.globe = false
          TestEnvironment.regularWidth = false
          TestEnvironment.landscape = false
          TestEnvironment.screen = TestEnvironment.phoneScreen
        }
        duoBoard.view.setNeedsLayout()
        duoBoard.view.layoutIfNeeded()
        let base = duoBoard.touchTestKeyboardHeight
        duoBoard.uiTestTapEmojiKey()
        let expected = base + (expectsExtra ? EmojiPanelView.portraitExtraHeight : 0)
        checks.check(
          "iPhone Duo \(name): emoji browsing height (\(duoBoard.touchTestHeightConstant ?? -1) vs \(expected))",
          duoBoard.touchTestDuo == name && duoBoard.touchTestHeightConstant == expected
        )
        if name == "closedPortrait", let panel = duoBoard.uiTestEmojiPanel {
          let direct = FakeDirectDictation()
          direct.hasHeldDictation = true
          duoBoard.touchTestUseDirect(direct)
          duoBoard.touchTestRefreshPill()
          duoBoard.emojiPanelDidTapSearch(panel)
          let micDisabledInSearch = duoBoard.touchTestMicKey?.accessibilityTraits.contains(.notEnabled) == true
          let insertsBefore = direct.heldInserts
          duoBoard.touchTestTapMicKey()
          let skippedInSearch = direct.heldInserts == insertsBefore
          duoBoard.emojiPanelDidCancelSearch(panel)
          let micEnabledAfterSearch = duoBoard.touchTestMicKey?.accessibilityTraits.contains(.notEnabled) == false
          checks.check(
            "iPhone Duo emoji search: mic key disables and ignores taps until search ends",
            micDisabledInSearch && skippedInSearch && micEnabledAfterSearch
          )
        }
      }
    }

    let (url, _, _) = makeTypingKeyboard { $0.keyboardType = .URL }
    checks.check("URL field: no emoji key", url.uiTestEmojiKey?.isHidden == true)
  }

  // The German rows (eleven keys) and English on QWERTZ pass the same routing checks as
  // QWERTY at the smallest and largest phones, in both orientations: no tap is dropped and
  // every key takes the touches nearest to it.
  // On the Mac runner, like the QWERTY sweeps: a view with no screen has whole-point pixels,
  // which the sweep's edge sampling assumes.
  #if !targetEnvironment(simulator)
  for (name, language, layout) in [
    ("German QWERTZ", TypingLanguage.german, KeyLayoutKind.qwertz),
    ("German QWERTZ without umlaut keys", .german, .qwertzWithoutUmlauts),
    ("English QWERTZ", .english, .qwertz),
    ("Spanish QWERTY", .spanish, .qwerty),
    ("French AZERTY", .french, .azerty),
    ("English AZERTY", .english, .azerty),
  ] {
    let defaults = KeyboardTypingTestDefaults()
    TypingSettings.store(language: language, in: defaults)
    TypingSettings.store(layout: layout, in: defaults)
    let prepare: (KeyboardViewController) -> Void = {
      $0.typingPreferencesOverride = (defaults, [language.rawValue], nil)
    }
    KeyboardTouchTests.checkProductionLayout("\(name) portrait with globe", width: 375, globe: true, prepare: prepare, &checks)
    KeyboardTouchTests.checkProductionLayout("\(name) portrait", width: 440, prepare: prepare, &checks)
    KeyboardTouchTests.checkProductionLayout("\(name) landscape with globe", width: 667, globe: true, landscape: true, prepare: prepare, &checks)
    KeyboardTouchTests.checkProductionLayout("\(name) landscape", width: 956, landscape: true, prepare: prepare, &checks)
  }
  #endif

  // Number pad fields get a pad.
  do {
    let (keyboard, proxy, _) = makeTypingKeyboard { $0.keyboardType = .numberPad }
    checks.check("number pad shows for a numberPad field", keyboard.uiTestNumberPadShown && keyboard.uiTestPadKey("5") != nil)
    keyboard.uiTestTapPad("5")
    keyboard.uiTestTapPad("0")
    checks.check("pad keys type digits", proxy.documentContextBeforeInput == "50")
    let (decimal, _, _) = makeTypingKeyboard { $0.keyboardType = .decimalPad }
    checks.check("decimal pad has a decimal key", decimal.uiTestPadKey(Locale.current.decimalSeparator ?? ".") != nil)
    let (phone, _, _) = makeTypingKeyboard { $0.keyboardType = .phonePad }
    checks.check("phone pad has a + key", phone.uiTestPadKey("+") != nil)
    let (text, _, _) = makeTypingKeyboard()
    checks.check("text fields keep the letter keys", !text.uiTestNumberPadShown)
  }

  // Moving to another field. iOS can tear down the old field's document interface after
  // textWillChange; reading its traits later crashed the keyboard (SIGSEGV in
  // _UITextDocumentInterface, 2026-11-24). Traits are read only during textDidChange.
  do {
    let (keyboard, proxy, _) = makeTypingKeyboard()
    // The keyboard's own setup (the typing engine loads on its first suggestion refresh)
    // reads the field once; let it finish before counting.
    RunLoop.main.run(until: Date().addingTimeInterval(0.6))
    proxy.resetTraitReads()
    RunLoop.main.run(until: Date().addingTimeInterval(0.6))
    let idleReads = proxy.traitReads
    proxy.resetTraitReads()
    keyboard.touchTestTextWillChange()
    RunLoop.main.run(until: Date().addingTimeInterval(0.6))
    // Counted on the Mac only: in the simulator the keyboard sits in a real window, and
    // UIKit's own appearance and field callbacks read the traits on their own schedule.
    #if !targetEnvironment(simulator)
    checks.check(
      "textWillChange reads no field traits, now or later (\(proxy.traitReads), idle \(idleReads))",
      idleReads == 0 && proxy.traitReads == 0
    )
    #endif
    proxy.keyboardType = .numberPad
    keyboard.touchTestTextWillChange()
    keyboard.touchTestTextDidChange()
    keyboard.uiTestPump()
    checks.check("moving to a number field shows the pad through textDidChange", keyboard.uiTestNumberPadShown)
  }
}

private extension KeyboardViewController {
  /// A character typed as a symbol key would type it, without the space bar's own rules.
  func typeTextForTest(_ text: String) {
    typeText(text)
    refreshAfterEdit()
    uiTestPump()
  }
}

// MARK: - Screenshots

/// Renders the keyboard to PNGs for the visual review: one per device size, layout,
/// appearance and state, named like the Apple reference shots.
@MainActor
private enum KeyboardScreenshots {
  struct Device {
    let name: String
    let width: CGFloat
    let landscape: Bool
    let globe: Bool
  }

  static let devices = [
    Device(name: "se", width: 375, landscape: false, globe: true),
    Device(name: "se", width: 667, landscape: true, globe: true),
    Device(name: "promax", width: 440, landscape: false, globe: false),
    Device(name: "promax", width: 956, landscape: true, globe: false),
  ]

  /// In the simulator harness: a real window, so appearance and fonts are the device's own.
  static var hostWindow: UIWindow?
  private static var hostKeyboard: KeyboardViewController?

  /// `devicePrefix` limits the run to one device's sizes ("se" on the SE simulator).
  static func render(to directory: URL, devicePrefix: String? = nil) {
    try? FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
    let layouts: [(String, TypingLanguage, KeyLayoutKind)] = [
      ("en", .english, .qwerty), ("de", .german, .qwertz),
      ("de-no-umlauts", .german, .qwertzWithoutUmlauts), ("en-qwertz", .english, .qwertz),
      ("zh", .chinese, .qwerty),
    ]
    for device in devices where devicePrefix == nil || device.name == devicePrefix {
      for (layoutName, language, layout) in layouts {
        for dark in [false, true] {
          var states = ["rest", "typing"]
          if layoutName == "en" { states += ["numbers", "symbols", "emoji", "numberpad", "row-rest", "row-typing", "accents"] }
          for state in states {
            let image = shot(device: device, language: language, layout: layout, dark: dark, state: state)
            let orientation = device.landscape ? "landscape" : "portrait"
            let name = "\(device.name)-\(layoutName)-\(dark ? "dark" : "light")-\(orientation)-\(state).png"
            try? image.pngData()?.write(to: directory.appendingPathComponent(name))
          }
        }
      }
    }
    print("Screenshots written to \(directory.path)")
  }

  static func shot(device: Device, language: TypingLanguage, layout: KeyLayoutKind, dark: Bool, state: String) -> UIImage {
    TestEnvironment.reset()
    #if targetEnvironment(simulator)
    TestEnvironment.screen = nil
    #endif
    TestEnvironment.globe = device.globe
    TestEnvironment.landscape = device.landscape
    let defaults = KeyboardTypingTestDefaults()
    TypingSettings.store(language: language, in: defaults)
    TypingSettings.store(layout: layout, in: defaults)
    let barStyle: SuggestionBarStyle = state.hasPrefix("row") ? .row : .strip
    defaults.set(barStyle.rawValue, forKey: TypingSettings.barStyleKey)
    KeyboardViewController.typingResourcesOverride = typingResources
    let proxy = TestTextProxy()
    proxy.tracksText = true
    proxy.documentContextBeforeInput = ""
    if state == "numberpad" { proxy.keyboardType = .numberPad }
    TestEnvironment.proxy = proxy
    let page: TestPage = state == "numbers" ? .numbers : (state == "symbols" ? .symbols : .letters)
    hostWindow?.overrideUserInterfaceStyle = dark ? .dark : .light
    let keyboard = KeyboardViewController.makeLaidOutKeyboard(width: device.width, page: page) {
      $0.typingPreferencesOverride = (defaults, [language.rawValue], nil)
      $0.overrideUserInterfaceStyle = dark ? .dark : .light
      // In a window before its keys are built, so every colour resolves for the appearance.
      // Its view only: as a child controller the keyboard would ask its parent for the host
      // app with private keys that only a real keyboard host answers.
      if let root = hostWindow?.rootViewController {
        root.view.subviews.forEach { $0.removeFromSuperview() }
        root.view.addSubview($0.view)
      }
    }
    hostKeyboard = keyboard
    keyboard.viewWillAppear(false)
    keyboard.uiTestSyncGeometry()
    switch state {
    case "typing", "row-typing":
      keyboard.uiTestType(language == .chinese ? "nihaoma" : (language == .german ? "Hal" : "Hel"))
    case "emoji": keyboard.uiTestTapEmojiKey()
    case "accents": keyboard.uiTestShowAccents(for: "e")
    default: break
    }
    keyboard.uiTestPump()
    let height = keyboard.view.systemLayoutSizeFitting(
      CGSize(width: device.width, height: 0), withHorizontalFittingPriority: .required,
      verticalFittingPriority: .fittingSizeLevel
    ).height
    keyboard.view.frame = CGRect(x: 0, y: 0, width: device.width, height: height)
    keyboard.view.layoutIfNeeded()
    keyboard.uiTestPump()

    // The view is transparent: iOS draws its keyboard glass behind it. Apple's measured
    // backdrop stands in, with the 17pt of glass iOS 26 draws above the view in portrait.
    let traits = UITraitCollection(userInterfaceStyle: dark ? .dark : .light)
    // Off-window, views made before the appearance override keep the colours they first
    // resolved; on a device the trait change redraws them. Redraw by hand here.
    func redraw(_ view: UIView) {
      view.overrideUserInterfaceStyle = dark ? .dark : .light
      if let label = view as? UILabel {
        let color = label.textColor
        label.textColor = nil
        label.textColor = color
      }
      if let color = view.backgroundColor {
        view.backgroundColor = nil
        view.backgroundColor = color
      }
      view.tintColorDidChange()
      view.setNeedsDisplay()
      view.subviews.forEach(redraw)
    }
    traits.performAsCurrent { redraw(keyboard.view) }
    // The emoji are a web page, loaded and drawn in WebKit's process: wait for it and ask
    // WebKit for its picture, since a layer render sees none of it. Only in a real window.
    var emoji: (image: UIImage, frame: CGRect)?
    if state == "emoji", hostWindow != nil, let panel = keyboard.uiTestEmojiPanel {
      let deadline = Date().addingTimeInterval(10)
      while !panel.isContentReady, Date() < deadline { keyboard.uiTestPump() }
      RunLoop.main.run(until: Date().addingTimeInterval(0.3))
      var answered = false
      panel.snapshotContent { image, frame in
        if let image { emoji = (image, panel.convert(frame, to: keyboard.view)) }
        answered = true
      }
      while !answered, Date() < deadline { keyboard.uiTestPump() }
    }
    let glassAbove: CGFloat = device.landscape ? 0 : 17
    let size = CGSize(width: device.width, height: height + glassAbove)
    let format = UIGraphicsImageRendererFormat()
    format.scale = min(3, floor(1200 / device.width * 4) / 4)
    format.opaque = true
    return UIGraphicsImageRenderer(size: size, format: format).image { context in
      let backdrop = dark ? UIColor(white: 23 / 255, alpha: 1) : UIColor(red: 226 / 255, green: 228 / 255, blue: 232 / 255, alpha: 1)
      backdrop.setFill()
      context.fill(CGRect(origin: .zero, size: size))
      context.cgContext.translateBy(x: 0, y: glassAbove)
      traits.performAsCurrent { keyboard.view.layer.render(in: context.cgContext) }
      emoji?.image.draw(in: emoji?.frame ?? .zero)
    }
  }
}

private extension KeyboardViewController {
  func uiTestShowAccents(for letter: Character) {
    guard let key = uiTestKey(letter) else { return }
    let accents = letterAccents(for: letter)
    accentPopup.show(
      ([letter] + accents).map { String($0) },
      font: metrics.keycaps.lowercase,
      keyFrame: key.convert(key.bounds, to: rootStack),
      container: rootStack.layoutMarginsGuide.layoutFrame,
      cornerRadius: metrics.keyCornerRadius
    )
  }
}
