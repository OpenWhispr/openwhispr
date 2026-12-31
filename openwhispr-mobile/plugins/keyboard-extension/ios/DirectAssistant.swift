import Foundation

/// What the field held when the assistant was asked: the selection it rewrites and, when the
/// user shares context, the text around the cursor.
struct DirectAssistantField: Equatable {
  var selectedText: String?
  var contextBefore: String?
  var contextAfter: String?

  static let empty = DirectAssistantField()
}

struct DirectAssistantMessage: Equatable {
  /// "user" | "assistant"
  let role: String
  let content: String

  static func user(_ content: String) -> DirectAssistantMessage { .init(role: "user", content: content) }
  static func assistant(_ content: String) -> DirectAssistantMessage { .init(role: "assistant", content: content) }
}

/// The selected page survives controller replacement with the rest of the card.
/// The user's calendar as the app last read it, from `keyboard_assistant_context`
/// (`KeyboardAssistantContext` in `src/lib/keyboardDirectSync.ts`). Absent while the app doesn't
/// let the assistant read the calendar.
struct DirectAssistantContext: Decodable, Equatable {
  struct Event: Decodable, Equatable {
    let line: String
    let endMs: Int64
  }

  let userId: String
  /// The rules for using what follows, as the app's own requests state them.
  let heading: String
  /// The app's patterns for an instruction about the user's own time, and for a question it
  /// puts to someone else, which gets no calendar.
  let cue: String
  let skipCue: String
  /// The zone the lines' times are written in.
  let utcOffsetMinutes: Int
  let events: [Event]
  /// The last day covered in full, as the lines write a day ("Tue, Dec 29").
  let until: String
  let atMs: Int64

  /// All of it or none: a calendar missing its rules or its time is never sent.
  static func decode(_ json: String?) -> DirectAssistantContext? {
    guard let data = json?.data(using: .utf8) else { return nil }
    return try? JSONDecoder().decode(DirectAssistantContext.self, from: data)
  }
}

struct DirectAssistantResult: Equatable {
  let sessionId: String
  let versions: [String]
  let activeIndex: Int

  static let restoreWindowMs: Int64 = 10 * 60 * 1000
}

enum DirectAssistantOutcome: Equatable {
  case text(String)
  /// 401
  case unauthorized
  /// 403, 426
  case policyBlocked
  /// 429
  case limitReached
  /// The model stopped at its output limit (`length` / `max_tokens`).
  case truncated
  /// A transport error (status 0), or a stream that ended in an error line or without its done
  /// marker: the app retries those once.
  case retryable
  /// Any other status, or a finished stream with no text.
  case rejected
}

/// The voice assistant's request as the app sends it (`src/services/agent/AgentStreamClient.ts`,
/// `AgentComposerService.ts`, `composerPrompt.ts`), for a keyboard that runs it without the app.
enum DirectAssistantRequests {
  /// One budget for the whole answer, as the app's.
  static let streamTimeout: TimeInterval = 55
  /// The last messages sent with a request; the session keeps them all.
  static let maxWindowTurns = 8
  static let maxVersions = 5
  static let sessionTTLMs: Int64 = 15 * 60 * 1000
  static let regenerateInstruction = "Write a different version of the same request."

  static func followUpInstruction(_ instruction: String) -> String {
    "Revise your latest version: \(instruction)"
  }

  /// Formats the initial user turn for a selection rewrite, matching `buildRewriteUserMessage`.
  static func rewriteUserMessage(_ instruction: String, selectedText: String) -> String {
    let selection = trimmed(selectedText)
    guard !selection.isEmpty else { return instruction }
    let tag = selectedTextFenceTag(selection)
    return "Instruction: \(instruction)\n\n<\(tag)>\n\(selection)\n</\(tag)>"
  }

  /// A calendar the app read longer ago than this is left out: it may have changed since.
  static let contextMaxAgeMs: Int64 = 24 * 60 * 60 * 1000

