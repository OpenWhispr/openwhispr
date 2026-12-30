import CoreGraphics
import Darwin
import Foundation

/// A change to the text before the cursor: delete `deleteCount` characters backwards, then
/// insert.
struct TextEdit: Equatable {
  var deleteCount = 0
  var insert = ""
}

/// What the field behind the keyboard says about itself, as far as typing help goes.
struct FieldTraits: Equatable {
  enum Keyboard { case standard, url, email, number, ascii, other }
  var autocorrectionOff = false
  var spellCheckingOff = false
  var keyboard = Keyboard.standard
  /// UITextContentType's raw value.
  var contentType: String?
  var isSecure = false
  var hidesText = false

  fileprivate static let plainContentTypes: Set<String> = ["username", "password", "new-password", "one-time-code", "email"]

  /// Whether a reading-based input method (pinyin) may compose in this field: stays on even
  /// when a search bar turns English autocorrection off or the host lags in reporting text.
  var allowsReadingComposition: Bool {
    let plainContent = contentType.map { FieldTraits.plainContentTypes.contains($0) } == true
    return !(isSecure
      || keyboard == .url || keyboard == .email || keyboard == .number || keyboard == .ascii
      || plainContent)
  }
}

/// What typing help a field gets.
struct TypingFieldPolicy: Equatable {
  var autocorrects = true
  var suggests = true
  var learns = true

  static let none = TypingFieldPolicy(autocorrects: false, suggests: false, learns: false)

  /// No correcting or learning where the field asks for none (autocorrection or spell
  /// checking off), in URL and email keyboards, and for user names, passwords, one-time codes
  /// and email addresses. A field that hides its text is never learned from.
  init(traits: FieldTraits) {
    let plain =
      traits.autocorrectionOff || traits.spellCheckingOff || traits.hidesText || traits.isSecure
      || traits.keyboard == .url || traits.keyboard == .email || traits.keyboard == .number
      || traits.contentType.map { FieldTraits.plainContentTypes.contains($0) } == true
    autocorrects = !plain
    suggests = !plain
    learns = !plain
  }

  init(autocorrects: Bool = true, suggests: Bool = true, learns: Bool = true) {
    self.autocorrects = autocorrects
    self.suggests = suggests
    self.learns = learns
  }
}

struct Suggestion: Equatable {
  enum Kind { case typed, correction, word, emoji, replacement }
  var text: String
  var kind: Kind
  /// The one a space will apply.
  var isPending = false
}

/// Follows what is typed and decides corrections, suggestions and what to learn. It never
/// touches the document: it answers each key with the edit to make, so it runs the same in
/// the keyboard and in the benchmarks. Nothing here logs or leaves the process.
final class TypingSession {
  let corrector: Autocorrector
  var policy = TypingFieldPolicy() {
    didSet { if policy == .none && oldValue != policy { reset() } }
  }
  /// iOS text replacements: shortcut in lower case → what it stands for.
  var replacements: [String: String] = [:]
  var learnedWords: LearnedWordStore?
  /// An emoji for a word ("pizza" → 🍕), when there is one.
  var emojiForWord: ((String) -> String?)?
  /// Called whenever the session learns a new word so decoders (such as swipe) can index it immediately.
  var onWordLearned: ((String) -> Void)?

  /// The text before the cursor, as far as the keyboard knows it.
  private(set) var tail = ""
  /// True when `tail` was trimmed from the start (a long paragraph > `tailLimit`), so an
  /// emptied `tail` may still have text before it in the host field.
  private(set) var tailTruncated = false
  /// Physical touch location (in keyboard geometry coordinates) for each character in `tail`;
  /// nil when the character was not typed by a direct letter tap (e.g. autocorrected, pasted).
  private var tailPoints: [CGPoint?] = []
  private struct PreviousWordSnapshot {
    var committed: String
    var hypotheses: [WordHypothesis]
  }
  private var previousWord: PreviousWordSnapshot?
  /// Maximum combined character span (previous word + space + current word) eligible for
  /// retroactive 2-word correction on space.
  private static let retroactiveSpanLimit = 24
  private struct LastCorrection {
    var original: String
    var replacement: String
    var delimiter: String
    /// Individual typed words whose spelling changed and should be kept as typed if undone.
    var keptWords: [String]
    /// Whether Backspace immediately after this correction reverts it. False for missed-space
    /// splits ("withthis" → "with this") so Backspace edits the second word instead of removing
    /// the space, while "." + letter domain reversion still works.
    var undoesOnBackspace: Bool
    /// The current word's own correction, when a two-word correction was made over it:
    /// undoing the two-word one leaves this one in place, to be undone next.
    var beneath: (typed: String, replacement: String)?

