import CoreGraphics
import Foundation

/// What a touch on the space bar turned out to mean.
enum TrackpadOutput: Equatable {
  case none
  /// A tap: type a space.
  case typeSpace
  /// The hold completed: fade the key labels and tick the haptic.
  case began
  /// Move the cursor by this many graphemes (right is positive) and lines (down is positive).
  case move(steps: Int, lines: Int)
  /// The finger lifted in trackpad mode; the cursor stays where it is.
  case ended
}

/// The space bar's touch, as on the iOS keyboard: a tap (or quick slide) types a space, and
/// pressing and holding turns the keyboard into a trackpad.
///
/// Feed it the touch's events. A finger held still sends no events, so the caller also
/// runs a timer for `holdThreshold` after `began` and calls `holdTimerFired`.
struct TrackpadGesture {
  /// How long the finger rests before trackpad mode starts.
  static let holdThreshold: TimeInterval = 0.35
  /// A finger that travels further than this before the hold completes is swiping.
  static let slop: CGFloat = 10
  /// Cursor travel per grapheme: about the width of a character of 17pt body text.
  static let pointsPerStep: CGFloat = 7.6
  /// Cursor travel per line: about the line height of 17pt body text.
  static let pointsPerLine: CGFloat = 20
  /// A movement's share of the drag's direction halves over this much travel, or this long.
  /// Not per event: phones send 60 or 120 a second, and a slow drag's are a pixel each.
  static let headingHalfTravel: CGFloat = 8
  static let headingHalfLife: CGFloat = 0.3

  private enum State {
    case idle
    case pending(start: CGPoint, last: CGPoint, time: TimeInterval)
    /// Moved past slop before the hold completed: won't become a trackpad, still types a space.
    case swiping
    case tracking(last: CGPoint, time: TimeInterval)
  }

  private var state = State.idle
  /// Parts of a step and of a line not yet paid out.
  private var stepRemainder: CGFloat = 0
  private var lineRemainder: CGFloat = 0
  /// The drag's recent direction: the sum of its movements, each fading as the finger
  /// travels on or rests.
  private var heading = CGPoint.zero

  var isTracking: Bool {
    if case .tracking = state { return true }
    return false
  }

  mutating func began(at point: CGPoint, time: TimeInterval) -> TrackpadOutput {
    state = .pending(start: point, last: point, time: time)
    stepRemainder = 0
    lineRemainder = 0
    heading = .zero
    return .none
  }

  mutating func moved(to point: CGPoint, time: TimeInterval) -> TrackpadOutput {
    switch state {
    case .idle, .swiping:
      return .none
    case let .pending(start, _, startTime):
      if TrackpadGesture.distance(start, point) > TrackpadGesture.slop {
        // Too far whether or not the time is up: the timer would have fired first had the
        // finger rested through the threshold.
        state = .swiping
        return .none
      }
      guard time - startTime >= TrackpadGesture.holdThreshold else {
        state = .pending(start: start, last: point, time: startTime)
        return .none
      }
      // The drag is measured from here, so the wobble during the hold moves nothing.
      state = .tracking(last: point, time: time)
      return .began
    case let .tracking(last, lastTime):
      state = .tracking(last: point, time: time)
      let dx = point.x - last.x, dy = point.y - last.y
      // The floor, one frame at 120 Hz, keeps events delivered together (or a touch stamped
      // before the hold timer fired) from reading as one very fast movement.
      let elapsed = max(CGFloat(time - lastTime), 1 / 120)
      let travel = TrackpadGesture.distance(last, point)
      let gain = TrackpadGesture.gain(atSpeed: travel / elapsed)
      let kept = pow(0.5, travel / TrackpadGesture.headingHalfTravel + elapsed / TrackpadGesture.headingHalfLife)
      heading = CGPoint(x: heading.x * kept + dx, y: heading.y * kept + dy)
      // A drag within about 18 degrees of upright keeps its column and one within about 27
      // degrees of level keeps its line, or their drift would add up. Between, it moves both ways.
      if abs(heading.x) > abs(heading.y) / 3 { stepRemainder += dx * gain / TrackpadGesture.pointsPerStep }
      if abs(heading.y) > abs(heading.x) / 2 { lineRemainder += dy * gain / TrackpadGesture.pointsPerLine }
      let steps = Int(stepRemainder), lines = Int(lineRemainder)  // toward zero
      stepRemainder -= CGFloat(steps)
      lineRemainder -= CGFloat(lines)
      return steps == 0 && lines == 0 ? .none : .move(steps: steps, lines: lines)
    }
  }

  /// The caller's hold timer went off at `time`.
  mutating func holdTimerFired(time: TimeInterval) -> TrackpadOutput {
    guard case let .pending(_, last, startTime) = state,
          time - startTime >= TrackpadGesture.holdThreshold else { return .none }
    // From where the finger is now, not where it landed: see `moved`.
    state = .tracking(last: last, time: time)
    return .began
  }

  mutating func ended(at point: CGPoint, time: TimeInterval) -> TrackpadOutput {
    defer { state = .idle }
    switch state {
    case .idle:
      return .none
    case .swiping, .pending:
      // Any press that didn't become the trackpad is a space, however far the thumb slid on
      // the way: on a phone, fast space taps slide more than a tap's worth, and a space that
      // doesn't register runs two words together.
      return .typeSpace
    case .tracking:
      return .ended
    }
  }

