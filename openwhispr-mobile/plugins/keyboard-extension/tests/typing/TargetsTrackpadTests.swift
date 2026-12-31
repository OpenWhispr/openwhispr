import Foundation

/// Unit tests for the hit-target model and the space-bar trackpad.
extension TypingTests {
  static func runHitTargetTests(plugin: URL) {
    let prefixes = ["", "q", "t", "th", "s", "sc", "a", "e", "i", "l", "n", "ñ", "qu", "un", "be", "wh", "ge", "ei", "zu", "x", "xqzj"]
      .map { TypingLexicon.key(of: $0) }
    for language in TypingLanguage.allCases {
      let layouts: [KeyLayoutKind] = language.composesReadings ? [.qwerty] : KeyLayoutKind.allCases
      for layout in layouts {
        let environment = BenchEnvironment(plugin: plugin, language: language, layout: layout, split: "dev")
        let lexicon = environment.lexicon()
        let geometry = environment.geometry()
        let model = HitTargetModel(lexicon: lexicon, geometry: geometry)
        let name = "\(language.rawValue)-\(layout.rawValue)"
        let sampleWord: String
        switch language {
        case .english: sampleWord = "the"
        case .german: sampleWord = "der"
        case .spanish: sampleWord = "el"
        case .french: sampleWord = "l'"
        case .chinese: sampleWord = "的"
        }
        let previous: [Int?] = [nil, TypingLexicon.sentenceStart, lexicon.id(of: sampleWord)]
        let halfWidth = Double(geometry.keySize.width) * 0.3, halfHeight = Double(geometry.keySize.height) * 0.3

        // The guarantee, against the tuned model and one with nothing holding the lexicon back.
        for unbounded in [false, true] {
          if unbounded {
            model.parameters.cap = 1000
            model.parameters.floor = 0
            model.parameters.unknownMass = 0
            model.parameters.sigma = 1
          }
          var stolen = 0
          for (code, centre) in geometry.centresByCode {
            for column in -6...6 {
              for row in -6...6 {
                let point = CGPoint(
                  x: Double(centre.x) + halfWidth * 0.999 * Double(column) / 6,
                  y: Double(centre.y) + halfHeight * 0.999 * Double(row) / 6
                )
                if model.fixedLetter(at: point) != code { stolen += 1 }
                for prefix in prefixes {
                  for id in previous where model.letter(at: point, prefix: prefix, previousID: id) != code {
                    stolen += 1
                  }
                }
              }
            }
          }
          check("\(name): a tap in the inner 60% of a key types that key\(unbounded ? " (unbounded prior)" : "")", stolen == 0)
        }
        model.parameters = HitTargetParameters()

        // Between two keys the expected letter wins; without a word to go on the nearer key does.
        guard let u = geometry.centresByCode[0x75], let i = geometry.centresByCode[0x69] else { continue }
        // The top-left key: a on AZERTY, q elsewhere.
        let corner: UInt16 = layout == .azerty ? 0x61 : 0x71
        let towardI = CGPoint(x: (u.x + i.x) / 2 + 2, y: u.y)
        check("\(name): fixed targets type the nearer key", model.fixedLetter(at: towardI) == 0x69)
        if !language.composesReadings {
          check("\(name): after q the boundary leans toward u", model.letter(at: towardI, prefix: [0x71], previousID: nil) == 0x75)
        } else if let n = geometry.centresByCode[0x6E], let m = geometry.centresByCode[0x6D] {
          // In pinyin, "zhon" almost always continues with "g" and "ni" has no "m" continuation,
          // while "zhong" ends a word and "n" / "m" both start words.
          let towardM = CGPoint(x: (n.x + m.x) / 2 + 2, y: n.y)
          check("\(name): after zho the boundary leans toward n", model.letter(at: towardM, prefix: TypingLexicon.key(of: "zho"), previousID: nil) == 0x6E)
        }
        check("\(name): no word context gives the fixed target", model.letter(at: towardI, prefix: nil, previousID: nil) == 0x69)
        check(
          "\(name): an unknown prefix gives the fixed target",
          model.letter(at: towardI, prefix: TypingLexicon.key(of: "xqzj"), previousID: nil) == 0x69
        )
        check(
          "\(name): a tap outside the letter area types the nearest key",
          model.letter(at: CGPoint(x: -20, y: -30), prefix: [], previousID: nil) == corner
            && model.fixedLetter(at: CGPoint(x: -20, y: -30)) == corner
        )
      }
    }
  }

