import Foundation

/// What one dictation sends: the snapshot it started with, its job id, the tone and translation
/// target the user picked in the keyboard, and the session cookie (or the user's own OpenAI key)
/// read from the shared Keychain item.
struct DirectRequestContext: Equatable {
  let config: DirectDictationConfig
  let jobId: String
  /// "default" | "formal" | "casual" | "very_casual" | "excited"
  let tone: String
  /// The Cookie header value, verbatim; empty for an OpenAI take.
  let cookie: String
  /// A language registry code ("es", "zh-TW"); nil when translation is off.
  let translationTarget: String?
  /// The target's English label, which the prompt names.
  let translationLabel: String?
  /// The take is a spoken instruction for the voice assistant: transcribed as spoken, with no
  /// cleanup, since the assistant reads it and nothing of it is typed.
  var isAssistantInstruction = false
  /// Active custom style rule captured at take start, if any.
  var styleRule: DirectStyleRule? = nil
  /// The user's OpenAI key, set only for an OpenAI take. Never written to a record or upload body.
  var providerKey: String? = nil

  var effectiveLanguage: String? {
    if let styleRule {
      return styleRule.resolvedSttLanguage(fallback: config.language)
    }
    return config.language
  }

  var effectiveCleanupLanguage: String? {
    if let styleRule {
      return styleRule.resolvedCleanupLanguage(fallback: config.cleanup.language)
    }
    return config.cleanup.language
  }

  var skipsCleanup: Bool { styleRule?.mode == "raw" }

  var effectiveCustomStyle: String? {
    styleRule?.normalizedCustomStyle
  }
}

enum DirectRequestError: Error, Equatable {
  /// The snapshot has no OpenWhispr server: a Local or OpenAI take.
  case notCloud
  /// An OpenAI snapshot without cleanup was asked for a cleanup request.
  case cleanupOff
  case missingProviderCredential
}

enum TranscribeOutcome: Equatable {
  case success(text: String, originalText: String?, cleanupApplied: Bool?)
  /// 422 NO_SPEECH_DETECTED, or a 200 with empty text.
  case noSpeech
  /// 401
  case unauthorized
  /// 403, 426
  case policyBlocked
  /// 429
  case limitReached
  /// OpenAI turned the key down, has no such model for it, or its credit is used up: only the
  /// user can fix that.
  case providerRefused
  /// 408, 5xx, OpenAI's rate limit, and status 0 for a transport error.
  case retryable
  /// Any other status.
  case rejected
}

enum TranslationOutcome: Equatable {
  case translated(String)
  /// Only differs from the input in whitespace: already in the target language, as the app and
  /// desktop read it, so nothing is reported.
  case unchanged
  /// A refusal, a transport error, or an empty or unreadable answer.
  case failed
}

/// The requests a direct dictation makes, in the shape the app sends them today
/// (`src/services/transcription/TranscriptionService.ts`), and how their answers are read.
enum DirectDictationRequests {
  static let transcribeTimeout: TimeInterval = 60
  static let reasonTimeout: TimeInterval = 12
  static let cleanupTimeoutMs = "12000"
  /// The server sizes its model fallback budget from it, as for the app's own `/api/reason` calls.
  static let reasonClientTimeoutMs = String(Int(reasonTimeout * 1000))

  /// Ordered multipart text fields, as the spec's "The request" lists them.
  static func transcribeFields(_ context: DirectRequestContext) -> [(name: String, value: String)] {
    let config = context.config
    if let model = config.openAIModel {
      var fields = [("model", model)]
      if let language = context.effectiveLanguage, language != "auto" { fields.append(("language", language)) }
      if !config.dictionary.prompt.isEmpty { fields.append(("prompt", config.dictionary.prompt)) }
      return fields
    }
    var fields: [(name: String, value: String)] = [
      ("clientType", "mobile"),
      ("requestContext", "keyboard"),
      ("purpose", "dictation"),
      ("jobId", context.jobId),
      ("clientTranscriptionId", context.jobId),
    ]
    if let language = context.effectiveLanguage { fields.append(("language", language)) }
    if !config.dictionary.prompt.isEmpty { fields.append(("prompt", config.dictionary.prompt)) }
    let usesCustomStyleReason =
      config.cleanup.toneApplies
      && context.effectiveCustomStyle != nil
      && config.cleanup.customStyleTemplate != nil
    guard config.cleanup.enabled, !context.isAssistantInstruction, !context.skipsCleanup,
      !usesCustomStyleReason
    else { return fields }

    fields.append(("cleanup", "full"))
    fields.append(("cleanupEnabled", "1"))
    fields.append(("cleanupTimeoutMs", cleanupTimeoutMs))
    // Pass spoken language only; omit cleanupLocale (UI locale) so the API uses the default English base prompt.
    if let language = context.effectiveCleanupLanguage {
      fields.append(("cleanupLanguage", language))
    }
    if !config.dictionary.personal.isEmpty {
      fields.append(("customDictionary", jsonArray(config.dictionary.personal)))
    }
    if !config.dictionary.shared.isEmpty {
      fields.append(("sharedDictionary", jsonArray(config.dictionary.shared)))
    }
    if let tone = appliedTone(context) { fields.append(("tone", tone)) }
    return fields
  }

