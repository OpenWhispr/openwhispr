import Foundation

struct ProviderTransportResponse {
  let status: Int
  let body: String
  let url: String
  let headers: [String: String]
  let promptUnsupported: Bool
}

enum ProviderTransportError: Error {
  case invalidRequest
  case invalidURL
  case cancelled
  case network
  case localNetwork
  case httpsRequired
  case backgroundExpired
  case untrustedCertificate
  case timedOut
  case audioUnavailable
  case audioTooLarge
  case invalidRecoveryRoute

  var code: String {
    switch self {
    case .invalidRequest: return "PROVIDER_INVALID_REQUEST"
    case .invalidURL: return "PROVIDER_INVALID_URL"
    case .cancelled: return "PROVIDER_CANCELLED"
    case .network: return "PROVIDER_NETWORK_ERROR"
    case .localNetwork: return "PROVIDER_LOCAL_NETWORK_ERROR"
    case .httpsRequired: return "PROVIDER_HTTPS_REQUIRED"
    case .backgroundExpired: return "PROVIDER_BACKGROUND_EXPIRED"
    case .untrustedCertificate: return "PROVIDER_CERTIFICATE_UNTRUSTED"
    case .timedOut: return "PROVIDER_TIMED_OUT"
    case .audioUnavailable: return "PROVIDER_AUDIO_UNAVAILABLE"
    case .audioTooLarge: return "PROVIDER_AUDIO_TOO_LARGE"
    case .invalidRecoveryRoute: return "PROVIDER_INVALID_RECOVERY_ROUTE"
    }
  }

  var message: String {
    switch self {
    case .invalidRequest: return "Invalid provider request."
    case .invalidURL: return "Use HTTPS or a private-network HTTP endpoint."
    case .cancelled: return "Provider request cancelled."
    case .network: return "Unable to reach the provider. Check your connection and try again."
    case .localNetwork: return "Unable to reach the local server. Check Local Network permission in Settings and the server address."
    case .httpsRequired: return "iOS only allows this server over HTTPS. Use an HTTPS address."
    case .backgroundExpired: return "iOS stopped the request in the background."
    case .untrustedCertificate: return "Couldn't connect securely to this server."
    case .timedOut: return "The provider took too long to respond."
    case .audioUnavailable: return "The recorded audio file is unavailable."
    case .audioTooLarge: return "The recorded audio is larger than the 25 MB provider limit."
    case .invalidRecoveryRoute: return "The provider route for this recording is invalid."
    }
  }
}

// Ephemeral sessions keep provider credentials out of caches and cookie stores.
// Refusing redirects in the native delegate prevents URLSession from forwarding
// authentication before JavaScript can inspect the response's origin.
final class ProviderRequestTransport: NSObject, URLSessionTaskDelegate {
  private let lock = NSLock()
  private var tasks: [String: URLSessionTask] = [:]
  // Why a request was stopped. Recorded before the task exists or finishes, so
  // the completion reports that reason instead of a generic cancellation.
  private var stopReasons: [String: ProviderTransportError] = [:]
  let resourceTimeout: TimeInterval
  static let audioLimitBytes = 25 * 1024 * 1024
  // TLS failures a retry cannot fix, such as a self-signed or expired server certificate.
  // NSURLErrorSecureConnectionFailed is left out: iOS also reports a handshake that a
  // flaky connection dropped that way, and a retry can fix that.
  private static let certificateErrorCodes: Set<Int> = [
    NSURLErrorServerCertificateHasBadDate,
    NSURLErrorServerCertificateUntrusted,
    NSURLErrorServerCertificateHasUnknownRoot,
    NSURLErrorServerCertificateNotYetValid,
    NSURLErrorClientCertificateRejected,
    NSURLErrorClientCertificateRequired,
  ]
  // Narrow match for 400/422 error bodies where a self-hosted server explicitly
  // rejects `prompt` (e.g. vLLM Parakeet, FastAPI/Pydantic extra_forbidden).
  // Kept in lockstep with UNSUPPORTED_PROMPT_ERROR_RE in transcriptionPromptCap.ts
  // so raw error bodies stay redacted while JS can still retry without `prompt`.
  private static let unsupportedPromptErrorRegex: NSRegularExpression = {
    let pattern =
      #"\bprompts?\b(?:[^,{};.]|\.(?!\s)){0,40}\b(?:(?:not|(?:is|are)n't)\s+(?:a\s+)?(?:supported|accepted|allowed|permitted)|unsupported|unrecognized|forbidden)\b|\b(?:does\s+not|do\s+not|doesn't|don't)\s+(?:take|accept|support|allow)\s+(?:(?:a|an|the|any)\s+)?(?:(?:text|initial|transcription|input|custom)\s+)?(?:hotwords\s+or\s+)?['"]?prompts?\b|\bprompts?\b["'`]?\s*(?::|is|was)\s*(?:an?\s+)?(?:unknown|unexpected|invalid\s+(?:field|parameter|argument|keyword))\b(?!\s+(?:error|end)\b)|\b(?:unsupported|unknown|unexpected|unrecognized):?\s+["'`]?prompts?\b|\b(?:extra_forbidden|(?:unsupported|unknown|unexpected|unrecognized|forbidden|extra)(?:[\s_]+(?:form|multipart|body|request|transcription|keyword))?[\s_]+(?:field|parameter|param|argument|option|input|key|name)s?)\b(?:[^,{};.]|\.(?!\s)){0,45}(?:\{['"])?\bprompts?\b|\bprompt["']?\s*\]?\s*,\s*["']?msg["']?\s*:\s*["'][^"{};.]{0,40}not\s+permitted\b|\b(?:extra_forbidden|extra\s+(?:fields|inputs)\s+(?:are\s+)?not\s+permitted)["']?\s*,\s*["']?loc["']?\s*:\s*\[[^\]]{0,30}["']prompt["']|\b(?:unsupported|unknown|unexpected|unrecognized|forbidden)(?:[\s_]+(?:form|request|keyword))?[\s_]+(?:field|parameter|param|argument|input|key)s?["']?\s*,\s*["']?(?:param|field)["']?\s*:\s*["'](?:body\.)?prompt["']"#
    return try! NSRegularExpression(pattern: pattern, options: [.caseInsensitive])
  }()

