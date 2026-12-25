import Foundation

/// The typing engines' benchmarks and unit tests, built with plain swiftc (no UIKit).
///
///     keyboard-typing <plugin dir> test
///     keyboard-typing <plugin dir> autocorrect <en|de|es|fr> [layout] <dev|test> [-v] [centerPoints=1] [name=value …]
///     keyboard-typing <plugin dir> tap-sentences <en|de|es|fr> [layout] <dev|test> [-v] [noise=0.35] [spatial=0] [name=value …]
///     keyboard-typing <plugin dir> swipe <en|de|es|fr> [layout] <dev|test> [-v] [name=value …]
///     keyboard-typing <plugin dir> swipe-sentences <en|de|es|fr> [layout] <dev|test> [-v] [name=value …]
///     keyboard-typing <plugin dir> swipe-real <en|de> [-v] [name=value …]
///     keyboard-typing <plugin dir> targets <en|de|es|fr> [layout] <dev|test> [name=value …]
///     keyboard-typing <plugin dir> pinyin <dev|test> [chat] [-v] [name=value …]
///     keyboard-typing <plugin dir> pinyin-typos <dev|test> [-v] [name=value …]
///     keyboard-typing <plugin dir> pinyin-taps <dev|test> [chat] [-v] [noise=0.25] [name=value …]
///     keyboard-typing <plugin dir> pinyin-swipe <dev|test> [-v] [name=value …]
///     keyboard-typing <plugin dir> pinyin-swipe-sentences <dev|test> [chat] [-v] [name=value …]
///     keyboard-typing <plugin dir> pinyin-targets <dev|test> [chat] [name=value …]
///     keyboard-typing <plugin dir> pinyin-try dev <letters> … [name=value …]
///
/// The pinyin commands are Simplified Chinese; `chat` runs them on the everyday sentences
/// rather than the treebank's. `layout` is qwerty, qwertz, qwertz_no_umlauts or azerty, the language's own when left out. `name=value` sets
/// one of the benchmarked engine's parameters; `-v` prints every failure.
@main
enum TypingMain {
  static func main() {
    let arguments = Array(CommandLine.arguments.dropFirst())
    guard arguments.count >= 2 else {
      print("usage: keyboard-typing <plugin dir> <test|autocorrect|tap-sentences|swipe|swipe-sentences|swipe-real|targets|pinyin|pinyin-typos|pinyin-taps|pinyin-swipe|pinyin-swipe-sentences|pinyin-targets|pinyin-try> …")
      exit(2)
    }
    let plugin = URL(fileURLWithPath: arguments[0])
    let rest = Array(arguments.dropFirst(2))
    let verbose = rest.contains("-v")
    var overrides: [String: Double] = [:]
    var positional: [String] = []
    for argument in rest where argument != "-v" {
      let parts = argument.split(separator: "=")
      if parts.count == 2, let value = Double(parts[1]) {
        overrides[String(parts[0])] = value
      } else {
        positional.append(argument)
      }
    }

    func environment(layoutAt index: Int?) -> BenchEnvironment {
      guard let language = positional.first.flatMap(TypingLanguage.init(rawValue:)), !language.composesReadings else {
        fatalError("Expected a language: en, de, es or fr")
      }
      let layout = index.flatMap { positional.indices.contains($0) ? KeyLayoutKind(rawValue: positional[$0]) : nil }
        ?? language.defaultLayout
      return BenchEnvironment(
        plugin: plugin, language: language, layout: layout, split: positional.last ?? "dev", overrides: overrides
      )
    }

    /// The Chinese benchmarks take only a split, and `chat` for the everyday sentences.
    func chinese() -> BenchEnvironment {
      guard let split = positional.first(where: { $0 == "dev" || $0 == "test" }) else { fatalError("Expected a split: dev or test") }
      return BenchEnvironment(plugin: plugin, language: .chinese, layout: .qwerty, split: split, overrides: overrides)
    }
    let chat = positional.contains("chat")

    switch arguments[1] {
    case "pinyin":
      PinyinBench.run(chinese(), chat: chat, verbose: verbose)
    case "pinyin-typos":
      PinyinTyposBench.run(chinese(), verbose: verbose)
    case "pinyin-taps":
      PinyinTapsBench.run(chinese(), chat: chat, verbose: verbose)
    case "pinyin-swipe":
      PinyinSwipeBench.run(chinese(), verbose: verbose)
    case "pinyin-swipe-sentences":
      PinyinSwipeSentencesBench.run(chinese(), chat: chat, verbose: verbose)
    case "pinyin-try":
      // What the given letters come out as: `pinyin-try dev nihao wojintianhenmang`.
      let data = PinyinBenchData(chinese(), chat: false)
      let decoder = data.decoder()
      for letters in positional where letters != "dev" && letters != "test" {
        let candidates = decoder.decode(letters: Array(letters.utf16), previousID: TypingLexicon.sentenceStart).candidates
        print(letters, "→", candidates.prefix(10).map(\.text).joined(separator: " "))
      }
    case "pinyin-targets":
      PinyinTargetsBench.run(chinese(), chat: chat)
    case "test":
      exit(TypingTests.run(plugin: plugin) ? 0 : 1)
    case "autocorrect":
      AutocorrectBench.run(environment(layoutAt: 1), verbose: verbose)
    case "tap-sentences":
      TapSentencesBench.run(environment(layoutAt: 1), verbose: verbose)
    case "swipe":
      SwipeBench.run(environment(layoutAt: 1), verbose: verbose)
    case "swipe-sentences":
      SwipeSentencesBench.run(environment(layoutAt: 1), verbose: verbose)
    case "swipe-real":
      SwipeRealBench.run(environment(layoutAt: nil), verbose: verbose)
    case "targets":
      TargetsBench.run(environment(layoutAt: 1), verbose: verbose)
    default:
      print("Unknown command \(arguments[1])")
      exit(2)
    }
  }
}
