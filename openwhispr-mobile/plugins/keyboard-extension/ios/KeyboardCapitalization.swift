import Foundation

/// A field's autocapitalization type (UITextAutocapitalizationType, kept UIKit-free).
enum AutoCapitalization {
  case none, words, sentences, allCharacters

  /// Whether the next letter starts capitalised after `context`, the text before the cursor:
  /// sentences at the start, after a newline, or after ".", "!" or "?" and a space; words
  /// after any space too. Spanish's opening ¿ and ¡ change nothing: the word after one starts
  /// as it would without it.
  func capitalizesNext(after context: String?) -> Bool {
    if let last = context?.last, last == "\u{00BF}" || last == "\u{00A1}" {
      return capitalizesNext(after: context.map { String($0.dropLast()) })
    }
    switch self {
    case .none: return false
    case .allCharacters: return true
    case .words:
      guard let last = context?.last else { return true }
      return last.isWhitespace
    case .sentences:
      // A full stop needs a space after it, as on Apple's keyboard: "e.g." and "github." stay
      // lower-case.
      guard let context, let last = context.last, !last.isNewline else { return true }
      guard let end = context.trimmingCharacters(in: .whitespaces).last else { return true }
      return last.isWhitespace && ".!?\n".contains(end)
    }
  }
}

/// What a tap on shift does, as on Apple's keyboard: a tap turns shift on for one letter or
/// off again, a tap under caps lock turns both off, and a second tap soon after the first, with
/// no key typed in between, locks capitals whatever the first tap did (shift already on at the
/// start of a sentence included).
struct ShiftKeyTap: Equatable {
  /// Taps further apart than this are two single taps.
  static let doubleTapInterval: TimeInterval = 0.4

  var isEnabled: Bool
  var isCapsLocked: Bool
  /// When this tap happened, for the next tap to pair with; nil when it can't start a double
  /// tap (it locked or unlocked capitals).
  var tapTime: TimeInterval?

  /// `previousTap`: the last tap's `tapTime`. `lastKeystroke`: when a key last typed or deleted
  /// something.
  static func after(
    isEnabled: Bool, isCapsLocked: Bool, at time: TimeInterval,
    previousTap: TimeInterval?, lastKeystroke: TimeInterval
  ) -> ShiftKeyTap {
    if isCapsLocked { return ShiftKeyTap(isEnabled: false, isCapsLocked: false, tapTime: nil) }
    if let previousTap, time - previousTap < doubleTapInterval, lastKeystroke < previousTap {
      return ShiftKeyTap(isEnabled: true, isCapsLocked: true, tapTime: nil)
    }
    return ShiftKeyTap(isEnabled: !isEnabled, isCapsLocked: false, tapTime: time)
  }
}