  /// Writes preamble + fields + the audio file + closing boundary to `bodyURL` without
  /// loading the audio into memory, and returns a POST request with no body for
  /// `URLSession.uploadTask(with:fromFile:)`.
  static func makeTranscribeRequest(
    _ context: DirectRequestContext, audioURL: URL, bodyURL: URL, boundary: String
  ) throws -> URLRequest {
    // Before the body is written: nothing of a Local take is ever prepared for sending.
    let requestBase: URLRequest
    if context.config.isOpenAI {
      requestBase = try openAIRequest(context, path: "audio/transcriptions", timeout: transcribeTimeout)
    } else {
      requestBase = baseRequest(context, base: try cloudBaseURL(context), path: "api/transcribe", timeout: transcribeTimeout)
    }
    let audio = try FileHandle(forReadingFrom: audioURL)
    defer { try? audio.close() }
    FileManager.default.createFile(atPath: bodyURL.path, contents: nil)
    let body = try FileHandle(forWritingTo: bodyURL)
    defer { try? body.close() }
    try body.truncate(atOffset: 0)

    for field in transcribeFields(context) {
      try body.write(contentsOf: Data(
        "--\(boundary)\r\nContent-Disposition: form-data; name=\"\(field.name)\"\r\n\r\n\(field.value)\r\n".utf8
      ))
    }
    try body.write(contentsOf: Data(
      "--\(boundary)\r\nContent-Disposition: form-data; name=\"file\"; filename=\"\(context.jobId).m4a\"\r\nContent-Type: audio/mp4\r\n\r\n".utf8
    ))
    while let chunk = try audio.read(upToCount: 64 * 1024), !chunk.isEmpty {
      try body.write(contentsOf: chunk)
    }
    try body.write(contentsOf: Data("\r\n--\(boundary)--\r\n".utf8))

    // The server's parser takes everything after `boundary=`, so it goes last and unquoted.
    var request = requestBase
    request.setValue("multipart/form-data; boundary=\(boundary)", forHTTPHeaderField: "Content-Type")
    return request
  }

  /// The cleanup pass the app runs when the fused request comes back without one.
  static func makeReasonRequest(_ context: DirectRequestContext, rawText: String) throws -> URLRequest {
    if context.config.isOpenAI {
      guard let cleanup = context.config.openAICleanup else { throw DirectRequestError.cleanupOff }
      var request = try openAIRequest(context, path: "chat/completions", timeout: reasonTimeout)
      request.setValue("application/json", forHTTPHeaderField: "Content-Type")
      let instructions = cleanup.instructions(tone: context.tone, styleRule: context.styleRule)
      var payload: [String: Any] = [
        "model": cleanup.model,
        "messages": [
          ["role": "system", "content": instructions],
          ["role": "user", "content": DirectAppleCleanup.buildUserPrompt(rawText)],
        ],
      ]
      if let temperature = cleanup.temperature { payload["temperature"] = temperature }
      request.httpBody = try JSONSerialization.data(withJSONObject: payload, options: [.withoutEscapingSlashes])
      return request
    }
    let base = try cloudBaseURL(context)
    let config = context.config
    var payload: [String: Any] = [
      "text": rawText,
      "promptMode": "cleanup",
      "purpose": "cleanup",
      "clientType": "mobile",
    ]
    if !config.dictionary.personal.isEmpty { payload["customDictionary"] = config.dictionary.personal }
    if !config.dictionary.shared.isEmpty { payload["sharedDictionary"] = config.dictionary.shared }
    // Pass spoken language only; omit locale (UI locale) so the API uses the default English base prompt.
    if let language = context.effectiveCleanupLanguage {
      payload["language"] = language
    }
    if config.cleanup.toneApplies, let customStyle = context.effectiveCustomStyle,
      let template = config.cleanup.customStyleTemplate, !template.isEmpty
    {
      payload["customPrompt"] = "\(template)\n\n\(DirectStyleRule.formatCleanupBlock(customStyle))"
    } else if let tone = appliedTone(context) {
      payload["tone"] = tone
    }

    var request = baseRequest(context, base: base, path: "api/reason", timeout: reasonTimeout)
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.setValue(cleanupTimeoutMs, forHTTPHeaderField: "x-openwhispr-cleanup-timeout-ms")
    request.httpBody = try JSONSerialization.data(withJSONObject: payload, options: [.withoutEscapingSlashes])
    return request
  }