  static func isUnsupportedPromptError(status: Int, body: String) -> Bool {
    guard status == 400 || status == 422, !body.isEmpty else { return false }
    let range = NSRange(body.startIndex..., in: body)
    return unsupportedPromptErrorRegex.firstMatch(in: body, range: range) != nil
  }

  // Ten minutes in total covers a 25 MB upload over slow cellular plus a long decode.
  init(resourceTimeout: TimeInterval = 600) {
    self.resourceTimeout = resourceTimeout
  }

  static func fileURL(from uri: String) -> URL? {
    if uri.hasPrefix("file://") { return URL(string: uri) }
    return uri.hasPrefix("/") ? URL(fileURLWithPath: uri) : nil
  }

  // JavaScript checks the size too, but it skips the check when it cannot read one.
  static func audioFileError(_ fileURL: URL) -> ProviderTransportError? {
    guard fileURL.isFileURL,
          let attributes = try? FileManager.default.attributesOfItem(atPath: fileURL.path),
          let size = (attributes[.size] as? NSNumber)?.intValue else { return .audioUnavailable }
    return size > audioLimitBytes ? .audioTooLarge : nil
  }

  // A missing recording is reported as unavailable audio: it is final, while an
  // invalid route means the request itself was built wrongly.
  static func recoveryError(snapshotJSON: String, destination: URL, audioUri: String) -> ProviderTransportError? {
    guard let metadata = ProviderJobMetadata.decode(snapshotJSON), metadata.route.provider == "byok",
          metadata.matchesDestination(destination),
          ["dictation", "upload"].contains(metadata.route.inferenceRoute?.scope ?? "") else { return .invalidRecoveryRoute }
    guard let audioURL = fileURL(from: audioUri) else { return .audioUnavailable }
    return audioFileError(audioURL)
  }

  private lazy var session: URLSession = {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.urlCache = nil
    configuration.requestCachePolicy = .reloadIgnoringLocalCacheData
    configuration.httpCookieStorage = nil
    configuration.httpShouldSetCookies = false
    configuration.urlCredentialStorage = nil
    configuration.waitsForConnectivity = false
    // The per-request timeout is idle-based, so a server trickling bytes would
    // hold the request open indefinitely without a total limit.
    configuration.timeoutIntervalForResource = resourceTimeout
    return URLSession(configuration: configuration, delegate: self, delegateQueue: nil)
  }()

  static func isAllowedURL(_ url: URL) -> Bool {
    guard let scheme = url.scheme?.lowercased(), let host = url.host?.lowercased(),
          !host.isEmpty, url.user == nil, url.password == nil, url.fragment == nil else { return false }
    if scheme == "https" { return true }
    return scheme == "http" && isPrivateHost(host)
  }

  // iOS reports the idle timeout and the total limit with the same code, so the elapsed
  // time tells them apart. Only the total limit is final: retrying it repeats a long upload.
  static func failure(
    for error: NSError, host: String, elapsed: TimeInterval, resourceTimeout: TimeInterval
  ) -> ProviderTransportError {
    // App Transport Security refuses plain HTTP to hosts it does not treat as local.
    if error.code == NSURLErrorAppTransportSecurityRequiresSecureConnection { return .httpsRequired }
    if certificateErrorCodes.contains(error.code) { return .untrustedCertificate }
    if error.code == NSURLErrorTimedOut && elapsed >= resourceTimeout - 1 { return .timedOut }
    return isPrivateHost(host) ? .localNetwork : .network
  }

