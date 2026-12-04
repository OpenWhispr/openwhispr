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

/// What the review card shows: every version of the session, newest last and selected.
struct DirectAssistantResult: Equatable {
  let sessionId: String
  let versions: [String]

  var activeIndex: Int { max(0, versions.count - 1) }
}

enum DirectAssistantOutcome: Equatable {
  case text(String)
  /// 401
  case unauthorized
  /// 403, 426
  case policyBlocked
  /// 429
  case limitReached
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

  /// Joins, with blank lines: the prefix, the REWRITE TARGET and FIELD CONTEXT blocks, the
  /// tone's sentence, the suffix. The same text `buildComposerSystemPrompt` builds in the app.
  static func systemPrompt(
    _ assistant: DirectDictationConfig.Assistant, tone: String?, field: DirectAssistantField
  ) -> String {
    let selectedText = trimmed(field.selectedText)
    let contextBefore = trimmed(field.contextBefore)
    let contextAfter = trimmed(field.contextAfter)
    var parts = [assistant.promptPrefix]
    if !selectedText.isEmpty {
      parts.append(
        "REWRITE TARGET:\nThe following text is selected in the field — your output replaces it exactly. The instruction says how to transform it.\n\n\(selectedText)"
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
    if let tone, let sentence = assistant.tones[tone], !sentence.isEmpty { parts.append(sentence) }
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

  /// Reads the whole NDJSON answer: `{"type":"content","text":…}` lines up to `{"type":"done"}`.
  /// Lines of any other type, and lines that aren't JSON, are skipped, as the app skips them.
  static func parseStream(status: Int, body: Data) -> DirectAssistantOutcome {
    switch status {
    case 200..<300: break
    case 0: return .retryable
    case 401: return .unauthorized
    case 403, 426: return .policyBlocked
    case 429: return .limitReached
    default: return .rejected
    }
    var text = ""
    for line in String(decoding: body, as: UTF8.self).split(separator: "\n") {
      guard let data = line.trimmingCharacters(in: .whitespacesAndNewlines).data(using: .utf8),
        let object = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any],
        let type = object["type"] as? String
      else { continue }
      switch type {
      case "content":
        if let piece = object["text"] as? String { text += piece }
      case "done":
        let answer = text.trimmingCharacters(in: .whitespacesAndNewlines)
        return answer.isEmpty ? .rejected : .text(answer)
      case "error":
        return .retryable
      default:
        continue
      }
    }
    return .retryable
  }

  private static func trimmed(_ text: String?) -> String {
    (text ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
  }
}
