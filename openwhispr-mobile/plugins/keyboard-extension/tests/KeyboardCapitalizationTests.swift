import Foundation

@main
enum KeyboardCapitalizationTests {
  private static var failures = 0

  private static func expect<T: Equatable>(_ actual: T, _ expected: T, _ name: String, line: Int = #line) {
    guard actual != expected else { return }
    failures += 1
    print("FAIL \(name) [line \(line)]: got \(actual), expected \(expected)")
  }

  static func main() {
    testAutoCapitalization()
    testShiftKeyTap()
    print(failures == 0 ? "PASS" : "\(failures) failure(s)")
    exit(failures == 0 ? 0 : 1)
  }

  static func testAutoCapitalization() {
    let sentences: [(String?, Bool)] = [
      (nil, true), ("", true), ("Hi", false), ("Hi ", false), ("Hi, ", false), ("Hi.", false), ("Hi. ", true),
      ("Hi!  ", true), ("Hi?", false), ("Hi\n", true), ("e.g.", false), ("github.", false), ("Hi\n ", true),
      // Spanish's opening marks: the word after one starts as it would without it.
      ("\u{00BF}", true), ("Hola. \u{00BF}", true), ("Hola \u{00BF}", false), ("\u{00A1}", true), ("y \u{00A1}", false),
    ]
    for (context, expected) in sentences {
      expect(AutoCapitalization.sentences.capitalizesNext(after: context), expected, "sentences(\(String(describing: context)))")
    }
    let words: [(String?, Bool)] = [
      (nil, true), ("", true), ("Mary", false), ("Mary ", true), ("Mary\n", true), ("Mary-", false),
      ("\u{00BF}", true), ("Hola \u{00BF}", true), ("Hola\u{00BF}", false), ("\u{00A1}", true),
    ]
    for (context, expected) in words {
      expect(AutoCapitalization.words.capitalizesNext(after: context), expected, "words(\(String(describing: context)))")
    }
    for context in [nil, "", "Hi. ", "a"] as [String?] {
      expect(AutoCapitalization.none.capitalizesNext(after: context), false, "none(\(String(describing: context)))")
      expect(AutoCapitalization.allCharacters.capitalizesNext(after: context), true, "allCharacters(\(String(describing: context)))")
    }
  }

  static func testShiftKeyTap() {
    func tap(_ enabled: Bool, _ locked: Bool, at time: TimeInterval, previous: TimeInterval?, keystroke: TimeInterval = 0)
      -> ShiftKeyTap
    {
      ShiftKeyTap.after(isEnabled: enabled, isCapsLocked: locked, at: time, previousTap: previous, lastKeystroke: keystroke)
    }
    // One tap toggles shift.
    expect(tap(false, false, at: 10, previous: nil), ShiftKeyTap(isEnabled: true, isCapsLocked: false, tapTime: 10), "single tap on")
    expect(tap(true, false, at: 10, previous: nil), ShiftKeyTap(isEnabled: false, isCapsLocked: false, tapTime: 10), "single tap off")
    // Two quick taps lock capitals, from shift off or from shift already on (sentence start).
    let off = tap(false, false, at: 10, previous: nil)
    expect(tap(off.isEnabled, off.isCapsLocked, at: 10.2, previous: off.tapTime).isCapsLocked, true, "double tap from off")
    let auto = tap(true, false, at: 10, previous: nil)
    let locked = tap(auto.isEnabled, auto.isCapsLocked, at: 10.2, previous: auto.tapTime)
    expect(locked, ShiftKeyTap(isEnabled: true, isCapsLocked: true, tapTime: nil), "double tap from auto shift")
    // A third tap unlocks, and doesn't pair with the next one.
    let unlocked = tap(locked.isEnabled, locked.isCapsLocked, at: 10.4, previous: locked.tapTime)
    expect(unlocked, ShiftKeyTap(isEnabled: false, isCapsLocked: false, tapTime: nil), "tap unlocks")
    expect(tap(false, false, at: 10.5, previous: unlocked.tapTime).isCapsLocked, false, "no lock after unlock")
    // Slow taps, or a key typed between them, stay single taps.
    expect(tap(true, false, at: 10.5, previous: 10).isCapsLocked, false, "slow taps")
    expect(tap(true, false, at: 10.2, previous: 10, keystroke: 10.1).isCapsLocked, false, "key between taps")
  }
}
