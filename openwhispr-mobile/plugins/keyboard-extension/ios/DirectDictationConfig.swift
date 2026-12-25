import Foundation

/// The app's snapshot of what a direct dictation needs, read from the App Group key
/// `keyboard_direct_config` (written by `src/lib/keyboardDirectSync.ts`). A snapshot this
/// build can't trust decodes to nil, and the keyboard keeps today's handoff.
struct DirectDictationConfig: Equatable {
  static let supportedVersion = 2

  /// Where the take is transcribed. Only `.cloud` carries a server: a Local snapshot has no
  /// URL to send anything to.
  enum Engine: Equatable {
    case cloud(apiBaseURL: URL)
    case openAI(model: String, cleanupModel: String?, cleanupPrompts: [String: String])
    case local(model: DirectLocalModel, languageHint: String?)
  }

  struct Cleanup: Equatable {
    let enabled: Bool
    let language: String?
    let toneApplies: Bool
    /// Default cleanup template (with `{{agentName}}` filled), used when a custom style rule runs
    /// `/api/reason` directly from the keyboard.
    var customStyleTemplate: String? = nil
  }

  /// On-device Apple Intelligence cleanup instructions computed by the app. When `required` is
  /// true (custom prompt or Cloud speech + On-Device cleanup), the keyboard only takes direct
  /// dictations when Apple Intelligence is available on this device; when false (Local Mode
  /// default prompt), the keyboard still runs and falls back to raw text if unavailable.
  struct AppleCleanup: Equatable {
    let instructions: String
    let required: Bool
    /// True when `instructions` comes from a user's custom cleanup prompt (may intentionally expand).
    var customPrompt = false
    /// Tone id ("formal", "casual", ...) to its prompt sentence (including priority instruction).
    var tones: [String: String] = [:]
  }

  struct Dictionary: Equatable {
    let personal: [String]
    let shared: [String]
    let prompt: String
  }

  struct Snippet: Equatable {
    let trigger: String
    let replacement: String
  }

  /// `prompt` carries `{{targetLanguage}}`. Off for snapshots written before translation.
  struct Translation: Equatable {
    let enabled: Bool
    let prompt: String
  }

  /// The parts of the voice assistant's system prompt that don't depend on the field
  /// (`composerPromptParts` in the app). Present only when the keyboard may run the assistant
  /// itself: a Cloud snapshot whose assistant runs on OpenWhispr Cloud.
  struct Assistant: Equatable {
    let promptPrefix: String
    /// Selection-editing prefix without scratch-composition brevity rules; nil on older snapshots.
    var rewritePromptPrefix: String? = nil
    let promptSuffix: String
    /// Tone id ("formal", "casual", ...) to its prompt sentence.
    let tones: [String: String]
    /// Tone id to its selection-rewrite sentence; empty on older snapshots (falls back to `tones`).
    var rewriteTones: [String: String] = [:]
  }

  let userId: String
  let engine: Engine
  let appVersion: String?
  let language: String?
  let cleanup: Cleanup
  /// Non-nil when the keyboard may run Apple Intelligence cleanup on device.
  var appleCleanup: AppleCleanup? = nil
  let dictionary: Dictionary
  let snippets: [Snippet]
  let translation: Translation
  /// nil for snapshots written before the keyboard could run the assistant, and whenever the app
  /// keeps the assistant for itself.
  var assistant: Assistant? = nil
  /// The user chose to dictate here while other audio plays: the take pauses it, and the
  /// keyboard asks iOS to resume it afterwards. False keeps the handoff, which mixes with it.
  var pausesOtherAudio = false

  var isOpenAI: Bool { if case .openAI = engine { return true }; return false }
  var openAIHasCleanup: Bool {
    if case let .openAI(_, model, _) = engine { return model != nil }
    return false
  }

