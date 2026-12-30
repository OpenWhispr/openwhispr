import Foundation

extension DirectDictationTests {
  static func makeConfig(
    cleanup: Bool = true, language: String? = "en", toneApplies: Bool = true, personal: [String] = ["Kubernetes"],
    shared: [String] = ["Gizmo"], prompt: String = "Kubernetes, Gizmo", appVersion: String? = "1.2.6",
    translation: DirectDictationConfig.Translation = .init(enabled: false, prompt: "")
  ) -> DirectDictationConfig {
    DirectDictationConfig(
      userId: "u1",
      engine: .cloud(apiBaseURL: URL(string: "https://api.openwhispr.com")!),
      appVersion: appVersion,
      language: language,
      cleanup: .init(enabled: cleanup, language: language, toneApplies: toneApplies),
      dictionary: .init(personal: personal, shared: shared, prompt: prompt),
      snippets: [],
      translation: translation
    )
  }

  static func translationContext(
    language: String? = "en", target: String?, label: String?, enabled: Bool = true,
    prompt: String = "Translate the text into {{targetLanguage}}."
  ) -> DirectRequestContext {
    DirectRequestContext(
      config: makeConfig(language: language, translation: .init(enabled: enabled, prompt: prompt)),
      jobId: "j1", tone: "formal", cookie: "session=1", translationTarget: target, translationLabel: label
    )
  }

  static func fieldList(_ config: DirectDictationConfig, tone: String) -> [String] {
    let context = DirectRequestContext(config: config, jobId: "123-abc", tone: tone, cookie: "session=1", translationTarget: nil, translationLabel: nil)
    return DirectDictationRequests.transcribeFields(context).map { "\($0.name)=\($0.value)" }
  }

  static func json(_ text: String) -> Data { Data(text.utf8) }

