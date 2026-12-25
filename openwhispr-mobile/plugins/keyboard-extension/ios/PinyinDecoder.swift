import Foundation

/// The knobs of `PinyinDecoder`, tuned on the dev sentences (tests/typing/PinyinBench.swift).
/// Costs are in decades of probability (log10), like the word list's own numbers.
struct PinyinParameters {
  /// Hypotheses kept per position of the typed letters.
  var beam = 16
  /// Whether a word may be read with a slip of the finger in it. Off only in benchmarks.
  var allowsSlips = true
  /// A letter typed for a neighbouring key's.
  var adjacentSubstitution = 1.8
  /// Two letters typed in the wrong order.
  var transposition = 1.6
  /// A letter of the reading that wasn't typed.
  var missedLetter = 2.5
  /// A typed letter that isn't in the reading.
  var extraLetter = 2.9
  /// A doubled letter that the reading has once ("nii").
  var extraDoubleLetter = 2.0
  /// Added to every slip in the first letter of a word, which people rarely get wrong.
  var firstLetterPenalty = 0.6
  /// A word whose reading the typed letters only begin ("nih" for 你好), plus `completionLetter`
  /// for each letter still to come.
  var completion = 1.5
  var completionLetter = 0.25
  /// Every word of a reading costs this on top of its probability, so that a reading is split
  /// into as few words as the model allows.
  var wordPenalty = 0.35
  /// How much of a word's probability comes from the word before it; the rest is how
  /// common the word is anyway.
  var pairWeight = 0.7
  /// A letter no reading accounts for, kept as typed.
  var rawLetter = 9.0
  /// The most words with a slip that are tried from one position.
  var maxFuzzyEdges = 300
  /// The most completions tried for the letters at the end.
  var maxCompletions = 12
  /// How far a tap's place moves the cost of reading it as the key next to it: 0 ignores it.
  var spatialWeight = 0.7
  /// The spread of a tap around its key, in key pitches, for `spatialWeight`.
  var spatialSigma = 0.34

  mutating func set(_ name: String, _ value: Double) {
    switch name {
    case "beam": beam = Int(value)
    case "allowsSlips": allowsSlips = value != 0
    case "adjacentSubstitution": adjacentSubstitution = value
    case "transposition": transposition = value
    case "missedLetter": missedLetter = value
    case "extraLetter": extraLetter = value
    case "extraDoubleLetter": extraDoubleLetter = value
    case "firstLetterPenalty": firstLetterPenalty = value
    case "completion": completion = value
    case "completionLetter": completionLetter = value
    case "wordPenalty": wordPenalty = value
    case "pairWeight": pairWeight = value
    case "rawLetter": rawLetter = value
    case "maxFuzzyEdges": maxFuzzyEdges = Int(value)
    case "maxCompletions": maxCompletions = Int(value)
    case "spatialWeight": spatialWeight = value
    case "spatialSigma": spatialSigma = value
    default: fatalError("Unknown parameter \(name)")
    }
  }
}

/// One thing the candidate bar offers for the letters typed so far.
struct PinyinCandidate: Equatable {
  /// The Chinese text.
  let text: String
  /// How many of the typed letters it stands for, from the first.
  let consumed: Int
  /// The lexicon id of its last word, the context for what is typed next; nil when it ends
  /// in letters no reading accounts for.
  let lastID: Int?
  /// Whether it reads the letters as typed, without a slip.
  let exact: Bool
}

/// What the decoder makes of the letters typed so far.
struct PinyinDecoding {
  /// Best first: the whole reading as a sentence, then words and characters for its start,
  /// the longest first.
  var candidates: [PinyinCandidate] = []
  /// Where the best sentence's words end in the typed letters.
  var boundaries: [Int] = []
  /// The best sentence's last word starts here, and `lastWordIsComplete` says whether the
  /// letters after it spell a whole reading.
  var lastWordStart = 0
  var lastWordIsComplete = false
  /// The id of the word before the best sentence's last one (the context for its letters).
  var beforeLastID: Int?
}