    init(
      original: String, replacement: String, delimiter: String, sameWord: Bool,
      undoesOnBackspace: Bool = true
    ) {
      self.original = original
      self.replacement = replacement
      self.delimiter = delimiter
      keptWords = sameWord ? [] : [original]
      self.undoesOnBackspace = undoesOnBackspace
    }
  }
  private var lastCorrection: LastCorrection?
  private var lastSwipe: (inserted: String, alternatives: [String])?
  /// The space before the cursor was added with a suggestion or a swipe: punctuation takes
  /// its place.
  private var endsWithAutoSpace = false
  /// The user began a sentence in lower case. The keyboard turns shift on there by itself,
  /// so they turned it off: they write in lower case, and corrections that would only add a
  /// capital ("i" → "I", "french" → "French") are left out until they begin a sentence with
  /// a capital again.
  private var writesInLowerCase = false
  private var cachedBar: (tail: String, suggestions: [Suggestion])?
  private var cachedCorrection: (tail: String, points: [CGPoint?]?, result: CorrectionResult)?
  private static let tailLimit = 240

  init(corrector: Autocorrector) {
    self.corrector = corrector
  }

  // MARK: Where the cursor is

  static func isWordCharacter(_ character: Character) -> Bool {
    character.isLetter || character == "'" || character == "\u{2019}"
  }

  private static func isApostrophe(_ character: Character) -> Bool { character == "'" || character == "\u{2019}" }

  /// The word being typed: the run of letters and apostrophes before the cursor, from after
  /// the last French elision in it ("l'ami" → "ami"), which is a word of its own.
  var composing: Substring {
    let run = wordRun(endingAt: tail.endIndex)
    return run[lastWordStart(in: run)...]
  }

  private func wordRun(endingAt end: String.Index) -> Substring {
    var start = end
    while start > tail.startIndex {
      let previous = tail.index(before: start)
      guard TypingSession.isWordCharacter(tail[previous]) else { break }
      start = previous
    }
    return tail[start..<end]
  }

  /// Where the last word of a run of letters and apostrophes starts: after its elisions.
  private func lastWordStart(in run: Substring) -> String.Index {
    let elisions = corrector.language.elisions
    var start = run.startIndex
    guard !elisions.isEmpty else { return start }
    while let apostrophe = run[start...].firstIndex(where: TypingSession.isApostrophe),
      elisions.contains(run[start..<apostrophe].lowercased())
    {
      start = run.index(after: apostrophe)
    }
    return start
  }

  /// The cursor is right after an elision's apostrophe: the next word follows with no space.
  private var isAfterElision: Bool {
    guard let last = tail.last, TypingSession.isApostrophe(last) else { return false }
    return composing.isEmpty
  }

  private struct Context {
    var previous: String?
    var sentenceStart: Bool
    /// The word touches a symbol that makes it part of an address or identifier.
    var glued: Bool
  }

