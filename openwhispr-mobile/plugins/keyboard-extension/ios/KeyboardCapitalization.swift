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