  static func runTrackpadTests() {
    let hold = TrackpadGesture.holdThreshold
    let origin = CGPoint(x: 100, y: 20)

    // Tap, hold, swipe.
    var gesture = TrackpadGesture()
    check("trackpad: touch down does nothing yet", gesture.began(at: origin, time: 0) == .none)
    check("trackpad: a quick lift types a space", gesture.ended(at: CGPoint(x: 103, y: 21), time: 0.12) == .typeSpace)

    gesture = TrackpadGesture()
    _ = gesture.began(at: origin, time: 0)
    check("trackpad: the timer before the threshold does nothing", gesture.holdTimerFired(time: hold - 0.01) == .none)
    check("trackpad: not tracking before the threshold", !gesture.isTracking)
    check("trackpad: the hold begins trackpad mode", gesture.holdTimerFired(time: hold) == .began)
    check("trackpad: the hold begins only once", gesture.holdTimerFired(time: hold + 0.1) == .none)
    check("trackpad: lifting ends trackpad mode without a space", gesture.ended(at: origin, time: hold + 0.2) == .ended)
    check("trackpad: idle after the lift", gesture.moved(to: origin, time: hold + 0.3) == .none)

    gesture = TrackpadGesture()
    _ = gesture.began(at: origin, time: 0)
    check("trackpad: a small wobble is not a swipe", gesture.moved(to: CGPoint(x: 104, y: 22), time: 0.1) == .none)
    check("trackpad: a resting finger's next move begins it", gesture.moved(to: CGPoint(x: 105, y: 22), time: hold + 0.01) == .began)

    gesture = TrackpadGesture()
    _ = gesture.began(at: origin, time: 0)
    check("trackpad: a quick swipe does nothing", gesture.moved(to: CGPoint(x: 140, y: 20), time: 0.05) == .none)
    check("trackpad: a swipe never starts trackpad mode", gesture.holdTimerFired(time: hold) == .none)
    check("trackpad: nor when it lingers", gesture.moved(to: CGPoint(x: 200, y: 20), time: hold + 0.5) == .none)
    check("trackpad: a press that slid still types its space", gesture.ended(at: CGPoint(x: 200, y: 20), time: hold + 0.6) == .typeSpace)

    gesture = TrackpadGesture()
    _ = gesture.began(at: origin, time: 0)
    check("trackpad: a press that never became the trackpad types a space", gesture.ended(at: origin, time: hold + 0.3) == .typeSpace)

    gesture = TrackpadGesture()
    _ = gesture.began(at: origin, time: 0)
    _ = gesture.holdTimerFired(time: hold)
    check("trackpad: a cancelled drag ends", gesture.cancelled() == .ended)

    // Rollover: another key going down while space is still pending types the space immediately.
    gesture = TrackpadGesture()
    _ = gesture.began(at: origin, time: 0)
    check("trackpad: commitPendingSpace types a pending space", gesture.commitPendingSpace() == .typeSpace)
    check("trackpad: moving after rollover does nothing", gesture.moved(to: CGPoint(x: 105, y: 20), time: hold + 0.1) == .none && !gesture.isTracking)
    check("trackpad: hold timer after rollover does not start trackpad", gesture.holdTimerFired(time: hold) == .none)
    check("trackpad: lifting after rollover does not type a second space", gesture.ended(at: origin, time: 0.1) == .none)

    gesture = TrackpadGesture()
    _ = gesture.began(at: origin, time: 0)
    _ = gesture.commitPendingSpace()
    check("trackpad: cancelling after rollover does nothing", gesture.cancelled() == .none)

    gesture = TrackpadGesture()
    _ = gesture.began(at: origin, time: 0)
    _ = gesture.moved(to: CGPoint(x: 140, y: 20), time: 0.05)
    check("trackpad: commitPendingSpace also flushes a sliding space tap", gesture.commitPendingSpace() == .typeSpace)
    check("trackpad: and its lift adds nothing", gesture.ended(at: CGPoint(x: 140, y: 20), time: 0.1) == .none)

    gesture = TrackpadGesture()
    _ = gesture.began(at: origin, time: 0)
    _ = gesture.holdTimerFired(time: hold)
    check("trackpad: commitPendingSpace leaves an active trackpad drag alone", gesture.commitPendingSpace() == .none && gesture.isTracking)

    // A slow drag: about one grapheme per 7.6 pt, the remainder carried over.
    gesture = TrackpadGesture()
    _ = gesture.began(at: origin, time: 0)
    _ = gesture.holdTimerFired(time: hold)
    var time = hold
    func drag(_ gesture: inout TrackpadGesture, dx: CGFloat, dy: CGFloat = 0, from point: inout CGPoint, over seconds: TimeInterval) -> TrackpadOutput {
      point = CGPoint(x: point.x + dx, y: point.y + dy)
      time += seconds
      return gesture.moved(to: point, time: time)
    }
    var point = origin
    check("trackpad: under a step moves nothing", drag(&gesture, dx: 5, from: &point, over: 0.1) == .none)
    check("trackpad: the remainder completes a step", drag(&gesture, dx: 5, from: &point, over: 0.1) == .move(steps: 1, lines: 0))
    check("trackpad: 16 pt slowly is two steps", drag(&gesture, dx: 16, from: &point, over: 0.3) == .move(steps: 2, lines: 0))
    check("trackpad: dragging left steps back", drag(&gesture, dx: -27, from: &point, over: 0.5) == .move(steps: -3, lines: 0))

    // Each drag below starts from rest, so no remainder or direction carries over.
    func fresh(dx: CGFloat, dy: CGFloat = 0, over seconds: TimeInterval) -> TrackpadOutput {
      var gesture = TrackpadGesture()
      _ = gesture.began(at: origin, time: 0)
      _ = gesture.holdTimerFired(time: hold)
      return gesture.moved(to: CGPoint(x: origin.x + dx, y: origin.y + dy), time: hold + seconds)
    }
    check("trackpad: 40 pt slowly is five steps", fresh(dx: 40, over: 0.5) == .move(steps: 5, lines: 0))
    check("trackpad: the same 40 pt fast goes further", fresh(dx: 40, over: 0.04) == .move(steps: 14, lines: 0))
    check("trackpad: 45 pt up slowly is two lines", fresh(dx: 0, dy: -45, over: 0.6) == .move(steps: 0, lines: -2))
    check("trackpad: the same 45 pt up fast goes further", fresh(dx: 0, dy: -45, over: 0.045) == .move(steps: 0, lines: -6))
    check("trackpad: sideways drift changes no line", fresh(dx: 80, dy: 36, over: 0.8) == .move(steps: 11, lines: 0))
    check("trackpad: a diagonal drag moves both ways", fresh(dx: 40, dy: -36, over: 0.6) == .move(steps: 5, lines: -1))
    check("trackpad: events at the same instant stay finite", fresh(dx: 5, over: 0) == .move(steps: 1, lines: 0))

    // Whole drags, sent as a phone sends them: positions on its pixel grid, 60 or 120 a second.
    func swept(_ hz: Double, seconds: Double, _ position: (Double) -> (x: Double, y: Double)) -> (steps: Int, lines: Int) {
      var gesture = TrackpadGesture()
      _ = gesture.began(at: .zero, time: 0)
      _ = gesture.holdTimerFired(time: hold)
      var total = (steps: 0, lines: 0), last = CGPoint.zero
      for index in 1...Int((seconds * hz).rounded()) {
        let at = position(Double(index) / hz)
        let point = CGPoint(x: (at.x * 3).rounded() / 3, y: (at.y * 3).rounded() / 3)
        if point == last { continue }  // a still finger sends nothing
        last = point
        if case let .move(steps, lines) = gesture.moved(to: point, time: hold + Double(index) / hz) {
          total.steps += steps
          total.lines += lines
        }
      }
      return total
    }
    for hz in [60.0, 120] {
      let rate = "at \(Int(hz)) Hz"
      for speed in [20.0, 40, 300, 800] {
        let level = 20 * Double.pi / 180, upright = 10 * Double.pi / 180
        let sideways = swept(hz, seconds: 200 / speed) { (speed * $0 * cos(level), speed * $0 * sin(level)) }
        check("trackpad: a drag 20 degrees off level keeps its line \(rate), \(Int(speed)) pt/s (\(sideways))", sideways.lines == 0 && sideways.steps >= 24)
        let upward = swept(hz, seconds: 100 / speed) { (speed * $0 * sin(upright), -speed * $0 * cos(upright)) }
        check("trackpad: a drag 10 degrees off upright keeps its column \(rate), \(Int(speed)) pt/s (\(upward))", upward.steps == 0 && upward.lines <= -4)
      }
      let bumpy = swept(hz, seconds: 0.5) { (300 * $0, 4 * ($0 * 10 + 1e-6).rounded(.down)) }
      check("trackpad: stray vertical events in a sideways drag change no line \(rate)", bumpy.lines == 0)
      let turned = swept(hz, seconds: 0.4) { $0 < 0.2 ? (300 * $0, 0) : (60, -300 * ($0 - 0.2)) }
      check("trackpad: turning upward soon counts lines \(rate) (\(turned))", turned.lines <= -3)
      let rested = swept(hz, seconds: 2.5) { $0 < 0.1 ? (2000 * $0, 0) : $0 < 2 ? (200, 0) : (200, -50 * ($0 - 2)) }
      check("trackpad: after a rest the old direction is forgotten \(rate) (\(rested))", rested.lines == -1)
    }

    // A quick, slightly slanted drag up past short lines still lands in its column.
    gesture = TrackpadGesture()
    _ = gesture.began(at: origin, time: 0)
    _ = gesture.holdTimerFired(time: hold)
    point = origin
    time = hold
    let long = "0123456789abcdefghij"
    var slanted = TrackpadCursorModel(before: "\(long)\nab\nab\n0123456789abcde", after: "fghij", wrapWidth: 40)
    var climbed = 0
    while climbed > -3, case let output = drag(&gesture, dx: 1.3, dy: -8, from: &point, over: 1 / 60), time < hold + 1 {
      if case let .move(steps, lines) = output {
        climbed += lines
        _ = slanted.move(steps: steps, lines: lines)
      }
    }
    check("trackpad: a slanted drag past short lines keeps the column (\(slanted.before))", slanted.before == "0123456789abcde")

    // Wobble during the hold moves nothing, whether the timer or a movement completes it.
    gesture = TrackpadGesture()
    _ = gesture.began(at: origin, time: 0)
    _ = gesture.moved(to: CGPoint(x: 100, y: 11), time: 0.2)
    _ = gesture.holdTimerFired(time: hold)
    check("trackpad: the drag starts from the finger, not where it landed", gesture.moved(to: CGPoint(x: 101, y: 10), time: hold + 0.016) == .none)
    gesture = TrackpadGesture()
    _ = gesture.began(at: origin, time: 0)
    _ = gesture.moved(to: CGPoint(x: 100, y: 11), time: 0.2)
    check("trackpad: a movement past the threshold begins it too", gesture.moved(to: CGPoint(x: 100, y: 11), time: hold + 0.01) == .began)
    check("trackpad: and the drag starts from there", gesture.moved(to: CGPoint(x: 101, y: 10), time: hold + 0.026) == .none)

    // The speed curve: level with the finger when slow, never falling, no jumps where its parts meet.
    check("trackpad: a still finger has a gain of 1", TrackpadGesture.gain(atSpeed: 0) == 1)
    let gains = stride(from: CGFloat(0), through: 5000, by: 1).map { TrackpadGesture.gain(atSpeed: $0) }
    check("trackpad: the gain rises smoothly with speed", zip(gains, gains.dropFirst()).allSatisfy { $1 >= $0 && $1 - $0 < 0.01 })
    // Values the iOS keyboard's own curve gives, by finger travel per 60 Hz event.
    for (travel, expected) in [(CGFloat(1), CGFloat(1.04)), (2, 1.16), (5, 1.64), (10, 2.197), (20, 2.866), (40, 3.75), (80, 4.971)] {
      check("trackpad: the gain at \(travel) pt per event", abs(TrackpadGesture.gain(atSpeed: travel * 60) - expected) < 0.01)
    }

    // Cursor offsets, in UTF-16 units, one grapheme per step.
    let family = "👨‍👩‍👧"  // 8 units
    let accented = "e\u{301}"  // 2 units
    var cursor = TrackpadCursorModel(before: "ab\(family)", after: "\(accented)🇩🇪z")
    check("cursor: back over an emoji sequence", cursor.moveHorizontally(-1) == -8)
    check("cursor: back over a letter", cursor.moveHorizontally(-1) == -1)
    check("cursor: stops at the start", cursor.moveHorizontally(-5) == -1 && cursor.index == 0)
    check("cursor: stays at the start", cursor.moveHorizontally(-1) == 0)
    check("cursor: forward over letters and the emoji", cursor.moveHorizontally(3) == 10)
    check("cursor: forward over a combining mark", cursor.moveHorizontally(1) == 2)
    check("cursor: forward over a flag", cursor.moveHorizontally(1) == 4)
    check("cursor: stops at the end", cursor.moveHorizontally(9) == 1 && cursor.after.isEmpty)
    check("cursor: stays at the end", cursor.moveHorizontally(2) == 0)
    check("cursor: the text is unchanged", cursor.before == "ab\(family)\(accented)🇩🇪z")

    // A scripted drag end to end: hold, slow right, fast left.
    gesture = TrackpadGesture()
    cursor = TrackpadCursorModel(before: "Hi 👍", after: " there")
    _ = gesture.began(at: origin, time: 0)
    _ = gesture.holdTimerFired(time: hold)
    point = origin
    time = hold
    var offsets: [Int] = []
    for (dx, seconds) in [(CGFloat(10), 0.1), (20, 0.2), (-30, 0.01), (-90, 0.02)] {
      if case let .move(steps, lines) = drag(&gesture, dx: dx, from: &point, over: seconds) {
        offsets.append(cursor.move(steps: steps, lines: lines))
      }
    }
    check("cursor: a scripted drag gives the offsets \(offsets)", offsets == [1, 3, -9, 0])
    check("cursor: and ends at the start of the text", cursor.index == 0 && gesture.ended(at: point, time: time + 0.1) == .ended)

    // Vertical moves cross hard line breaks and keep the column.
    cursor = TrackpadCursorModel(before: "first line\nab\nthird 👍 li", after: "ne\nlast")
    check("cursor: up to a shorter line stops at its end", cursor.moveVertically(-1) == -12 && cursor.before == "first line\nab")
    check("cursor: up again returns to the column", cursor.moveVertically(-1) == -3 && cursor.before == "first line")
    check("cursor: stays on the first line", cursor.moveVertically(-1) == 0)
    check("cursor: down two lines keeps the column", cursor.moveVertically(2) == 15 && cursor.before == "first line\nab\nthird 👍 li")
    check("cursor: down to the last line stops at its end", cursor.moveVertically(3) == 7 && cursor.after.isEmpty)
    check("cursor: stays on the last line", cursor.moveVertically(1) == 0)
    check("cursor: a sideways move resets the column", cursor.moveHorizontally(-1) == -1 && cursor.moveVertically(-1) == -14)
    check("cursor: column 3 of the third line", cursor.before == "first line\nab\nthi")
    // A wrapped paragraph: no line breaks, so a row is an estimate.
    let paragraph = String(repeating: "word ", count: 30)
    var wrapped = TrackpadCursorModel(before: paragraph, after: "", wrapWidth: 40)
    check("cursor: up in a wrapped paragraph moves one row", wrapped.moveVertically(-1) == -40)
    check("cursor: up two more rows", wrapped.moveVertically(-2) == -80)
    check("cursor: the first row goes to the start", wrapped.moveVertically(-1) == -30 && wrapped.isAtStart)
    check("cursor: and stays there", wrapped.moveVertically(-1) == 0)
    check("cursor: down a row", wrapped.moveVertically(1) == 40)
    var mixed = TrackpadCursorModel(before: paragraph + "\nshort\nend", after: "", wrapWidth: 40)
    check("cursor: a near line break still keeps the column", mixed.moveVertically(-1) == -6 && mixed.before.hasSuffix("\nsho"))
    check("cursor: then rows into the long paragraph", mixed.moveVertically(-1) == -40)

    var windows = TrackpadCursorModel(before: "ab\r\ncd", after: "")
    check("cursor: \\r\\n is one line break", windows.moveVertically(-1) == -4 && windows.before == "ab")
    var empty = TrackpadCursorModel(before: "", after: "")
    check("cursor: empty text never moves", empty.move(steps: 3, lines: -2) == 0)
  }
}