/// Turns pinyin typed without tones or spaces into Chinese: every way of cutting the letters
/// into words of the lexicon is scored by the word-pair model, with a slip of the finger
/// allowed in each word (a neighbouring key, two letters swapped, a letter missed or added).
final class PinyinDecoder {
  let lexicon: TypingLexicon
  var geometry: KeyGeometry
  var parameters = PinyinParameters()

  /// 10^(-q/25) for the lexicon's one-byte log probabilities.
  private let power: [Double] = (0...255).map { pow(10, -Double($0) / 25) }

  init(lexicon: TypingLexicon, geometry: KeyGeometry) {
    self.lexicon = lexicon
    self.geometry = geometry
  }

  private struct Edge {
    let end: Int
    let id: Int
    /// What the slips and the letters still to come cost.
    let cost: Double
    let exact: Bool
  }

  private struct Hypothesis {
    var score: Double
    /// The last word's id, -1 for a raw letter.
    var id: Int
    var start: Int
    var previous: Int  // Index into the hypotheses at `start`, -1 at the very start.
    var exact: Bool
  }

  /// log10 P(word | previous), as `TypingLexicon.log10Probability` mixes it.
  @inline(__always) private func log10Probability(_ id: Int, after previous: Int?) -> Double {
    let own = lexicon.log10Frequency(id)
    guard let previous, let pair = lexicon.pairLog10(previous: previous, word: id) else {
      return previous == nil ? own : own + log10(1 - parameters.pairWeight)
    }
    return log10(parameters.pairWeight * pow(10, pair) + (1 - parameters.pairWeight) * pow(10, own))
  }

  /// - letters: what was typed, a–z as UTF-16.
  /// - points: where each letter was tapped, nil for one that wasn't (swiped, or unknown).
  /// - previousID: the word before the letters, `TypingLexicon.sentenceStart` at the start of
  ///   a sentence, nil when unknown.
  func decode(letters: [UInt16], points: [CGPoint?] = [], previousID: Int?, limit: Int = 48) -> PinyinDecoding {
    let count = letters.count
    guard count > 0 else { return PinyinDecoding() }
    var edges: [[Edge]] = []
    edges.reserveCapacity(count)
    for start in 0..<count { edges.append(self.edges(from: start, letters: letters, points: points)) }

    // Viterbi over the positions between letters, keeping the best few ways to each.
    var lattice: [[Hypothesis]] = Array(repeating: [], count: count + 1)
    var arriving: [[Hypothesis]] = Array(repeating: [], count: count + 1)
    for start in 0..<count {
      let sources: [(index: Int, score: Double, id: Int?, exact: Bool)]
      if start == 0 {
        sources = [(-1, 0, previousID, true)]
      } else {
        lattice[start] = best(of: arriving[start])
        arriving[start] = []
        sources = lattice[start].enumerated().map { ($0.offset, $0.element.score, $0.element.id >= 0 ? $0.element.id : nil, $0.element.exact) }
      }
      guard !sources.isEmpty else { continue }
      for source in sources {
        for edge in edges[start] {
          let score = source.score + log10Probability(edge.id, after: source.id) - edge.cost - parameters.wordPenalty
          arriving[edge.end].append(Hypothesis(
            score: score, id: edge.id, start: start, previous: source.index, exact: source.exact && edge.exact
          ))
        }
        // A letter nothing reads stays a letter, so there is always a way through.
        arriving[start + 1].append(Hypothesis(
          score: source.score - parameters.rawLetter, id: -1, start: start, previous: source.index, exact: false
        ))
      }
    }
    lattice[count] = best(of: arriving[count])

    var decoding = PinyinDecoding()
    var seen = Set<String>()
    func offer(_ candidate: PinyinCandidate) {
      if decoding.candidates.count < limit, seen.insert(candidate.text).inserted { decoding.candidates.append(candidate) }
    }

    /// The words of the hypothesis at (position, index), first to last.
    func path(_ position: Int, _ index: Int) -> [(id: Int, start: Int, end: Int)] {
      var words: [(id: Int, start: Int, end: Int)] = []
      var position = position, index = index
      while index >= 0 {
        let hypothesis = lattice[position][index]
        words.append((hypothesis.id, hypothesis.start, position))
        position = hypothesis.start
        index = hypothesis.previous
      }
      return words.reversed()
    }
    func text(_ words: [(id: Int, start: Int, end: Int)]) -> String {
      words.map { word in
        word.id >= 0 ? lexicon.word(word.id) : String(utf16CodeUnits: [letters[word.start]], count: 1)
      }.joined()
    }

    // The whole reading as sentences: the best, and the few next best that end differently.
    for (index, hypothesis) in lattice[count].enumerated() where index < 3 {
      let words = path(count, index)
      if index == 0 {
        decoding.boundaries = words.map(\.end)
        decoding.lastWordStart = words.last?.start ?? 0
        if let last = words.last, last.id >= 0 {
          decoding.lastWordIsComplete = lexicon.key(ofID: last.id).count <= last.end - last.start
        }
        decoding.beforeLastID = words.count > 1 ? (words[words.count - 2].id >= 0 ? words[words.count - 2].id : nil) : previousID
      }
      // Only sentences close to the best are worth a place before the single words.
      if index > 0, hypothesis.score < lattice[count][0].score - 1.5 { break }
      offer(PinyinCandidate(
        text: text(words), consumed: count, lastID: hypothesis.id >= 0 ? hypothesis.id : nil, exact: hypothesis.exact
      ))
    }

    // Then what the letters start with: the best sentence's own first word, and every word
    // and character read without a slip, longest first.
    if let first = lattice[count].first.map({ _ in path(count, 0) })?.first, first.id >= 0 {
      offer(PinyinCandidate(text: lexicon.word(first.id), consumed: first.end, lastID: first.id, exact: true))
    }
    let starting = edges[0].filter(\.exact).map { edge in
      (edge: edge, score: log10Probability(edge.id, after: previousID) - edge.cost)
    }.sorted { ($0.edge.end, $0.score) > ($1.edge.end, $1.score) }
    for item in starting {
      offer(PinyinCandidate(text: lexicon.word(item.edge.id), consumed: item.edge.end, lastID: item.edge.id, exact: true))
    }
    return decoding
  }