  private func context(before wordStart: String.Index) -> Context {
    let head = tail[..<wordStart]
    guard let last = head.last else { return Context(previous: nil, sentenceStart: true, glued: false) }
    if !last.isWhitespace {
      // "l'ami": the word before is the elision, as the word list writes it.
      if TypingSession.isApostrophe(last) {
        let run = wordRun(endingAt: head.endIndex)
        if lastWordStart(in: run) == run.endIndex {
          let letters = run.dropLast()
          let start = letters.lastIndex(where: TypingSession.isApostrophe).map { letters.index(after: $0) } ?? letters.startIndex
          return Context(previous: letters[start...].lowercased() + "'", sentenceStart: false, glued: false)
        }
      }
      // Spanish opens a question or an exclamation with a mark of its own, which changes
      // nothing about what the word follows.
      if last == "\u{00BF}" || last == "\u{00A1}" {
        return context(before: head.index(before: head.endIndex))
      }
      let opening: Set<Character> = ["(", "[", "{", "\"", "\u{201C}", "\u{201E}", "\u{2018}", "\u{00AB}"]
      if opening.contains(last) {
        return Context(previous: nil, sentenceStart: head.dropLast().allSatisfy(\.isWhitespace), glued: false)
      }
      return Context(previous: nil, sentenceStart: false, glued: true)
    }
    let trimmed = head.reversed().drop(while: { $0 == " " })
    guard let before = trimmed.first else { return Context(previous: nil, sentenceStart: true, glued: false) }
    if before.isNewline { return Context(previous: nil, sentenceStart: true, glued: false) }
    // “ closes a German quotation.
    let closers: Set<Character> = ["\"", "\u{201D}", "\u{201C}", "\u{2019}", ")", "]", "\u{00BB}"]
    let significant = trimmed.drop(while: { closers.contains($0) }).first ?? before
    if significant == "." || significant == "!" || significant == "?" {
      return Context(previous: nil, sentenceStart: true, glued: false)
    }
    // The word before, across a comma or the like.
    let word = trimmed.drop(while: { !TypingSession.isWordCharacter($0) && !$0.isNumber })
      .prefix(while: TypingSession.isWordCharacter)
    let skipped = trimmed.prefix(while: { !TypingSession.isWordCharacter($0) })
    if word.isEmpty || skipped.contains(where: \.isNumber) {
      return Context(previous: nil, sentenceStart: false, glued: false)
    }
    let previous = String(word.reversed())
    let afterElision = previous[lastWordStart(in: previous[...])...]
    return Context(previous: afterElision.isEmpty ? nil : String(afterElision), sentenceStart: false, glued: false)
  }

  // MARK: Keys

  /// Characters after a word that leave it alone: they make it part of an address, a
  /// number or an identifier.
  private static let gluing: Set<Character> = ["@", "/", "_", "-", "+", "=", "#", "&", "*", "\\", "<", ">", "|", "~", "^", "%", "$"]
  private static let spaceEating: Set<Character> = [".", ",", "!", "?", ";", ":"]

  /// Drops cached touch coordinates without altering the text buffer (e.g. after a rotation
  /// or layout resize invalidates the coordinate space).
  func clearTapPoints() {
    tailPoints = [CGPoint?](repeating: nil, count: tail.count)
    previousWord = nil
    cachedCorrection = nil
  }