  /// nil unless the JSON parses, `version == 2`, `enabled == true` and `userId` is non-empty.
  /// A Cloud snapshot also needs `apiBaseUrl` to be https (or http on localhost / 127.0.0.1);
  /// a Local one needs a known `local.model` and no URL.
  static func decode(_ json: String?) -> DirectDictationConfig? {
    guard let data = json?.data(using: .utf8),
      let raw = try? JSONDecoder().decode(Raw.self, from: data),
      raw.version == supportedVersion,
      raw.enabled == true,
      let userId = raw.userId, !userId.isEmpty,
      let engine = decodeEngine(raw)
    else { return nil }

    return DirectDictationConfig(
      userId: userId,
      engine: engine,
      appVersion: raw.appVersion,
      language: nonEmpty(raw.language),
      cleanup: Cleanup(
        enabled: raw.cleanup?.enabled ?? false,
        language: nonEmpty(raw.cleanup?.language),
        toneApplies: raw.cleanup?.toneApplies ?? false,
        customStyleTemplate: nonEmpty(raw.cleanup?.customStyleTemplate)
      ),
      appleCleanup: decodeAppleCleanup(raw),
      dictionary: Dictionary(
        personal: raw.dictionary?.personal ?? [],
        shared: raw.dictionary?.shared ?? [],
        prompt: raw.dictionary?.prompt ?? ""
      ),
      snippets: (raw.snippets ?? []).map { Snippet(trigger: $0.trigger, replacement: $0.replacement) },
      translation: Translation(
        enabled: raw.translation?.enabled ?? false,
        prompt: raw.translation?.prompt ?? ""
      ),
      assistant: decodeAssistant(raw, engine: engine),
      pausesOtherAudio: raw.pauseOtherAudio ?? false
    )
  }

  private static func decodeAppleCleanup(_ raw: Raw) -> AppleCleanup? {
    guard let rawApple = raw.appleCleanup, let instructions = nonEmpty(rawApple.instructions) else {
      return nil
    }
    let tones = (rawApple.tones ?? [:]).filter { !$0.value.isEmpty }
    return AppleCleanup(
      instructions: instructions,
      required: rawApple.required ?? false,
      customPrompt: rawApple.customPrompt ?? false,
      tones: tones
    )
  }

  // Only a Cloud snapshot has a server to ask; a Local one never carries the assistant.
  private static func decodeAssistant(_ raw: Raw, engine: Engine) -> Assistant? {
    guard case .cloud = engine, let prompt = raw.assistant?.prompt, let prefix = nonEmpty(prompt.prefix) else {
      return nil
    }
    return Assistant(
      promptPrefix: prefix,
      rewritePromptPrefix: nonEmpty(prompt.rewritePrefix),
      promptSuffix: prompt.suffix ?? "",
      tones: prompt.tones ?? [:],
      rewriteTones: (prompt.rewriteTones ?? [:]).filter { !$0.value.isEmpty }
    )
  }

  // A missing `engine` is not read as Cloud: version 2 always writes it, so its absence means
  // a snapshot this build doesn't understand.
  private static func decodeEngine(_ raw: Raw) -> Engine? {
    switch raw.engine {
    case "cloud":
      guard let base = raw.apiBaseUrl.flatMap(URL.init(string:)), isTrustedHost(base) else { return nil }
      return .cloud(apiBaseURL: base)
    case "openai":
      guard let spec = raw.openAI, let model = nonEmpty(spec.model) else { return nil }
      let cleanupModel = nonEmpty(spec.cleanupModel)
      let prompts = spec.cleanupPrompts ?? [:]
      guard cleanupModel == nil || nonEmpty(prompts["default"]) != nil else { return nil }
      return .openAI(model: model, cleanupModel: cleanupModel, cleanupPrompts: prompts)
    case "local":
      guard let model = raw.local?.model.flatMap(DirectLocalModel.init(rawValue:)) else { return nil }
      return .local(model: model, languageHint: nonEmpty(raw.local?.languageHint))
    default:
      return nil
    }
  }

  // The session cookie goes to this host, so only TLS, or plain http on this device for
  // development against a local API.
  private static func isTrustedHost(_ url: URL) -> Bool {
    switch url.scheme?.lowercased() {
    case "https": return url.host?.isEmpty == false
    case "http": return url.host == "localhost" || url.host == "127.0.0.1"
    default: return false
    }
  }

  private static func nonEmpty(_ value: String?) -> String? {
    guard let value, !value.isEmpty else { return nil }
    return value
  }

  private struct Raw: Decodable {
    struct RawCleanup: Decodable {
      let enabled: Bool?
      let language: String?
      let toneApplies: Bool?
      let customStyleTemplate: String?
    }

    struct RawAppleCleanup: Decodable {
      let instructions: String?
      let required: Bool?
      let customPrompt: Bool?
      let tones: [String: String]?
    }

    struct RawDictionary: Decodable {
      let personal: [String]?
      let shared: [String]?
      let prompt: String?
    }

    struct RawLocal: Decodable {
      let model: String?
      let languageHint: String?
    }

    struct RawSnippet: Decodable {
      let trigger: String
      let replacement: String
    }