  /// The best `beam` hypotheses, one per last word.
  private func best(of hypotheses: [Hypothesis]) -> [Hypothesis] {
    guard hypotheses.count > 1 else { return hypotheses }
    let sorted = hypotheses.sorted { $0.score > $1.score }
    var result: [Hypothesis] = []
    result.reserveCapacity(parameters.beam)
    var seen = Set<Int>()
    for hypothesis in sorted where seen.insert(hypothesis.id).inserted {
      result.append(hypothesis)
      if result.count == parameters.beam { break }
    }
    return result
  }

  // MARK: Words from one position

  /// Every word whose reading the letters from `start` spell, exactly or with one slip, and
  /// at the end of the letters the words they begin.
  private func edges(from start: Int, letters: [UInt16], points: [CGPoint?]) -> [Edge] {
    let count = letters.count
    var exact: [Edge] = []
    var fuzzy: [Edge] = []
    let parameters = self.parameters

    func emit(_ node: Int, _ position: Int, _ cost: Double, _ slipped: Bool) {
      guard position > start else { return }
      for id in lexicon.terminals(of: node) {
        if slipped {
          fuzzy.append(Edge(end: position, id: id, cost: cost, exact: false))
        } else {
          exact.append(Edge(end: position, id: id, cost: cost, exact: true))
        }
      }
      // The end of what is typed: the words these letters begin.
      guard position == count else { return }
      let under = lexicon.terminals(of: node).upperBound..<lexicon.words(under: node).upperBound
      guard !under.isEmpty else { return }
      let depth = position - start
      var best: [(id: Int, frequency: Double)] = []
      var lowest = -Double.infinity
      for id in under {
        let frequency = lexicon.log10Frequency(id)
        guard best.count < parameters.maxCompletions || frequency > lowest else { continue }
        best.append((id, frequency))
        if best.count > parameters.maxCompletions {
          best.sort { $0.frequency > $1.frequency }
          best.removeLast()
        }
        lowest = best.count == parameters.maxCompletions ? best.map(\.frequency).min() ?? lowest : -Double.infinity
      }
      for item in best {
        let missing = max(1, lexicon.key(ofID: item.id).count - depth)
        let total = cost + parameters.completion + parameters.completionLetter * Double(missing)
        if slipped {
          fuzzy.append(Edge(end: position, id: item.id, cost: total, exact: false))
        } else {
          exact.append(Edge(end: position, id: item.id, cost: total, exact: true))
        }
      }
    }

    /// Follows the typed letters down the trie; `slipped` is whether the one slip is spent.
    func walk(_ node: Int, _ position: Int, _ cost: Double, _ slipped: Bool) {
      emit(node, position, cost, slipped)
      let first = position == start ? parameters.firstLetterPenalty : 0
      if position < count {
        let typed = letters[position]
        if let child = lexicon.child(of: node, character: typed) { walk(child, position + 1, cost, slipped) }
        guard !slipped, parameters.allowsSlips else { return }
        // A neighbouring key.
        lexicon.forEachChild(of: node) { child, character in
          guard character != typed, geometry.areNeighbours(typed, character) else { return }
          walk(child, position + 1, cost + first + substitutionCost(typed, character, at: position, points), true)
        }
        // Two letters swapped.
        if position + 1 < count, letters[position + 1] != typed,
          let one = lexicon.child(of: node, character: letters[position + 1]),
          let two = lexicon.child(of: one, character: typed)
        {
          walk(two, position + 2, cost + first + parameters.transposition, true)
        }
        // A letter too many.
        if position > start {
          let doubled = letters[position - 1] == typed
          walk(node, position + 1, cost + (doubled ? parameters.extraDoubleLetter : parameters.extraLetter), true)
        }
      }
      guard !slipped, parameters.allowsSlips, position > start else { return }
      // A letter missed. Not before the first: that reads as the word before ending early.
      lexicon.forEachChild(of: node) { child, _ in
        walkExactly(child, position, cost + parameters.missedLetter)
      }
    }

    /// The rest of a word after its slip: only the typed letters.
    func walkExactly(_ node: Int, _ position: Int, _ cost: Double) {
      var node = node, position = position
      while true {
        emit(node, position, cost, true)
        guard position < count, let child = lexicon.child(of: node, character: letters[position]) else { return }
        node = child
        position += 1
      }
    }

    walk(TypingLexicon.root, start, 0, false)

    guard !fuzzy.isEmpty else { return exact }
    // A slip into a word that the letters also read exactly is no slip.
    var known = Set<Int>()
    for edge in exact { known.insert(edge.id << 8 | edge.end) }
    var kept: [Int: Edge] = [:]
    for edge in fuzzy {
      let key = edge.id << 8 | edge.end
      guard !known.contains(key) else { continue }
      if let other = kept[key], other.cost <= edge.cost { continue }
      kept[key] = edge
    }
    var ranked = kept.values.map { (edge: $0, score: lexicon.log10Frequency($0.id) - $0.cost) }
    ranked.sort { ($0.score, $1.edge.id) > ($1.score, $0.edge.id) }
    return exact + ranked.prefix(parameters.maxFuzzyEdges).map(\.edge)
  }

  /// What reading a typed letter as its neighbour costs. With the tap's place known, a tap
  /// near the border between the two keys costs less and one in the middle of its own more.
  private func substitutionCost(_ typed: UInt16, _ meant: UInt16, at index: Int, _ points: [CGPoint?]) -> Double {
    let base = parameters.adjacentSubstitution
    guard parameters.spatialWeight > 0, index < points.count, let point = points[index],
      let own = geometry.centre(typed), let other = geometry.centre(meant)
    else { return base }
    let sigma = parameters.spatialSigma * Double(geometry.pitch)
    func squared(_ centre: CGPoint) -> Double {
      let dx = Double(point.x - centre.x), dy = Double(point.y - centre.y)
      return dx * dx + dy * dy
    }
    // log10 of how much likelier the tap is for its own key than for the other, against
    // what that is for a tap in the middle of its own key.
    let ratio = (squared(other) - squared(own)) / (2 * sigma * sigma) / log(10)
    let pitch = Double(geometry.pitch)
    let typical = pitch * pitch / (2 * sigma * sigma) / log(10)
    let shift = parameters.spatialWeight * (ratio - 0.5 * typical)
    return max(0.3, base + shift)
  }
}