  /// Translates the final text, as the app's `translateTranscript` does on OpenWhispr Cloud. nil
  /// unless the snapshot allows it, a target and label are set, the prompt is non-empty, and the
  /// dictation language isn't already the target's. Throws for a Local snapshot, whatever its
  /// `translation` says: a Local take never reaches the network.
  static func makeTranslateRequest(_ context: DirectRequestContext, text: String) throws -> URLRequest? {
    let base = try cloudBaseURL(context)
    let translation = context.config.translation
    let sourceLanguage = context.effectiveCleanupLanguage ?? context.effectiveLanguage
    guard translation.enabled, !translation.prompt.isEmpty,
      let target = context.translationTarget, let label = context.translationLabel,
      !isSameLanguage(sourceLanguage, target)
    else { return nil }
    let payload: [String: Any] = [
      "text": text,
      "systemPrompt": translation.prompt.replacingOccurrences(of: "{{targetLanguage}}", with: label),
      "purpose": "translation",
      "clientType": "mobile",
    ]
    var request = baseRequest(context, base: base, path: "api/reason", timeout: reasonTimeout)
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.setValue(reasonClientTimeoutMs, forHTTPHeaderField: "x-openwhispr-client-timeout-ms")
    request.httpBody = try JSONSerialization.data(withJSONObject: payload, options: [.withoutEscapingSlashes])
    return request
  }