    struct RawTranslation: Decodable {
      let enabled: Bool?
      let prompt: String?
    }

    struct RawAssistant: Decodable {
      struct RawPrompt: Decodable {
        let prefix: String?
        let rewritePrefix: String?
        let suffix: String?
        let tones: [String: String]?
        let rewriteTones: [String: String]?
      }

      let prompt: RawPrompt?
    }

    let version: Int?
    let enabled: Bool?
    let engine: String?
    struct RawOpenAI: Decodable {
      let model: String?
      let cleanupModel: String?
      let cleanupPrompts: [String: String]?
    }
    let openAI: RawOpenAI?
    let local: RawLocal?
    let userId: String?
    let apiBaseUrl: String?
    let appVersion: String?
    let language: String?
    let cleanup: RawCleanup?
    let appleCleanup: RawAppleCleanup?
    let dictionary: RawDictionary?
    let snippets: [RawSnippet]?
    let translation: RawTranslation?
    let assistant: RawAssistant?
    let pauseOtherAudio: Bool?
  }
}

/// Active custom style rule captured at take start for direct in-keyboard dictation.
struct DirectStyleRule: Codable, Equatable {
  let id: String
  /// "default" | "preset" | "custom" | "raw"
  let mode: String
  var tone: String? = nil
  var customStyle: String? = nil
  var language: String? = nil
  /// "off" disables translation; a language code overrides the translation target.
  var translationTarget: String? = nil
  var translationLabel: String? = nil

  var normalizedLanguageOverride: String? {
    guard let raw = language?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty else {
      return nil
    }
    return raw
  }

  var normalizedCustomStyle: String? {
    guard mode == "custom",
      let raw = customStyle?.trimmingCharacters(in: .whitespacesAndNewlines), !raw.isEmpty
    else { return nil }
    return raw
  }

  /// Base ISO-639-1 code for STT engines (strips regional subtags like "en-US" → "en").
  func resolvedSttLanguage(fallback: String?) -> String? {
    guard let override = normalizedLanguageOverride else { return fallback }
    if override.lowercased() == "auto" { return nil }
    let first = override.split(whereSeparator: { $0 == "-" || $0 == "_" }).first
    return first.map { String($0).lowercased() }
  }

  /// Full language code for cleanup & translation (preserves regional subtags like "en-GB").
  func resolvedCleanupLanguage(fallback: String?) -> String? {
    guard let override = normalizedLanguageOverride else { return fallback }
    return override.lowercased() == "auto" ? nil : override
  }

  // Mirrors `src/lib/keyboardStyleRules.ts` and desktop `src/config/prompts/toneStyle.ts`.
  static let priorityInstruction =
    "This style overrides any instruction to keep the speaker's tone, voice, style, wording, formality or form of address, and sets formatting, capitalization and punctuation; names, acronyms and dictionary terms keep their exact spelling and capitalization. It never changes meaning or intent, and keeps each \"you\" form (such as du/Sie) as spoken unless this style asks for another. Every other cleanup rule still applies."

  static let keepAddressInstruction =
    "Keep each \"you\" form already in the text (such as du/Sie) as it is unless the instruction or this style asks for another; a style that asks for one overrides any instruction to keep it."

  static func formatInstruction(_ instruction: String) -> String {
    let trimmed = instruction.trimmingCharacters(in: .whitespacesAndNewlines)
    let sentence = endsWithSentencePunctuation(trimmed) ? trimmed : "\(trimmed)."
    return "Apply this style: \(sentence) Restyle only; do not add or remove information."
  }

  static func formatCleanupBlock(_ instruction: String) -> String {
    "\(formatInstruction(instruction)) \(priorityInstruction)"
  }

  static func formatComposerSentence(_ instruction: String, isRewrite: Bool) -> String {
    let base = formatInstruction(instruction)
    if isRewrite {
      return "\(base) Apply this style to the full rewritten text without shortening or omitting any content. \(keepAddressInstruction)"
    }
    return "\(base) In this composition context, the style governs voice, formatting, and wording only — structural additions required by the instructions above (greetings, sign-offs, placeholders) still apply. \(keepAddressInstruction)"
  }

  private static func endsWithSentencePunctuation(_ text: String) -> Bool {
    guard let last = text.trimmingCharacters(in: CharacterSet(charactersIn: "\"'\u{201D}\u{2019}\u{00BB})]")).last else {
      return false
    }
    return ".!?\u{3002}\u{FF01}\u{FF1F}\u{061F}\u{0964}\u{2026}:;".contains(last)
  }
}