  /// The edit for a key that types `text`, the text itself included. `point`, when provided,
  /// is where the finger actually landed in `corrector.geometry` coordinates.
  func insert(_ text: String, at point: CGPoint? = nil) -> TextEdit {
    guard policy != .none else { return TextEdit(insert: text) }
    guard let first = text.first else { return TextEdit() }
    var edit = TextEdit(deleteCount: 0, insert: text)
    let wasAutoSpace = endsWithAutoSpace
    endsWithAutoSpace = false
    lastSwipe = nil

    if TypingSession.isWordCharacter(first) {
      if first.isLetter, composing.isEmpty, context(before: tail.endIndex).sentenceStart {
        writesInLowerCase = first.isLowercase
      }
      // A letter straight after the full stop that triggered a correction: the word was the
      // start of an address or an abbreviation ("kent.shoemaker@…", "i.e."), so it goes back
      // to how it was typed.
      if let correction = lastCorrection, correction.delimiter == ".",
        tail.hasSuffix(correction.replacement + ".")
      {
        var asTyped = correction.original
        if let beneath = correction.beneath {
          asTyped = asTyped.dropLast(beneath.replacement.count) + beneath.typed
        }
        edit = TextEdit(deleteCount: correction.replacement.count + 1, insert: asTyped + "." + text)
        previousWord = nil
      }
      lastCorrection = nil
      let points: [CGPoint?]? = (edit.deleteCount == 0 && edit.insert.count == 1) ? [point] : nil
      apply(edit, insertedPoints: points)
      return edit
    }

    if wasAutoSpace, TypingSession.spaceEating.contains(first), tail.last == " " {
      lastCorrection = nil
      previousWord = nil
      edit.deleteCount = 1
      apply(edit)
      return edit
    }

    lastCorrection = nil
    let word = composing
    if !word.isEmpty, !first.isNumber, !TypingSession.gluing.contains(first) {
      let typed = String(word)
      let hadTapPoints = tapPoints(for: typed) != nil
      let wordContext = context(before: word.startIndex)
      let boundary = boundaryResolution(for: typed, wordStart: word.startIndex, context: wordContext)
      let committed = boundary.replacement ?? typed

      // Retroactive 2-word context correction within the last 24 characters on space/punctuation.
      if policy.autocorrects,
        let previous = previousWord,
        !wordContext.glued, !wordContext.sentenceStart,
        previous.committed.count + 1 + typed.count <= TypingSession.retroactiveSpanLimit,
        tail.hasSuffix(previous.committed + " " + typed),
        let currentResult = boundary.result,
        let revised = corrector.jointCorrection(
          previousCommitted: previous.committed,
          previousHypotheses: previous.hypotheses,
          currentCommitted: committed,
          currentTyped: typed,
          currentHypotheses: currentResult.hypotheses,
          currentShape: CaseShape(of: typed)
        )
      {
        // Undoing this rejects the pair, not the current word's own correction: that one
        // stays, and only a word the pair alone changed is kept as typed.
        var correction = LastCorrection(
          original: previous.committed + " " + committed,
          replacement: revised.previous + " " + revised.current,
          delimiter: text,
          sameWord: true
        )
        if !sameWord(previous.committed, revised.previous) { correction.keptWords.append(previous.committed) }
        if let replacement = boundary.replacement {
          correction.beneath = (typed, replacement)
        } else {
          if !sameWord(typed, revised.current) { correction.keptWords.append(typed) }
          lastCorrectedWord = nil
          retypedAfterCorrection = nil
        }
        edit = TextEdit(deleteCount: previous.committed.count + 1 + typed.count, insert: correction.replacement + text)
        lastCorrection = correction
        previousWord = nil
        apply(edit)
        return edit
      }

      if let replacement = boundary.replacement {
        edit = TextEdit(deleteCount: typed.count, insert: replacement + text)
        // A missed-space split ("withthis" → "with this") shouldn't collapse the space back
        // out on Backspace, though "." + letter domain reversion ("withthis.com") still needs it.
        let isMissedSpaceSplit = boundary.result != nil && replacement.contains(" ")
        lastCorrection = LastCorrection(
          original: typed, replacement: replacement, delimiter: text, sameWord: sameWord(typed, replacement),
          undoesOnBackspace: !isMissedSpaceSplit
        )
      } else {
        // Another word went by untouched: the last correction is no longer "just now".
        lastCorrectedWord = nil
        retypedAfterCorrection = nil
        noteKept(typed, wordStart: word.startIndex)
      }

      if text == " ", hadTapPoints, policy.autocorrects, !wordContext.glued, !committed.contains(" "),
        typed.allSatisfy(\.isLetter),
        let currentResult = boundary.result, currentResult.hypotheses.count >= 2,
        !corrector.keptAsTyped.contains(typed.lowercased()),
        !corrector.keptAsTyped.contains(committed.lowercased())
      {
        previousWord = PreviousWordSnapshot(
          committed: committed,
          hypotheses: currentResult.hypotheses
        )
      } else {
        previousWord = nil
      }
    } else {
      previousWord = nil
    }
    apply(edit)
    return edit
  }