  static func parseTranscribe(status: Int, body: Data, isOpenAI: Bool = false) -> TranscribeOutcome {
    if isOpenAI {
      switch status {
      case 401, 402, 403, 404: return .providerRefused
      case 429: return isOpenAIRetryable(status: status, body: body) ? .retryable : .providerRefused
      default: break
      }
    }
    switch status {
    case 200..<300:
      guard let object = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any] else {
        return .retryable
      }
      let original = firstText(object, ["originalText", "original_text", "rawText", "raw_text", "rawTranscript", "raw_transcript"])
      guard let rawText = firstText(object, ["text", "cleanedText", "cleaned_text", "transcript"]) ?? original else {
        return .noSpeech
      }
      let text = isOpenAI ? rawText.trimmingCharacters(in: .whitespacesAndNewlines) : rawText
      let applied = (object["cleanupApplied"] ?? object["cleanup_applied"]) as? Bool
      return .success(text: text, originalText: original, cleanupApplied: applied)
    case 422:
      let code = ((try? JSONSerialization.jsonObject(with: body)) as? [String: Any])?["code"] as? String
      return code == "NO_SPEECH_DETECTED" ? .noSpeech : .rejected
    case 401:
      return .unauthorized
    case 403, 426:
      return .policyBlocked
    case 429:
      return .limitReached
    default:
      return isTransient(status) ? .retryable : .rejected
    }
  }

  /// Worth asking again: no answer, a timeout, a rate limit or a server failure.
  static func isTransient(_ status: Int) -> Bool {
    status == 0 || status == 408 || status == 429 || (500..<600).contains(status)
  }

  /// OpenAI answers 429 both to a rate limit and to an account out of credit, told apart by the
  /// error's `code` and `type`.
  static func isOpenAIRetryable(status: Int, body: Data) -> Bool {
    guard status == 429, let object = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any],
      let error = object["error"] as? [String: Any]
    else { return isTransient(status) }
    let billingErrors = ["insufficient_quota", "billing_hard_limit_reached"]
    return !["code", "type"].contains {
      guard let value = error[$0] as? String else { return false }
      return billingErrors.contains(value)
    }
  }

  /// The cleaned text from a 200 `/api/reason` or OpenAI `/v1/chat/completions` answer, else nil.
  static func parseReason(status: Int, body: Data, isOpenAI: Bool = false) -> String? {
    guard (200..<300).contains(status),
      let object = (try? JSONSerialization.jsonObject(with: body)) as? [String: Any]
    else { return nil }
    if isOpenAI {
      // A reply cut off at the token limit would lose the end of the dictation.
      guard let choice = (object["choices"] as? [[String: Any]])?.first,
        choice["finish_reason"] as? String != "length",
        let message = choice["message"] as? [String: Any],
        let rawContent = firstText(message, ["content"])
      else { return nil }
      let cleaned = DirectAppleCleanup.stripThinkingTags(rawContent)
      return cleaned.isEmpty ? nil : cleaned
    }
    return firstText(object, ["text"])
  }

  /// Reads a translate answer; anything but `.translated` types the untranslated text.
  static func parseTranslation(status: Int, body: Data, input: String) -> TranslationOutcome {
    guard let text = parseReason(status: status, body: body) else { return .failed }
    return collapse(text) == collapse(input) ? .unchanged : .translated(text)
  }

  private static func collapse(_ text: String) -> String {
    text.split(whereSeparator: { $0.isWhitespace }).joined(separator: " ")
  }

  // Only an exact match skips, as the app's shouldTranslate and desktop. The dictation language has
  // no region ("en"), so a regional target (en-GB, zh-TW) still runs; an unchanged reply is typed as
  // is. No language, or "auto", may be any.
  static func isSameLanguage(_ source: String?, _ target: String) -> Bool {
    guard let source, source != "auto" else { return false }
    return source == target
  }

  static func cloudBaseURL(_ context: DirectRequestContext) throws -> URL {
    guard case let .cloud(apiBaseURL) = context.config.engine else { throw DirectRequestError.notCloud }
    return apiBaseURL
  }

  private static func openAIRequest(_ context: DirectRequestContext, path: String, timeout: TimeInterval) throws -> URLRequest {
    guard let key = context.providerKey, !key.isEmpty else { throw DirectRequestError.missingProviderCredential }
    // Pinned here, never read from the snapshot, so the key can't be sent anywhere else.
    var request = URLRequest(url: URL(string: "https://api.openai.com/v1/\(path)")!, timeoutInterval: timeout)
    request.httpMethod = "POST"
    request.httpShouldHandleCookies = false
    request.setValue("Bearer \(key)", forHTTPHeaderField: "Authorization")
    return request
  }

  static func baseRequest(_ context: DirectRequestContext, base: URL, path: String, timeout: TimeInterval) -> URLRequest {
    var request = URLRequest(url: base.appendingPathComponent(path), timeoutInterval: timeout)
    request.httpMethod = "POST"
    request.httpShouldHandleCookies = false
    request.setValue(context.cookie, forHTTPHeaderField: "Cookie")
    request.setValue("mobile", forHTTPHeaderField: "x-openwhispr-platform")
    request.setValue("1", forHTTPHeaderField: "x-openwhispr-policy-version")
    if let version = context.config.appVersion {
      request.setValue(version, forHTTPHeaderField: "x-openwhispr-version")
    }
    return request
  }

  private static func appliedTone(_ context: DirectRequestContext) -> String? {
    guard context.config.cleanup.toneApplies, !context.skipsCleanup, context.effectiveCustomStyle == nil else {
      return nil
    }
    if let rule = context.styleRule {
      guard rule.mode == "preset", let ruleTone = rule.tone, !ruleTone.isEmpty, ruleTone != "default" else {
        return nil
      }
      return ruleTone
    }
    guard !context.tone.isEmpty, context.tone != "default" else { return nil }
    return context.tone
  }

  private static func firstText(_ object: [String: Any], _ keys: [String]) -> String? {
    for key in keys {
      if let value = object[key] as? String, !value.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty {
        return value
      }
    }
    return nil
  }

  private static func jsonArray(_ words: [String]) -> String {
    guard let data = try? JSONSerialization.data(withJSONObject: words, options: [.withoutEscapingSlashes]) else {
      return "[]"
    }
    return String(decoding: data, as: UTF8.self)
  }
}
