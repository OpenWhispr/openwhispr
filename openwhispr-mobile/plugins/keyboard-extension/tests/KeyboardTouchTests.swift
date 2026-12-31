// The runner appends this to KeyboardViewController.swift so private production
// types remain private while the tests exercise the actual UIKit implementation.

/// What the keyboard reads from iOS, stubbed: Mac Catalyst, where these tests run, is an
/// iPad in regular size classes with no text field behind the keyboard.
@MainActor
private enum TestEnvironment {
  /// needsInputModeSwitchKey: true on iPhones with a Home button.
  static var globe = false
  /// A compact vertical size class: a phone in landscape.
  static var landscape = false
  static var tablet = false
  /// A regular horizontal size class: iPad, or iPhone Duo's inner display on a phone idiom.
  static var regularWidth = false
  /// The screen the keyboard is on: an iPhone SE's unless a test says otherwise, since the Mac
  /// these tests run on has a screen no iPhone has. Nil, before the first reset, is the real one.
  nonisolated static let phoneScreen = CGSize(width: 375, height: 667)
  static var screen: CGSize?
  static var proxy = TestTextProxy()
  /// hasFullAccess: on, as Mac Catalyst reports it (off would cover the keys with the Full
  /// Access panel).
  static var fullAccess = true

  static func install() {
    func stub(_ cls: AnyClass, _ selector: Selector, _ block: Any) {
      method_setImplementation(class_getInstanceMethod(cls, selector)!, imp_implementationWithBlock(block))
    }
    let globeStub: @convention(block) (AnyObject) -> Bool = { _ in MainActor.assumeIsolated { globe } }
    stub(UIInputViewController.self, #selector(getter: UIInputViewController.needsInputModeSwitchKey), globeStub)
    let proxyStub: @convention(block) (AnyObject) -> AnyObject = { _ in MainActor.assumeIsolated { proxy } }
    stub(UIInputViewController.self, #selector(getter: UIInputViewController.textDocumentProxy), proxyStub)
    let sizeClassStub: @convention(block) (AnyObject) -> UIUserInterfaceSizeClass = { _ in
      MainActor.assumeIsolated { landscape ? .compact : .regular }
    }
    stub(UITraitCollection.self, #selector(getter: UITraitCollection.verticalSizeClass), sizeClassStub)
    let widthClassStub: @convention(block) (AnyObject) -> UIUserInterfaceSizeClass = { _ in
      MainActor.assumeIsolated { regularWidth || tablet ? .regular : .compact }
    }
    stub(UITraitCollection.self, #selector(getter: UITraitCollection.horizontalSizeClass), widthClassStub)
    let idiomStub: @convention(block) (AnyObject) -> UIUserInterfaceIdiom = { _ in
      MainActor.assumeIsolated { tablet ? .pad : .phone }
    }
    stub(UIDevice.self, #selector(getter: UIDevice.userInterfaceIdiom), idiomStub)
    stub(UITraitCollection.self, #selector(getter: UITraitCollection.userInterfaceIdiom), idiomStub)
    typealias BoundsGetter = @convention(c) (AnyObject, Selector) -> CGRect
    let boundsSelector = #selector(getter: UIScreen.bounds)
    let realBounds = unsafeBitCast(
      method_getImplementation(class_getInstanceMethod(UIScreen.self, boundsSelector)!), to: BoundsGetter.self
    )
    let screenStub: @convention(block) (AnyObject) -> CGRect = { receiver in
      if Thread.isMainThread, let size = MainActor.assumeIsolated({ screen }) {
        return CGRect(origin: .zero, size: size)
      }
      return realBounds(receiver, boundsSelector)
    }
    stub(UIScreen.self, boundsSelector, screenStub)
    let fullAccessStub: @convention(block) (AnyObject) -> Bool = { _ in MainActor.assumeIsolated { fullAccess } }
    stub(UIInputViewController.self, #selector(getter: UIInputViewController.hasFullAccess), fullAccessStub)
  }

  static func reset() {
    globe = false
    landscape = false
    tablet = false
    regularWidth = false
    screen = phoneScreen
    proxy = TestTextProxy()
    fullAccess = true
  }
}

/// Stands in for DirectDictationRuntime: records what the keyboard asks of it.
@MainActor
private final class FakeDirectDictation: DirectDictationControlling {
  var requiresDocumentID = false
  private var recordEligible = true
  private var assistEligible = false
  private(set) var assistEligibilityReads = 0
  private(set) var passiveRecordEligibilityReads = 0
  var canRecordHere: Bool {
    get { recordEligible && (!requiresDocumentID || readDocumentID?() != nil) }
    set { recordEligible = newValue }
  }
  var canRecordHereWithoutPreparing: Bool {
    passiveRecordEligibilityReads += 1
    return canRecordHere
  }
  var canAssistHere: Bool {
    get {
      assistEligibilityReads += 1
      return assistEligible && (!requiresDocumentID || readDocumentID?() != nil)
    }
    set { assistEligible = newValue }
  }
  var assistantNeedsSetup = false
  var assistantNeedsSignIn = false
  var isAssistantTurn = false
  var assistantResult: DirectAssistantResult?
  var onAssistantResult: ((DirectAssistantResult) -> Void)?
  var onAssistantFailure: ((DirectFailure) -> Void)?
  var nextRegenerateFailure: DirectFailure?
  var nextStartAssistantFailure: DirectFailure?
  func selectAssistantVersion(_ index: Int, sessionId: String) {
    guard let result = assistantResult, result.sessionId == sessionId else { return }
    assistantResult = DirectAssistantResult(sessionId: sessionId, versions: result.versions, activeIndex: index)
  }
  func dismissAssistant(sessionId: String) {
    if assistantResult?.sessionId == sessionId { assistantResult = nil }
  }
  func startAssistant(field: DirectAssistantField, followUpOf sessionId: String?) -> DirectFailure? {
    if let failure = nextStartAssistantFailure {
      nextStartAssistantFailure = nil
      return failure
    }
    isAssistantTurn = true
    push(.recording)
    return nil
  }
  func regenerateAssistant(sessionId: String) -> DirectFailure? {
    if let failure = nextRegenerateFailure {
      nextRegenerateFailure = nil
      return failure
    }
    isAssistantTurn = true
    push(.writing)
    return nil
  }
  var readDocumentID: (() -> UUID?)?
  var readContextBefore: (() -> String?)?
  var hasHeldDictation = false
  var onHeldChange: (() -> Void)?
  var heldInserts = 0
  var heldDiscards = 0
  func insertHeld() { heldInserts += 1 }
  func discardHeld() { heldDiscards += 1 }
  func fieldChanged() {}
  var state: DirectDictationState = .idle
  var isStartingOverBluetooth = false
  var onStateChange: ((DirectDictationState) -> Void)?
  var onLevel: ((Float) -> Void)?
  var onText: ((String) -> Void)?
  var onLocalModelLog: ((String) -> Void)?
  var onCaptureLog: ((String) -> Void)?
  var onLocalModelReadyChange: (() -> Void)?
  var attaches = 0
  /// What `attaches` was when the last `start()` ran.
  var attachesAtStart: Int?
  var starts = 0
  var startHook: (() -> Void)?
  var confirms = 0
  var cancels = 0
  var appears = 0
  var disappears = 0
  var warmUps = 0
  var prepareCaptures = 0
  var cancelPreparedCaptures = 0
  var releases = 0

  func attach(to view: UIView) { attaches += 1 }
  func warmUp() { warmUps += 1 }
  func prepareCapture() { prepareCaptures += 1 }
  func cancelPreparedCapture() { cancelPreparedCaptures += 1 }
  func releaseLocalModelWhenIdle() { releases += 1 }
  func start() {
    starts += 1
    attachesAtStart = attaches
    startHook?()
  }
  func confirm() { confirms += 1 }
  func cancel() { cancels += 1 }
  func keyboardWillDisappear() { disappears += 1 }
  func keyboardDidAppear() { appears += 1 }

  func push(_ next: DirectDictationState) {
    if next == .idle { isAssistantTurn = false }
    state = next
    onStateChange?(next)
  }
}

/// The field behind the keyboard.
private final class TestTextProxy: NSObject, UITextDocumentProxy {
  var documentContextBeforeInput: String?
  var documentContextAfterInput: String?
  var selectedText: String?
  var documentInputMode: UITextInputMode?
  var documentIdentifier = UUID()
  /// Simulates an early UIKit appearance before the host field's identifier is connected.
  var hidesDocumentIdentifier = false
  override func value(forKey key: String) -> Any? {
    if key == "documentIdentifier", hidesDocumentIdentifier { return nil }
    return super.value(forKey: key)
  }
  var hasText = false
  // Counted, so a test can tell whether the keyboard reads the field's traits.
  private(set) var traitReads = 0
  private var storedKeyboardType: UIKeyboardType = .default
  private var storedReturnKeyType: UIReturnKeyType = .default
  private var storedEnablesReturnKeyAutomatically = false
  var keyboardType: UIKeyboardType {
    get { traitReads += 1; return storedKeyboardType }
    set { storedKeyboardType = newValue }
  }
  var returnKeyType: UIReturnKeyType {
    get { traitReads += 1; return storedReturnKeyType }
    set { storedReturnKeyType = newValue }
  }
  var enablesReturnKeyAutomatically: Bool {
    get { traitReads += 1; return storedEnablesReturnKeyAutomatically }
    set { storedEnablesReturnKeyAutomatically = newValue }
  }
  func resetTraitReads() { traitReads = 0 }
  var autocapitalizationType: UITextAutocapitalizationType = .sentences
  var smartQuotesType: UITextSmartQuotesType = .default
  var isSecureTextEntry = false
  var autocorrectionType: UITextAutocorrectionType = .default
  var spellCheckingType: UITextSpellCheckingType = .default
  var textContentType: UITextContentType!
  private(set) var inserted = [String]()
  private(set) var deletes = 0
  private(set) var cursorMoves = [Int]()
  /// A field that reports its text at once: inserts and deletes change the text before
  /// the cursor. Off, the proxy is a host that reports nothing by itself, as most tests need.
  var tracksText = false

  func adjustTextPosition(byCharacterOffset offset: Int) {
    cursorMoves.append(offset)
    guard tracksText else { return }
    // UTF-16 units, as hosts count them.
    var before = Array((documentContextBeforeInput ?? "").utf16)
    var after = Array((documentContextAfterInput ?? "").utf16)
    if offset < 0 {
      let moved = min(-offset, before.count)
      after.insert(contentsOf: before.suffix(moved), at: 0)
      before.removeLast(moved)
    } else {
      let moved = min(offset, after.count)
      before.append(contentsOf: after.prefix(moved))
      after.removeFirst(moved)
    }
    documentContextBeforeInput = String(utf16CodeUnits: before, count: before.count)
    documentContextAfterInput = String(utf16CodeUnits: after, count: after.count)
  }
  /// The provisional text a composing keyboard (pinyin) shows; the next insert replaces it.
  private(set) var markedText = ""
  private func dropMarkedText() {
    if tracksText, !markedText.isEmpty, var before = documentContextBeforeInput, before.hasSuffix(markedText) {
      before.removeLast(markedText.count)
      documentContextBeforeInput = before
    }
    markedText = ""
  }
  func setMarkedText(_ markedText: String, selectedRange: NSRange) {
    dropMarkedText()
    self.markedText = markedText
    guard tracksText else { return }
    documentContextBeforeInput = (documentContextBeforeInput ?? "") + markedText
    hasText = !(documentContextBeforeInput ?? "").isEmpty
  }
  func unmarkText() { markedText = "" }
  /// When insertText last returned, for the simulator harness's latency measurement.
  private(set) var lastInsertAt: CFTimeInterval = 0
  func insertText(_ text: String) {
    defer { lastInsertAt = CACurrentMediaTime() }
    dropMarkedText()
    inserted.append(text)
    guard tracksText else { return }
    documentContextBeforeInput = (documentContextBeforeInput ?? "") + text
    hasText = true
  }
  func deleteBackward() {
    deletes += 1
    if !markedText.isEmpty { markedText.removeLast() }
    guard tracksText, var before = documentContextBeforeInput, !before.isEmpty else { return }
    before.removeLast()
    documentContextBeforeInput = before
    hasText = !before.isEmpty || !(documentContextAfterInput ?? "").isEmpty
  }
}

/// Counts feedback calls: a simulator has no Taptic Engine to feel.
private final class CountingKeyFeedback: KeyFeedbackGenerating {
  var clicks = 0, taps = 0, ticks = 0
  func click() { clicks += 1 }
  func tap() { taps += 1 }
  func tick() { ticks += 1 }
}

private enum TestPage {
  case letters, numbers, symbols
}

private extension KeyboardViewController {
  static func makeTouchTestStack() -> UIStackView {
    KeyboardViewController().keyboardRowsStack
  }

  /// The production keyboard laid out at `width` and its content height (or `height`), in
  /// the stubbed TestEnvironment.
  static func makeLaidOutKeyboard(
    width: CGFloat, page: TestPage = .letters, height: CGFloat? = nil,
    prepare: (KeyboardViewController) -> Void = { _ in }
  ) -> KeyboardViewController {
    let controller = KeyboardViewController()
    // Before the view loads: an appearance override set later doesn't reach colours that
    // an off-window view has already resolved.
    prepare(controller)
    controller.loadViewIfNeeded()
    if page != .letters {
      controller.handleModeKeyTapped()
    }
    if page == .symbols {
      controller.handlePageKeyTapped()
    }
    // The first pass picks the metrics for `width`; the second sizes the view to its rows.
    controller.view.frame = CGRect(x: 0, y: 0, width: width, height: 400)
    controller.view.layoutIfNeeded()
    let fittedHeight = controller.view.systemLayoutSizeFitting(
      CGSize(width: width, height: 0),
      withHorizontalFittingPriority: .required,
      verticalFittingPriority: .fittingSizeLevel
    ).height
    controller.view.frame = CGRect(x: 0, y: 0, width: width, height: height ?? fittedHeight)
    controller.view.layoutIfNeeded()
    return controller
  }

  var touchTestRows: KeyboardRowsStack { keyboardRowsStack }
  var touchTestRowHeight: CGFloat { metrics.keyHeight }
  var touchTestPadding: (side: CGFloat, bottom: CGFloat) {
    (metrics.sideMargin, metrics.bottomPadding)
  }
  var touchTestIsLandscape: Bool { metrics.isLandscape }
  /// Which of iPhone Duo's layouts the keyboard took, by name; nil on every other device.
  var touchTestDuo: String? {
    switch appliedLayoutInputs?.duo {
    case .closedPortrait: return "closedPortrait"
    case .closedLandscape: return "closedLandscape"
    case .openPortrait: return "openPortrait"
    case .openLandscape: return "openLandscape"
    case nil: return nil
    }
  }
  var touchTestSideKeys: (shift: KeyButton, delete: KeyButton, mode: KeyButton, globe: KeyButton, emoji: KeyButton, space: KeyButton) {
    (shiftButton!, touchTestDeleteKey!, modeButton!, globeButton!, emojiButton!, spaceButton!)
  }
  var touchTestMicKey: KeyButton? { micButton }
  func touchTestPressMicKey() { if let micButton { handleMicKeyDown(micButton) } }
  func touchTestDragExitMicKey() { if let micButton { handleMicKeyDragExit(micButton) } }
  func touchTestCancelMicKey() { if let micButton { handleMicKeyCancelled(micButton) } }
  func touchTestLiftMicKey(with event: UIEvent? = nil) {
    if let micButton { handleMicKeyTapped(micButton, forEvent: event) }
  }
  func touchTestTapMicKey(with event: UIEvent? = nil) {
    guard let micButton else { return }
    handleMicKeyDown(micButton)
    handleMicKeyTapped(micButton, forEvent: event)
  }
  var touchTestFullAccessPanelGlobeHidden: Bool? { fullAccessPanelGlobeButton?.isHidden }
  var touchTestFullAccessPanelDismissed: Bool { didDismissFullAccessPanel }
  func touchTestCloseFullAccessPanel() { handleFullAccessPanelCloseTapped() }
  var touchTestIsTablet: Bool { metrics == .tablet }
  var touchTestLandscapeKeyHeight: CGFloat { KeyboardMetrics.landscape.keyHeight }
  var touchTestKeyboardHeight: CGFloat { metrics.keyboardHeight }
  var touchTestReviewExtraHeight: CGFloat { Metrics.agentReviewExtraHeight }
  var touchTestHeightConstant: CGFloat? { keyboardHeightConstraint?.constant }
  var touchTestLetters: [KeyButton] { characterButtons }
  var touchTestReturn: KeyButton { returnButton! }
  var touchTestShortcuts: [String] { shortcutButtons.filter { !$0.isHidden }.compactMap(\.output) }
  var touchTestShift: Bool { isShiftEnabled }
  var touchTestBuiltWithGlobe: Bool { keysBuiltWithGlobe }
  var touchTestToolbar: UIView { topBar }
  var touchTestAgentButton: KeyButton { agentButton }
  var touchTestPreviewFrame: CGRect { keyPopup.convert(keyPopup.bounds, to: view) }
  var touchTestVisibleRowHeights: [CGFloat] {
    if isNumberPadShown { return numberPadStack.arrangedSubviews.map { $0.bounds.height } }
    let page = [lettersRowsStack, numbersRowsStack, symbolsRowsStack].first { !$0.isHidden }
    return (page?.arrangedSubviews.map { $0.bounds.height } ?? []) + [touchTestReturn.bounds.height]
  }
  func touchTestShowReviewCard(_ shown: Bool) {
    isAgentReviewShown = shown
    applyKeyboardHeight()
  }
  func touchTestShowAgentResult() {
    showAgentReviewCard(AgentResult(versions: ["Hi"], activeIndex: 0, sessionId: "s", jobId: "j", updatedAtMs: nil))
  }
  func touchTestRegenerate() { enterAgentRegenerating(minUpdatedAtMs: 0) }
  /// The answer card: Copy as the main action with Insert beside the pager, per version, and
  /// the capsule back after a note that was still up when the card was hidden.
  func checkAnswerCard(_ checks: inout TouchChecks) {
    showAgentReviewCard(AgentResult(
      versions: ["At 2 PM.", "My next meeting is at 2."], activeIndex: 0, sessionId: "s", jobId: "j",
      updatedAtMs: nil, dispositions: ["answer", "draft"]))
    checks.check("answer card: main action copies, insert sits in the bottom bar",
      agentReviewInsertButton.accessibilityLabel == "Copy" && !agentReviewAnswerInsertButton.isHidden)
    selectAgentVersion(1)
    checks.check("answer card: a draft version keeps insert as the main action",
      agentReviewInsertButton.accessibilityLabel == "Insert" && agentReviewAnswerInsertButton.isHidden)
    selectAgentVersion(0)
    flashAgentReviewNote("Copied")
    enterAgentRegenerating(minUpdatedAtMs: 0)
    stopWaitingForAgentResult()
    restoreAgentReviewCard()
    checks.check("answer card: a note up when the card was hidden is gone when it returns",
      agentReviewHeaderLabel.isHidden && !agentReviewFollowUpButton.isHidden
        && agentReviewInsertButton.accessibilityLabel == "Copy")
    showAgentReviewCard(AgentResult(versions: ["Hi"], activeIndex: 0, sessionId: "s", jobId: "j", updatedAtMs: nil))
    checks.check("answer card: a later card without dispositions is a draft",
      agentReviewInsertButton.accessibilityLabel == "Insert" && agentReviewAnswerInsertButton.isHidden)
    hideAgentReviewCard()
  }
  func checkRegenerateResume(_ checks: inout TouchChecks) {
    guard let defaults = KeyboardHandoffProvider.shared.sharedDefaults() else {
      checks.check("regenerate: the App Group suite opens", false)
      return
    }
    let keys = ["keyboard_agent_result", "keyboard_transcription_status",
                "keyboard_transcription_status_updated_at_ms", "keyboard_recording_job_id"]
    let saved = keys.map { defaults.object(forKey: $0) }
    defer {
      stopWaitingForAgentResult()
      for (key, value) in zip(keys, saved) { defaults.set(value, forKey: key) }
    }
    let now = Int64(Date().timeIntervalSince1970 * 1000)
    func ready(_ stamp: Int64) {
      defaults.set("agent_ready", forKey: "keyboard_transcription_status")
      defaults.set(
        #"{"versions":["Updated"],"sessionId":"s","jobId":"\#(stamp)-test","updatedAtMs":\#(stamp)}"#,
        forKey: "keyboard_agent_result")
    }
    defaults.removeObject(forKey: "keyboard_recording_job_id")
    defaults.set(String(now), forKey: "keyboard_transcription_status_updated_at_ms")
    touchTestShowAgentResult()
    enterAgentRegenerating(minUpdatedAtMs: now)
    stopWaitingForAgentResult()
    ready(now)
    checks.check("reply arrived while away: controls usable again",
      resumeFreshHandoffState() && isAgentReviewShown && agentReviewVersions == ["Updated"]
        && !isAgentGenerating && !isAgentActionInFlight && agentActionMinUpdatedAtMs == nil)

    enterAgentRegenerating(minUpdatedAtMs: now + 1)
    stopWaitingForAgentResult()
    checks.check("previous reply cannot complete the next action",
      resumeFreshHandoffState() && !isAgentReviewShown && waitForAgentResultTimer?.isValid == true)
    defaults.set("agent_generating", forKey: "keyboard_transcription_status")
    checks.check("return during generation preserves the action",
      resumeFreshHandoffState() && agentActionMinUpdatedAtMs == now + 1)
    rememberRejectedAgentGeneration()
    ready(now + 1)
    checks.check("late rejected reply stays hidden", !resumeFreshHandoffState() && !isAgentReviewShown)
  }

  func touchTestAgentError() { handleAgentError(detail: nil) }
  func touchTestEndCardAction() {
    stopWaitingForAgentResult()
    isAgentGenerating = false
    isAgentActionInFlight = false
  }
  func touchTestDismissCard() { hideAgentReviewCard() }
  func touchTestTextDidChange() { textDidChange(nil) }
  func touchTestTextWillChange() { textWillChange(nil) }
  func touchTestInsertTranscript(_ text: String) { insertSmartText(text) }
  func touchTestTapLetter(_ index: Int) { handleCharacterKeyTapped(characterButtons[index]) }
  /// A finger going down on a letter key, then its lift (inside) or its loss (outside, cancelled).
  func touchTestPressLetter(_ index: Int) { handleCharacterKeyDown(characterButtons[index]) }
  func touchTestLiftLetter(_ index: Int, with event: UIEvent? = nil) {
    handleCharacterKeyTapped(characterButtons[index], forEvent: event)
    handleCharacterKeyReleased(characterButtons[index])
  }
  func touchTestLoseLetter(_ index: Int) { handleCharacterKeyReleased(characterButtons[index]) }
  func touchTestDragExitLetter(_ index: Int) { handleCharacterKeyDragExit(characterButtons[index]) }
  func touchTestDragEnterLetter(_ index: Int) { handleCharacterKeyDragEnter(characterButtons[index]) }
  func touchTestLetterActions(for event: UIControl.Event) -> [String] {
    characterButtons.first?.actions(forTarget: self, forControlEvent: event) ?? []
  }
  func touchTestShiftActions(for event: UIControl.Event) -> [String] {
    shiftButton?.actions(forTarget: self, forControlEvent: event) ?? []
  }
  func touchTestModeActions(for event: UIControl.Event) -> [String] {
    modeButton?.actions(forTarget: self, forControlEvent: event) ?? []
  }
  func touchTestPressMode() { if let key = modeButton { handleModeKeyDown(key) } }
  func touchTestLiftMode(with event: UIEvent? = nil) { handleModeKeyTapped(modeButton, forEvent: event) }
  func touchTestReleaseModeOutside() { if let key = modeButton { handleModeKeyReleased(key) } }
  func touchTestPressShift() { if let key = shiftButton { handleShiftDown(key) } }
  func touchTestLiftShift(with event: UIEvent? = nil) {
    handleShiftTapped(shiftButton, forEvent: event)
  }
  func touchTestReleaseShiftOutside() { if let key = shiftButton { handleShiftReleased(key) } }
  private var touchTestDeleteKey: KeyButton? {
    func find(_ view: UIView) -> KeyButton? {
      if let key = view as? KeyButton, key.accessibilityLabel == "delete" { return key }
      for subview in view.subviews { if let found = find(subview) { return found } }
      return nil
    }
    return find(keyboardRowsStack)
  }
  func touchTestDeleteActions(for event: UIControl.Event) -> [String] {
    touchTestDeleteKey?.actions(forTarget: self, forControlEvent: event) ?? []
  }
  var touchTestDeleteLongPressDuration: TimeInterval? {
    touchTestDeleteKey?.gestureRecognizers?.compactMap { $0 as? UILongPressGestureRecognizer }.first?.minimumPressDuration
  }
  var touchTestDeleteIsLongPressed: Bool { touchTestDeleteKey?.isLongPressed == true }
  func touchTestPressDelete() { if let key = touchTestDeleteKey { handleBackspaceDown(key) } }
  func touchTestReleaseDeleteOutside() { if let key = touchTestDeleteKey { handleBackspaceReleased(key) } }
  func touchTestDeleteLongPress(_ state: UIGestureRecognizer.State) {
    guard let key = touchTestDeleteKey else { return }
    let press = TestLongPress(target: nil, action: nil)
    key.addGestureRecognizer(press)
    defer { key.removeGestureRecognizer(press) }
    press.state = state
    handleBackspaceLongPress(press)
  }
  func touchTestDeleteWordChunk() { deletePreviousWordChunk() }
  func touchTestRunRepeatDeleteTick(atCount count: Int) -> TimeInterval? {
    stopDeleteRepeating()
    deleteRepeatCount = count
    performRepeatingDelete()
    let interval = deleteRepeatTimer != nil ? lastDeleteRepeatInterval : nil
    stopDeleteRepeating()
    return interval
  }
  var touchTestHasDeleteRepeatTimer: Bool { deleteRepeatTimer != nil }
  var touchTestHasSuggestionRestTimer: Bool { suggestionRestTimer != nil }
  func touchTestTapShift() { handleShiftTapped() }
  private var touchTestPageKey: KeyButton? {
    func find(_ view: UIView) -> KeyButton? {
      if let key = view as? KeyButton,
        key.accessibilityLabel == "more symbols" || key.accessibilityLabel == "numbers",
        key !== modeButton
      {
        return key
      }
      for subview in view.subviews { if let found = find(subview) { return found } }
      return nil
    }
    return find(numbersRowsStack) ?? find(symbolsRowsStack)
  }
  func touchTestPressPage() { if let key = touchTestPageKey { handlePageKeyDown(key) } }
  func touchTestLiftPage(with event: UIEvent? = nil) { handlePageKeyTapped(touchTestPageKey, forEvent: event) }
  func touchTestTapPage() { handlePageKeyTapped() }
  private func touchTestNumberKey(_ output: String) -> KeyButton? {
    func find(_ view: UIView) -> KeyButton? {
      if let key = view as? KeyButton, key.output == output { return key }
      for subview in view.subviews { if let found = find(subview) { return found } }
      return nil
    }
    return find(numbersRowsStack)
  }
  func touchTestPressNumberKey(_ output: String) {
    if let key = touchTestNumberKey(output) { handleCharacterKeyDown(key) }
  }
  func touchTestLiftNumberKey(_ output: String, with event: UIEvent? = nil) {
    guard let key = touchTestNumberKey(output) else { return }
    handleCharacterKeyTapped(key, forEvent: event)
    handleCharacterKeyReleased(key)
  }
  func touchTestTapNumberKey(_ output: String) {
    guard let key = touchTestNumberKey(output) else { return }
    handleCharacterKeyDown(key)
    handleCharacterKeyTapped(key)
    handleCharacterKeyReleased(key)
  }
  var touchTestHeldLetterCount: Int { heldLetters.count }
  var touchTestIsTrackpadTracking: Bool { trackpadGesture.isTracking }
  func touchTestStartPendingSpaceWithTimer() {
    commitHeldLetters()
    stopTrackpadHoldTimer()
    applyTrackpad(trackpadGesture.began(at: CGPoint(x: 200, y: 250), time: 0))
    let timer = Timer(timeInterval: TrackpadGesture.holdThreshold, repeats: false) { [weak self] _ in
      guard let self else { return }
      self.applyTrackpad(self.trackpadGesture.holdTimerFired(time: ProcessInfo.processInfo.systemUptime))
    }
    RunLoop.main.add(timer, forMode: .common)
    trackpadHoldTimer = timer
  }
  var touchTestHasTrackpadTimer: Bool { trackpadHoldTimer != nil }
  func touchTestPressReturn() { if let key = returnButton { handleOtherKeyDown(key) } }
  func touchTestLiftReturn(with event: UIEvent? = nil) { handleReturnTapped(returnButton, forEvent: event) }
  func touchTestSetFeedback(_ feedback: KeyFeedbackGenerating) { keyFeedback = feedback }
  /// The letter's long press starting, as the accent row would open.
  func touchTestAccentHoldBegins(_ index: Int) {
    let key = characterButtons[index]
    if let letter = key.output?.first { beginAccentHold(on: key, letter: letter) }
  }
  func touchTestAccentHoldEvent(_ state: UIGestureRecognizer.State, index: Int) {
    let key = characterButtons[index]
    let press = TestLongPress(target: nil, action: nil)
    key.addGestureRecognizer(press)
    defer { key.removeGestureRecognizer(press) }
    press.state = state
    handleAccentHold(press)
  }
  var touchTestAccentRowOpen: Bool { accentKey != nil }
  func touchTestTapReturn() { handleReturnTapped() }
  func touchTestTapDelete(with event: UIEvent? = nil) { handleBackspaceTapped(touchTestDeleteKey, forEvent: event) }
  func touchTestTapMode() { handleModeKeyTapped() }
  func touchTestQuote(_ character: String) -> String? { smartQuoteSubstitution(for: character) }
  func touchTestUseDirect(_ direct: DirectDictationControlling) {
    directDictation = direct
    attachDirectDictation()
  }
  func touchTestRefreshPill() { refreshRecordButton() }
  func touchTestSetHostIsOwnApp(_ value: Bool) { hostIsOwnApp = value }
  var touchTestPillTitle: String? { recordButton.configuration?.title }
  var touchTestPillOpensApp: Bool { pillOpensApp }
  var touchTestPillActions: [String] { recordButton.actions(forTarget: self, forControlEvent: .touchUpInside) ?? [] }
  var touchTestPillTouchDownActions: [String] { recordButton.actions(forTarget: self, forControlEvent: .touchDown) ?? [] }
  var touchTestPillTouchCancelActions: [String] {
    (recordButton.actions(forTarget: self, forControlEvent: .touchUpOutside) ?? [])
      + (recordButton.actions(forTarget: self, forControlEvent: .touchCancel) ?? [])
      + (recordButton.actions(forTarget: self, forControlEvent: .touchDragExit) ?? [])
  }
  var touchTestCanvasShown: Bool { recordingCanvas.isUserInteractionEnabled }
  var touchTestCanvasCaption: String? { recordingCaptionLabel.text }
  func touchTestTapDirectPill() { handleDirectRecordTapped() }
  func touchTestTouchDownDirectPill() { handleDirectRecordTouchDown() }
  func touchTestTouchCancelDirectPill() { handleDirectRecordTouchCancel() }
  func touchTestPressRecordButton(_ gesture: UILongPressGestureRecognizer) { handleRecordButtonPress(gesture) }
  func touchTestTapDarwinPill() { handleDarwinRecordTapped() }
  func touchTestTriggerDarwinFallback() { handleDarwinStartFallback() }
  func touchTestTapMeetingPill() { handleMeetingRecordingTapped() }
  func touchTestTapAgentButton() { handleAgentButtonTapped() }
  func touchTestTapFollowUp() { handleAgentReviewFollowUpTapped() }
  var touchTestReviewShown: Bool { isAgentReviewShown }
  /// The note the review card flashes in its header; nil while none shows.
  var touchTestReviewNote: String? { agentReviewHeaderLabel.isHidden ? nil : agentReviewHeaderLabel.text }
  var touchTestAgentRecordingActive: Bool { isAgentRecordingActive }
  func touchTestPoll() { pollRecordingState() }
  var touchTestDarwinStartPending: Bool { isDarwinStartPending }
  /// The SwiftUI link over the pill takes the tap and opens OpenWhispr.
  var touchTestPillLinkLive: Bool { dictationLinkHosting?.view.isUserInteractionEnabled == true }
  var touchTestFollowUpWakeLinkLive: Bool { agentReviewFollowUpWakeLink?.view.isUserInteractionEnabled == true }
  func touchTestTapInsertHeld() { handleInsertHeldTapped() }
  func touchTestTapProcessingCancel() { handleProcessingCancelTapped() }
  var touchTestProcessingCancelButton: UIButton { processingCancelButton }
  var touchTestProcessingCancelShown: Bool { !processingCancelButton.isHidden }
  var touchTestPillTitleLineBreakMode: NSLineBreakMode? { recordButton.configuration?.titleLineBreakMode }
  func touchTestUpdateSuggestionBarVisibility() { updateSuggestionBarVisibility() }
  var touchTestProcessingCancelFrame: CGRect {
    topBar.layoutIfNeeded()
    return processingCancelButton.convert(processingCancelButton.bounds, to: view)
  }
  var touchTestAgentFrame: CGRect {
    topBar.layoutIfNeeded()
    return agentButton.convert(agentButton.bounds, to: view)
  }
  var touchTestStripGuideFrame: CGRect {
    topBar.layoutIfNeeded()
    return topBar.convert(stripGuide.layoutFrame, to: view)
  }
  var touchTestExcludedRegion: CGRect? { keyboardRowsStack.excludedRegion }
  func touchTestTapConfirm() { handleStopRecordingTapped() }
  func touchTestTapCancel() { handleCancelRecordingTapped() }
  func touchTestDirectWillDisappear() { directKeyboardWillDisappear() }
  func touchTestShowLongRunning(title: String = "Transcribing") { showLongRunningRecordState(title: title) }
  func touchTestApplyPillTitle(_ title: String) {
    applyRecordButtonStyle(title: title, image: CachedImages.brandLogoMark)
  }
  func touchTestRefreshAgentButton() { refreshAgentButton() }
  func touchTestShowAgentWriting() { showAgentWritingState() }
  func touchTestStartAgentInPlace() { startAgentRecordingInPlace() }
  static var touchTestDirectOwner: KeyboardViewController? {
    get { directOwner }
    set { directOwner = newValue }
  }
  var touchTestOptionsButton: KeyButton { optionsButton }
  var touchTestOptionsIndicatorShown: Bool { !optionsIndicatorDot.isHidden }
  var touchTestPillAccessibilityLabel: String? { recordButton.accessibilityLabel }
  func touchTestRefreshOptions() { refreshOptionsButton() }
  /// What the options menu's deferred element hands UIKit each time the menu opens.
  func touchTestOptionsMenuElements() -> [UIMenuElement] { makeOptionsMenuElements() }
  /// What the Translate menu's Off and language actions run.
  func touchTestSelectTranslation(_ code: String?) {
    KeyboardHandoffProvider.shared.setTranslationTarget(code)
    optionsSelectionDidChange()
  }
  func touchTestSelectStyleRule(_ ruleId: String?) {
    KeyboardHandoffProvider.shared.setActiveStyleRule(ruleId)
    optionsSelectionDidChange()
  }
  /// The opener the dictation Link hands over; nil before its view has appeared.
  func touchTestSetOpener(_ opener: OpenURLAction?) { openURLAction = opener }
  /// What the menu's Keyboard Settings… row runs.
  func touchTestOpenKeyboardSettings() { openKeyboardSettings() }
  /// The poll that runs while the app transcribes a handed-off recording.
  func touchTestWaitForTranscript() { waitForTranscript() }
}

private struct TouchChecks {
  private(set) var failures = [String]()
  private(set) var count = 0

  mutating func check(_ label: String, _ passed: Bool) {
    count += 1
    if !passed {
      failures.append(label)
      print("FAIL: \(label)")
    }
  }

  mutating func expect(_ label: String, _ stack: UIView, _ point: CGPoint, _ expected: UIView?) {
    check(label, stack.hitTest(point, with: nil) === expected)
  }
}

@main
private enum KeyboardTouchTests {
  @MainActor
  static func main() {
    #if targetEnvironment(simulator)
    // Built as an app for the simulator (run-keyboard-sim-harness.py): UIKit runs the show.
    runSimHarnessApp()
    #else
    runOnMac()
    #endif
  }

  @MainActor
  static func runOnMac() {
    var checks = TouchChecks()
    TestEnvironment.install()
    // `--screenshots <directory>` renders the visual-review PNGs instead of testing.
    if let flag = CommandLine.arguments.firstIndex(of: "--screenshots"), CommandLine.arguments.count > flag + 1 {
      KeyboardScreenshots.render(to: URL(fileURLWithPath: CommandLine.arguments[flag + 1]))
      return
    }
    checkSyntheticRows(&checks)
    checkEdgeTies(&checks)
    checkOtherControls(&checks)
    // iPhone widths in portrait: Display Zoom, SE and mini, 16, 17 Pro, Plus, Pro Max.
    for width: CGFloat in [360, 375, 393, 402, 430, 440] {
      checkProductionLayout("portrait", width: width, &checks)
      checkProductionLayout("portrait", width: width, page: .numbers, &checks)
      checkProductionLayout("portrait with globe", width: width, globe: true, &checks)
    }
    checkProductionLayout("portrait", width: 402, page: .symbols, &checks)
    for width: CGFloat in [852, 956] {
      checkProductionLayout("landscape", width: width, landscape: true, &checks)
      checkProductionLayout("landscape", width: width, page: .numbers, landscape: true, &checks)
    }
    checkProductionLayout("landscape with globe", width: 667, globe: true, landscape: true, &checks)
    checkProductionLayout("iPad", width: 1024, tablet: true, &checks)
    checkProductionLayout("iPad floating", width: 320, tablet: true, &checks)
    // iPhone Duo: the keyboard's width on each screen, each way up.
    let duoOuter = CGSize(width: 466, height: 678), duoOuterLandscape = CGSize(width: 678, height: 466)
    let duoInner = CGSize(width: 669, height: 951), duoInnerLandscape = CGSize(width: 951, height: 669)
    checkProductionLayout(
      "iPhone Duo outer", width: 452, globe: true, screen: duoOuter, expectedDuo: "closedPortrait", &checks
    )
    checkProductionLayout(
      "iPhone Duo outer", width: 452, page: .numbers, globe: true, screen: duoOuter, expectedDuo: "closedPortrait", &checks
    )
    checkProductionLayout(
      "iPhone Duo outer", width: 452, page: .symbols, globe: true, screen: duoOuter, expectedDuo: "closedPortrait", &checks
    )
    checkProductionLayout(
      "iPhone Duo outer landscape", width: 528, globe: true, landscape: true,
      screen: duoOuterLandscape, expectedDuo: "closedLandscape", &checks
    )
    checkProductionLayout(
      "iPhone Duo inner", width: 655, globe: true, regularWidth: true,
      screen: duoInner, expectedDuo: "openPortrait", &checks
    )
    checkProductionLayout(
      "iPhone Duo inner landscape", width: 801, globe: true, regularWidth: true,
      screen: duoInnerLandscape, expectedDuo: "openLandscape", &checks
    )
    checkProductionLayout(
      "iPhone Duo inner landscape", width: 801, page: .numbers, globe: true, regularWidth: true,
      screen: duoInnerLandscape, expectedDuo: "openLandscape", &checks
    )
    checkDuoMatchesApple(&checks)
    let fieldTypes: [(UIKeyboardType, String)] = [(.URL, "URL"), (.emailAddress, "email"), (.webSearch, "web search"), (.twitter, "twitter")]
    for (type, name) in fieldTypes {
      let proxy = TestTextProxy()
      proxy.keyboardType = type
      checkProductionLayout("\(name) field", width: 402, proxy: proxy, &checks)
      checkProductionLayout("\(name) field landscape", width: 852, landscape: true, proxy: proxy, &checks)
      if type == .URL || type == .emailAddress {
        checkProductionLayout(
          "iPhone Duo outer \(name) field", width: 452, globe: true, screen: duoOuter,
          expectedDuo: "closedPortrait", proxy: proxy, &checks
        )
      }
    }
    // Return sits beside space, ".com" and "." in these.
    for (type, name) in [(UIKeyboardType.default, "text"), (.URL, "URL"), (.webSearch, "web search")] {
      checkProductionLayout("greyed return, \(name) field", width: 402, proxy: emptySearchField(type), &checks)
    }
    checkFieldAwareKeys(&checks)
    checkLayoutChanges(&checks)
    checkDuoMicKey(&checks)
    checkHostLayout(&checks)
    checkTyping(&checks)
    checkRollover(&checks)
    checkEdgeTouchDelay(&checks)
    checkDirectDictation(&checks)
    checkDirectLocalModelReadiness(&checks)
    checkDirectHeldDictation(&checks)
    checkMeetingHoldsMicrophone(&checks)
    checkMeetingHoldsAssistantMicrophone(&checks)
    KeyboardViewController.checkDirectAssistant(&checks)
    KeyboardViewController.checkDirectRuntimeLifecycle(&checks)
    checkOptionsButton(&checks)
    checkActiveStyleRuleKeepsPlainPillTitle(&checks)
    checkTranslationSelectionRefreshesPill(&checks)
    checkKeyboardSettingsRefused(&checks)
    checkTypingHelp(&checks)

    print("Keyboard touch routing: \(checks.count - checks.failures.count)/\(checks.count) passed")
    if !checks.failures.isEmpty {
      exit(1)
    }
  }

  @MainActor
  static func checkSyntheticRows(_ checks: inout TouchChecks) {
    let stack = KeyboardViewController.makeTouchTestStack()
    stack.frame = CGRect(x: 0, y: 0, width: 100, height: 95)

    func addRow(y: CGFloat) -> (UIView, KeyButton, KeyButton) {
      let container = UIView(frame: CGRect(x: 0, y: y, width: 100, height: 42))
      let row = UIStackView(frame: container.bounds)
      container.addSubview(row)
      let left = KeyButton(type: .custom)
      left.frame = CGRect(x: 0, y: 0, width: 47, height: 42)
      let right = KeyButton(type: .custom)
      right.frame = CGRect(x: 53, y: 0, width: 47, height: 42)
      row.addSubview(left)
      row.addSubview(right)
      stack.addSubview(container)
      return (container, left, right)
    }

    let (topRow, topLeft, topRight) = addRow(y: 0)
    let (_, bottomLeft, _) = addRow(y: 53)

    checks.expect("key center", stack, CGPoint(x: 20, y: 20), topLeft)
    checks.expect("row gap closer to upper key", stack, CGPoint(x: 20, y: 45), topLeft)
    checks.expect("row gap closer to lower key", stack, CGPoint(x: 20, y: 50), bottomLeft)
    checks.expect("horizontal gap closer to left", stack, CGPoint(x: 49, y: 20), topLeft)
    checks.expect("horizontal gap closer to right", stack, CGPoint(x: 51, y: 20), topRight)

    // UIKit visits later siblings first. Expanded target overlap must not steal
    // a tap from a visibly closer key solely because it was added last.
    topLeft.hitTestOutsets.right = 8
    topRight.hitTestOutsets.left = 8
    checks.expect("visible left edge beats overlapping right target", stack, CGPoint(x: 46, y: 20), topLeft)
    checks.expect("visible right edge beats overlapping left target", stack, CGPoint(x: 54, y: 20), topRight)
    checks.expect("overlapping gap chooses nearer left", stack, CGPoint(x: 49, y: 20), topLeft)
    checks.expect("overlapping gap chooses nearer right", stack, CGPoint(x: 51, y: 20), topRight)
    checks.expect("exact tie keeps the earlier key", stack, CGPoint(x: 50, y: 20), topLeft)
    checks.expect("exact row tie keeps the upper key", stack, CGPoint(x: 20, y: 47.5), topLeft)

    // A hidden layout sits above the visible one in the production hierarchy.
    // Its key covers the tap point, so it would win if it were considered.
    let hiddenRow = UIView(frame: topRow.frame)
    let hiddenKey = KeyButton(type: .custom)
    hiddenKey.frame = topLeft.frame.offsetBy(dx: 0, dy: 4)
    hiddenRow.addSubview(hiddenKey)
    hiddenRow.isHidden = true
    stack.addSubview(hiddenRow)
    checks.expect("hidden layout never steals a gap", stack, CGPoint(x: 20, y: 45), topLeft)
    hiddenRow.isHidden = false
    hiddenRow.alpha = 0
    checks.expect("transparent layout never steals a gap", stack, CGPoint(x: 20, y: 45), topLeft)
    hiddenRow.alpha = 1
    hiddenRow.isUserInteractionEnabled = false
    checks.expect("noninteractive layout never steals a gap", stack, CGPoint(x: 20, y: 45), topLeft)
    hiddenRow.removeFromSuperview()

    // UIKit skips disabled controls, so a disabled key takes no taps at all.
    topLeft.isEnabled = false
    checks.expect("disabled key leaves its gap dead", stack, CGPoint(x: 20, y: 46), stack)
    checks.expect("disabled key lets the lower key take its gap", stack, CGPoint(x: 20, y: 47), bottomLeft)
    checks.expect("disabled key face falls through to its row", stack, CGPoint(x: 20, y: 20), topRow.subviews[0])
    topLeft.isEnabled = true

    checks.expect("outside rows does not capture dictation-strip taps", stack, CGPoint(x: 20, y: -1), nil)
    checks.expect("outside right boundary", stack, CGPoint(x: 101, y: 20), nil)
    stack.isHidden = true
    checks.expect("hidden keyboard", stack, CGPoint(x: 20, y: 20), nil)
    stack.isHidden = false
    stack.alpha = 0
    checks.expect("transparent keyboard", stack, CGPoint(x: 20, y: 20), nil)
    stack.alpha = 1
    stack.isUserInteractionEnabled = false
    checks.expect("disabled keyboard interaction", stack, CGPoint(x: 20, y: 20), nil)
    stack.isUserInteractionEnabled = true

    // The third row adds another letters stack between shift and backspace.
    let nested = UIStackView(frame: topLeft.frame)
    topLeft.removeFromSuperview()
    topRow.subviews[0].addSubview(nested)
    topLeft.frame = nested.bounds
    nested.addSubview(topLeft)
    checks.expect("nested third-row key receives a gap tap", stack, CGPoint(x: 20, y: 45), topLeft)

    // Exercise every row-gap pixel that lies in an expanded key target.
    for y in 42...52 {
      let expected = y <= 47 ? topLeft : bottomLeft
      checks.expect("continuous row target at y=\(y)", stack, CGPoint(x: 20, y: CGFloat(y)), expected)
    }
  }

  /// Keys of unequal width, like shift, backspace and space beside letters.
  @MainActor
  static func checkEdgeTies(_ checks: inout TouchChecks) {
    func makeRow(_ frames: [CGRect]) -> (UIStackView, [KeyButton]) {
      let stack = KeyboardViewController.makeTouchTestStack()
      stack.frame = CGRect(x: 0, y: 0, width: 100, height: 42)
      let row = UIView(frame: stack.bounds)
      stack.addSubview(row)
      let keys = frames.map { frame -> KeyButton in
        let key = KeyButton(type: .custom)
        key.frame = frame
        row.addSubview(key)
        return key
      }
      return (stack, keys)
    }

    // Equal edge distance: the key whose center is nearer wins, in either order.
    let (wideFirst, wideFirstKeys) = makeRow([
      CGRect(x: 0, y: 0, width: 60, height: 42),
      CGRect(x: 64, y: 0, width: 20, height: 42),
    ])
    checks.expect("edge tie goes to the later key with the nearer center", wideFirst, CGPoint(x: 62, y: 20), wideFirstKeys[1])
    let (narrowFirst, narrowFirstKeys) = makeRow([
      CGRect(x: 0, y: 0, width: 20, height: 42),
      CGRect(x: 24, y: 0, width: 60, height: 42),
    ])
    checks.expect("edge tie goes to the earlier key with the nearer center", narrowFirst, CGPoint(x: 22, y: 20), narrowFirstKeys[0])

    // A wide key's visible face wins over a narrow neighbour whose center is nearer.
    wideFirstKeys[1].hitTestOutsets.left = 8
    checks.expect("wide key face beats a nearer narrow center", wideFirst, CGPoint(x: 59, y: 20), wideFirstKeys[0])
    checks.expect("wide key gap edge beats a nearer narrow center", wideFirst, CGPoint(x: 61, y: 20), wideFirstKeys[0])
  }

  /// A control that is not a KeyButton keeps UIKit's default routing.
  @MainActor
  static func checkOtherControls(_ checks: inout TouchChecks) {
    let stack = KeyboardViewController.makeTouchTestStack()
    stack.frame = CGRect(x: 0, y: 0, width: 100, height: 42)
    let row = UIView(frame: stack.bounds)
    stack.addSubview(row)
    let button = UIButton(type: .custom)
    button.frame = CGRect(x: 0, y: 0, width: 40, height: 42)
    row.addSubview(button)
    let key = KeyButton(type: .custom)
    key.frame = CGRect(x: 60, y: 0, width: 40, height: 42)
    row.addSubview(key)

    checks.expect("plain button stays tappable", stack, CGPoint(x: 20, y: 20), button)
    checks.expect("dead point keeps UIKit's target", stack, CGPoint(x: 50, y: 20), row)
  }

  /// Sweeps the real keyboard below the dictation strip, padding included: no tap
  /// is dropped, every key keeps its own face, and a tap just outside a key never
  /// goes to a farther key.
  @MainActor
  static func checkProductionLayout(
    _ name: String,
    width: CGFloat,
    page: TestPage = .letters,
    globe: Bool = false,
    landscape: Bool = false,
    tablet: Bool = false,
    regularWidth: Bool = false,
    screen: CGSize = TestEnvironment.phoneScreen,
    expectedDuo: String? = nil,
    proxy: TestTextProxy? = nil,
    prepare: (KeyboardViewController) -> Void = { _ in },
    _ checks: inout TouchChecks
  ) {
    TestEnvironment.reset()
    defer { TestEnvironment.reset() }
    TestEnvironment.screen = screen
    TestEnvironment.globe = globe
    TestEnvironment.landscape = landscape
    TestEnvironment.tablet = tablet
    TestEnvironment.regularWidth = regularWidth
    TestEnvironment.proxy = proxy ?? TestTextProxy()
    let controller = KeyboardViewController.makeLaidOutKeyboard(width: width, page: page, prepare: prepare)
    let rows = controller.touchTestRows
    let layout = "\(Int(width)) pt \(name) \(page)"
    let expectedLandscape = landscape || expectedDuo == "openLandscape"
    checks.check(
      "\(layout): landscape metrics exactly in landscape",
      controller.touchTestIsLandscape == expectedLandscape && controller.touchTestDuo == expectedDuo
    )

    var keys = [KeyButton]()
    func collect(_ view: UIView) {
      guard !view.isHidden else { return }
      if let key = view as? KeyButton {
        keys.append(key)
        return
      }
      view.subviews.forEach(collect)
    }
    collect(rows)
    let rects = keys.map { $0.convert($0.bounds, to: rows) }
    checks.check(
      "\(layout): keys laid out at row height",
      keys.count > 20 && rects.allSatisfy { abs($0.height - controller.touchTestRowHeight) < 0.5 }
    )

    func edgeDistance(_ rect: CGRect, _ point: CGPoint) -> CGFloat {
      let dx = max(rect.minX - point.x, 0, point.x - rect.maxX)
      let dy = max(rect.minY - point.y, 0, point.y - rect.maxY)
      return dx * dx + dy * dy
    }

    var wrongFace = 0
    var fartherKey = 0
    for (key, rect) in zip(keys, rects) {
      let faces = [
        CGPoint(x: rect.midX, y: rect.midY),
        CGPoint(x: rect.minX + 1, y: rect.midY), CGPoint(x: rect.maxX - 1, y: rect.midY),
        CGPoint(x: rect.midX, y: rect.minY + 1), CGPoint(x: rect.midX, y: rect.maxY - 1),
      ]
      wrongFace += faces.filter { rows.hitTest($0, with: nil) !== key }.count

      let outside = [
        CGPoint(x: rect.minX - 2, y: rect.midY), CGPoint(x: rect.maxX + 2, y: rect.midY),
        CGPoint(x: rect.midX, y: rect.minY - 2), CGPoint(x: rect.midX, y: rect.maxY + 2),
      ]
      for point in outside where rows.bounds.contains(point) {
        guard let hit = rows.hitTest(point, with: nil) as? KeyButton,
              let index = keys.firstIndex(where: { $0 === hit }) else { continue }
        if edgeDistance(rects[index], point) > edgeDistance(rect, point) {
          fartherKey += 1
        }
      }
    }
    checks.check("\(layout): every key keeps its own face (\(wrongFace) wrong)", wrongFace == 0)
    checks.check("\(layout): no tap beside a key goes to a farther key (\(fartherKey))", fartherKey == 0)

    // Hit-test from the root view, so a touch in the keyboard's padding has to get
    // through every ancestor. Half-point steps across catch the pixel-rounding
    // slivers between equal-width keys; row heights and gaps are whole points.
    let root = controller.view!
    let strip = (rows.superview as! UIStackView).arrangedSubviews[0]
    let padding = controller.touchTestPadding
    // Layout rounds a half-point margin (6.5pt) to the pixel grid: half a pixel either way.
    // These views have no screen, so a pixel is a whole point here.
    let rounding = 0.5 / max(root.contentScaleFactor, 1) + 0.01
    if !expectedLandscape && !controller.touchTestIsTablet {
      let pill = controller.uiTestPillFrame
      let gapBelow = rows.convert(rows.bounds, to: root).minY - pill.maxY
      checks.check(
        "\(layout): dictation pill has a row gap above and below (\(pill.minY), \(gapBelow))",
        gapBelow > 0 && abs(pill.minY - gapBelow) <= rounding
      )
    }
    checks.check(
      "\(layout): rows keep the keyboard's padding",
      abs(rows.frame.minX - padding.side) <= rounding
        && abs(root.bounds.maxX - rows.frame.maxX - padding.side) <= rounding
        && abs(root.bounds.maxY - rows.frame.maxY - padding.bottom) <= rounding
    )
    let top = (strip.frame.maxY + rows.frame.minY) / 2
    let visibleKeys = Set(keys.map(ObjectIdentifier.init))
    var dropped = 0
    var hiddenHits = 0
    for y in stride(from: top, to: root.bounds.height, by: 1) {
      for x in stride(from: 0, to: root.bounds.width, by: 0.5) {
        guard let hit = root.hitTest(CGPoint(x: x, y: y), with: nil) as? KeyButton else {
          dropped += 1
          continue
        }
        if !visibleKeys.contains(ObjectIdentifier(hit)) {
          hiddenHits += 1
        }
      }
    }
    checks.check("\(layout): no tap below the dictation strip is dropped (\(dropped))", dropped == 0)
    checks.check("\(layout): no tap reaches a hidden key (\(hiddenHits))", hiddenHits == 0)

    let stripHalf = CGPoint(x: root.bounds.midX, y: top - 0.5)
    checks.check("\(layout): the strip's half of the gap takes no key taps", !(root.hitTest(stripHalf, with: nil) is KeyButton))
  }

  /// An empty search field whose return key greys until something is typed.
  @MainActor
  static func emptySearchField(_ type: UIKeyboardType) -> TestTextProxy {
    let proxy = TestTextProxy()
    proxy.keyboardType = type
    proxy.returnKeyType = .search
    proxy.enablesReturnKeyAutomatically = true
    return proxy
  }

  /// The return key and the bottom row follow the field.
  @MainActor
  static func checkFieldAwareKeys(_ checks: inout TouchChecks) {
    TestEnvironment.reset()
    defer { TestEnvironment.reset() }

    // A greyed return key keeps its taps and does nothing with them, as Apple's does.
    let proxy = emptySearchField(.default)
    TestEnvironment.proxy = proxy
    let controller = KeyboardViewController.makeLaidOutKeyboard(width: 402)
    let rows = controller.touchTestRows
    let returnKey = controller.touchTestReturn
    let returnRect = returnKey.convert(returnKey.bounds, to: rows)
    let edgeHits = stride(from: returnRect.minX + 1, to: returnRect.maxX, by: 1).filter {
      rows.hitTest(CGPoint(x: $0, y: returnRect.midY), with: nil) !== returnKey
    }
    checks.check("greyed return: its whole face is its own (\(edgeHits.count) elsewhere)", edgeHits.isEmpty)
    controller.touchTestTapReturn()
    checks.check("greyed return: a tap types nothing", proxy.inserted.isEmpty)
    proxy.hasText = true
    controller.touchTestTapReturn()
    checks.check("return types a newline once the field has text", proxy.inserted == ["\n"])
    // Emptied again by the user: greyed again.
    proxy.hasText = false
    proxy.documentContextBeforeInput = ""
    controller.touchTestTextDidChange()
    controller.touchTestTapReturn()
    checks.check("return greys again once the field is empty", proxy.inserted == ["\n"])

    // A host that never reports its text: once something was typed, return still works.
    let hidden = emptySearchField(.default)
    TestEnvironment.proxy = hidden
    let hiddenKeyboard = KeyboardViewController.makeLaidOutKeyboard(width: 402)
    hiddenKeyboard.touchTestTapLetter(0)
    hiddenKeyboard.touchTestTextDidChange()
    hiddenKeyboard.touchTestTapReturn()
    checks.check("field that hides its text: return types a newline", hidden.inserted == ["Q", "\n"])

    // Twitter: @ and # in place of return on letters; Apple's usual row on 123 and #+=.
    let twitter = TestTextProxy()
    twitter.keyboardType = .twitter
    TestEnvironment.proxy = twitter
    let twitterKeyboard = KeyboardViewController.makeLaidOutKeyboard(width: 402)
    let shortcuts = { twitterKeyboard.touchTestShortcuts }
    checks.check("twitter letters: @ and #", shortcuts() == ["@", "#"])
    checks.check("twitter letters: no return", twitterKeyboard.touchTestReturn.isHidden)
    twitterKeyboard.touchTestTapMode()
    twitterKeyboard.view.layoutIfNeeded()
    checks.check("twitter 123: return", !twitterKeyboard.touchTestReturn.isHidden && shortcuts().isEmpty)
    twitterKeyboard.touchTestTapMode()
    checks.check("twitter back on letters: @ and # again", shortcuts() == ["@", "#"])
  }

  /// iPhone Duo: every key where Apple's keyboard has it, measured on the iOS 27.3 simulator at
  /// 3x. Positions are from the screen's left edge and its bottom, so each case names the
  /// insets iOS gives the keyboard view there.
  @MainActor
  static func checkDuoMatchesApple(_ checks: inout TouchChecks) {
    struct Apple {
      let name: String
      let screen: CGSize
      let regularWidth: Bool, landscape: Bool
      let inset: (side: CGFloat, bottom: CGFloat)
      let firstKey: CGFloat, key: CGFloat, pitch: CGFloat
      let shift: CGFloat, returnKey: (x: CGFloat, width: CGFloat)
      /// The top row's top and the bottom row's bottom, above the screen's bottom.
      let rows: (top: CGFloat, bottom: CGFloat), keyHeight: CGFloat
    }
    let cases = [
      Apple(
        name: "outer", screen: CGSize(width: 466, height: 678), regularWidth: false, landscape: false,
        inset: (7, 32), firstKey: 18.67, key: 37.5, pitch: 43.5, shift: 50.5, returnKey: (388.33, 59.33),
        rows: (252, 39), keyHeight: 45
      ),
      Apple(
        name: "outer landscape", screen: CGSize(width: 678, height: 466), regularWidth: false, landscape: true,
        inset: (75, 16), firstKey: 82, key: 45.2, pitch: 52.1, shift: 60.67, returnKey: (525, 71),
        rows: (180, 20), keyHeight: 33.33
      ),
      Apple(
        name: "inner", screen: CGSize(width: 669, height: 951), regularWidth: true, landscape: false,
        inset: (7, 32), firstKey: 18.67, key: 57.8, pitch: 63.67, shift: 76.67, returnKey: (560.67, 90),
        rows: (267.33, 39), keyHeight: 48.83
      ),
      Apple(
        name: "inner landscape", screen: CGSize(width: 951, height: 669), regularWidth: true, landscape: false,
        inset: (75, 16), firstKey: 82, key: 72.4, pitch: 79.33, shift: 96.33, returnKey: (757, 112),
        rows: (218, 20), keyHeight: 42.67
      ),
    ]
    for apple in cases {
      TestEnvironment.reset()
      defer { TestEnvironment.reset() }
      TestEnvironment.globe = true
      TestEnvironment.regularWidth = apple.regularWidth
      TestEnvironment.landscape = apple.landscape
      TestEnvironment.screen = apple.screen
      let keyboard = KeyboardViewController.makeLaidOutKeyboard(width: apple.screen.width - 2 * apple.inset.side)
      let height = keyboard.view.bounds.height
      func frame(_ key: UIView) -> CGRect {
        key.convert(key.bounds, to: keyboard.view).offsetBy(dx: apple.inset.side, dy: 0)
      }
      func above(_ y: CGFloat) -> CGFloat { height - y + apple.inset.bottom }
      // These views have no screen, so layout rounds to whole points, not to the 3x pixels measured.
      func near(_ a: CGFloat, _ b: CGFloat) -> Bool { abs(a - b) <= 1 }
      let name = "iPhone Duo \(apple.name)"
      let letters = keyboard.touchTestLetters.map(frame)
      let side = keyboard.touchTestSideKeys
      let q = letters[0], w = letters[1], e = letters[2], l = letters[18], m = letters[25]
      checks.check(
        "\(name): letters where Apple's are",
        near(q.minX, apple.firstKey) && near(q.width, apple.key) && near(w.minX - q.minX, apple.pitch)
          && near(letters[10].minX, apple.firstKey + apple.pitch / 2)
          && near(letters[19].minX, apple.firstKey + apple.pitch * 1.5)
      )
      checks.check(
        "\(name): rows where Apple's are",
        near(above(q.minY), apple.rows.top) && near(above(frame(side.space).maxY), apple.rows.bottom)
          && near(q.height, apple.keyHeight)
      )
      let shift = frame(side.shift), delete = frame(side.delete), returnKey = frame(keyboard.touchTestReturn)
      checks.check(
        "\(name): shift and delete as wide as Apple's",
        near(shift.minX, apple.firstKey) && near(shift.width, apple.shift)
          && near(delete.maxX, letters[9].maxX) && near(delete.width, apple.shift)
      )
      checks.check(
        "\(name): 123, globe and emoji under Q, W and E",
        near(frame(side.mode).minX, q.minX) && near(frame(side.mode).width, q.width)
          && near(frame(side.globe).minX, w.minX) && near(frame(side.globe).width, w.width)
          && near(frame(side.emoji).minX, e.minX) && near(frame(side.emoji).width, e.width)
          && near(frame(side.space).minX, letters[3].minX)
      )
      let mic = keyboard.touchTestMicKey.map(frame) ?? .zero
      checks.check(
        "\(name): the mic key under M, space ending under N",
        near(mic.minX, m.minX) && near(mic.width, m.width) && near(frame(side.space).maxX, letters[24].maxX)
      )
      checks.check(
        "\(name): return where Apple's is",
        near(returnKey.minX, apple.returnKey.x) && near(returnKey.width, apple.returnKey.width)
          && near(returnKey.minX, l.minX) && near(returnKey.maxX, letters[9].maxX) && m.maxX < returnKey.minX
      )
    }
  }

  @MainActor
  static func checkHostLayout(_ checks: inout TouchChecks) {
    TestEnvironment.reset()
    defer { TestEnvironment.reset() }

    let sharedDefaults = KeyboardHandoffProvider.shared.sharedDefaults()
    let agentKey = "keyboard_agent_enabled"
    let savedAgentEnabled = sharedDefaults?.object(forKey: agentKey)
    defer {
      if let savedAgentEnabled { sharedDefaults?.set(savedAgentEnabled, forKey: agentKey) }
      else { sharedDefaults?.removeObject(forKey: agentKey) }
    }
    sharedDefaults?.set("1", forKey: agentKey)

    for (width, tablet) in [(CGFloat(852), false), (CGFloat(1024), true)] {
      TestEnvironment.tablet = tablet
      TestEnvironment.landscape = !tablet
      let keyboard = KeyboardViewController.makeLaidOutKeyboard(width: width)
      let optionsFace = keyboard.uiTestOptionsFrame
      let agentFace = keyboard.touchTestAgentFrame
      checks.check("\(width)pt: agent button sits to the trailing side of options",
                   !keyboard.touchTestAgentButton.isHidden && agentFace.minX >= optionsFace.maxX + 7.5)
      for button in [keyboard.touchTestOptionsButton, keyboard.touchTestAgentButton] {
        let face = button.convert(button.bounds, to: keyboard.view)
        let point = CGPoint(x: face.midX, y: face.minY - 6)
        let hit = keyboard.view.hitTest(point, with: nil)
        checks.check("\(width)pt: top padding routes to \(button.accessibilityLabel ?? "button")",
                     hit?.isDescendant(of: button) == true)
      }
      if !tablet {
        keyboard.touchTestPressLetter(0)
        let firstKey = keyboard.touchTestLetters[0]
        let face = firstKey.convert(firstKey.bounds, to: keyboard.view)
        let preview = keyboard.touchTestPreviewFrame
        checks.check("landscape: first key's 50pt preview head clears the keys",
                     preview.minY >= 0 && preview.minY + 50 <= face.minY + 0.5)
        checks.check("landscape: edge preview stays aligned with its key", abs(preview.minX - face.minX) < 0.5)
      }
    }

    TestEnvironment.reset()
    func checkRows(_ keyboard: KeyboardViewController, _ name: String) {
      let heights = keyboard.touchTestVisibleRowHeights
      // A 259pt host leaves 161pt for four rows after the toolbar, padding and gaps.
      checks.check("259pt host: four evenly sized \(name) rows (\(heights))",
                   heights.count == 4 && heights.allSatisfy { (40...41).contains($0) })
    }
    for page: TestPage in [.letters, .numbers, .symbols] {
      checkRows(KeyboardViewController.makeLaidOutKeyboard(width: 402, page: page, height: 259), "\(page)")
    }
    TestEnvironment.proxy.keyboardType = .numberPad
    checkRows(KeyboardViewController.makeLaidOutKeyboard(width: 402, height: 259), "number pad")
  }

  /// Layout follows rotation, the globe key, the real width, a short view and the review card.
  @MainActor
  static func checkLayoutChanges(_ checks: inout TouchChecks) {
    TestEnvironment.reset()
    defer { TestEnvironment.reset() }

    func layout(_ controller: KeyboardViewController, width: CGFloat, height: CGFloat) {
      controller.view.frame = CGRect(x: 0, y: 0, width: width, height: height)
      controller.view.setNeedsLayout()
      controller.view.layoutIfNeeded()
    }

    // Rotation lays out at the new width before the size class flips; the flip alone must
    // still bring the landscape keys.
    let rotated = KeyboardViewController.makeLaidOutKeyboard(width: 852)
    checks.check("852pt with a regular size class: portrait metrics", !rotated.touchTestIsLandscape)
    TestEnvironment.landscape = true
    layout(rotated, width: 852, height: rotated.view.bounds.height)
    checks.check("size class flip alone: landscape metrics", rotated.touchTestIsLandscape)
    checks.check(
      "size class flip alone: rows rebuilt at landscape height",
      abs(rotated.touchTestLetters[0].bounds.height - rotated.touchTestLandscapeKeyHeight) < 0.5
    )
    TestEnvironment.landscape = false

    // needsInputModeSwitchKey settling after the keys were built brings the globe key.
    let settling = KeyboardViewController.makeLaidOutKeyboard(width: 375)
    checks.check("no globe key while needsInputModeSwitchKey is false", !settling.touchTestBuiltWithGlobe)
    TestEnvironment.globe = true
    layout(settling, width: 375, height: settling.view.bounds.height)
    checks.check("needsInputModeSwitchKey turning true rebuilds with the globe key", settling.touchTestBuiltWithGlobe)
    TestEnvironment.globe = false

    // The same on an iPad, where the globe key doesn't change the metrics.
    TestEnvironment.tablet = true
    let settlingTablet = KeyboardViewController.makeLaidOutKeyboard(width: 1024)
    TestEnvironment.globe = true
    layout(settlingTablet, width: 1024, height: settlingTablet.view.bounds.height)
    checks.check("iPad: needsInputModeSwitchKey turning true rebuilds with the globe key", settlingTablet.touchTestBuiltWithGlobe)
    TestEnvironment.globe = false
    TestEnvironment.tablet = false

    // Keys are first built against the screen's width; their reach follows the real one. In
    // landscape the metrics don't change with the width, so nothing rebuilds the keys.
    TestEnvironment.landscape = true
    let narrow = KeyboardViewController.makeLaidOutKeyboard(width: 812)
    let keyWidth = narrow.touchTestLetters[0].bounds.width
    checks.check(
      "touch reach follows the laid-out key width (\(narrow.touchTestLetters[0].hitTestOutsets.left) vs \(keyWidth))",
      abs(narrow.touchTestLetters[0].hitTestOutsets.left - keyWidth) < 0.5
    )
    TestEnvironment.landscape = false

    // A view shorter than the keyboard keeps the toolbar on screen.
    let short = KeyboardViewController.makeLaidOutKeyboard(width: 402, height: 200)
    let toolbar = short.touchTestToolbar.convert(short.touchTestToolbar.bounds, to: short.view)
    checks.check("short view: toolbar stays on screen (top \(toolbar.minY))", toolbar.minY >= -0.5)

    // The review card grows the keyboard while it shows, and gives the height back.
    let card = KeyboardViewController.makeLaidOutKeyboard(width: 402)
    let keyboardHeight = card.touchTestKeyboardHeight
    card.touchTestShowReviewCard(true)
    checks.check(
      "review card: keyboard 40pt taller",
      card.touchTestHeightConstant == keyboardHeight + card.touchTestReviewExtraHeight
    )
    card.touchTestShowReviewCard(false)
    checks.check("review card gone: Apple's height again", card.touchTestHeightConstant == keyboardHeight)

    // A regenerate keeps the card's height while it writes, through an error and back.
    let cardHeight = keyboardHeight + card.touchTestReviewExtraHeight
    // Only a layout the keyboard asked for, as iOS runs it.
    func height() -> CGFloat? {
      card.view.layoutIfNeeded()
      return card.touchTestHeightConstant
    }
    card.touchTestShowAgentResult()
    card.touchTestRegenerate()
    checks.check("regenerating: the card's height stays", height() == cardHeight)
    card.touchTestAgentError()
    checks.check("regenerate failed: card back at its height", height() == cardHeight)
    card.touchTestRegenerate()
    card.touchTestEndCardAction()
    checks.check("action over without the card: Apple's height again", height() == keyboardHeight)
    card.touchTestShowAgentResult()
    card.touchTestDismissCard()
    checks.check("card dismissed: Apple's height again", height() == keyboardHeight)

    card.checkRegenerateResume(&checks)

    // A docked iPad keyboard keeps the height it had before the rebuild.
    TestEnvironment.tablet = true
    let tablet = KeyboardViewController.makeLaidOutKeyboard(width: 1024)
    checks.check("iPad: 309pt, with a gap above the toolbar", tablet.touchTestIsTablet && tablet.touchTestKeyboardHeight == 309 && tablet.uiTestPillFrame.minY > 0)
    let floating = KeyboardViewController.makeLaidOutKeyboard(width: 320)
    checks.check("floating iPad keyboard: phone metrics", !floating.touchTestIsTablet)

    // iPhone Duo: a phone that needs the globe key. Its inner display has iPad's size classes
    // and its outer one is wider than any other iPhone; both take the Duo metrics.
    TestEnvironment.tablet = false
    TestEnvironment.globe = true
    TestEnvironment.regularWidth = true
    TestEnvironment.screen = CGSize(width: 669, height: 951)
    let duoInner = KeyboardViewController.makeLaidOutKeyboard(width: 655)
    checks.check(
      "iPhone Duo inner display: Duo metrics, not iPad's",
      !duoInner.touchTestIsTablet && duoInner.touchTestDuo == "openPortrait"
    )
    TestEnvironment.regularWidth = false
    TestEnvironment.screen = CGSize(width: 466, height: 678)
    let duoOuter = KeyboardViewController.makeLaidOutKeyboard(width: 452)
    checks.check("iPhone Duo outer display: Duo metrics", duoOuter.touchTestDuo == "closedPortrait")
    // Live fold/unfold on an already-open keyboard: outer (452) -> inner upright (655) ->
    // inner sideways (801) -> folded back (452) -> outer sideways (528).
    TestEnvironment.regularWidth = true
    TestEnvironment.screen = CGSize(width: 669, height: 951)
    layout(duoOuter, width: 655, height: duoOuter.view.bounds.height)
    checks.check("iPhone Duo unfold (452 -> 655): the inner display's keys", duoOuter.touchTestDuo == "openPortrait")
    layout(duoOuter, width: 801, height: duoOuter.view.bounds.height)
    let duoSidewaysKeyWidth = duoOuter.touchTestLetters[0].bounds.width
    checks.check(
      "iPhone Duo inner sideways (801): landscape keys and updated touch reach",
      duoOuter.touchTestDuo == "openLandscape" && duoOuter.touchTestIsLandscape
        && abs(duoSidewaysKeyWidth - 72.4) < 0.5
        && abs(duoOuter.touchTestLetters[0].hitTestOutsets.left - duoSidewaysKeyWidth) < 0.5
    )
    TestEnvironment.regularWidth = false
    TestEnvironment.screen = CGSize(width: 466, height: 678)
    layout(duoOuter, width: 452, height: duoOuter.view.bounds.height)
    checks.check("iPhone Duo fold (801 -> 452): the outer display's keys", duoOuter.touchTestDuo == "closedPortrait")
    TestEnvironment.landscape = true
    TestEnvironment.screen = CGSize(width: 678, height: 466)
    layout(duoOuter, width: 528, height: duoOuter.view.bounds.height)
    checks.check("iPhone Duo outer sideways (528): landscape keys", duoOuter.touchTestDuo == "closedLandscape")
    TestEnvironment.landscape = false
    // A narrow/floating keyboard on Duo's regular × regular inner display does not take Duo inner metrics.
    TestEnvironment.regularWidth = true
    TestEnvironment.screen = CGSize(width: 669, height: 951)
    let duoFloating = KeyboardViewController.makeLaidOutKeyboard(width: 320)
    checks.check("iPhone Duo narrow floating width: phone metrics, not openPortrait", duoFloating.touchTestDuo == nil && duoFloating.touchTestMicKey == nil)
    // Late-settling needsInputModeSwitchKey on Duo switches from tablet/large to Duo and reveals the Full Access panel globe.
    TestEnvironment.globe = false
    TestEnvironment.fullAccess = false
    let duoSettling = KeyboardViewController.makeLaidOutKeyboard(width: 655)
    let globeHiddenBefore = duoSettling.touchTestFullAccessPanelGlobeHidden == true
    TestEnvironment.globe = true
    layout(duoSettling, width: 655, height: duoSettling.view.bounds.height)
    checks.check(
      "iPhone Duo late globe settling: switches to Duo, adds mic key, and shows Full Access globe",
      globeHiddenBefore && duoSettling.touchTestFullAccessPanelGlobeHidden == false
        && duoSettling.touchTestDuo == "openPortrait" && duoSettling.touchTestMicKey != nil
    )
    TestEnvironment.regularWidth = false
    TestEnvironment.screen = CGSize(width: 466, height: 678)
    // The mic key hides on field types with their own bottom-row keys, and reappears on Twitter 123/#+=.
    TestEnvironment.fullAccess = true
    for type: UIKeyboardType in [.URL, .emailAddress, .webSearch, .twitter] {
      TestEnvironment.proxy = TestTextProxy()
      TestEnvironment.proxy.keyboardType = type
      let fieldBoard = KeyboardViewController.makeLaidOutKeyboard(width: 452)
      let hiddenOnLetters = fieldBoard.touchTestMicKey?.isHidden == true
      if type == .twitter {
        fieldBoard.touchTestTapMode()
        let shownOnNumbers = fieldBoard.touchTestMicKey?.isHidden == false
        checks.check("iPhone Duo twitter: mic key hides on letters and returns on 123", hiddenOnLetters && shownOnNumbers)
      } else {
        checks.check("iPhone Duo \(type.rawValue): mic key hides with emoji key", hiddenOnLetters)
      }
    }
    TestEnvironment.proxy = TestTextProxy()
    // The mic key is the pill under another finger: with Full Access off it asks for it.
    TestEnvironment.fullAccess = false
    let noAccess = KeyboardViewController.makeLaidOutKeyboard(width: 452)
    noAccess.touchTestCloseFullAccessPanel()
    let panelClosed = noAccess.touchTestFullAccessPanelDismissed
    noAccess.touchTestTapMicKey()
    checks.check(
      "iPhone Duo mic key: does what the pill does",
      noAccess.touchTestMicKey != nil && noAccess.touchTestPillActions == ["handleFullAccessPillTapped"]
        && panelClosed && !noAccess.touchTestFullAccessPanelDismissed
    )
    TestEnvironment.fullAccess = true
    // A Home-button iPhone has the globe key too, and stays what it was, either way up.
    TestEnvironment.screen = TestEnvironment.phoneScreen
    let homeButton = KeyboardViewController.makeLaidOutKeyboard(width: 375)
    TestEnvironment.landscape = true
    let homeButtonLandscape = KeyboardViewController.makeLaidOutKeyboard(width: 667)
    checks.check(
      "iPhone SE with the globe key: never the Duo keys or its mic key",
      homeButton.touchTestMicKey == nil && homeButton.touchTestDuo == nil && homeButtonLandscape.touchTestDuo == nil && homeButtonLandscape.touchTestIsLandscape
    )
    TestEnvironment.landscape = false
    TestEnvironment.globe = false
    // An iPad shows the globe key as well.
    TestEnvironment.tablet = true
    TestEnvironment.globe = true
    let tabletWithGlobe = KeyboardViewController.makeLaidOutKeyboard(width: 1024)
    checks.check("iPad with the globe key: iPad metrics", tabletWithGlobe.touchTestIsTablet && tabletWithGlobe.touchTestDuo == nil)
    TestEnvironment.tablet = false
    TestEnvironment.globe = false
    // A Pro Max in landscape is regular wide but compact high: still the phone landscape layout.
    TestEnvironment.regularWidth = true
    TestEnvironment.landscape = true
    let proMaxLandscape = KeyboardViewController.makeLaidOutKeyboard(width: 956)
    checks.check("Pro Max landscape: landscape metrics, not iPad", !proMaxLandscape.touchTestIsTablet && proMaxLandscape.touchTestIsLandscape)
  }

  /// iPhone Duo mic key: direct prewarm/cancel/tap, held dictation, handoff URLs, meeting guard
  /// (including VoiceOver and no double click), busy disabled state, trackpad suppression, rollover.
  @MainActor
  static func checkDuoMicKey(_ checks: inout TouchChecks) {
    TestEnvironment.reset()
    defer { TestEnvironment.reset() }
    final class FeedbackCounter: KeyFeedbackGenerating {
      var clicks = 0
      func click() { clicks += 1 }
      func tap() {}
      func tick() {}
    }
    func makeDuoBoard() -> (KeyboardViewController, FakeDirectDictation, FeedbackCounter, TestTextProxy) {
      TestEnvironment.reset()
      TestEnvironment.globe = true
      TestEnvironment.screen = CGSize(width: 466, height: 678)
      let proxy = TestTextProxy()
      proxy.tracksText = true
      TestEnvironment.proxy = proxy
      let board = KeyboardViewController.makeLaidOutKeyboard(width: 452)
      let direct = FakeDirectDictation()
      let feedback = FeedbackCounter()
      board.touchTestSetFeedback(feedback)
      board.touchTestUseDirect(direct)
      board.touchTestRefreshPill()
      return (board, direct, feedback, proxy)
    }

    // 1. Direct dictation: touchDown prewarms, dragExit cancels prewarm without blocking tap,
    //    touchCancel cancels prewarm, touchUpInside starts recording.
    do {
      let (board, direct, _, _) = makeDuoBoard()
      board.touchTestPressMicKey()
      let prewarmed = direct.prepareCaptures == 1
      board.touchTestCancelMicKey()
      let cancelled = direct.cancelPreparedCaptures == 1
      board.touchTestPressMicKey()
      board.touchTestDragExitMicKey()
      let cancelledOnDrag = direct.cancelPreparedCaptures == 2
      board.touchTestLiftMicKey(with: TestTouchEvent())
      checks.check(
        "Duo mic key direct: prewarms on down, cancels on cancel/dragExit, starts on lift after drag-back",
        prewarmed && cancelled && cancelledOnDrag && direct.starts == 1
      )
      direct.push(.idle)
    }

    // 2. Busy state ("Transcribing"): mic key dims (.notEnabled), plays 0 clicks, fires nothing.
    do {
      let (board, direct, feedback, _) = makeDuoBoard()
      direct.push(.transcribing)
      let disabledTrait = board.touchTestMicKey?.accessibilityTraits.contains(.notEnabled) == true
      let clicksBefore = feedback.clicks
      let startsBefore = direct.starts
      board.touchTestTapMicKey()
      checks.check(
        "Duo mic key busy: disabled during Transcribing with no click or action",
        disabledTrait && feedback.clicks == clicksBefore && direct.starts == startsBefore
      )
      direct.push(.idle)
    }

    // 3. Held dictation: label reflects "Insert dictation", tap inserts held dictation.
    do {
      let (board, direct, _, _) = makeDuoBoard()
      direct.hasHeldDictation = true
      board.touchTestRefreshPill()
      let label = board.touchTestMicKey?.accessibilityLabel
      board.touchTestTapMicKey()
      checks.check(
        "Duo mic key held dictation: announces and inserts held dictation",
        label == "Insert dictation" && direct.heldInserts == 1
      )
      direct.hasHeldDictation = false
    }

    // 4. Handoff: opens dictation wake URL, refuses/noOpener shows Open OpenWhispr (including during Tap to open app).
    do {
      let (board, direct, _, _) = makeDuoBoard()
      direct.canRecordHere = false
      board.touchTestRefreshPill()
      if #available(iOS 16.0, *) {
        final class Opened { var urls = [URL]() }
        let opened = Opened()
        board.touchTestSetOpener(OpenURLAction { url in
          opened.urls.append(url)
          return .handled
        })
        board.touchTestTapMicKey()
        checks.check(
          "Duo mic key handoff: opens wake URL with intent=dictation",
          opened.urls.count == 1 && opened.urls[0].absoluteString.contains("intent=dictation")
        )
        board.touchTestSetOpener(OpenURLAction { _ in .discarded })
        board.touchTestTapMicKey()
        checks.check(
          "Duo mic key handoff refused: pill shows Open OpenWhispr",
          board.touchTestPillTitle == "Open OpenWhispr"
        )
        // Refusal during "Tap to open app" issue state (isRecordButtonAtRest == false, pillOpensApp == true).
        direct.push(.failed(.captureUnavailable))
        board.touchTestTapMicKey()
        checks.check(
          "Duo mic key handoff refused during Tap to open app: pill shows Open OpenWhispr",
          board.touchTestPillTitle == "Open OpenWhispr"
        )
      }
      board.touchTestRefreshPill()
      board.touchTestSetOpener(nil)
      board.touchTestTapMicKey()
      checks.check(
        "Duo mic key handoff without opener: pill shows Open OpenWhispr",
        board.touchTestPillTitle == "Open OpenWhispr"
      )
    }

    // 5. Meeting guard: physical tap plays exactly 1 click (no double click), and VoiceOver tap
    //    without touchDown still blocks handoff openURLAction over an active meeting.
    if let defaults = KeyboardHandoffProvider.shared.sharedDefaults() {
      let leaseKey = MeetingCaptureLease.heartbeatKey
      let savedLease = defaults.object(forKey: leaseKey)
      defer {
        if let savedLease { defaults.set(savedLease, forKey: leaseKey) }
        else { defaults.removeObject(forKey: leaseKey) }
        defaults.synchronize()
      }
      defaults.set(String(Int64(Date().timeIntervalSince1970 * 1000)), forKey: leaseKey)
      defaults.synchronize()
      let (board, direct, feedback, _) = makeDuoBoard()
      let clicksBefore = feedback.clicks
      board.touchTestTapMicKey()
      checks.check(
        "Duo mic key during meeting: single click and shows meeting hint",
        feedback.clicks == clicksBefore + 1 && board.touchTestPillTitle == MeetingCaptureLease.unavailableHint
      )

      // Meeting starts after handoff pill was drawn; VoiceOver fires touchUpInside without touchDown.
      defaults.removeObject(forKey: leaseKey)
      defaults.synchronize()
      direct.canRecordHere = false
      board.touchTestRefreshPill()
      if #available(iOS 16.0, *) {
        final class Opened { var count = 0 }
        let opened = Opened()
        board.touchTestSetOpener(OpenURLAction { _ in opened.count += 1; return .handled })
        defaults.set(String(Int64(Date().timeIntervalSince1970 * 1000)), forKey: leaseKey)
        defaults.synchronize()
        let voClicksBefore = feedback.clicks
        board.touchTestLiftMicKey(with: nil)
        checks.check(
          "Duo mic key VoiceOver during meeting: blocks handoff openURLAction with single click",
          opened.count == 0 && feedback.clicks == voClicksBefore + 1
            && board.touchTestPillTitle == MeetingCaptureLease.unavailableHint
        )
      }
    }

    // 6. Trackpad suppression: no prewarm, click, or start during trackpad or on lift after trackpad ends.
    do {
      let (board, direct, feedback, _) = makeDuoBoard()
      board.viewWillAppear(false)
      board.touchTestStartPendingSpaceWithTimer()
      board.uiTestTrackpad { $0.holdTimerFired(time: TrackpadGesture.holdThreshold) }
      let clicksBefore = feedback.clicks
      board.touchTestPressMicKey()
      board.touchTestLiftMicKey(with: TestTouchEvent())
      board.uiTestTrackpad { $0.ended(at: CGPoint(x: 200, y: 250), time: TrackpadGesture.holdThreshold + 0.1) }
      board.touchTestLiftMicKey(with: TestTouchEvent())
      checks.check(
        "Duo mic key trackpad: suppressed during tracking and on lift after tracking ends",
        direct.prepareCaptures == 0 && direct.starts == 0 && feedback.clicks == clicksBefore
      )
    }

    // 7. Rollover: held letter into mic key flushes the letter before dictation starts.
    do {
      let (board, direct, _, proxy) = makeDuoBoard()
      board.touchTestPressLetter(15) // h
      board.touchTestTapMicKey()
      checks.check(
        "Duo mic key rollover: flushes held letter before starting dictation",
        proxy.documentContextBeforeInput?.lowercased() == "h" && direct.starts == 1
      )
      direct.push(.idle)
    }
  }

  /// Shift, delete and quotes.
  @MainActor
  /// Rollover: a letter still held when another key goes down types at once, so fast typing
  /// keeps the order the keys went down in, whatever order the fingers lift.
  /// Letter indexes on QWERTY: q 0, e 2, h 15.
  static func checkRollover(_ checks: inout TouchChecks) {
    TestEnvironment.reset()
    defer { TestEnvironment.reset() }

    func keyboard() -> (KeyboardViewController, TestTextProxy) {
      let proxy = TestTextProxy()
      TestEnvironment.proxy = proxy
      return (KeyboardViewController.makeLaidOutKeyboard(width: 402), proxy)
    }

    var (board, proxy) = keyboard()
    board.touchTestPressLetter(15)
    board.touchTestLiftLetter(15)
    checks.check("rollover: a single tap types once (\(proxy.inserted))", proxy.inserted == ["H"])

    (board, proxy) = keyboard()
    board.touchTestPressLetter(15)
    board.touchTestPressLetter(2)
    checks.check("rollover: a held letter types when the next key goes down (\(proxy.inserted))", proxy.inserted == ["H"])
    board.touchTestLiftLetter(2)
    board.touchTestLiftLetter(15)
    checks.check(
      "rollover: keys keep the order they went down in, lifted in reverse (\(proxy.inserted))",
      proxy.inserted == ["H", "e"]
    )

    (board, proxy) = keyboard()
    board.touchTestPressLetter(15)
    board.touchTestPressLetter(2)
    board.touchTestLiftLetter(15)
    board.touchTestLiftLetter(2)
    checks.check("rollover: a committed letter isn't typed again at its lift (\(proxy.inserted))", proxy.inserted == ["H", "e"])

    (board, proxy) = keyboard()
    board.touchTestPressLetter(15)
    board.touchTestLoseLetter(15)
    checks.check("rollover: a press that slides off types nothing, as before (\(proxy.inserted))", proxy.inserted.isEmpty)

    (board, proxy) = keyboard()
    board.touchTestPressLetter(15)
    board.touchTestPressLetter(2)
    board.touchTestLoseLetter(15)
    board.touchTestLiftLetter(2)
    checks.check("rollover: a committed letter stays typed if its finger slides off (\(proxy.inserted))", proxy.inserted == ["H", "e"])

    (board, proxy) = keyboard()
    board.touchTestPressLetter(2)
    board.touchTestPressLetter(15)
    board.touchTestAccentHoldBegins(2)
    checks.check("rollover: a committed letter opens no accent row", !board.touchTestAccentRowOpen)
    board.touchTestLiftLetter(2)
    board.touchTestLiftLetter(15)
    checks.check("rollover: and adds nothing at its lift (\(proxy.inserted))", proxy.inserted == ["E", "h"])

    (board, proxy) = keyboard()
    board.touchTestPressLetter(2)
    board.touchTestAccentHoldBegins(2)
    checks.check("rollover: (setup) holding e opens its accent row", board.touchTestAccentRowOpen)
    board.touchTestPressLetter(15)
    checks.check("rollover: a letter showing its accent row isn't typed by the next key (\(proxy.inserted))", proxy.inserted.isEmpty)

    // Verify real UIControl & gesture wiring on Backspace, Shift, and letter keys.
    (board, proxy) = keyboard()
    checks.check(
      "wiring: backspace routes touchDown/touchUpInside/cancel and 0.42s long-press",
      board.touchTestDeleteActions(for: .touchDown) == ["handleBackspaceDown:"]
        && board.touchTestDeleteActions(for: .touchUpInside) == ["handleBackspaceTapped:forEvent:"]
        && board.touchTestDeleteActions(for: .touchUpOutside) == ["handleBackspaceReleased:"]
        && board.touchTestDeleteActions(for: .touchCancel) == ["handleBackspaceReleased:"]
        && board.touchTestDeleteLongPressDuration == 0.42
    )
    checks.check(
      "wiring: shift routes touchDown/touchUpInside/cancel for chording",
      board.touchTestShiftActions(for: .touchDown) == ["handleShiftDown:"]
        && board.touchTestShiftActions(for: .touchUpInside) == ["handleShiftTapped:forEvent:"]
        && board.touchTestShiftActions(for: .touchUpOutside) == ["handleShiftReleased:"]
        && board.touchTestShiftActions(for: .touchCancel) == ["handleShiftReleased:"]
    )
    checks.check(
      "wiring: mode button routes touchDown/touchUpInside/cancel",
      board.touchTestModeActions(for: .touchDown) == ["handleModeKeyDown:"]
        && board.touchTestModeActions(for: .touchUpInside) == ["handleModeKeyTapped:forEvent:"]
        && board.touchTestModeActions(for: .touchUpOutside) == ["handleModeKeyReleased:"]
        && board.touchTestModeActions(for: .touchCancel) == ["handleModeKeyReleased:"]
    )
    checks.check(
      "wiring: character keys separate dragExit/dragEnter from terminal release",
      board.touchTestLetterActions(for: .touchUpInside) == ["handleCharacterKeyTapped:forEvent:", "handleCharacterKeyReleased:"]
        && board.touchTestLetterActions(for: .touchDragExit) == ["handleCharacterKeyDragExit:"]
        && board.touchTestLetterActions(for: .touchDragEnter) == ["handleCharacterKeyDragEnter:"]
        && board.touchTestLetterActions(for: .touchUpOutside) == ["handleCharacterKeyReleased:"]
    )

    (board, proxy) = keyboard()
    proxy.tracksText = true
    board.touchTestPressLetter(15)
    board.touchTestPressDelete()
    checks.check(
      "rollover: delete going down types the held letter first and then deletes it (\(proxy.inserted), text=\(proxy.documentContextBeforeInput ?? "nil"))",
      proxy.inserted == ["H"] && proxy.deletes == 1 && proxy.documentContextBeforeInput == ""
    )
    board.touchTestTapDelete()
    checks.check("rollover: lifting delete does not delete a second time (deletes=\(proxy.deletes))", proxy.deletes == 1)
    board.touchTestLiftLetter(15)
    checks.check("rollover: once (\(proxy.inserted))", proxy.inserted == ["H"])

    // Rolling from Backspace into the replacement letter deletes first, then inserts.
    (board, proxy) = keyboard()
    proxy.tracksText = true
    proxy.documentContextBeforeInput = "Helx"
    board.touchTestPressDelete()
    board.touchTestPressLetter(15)
    board.touchTestLiftLetter(15)
    board.touchTestTapDelete()
    checks.check(
      "rollover: delete-to-letter deletes before inserting the replacement (\(proxy.documentContextBeforeInput ?? "nil"))",
      proxy.documentContextBeforeInput == "Helh" && proxy.deletes == 1
    )

    // Backspace touchDown followed by touchUpOutside clears state so a later VoiceOver tap deletes.
    (board, proxy) = keyboard()
    proxy.tracksText = true
    proxy.documentContextBeforeInput = "Ab"
    board.touchTestPressDelete()
    board.touchTestReleaseDeleteOutside()
    board.touchTestTapDelete()
    checks.check(
      "backspace: release outside does not block a later touch-free tap (\(proxy.documentContextBeforeInput ?? "nil"))",
      proxy.documentContextBeforeInput == "" && proxy.deletes == 2
    )

    // Rolling from Space into the next word's first letter puts the space before the letter and clears timer.
    (board, proxy) = keyboard()
    proxy.tracksText = true
    proxy.documentContextBeforeInput = "Hello"
    board.touchTestStartPendingSpaceWithTimer()
    board.touchTestPressLetter(15)
    board.touchTestLiftLetter(15)
    board.uiTestTrackpad { $0.ended(at: CGPoint(x: 200, y: 250), time: 0.08) }
    checks.check(
      "rollover: space-to-letter inserts the space before the next letter and clears timer (\(proxy.documentContextBeforeInput ?? "nil"))",
      proxy.documentContextBeforeInput == "Hello h" && !board.touchTestHasTrackpadTimer
    )

    // Rolling from Space into Shift preserves Shift for the next letter.
    (board, proxy) = keyboard()
    proxy.tracksText = true
    proxy.documentContextBeforeInput = "Hello"
    board.viewWillAppear(false)
    board.touchTestStartPendingSpaceWithTimer()
    board.touchTestPressShift()
    board.touchTestPressLetter(15)
    board.touchTestLiftShift(with: TestTouchEvent())
    board.touchTestLiftLetter(15, with: TestTouchEvent())
    board.uiTestTrackpad { $0.ended(at: CGPoint(x: 200, y: 250), time: 0.08) }
    checks.check(
      "rollover: space-to-shift keeps shift on for the next word (\(proxy.documentContextBeforeInput ?? "nil"))",
      proxy.documentContextBeforeInput == "Hello H"
    )

    // Chording Shift + letter mid-sentence capitalises the chorded letter, not the one after it.
    // QWERTY indexes: w 1, o 8.
    (board, proxy) = keyboard()
    proxy.tracksText = true
    proxy.documentContextBeforeInput = "hello "
    board.viewWillAppear(false)
    let chordTouch = TestTouchEvent()
    board.touchTestPressShift()
    board.touchTestPressLetter(1)
    board.touchTestLiftShift(with: chordTouch)
    board.touchTestLiftLetter(1, with: chordTouch)
    board.touchTestPressLetter(8)
    board.touchTestLiftLetter(8, with: chordTouch)
    checks.check(
      "rollover: shift+letter chording capitalises the held letter (\(proxy.documentContextBeforeInput ?? "nil"))",
      proxy.documentContextBeforeInput == "hello Wo"
    )

    // Rolling from Space into a digit on 123 after typing a symbol returns cleanly to letters
    // without staging or typing the hidden digit on physical touch-up.
    (board, proxy) = keyboard()
    proxy.tracksText = true
    board.touchTestTapMode()
    board.touchTestTapNumberKey("5")
    board.touchTestStartPendingSpaceWithTimer()
    board.touchTestPressNumberKey("6")
    board.touchTestLiftNumberKey("6", with: TestTouchEvent())
    checks.check(
      "rollover: space-to-symbol returning to letters does not stage or type hidden symbol (letters=\(board.uiTestIsLettersMode), held=\(board.touchTestHeldLetterCount), text=\(proxy.documentContextBeforeInput ?? "nil"))",
      board.uiTestIsLettersMode && board.touchTestHeldLetterCount == 0 && proxy.documentContextBeforeInput == "5 "
    )

    // Rolling from Space or apostrophe into ABC or #+= on 123 does not double-flip layoutMode
    // regardless of lift order (natural Space-up-first or reversed ABC-up-first).
    (board, proxy) = keyboard()
    proxy.tracksText = true
    board.touchTestTapMode()
    board.touchTestTapNumberKey("5")
    board.touchTestStartPendingSpaceWithTimer()
    let modeRolloverTouch = TestTouchEvent()
    board.touchTestPressMode()
    board.uiTestTrackpad { $0.ended(at: CGPoint(x: 200, y: 250), time: 0.08) }
    board.touchTestLiftMode(with: modeRolloverTouch)
    checks.check(
      "rollover: space-to-ABC on 123 stays on letters in natural lift order (letters=\(board.uiTestIsLettersMode), text=\(proxy.documentContextBeforeInput ?? "nil"))",
      board.uiTestIsLettersMode && proxy.documentContextBeforeInput == "5 "
    )
    board.touchTestTapMode()
    board.touchTestTapNumberKey("5")
    board.touchTestStartPendingSpaceWithTimer()
    board.touchTestTapMode()
    checks.check(
      "rollover: space-to-ABC on 123 stays on letters in reversed lift order (letters=\(board.uiTestIsLettersMode), text=\(proxy.documentContextBeforeInput ?? "nil"))",
      board.uiTestIsLettersMode && proxy.documentContextBeforeInput == "5 5 "
    )
    board.touchTestTapMode()
    board.touchTestTapNumberKey("5")
    board.touchTestStartPendingSpaceWithTimer()
    board.touchTestPressPage()
    board.uiTestTrackpad { $0.ended(at: CGPoint(x: 200, y: 250), time: 0.08) }
    board.touchTestLiftPage(with: modeRolloverTouch)
    checks.check(
      "rollover: space-to-#+= on 123 stays on letters in natural lift order (letters=\(board.uiTestIsLettersMode), text=\(proxy.documentContextBeforeInput ?? "nil"))",
      board.uiTestIsLettersMode && proxy.documentContextBeforeInput == "5 5 5 "
    )
    board.touchTestTapMode()
    board.touchTestTapNumberKey("5")
    board.touchTestStartPendingSpaceWithTimer()
    board.touchTestTapPage()
    checks.check(
      "rollover: space-to-#+= on 123 stays on letters in reversed lift order (letters=\(board.uiTestIsLettersMode), text=\(proxy.documentContextBeforeInput ?? "nil"))",
      board.uiTestIsLettersMode && proxy.documentContextBeforeInput == "5 5 5 5 "
    )
    board.touchTestTapMode()
    board.touchTestPressNumberKey("'")
    board.touchTestPressMode()
    board.touchTestLiftNumberKey("'", with: modeRolloverTouch)
    board.touchTestLiftMode(with: modeRolloverTouch)
    checks.check(
      "rollover: apostrophe-to-ABC on 123 stays on letters in natural lift order (letters=\(board.uiTestIsLettersMode))",
      board.uiTestIsLettersMode && (proxy.documentContextBeforeInput?.hasSuffix("\u{2018}") == true || proxy.documentContextBeforeInput?.hasSuffix("'") == true)
    )

    // Active trackpad mode suppresses new touches at KeyboardRowsStack.hitTest, blocks stray
    // second-finger key touches and accent holds, and prevents suppressed physical touches from
    // firing on lift after trackpad ends.
    (board, proxy) = keyboard()
    proxy.tracksText = true
    proxy.documentContextBeforeInput = "Hello"
    board.viewWillAppear(false)
    let samplePoint = board.touchTestLetters[15].convert(board.touchTestLetters[15].bounds, to: board.touchTestRows)
    let hitBeforeTrackpad = board.touchTestRows.hitTest(CGPoint(x: samplePoint.midX, y: samplePoint.midY), with: nil)
    board.touchTestStartPendingSpaceWithTimer()
    board.uiTestTrackpad { $0.holdTimerFired(time: TrackpadGesture.holdThreshold) }
    let hitDuringTrackpad = board.touchTestRows.hitTest(CGPoint(x: samplePoint.midX, y: samplePoint.midY), with: nil)
    let physicalTouch = TestTouchEvent()
    board.touchTestPressDelete()
    board.touchTestPressLetter(15)
    board.touchTestPressShift()
    board.touchTestPressMode()
    board.touchTestPressReturn()
    board.touchTestAccentHoldBegins(2)
    checks.check(
      "trackpad: active tracking suppresses hitTest and ignores stray keys and accent hold (\(proxy.documentContextBeforeInput ?? "nil"))",
      hitBeforeTrackpad != nil && hitDuringTrackpad == nil
        && board.touchTestIsTrackpadTracking && proxy.documentContextBeforeInput == "Hello" && proxy.deletes == 0
        && !board.touchTestAccentRowOpen && !board.touchTestShift && board.uiTestIsLettersMode
    )
    // Ending trackpad restores hitTest and lifting those suppressed physical touches must not fire.
    board.uiTestTrackpad { $0.ended(at: CGPoint(x: 200, y: 250), time: TrackpadGesture.holdThreshold + 0.1) }
    let hitAfterTrackpad = board.touchTestRows.hitTest(CGPoint(x: samplePoint.midX, y: samplePoint.midY), with: nil)
    board.touchTestLiftLetter(15, with: physicalTouch)
    board.touchTestTapDelete(with: physicalTouch)
    board.touchTestLiftShift(with: physicalTouch)
    board.touchTestLiftMode(with: physicalTouch)
    board.touchTestLiftReturn(with: physicalTouch)
    checks.check(
      "trackpad: lifting suppressed physical touches after trackpad end does not fire keys (\(proxy.documentContextBeforeInput ?? "nil"), deletes=\(proxy.deletes), shift=\(board.touchTestShift))",
      hitAfterTrackpad != nil && proxy.documentContextBeforeInput == "Hello" && proxy.deletes == 0
        && !board.touchTestShift && board.uiTestIsLettersMode
    )

    // Keys pressed before trackpad enters do not leak stale tracking-set entries if lifted during trackpad.
    (board, proxy) = keyboard()
    proxy.tracksText = true
    proxy.documentContextBeforeInput = "Hello"
    board.viewWillAppear(false)
    board.touchTestPressShift()
    board.touchTestPressReturn()
    board.touchTestStartPendingSpaceWithTimer()
    board.uiTestTrackpad { $0.holdTimerFired(time: TrackpadGesture.holdThreshold) }
    board.touchTestLiftShift(with: physicalTouch)
    board.touchTestLiftReturn(with: physicalTouch)
    board.uiTestTrackpad { $0.ended(at: CGPoint(x: 200, y: 250), time: TrackpadGesture.holdThreshold + 0.1) }
    let shiftBeforeVoiceOver = board.touchTestShift
    board.touchTestTapShift() // VoiceOver tap (event == nil) must NOT be swallowed by stale entry.
    board.touchTestLiftReturn(with: physicalTouch) // Suppressed physical Return must NOT fire from stale entry.
    checks.check(
      "trackpad: clears pre-trackpad down sets so VoiceOver shift works and stale Return doesn't fire",
      board.touchTestShift != shiftBeforeVoiceOver && proxy.documentContextBeforeInput == "Hello"
    )

    // Non-owner accent hold gestures cannot dismiss another key's active accent popup.
    (board, proxy) = keyboard()
    board.touchTestPressLetter(2)
    board.touchTestAccentHoldBegins(2)
    board.touchTestAccentHoldEvent(.cancelled, index: 15)
    checks.check("accent hold: non-owner gesture cancel leaves active popup open", board.touchTestAccentRowOpen)
    board.touchTestAccentHoldEvent(.cancelled, index: 2)
    checks.check("accent hold: owner gesture cancel closes active popup", !board.touchTestAccentRowOpen)

    // Trackpad beginning stops any active backspace repeat and hides an open accent popup;
    // viewWillDisappear cancels both pending timer and active trackpad on the same board.
    (board, proxy) = keyboard()
    proxy.tracksText = true
    proxy.documentContextBeforeInput = "Hello"
    board.touchTestPressLetter(2)
    board.touchTestAccentHoldBegins(2)
    board.touchTestDeleteLongPress(.began)
    let repeatRunningBefore = board.touchTestHasDeleteRepeatTimer && board.touchTestDeleteIsLongPressed && board.touchTestAccentRowOpen
    board.touchTestStartPendingSpaceWithTimer()
    let hadPendingTimer = board.touchTestHasTrackpadTimer
    board.uiTestTrackpad { $0.holdTimerFired(time: TrackpadGesture.holdThreshold) }
    let deletesBeforeEnd = proxy.deletes
    board.touchTestDeleteLongPress(.ended)
    checks.check(
      "trackpad: beginning stops active repeat delete and hides accent popup",
      repeatRunningBefore && !board.touchTestHasDeleteRepeatTimer && !board.touchTestDeleteIsLongPressed
        && !board.touchTestAccentRowOpen && proxy.deletes == deletesBeforeEnd
    )

    board.viewWillDisappear(false)
    checks.check(
      "viewWillDisappear cancels active trackpad, timer, and touch suppression",
      hadPendingTimer && !board.touchTestIsTrackpadTracking && !board.touchTestHasTrackpadTimer
        && board.touchTestRows.hitTest(CGPoint(x: samplePoint.midX, y: samplePoint.midY), with: nil) != nil
    )

    // Drag-exit behavior:
    // 1. Committed key dragged out and lifted inside must not double-type.
    (board, proxy) = keyboard()
    board.touchTestPressLetter(15)
    board.touchTestPressLetter(2)
    board.touchTestDragExitLetter(15)
    board.touchTestDragEnterLetter(15)
    board.touchTestLiftLetter(15)
    board.touchTestLiftLetter(2)
    checks.check("rollover: drag-exit on a committed letter does not double-type (\(proxy.inserted))", proxy.inserted == ["H", "e"])
    // 2. Uncommitted key dragged off must NOT commit when another key goes down.
    (board, proxy) = keyboard()
    board.touchTestPressLetter(15)
    board.touchTestDragExitLetter(15)
    board.touchTestPressLetter(2)
    board.touchTestLiftLetter(2)
    board.touchTestLoseLetter(15)
    checks.check("rollover: uncommitted dragged-off letter does not commit on next key (\(proxy.inserted))", proxy.inserted == ["E"])
    // 3. Uncommitted key dragged off then dragged back inside still types once on lift.
    (board, proxy) = keyboard()
    board.touchTestPressLetter(15)
    board.touchTestDragExitLetter(15)
    board.touchTestDragEnterLetter(15)
    board.touchTestLiftLetter(15)
    checks.check("rollover: dragged-off letter brought back inside types once (\(proxy.inserted))", proxy.inserted == ["H"])

    // Long-press delete continues cleanly from character #2 and resets isLongPressed on end.
    (board, proxy) = keyboard()
    proxy.tracksText = true
    proxy.documentContextBeforeInput = "Hello"
    board.touchTestPressDelete()
    let afterDown = proxy.documentContextBeforeInput
    board.touchTestDeleteLongPress(.began)
    let longPressed = board.touchTestDeleteIsLongPressed
    board.touchTestDeleteLongPress(.ended)
    checks.check(
      "backspace long-press: touch-down deletes 1st char and long-press begins on 2nd (\(afterDown ?? "nil") → \(proxy.documentContextBeforeInput ?? "nil"))",
      afterDown == "Hell" && proxy.documentContextBeforeInput == "Hel" && proxy.deletes == 2
        && longPressed && !board.touchTestDeleteIsLongPressed
    )

    // Repeat delete schedules deterministic intervals: 0.10s ramp, 0.06s fast, 0.22s word-boundary
    // pause (even on tick 17→18), 0.18s word-chunk, and 0.06s fallback in hidden fields.
    (board, proxy) = keyboard()
    proxy.tracksText = true
    proxy.documentContextBeforeInput = "Hello"
    let rampInterval = board.touchTestRunRepeatDeleteTick(atCount: 1)
    proxy.documentContextBeforeInput = "Hello"
    let fastInterval = board.touchTestRunRepeatDeleteTick(atCount: 6)
    proxy.documentContextBeforeInput = "Hello a"
    let boundaryPause = board.touchTestRunRepeatDeleteTick(atCount: 1)
    proxy.documentContextBeforeInput = "Hello a"
    let tick17Pause = board.touchTestRunRepeatDeleteTick(atCount: 17)
    proxy.documentContextBeforeInput = "Hello world"
    let chunkInterval = board.touchTestRunRepeatDeleteTick(atCount: 18)
    proxy.documentContextBeforeInput = nil
    let hiddenTick18 = board.touchTestRunRepeatDeleteTick(atCount: 18)
    checks.check(
      "backspace repeat: exact intervals ramp=\(String(describing: rampInterval)), fast=\(String(describing: fastInterval)), pause1=\(String(describing: boundaryPause)), pause17=\(String(describing: tick17Pause)), chunk=\(String(describing: chunkInterval)), hidden=\(String(describing: hiddenTick18))",
      rampInterval == 0.10 && fastInterval == 0.06 && boundaryPause == 0.22
        && tick17Pause == 0.22 && chunkInterval == 0.18 && hiddenTick18 == 0.06
    )

    // Feedback (click and haptic) comes when a key is touched, as on Apple's keyboard: never
    // again when it types, so taps stay even when rollover types a letter early.
    let feedback = CountingKeyFeedback()
    (board, proxy) = keyboard()
    board.touchTestSetFeedback(feedback)
    board.touchTestPressLetter(15)
    checks.check("feedback: a letter taps as it's touched", feedback.taps == 1 && feedback.clicks == 1)
    board.touchTestLiftLetter(15)
    checks.check("feedback: and not again as it types (\(feedback.taps))", feedback.taps == 1 && proxy.inserted == ["H"])
    board.touchTestPressLetter(2)
    board.touchTestPressLetter(15)
    checks.check("feedback: rollover taps once per press (\(feedback.taps))", feedback.taps == 3)
    board.touchTestLiftLetter(2)
    board.touchTestLiftLetter(15)
    checks.check("feedback: nothing at the lifts (\(feedback.taps))", feedback.taps == 3)
    board.touchTestPressDelete()
    checks.check("feedback: delete taps as it's touched (\(feedback.taps))", feedback.taps == 4 && proxy.deletes == 1)
    board.touchTestTapDelete()
    checks.check("feedback: and not again on lift (\(feedback.taps))", feedback.taps == 4 && proxy.deletes == 1)
    board.touchTestTapLetter(0)
    checks.check("feedback: a key typed with no touch (VoiceOver) still taps (\(feedback.taps))", feedback.taps == 5)
    board.touchTestTapDelete()
    checks.check("feedback: delete with no touch (VoiceOver) still taps and deletes (\(feedback.taps))", feedback.taps == 6 && proxy.deletes == 2)
    let emptyField = TestTextProxy()
    emptyField.enablesReturnKeyAutomatically = true
    emptyField.tracksText = true
    TestEnvironment.proxy = emptyField
    let greyed = KeyboardViewController.makeLaidOutKeyboard(width: 402)
    let greyedFeedback = CountingKeyFeedback()
    greyed.touchTestSetFeedback(greyedFeedback)
    greyed.touchTestPressReturn()
    checks.check("feedback: a greyed return key gives none", greyedFeedback.taps == 0 && greyedFeedback.clicks == 0)
    // Rolling a held first character directly into Return on an auto-enabled field commits the
    // character first so Return enables in time and submits.
    let rolloverReturnTouch = TestTouchEvent()
    greyed.touchTestPressLetter(15)
    greyed.touchTestPressReturn()
    greyed.touchTestLiftReturn(with: rolloverReturnTouch)
    greyed.touchTestLiftLetter(15, with: rolloverReturnTouch)
    checks.check(
      "rollover: 1-char rollover into Return on auto-enabled field types both (\(emptyField.documentContextBeforeInput ?? "nil"))",
      emptyField.documentContextBeforeInput == "H\n"
    )
    // Lagging host `hasText` on auto-enabled field (even without typing engine): Return pressed
    // while `hasText` is still false synchronously still submits once `hasText` catches up before lift.
    let laggingReturnField = TestTextProxy()
    laggingReturnField.enablesReturnKeyAutomatically = true
    laggingReturnField.hasText = true // previously reported in this field
    laggingReturnField.documentContextBeforeInput = "x"
    TestEnvironment.proxy = laggingReturnField
    let laggingReturnBoard = KeyboardViewController.makeLaidOutKeyboard(width: 402)
    laggingReturnBoard.viewWillAppear(false)
    laggingReturnField.hasText = false
    laggingReturnField.documentContextBeforeInput = ""
    laggingReturnBoard.touchTestTextDidChange()
    laggingReturnBoard.touchTestPressLetter(15)
    laggingReturnBoard.touchTestPressReturn() // commits "H", but `tracksText == false` keeps `hasText == false`
    laggingReturnField.hasText = true // host IPC catches up before finger lifts
    laggingReturnBoard.touchTestLiftReturn(with: rolloverReturnTouch)
    laggingReturnBoard.touchTestLiftLetter(15, with: rolloverReturnTouch)
    checks.check(
      "rollover: lagging hasText on auto-enabled Return does not drop lift (\(laggingReturnField.inserted))",
      laggingReturnField.inserted == ["H", "\n"]
    )
  }

  /// iOS holds back touches near the screen's edges while it checks for a system gesture;
  /// on a phone they reached the keys about 80 ms late. The keyboard turns that off.
  @MainActor
  static func checkEdgeTouchDelay(_ checks: inout TouchChecks) {
    let gate = TestLongPress(target: nil, action: nil)
    gate.delaysTouchesBegan = true
    let other = TestLongPress(target: nil, action: nil)
    other.delaysTouchesBegan = true
    KeyboardViewController.stopDelayingTouches([gate, other])
    checks.check("edge touches: the window's gestures no longer hold back touches", !gate.delaysTouchesBegan && !other.delaysTouchesBegan)
    KeyboardViewController.stopDelayingTouches(nil)
    checks.check("edge touches: no window is fine", true)
  }

  @MainActor
  static func checkTyping(_ checks: inout TouchChecks) {
    TestEnvironment.reset()
    defer { TestEnvironment.reset() }

    // A host that never reports its text: shift still ends after one letter.
    let silent = TestTextProxy()
    TestEnvironment.proxy = silent
    let keyboard = KeyboardViewController.makeLaidOutKeyboard(width: 402)
    checks.check("empty sentence field starts in shift", keyboard.touchTestShift)
    keyboard.touchTestTapLetter(0)
    checks.check("shift ends after a letter without document context", !keyboard.touchTestShift && silent.inserted == ["Q"])
    // Nor does anything else turn it back on mid-word there.
    keyboard.touchTestTextDidChange()
    checks.check("no document context: textDidChange leaves shift off", !keyboard.touchTestShift)
    keyboard.touchTestTapDelete()
    checks.check("no document context: delete leaves shift off", !keyboard.touchTestShift)
    keyboard.touchTestInsertTranscript("hello")
    checks.check("no document context: a transcript leaves shift off", !keyboard.touchTestShift)

    // A field that reports it has text, but none around the cursor.
    let opaque = TestTextProxy()
    opaque.hasText = true
    TestEnvironment.proxy = opaque
    let opaqueKeyboard = KeyboardViewController.makeLaidOutKeyboard(width: 402)
    opaqueKeyboard.touchTestTapLetter(0)
    opaqueKeyboard.touchTestTapDelete()
    checks.check("text not reported around the cursor: delete leaves shift off", !opaqueKeyboard.touchTestShift)

    // All capitals keeps shift on.
    let capitals = TestTextProxy()
    capitals.autocapitalizationType = .allCharacters
    TestEnvironment.proxy = capitals
    let capitalsKeyboard = KeyboardViewController.makeLaidOutKeyboard(width: 402)
    capitalsKeyboard.touchTestTapLetter(0)
    checks.check("all-capitals field keeps shift after a letter", capitalsKeyboard.touchTestShift)

    // Deleting back to a sentence start turns shift on.
    let deleting = TestTextProxy()
    deleting.documentContextBeforeInput = "Hello. W"
    TestEnvironment.proxy = deleting
    let deletingKeyboard = KeyboardViewController.makeLaidOutKeyboard(width: 402)
    // Shift follows the field when the keyboard shows, whether or not textDidChange comes.
    deletingKeyboard.viewWillAppear(false)
    checks.check("opening mid-word: shift off", !deletingKeyboard.touchTestShift)
    deleting.documentContextBeforeInput = "Hello. "
    deletingKeyboard.touchTestTapDelete()
    checks.check("delete back to a sentence start: shift on", deletingKeyboard.touchTestShift)

    // Smart quotes where the field allows them; straight in addresses, URLs and passwords.
    func quote(_ configure: (TestTextProxy) -> Void) -> String? {
      let proxy = TestTextProxy()
      configure(proxy)
      TestEnvironment.proxy = proxy
      return KeyboardViewController.makeLaidOutKeyboard(width: 402).touchTestQuote("'")
    }
    checks.check("default field: curly apostrophe", quote { _ in } == "\u{2018}")
    checks.check("email field: straight apostrophe", quote { $0.keyboardType = .emailAddress } == nil)
    checks.check("URL field: straight apostrophe", quote { $0.keyboardType = .URL } == nil)
    checks.check("password field: straight apostrophe", quote { $0.isSecureTextEntry = true } == nil)
    checks.check("smart quotes off: straight apostrophe", quote { $0.smartQuotesType = .no } == nil)
    checks.check(
      "smart quotes on in an email field: curly",
      quote { $0.keyboardType = .emailAddress; $0.smartQuotesType = .yes } == "\u{2018}"
    )
  }
}

/// A Local snapshot's model loads seconds after the keyboard appears (and can be released while
/// it shows): the keyboard attaches the microphone page then and redraws the pill.
@MainActor
private func checkDirectLocalModelReadiness(_ checks: inout TouchChecks) {
  TestEnvironment.reset()
  defer { TestEnvironment.reset() }

  let keyboard = KeyboardViewController.makeLaidOutKeyboard(width: 402)
  let direct = FakeDirectDictation()
  direct.canRecordHere = false
  keyboard.touchTestUseDirect(direct)
  keyboard.touchTestRefreshPill()
  checks.check("local ready: loading reads Activate", (keyboard.touchTestPillTitle == "Tap to speak" && keyboard.touchTestPillOpensApp))

  let attachesBefore = direct.attaches
  direct.canRecordHere = true
  direct.onLocalModelReadyChange?()
  checks.check("local ready: the microphone page is attached once the model is ready", direct.attaches == attachesBefore + 1)
  checks.check("local ready: the pill reads Tap to speak", (keyboard.touchTestPillTitle == "Tap to speak" && !keyboard.touchTestPillOpensApp))
  checks.check("local ready: the pill starts a direct take", keyboard.touchTestPillActions == ["handleDirectRecordTapped"])

  direct.canRecordHere = false
  direct.onLocalModelReadyChange?()
  checks.check("local ready: a released model puts the pill back to Activate", (keyboard.touchTestPillTitle == "Tap to speak" && keyboard.touchTestPillOpensApp))

  // A take in progress owns the pill: readiness changing mid-take doesn't redraw it.
  direct.canRecordHere = true
  direct.push(.transcribing)
  direct.onLocalModelReadyChange?()
  checks.check("local ready: a take in progress keeps its pill", keyboard.touchTestPillTitle == "Transcribing")
  direct.push(.idle)

  // Belt and braces: a tap attaches the page before starting, whatever happened before.
  keyboard.touchTestRefreshPill()
  let attachesBeforeTap = direct.attaches
  keyboard.touchTestTapDirectPill()
  checks.check("local ready: a tap attaches before it starts", direct.attachesAtStart == attachesBeforeTap + 1)
}

/// A dictation that ended while the keyboard was covered and could not be typed by itself is
/// offered on the pill, with the X to discard it.
@MainActor
private func checkDirectHeldDictation(_ checks: inout TouchChecks) {
  TestEnvironment.reset()
  defer { TestEnvironment.reset() }

  let keyboard = KeyboardViewController.makeLaidOutKeyboard(width: 402)
  let direct = FakeDirectDictation()
  keyboard.touchTestUseDirect(direct)
  keyboard.touchTestRefreshPill()
  checks.check("held: nothing waiting reads Tap to speak", (keyboard.touchTestPillTitle == "Tap to speak" && !keyboard.touchTestPillOpensApp))

  direct.hasHeldDictation = true
  direct.onHeldChange?()
  checks.check("held: a waiting dictation reads Insert dictation", keyboard.touchTestPillTitle == "Insert dictation")
  checks.check("held: the pill inserts it", keyboard.touchTestPillActions == ["handleInsertHeldTapped"])
  checks.check("held: the X is offered", keyboard.touchTestProcessingCancelShown)

  keyboard.touchTestTapInsertHeld()
  checks.check("held: a tap asks for the dictation", direct.heldInserts == 1 && direct.starts == 0)
  direct.hasHeldDictation = false
  direct.onHeldChange?()
  checks.check("held: once inserted the pill is back to Tap to speak", (keyboard.touchTestPillTitle == "Tap to speak" && !keyboard.touchTestPillOpensApp))
  checks.check("held: and the X is gone", !keyboard.touchTestProcessingCancelShown)

  direct.hasHeldDictation = true
  direct.onHeldChange?()
  keyboard.touchTestTapProcessingCancel()
  checks.check("held: the X discards it", direct.heldDiscards == 1 && direct.heldInserts == 1)
}

/// The options button shows the translation target as a badge in place of its icon. The
/// values are written to the App Group suite itself, as the app would, and put back after.
@MainActor
private func checkOptionsButton(_ checks: inout TouchChecks) {
  TestEnvironment.reset()
  defer { TestEnvironment.reset() }
  guard let defaults = KeyboardHandoffProvider.shared.sharedDefaults() else {
    checks.check("options button: the App Group suite opens", false)
    return
  }
  let keys = [
    "keyboard_translation_target", "keyboard_translation_languages",
    "keyboard_translation_applicable", "keyboard_translation_recents",
  ]
  let saved = keys.map { defaults.object(forKey: $0) }
  defer {
    for (key, value) in zip(keys, saved) {
      if let value { defaults.set(value, forKey: key) } else { defaults.removeObject(forKey: key) }
    }
  }
  defaults.set(#"[{"code":"es","label":"Spanish"},{"code":"fr","label":"French"}]"#, forKey: keys[1])
  defaults.set("1", forKey: keys[2])
  defaults.set("es", forKey: keys[0])
  defaults.removeObject(forKey: keys[3])

  let keyboard = KeyboardViewController.makeLaidOutKeyboard(width: 402)
  let button = keyboard.touchTestOptionsButton
  checks.check(
    "options button with a target: titled ES (got \(button.title(for: .normal) ?? "nil"))",
    button.title(for: .normal) == "ES"
  )
  checks.check("options button with a target: no icon", button.image(for: .normal) == nil)
  checks.check("options button with a target: says so", button.accessibilityValue == "Translating to Spanish")

  // The menu is built each time it opens, from what the App Group says then.
  checks.check(
    "options menu: one element, built as it opens",
    button.menu?.children.count == 1 && button.menu?.children.first is UIDeferredMenuElement
  )
  let elements = keyboard.touchTestOptionsMenuElements()
  let typingSubmenus = (elements.count > 2 ? (elements[2] as? UIMenu)?.children : nil) ?? []
  checks.check(
    "options menu: Style, Translate to, Language & Keyboard Layout, Keyboard Settings… (got \(elements.map(\.title)))",
    elements.count == 4 && elements[0] is UIMenu
      && (elements[1] as? UIMenu)?.title == "Translate to"
      && typingSubmenus.map(\.title) == ["Language", "Keyboard Layout"]
      && (elements[3] as? UIAction)?.title == "Keyboard Settings…"
  )
  let visibleRows = elements.flatMap { element -> [UIMenuElement] in
    if let menu = element as? UIMenu, menu.options.contains(.displayInline) {
      return menu.children
    }
    return [element]
  }
  checks.check(
    "options menu: rows have no leading icons",
    visibleRows.allSatisfy { $0.image == nil }
  )
  func translateRows() -> [UIMenuElement] {
    let opened = keyboard.touchTestOptionsMenuElements()
    return opened.count > 1 ? (opened[1] as? UIMenu)?.children ?? [] : []
  }
  func checkedTitles(_ rows: [UIMenuElement]) -> [String] {
    rows.flatMap { ($0 as? UIMenu)?.children ?? [$0] }
      .compactMap { $0 as? UIAction }.filter { $0.state == .on }.map(\.title)
  }

  // Another keyboard (or the app) picks French while this one shows: opening the menu shows
  // it ticked, and the badge follows.
  defaults.set("fr", forKey: keys[0])
  let picked = translateRows()
  checks.check("options menu: Off and All languages (got \(picked.map(\.title)))", picked.map(\.title) == ["Off", "All languages"])
  checks.check("options menu: a pick made elsewhere is ticked (got \(checkedTitles(picked)))", checkedTitles(picked) == ["French"])
  checks.check(
    "options menu: opening it syncs the badge (got \(button.title(for: .normal) ?? "nil"))",
    button.title(for: .normal) == "FR" && button.accessibilityValue == "Translating to French"
  )

  // No list yet (the app hasn't run since the update): no empty All languages submenu.
  defaults.removeObject(forKey: keys[1])
  let unlisted = translateRows()
  checks.check("options menu without languages: Off only (got \(unlisted.map(\.title)))", unlisted.map(\.title) == ["Off"])
  checks.check("options menu without languages: Off is ticked", checkedTitles(unlisted) == ["Off"])
  checks.check("options menu without languages: the badge goes back to the icon", button.image(for: .normal) != nil)
  defaults.set(#"[{"code":"es","label":"Spanish"},{"code":"fr","label":"French"}]"#, forKey: keys[1])

  defaults.removeObject(forKey: keys[0])
  keyboard.touchTestRefreshOptions()
  checks.check("options button with translation off: an icon", button.image(for: .normal) != nil)
  checks.check(
    "options button with translation off: no title (got \(button.title(for: .normal) ?? "nil"))",
    (button.title(for: .normal) ?? "").isEmpty
  )
  checks.check("options button with translation off: no value", button.accessibilityValue == nil)

  // Without Full Access nothing can reach the App Group: no menu, dimmed.
  TestEnvironment.fullAccess = false
  keyboard.touchTestRefreshOptions()
  checks.check(
    "options button without Full Access: no menu, dimmed and locked",
    button.menu == nil && button.alpha < 1 && !button.isUserInteractionEnabled
  )
}

/// An active custom style rule keeps the resting pill reading "Tap to speak" rather than
/// appending the rule name, while the options button still reflects the active style.
@MainActor
private func checkActiveStyleRuleKeepsPlainPillTitle(_ checks: inout TouchChecks) {
  TestEnvironment.reset()
  defer { TestEnvironment.reset() }
  guard let defaults = KeyboardHandoffProvider.shared.sharedDefaults() else {
    checks.check("style rule pill: the App Group suite opens", false)
    return
  }
  let keys = [
    "keyboard_style_rules", "keyboard_active_style_rule_id",
    "keyboard_tone_applicable", "keyboard_dictation_tone",
    "keyboard_translation_target",
  ]
  let saved = keys.map { defaults.object(forKey: $0) }
  defer {
    for (key, value) in zip(keys, saved) {
      if let value { defaults.set(value, forKey: key) } else { defaults.removeObject(forKey: key) }
    }
  }
  defaults.set(
    #"[{"id":"rule-whatsapp","name":"WhatsApp","subtitle":"Casual","mode":"custom","tone":null,"customStyle":"Keep it casual","language":null,"translationTarget":null,"translationLabel":null},{"id":"rule-raw","name":"Raw Notes","subtitle":"Raw","mode":"raw","tone":null,"customStyle":null,"language":null,"translationTarget":null,"translationLabel":null}]"#,
    forKey: keys[0]
  )
  defaults.set("rule-whatsapp", forKey: keys[1])
  defaults.set("1", forKey: keys[2])
  defaults.set("default", forKey: keys[3])
  defaults.removeObject(forKey: keys[4])

  let keyboard = KeyboardViewController.makeLaidOutKeyboard(width: 375)
  keyboard.touchTestRefreshPill()
  keyboard.touchTestRefreshOptions()
  checks.check(
    "active custom rule: resting pill stays plain Tap to speak (got \(keyboard.touchTestPillTitle ?? "nil"))",
    keyboard.touchTestPillTitle == "Tap to speak"
  )
  checks.check(
    "active custom rule: pill accessibilityLabel stays Tap to speak (got \(keyboard.touchTestPillAccessibilityLabel ?? "nil"))",
    keyboard.touchTestPillAccessibilityLabel == "Tap to speak"
  )
  checks.check(
    "active custom rule: options button still shows style indicator and value (dot=\(keyboard.touchTestOptionsIndicatorShown), value=\(keyboard.touchTestOptionsButton.accessibilityValue ?? "nil"))",
    keyboard.touchTestOptionsIndicatorShown
      && keyboard.touchTestOptionsButton.accessibilityValue == "Style WhatsApp"
  )

  // Selecting a raw rule with tone locked still keeps the resting pill plain while showing the options indicator.
  defaults.set("0", forKey: keys[2])
  keyboard.touchTestSelectStyleRule("rule-raw")
  checks.check(
    "active raw rule with tone locked: resting pill stays plain Tap to speak (title=\(keyboard.touchTestPillTitle ?? "nil"), a11y=\(keyboard.touchTestPillAccessibilityLabel ?? "nil"))",
    keyboard.touchTestPillTitle == "Tap to speak"
      && keyboard.touchTestPillAccessibilityLabel == "Tap to speak"
  )
  checks.check(
    "active raw rule with tone locked: options button still shows style indicator and value (dot=\(keyboard.touchTestOptionsIndicatorShown), value=\(keyboard.touchTestOptionsButton.accessibilityValue ?? "nil"))",
    keyboard.touchTestOptionsIndicatorShown
      && keyboard.touchTestOptionsButton.accessibilityValue == "Style Raw Notes"
  )
}

/// Picking a language or Off can change whether the direct path takes the dictation, so the
/// pill's route follows at once, but never over a state that owns the pill.
@MainActor
private func checkTranslationSelectionRefreshesPill(_ checks: inout TouchChecks) {
  TestEnvironment.reset()
  defer { TestEnvironment.reset() }
  guard let defaults = KeyboardHandoffProvider.shared.sharedDefaults() else {
    checks.check("translate pick: the App Group suite opens", false)
    return
  }
  let keys = [
    "keyboard_translation_target", "keyboard_translation_languages",
    "keyboard_translation_applicable", "keyboard_translation_recents",
  ]
  let saved = keys.map { defaults.object(forKey: $0) }
  defer {
    for (key, value) in zip(keys, saved) {
      if let value { defaults.set(value, forKey: key) } else { defaults.removeObject(forKey: key) }
    }
  }
  defaults.set(#"[{"code":"es","label":"Spanish"}]"#, forKey: keys[1])
  defaults.set("1", forKey: keys[2])
  defaults.removeObject(forKey: keys[0])

  let keyboard = KeyboardViewController.makeLaidOutKeyboard(width: 402)
  let direct = FakeDirectDictation()
  keyboard.touchTestUseDirect(direct)
  // Stood down (a snapshot that can't run on its own), then a pick it can run.
  direct.canRecordHere = false
  keyboard.touchTestRefreshPill()
  checks.check("translate pick: stood down reads Activate", (keyboard.touchTestPillTitle == "Tap to speak" && keyboard.touchTestPillOpensApp))
  direct.canRecordHere = true
  keyboard.touchTestSelectTranslation("es")
  checks.check(
    "translate pick: a language the path can run reads Tap to speak (got \(keyboard.touchTestPillTitle ?? "nil"))",
    (keyboard.touchTestPillTitle == "Tap to speak" && !keyboard.touchTestPillOpensApp)
  )
  checks.check("translate pick: and the pill starts a direct take", keyboard.touchTestPillActions == ["handleDirectRecordTapped"])

  direct.canRecordHere = false
  keyboard.touchTestSelectTranslation(nil)
  checks.check("translate pick: Off that stands it down reads Activate", (keyboard.touchTestPillTitle == "Tap to speak" && keyboard.touchTestPillOpensApp))

  // A timed issue state owns the pill until its timer puts it back.
  direct.canRecordHere = true
  direct.push(.failed(.noSpeech))
  direct.state = .idle
  keyboard.touchTestSelectTranslation("es")
  checks.check(
    "translate pick: an issue state stays (got \(keyboard.touchTestPillTitle ?? "nil"))",
    keyboard.touchTestPillTitle == "No speech"
  )
  // Going away ends the issue's timer, so the same controller shown again follows a pick.
  keyboard.viewWillDisappear(false)
  keyboard.touchTestSelectTranslation("es")
  checks.check(
    "translate pick: after the keyboard went away mid-issue the pill follows again (got \(keyboard.touchTestPillTitle ?? "nil"))",
    (keyboard.touchTestPillTitle == "Tap to speak" && !keyboard.touchTestPillOpensApp)
  )
  keyboard.touchTestRefreshPill()

  // So does a handed-off recording the app is still transcribing.
  direct.canRecordHere = false
  keyboard.touchTestRefreshPill()
  keyboard.touchTestWaitForTranscript()
  direct.canRecordHere = true
  keyboard.touchTestSelectTranslation("es")
  checks.check(
    "translate pick: a transcript on its way keeps the pill (got \(keyboard.touchTestPillTitle ?? "nil"))",
    (keyboard.touchTestPillTitle == "Tap to speak" && keyboard.touchTestPillOpensApp)
  )
  // Going away ends that wait, so the same controller shown again is back at rest.
  keyboard.viewWillDisappear(false)
  keyboard.touchTestSelectTranslation("es")
  checks.check(
    "translate pick: after the keyboard went away the pill follows again (got \(keyboard.touchTestPillTitle ?? "nil"))",
    (keyboard.touchTestPillTitle == "Tap to speak" && !keyboard.touchTestPillOpensApp)
  )
}

/// Keyboard Settings… opens the app through the dictation Link's opener. When iOS refuses it,
/// or there's no opener yet, the pill says to open OpenWhispr, but never over a take.
@MainActor
private func checkKeyboardSettingsRefused(_ checks: inout TouchChecks) {
  TestEnvironment.reset()
  defer { TestEnvironment.reset() }
  let keyboard = KeyboardViewController.makeLaidOutKeyboard(width: 402)
  let direct = FakeDirectDictation()
  keyboard.touchTestUseDirect(direct)
  keyboard.touchTestRefreshPill()
  let restTitle = keyboard.touchTestPillTitle

  if #available(iOS 16.0, *) {
    final class Opened { var urls = [URL]() }
    let opened = Opened()
    keyboard.touchTestSetOpener(OpenURLAction { url in
      opened.urls.append(url)
      return .handled
    })
    keyboard.touchTestOpenKeyboardSettings()
    checks.check(
      "keyboard settings: opens the app's settings link (got \(opened.urls))",
      opened.urls.map(\.host) == ["keyboard-settings"]
    )
    checks.check("keyboard settings: an accepted open leaves the pill", keyboard.touchTestPillTitle == restTitle)

    keyboard.touchTestSetOpener(OpenURLAction { _ in .discarded })
    keyboard.touchTestOpenKeyboardSettings()
    checks.check(
      "keyboard settings refused: the pill says to open OpenWhispr (got \(keyboard.touchTestPillTitle ?? "nil"))",
      keyboard.touchTestPillTitle == "Open OpenWhispr"
    )
    keyboard.touchTestRefreshPill()
  }

  keyboard.touchTestSetOpener(nil)
  keyboard.touchTestOpenKeyboardSettings()
  checks.check(
    "keyboard settings without an opener: the pill says the same (got \(keyboard.touchTestPillTitle ?? "nil"))",
    keyboard.touchTestPillTitle == "Open OpenWhispr"
  )
  keyboard.touchTestRefreshPill()

  // A take owns the pill: the failure is only logged.
  direct.push(.recording)
  keyboard.touchTestOpenKeyboardSettings()
  checks.check(
    "keyboard settings during a take: the take keeps the pill",
    keyboard.touchTestCanvasShown && keyboard.touchTestPillTitle != "Open OpenWhispr"
  )
  direct.push(.idle)
}

/// The pill and the recording canvas when the keyboard records and transcribes itself.
@MainActor
private func checkDirectDictation(_ checks: inout TouchChecks) {
  TestEnvironment.reset()
  defer { TestEnvironment.reset() }

  let keyboard = KeyboardViewController.makeLaidOutKeyboard(width: 402)
  let direct = FakeDirectDictation()
  keyboard.touchTestUseDirect(direct)
  keyboard.touchTestRefreshPill()
  checks.check("direct: eligible and the app not alive reads Tap to speak", (keyboard.touchTestPillTitle == "Tap to speak" && !keyboard.touchTestPillOpensApp))
  checks.check("direct: the pill starts a direct take", keyboard.touchTestPillActions == ["handleDirectRecordTapped"])
  checks.check("direct: the attached field supplies its identifier", direct.readDocumentID?() == TestEnvironment.proxy.documentIdentifier)
  keyboard.touchTestTapDirectPill()
  checks.check("direct: tapping starts once", direct.starts == 1)

  direct.canRecordHere = false
  keyboard.touchTestRefreshPill()
  checks.check("direct: not eligible reads Activate", (keyboard.touchTestPillTitle == "Tap to speak" && keyboard.touchTestPillOpensApp))
  checks.check("direct: not eligible keeps the handoff", !keyboard.touchTestPillActions.contains("handleDirectRecordTapped"))

  direct.canRecordHere = true
  keyboard.touchTestSetHostIsOwnApp(true)
  keyboard.touchTestRefreshPill()
  checks.check("direct: an alive app keeps its own path", keyboard.touchTestPillActions == ["handleDarwinRecordTapped"])
  keyboard.touchTestSetHostIsOwnApp(false)
  keyboard.touchTestRefreshPill()

  // viewWillAppear warms WebKit and any on-device model during the slide-in animation.
  let attachesBeforeWillAppear = direct.attaches
  let warmUpsBeforeWillAppear = direct.warmUps
  keyboard.viewWillAppear(false)
  checks.check("direct: viewWillAppear warms and attaches ahead of viewDidAppear",
    direct.warmUps == warmUpsBeforeWillAppear + 1 && direct.attaches == attachesBeforeWillAppear + 1)

  // Direct pill binds UIControl touch-down / cancel targets in lockstep with touchUpInside.
  checks.check("direct: pill registers touchDown prewarm action",
    keyboard.touchTestPillTouchDownActions == ["handleDirectRecordTouchDown"])
  checks.check("direct: pill registers touchUpOutside, touchCancel and touchDragExit prewarm cancel actions",
    keyboard.touchTestPillTouchCancelActions == Array(repeating: "handleDirectRecordTouchCancel", count: 3))

  let preparesBeforePress = direct.prepareCaptures
  let cancelsBeforePress = direct.cancelPreparedCaptures
  keyboard.touchTestTouchDownDirectPill()
  checks.check("direct: touch-down prewarms capture", direct.prepareCaptures == preparesBeforePress + 1)
  keyboard.touchTestTouchCancelDirectPill()
  checks.check("direct: touchUpOutside/touchCancel drops prewarmed capture",
    direct.cancelPreparedCaptures == cancelsBeforePress + 1)

  let pillPress = TestLongPress(target: nil, action: nil)
  keyboard.touchTestTouchDownDirectPill()
  pillPress.state = .cancelled
  keyboard.touchTestPressRecordButton(pillPress)
  checks.check("direct: cancelled press gesture drops prewarmed capture",
    direct.cancelPreparedCaptures == cancelsBeforePress + 2)

  // Flipping the pill off the .direct route mid-touch cancels any active prewarm immediately.
  let cancelsBeforeRouteFlip = direct.cancelPreparedCaptures
  keyboard.touchTestTouchDownDirectPill()
  direct.canRecordHere = false
  keyboard.touchTestRefreshPill()
  checks.check("direct: flipping pill off direct route cancels prewarmed capture",
    direct.cancelPreparedCaptures == cancelsBeforeRouteFlip + 1)
  direct.canRecordHere = true
  keyboard.touchTestRefreshPill()
  checks.check("direct: staying on direct route does not cancel prewarm",
    direct.cancelPreparedCaptures == cancelsBeforeRouteFlip + 1)
  direct.hasHeldDictation = true
  keyboard.touchTestRefreshPill()
  checks.check("direct: switching pill to held dictation cancels prewarmed capture",
    direct.cancelPreparedCaptures == cancelsBeforeRouteFlip + 2)
  direct.hasHeldDictation = false
  keyboard.touchTestRefreshPill()

  // States that take the pill's targets away mid-press drop the prewarm, since no lift reports.
  let cancelsBeforeTargetsCleared = direct.cancelPreparedCaptures
  keyboard.touchTestShowLongRunning()
  checks.check("direct: long-running status cancels prewarmed capture",
    direct.cancelPreparedCaptures == cancelsBeforeTargetsCleared + 1)
  keyboard.touchTestShowAgentWriting()
  checks.check("direct: assistant writing cancels prewarmed capture",
    direct.cancelPreparedCaptures == cancelsBeforeTargetsCleared + 2)
  keyboard.touchTestRefreshPill()

  // A keyboard that isn't the direct owner still drops a prewarm its own pill started.
  let cancelsBeforeNonOwner = direct.cancelPreparedCaptures
  let ownerBeforeNonOwner = KeyboardViewController.touchTestDirectOwner
  KeyboardViewController.touchTestDirectOwner = nil
  keyboard.touchTestDirectWillDisappear()
  checks.check("direct: non-owner keyboard disappearing cancels prewarmed capture",
    direct.cancelPreparedCaptures == cancelsBeforeNonOwner + 1)
  KeyboardViewController.touchTestDirectOwner = ownerBeforeNonOwner

  // An assistant recording that starts in place takes the pill's targets too.
  do {
    let inPlace = KeyboardViewController.makeLaidOutKeyboard(width: 402)
    let inPlaceDirect = FakeDirectDictation()
    inPlace.touchTestUseDirect(inPlaceDirect)
    inPlace.touchTestStartAgentInPlace()
    checks.check("direct: in-place assistant recording cancels prewarmed capture",
      inPlaceDirect.cancelPreparedCaptures == 1)
  }

  // Built-in/wired mic skips the "Starting" pill flash and opens the canvas immediately.
  direct.isStartingOverBluetooth = false
  direct.push(.starting)
  checks.check("direct: non-Bluetooth starting opens the canvas immediately", keyboard.touchTestCanvasShown)
  checks.check("direct: canvas says Starting until the mic is live",
    keyboard.touchTestCanvasCaption == "Starting…")
  let attachesWhileStarting = direct.attaches
  keyboard.viewWillAppear(false)
  checks.check("direct: viewWillAppear skips re-attach while direct take is active",
    direct.attaches == attachesWhileStarting)
  let cancelsBeforeStartingCancel = direct.cancels
  keyboard.touchTestTapCancel()
  checks.check("direct: cancel during non-Bluetooth starting forwards to direct.cancel",
    direct.cancels == cancelsBeforeStartingCancel + 1)
  direct.push(.idle)
  checks.check("direct: cancel during starting hides the canvas", !keyboard.touchTestCanvasShown)

  direct.push(.starting)
  let confirmsBeforeStartingConfirm = direct.confirms
  keyboard.touchTestTapConfirm()
  checks.check("direct: confirm during non-Bluetooth starting forwards to direct.confirm",
    direct.confirms == confirmsBeforeStartingConfirm + 1)
  direct.push(.failed(.captureUnavailable))
  checks.check("direct: starting -> captureUnavailable hides canvas and offers app handoff",
    !keyboard.touchTestCanvasShown && keyboard.touchTestPillTitle == "Tap to open app")
  direct.push(.idle)

  direct.push(.starting)
  direct.push(.recording)
  checks.check("direct: starting -> recording keeps the canvas open", keyboard.touchTestCanvasShown)
  checks.check("direct: canvas says Listening once the mic is live",
    keyboard.touchTestCanvasCaption == "Listening")
  direct.push(.idle)

  // Bluetooth routes keep "Starting" until the headset HFP link is live.
  direct.isStartingOverBluetooth = true
  direct.push(.starting)
  checks.check("direct: Bluetooth starting shows Starting pill until link is live",
    !keyboard.touchTestCanvasShown && keyboard.touchTestPillTitle == "Starting")
  direct.isStartingOverBluetooth = false

  direct.push(.recording)
  checks.check("direct: recording shows the canvas", keyboard.touchTestCanvasShown)
  let confirmsBeforeRecording = direct.confirms
  keyboard.touchTestTapConfirm()
  checks.check("direct: the check mark confirms", direct.confirms == confirmsBeforeRecording + 1)
  let cancelsBeforeRecording = direct.cancels
  keyboard.touchTestTapCancel()
  checks.check("direct: the cross cancels", direct.cancels == cancelsBeforeRecording + 1)

  direct.push(.transcribing)
  checks.check("direct: transcribing hides the canvas", !keyboard.touchTestCanvasShown)
  let key = keyboard.touchTestLetters[0]
  let center = key.convert(CGPoint(x: key.bounds.midX, y: key.bounds.midY), to: keyboard.view)
  checks.expect("direct: keys return while transcribing", keyboard.view, center, key)
  checks.check("direct: transcribing reads Transcribing", keyboard.touchTestPillTitle == "Transcribing")
  keyboard.touchTestRefreshPill()
  checks.check("direct: a pill refresh keeps Transcribing", keyboard.touchTestPillTitle == "Transcribing")

  direct.push(.idle)
  direct.onText?("hello")
  checks.check("direct: text goes into the field", TestEnvironment.proxy.inserted == ["hello"])
  checks.expect("direct: keys remain tappable after insertion", keyboard.view, center, key)

  direct.push(.failed(.limitReached))
  checks.check("direct: limit reached reads Limit reached", keyboard.touchTestPillTitle == "Limit reached")
  direct.push(.failed(.captureUnavailable))
  checks.check("direct: capture unavailable reads Tap to open app", keyboard.touchTestPillTitle == "Tap to open app")
  direct.push(.failed(.noSpeech))
  checks.check("direct: no speech reads No speech", keyboard.touchTestPillTitle == "No speech")
  direct.push(.failed(.responseTruncated))
  checks.check("direct: truncated reply reads Reply too long", keyboard.touchTestPillTitle == "Reply too long")

  direct.push(.idle)

  // Music started or AirPods connected after the pill was drawn: the tap checks again.
  direct.canRecordHere = true
  keyboard.touchTestRefreshPill()
  direct.canRecordHere = false
  let startsBefore = direct.starts
  keyboard.touchTestTapDirectPill()
  checks.check("direct: a tap after audio started doesn't record here", direct.starts == startsBefore)
  checks.check("direct: and the pill falls back to Activate", (keyboard.touchTestPillTitle == "Tap to speak" && keyboard.touchTestPillOpensApp))

  // start() declined without a state change (still failed): the pill must not be left dead.
  direct.canRecordHere = true
  direct.state = .failed(.tryAgain)
  keyboard.touchTestRefreshPill()
  keyboard.touchTestTapDirectPill()
  checks.check("direct: a declined tap leaves a working pill", keyboard.touchTestPillActions == ["handleDirectRecordTapped"])
  direct.state = .idle

  // A warm background session that expires while the keyboard sits open switches the pill back
  // to direct dictation on the next poll, and tapping before that poll still falls straight into
  // direct dictation instead of posting a doomed Darwin start.
  let defaults = KeyboardHandoffProvider.shared.sharedDefaults()
  checks.check("direct: the App Group suite opens", defaults != nil)
  if let defaults {
    let keys = [
      "background_session_ready",
      "background_session_heartbeat",
      "containing_app_foreground_at_ms",
      MeetingCaptureLease.heartbeatKey,
      "keyboard_recording_job_id",
      "keyboard_recording_active",
      "keyboard_start_requested_at_ms",
      "keyboard_stop_requested",
      "keyboard_stop_requested_at_ms",
      "keyboard_cancel_requested",
      "keyboard_transcription_status",
      "keyboard_transcription_status_updated_at_ms",
      "keyboard_transcription_error",
      "keyboard_audio_level",
      "keyboard_pending_transcript",
      "keyboard_pending_transcript_job_id",
      "keyboard_orphaned_raw_transcript",
      "keyboard_orphaned_raw_transcript_job_id",
      "keyboard_agent_enabled",
      "keyboard_agent_applicable",
      "keyboard_agent_request",
    ]
    let saved = keys.map { defaults.object(forKey: $0) }
    defer {
      for (key, value) in zip(keys, saved) {
        if let value { defaults.set(value, forKey: key) }
        else { defaults.removeObject(forKey: key) }
      }
      defaults.synchronize()
    }
    for key in keys { defaults.removeObject(forKey: key) }
    func nowMs() -> Int64 { Int64(Date().timeIntervalSince1970 * 1000) }
    defaults.set("1", forKey: "background_session_ready")
    defaults.set(String(nowMs()), forKey: "background_session_heartbeat")
    defaults.synchronize()
    direct.canRecordHere = true
    keyboard.touchTestRefreshPill()
    checks.check("direct: live background session wires Darwin tap",
      keyboard.touchTestPillActions == ["handleDarwinRecordTapped"])

    // Stale heartbeat (>5s) with background_session_ready still "1": poll switches pill to direct.
    defaults.set(String(nowMs() - 10_000), forKey: "background_session_heartbeat")
    defaults.synchronize()
    keyboard.touchTestPoll()
    checks.check("direct: poll switches pill from stale background heartbeat to direct",
      keyboard.touchTestPillActions == ["handleDirectRecordTapped"])

    // Background session expires right before tap (before poll runs): Darwin tap starts direct.
    defaults.set("1", forKey: "background_session_ready")
    defaults.set(String(nowMs()), forKey: "background_session_heartbeat")
    defaults.synchronize()
    keyboard.touchTestRefreshPill()
    defaults.set("0", forKey: "background_session_ready")
    defaults.synchronize()
    let startsBeforeStaleDarwin = direct.starts
    direct.startHook = { direct.push(.starting) }
    keyboard.touchTestTapDarwinPill()
    direct.startHook = nil
    checks.check("direct: stale Darwin tap starts direct dictation instead of Darwin handoff",
      direct.starts == startsBeforeStaleDarwin + 1 && !keyboard.touchTestDarwinStartPending && keyboard.touchTestCanvasShown)
    direct.push(.idle)

    // Darwin fallback (app died inside the 5s heartbeat window) seamlessly starts direct dictation
    // instead of flashing "Tap to open app" when direct dictation is available.
    defaults.set("1", forKey: "background_session_ready")
    defaults.set(String(nowMs()), forKey: "background_session_heartbeat")
    defaults.synchronize()
    keyboard.touchTestRefreshPill()
    keyboard.touchTestTapDarwinPill()
    checks.check("direct: Darwin start initially pending", keyboard.touchTestDarwinStartPending)
    let startsBeforeFallback = direct.starts
    direct.startHook = { direct.push(.starting) }
    keyboard.touchTestTriggerDarwinFallback()
    direct.startHook = nil
    checks.check("direct: Darwin fallback hands off to direct dictation when eligible",
      direct.starts == startsBeforeFallback + 1 && !keyboard.touchTestDarwinStartPending && keyboard.touchTestCanvasShown)

    // A late remote recording finishing in the app while direct dictation is active is cancelled
    // once, clears the active flag so subsequent polls don't spam cancel, and does not write
    // "transcribing" to shared status.
    defaults.set("1", forKey: "keyboard_recording_active")
    defaults.set("late-job-1", forKey: "keyboard_recording_job_id")
    defaults.set(String(nowMs()), forKey: "background_session_heartbeat")
    defaults.removeObject(forKey: "keyboard_cancel_requested")
    defaults.removeObject(forKey: "keyboard_transcription_status")
    defaults.synchronize()
    keyboard.touchTestPoll()
    checks.check("direct: poll cancels late remote recording during active direct take",
      defaults.string(forKey: "keyboard_cancel_requested") == "1"
        && defaults.string(forKey: "keyboard_recording_active") == "0"
        && defaults.string(forKey: "keyboard_transcription_status") != "transcribing"
        && keyboard.touchTestCanvasShown)
    direct.push(.idle)

    // Darwin fallback inside OpenWhispr (via containing_app_foreground_at_ms when hostIsOwnApp misses)
    // shows "Try again" without opening the app.
    defaults.set(String(nowMs()), forKey: "containing_app_foreground_at_ms")
    defaults.synchronize()
    keyboard.touchTestTriggerDarwinFallback()
    checks.check("direct: self-hosted Darwin fallback via foreground heartbeat reads Try again",
      keyboard.touchTestPillTitle == "Try again" && !keyboard.touchTestPillOpensApp && !keyboard.touchTestPillLinkLive)
    defaults.removeObject(forKey: "containing_app_foreground_at_ms")

    // Darwin fallback during a meeting shows the meeting hint rather than "Tap to open app".
    defaults.set(String(nowMs()), forKey: MeetingCaptureLease.heartbeatKey)
    defaults.synchronize()
    keyboard.touchTestTriggerDarwinFallback()
    checks.check("direct: Darwin fallback during a meeting shows meeting hint",
      keyboard.touchTestPillTitle == MeetingCaptureLease.unavailableHint && !keyboard.touchTestPillLinkLive)
    defaults.removeObject(forKey: MeetingCaptureLease.heartbeatKey)

    // When direct dictation is NOT available, Darwin fallback shows a tappable "Tap to open app".
    defaults.set("1", forKey: "background_session_ready")
    defaults.set(String(nowMs()), forKey: "background_session_heartbeat")
    defaults.synchronize()
    direct.canRecordHere = false
    keyboard.touchTestRefreshPill()
    keyboard.touchTestTapDarwinPill()
    keyboard.touchTestTriggerDarwinFallback()
    checks.check("direct: Darwin fallback without direct dictation shows tappable Tap to open app",
      !keyboard.touchTestDarwinStartPending
        && keyboard.touchTestPillTitle == "Tap to open app"
        && keyboard.touchTestPillOpensApp
        && keyboard.touchTestPillLinkLive
        && keyboard.touchTestPillActions.isEmpty)

    // Stale Darwin tap when direct dictation is NOT available transitions a live Darwin pill
    // straight into a tappable "Tap to open app".
    defaults.set("1", forKey: "background_session_ready")
    defaults.set(String(nowMs()), forKey: "background_session_heartbeat")
    defaults.synchronize()
    keyboard.touchTestRefreshPill()
    checks.check("direct: stale Darwin precondition wires live Darwin pill",
      keyboard.touchTestPillTitle == "Tap to speak"
        && keyboard.touchTestPillActions == ["handleDarwinRecordTapped"]
        && !keyboard.touchTestPillLinkLive)
    defaults.set("0", forKey: "background_session_ready")
    defaults.synchronize()
    keyboard.touchTestTapDarwinPill()
    checks.check("direct: stale Darwin tap without direct dictation shows tappable Tap to open app",
      !keyboard.touchTestDarwinStartPending
        && keyboard.touchTestPillTitle == "Tap to open app"
        && keyboard.touchTestPillOpensApp
        && keyboard.touchTestPillLinkLive
        && keyboard.touchTestPillActions.isEmpty)

    // Failed Agent Darwin start clears keyboard_agent_request, does not fall back to direct
    // dictation even when direct dictation is eligible, keeps the dictation wake link off, and
    // clears plain-dictation tap targets from the "Try again" pill.
    direct.canRecordHere = true
    defaults.set("1", forKey: "background_session_ready")
    defaults.set(String(nowMs()), forKey: "background_session_heartbeat")
    defaults.set(#"{"mode":"compose"}"#, forKey: "keyboard_agent_request")
    defaults.synchronize()
    let startsBeforeAgentFallback = direct.starts
    keyboard.touchTestStartAgentInPlace()
    keyboard.touchTestTriggerDarwinFallback()
    checks.check("direct: agent Darwin fallback clears request, wake link, and plain dictation targets",
      defaults.string(forKey: "keyboard_agent_request") == nil
        && direct.starts == startsBeforeAgentFallback
        && keyboard.touchTestPillTitle == "Try again"
        && !keyboard.touchTestPillOpensApp
        && !keyboard.touchTestPillLinkLive
        && keyboard.touchTestPillActions.isEmpty)

    // A late-arriving recording for the timed-out Agent job is cancelled instead of being adopted
    // as a plain dictation recording.
    let timedOutJobId = defaults.string(forKey: "keyboard_recording_job_id")
    defaults.set("1", forKey: "keyboard_recording_active")
    defaults.set("1", forKey: "background_session_ready")
    defaults.set(String(nowMs()), forKey: "background_session_heartbeat")
    defaults.removeObject(forKey: "keyboard_cancel_requested")
    defaults.synchronize()
    keyboard.touchTestPoll()
    checks.check("direct: late recording matching timed-out fallback job is cancelled rather than adopted",
      timedOutJobId != nil
        && !keyboard.touchTestCanvasShown
        && defaults.string(forKey: "keyboard_cancel_requested") == "1"
        && defaults.string(forKey: "background_session_ready") == "0"
        && defaults.string(forKey: "keyboard_recording_active") == "0")

    // Self-hosted foreground cold start (containing_app_foreground_at_ms fresh, ready == "0")
    // survives past 4 poll ticks (480 ms) so cold-starting AVAudioEngine isn't aborted early.
    defaults.set("0", forKey: "background_session_ready")
    defaults.set(String(nowMs()), forKey: "containing_app_foreground_at_ms")
    defaults.removeObject(forKey: "keyboard_recording_active")
    defaults.removeObject(forKey: "keyboard_cancel_requested")
    defaults.synchronize()
    keyboard.touchTestRefreshPill()
    keyboard.touchTestTapDarwinPill()
    for _ in 0..<5 { keyboard.touchTestPoll() }
    checks.check("direct: self-hosted foreground cold start survives past 480ms poll ticks",
      keyboard.touchTestDarwinStartPending
        && defaults.string(forKey: "keyboard_cancel_requested") == nil)
    keyboard.touchTestTriggerDarwinFallback()
    defaults.removeObject(forKey: "containing_app_foreground_at_ms")

    // Stale Agent wand tap (warm mic expired before poll) recovers straight to direct assistant.
    defaults.set("1", forKey: "keyboard_agent_enabled")
    defaults.set("1", forKey: "keyboard_agent_applicable")
    defaults.set("1", forKey: "background_session_ready")
    defaults.set(String(nowMs()), forKey: "background_session_heartbeat")
    defaults.synchronize()
    direct.canAssistHere = true
    keyboard.touchTestRefreshPill()
    defaults.set("0", forKey: "background_session_ready")
    defaults.synchronize()
    keyboard.touchTestTapAgentButton()
    checks.check("direct: stale agent wand tap recovers directly into assistant when eligible",
      direct.isAssistantTurn && keyboard.touchTestCanvasShown && defaults.string(forKey: "keyboard_agent_request") == nil)
    direct.push(.idle)

    // Restoring the review card after Darwin fallback arms the follow-up wake link immediately
    // even while background_session_heartbeat is still <5s old.
    defaults.set("1", forKey: "background_session_ready")
    defaults.set(String(nowMs()), forKey: "background_session_heartbeat")
    defaults.synchronize()
    keyboard.touchTestShowAgentResult()
    keyboard.touchTestTapFollowUp()
    keyboard.touchTestTriggerDarwinFallback()
    checks.check("direct: follow-up fallback arms follow-up wake link while heartbeat is still fresh",
      keyboard.touchTestReviewShown && keyboard.touchTestFollowUpWakeLinkLive)
    keyboard.touchTestDismissCard()

    // Follow-up fallback during a meeting flashes the meeting hint rather than "Tap to open app".
    defaults.set("1", forKey: "background_session_ready")
    defaults.set(String(nowMs()), forKey: "background_session_heartbeat")
    defaults.synchronize()
    keyboard.touchTestShowAgentResult()
    keyboard.touchTestTapFollowUp()
    defaults.set(String(nowMs()), forKey: MeetingCaptureLease.heartbeatKey)
    defaults.synchronize()
    keyboard.touchTestTriggerDarwinFallback()
    checks.check("direct: follow-up fallback during meeting flashes meeting hint",
      keyboard.touchTestReviewShown
        && keyboard.touchTestReviewNote == MeetingCaptureLease.unavailableHint
        && !keyboard.touchTestFollowUpWakeLinkLive)
    defaults.removeObject(forKey: MeetingCaptureLease.heartbeatKey)
    keyboard.touchTestDismissCard()

    direct.canRecordHere = true
    keyboard.touchTestRefreshPill()
  }

  // iOS recreated the keyboard mid-take: the new one picks the take up.
  direct.state = .recording
  let replacement = KeyboardViewController.makeLaidOutKeyboard(width: 402)
  replacement.touchTestUseDirect(direct)
  checks.check("direct: a new keyboard shows the take in progress", replacement.touchTestCanvasShown)
  let disappearsBefore = direct.disappears
  keyboard.touchTestDirectWillDisappear()
  checks.check("direct: the replaced keyboard going away doesn't end the take", direct.disappears == disappearsBefore)
  replacement.touchTestDirectWillDisappear()
  checks.check("direct: the keyboard that owns the take going away does", direct.disappears == disappearsBefore + 1)
}


/// While the app records a meeting it writes a capture-lease heartbeat to the App Group; the
/// keyboard must start no audio: no take of its own, no start notification to the app's warm mic,
/// no link into the app. The heartbeat is written to the App Group suite itself, as the app would.
@MainActor
private func checkMeetingHoldsMicrophone(_ checks: inout TouchChecks) {
  TestEnvironment.reset()
  defer { TestEnvironment.reset() }
  guard let defaults = KeyboardHandoffProvider.shared.sharedDefaults() else {
    checks.check("meeting: the App Group suite opens", false)
    return
  }
  let keys = [MeetingCaptureLease.heartbeatKey, "keyboard_recording_job_id"]
  let saved = keys.map { defaults.object(forKey: $0) }
  defer {
    for (key, value) in zip(keys, saved) {
      if let value { defaults.set(value, forKey: key) } else { defaults.removeObject(forKey: key) }
    }
  }
  func nowMs() -> Int64 { Int64(Date().timeIntervalSince1970 * 1000) }
  func startMeeting() { defaults.set(String(nowMs()), forKey: MeetingCaptureLease.heartbeatKey) }
  defaults.removeObject(forKey: MeetingCaptureLease.heartbeatKey)
  defaults.set("before-meeting", forKey: "keyboard_recording_job_id")

  let keyboard = KeyboardViewController.makeLaidOutKeyboard(width: 402)
  let direct = FakeDirectDictation()
  keyboard.touchTestUseDirect(direct)

  // Drawn during a meeting: the pill's tap only explains.
  startMeeting()
  keyboard.touchTestRefreshPill()
  checks.check(
    "meeting: the pill starts nothing (got \(keyboard.touchTestPillActions))",
    keyboard.touchTestPillActions == ["handleMeetingRecordingTapped"]
  )
  checks.check("meeting: the link into the app is off", !keyboard.touchTestPillLinkLive && !keyboard.touchTestPillOpensApp)
  keyboard.touchTestTapMeetingPill()
  checks.check(
    "meeting: a tap shows the hint (got \(keyboard.touchTestPillTitle ?? "nil"))",
    keyboard.touchTestPillTitle == "Unavailable while a meeting is recording"
  )
  checks.check("meeting: a tap starts no direct take", direct.starts == 0)
  checks.check("meeting: a tap leaves no pending start", !keyboard.touchTestDarwinStartPending)

  // Drawn before the meeting began, for the app's warm mic: the tap checks again.
  defaults.removeObject(forKey: MeetingCaptureLease.heartbeatKey)
  keyboard.touchTestSetHostIsOwnApp(true)
  keyboard.touchTestRefreshPill()
  checks.check("meeting: with none, an alive app records in place", keyboard.touchTestPillActions == ["handleDarwinRecordTapped"])
  startMeeting()
  keyboard.touchTestTapDarwinPill()
  checks.check(
    "a mic tap during a meeting posts no start notification",
    defaults.string(forKey: "keyboard_recording_job_id") == "before-meeting" && !keyboard.touchTestDarwinStartPending
  )
  checks.check("meeting: a warm-mic tap shows the hint", keyboard.touchTestPillTitle == "Unavailable while a meeting is recording")
  keyboard.touchTestSetHostIsOwnApp(false)

  // Drawn before the meeting began, for a take of the keyboard's own.
  defaults.removeObject(forKey: MeetingCaptureLease.heartbeatKey)
  keyboard.touchTestRefreshPill()
  checks.check("meeting: with none, the keyboard records itself", keyboard.touchTestPillActions == ["handleDirectRecordTapped"])
  startMeeting()
  keyboard.touchTestTapDirectPill()
  checks.check("meeting: a direct tap starts no take", direct.starts == 0)

  // Drawn before the meeting began, for the link into the app: the poll turns it off.
  defaults.removeObject(forKey: MeetingCaptureLease.heartbeatKey)
  direct.canRecordHere = false
  keyboard.touchTestRefreshPill()
  checks.check("meeting: with none, the pill opens the app", keyboard.touchTestPillLinkLive)
  startMeeting()
  keyboard.touchTestPoll()
  checks.check(
    "a mic tap during a meeting opens no handoff (link live: \(keyboard.touchTestPillLinkLive))",
    !keyboard.touchTestPillLinkLive && keyboard.touchTestPillActions == ["handleMeetingRecordingTapped"]
  )

  // The app crashed mid-meeting: 15 s on, the heartbeat is stale and the poll reopens the route.
  defaults.set(String(nowMs() - 15_001), forKey: MeetingCaptureLease.heartbeatKey)
  keyboard.touchTestPoll()
  checks.check("meeting: a stale heartbeat reopens the link", keyboard.touchTestPillLinkLive)
  direct.canRecordHere = true
  startMeeting()
  keyboard.touchTestRefreshPill()
  // The meeting ended: the app removed the key. A tap on the pill drawn for it redraws, never hints.
  defaults.removeObject(forKey: MeetingCaptureLease.heartbeatKey)
  keyboard.touchTestTapMeetingPill()
  checks.check(
    "meeting: once it ends, a tap redraws the open route (got \(keyboard.touchTestPillActions))",
    keyboard.touchTestPillActions == ["handleDirectRecordTapped"] && keyboard.touchTestPillTitle == "Tap to speak"
  )
  keyboard.touchTestTapDirectPill()
  checks.check("meeting: once it ends, dictation works again", direct.starts == 1)
}

/// The voice assistant and the review card's follow-up record too, so a meeting refuses them. The
/// app holding the lease also stops its keep-alive heartbeat, so the app reads as not alive here,
/// as it does on a phone during a meeting.
@MainActor
private func checkMeetingHoldsAssistantMicrophone(_ checks: inout TouchChecks) {
  TestEnvironment.reset()
  defer { TestEnvironment.reset() }
  guard let defaults = KeyboardHandoffProvider.shared.sharedDefaults() else {
    checks.check("meeting assistant: the App Group suite opens", false)
    return
  }
  let keys = [
    MeetingCaptureLease.heartbeatKey, "keyboard_recording_job_id", "keyboard_agent_request",
    "keyboard_agent_enabled", "keyboard_agent_applicable",
  ]
  let saved = keys.map { defaults.object(forKey: $0) }
  defer {
    for (key, value) in zip(keys, saved) {
      if let value { defaults.set(value, forKey: key) } else { defaults.removeObject(forKey: key) }
    }
  }
  defaults.set("1", forKey: "keyboard_agent_enabled")
  defaults.set("1", forKey: "keyboard_agent_applicable")
  defaults.set("before-meeting", forKey: "keyboard_recording_job_id")
  defaults.removeObject(forKey: "keyboard_agent_request")
  defaults.set(String(Int64(Date().timeIntervalSince1970 * 1000)), forKey: MeetingCaptureLease.heartbeatKey)

  func nothingStarted(_ keyboard: KeyboardViewController) -> Bool {
    defaults.string(forKey: "keyboard_agent_request") == nil
      && defaults.string(forKey: "keyboard_recording_job_id") == "before-meeting"
      && !keyboard.touchTestDarwinStartPending && !keyboard.touchTestAgentRecordingActive
  }

  let keyboard = KeyboardViewController.makeLaidOutKeyboard(width: 402)
  let direct = FakeDirectDictation()
  keyboard.touchTestUseDirect(direct)
  keyboard.touchTestRefreshPill()

  // Voice assistant with the pill at rest: nothing starts and the pill says why.
  keyboard.touchTestTapAgentButton()
  checks.check("meeting: the voice assistant starts nothing", nothingStarted(keyboard) && direct.starts == 0)
  checks.check(
    "meeting: the voice assistant shows the hint on a resting pill (got \(keyboard.touchTestPillTitle ?? "nil"))",
    keyboard.touchTestPillTitle == "Unavailable while a meeting is recording"
  )

  // A take of the keyboard's own owns the pill: the assistant's tap leaves it showing.
  keyboard.touchTestRefreshPill()
  direct.push(.transcribing)
  keyboard.touchTestTapAgentButton()
  checks.check(
    "meeting: the voice assistant keeps a busy pill (got \(keyboard.touchTestPillTitle ?? "nil"))",
    keyboard.touchTestPillTitle == "Transcribing" && nothingStarted(keyboard)
  )
  direct.push(.idle)

  // The review card's follow-up: the card stays, says why, and nothing records.
  keyboard.touchTestShowAgentResult()
  keyboard.touchTestTapFollowUp()
  checks.check(
    "meeting: the follow-up shows the hint on the card (got \(keyboard.touchTestReviewNote ?? "nil"))",
    keyboard.touchTestReviewShown && keyboard.touchTestReviewNote == "Unavailable while a meeting is recording"
  )
  checks.check("meeting: the follow-up starts nothing", nothingStarted(keyboard))
  keyboard.touchTestDismissCard()
}

private extension KeyboardViewController {
  static func checkDirectAssistant(_ checks: inout TouchChecks) {
    TestEnvironment.reset()
    defer { TestEnvironment.reset() }
    guard let defaults = KeyboardHandoffProvider.shared.sharedDefaults() else {
      checks.check("direct assistant: the App Group suite opens", false)
      return
    }
    let keys = [
      "keyboard_agent_enabled", "keyboard_agent_applicable", "keyboard_agent_request",
      "background_session_ready", "containing_app_foreground_at_ms", MeetingCaptureLease.heartbeatKey,
    ]
    let saved = keys.map { defaults.object(forKey: $0) }
    defer {
      for (key, value) in zip(keys, saved) { defaults.set(value, forKey: key) }
    }
    for key in keys { defaults.removeObject(forKey: key) }
    defaults.set("1", forKey: "keyboard_agent_enabled")
    defaults.set("1", forKey: "keyboard_agent_applicable")

    let keyboard = makeLaidOutKeyboard(width: 402)
    let direct = FakeDirectDictation()
    keyboard.touchTestUseDirect(direct)
    keyboard.refreshRecordButton()
    func linkEnabled() -> Bool { keyboard.agentLinkHosting?.view.isUserInteractionEnabled == true }
    checks.check("app-backed wand: handoff at rest", linkEnabled())
    direct.push(.transcribing)
    keyboard.handleAgentButtonTapped()
    checks.check("busy wand: no link or request",
      !keyboard.agentButton.isUserInteractionEnabled && !linkEnabled()
        && defaults.string(forKey: "keyboard_agent_request") == nil)
    direct.push(.idle)
    checks.check("busy wand: handoff restored", keyboard.agentButton.isUserInteractionEnabled && linkEnabled())

    direct.assistantNeedsSetup = true
    keyboard.refreshAgentButton()
    checks.check("policy refusal: no recording link", !linkEnabled())
    // When OpenWhispr is alive (recordsInPlace), assistantNeedsSetup does not hijack the wand.
    keyboard.touchTestSetHostIsOwnApp(true)
    keyboard.refreshAgentButton()
    checks.check("policy refusal: live app keeps assistant accessibility label",
      keyboard.agentButton.accessibilityLabel == "Ask the voice assistant")
    keyboard.touchTestSetHostIsOwnApp(false)
    direct.assistantNeedsSetup = false

    // Wand drawn direct, then audio starts before touch-up: must NOT write keyboard_agent_request
    // or set isAgentRecordingActive because the Link was not armed at touch-down.
    direct.canAssistHere = true
    keyboard.refreshAgentButton()
    direct.canAssistHere = false
    let press = TestLongPress(target: nil, action: nil)
    press.state = .began
    keyboard.handleAgentButtonPress(press)
    press.state = .ended
    keyboard.handleAgentButtonPress(press)
    checks.check("wand route flip mid-press: does not poison handoff request",
      defaults.string(forKey: "keyboard_agent_request") == nil && !keyboard.touchTestAgentRecordingActive && linkEnabled())

    // A meeting starting between wand draw and press disarms the armed Link on touch-down.
    defaults.set(String(Int64(Date().timeIntervalSince1970 * 1000)), forKey: MeetingCaptureLease.heartbeatKey)
    press.state = .began
    keyboard.handleAgentButtonPress(press)
    checks.check("meeting started before wand press: disarms Link on touch-down", !linkEnabled())
    defaults.removeObject(forKey: MeetingCaptureLease.heartbeatKey)
    keyboard.refreshAgentButton()

    direct.canAssistHere = true
    keyboard.refreshAgentButton()
    keyboard.handleAgentButtonTapped()
    checks.check("direct wand: records here", !linkEnabled() && direct.state == .recording)
    direct.push(.transcribing)
    checks.check("direct wand: writing clears stale pill targets",
      keyboard.touchTestPillTitle == "Writing" && keyboard.touchTestPillActions.isEmpty)
    let result = DirectAssistantResult(sessionId: "direct", versions: ["first", "second"], activeIndex: 1)
    direct.assistantResult = result
    direct.onAssistantResult?(result)
    direct.push(.idle)
    keyboard.handleAgentReviewPagerPrevTapped()
    // Synchronous sessionExpired keeps the card open without hiding and flashes "Start over".
    direct.nextRegenerateFailure = .sessionExpired
    keyboard.handleAgentReviewRegenerateTapped()
    checks.check("direct wand: sync expired keeps card and flashes Start over",
      keyboard.isAgentReviewShown && keyboard.touchTestReviewNote == "Start over" && keyboard.rootStack.alpha == 0)
    keyboard.hideRecordingCanvas()
    checks.check("hideRecordingCanvas keeps keys hidden behind open review card", keyboard.rootStack.alpha == 0)

    keyboard.handleAgentReviewRegenerateTapped()
    checks.check("direct regenerate: writing clears stale pill targets",
      keyboard.touchTestPillTitle == "Writing" && keyboard.touchTestPillActions.isEmpty)
    direct.push(.idle)
    checks.check("direct wand: cancel restores the selected page",
      keyboard.isAgentReviewShown && keyboard.agentReviewTextView.text == "first")
    // Direct follow-up starts recording and keeps recording canvas unobstructed.
    keyboard.handleAgentReviewFollowUpTapped()
    checks.check("direct follow-up: records here with canvas up",
      direct.state == .recording && keyboard.touchTestCanvasShown && !keyboard.isAgentReviewShown)
    direct.push(.idle)
    checks.check("direct follow-up: cancel restores the review card", keyboard.isAgentReviewShown)

    keyboard.handleAgentReviewInsertTapped()
    checks.check("direct wand: explicit insert consumes the draft",
      TestEnvironment.proxy.inserted == ["first"] && direct.assistantResult == nil)

    // An app-backed review card is not clobbered by a late direct assistant result.
    keyboard.touchTestShowAgentResult()
    direct.assistantResult = result
    direct.onAssistantResult?(result)
    checks.check("app review card: not clobbered by direct result",
      keyboard.isAgentReviewShown && !keyboard.isDirectReview && keyboard.agentReviewTextView.text == "Hi")
    keyboard.handleAgentReviewDismissTapped()
    keyboard.checkAnswerCard(&checks)

    direct.assistantResult = result
    direct.onAssistantResult?(result)
    direct.assistantResult = nil
    keyboard.handleAgentReviewInsertTapped()
    checks.check("revoked draft: never inserted",
      !keyboard.isAgentReviewShown && TestEnvironment.proxy.inserted == ["first"])
  }

  /// Regression tests for direct runtime lifecycle:
  /// 1. Lifecycle, keystrokes, memory warnings, and amber-pill taps without Full Access never
  ///    instantiate `DirectDictationRuntime.shared` or cache an unshared `UserDefaults` suite;
  ///    flipping Full Access on in-place unlocks direct dictation on the same controller.
  /// 2. If `DirectDictationRuntime.shared` is ever created with a nil App Group container, it
  ///    does not leak a WKWebView into `view.subviews`, stays stable while nil, and recovers
  ///    once a container becomes available (preserving wired callbacks).
  /// 3. Late `documentIdentifier` arrival refreshes both pill and wand without premature
  ///    latching before `attachDirectDictation()`, without per-keystroke churn while busy, and
  ///    across reused controllers; in-place Full Access loss still cancels active prewarm/takes.
  static func checkDirectRuntimeLifecycle(_ checks: inout TouchChecks) {
    TestEnvironment.reset()
    let savedSharedDefaults = KeyboardHandoffProvider.cachedSharedDefaults
    let originalResolver: ((String) -> URL?)?
    if #available(iOS 26.0, *) {
      originalResolver = DirectDictationRuntime.containerURLResolver
    } else {
      originalResolver = nil
    }
    defer {
      TestEnvironment.reset()
      KeyboardHandoffProvider.cachedSharedDefaults = savedSharedDefaults
      if #available(iOS 26.0, *) {
        DirectDictationRuntime.resetSharedForTesting()
        if let originalResolver {
          DirectDictationRuntime.containerURLResolver = originalResolver
        }
      }
    }

    if #available(iOS 26.0, *) {
      // 1. Without Full Access, no lifecycle or tap path instantiates DirectDictationRuntime or
      //    poisons KeyboardHandoffProvider.cachedSharedDefaults.
      DirectDictationRuntime.resetSharedForTesting()
      KeyboardHandoffProvider.cachedSharedDefaults = nil
      TestEnvironment.fullAccess = false
      let noAccessKeyboard = makeLaidOutKeyboard(width: 402)
      noAccessKeyboard.viewWillAppear(false)
      noAccessKeyboard.viewDidAppear(false)
      noAccessKeyboard.textDidChange(nil)
      let amberPress = TestLongPress(target: nil, action: nil)
      amberPress.state = .began
      noAccessKeyboard.handleRecordButtonPress(amberPress)
      amberPress.state = .ended
      noAccessKeyboard.handleRecordButtonPress(amberPress)
      noAccessKeyboard.refreshRecordButton()
      noAccessKeyboard.refreshAgentButton()
      noAccessKeyboard.didReceiveMemoryWarning()
      noAccessKeyboard.viewWillDisappear(false)
      checks.check(
        "direct runtime: no Full Access never instantiates shared runtime",
        DirectDictationRuntime.sharedIfLoaded == nil
      )
      checks.check(
        "direct runtime: no Full Access never caches App Group UserDefaults",
        KeyboardHandoffProvider.cachedSharedDefaults == nil
      )
      // Flipping Full Access back on for the same controller unlocks directDictation.
      TestEnvironment.fullAccess = true
      checks.check(
        "direct runtime: enabling Full Access on same controller exposes runtime",
        noAccessKeyboard.directDictation != nil
      )

      // 2. A runtime initialized while containerURL is nil does not attach an orphaned WKWebView,
      //    stays stable while nil, and recovers once a container exists (preserving callbacks).
      DirectDictationRuntime.resetSharedForTesting()
      let isolatedContainer = FileManager.default.temporaryDirectory
        .appendingPathComponent("direct-runtime-test-\(UUID().uuidString)", isDirectory: true)
      defer { try? FileManager.default.removeItem(at: isolatedContainer) }

      DirectDictationRuntime.containerURLResolver = { _ in nil }
      let missingContainer = DirectDictationRuntime.shared
      let expectedDocID = UUID()
      missingContainer.readDocumentID = { expectedDocID }
      var stateChangesDuringGetter = 0
      missingContainer.onStateChange = { _ in stateChangesDuringGetter += 1 }
      missingContainer.keyboardDidAppear()
      let hostView = UIView(frame: CGRect(x: 0, y: 0, width: 320, height: 200))
      missingContainer.attach(to: hostView)
      checks.check(
        "direct runtime: nil container starts with hasContainer == false and attaches no web view",
        !missingContainer.hasContainer && !missingContainer.canRecordHere && hostView.subviews.isEmpty
      )
      checks.check(
        "direct runtime: repeated reads while container stays nil reuse same instance",
        DirectDictationRuntime.shared === missingContainer
      )
      DirectDictationRuntime.containerURLResolver = { _ in isolatedContainer }
      let recovered = DirectDictationRuntime.shared
      checks.check(
        "direct runtime: recovers once container URL becomes available without sync state callbacks",
        recovered !== missingContainer && recovered.hasContainer && stateChangesDuringGetter == 0
      )
      checks.check(
        "direct runtime: repeated reads after recovery reuse recovered instance",
        DirectDictationRuntime.shared === recovered
      )
      checks.check(
        "direct runtime: recovery preserves wired controller callbacks",
        recovered.readDocumentID?() == expectedDocID
      )
    } else {
      print("SKIP: direct runtime iOS 26+ checks require iOS 26+ Mac Catalyst runtime")
    }

    // 3. Late documentID arrival on textDidChange refreshes pill and wand cleanly.
    TestEnvironment.fullAccess = true
    guard let defaults = KeyboardHandoffProvider.shared.sharedDefaults() else {
      checks.check("direct runtime lifecycle: App Group suite opens", false)
      return
    }
    let keys = [
      "keyboard_agent_enabled", "keyboard_agent_applicable",
      "background_session_ready", "containing_app_foreground_at_ms", MeetingCaptureLease.heartbeatKey,
    ]
    let saved = keys.map { defaults.object(forKey: $0) }
    defer {
      for (key, value) in zip(keys, saved) { defaults.set(value, forKey: key) }
    }
    for key in keys { defaults.removeObject(forKey: key) }
    defaults.set("1", forKey: "keyboard_agent_enabled")
    defaults.set("1", forKey: "keyboard_agent_applicable")

    // 3a. textDidChange firing between viewWillAppear and viewDidAppear (before attachDirectDictation)
    //     must not prematurely latch micDrawnHadDocumentID while readDocumentID is unwired.
    let direct = FakeDirectDictation()
    direct.requiresDocumentID = true
    direct.canAssistHere = true
    let keyboard = makeLaidOutKeyboard(width: 402)
    keyboard.directDictationOverride = direct
    KeyboardViewController.directOwner = nil
    TestEnvironment.proxy.hidesDocumentIdentifier = true
    keyboard.refreshRecordButton()
    keyboard.isKeyboardOnScreen = true
    TestEnvironment.proxy.hidesDocumentIdentifier = false
    keyboard.textDidChange(nil)
    checks.check(
      "late documentID: textDidChange before attachDirectDictation does not prematurely latch",
      !keyboard.micDrawnHadDocumentID && keyboard.touchTestPillLinkLive
    )

    // 3b. Once attached, arriving documentID switches resting pill and wand from handoff to direct.
    keyboard.touchTestUseDirect(direct)
    TestEnvironment.proxy.hidesDocumentIdentifier = true
    keyboard.refreshRecordButton()
    checks.check(
      "late documentID: pill starts on handoff while documentID is nil",
      keyboard.touchTestPillLinkLive && keyboard.touchTestPillOpensApp
    )
    checks.check(
      "late documentID: wand starts on handoff while documentID is nil",
      keyboard.agentLinkHosting?.view.isUserInteractionEnabled == true
    )

    TestEnvironment.proxy.hidesDocumentIdentifier = false
    keyboard.textDidChange(nil)
    checks.check(
      "late documentID: textDidChange switches pill to direct once documentID arrives",
      !keyboard.touchTestPillLinkLive && !keyboard.touchTestPillOpensApp
        && keyboard.touchTestPillActions == ["handleDirectRecordTapped"]
    )
    checks.check(
      "late documentID: textDidChange switches wand to direct once documentID arrives",
      keyboard.agentLinkHosting?.view.isUserInteractionEnabled == false
    )

    // 3c. Reused controller with non-resting pill (held dictation) and nil documentID on reappear:
    //     wand refreshes once when documentID arrives and does NOT re-run on subsequent keystrokes.
    direct.hasHeldDictation = true
    TestEnvironment.proxy.hidesDocumentIdentifier = true
    keyboard.refreshRecordButton()
    checks.check(
      "late documentID (held): wand starts on handoff while documentID is nil",
      keyboard.agentLinkHosting?.view.isUserInteractionEnabled == true
    )
    TestEnvironment.proxy.hidesDocumentIdentifier = false
    keyboard.textDidChange(nil)
    checks.check(
      "late documentID (held): wand switches to direct on first textDidChange",
      keyboard.agentLinkHosting?.view.isUserInteractionEnabled == false
    )
    let readsAfterFirst = direct.assistEligibilityReads
    keyboard.textDidChange(nil)
    keyboard.textDidChange(nil)
    checks.check(
      "late documentID (held): subsequent keystrokes do not re-run refreshAgentButton",
      direct.assistEligibilityReads == readsAfterFirst
    )
    direct.hasHeldDictation = false

    // 3c-ii. While a direct take is active or Voice Assistant is disabled, textDidChange does not
    //        re-run refreshAgentButton on every keystroke.
    direct.push(.recording)
    let readsDuringTake = direct.assistEligibilityReads
    keyboard.textDidChange(nil)
    keyboard.textDidChange(nil)
    checks.check(
      "active direct take: keystrokes do not churn refreshAgentButton",
      direct.assistEligibilityReads == readsDuringTake && !keyboard.agentDrawnHadDocumentID
    )
    direct.push(.idle)

    defaults.removeObject(forKey: "keyboard_agent_enabled")
    keyboard.refreshRecordButton()
    let readsWhileAgentDisabled = direct.assistEligibilityReads
    keyboard.textDidChange(nil)
    keyboard.textDidChange(nil)
    checks.check(
      "disabled assistant: keystrokes do not churn refreshAgentButton",
      direct.assistEligibilityReads == readsWhileAgentDisabled && keyboard.agentButton.isHidden
    )
    defaults.set("1", forKey: "keyboard_agent_enabled")

    // 3d. In-place Full Access loss still cancels prepared capture and active direct takes.
    keyboard.refreshRecordButton()
    keyboard.touchTestTouchDownDirectPill()
    TestEnvironment.fullAccess = false
    let cancelsBeforePrewarm = direct.cancelPreparedCaptures
    keyboard.touchTestTouchCancelDirectPill()
    checks.check(
      "full access lost mid-prewarm: touch cancel still cancels prepared capture",
      direct.cancelPreparedCaptures == cancelsBeforePrewarm + 1
    )
    direct.push(.recording)
    let cancelsBeforeTake = direct.cancels
    keyboard.handleCancelRecordingTapped()
    checks.check(
      "full access lost mid-take: cancel button still cancels active direct take",
      direct.cancels == cancelsBeforeTake + 1
    )
    direct.push(.idle)

    // 3e. Poll re-syncs direct eligibility at rest so an expiring cooldown / stopped audio
    //     disarms the handoff link without requiring a keyboard dismiss, while throttling
    //     checks within the poll interval.
    TestEnvironment.fullAccess = true
    direct.requiresDocumentID = false
    direct.canRecordHere = false
    direct.canAssistHere = false
    keyboard.touchTestUseDirect(direct)
    keyboard.refreshRecordButton()
    checks.check(
      "direct poll recovery: pill starts on handoff while canRecordHere is false",
      keyboard.touchTestPillLinkLive && keyboard.touchTestPillOpensApp
    )
    checks.check(
      "direct poll recovery: wand starts on handoff while canAssistHere is false",
      keyboard.agentLinkHosting?.view.isUserInteractionEnabled == true
    )

    // Within the throttle interval, polling does not immediately redraw or re-read eligibility.
    let passiveReadsBeforeThrottle = direct.passiveRecordEligibilityReads
    let assistReadsBeforeThrottle = direct.assistEligibilityReads
    direct.canRecordHere = true
    direct.canAssistHere = true
    keyboard.touchTestPoll()
    checks.check(
      "direct poll recovery: poll throttles eligibility checks within 1s",
      keyboard.touchTestPillLinkLive
        && keyboard.agentLinkHosting?.view.isUserInteractionEnabled == true
        && direct.passiveRecordEligibilityReads == passiveReadsBeforeThrottle
        && direct.assistEligibilityReads == assistReadsBeforeThrottle
    )

    // Once the poll interval elapses, polling disarms the handoff link for both pill and wand
    // and attaches the capture view on false -> true recovery.
    let attachesBeforeRecover = direct.attaches
    keyboard.lastDirectEligibilityCheck = 0
    keyboard.touchTestPoll()
    checks.check(
      "direct poll recovery: pill switches from handoff to direct once eligible",
      !keyboard.touchTestPillLinkLive && !keyboard.touchTestPillOpensApp
        && keyboard.touchTestPillActions == ["handleDirectRecordTapped"]
        && direct.attaches == attachesBeforeRecover + 1
    )
    checks.check(
      "direct poll recovery: wand switches from handoff to direct once eligible",
      keyboard.agentLinkHosting?.view.isUserInteractionEnabled == false
    )

    // And if eligibility drops while open (e.g., other audio starts), polling re-arms handoff
    // without re-attaching the capture view.
    let attachesBeforeDrop = direct.attaches
    direct.canRecordHere = false
    keyboard.lastDirectEligibilityCheck = 0
    keyboard.touchTestPoll()
    checks.check(
      "direct poll recovery: pill switches back to handoff when eligibility drops",
      keyboard.touchTestPillLinkLive && keyboard.touchTestPillOpensApp
        && direct.attaches == attachesBeforeDrop
    )

    // Independent wand-only recovery exercises the else-if directAssistChanged branch and attaches.
    direct.canRecordHere = false
    direct.canAssistHere = false
    keyboard.refreshRecordButton()
    checks.check(
      "direct poll recovery: wand starts on handoff for independent assist recovery",
      keyboard.agentLinkHosting?.view.isUserInteractionEnabled == true
    )
    let attachesBeforeWandRecover = direct.attaches
    direct.canAssistHere = true
    keyboard.lastDirectEligibilityCheck = 0
    keyboard.touchTestPoll()
    checks.check(
      "direct poll recovery: wand recovers independently when canRecordHere stays false",
      keyboard.touchTestPillLinkLive
        && keyboard.agentLinkHosting?.view.isUserInteractionEnabled == false
        && direct.attaches == attachesBeforeWandRecover + 1
    )

    // Mid-touch deferral on the pill: polling while a finger is down never swaps Link <-> target.
    direct.canRecordHere = true
    keyboard.refreshRecordButton()
    let pillPress = TestLongPress()
    pillPress.state = .began
    keyboard.handleRecordButtonPress(pillPress)
    direct.canRecordHere = false
    keyboard.lastDirectEligibilityCheck = 0
    keyboard.touchTestPoll()
    checks.check(
      "direct poll recovery: pill does not flip to handoff mid-press",
      !keyboard.touchTestPillLinkLive && keyboard.touchTestPillActions == ["handleDirectRecordTapped"]
    )
    pillPress.state = .cancelled
    keyboard.handleRecordButtonPress(pillPress)
    keyboard.lastDirectEligibilityCheck = 0
    keyboard.touchTestPoll()
    checks.check(
      "direct poll recovery: pill catches up to handoff after press ends",
      keyboard.touchTestPillLinkLive && keyboard.touchTestPillOpensApp
    )

    // Mid-touch deferral on the wand: polling while a finger is down never re-arms the Link
    // (which would poison keyboard_agent_request and stick isAgentRecordingActive on lift).
    direct.canRecordHere = true
    direct.canAssistHere = true
    keyboard.refreshRecordButton()
    let wandPress = TestLongPress()
    wandPress.state = .began
    keyboard.handleAgentButtonPress(wandPress)
    direct.canRecordHere = false
    direct.canAssistHere = false
    keyboard.lastDirectEligibilityCheck = 0
    keyboard.touchTestPoll()
    checks.check(
      "direct poll recovery: wand does not re-arm handoff Link mid-press",
      keyboard.agentLinkHosting?.view.isUserInteractionEnabled == false
    )
    wandPress.state = .cancelled
    keyboard.handleAgentButtonPress(wandPress)
    keyboard.lastDirectEligibilityCheck = 0
    keyboard.touchTestPoll()
    checks.check(
      "direct poll recovery: wand catches up to handoff after press ends",
      keyboard.agentLinkHosting?.view.isUserInteractionEnabled == true
    )

    // Guards: active direct take, hidden agent button, and non-owner controller skip polling.
    direct.canRecordHere = false
    direct.canAssistHere = false
    keyboard.refreshRecordButton()
    direct.push(.recording)
    direct.canRecordHere = true
    direct.canAssistHere = true
    let passiveBeforeActive = direct.passiveRecordEligibilityReads
    let assistBeforeActive = direct.assistEligibilityReads
    keyboard.lastDirectEligibilityCheck = 0
    keyboard.touchTestPoll()
    checks.check(
      "direct poll recovery: active direct take skips eligibility polling",
      direct.passiveRecordEligibilityReads == passiveBeforeActive
        && direct.assistEligibilityReads == assistBeforeActive
    )
    direct.push(.idle)

    // When the review card is open, polling does not evaluate canAssistHere.
    keyboard.isAgentReviewShown = true
    let assistBeforeReview = direct.assistEligibilityReads
    keyboard.lastDirectEligibilityCheck = 0
    keyboard.touchTestPoll()
    checks.check(
      "direct poll recovery: review card skips canAssistHere polling",
      direct.assistEligibilityReads == assistBeforeReview
    )
    keyboard.isAgentReviewShown = false

    // Superseded controller (Self.directOwner !== self) never polls direct eligibility.
    let newerKeyboard = KeyboardViewController.makeLaidOutKeyboard(width: 402)
    newerKeyboard.touchTestUseDirect(direct)
    let passiveBeforeSuperseded = direct.passiveRecordEligibilityReads
    let assistBeforeSuperseded = direct.assistEligibilityReads
    keyboard.lastDirectEligibilityCheck = 0
    keyboard.touchTestPoll()
    checks.check(
      "direct poll recovery: superseded controller skips eligibility polling",
      direct.passiveRecordEligibilityReads == passiveBeforeSuperseded
        && direct.assistEligibilityReads == assistBeforeSuperseded
    )
  }
}

/// A long press whose state a test can set.
final class TestLongPress: UILongPressGestureRecognizer {
  private var forcedState: UIGestureRecognizer.State = .possible
  override var state: UIGestureRecognizer.State {
    get { forcedState }
    set { forcedState = newValue }
  }
}

/// A physical-touch event whose `allTouches` is non-empty, distinguishing finger lifts from
/// touch-free VoiceOver/Switch Control activations.
final class TestTouchEvent: UIEvent {
  private let syntheticTouches: Set<UITouch>
  init(touches: Set<UITouch> = [UITouch()]) {
    syntheticTouches = touches
    super.init()
  }
  override var allTouches: Set<UITouch>? { syntheticTouches }
}