  private func boundaryResolution(for typed: String, wordStart: String.Index, context: Context)
    -> (replacement: String?, result: CorrectionResult?)
  {
    guard policy.autocorrects else { return (nil, nil) }
    if let expansion = replacements[typed.lowercased()], expansion != typed { return (expansion, nil) }
    guard typed.first != "'", typed.last != "'", typed.first != "\u{2019}", typed.last != "\u{2019}" else { return (nil, nil) }
    guard !context.glued else { return (nil, nil) }
    let corrResult = correction(for: typed, context: context)
    guard let replacement = corrResult.replacement else { return (nil, corrResult) }
    // Lower-case writers keep their lower case, except for the pronoun: "i" and "i'm" become
    // "I" and "I'm" for everyone.
    let lowered = typed.lowercased()
    let isPronoun = lowered == "i" || lowered.hasPrefix("i'") || lowered.hasPrefix("i\u{2019}")
    if writesInLowerCase, !isPronoun, replacement.lowercased() == lowered { return (nil, corrResult) }
    // Corrected a moment ago, deleted, and typed again the same way: the user means it. It
    // stays, from now on.
    if let insisted = retypedAfterCorrection, insisted == typed.lowercased(),
      !sameWord(typed, replacement)
    {
      retypedAfterCorrection = nil
      keepAsTyped(typed)
      return (nil, corrResult)
    }
    lastCorrectedWord = typed.lowercased()
    retypedAfterCorrection = nil
    return (replacement, corrResult)
  }

  private func sameWord(_ first: String, _ second: String) -> Bool {
    corrector.areTypedAlike(first, second)
  }

  /// "I meant what I typed": the word is never corrected again, and joins the learned words.
  private func keepAsTyped(_ word: String) {
    corrector.keepAsTyped(word)
    if policy.learns, let learnedWords, word.allSatisfy(\.isLetter), word.count >= 2 {
      learnedWords.learn(word)
      corrector.learned.insert(word)
      onWordLearned?(word)
    }
  }

  /// The word the last correction replaced, and whether the user has started deleting since:
  /// together they tell a retyped word from the same slip made twice in different places.
  private var lastCorrectedWord: String?
  private var retypedAfterCorrection: String?

  /// Tap points of the composing word, apostrophes left out as `lexicon.key(of:)` leaves
  /// them out; nil when none of its letters was tapped.
  private func tapPoints(for typed: String) -> [CGPoint?]? {
    let charCount = typed.count
    guard charCount > 0, tailPoints.count >= charCount else { return nil }
    let slice = tailPoints[(tailPoints.count - charCount)...]
    guard slice.contains(where: { $0 != nil }) else { return nil }
    var aligned: [CGPoint?] = []
    aligned.reserveCapacity(charCount)
    for (ch, pt) in zip(typed, slice) where ch != "'" && ch != "\u{2019}" {
      aligned.append(pt)
    }
    return aligned
  }

  private func correction(for typed: String, context: Context) -> CorrectionResult {
    let points = tapPoints(for: typed)
    if let cached = cachedCorrection, cached.tail == tail, cached.points == points { return cached.result }
    let result = corrector.correct(
      typed, previous: context.previous, sentenceStart: context.sentenceStart, tapPoints: points
    )
    cachedCorrection = (tail, points, result)
    return result
  }

  /// A word left as typed: after enough times it is one of the user's own.
  private func noteKept(_ typed: String, wordStart: String.Index) {
    guard policy.learns, let learnedWords, typed.count >= 2, typed.count <= 24 else { return }
    guard typed.allSatisfy(\.isLetter) else { return }
    let context = context(before: wordStart)
    guard !context.glued else { return }
    let result = correction(for: typed, context: context)
    guard !result.typedIsKnown else { return }
    // A capital at the start of a sentence is the keyboard's, not the word's.
    let word = context.sentenceStart ? typed.lowercased() : typed
    if learnedWords.noteUse(of: word) {
      corrector.learned.insert(word)
      onWordLearned?(word)
    }
  }