  /// The USER CONTEXT block for an instruction about the user's own time, as the app attaches
  /// it (`lookupComposerContext`): nil for a rewrite, for an instruction that asks about nothing
  /// of theirs or puts its question to someone else, and for a calendar that is another
  /// account's, too old to trust, or written in another time zone than the phone is in now.
  /// Meetings that have ended since the app read them are dropped.
  static func userContext(
    _ context: DirectAssistantContext?, userId: String, instruction: String, field: DirectAssistantField,
    nowMs: Int64, timeZone: TimeZone = .current
  ) -> String? {
    let date = Date(timeIntervalSince1970: TimeInterval(nowMs) / 1000)
    guard let context, context.userId == userId, trimmed(field.selectedText).isEmpty,
      nowMs - context.atMs <= contextMaxAgeMs,
      timeZone.secondsFromGMT(for: date) == context.utcOffsetMinutes * 60,
      matches(context.cue, instruction), !matches(context.skipCue, instruction)
    else { return nil }
    let lines = context.events.filter { $0.endMs > nowMs }.map(\.line)
    let formatter = DateFormatter()
    formatter.locale = Locale(identifier: "en_US_POSIX")
    formatter.timeZone = timeZone
    formatter.dateFormat = "EEEE, MMMM d, yyyy 'at' h:mm a"
    let now = formatter.string(from: date)
    let calendar = lines.isEmpty ? "No meetings listed." : lines.joined(separator: "\n")
    return [
      context.heading,
      "NOW:\n\(now)",
      "CALENDAR (through \(context.until)):\n<calendar>\n\(calendar)\n</calendar>",
    ].joined(separator: "\n\n")
  }

  // The app's pattern, written for JavaScript; one that doesn't compile here matches nothing.
  // The two agree on unaccented text. Here a word may hold accented letters, so "Ask José when…"
  // counts as a question put to José, which the app's pattern misses.
  private static func matches(_ pattern: String, _ text: String) -> Bool {
    guard let regex = try? NSRegularExpression(pattern: pattern, options: [.caseInsensitive]) else { return false }
    return regex.firstMatch(in: text, range: NSRange(text.startIndex..., in: text)) != nil
  }

  /// Joins, with blank lines: the prefix (or rewritePrefix when rewriting a selection), the
  /// REWRITE TARGET and FIELD CONTEXT blocks, the USER CONTEXT block, the tone's sentence, the
  /// suffix. The same text `buildComposerSystemPrompt` builds in the app.
  static func systemPrompt(
    _ assistant: DirectDictationConfig.Assistant, tone: String?, customStyle: String? = nil,
    field: DirectAssistantField, userContext: String? = nil, selectedTextInUserMessage: Bool = false
  ) -> String {
    let selectedText = trimmed(field.selectedText)
    let contextBefore = trimmed(field.contextBefore)
    let contextAfter = trimmed(field.contextAfter)
    let isRewrite = !selectedText.isEmpty
    var parts = [isRewrite ? (assistant.rewritePromptPrefix ?? assistant.promptPrefix) : assistant.promptPrefix]
    if isRewrite {
      let tag = selectedTextFenceTag(selectedText)
      let location = selectedTextInUserMessage ? " in the user message" : ""
      let block = selectedTextInUserMessage ? "" : "\n\n<\(tag)>\n\(selectedText)\n</\(tag)>"
      parts.append(
        "REWRITE TARGET:\nThe text inside <\(tag)>\(location) is selected in the field — your output replaces it in full. Apply the instruction to the entire selected text from start to finish without summarizing or omitting any sentences or paragraphs unless explicitly asked, and preserve paragraph breaks unless the instruction asks to change them.\(block)"
      )
    }
    if !contextBefore.isEmpty || !contextAfter.isEmpty {
      var lines = [
        "FIELD CONTEXT:",
        "The following is text near the cursor — match its tone and thread, don't repeat it.",
      ]
      if !contextBefore.isEmpty { lines.append("Before cursor: \(contextBefore)") }
      if !contextAfter.isEmpty { lines.append("After cursor: \(contextAfter)") }
      parts.append(lines.joined(separator: "\n"))
    }
    if !isRewrite, let userContext, !userContext.isEmpty { parts.append(userContext) }
    let trimmedCustomStyle = trimmed(customStyle)
    if !trimmedCustomStyle.isEmpty {
      parts.append(DirectStyleRule.formatComposerSentence(trimmedCustomStyle, isRewrite: isRewrite))
    } else if let tone {
      let sentence = isRewrite ? (assistant.rewriteTones[tone] ?? assistant.tones[tone]) : assistant.tones[tone]
      if let sentence, !sentence.isEmpty { parts.append(sentence) }
    }
    if !assistant.promptSuffix.isEmpty { parts.append(assistant.promptSuffix) }
    return parts.joined(separator: "\n\n")
  }