  /// The system took the touch away.
  mutating func cancelled() -> TrackpadOutput {
    defer { state = .idle }
    return isTracking ? .ended : .none
  }

  /// Another key went down before this space touch lifted (and before trackpad mode started):
  /// type the space now so fast two-thumb typing stays in press order, and ignore the lift.
  mutating func commitPendingSpace() -> TrackpadOutput {
    switch state {
    case .pending, .swiping:
      state = .idle
      return .typeSpace
    case .idle, .tracking:
      return .none
    }
  }

  /// How far the cursor travels per point of finger at `speed` (points per second), the same
  /// in every direction. Fitted to the iOS keyboard's own curve, which works on the distance
  /// covered per 60 Hz touch event: near 1 for a careful drag, about 1.6 at 300 pt/s, 2.7 at 1000.
  static func gain(atSpeed speed: CGFloat) -> CGFloat {
    let travel = speed / 60
    if travel <= 2 { return 1 + 0.04 * travel * travel }
    if travel <= 5 { return 0.84 + 0.16 * travel }
    return 0.981 + 0.455 * (travel - 2.9).squareRoot()
  }

  private static func distance(_ a: CGPoint, _ b: CGPoint) -> CGFloat {
    let dx = a.x - b.x, dy = a.y - b.y
    return (dx * dx + dy * dy).squareRoot()
  }
}

/// The text around the cursor during a trackpad drag. The host's documentContextBefore and
/// documentContextAfter lag behind while the cursor moves, so the drag works on this copy,
/// taken when trackpad mode begins.
///
/// The moves return offsets for `UITextDocumentProxy.adjustTextPosition(byCharacterOffset:)`
/// in UTF-16 code units. The documentation says "characters", but hosts count the units of
/// their NSString: passing 1 across an emoji leaves the cursor inside it. A step here is
/// one grapheme (a Swift Character: an emoji with its modifiers, a letter with its
/// combining marks, "\r\n"), returned as however many units it takes.
///
/// The cursor stops at the ends of the text it knows. The host usually hands over only
/// the surrounding paragraph or so, so that can be short of the document's ends.
struct TrackpadCursorModel {
  private let characters: [Character]
  /// Graphemes before the cursor.
  private(set) var index: Int
  /// The column vertical moves aim for, kept across short lines until a sideways move.
  private var wantedColumn: Int?

  /// About how many characters fit on one row of the field, when the caller can guess.
  private let wrapWidth: Int?

  init(before: String, after: String, wrapWidth: Int? = nil) {
    characters = Array(before) + Array(after)
    index = before.count
    self.wrapWidth = wrapWidth
  }

  var isAtStart: Bool { index == 0 }
  var isAtEnd: Bool { index == characters.count }
  var before: String { String(characters[..<index]) }
  var after: String { String(characters[index...]) }

  /// Both moves of a `.move` output, as one offset.
  mutating func move(steps: Int, lines: Int) -> Int {
    moveHorizontally(steps) + moveVertically(lines)
  }

  /// Moves `steps` graphemes (right is positive), stopping at either end of the text.
  mutating func moveHorizontally(_ steps: Int) -> Int {
    guard steps != 0 else { return 0 }
    wantedColumn = nil
    return go(to: index + steps)
  }

  /// Moves `lines` lines (down is positive), keeping the column where the line is long
  /// enough. Line breaks are the only lines that can be seen from here. A paragraph the
  /// host wraps over several rows has none, so with `wrapWidth` set, a move whose line-break
  /// target is further than one row away goes one estimated row instead. At the first or
  /// last row it stays put.
  mutating func moveVertically(_ lines: Int) -> Int {
    guard lines != 0 else { return 0 }
    var starts = [0]
    for (position, character) in characters.enumerated() where character.isNewline {
      starts.append(position + 1)
    }
    var total = 0
    for _ in 0..<abs(lines) {
      let moved = moveOneLine(down: lines > 0, starts: starts)
      if moved == 0 { break }
      total += moved
    }
    return total
  }

  private mutating func moveOneLine(down: Bool, starts: [Int]) -> Int {
    let line = (starts.lastIndex { $0 <= index }) ?? 0
    let target = line + (down ? 1 : -1)
    var hard: Int?
    if target >= 0, target < starts.count {
      let column = wantedColumn ?? (index - starts[line])
      // A line's length leaves out the break that ends it.
      let end = target + 1 < starts.count ? starts[target + 1] - 1 : characters.count
      hard = min(starts[target] + column, end)
      if wrapWidth.map({ abs(hard! - index) <= $0 }) ?? true {
        wantedColumn = column
        return go(to: hard!)
      }
    }
    guard let wrapWidth else { return 0 }
    // A wrapped row: one row's worth of text along, never past the line-break target.
    let soft = index + (down ? wrapWidth : -wrapWidth)
    // Less than a row from the end of the known text: go to that end. The caller steps
    // on from there into text the host hasn't handed over.
    if hard == nil, soft < 0 || soft > characters.count { return go(to: down ? characters.count : 0) }
    wantedColumn = nil
    return go(to: soft)
  }

  private mutating func go(to position: Int) -> Int {
    let target = min(max(position, 0), characters.count)
    let crossed = target > index ? characters[index..<target] : characters[target..<index]
    let units = crossed.reduce(0) { $0 + $1.utf16.count }
    defer { index = target }
    return target > index ? units : -units
  }
}