  /// Backspace. An edit when it undoes a correction or removes a swiped word; nil for a
  /// plain delete of one character, which the caller makes.
  func backspace() -> TextEdit? {
    endsWithAutoSpace = false
    if let word = lastCorrectedWord {
      // Deleting right after a correction: the next word typed is a second attempt at it.
      retypedAfterCorrection = word
      lastCorrectedWord = nil
    }
    if let correction = lastCorrection {
      lastCorrection = nil
      let current = correction.replacement + correction.delimiter
      if correction.undoesOnBackspace, tail.hasSuffix(current) {
        let edit = TextEdit(deleteCount: current.count, insert: correction.original + correction.delimiter)
        // Undoing a different word means "I meant what I typed": it is kept from now on.
        // Undoing a capital, an apostrophe or an accent ("I", "don't", "más") is a one-off;
        // the keyboard goes on making that correction.
        correction.keptWords.forEach(keepAsTyped)
        if let beneath = correction.beneath {
          lastCorrection = LastCorrection(
            original: beneath.typed, replacement: beneath.replacement, delimiter: correction.delimiter,
            sameWord: sameWord(beneath.typed, beneath.replacement)
          )
        }
        apply(edit)
        return edit
      }
    }
    if let swipe = lastSwipe {
      lastSwipe = nil
      if tail.hasSuffix(swipe.inserted) {
        let edit = TextEdit(deleteCount: swipe.inserted.count, insert: "")
        apply(edit)
        return edit
      }
    }
    if !tail.isEmpty {
      tail.removeLast()
      if !tailPoints.isEmpty { tailPoints.removeLast() }
    }
    previousWord = nil
    return nil
  }

  /// Text put in by something other than a key (a transcript, a paste).
  func noteInserted(_ text: String) {
    guard policy != .none else { return }
    lastCorrection = nil
    lastSwipe = nil
    previousWord = nil
    endsWithAutoSpace = false
    append(TextEdit(deleteCount: 0, insert: text))
  }

  func noteDeletedBackward(_ count: Int = 1) {
    lastCorrection = nil
    lastSwipe = nil
    previousWord = nil
    endsWithAutoSpace = false
    let n = min(count, tail.count)
    tail.removeLast(n)
    tailPoints.removeLast(min(n, tailPoints.count))
  }

  /// A swiped word: a space goes before it when the text needs one and after it, so the
  /// next word can follow at once. An elision ("l'") takes no space after it, and the word
  /// after one none before.
  func insertSwiped(_ word: String, alternatives: [String]) -> TextEdit {
    lastCorrection = nil
    previousWord = nil
    var text = TypingSession.withFollowingSpace(word)
    if let last = tail.last, !last.isWhitespace, !isAfterElision,
      !["(", "[", "{", "\"", "\u{201C}", "\u{201E}", "\u{00AB}", "\u{00BF}", "\u{00A1}", "/", "-"].contains(last)
    {
      text = " " + text
    }
    let edit = TextEdit(deleteCount: 0, insert: text)
    apply(edit)
    lastSwipe = (text, alternatives)
    endsWithAutoSpace = text.hasSuffix(" ")
    return edit
  }

  /// A word and the space that lets the next one follow; none after an elision.
  private static func withFollowingSpace(_ word: String) -> String {
    word.last.map(isApostrophe) == true ? word : word + " "
  }

  /// Whether a swiped word would start a sentence, for its capital.
  var isAtSentenceStart: Bool { context(before: composing.startIndex).sentenceStart }

  /// The host moved the cursor or changed the text. `before` is the text it reports before
  /// the cursor; nil when it reports none.
  func resync(before: String?, preservingTruncation: Bool = false) {
    guard policy != .none, let before else { return }
    if before == tail {
      if !preservingTruncation, before.count < Self.tailLimit, before.first?.isNewline != true {
        tailTruncated = false
      }
      return
    }
    // The host can return the entire paragraph even though we kept only its trailing text.
    if tail.count >= Self.tailLimit, before.suffix(Self.tailLimit) == tail.suffix(Self.tailLimit) { return }
    let wasTruncated = tailTruncated
    reset()
    tailTruncated = before.count > TypingSession.tailLimit
      || before.first?.isNewline == true
      || (preservingTruncation && wasTruncated)
    tail = String(before.suffix(TypingSession.tailLimit))
    tailPoints = [CGPoint?](repeating: nil, count: tail.count)
  }

  func reset() {
    tail = ""
    tailTruncated = false
    tailPoints = []
    previousWord = nil
    lastCorrection = nil
    lastSwipe = nil
    endsWithAutoSpace = false
    writesInLowerCase = false
    lastCorrectedWord = nil
    retypedAfterCorrection = nil
    cachedBar = nil
    cachedCorrection = nil
  }