  /// The last `maxWindowTurns` messages, never starting on an assistant's.
  static func window(_ messages: [DirectAssistantMessage]) -> [DirectAssistantMessage] {
    let windowed = Array(messages.suffix(maxWindowTurns))
    if windowed.first?.role == "assistant" { return Array(windowed.dropFirst()) }
    return windowed
  }

  /// Throws for a Local snapshot: nothing of a Local take reaches the network.
  static func makeStreamRequest(
    _ context: DirectRequestContext, messages: [DirectAssistantMessage], systemPrompt: String, sessionId: String
  ) throws -> URLRequest {
    let base = try DirectDictationRequests.cloudBaseURL(context)
    let payload: [String: Any] = [
      "messages": messages.map { ["role": $0.role, "content": $0.content] },
      "systemPrompt": systemPrompt,
      "sessionId": sessionId,
      "clientType": "mobile",
    ]
    var request = DirectDictationRequests.baseRequest(context, base: base, path: "api/agent/stream", timeout: streamTimeout)
    request.setValue("application/json", forHTTPHeaderField: "Content-Type")
    request.httpBody = try JSONSerialization.data(withJSONObject: payload, options: [.withoutEscapingSlashes])
    return request
  }

  static func stream(_ request: URLRequest, using session: URLSession) async -> DirectAssistantOutcome {
    do {
      let (bytes, response) = try await session.bytes(for: request)
      defer { bytes.task.cancel() }
      if let failure = refusal(status: (response as? HTTPURLResponse)?.statusCode ?? 0) { return failure }
      var stream = Stream()
      var line = Data()
      // Match AgentStreamClient.ts: split strictly on '\n', not AsyncLineSequence
      // (which splits on U+2028/U+2029 emitted unescaped by JSON.stringify).
      for try await byte in bytes {
        if byte == 0x0A {
          if line.last == 0x0D { line.removeLast() }
          if let text = String(data: line, encoding: .utf8),
            let outcome = stream.consume(text)
          {
            return outcome
          }
          line.removeAll(keepingCapacity: true)
        } else {
          line.append(byte)
        }
      }
      if !line.isEmpty {
        if line.last == 0x0D { line.removeLast() }
        if let text = String(data: line, encoding: .utf8),
          let outcome = stream.consume(text)
        {
          return outcome
        }
      }
    } catch {
      return .retryable
    }
    return .retryable
  }

  static func refusal(status: Int) -> DirectAssistantOutcome? {
    switch status {
    case 200..<300: return nil
    case 0: return .retryable
    case 401: return .unauthorized
    case 403, 426: return .policyBlocked
    case 429: return .limitReached
    default: return .rejected
    }
  }

  struct Stream {
    private var text = ""

    mutating func consume(_ line: String) -> DirectAssistantOutcome? {
      guard let object = (try? JSONSerialization.jsonObject(with: Data(line.utf8))) as? [String: Any],
        let type = object["type"] as? String
      else { return nil }
      switch type {
      case "content":
        if let piece = object["text"] as? String { text += piece }
      case "done":
        if let finishReason = (object["finishReason"] as? String)?.lowercased(),
          finishReason == "length" || finishReason == "max_tokens" || finishReason == "max-tokens"
        {
          return .truncated
        }
        let answer = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return answer.isEmpty ? .rejected : .text(answer)
      case "error":
        return .retryable
      default:
        break
      }
      return nil
    }
  }

  private static func selectedTextFenceTag(_ selectedText: String) -> String {
    let lower = selectedText.lowercased()
    var tag = "selected_text"
    var suffix = 2
    while lower.contains("</\(tag)") {
      tag = "selected_text_\(suffix)"
      suffix += 1
    }
    return tag
  }

  private static func trimmed(_ text: String?) -> String {
    (text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
  }
}