  private static func isPrivateHost(_ rawHost: String) -> Bool {
    let host = rawHost.trimmingCharacters(in: CharacterSet(charactersIn: "[]"))
    if ["localhost", "0.0.0.0", "::1"].contains(host) || host.hasSuffix(".local") || host.hasSuffix(".ts.net") { return true }
    let labels = host.split(separator: ".", omittingEmptySubsequences: false)
    if labels.count == 4 {
      let octets = labels.compactMap { label -> Int? in
        guard !label.isEmpty, label.allSatisfy({ $0.isASCII && $0.isNumber }),
              label == "0" || !label.hasPrefix("0"), let value = Int(label), value <= 255 else { return nil }
        return value
      }
      if octets.count == 4 {
        return octets[0] == 127 || octets[0] == 10
          || (octets[0] == 192 && octets[1] == 168)
          || (octets[0] == 172 && (16...31).contains(octets[1]))
          || (octets[0] == 100 && (64...127).contains(octets[1]))
          || (octets[0] == 169 && octets[1] == 254)
      }
    }
    if host.contains(":") {
      return host.hasPrefix("fc") || host.hasPrefix("fd")
        || ["fe8", "fe9", "fea", "feb"].contains(where: { host.hasPrefix($0) })
    }
    return false
  }

  func request(
    requestId: String,
    url: URL,
    method: String,
    headers: [String: String],
    body: Data?,
    bodyFileURL: URL?,
    timeout: TimeInterval,
    completion: @escaping (Result<ProviderTransportResponse, ProviderTransportError>) -> Void
  ) {
    func reject(_ error: ProviderTransportError) {
      if let bodyFileURL { try? FileManager.default.removeItem(at: bodyFileURL) }
      completion(.failure(error))
    }
    guard Self.isAllowedURL(url) else { reject(.invalidURL); return }
    guard !requestId.isEmpty, ["GET", "POST"].contains(method), timeout.isFinite, timeout > 0 else {
      reject(.invalidRequest); return
    }
    var request = URLRequest(url: url)
    request.httpMethod = method
    request.timeoutInterval = min(timeout, 300)
    request.httpBody = body
    for (name, value) in headers { request.setValue(value, forHTTPHeaderField: name) }
    let startedAt = Date()
    let resourceTimeout = resourceTimeout
    let completed: (Data?, URLResponse?, Error?) -> Void = { [weak self] data, response, error in
      if let bodyFileURL { try? FileManager.default.removeItem(at: bodyFileURL) }
      self?.lock.lock()
      self?.tasks.removeValue(forKey: requestId)
      let stopReason = self?.stopReasons.removeValue(forKey: requestId)
      self?.lock.unlock()
      if let error = error as NSError? {
        if error.code == NSURLErrorCancelled { completion(.failure(stopReason ?? .cancelled)) }
        else {
          completion(.failure(Self.failure(
            for: error, host: url.host?.lowercased() ?? "",
            elapsed: Date().timeIntervalSince(startedAt), resourceTimeout: resourceTimeout)))
        }
        return
      }
      guard let response = response as? HTTPURLResponse else { completion(.failure(.network)); return }
      let text = (200..<300).contains(response.statusCode) ? String(data: data ?? Data(), encoding: .utf8) ?? "" : ""
      let rawErrorBody = (response.statusCode == 400 || response.statusCode == 422)
        ? String(decoding: (data ?? Data()).prefix(4096), as: UTF8.self)
        : ""
      let promptUnsupported = Self.isUnsupportedPromptError(status: response.statusCode, body: rawErrorBody)
      var safeHeaders: [String: String] = [:]
      for name in ["Content-Type", "Retry-After"] {
        if let value = response.value(forHTTPHeaderField: name) { safeHeaders[name.lowercased()] = value }
      }
      completion(.success(ProviderTransportResponse(
        status: response.statusCode,
        body: text,
        url: url.absoluteString,
        headers: safeHeaders,
        promptUnsupported: promptUnsupported
      )))
    }
    lock.lock()
    if let stopReason = stopReasons.removeValue(forKey: requestId) {
      lock.unlock()
      reject(stopReason)
      return
    }
    guard tasks[requestId] == nil else {
      lock.unlock()
      reject(.invalidRequest)
      return
    }
    let task: URLSessionTask
    if let bodyFileURL { task = session.uploadTask(with: request, fromFile: bodyFileURL, completionHandler: completed) }
    else { task = session.dataTask(with: request, completionHandler: completed) }
    tasks[requestId] = task
    lock.unlock()
    task.resume()
  }

  func cancel(requestId: String) {
    stop(requestId: requestId, reason: .cancelled)
  }

  // iOS ending background time is not the user cancelling; callers keep the audio for a retry.
  func expire(requestId: String) {
    stop(requestId: requestId, reason: .backgroundExpired)
  }

  private func stop(requestId: String, reason: ProviderTransportError) {
    lock.lock()
    stopReasons[requestId] = reason
    let task = tasks[requestId]
    lock.unlock()
    task?.cancel()
  }

  func urlSession(
    _ session: URLSession,
    task: URLSessionTask,
    willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest,
    completionHandler: @escaping (URLRequest?) -> Void
  ) {
    completionHandler(nil)
  }
}