  private func append(_ edit: TextEdit) { apply(edit) }

  private func apply(_ edit: TextEdit, insertedPoints: [CGPoint?]? = nil) {
    let deleteN = min(edit.deleteCount, tail.count)
    tail.removeLast(deleteN)
    tailPoints.removeLast(min(deleteN, tailPoints.count))
    tail += edit.insert
    if let insertedPoints, insertedPoints.count == edit.insert.count {
      tailPoints.append(contentsOf: insertedPoints)
    } else {
      tailPoints.append(contentsOf: repeatElement(nil, count: edit.insert.count))
    }
    if tail.count > TypingSession.tailLimit * 2 {
      tail = String(tail.suffix(TypingSession.tailLimit))
      tailPoints = Array(tailPoints.suffix(TypingSession.tailLimit))
      tailTruncated = true
    }
  }

  // MARK: Suggestion bar

  /// Up to three suggestions for the bar. Empty where the field gets none.
  func suggestions() -> [Suggestion] {
    guard policy.suggests else { return [] }
    if let cachedBar, cachedBar.tail == tail { return cachedBar.suggestions }
    let suggestions = makeSuggestions()
    cachedBar = (tail, suggestions)
    return suggestions
  }

  private func makeSuggestions() -> [Suggestion] {
    if let swipe = lastSwipe {
      return swipe.alternatives.prefix(3).map { Suggestion(text: $0, kind: .word) }
    }
    let word = composing
    let context = context(before: word.startIndex)
    guard !word.isEmpty else {
      guard !context.glued else { return [] }
      var slots = corrector.predictions(after: context.previous, sentenceStart: context.sentenceStart)
        .map { Suggestion(text: $0, kind: .word) }
      if let previous = context.previous, let emoji = emojiForWord?(previous.lowercased()) {
        slots = Array(slots.prefix(2)) + [Suggestion(text: emoji, kind: .emoji)]
      }
      return slots
    }
    let typed = String(word)
    if policy.autocorrects, let expansion = replacements[typed.lowercased()], expansion != typed {
      return [
        Suggestion(text: typed, kind: .typed),
        Suggestion(text: expansion, kind: .replacement, isPending: true),
      ]
    }
    guard !context.glued else { return [] }
    let result = correction(for: typed, context: context)
    var slots: [Suggestion] = []
    let pending = policy.autocorrects ? result.replacement : nil
    if pending != nil || !result.typedIsKnown {
      slots.append(Suggestion(text: typed, kind: .typed))
    }
    if let pending {
      slots.append(Suggestion(text: pending, kind: .correction, isPending: true))
    } else if let replacement = result.replacement {
      slots.append(Suggestion(text: replacement, kind: .word))
    }
    for alternative in result.alternatives where slots.count < 3 {
      slots.append(Suggestion(text: alternative, kind: .word))
    }
    let emoji = emojiForWord?(typed.lowercased())
      ?? (pending ?? result.replacement).flatMap { emojiForWord?($0.lowercased()) }
    if let emoji {
      slots = Array(slots.prefix(2)) + [Suggestion(text: emoji, kind: .emoji)]
    }
    return slots
  }

  /// The edit for a tap on a suggestion.
  func accept(_ suggestion: Suggestion) -> TextEdit {
    lastCorrection = nil
    var edit: TextEdit
    if let swipe = lastSwipe {
      // Another reading of the swipe replaces the word it put in.
      let leadingSpace = swipe.inserted.hasPrefix(" ") ? " " : ""
      edit = TextEdit(deleteCount: tail.hasSuffix(swipe.inserted) ? swipe.inserted.count : 0, insert: leadingSpace + TypingSession.withFollowingSpace(suggestion.text))
      lastSwipe = nil
      apply(edit)
      endsWithAutoSpace = edit.insert.hasSuffix(" ")
      return edit
    }
    let typed = String(composing)
    switch suggestion.kind {
    case .typed:
      keepAsTyped(typed)
      edit = TextEdit(deleteCount: 0, insert: " ")
    case .emoji:
      edit = TextEdit(deleteCount: typed.count, insert: suggestion.text)
    case .correction, .word, .replacement:
      edit = TextEdit(deleteCount: typed.count, insert: TypingSession.withFollowingSpace(suggestion.text))
    }
    apply(edit)
    endsWithAutoSpace = edit.insert.hasSuffix(" ")
    return edit
  }