  static func testRequests() {
    let base = ["clientType=mobile", "requestContext=keyboard", "purpose=dictation", "jobId=123-abc",
                "clientTranscriptionId=123-abc"]
    let cleanupFields = ["cleanup=full", "cleanupEnabled=1", "cleanupTimeoutMs=12000"]

    expect(fieldList(makeConfig(), tone: "formal"),
           base + ["language=en", "prompt=Kubernetes, Gizmo"] + cleanupFields
             + ["cleanupLanguage=en", "customDictionary=[\"Kubernetes\"]",
                "sharedDictionary=[\"Gizmo\"]", "tone=formal"],
           "fields: cleanup on, tone formal, language, shared words")
    expect(fieldList(makeConfig(cleanup: false), tone: "formal"),
           base + ["language=en", "prompt=Kubernetes, Gizmo"], "fields: cleanup off")
    expect(fieldList(makeConfig(shared: []), tone: "default"),
           base + ["language=en", "prompt=Kubernetes, Gizmo"] + cleanupFields
             + ["cleanupLanguage=en", "customDictionary=[\"Kubernetes\"]"],
           "fields: default tone, no shared words")
    // Spoken language must never be forwarded as UI cleanupLocale.
    let spanishFields = fieldList(makeConfig(language: "es", shared: []), tone: "default")
    expect(spanishFields.contains("cleanupLanguage=es"), true, "fields: spanish cleanupLanguage")
    expect(spanishFields.contains { $0.hasPrefix("cleanupLocale=") }, false, "fields: spanish omits cleanupLocale")
    // As the app: no customDictionary field when there are no personal words.
    expect(fieldList(makeConfig(personal: [], shared: []), tone: "default").contains { $0.hasPrefix("customDictionary=") },
           false, "fields: no personal words")
    expect(fieldList(makeConfig(toneApplies: false), tone: "formal").contains { $0.hasPrefix("tone=") }, false,
           "fields: tone not applicable")
    expect(fieldList(makeConfig(language: nil, prompt: ""), tone: "casual"),
           base + cleanupFields + ["customDictionary=[\"Kubernetes\"]", "sharedDictionary=[\"Gizmo\"]", "tone=casual"],
           "fields: no language, no prompt")

    // The body file, byte for byte.
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("direct-req-\(UUID().uuidString)")
    try! FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    let audio = folder.appendingPathComponent("j1.m4a")
    let body = folder.appendingPathComponent("j1.body")
    try! Data([1, 2, 3, 4]).write(to: audio)
    let minimal = DirectRequestContext(
      config: makeConfig(cleanup: false, language: nil, prompt: ""), jobId: "j1", tone: "default", cookie: "session=1",
      translationTarget: nil, translationLabel: nil
    )
    let request = try! DirectDictationRequests.makeTranscribeRequest(minimal, audioURL: audio, bodyURL: body, boundary: "B")
    var expected = Data()
    for (name, value) in [("clientType", "mobile"), ("requestContext", "keyboard"), ("purpose", "dictation"),
                          ("jobId", "j1"), ("clientTranscriptionId", "j1")] {
      expected.append(Data("--B\r\nContent-Disposition: form-data; name=\"\(name)\"\r\n\r\n\(value)\r\n".utf8))
    }
    expected.append(Data("--B\r\nContent-Disposition: form-data; name=\"file\"; filename=\"j1.m4a\"\r\nContent-Type: audio/mp4\r\n\r\n".utf8))
    expected.append(Data([1, 2, 3, 4]))
    expected.append(Data("\r\n--B--\r\n".utf8))
    expect(try! Data(contentsOf: body), expected, "multipart body file")
    expect(request.url?.absoluteString, "https://api.openwhispr.com/api/transcribe", "transcribe url")
    expect(request.url?.host, "api.openwhispr.com", "cookie only goes to the config's host")
    expect(request.httpMethod, "POST", "method")
    expect(request.httpBody == nil, true, "body comes from the file")
    expect(request.timeoutInterval, 60, "transcribe timeout")
    expect(request.value(forHTTPHeaderField: "Content-Type"), "multipart/form-data; boundary=B", "content type, boundary last and unquoted")
    expect(request.value(forHTTPHeaderField: "Cookie"), "session=1", "cookie")
    expect(request.value(forHTTPHeaderField: "x-openwhispr-platform"), "mobile", "platform header")
    expect(request.value(forHTTPHeaderField: "x-openwhispr-policy-version"), "1", "policy header")
    expect(request.value(forHTTPHeaderField: "x-openwhispr-version"), "1.2.6", "version header")
    let noVersion = DirectRequestContext(config: makeConfig(appVersion: nil), jobId: "j1", tone: "default", cookie: "c", translationTarget: nil, translationLabel: nil)
    let unversioned = try! DirectDictationRequests.makeTranscribeRequest(noVersion, audioURL: audio, bodyURL: body, boundary: "B")
    expect(unversioned.value(forHTTPHeaderField: "x-openwhispr-version") == nil, true, "no version header without a version")

    // The cleanup retry.
    let formal = DirectRequestContext(config: makeConfig(), jobId: "j1", tone: "formal", cookie: "session=1", translationTarget: nil, translationLabel: nil)
    let reason = try! DirectDictationRequests.makeReasonRequest(formal, rawText: "hello there")
    expect(reason.url?.absoluteString, "https://api.openwhispr.com/api/reason", "reason url")
    expect(reason.httpMethod, "POST", "reason method")
    expect(reason.timeoutInterval, 12, "reason timeout")
    expect(reason.value(forHTTPHeaderField: "Content-Type"), "application/json", "reason content type")
    expect(reason.value(forHTTPHeaderField: "x-openwhispr-cleanup-timeout-ms"), "12000", "reason cleanup timeout")
    expect(reason.value(forHTTPHeaderField: "Cookie"), "session=1", "reason cookie")
    let sent = (try? JSONSerialization.jsonObject(with: reason.httpBody ?? Data())) as? [String: Any] ?? [:]
    expect(sent["text"] as? String, "hello there", "reason text")
    expect(sent["promptMode"] as? String, "cleanup", "reason promptMode")
    expect(sent["purpose"] as? String, "cleanup", "reason purpose")
    expect(sent["clientType"] as? String, "mobile", "reason clientType")
    expect(sent["customDictionary"] as? [String], ["Kubernetes"], "reason dictionary")
    expect(sent["sharedDictionary"] as? [String], ["Gizmo"], "reason shared dictionary")
    expect(sent["language"] as? String, "en", "reason language")
    expect(sent["locale"] == nil, true, "reason omits locale")
    expect(sent["tone"] as? String, "formal", "reason tone")
    let spanishReason = DirectRequestContext(
      config: makeConfig(language: "es"), jobId: "j1", tone: "casual", cookie: "session=1",
      translationTarget: nil, translationLabel: nil
    )
    let spanishBody = (try? JSONSerialization.jsonObject(with: (try! DirectDictationRequests.makeReasonRequest(spanishReason, rawText: "hola")).httpBody ?? Data())) as? [String: Any] ?? [:]
    expect(spanishBody["language"] as? String, "es", "reason spanish language")
    expect(spanishBody["locale"] == nil, true, "reason spanish omits locale")
    let plain = DirectRequestContext(config: makeConfig(language: nil, toneApplies: false, shared: []), jobId: "j1", tone: "formal", cookie: "c", translationTarget: nil, translationLabel: nil)
    let plainBody = (try? JSONSerialization.jsonObject(with: (try! DirectDictationRequests.makeReasonRequest(plain, rawText: "x")).httpBody ?? Data())) as? [String: Any] ?? [:]
    expect(Set(plainBody.keys), ["text", "promptMode", "purpose", "clientType", "customDictionary"], "reason keys without optional values")

    // Responses.
    typealias R = DirectDictationRequests
    expect(R.parseTranscribe(status: 200, body: json(#"{"text":"Hello.","originalText":"hello","cleanupApplied":true}"#)),
           .success(text: "Hello.", originalText: "hello", cleanupApplied: true), "200 cleaned")
    expect(R.parseTranscribe(status: 200, body: json(#"{"cleaned_text":"Hi.","raw_text":"hi","cleanup_applied":false}"#)),
           .success(text: "Hi.", originalText: "hi", cleanupApplied: false), "200 snake_case aliases")
    expect(R.parseTranscribe(status: 200, body: json(#"{"originalText":"only raw"}"#)),
           .success(text: "only raw", originalText: "only raw", cleanupApplied: nil), "200 with only originalText")
    expect(R.parseTranscribe(status: 200, body: json(#"{"text":"  "}"#)), .noSpeech, "200 blank text")
    for key in ["original_text", "rawText", "raw_text", "rawTranscript", "raw_transcript"] {
      let body = try! JSONSerialization.data(withJSONObject: [key: "spoken words"])
      expect(R.parseTranscribe(status: 200, body: body),
             .success(text: "spoken words", originalText: "spoken words", cleanupApplied: nil), "raw alias " + key)
    }
    expect(R.parseTranscribe(status: 422, body: json(#"{"code":"NO_SPEECH_DETECTED"}"#)), .noSpeech, "422 no speech")
    expect(R.parseTranscribe(status: 422, body: json(#"{"code":"UNPROCESSABLE_AUDIO"}"#)), .rejected, "422 unprocessable")
    expect(R.parseTranscribe(status: 401, body: Data()), .unauthorized, "401")
    expect(R.parseTranscribe(status: 403, body: json(#"{"code":"POLICY_MODE_BLOCKED"}"#)), .policyBlocked, "403")
    expect(R.parseTranscribe(status: 426, body: Data()), .policyBlocked, "426")
    expect(R.parseTranscribe(status: 429, body: json(#"{"limitReached":true}"#)), .limitReached, "429")
    expect(R.parseTranscribe(status: 500, body: Data()), .retryable, "500")
    expect(R.parseTranscribe(status: 503, body: Data()), .retryable, "503")
    expect(R.parseTranscribe(status: 408, body: Data()), .retryable, "408")
    expect(R.parseTranscribe(status: 0, body: Data()), .retryable, "transport error")
    expect(R.parseTranscribe(status: 413, body: Data()), .rejected, "413")
    expect(R.parseTranscribe(status: 200, body: json("<html>")), .retryable, "200 that isn't JSON")
    expect(R.parseReason(status: 200, body: json(#"{"text":"Cleaned."}"#)), "Cleaned.", "reason 200")
    expect(R.parseReason(status: 200, body: json(#"{"text":""}"#)) == nil, true, "reason empty text")
    expect(R.parseReason(status: 403, body: json(#"{"text":"x"}"#)) == nil, true, "reason refused")

    testOpenAIRequests()
    testRequestsRefuseLocal()
    testTranslateRequests()
  }

  static func testOpenAIRequests() {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
    try! FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: dir) }
    let audio = dir.appendingPathComponent("audio.m4a")
    let body = dir.appendingPathComponent("body")
    try! Data([1, 2, 3]).write(to: audio)
    let config = DirectDictationConfig.decode(openAIConfig)!
    let context = DirectRequestContext(config: config, jobId: "job", tone: "default",
      cookie: "not-a-provider-key", translationTarget: nil, translationLabel: nil, providerKey: "fixture-key")
    let request = try! DirectDictationRequests.makeTranscribeRequest(context, audioURL: audio, bodyURL: body, boundary: "B")
    expect(request.url?.absoluteString, "https://api.openai.com/v1/audio/transcriptions", "BYOK pinned endpoint")
    expect(request.value(forHTTPHeaderField: "Authorization"), "Bearer fixture-key", "BYOK authorization")
    expect(request.value(forHTTPHeaderField: "Cookie"), nil, "BYOK no cookie")
    expect(DirectDictationRequests.transcribeFields(context).map { "\($0.name)=\($0.value)" },
      ["model=gpt-4o-transcribe", "language=de", "prompt=Gizmo"], "BYOK multipart fields")
    let file = String(decoding: try! Data(contentsOf: body), as: UTF8.self)
    expect(file.contains("fixture-key"), false, "BYOK key absent from spool")
    expect(file.contains("clientTranscriptionId"), false, "BYOK no Cloud fields")
    let cleanup = try! DirectDictationRequests.makeReasonRequest(context, rawText: "hello")
    expect(cleanup.url?.absoluteString, "https://api.openai.com/v1/chat/completions", "BYOK cleanup")
    expect(cleanup.value(forHTTPHeaderField: "Cookie"), nil, "BYOK no cookie in cleanup")
    expect(DirectDictationRequests.parseReason(status: 200, body: json(#"{"choices":[{"message":{"content":"Hello."}}]}"#), isOpenAI: true), "Hello.", "BYOK parse cleanup")
  }

  /// No request, and no upload body, is ever built from a Local snapshot.
  static func testRequestsRefuseLocal() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("direct-req-local-\(UUID().uuidString)")
    try! FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    let audio = folder.appendingPathComponent("j1.m4a")
    let body = folder.appendingPathComponent("j1.body")
    try! Data([1, 2, 3, 4]).write(to: audio)
    let local = DirectDictationConfig.decode(localConfig)!
    let context = DirectRequestContext(
      config: local, jobId: "j1", tone: "default", cookie: "session=1", translationTarget: nil, translationLabel: nil
    )
    var transcribeError: Error?
    do { _ = try DirectDictationRequests.makeTranscribeRequest(context, audioURL: audio, bodyURL: body, boundary: "B") } catch {
      transcribeError = error
    }
    expect(transcribeError as? DirectRequestError, .notCloud, "local: no transcribe request")
    expect(FileManager.default.fileExists(atPath: body.path), false, "local: no upload body written")
    var reasonError: Error?
    do { _ = try DirectDictationRequests.makeReasonRequest(context, rawText: "x") } catch { reasonError = error }
    expect(reasonError as? DirectRequestError, .notCloud, "local: no reason request")
    // A Local snapshot that says translation is on (stale or hand-edited) still builds nothing.
    let staleLocal = DirectDictationConfig(
      userId: local.userId, engine: local.engine, appVersion: local.appVersion, language: "de",
      cleanup: local.cleanup, dictionary: local.dictionary, snippets: local.snippets,
      translation: .init(enabled: true, prompt: "Translate the text into {{targetLanguage}}.")
    )
    let translating = DirectRequestContext(
      config: staleLocal, jobId: "j1", tone: "default", cookie: "session=1", translationTarget: "es",
      translationLabel: "Spanish"
    )
    var translateError: Error?
    do { _ = try DirectDictationRequests.makeTranslateRequest(translating, text: "Hallo") } catch { translateError = error }
    expect(translateError as? DirectRequestError, .notCloud, "local: no translate request, even with translation on")
  }

  static func testTranslateRequests() {
    typealias R = DirectDictationRequests
    let request = try! R.makeTranslateRequest(translationContext(target: "es", label: "Spanish"), text: "Hello")
    expect(request != nil, true, "translate: a request when on with a target")
    expect(request?.url?.absoluteString, "https://api.openwhispr.com/api/reason", "translate url")
    expect(request?.httpMethod, "POST", "translate method")
    expect(request?.timeoutInterval, 12, "translate timeout")
    expect(request?.value(forHTTPHeaderField: "Content-Type"), "application/json", "translate content type")
    expect(request?.value(forHTTPHeaderField: "Cookie"), "session=1", "translate cookie")
    // As the app's /api/reason calls: the server sizes its model fallback budget from it.
    expect(request?.value(forHTTPHeaderField: "x-openwhispr-client-timeout-ms"), "12000",
           "translate client timeout matches the request's own")
    let body = (try? JSONSerialization.jsonObject(with: request?.httpBody ?? Data())) as? [String: Any] ?? [:]
    expect(body["text"] as? String, "Hello", "translate text")
    expect(body["purpose"] as? String, "translation", "translate purpose")
    expect(body["clientType"] as? String, "mobile", "translate clientType")
    expect(body["systemPrompt"] as? String, "Translate the text into Spanish.", "translate prompt names the label")
    expect(Set(body.keys), ["text", "systemPrompt", "purpose", "clientType"],
           "translate: no promptMode, tone, dictionary or language")

    expect(try! R.makeTranslateRequest(translationContext(target: nil, label: nil), text: "Hello") == nil, true,
           "translate: none without a target")
    expect(try! R.makeTranslateRequest(translationContext(target: "es", label: nil), text: "Hello") == nil, true,
           "translate: none without a label")
    expect(try! R.makeTranslateRequest(translationContext(target: "es", label: "Spanish", enabled: false), text: "Hello") == nil,
           true, "translate: none when the snapshot has it off")
    expect(try! R.makeTranslateRequest(translationContext(target: "es", label: "Spanish", prompt: ""), text: "Hello") == nil,
           true, "translate: none without a prompt")
    expect(try! R.makeTranslateRequest(translationContext(language: "es", target: "es", label: "Spanish"), text: "Hola") == nil,
           true, "translate: none when dictating in the target language")
    expect(try! R.makeTranslateRequest(translationContext(language: "en-GB", target: "en-GB", label: "English (UK)"), text: "Hi") == nil,
           true, "translate: none for an exact regional match")
    expect(try! R.makeTranslateRequest(translationContext(language: "en", target: "en-GB", label: "English (UK)"), text: "Hi") != nil,
           true, "translate: a regional target of the dictation language runs")
    expect(try! R.makeTranslateRequest(translationContext(language: "zh", target: "zh-TW", label: "Chinese (Traditional)"), text: "Hi") != nil,
           true, "translate: Simplified to Traditional runs")
    expect(try! R.makeTranslateRequest(translationContext(language: "en-GB", target: "en-US", label: "English (US)"), text: "Hi") != nil,
           true, "translate: another regional variant runs")
    expect(try! R.makeTranslateRequest(translationContext(language: nil, target: "es", label: "Spanish"), text: "Hi") != nil,
           true, "translate: no dictation language still translates")
    expect(try! R.makeTranslateRequest(translationContext(language: "auto", target: "es", label: "Spanish"), text: "Hi") != nil,
           true, "translate: auto still translates")
    expect(try! R.makeTranslateRequest(translationContext(language: "zh-CN", target: "en", label: "English"), text: "Hi") != nil,
           true, "translate: different base languages translate")

    expect(R.parseTranslation(status: 200, body: json(#"{"text":"Hola"}"#), input: "Hello"), .translated("Hola"),
           "translation 200")
    expect(R.parseTranslation(status: 200, body: json(#"{"text":" Hello "}"#), input: "Hello"), .unchanged,
           "translation unchanged after trimming")
    expect(R.parseTranslation(status: 200, body: json(#"{"text":"Hello\n  there"}"#), input: "Hello there"), .unchanged,
           "translation unchanged after collapsing whitespace")
    expect(R.parseTranslation(status: 200, body: json(#"{"text":"  "}"#), input: "Hello"), .failed, "translation blank")
    expect(R.parseTranslation(status: 200, body: json("<html>"), input: "Hello"), .failed, "translation unreadable body")
    expect(R.parseTranslation(status: 200, body: json(#"{"result":"Hola"}"#), input: "Hello"), .failed,
           "translation without text")
    expect(R.parseTranslation(status: 500, body: Data(), input: "Hello"), .failed, "translation 500")
    expect(R.parseTranslation(status: 0, body: Data(), input: "Hello"), .failed, "translation transport error")
    expect(R.parseTranslation(status: 403, body: json(#"{"text":"Hola"}"#), input: "Hello"), .failed, "translation refused")
  }
}