  // MARK: For the hit-target model

  /// The word before the one being typed and the letters of it typed so far.
  func nextLetterContext() -> (previous: String?, sentenceStart: Bool, prefix: String) {
    let word = composing
    let context = context(before: word.startIndex)
    return (context.previous, context.sentenceStart, String(word))
  }
}

/// The user's own words, kept in the App Group container and nowhere else. A word is learned
/// the second time it is typed and left alone, or at once when the user undoes its correction
/// or picks it in the suggestion bar.
final class LearnedWordStore {
  private struct Vocabulary: Codable, Equatable {
    var counts: [String: Int] = [:]
    var keptAsTyped: Set<String> = []
  }

  private let url: URL?
  private var vocabulary = Vocabulary()
  static let usesToLearn = 2
  static let limit = 2000

  /// `url` nil keeps the words in memory only.
  init(url: URL?) {
    self.url = url
    reload()
  }

  var words: [String] { vocabulary.counts.filter { $0.value >= Self.usesToLearn }.map(\.key).sorted() }
  var keptAsTyped: Set<String> { vocabulary.keptAsTyped }

  func noteUse(of word: String) -> Bool {
    var learned = false
    update {
      let previous = $0.counts[word] ?? 0
      guard previous < Self.usesToLearn else { return }
      $0.counts[word] = previous + 1
      learned = previous + 1 == Self.usesToLearn
    }
    return learned
  }

  /// An explicit choice to keep a spelling also applies when it is a dictionary word.
  func learn(_ word: String) {
    update {
      $0.counts[word] = Self.usesToLearn
      $0.keptAsTyped.insert(word)
    }
  }

  @discardableResult
  func removeAll() -> Bool {
    let cleared = update(forceWrite: true) { $0 = Vocabulary() }
    vocabulary = Vocabulary()
    return cleared
  }

  func reload() {
    guard let url else { return }
    vocabulary = Self.read(url)
  }

  private static func read(_ url: URL) -> Vocabulary {
    guard let data = try? Data(contentsOf: url) else { return Vocabulary() }
    let decoder = JSONDecoder()
    if let saved = try? decoder.decode(Vocabulary.self, from: data) { return saved }
    // The original format counted observations without recording explicit rejections.
    let counts = (try? decoder.decode([String: Int].self, from: data)) ?? [:]
    return Vocabulary(counts: counts)
  }

  /// Each host can retain a keyboard instance. Merge a single observation with the latest
  /// file under a shared lock, so an older keyboard cannot write back words another cleared.
  @discardableResult
  private func update(forceWrite: Bool = false, _ change: (inout Vocabulary) -> Void) -> Bool {
    guard let url else {
      change(&vocabulary)
      return true
    }
    // Atomic writes replace the dictionary's inode. A stable sibling is the lock, and a
    // suspended holder must never block the keyboard's main thread.
    let descriptor = open(url.appendingPathExtension("lock").path, O_CREAT | O_RDWR | O_CLOEXEC, 0o600)
    guard descriptor >= 0 else { return false }
    defer { close(descriptor) }
    guard flock(descriptor, LOCK_EX | LOCK_NB) == 0 else { return false }
    let existing = Self.read(url)
    vocabulary = existing
    change(&vocabulary)
    guard forceWrite || vocabulary != existing else { return true }
    if vocabulary.counts.count > Self.limit {
      let singles = vocabulary.counts.filter { $0.value < Self.usesToLearn }.keys.sorted()
      for word in singles.prefix(vocabulary.counts.count - Self.limit) { vocabulary.counts[word] = nil }
    }
    do {
      try JSONEncoder().encode(vocabulary).write(to: url, options: .atomic)
      return true
    } catch {
      return false
    }
  }
}
