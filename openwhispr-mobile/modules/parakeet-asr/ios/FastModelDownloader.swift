import Foundation
import Darwin

/// High-throughput, foreground URLSession model downloader designed for large Hugging Face GGUF
/// and CoreML archives on iOS.
///
/// Why this exists instead of `expo-file-system`'s background download task:
/// - Runs URLSession delegate callbacks on a dedicated serial background `OperationQueue` (never
///   `.main`), preventing React Native bridge / main-thread backpressure from throttling TCP
///   throughput while keeping per-task `pwrite` offsets strictly serialized.
/// - Uses `URLSessionConfiguration.default` (full foreground line speed, no `nsurlsessiond` daemon
///   power-throttling) and up to 4 parallel HTTP `Range` streams into one pre-allocated file via
///   `pwrite`, saturating Wi-Fi even when individual CDN streams are capped.
/// - Persists per-part progress in a tiny `<destination>.partial.parts` sidecar (after flushing
///   data pages) so interrupted transfers resume cleanly across retries without redownloading
///   completed ranges.
/// - Throttles progress callbacks to ~200 ms so JS / React only sees ~5 updates/second.
final class FastModelDownloader: @unchecked Sendable {
  enum DownloadError: Error, LocalizedError, Equatable {
    case invalidURL
    case rateLimited(Int)
    case httpStatus(Int)
    case incomplete(expected: Int64, actual: Int64)
    case cancelled
    case backgroundPaused
    case stalled
    case ioFailure(String)

    var errorDescription: String? {
      switch self {
      case .invalidURL:
        return "Invalid download URL."
      case let .rateLimited(code):
        return "Hugging Face is rate-limiting downloads right now (HTTP \(code)). Please try again in a few minutes."
      case let .httpStatus(code):
        return "Couldn't download the model (HTTP \(code))."
      case .incomplete:
        return "The downloaded model file was incomplete. Please try again."
      case .cancelled:
        return "Download cancelled."
      case .backgroundPaused:
        return "Download paused in background."
      case .stalled:
        return "The download stalled. Check your connection and try again."
      case let .ioFailure(detail):
        return "Couldn't write downloaded model file: \(detail)"
      }
    }

    var code: String {
      switch self {
      case .rateLimited: return "RATE_LIMITED"
      case .cancelled: return "CANCELLED"
      case .backgroundPaused: return "BACKGROUND_PAUSED"
      case .stalled: return "STALLED"
      case .incomplete: return "INCOMPLETE"
      case .httpStatus: return "HTTP_ERROR"
      case .invalidURL: return "INVALID_URL"
      case .ioFailure: return "IO_ERROR"
      }
    }
  }

  /// Byte range [start, end] inclusive with current write cursor in [start, end + 1].
  struct PartRange: Codable, Equatable {
    let start: Int64
    let end: Int64
    var cursor: Int64

    var completedBytes: Int64 { max(0, cursor - start) }
    var totalBytes: Int64 { end >= start ? (end - start + 1) : 0 }
    var isComplete: Bool { cursor > end }
  }

  struct Checkpoint: Codable, Equatable {
    let url: String
    let totalBytes: Int64
    let etag: String?
    var parts: [PartRange]

    init(url: String, totalBytes: Int64, etag: String? = nil, parts: [PartRange]) {
      self.url = url
      self.totalBytes = totalBytes
      self.etag = etag
      self.parts = parts
    }
  }

  struct ParsedContentRange: Equatable {
    let start: Int64
    let end: Int64
    let total: Int64?
  }

  static let parallelThresholdBytes: Int64 = 16 * 1024 * 1024
  static let defaultParallelStreams = 4
  static let progressThrottleSeconds: TimeInterval = 0.2
  static let partStallTimeoutSeconds: TimeInterval = 30
  static let singleStreamStallTimeoutSeconds: TimeInterval = 60
  static let probeTimeoutSeconds: TimeInterval = 30
  static let maxPartRetries = 3
  fileprivate static let checkpointFlushStepBytes: Int64 = 4 * 1024 * 1024
  fileprivate static let userAgent = "OpenWhispr/1.0"
  private static let maxCancelledBeforeStartCount = 128

  static func partialFileURL(for destination: URL) -> URL {
    URL(fileURLWithPath: destination.path + ".partial")
  }

  static func partsCheckpointURL(for destination: URL) -> URL {
    URL(fileURLWithPath: destination.path + ".partial.parts")
  }

  /// Splits `[0, totalBytes - 1]` into `streams` contiguous inclusive byte ranges.
  static func makePartitions(
    totalBytes: Int64,
    streams: Int = defaultParallelStreams,
    parallelThresholdBytes: Int64 = parallelThresholdBytes
  ) -> [PartRange] {
    guard totalBytes > 0 else { return [] }
    let count = totalBytes >= parallelThresholdBytes ? max(1, streams) : 1
    let chunkSize = (totalBytes + Int64(count) - 1) / Int64(count)
    var result: [PartRange] = []
    var offset: Int64 = 0
    while offset < totalBytes {
      let end = min(totalBytes - 1, offset + chunkSize - 1)
      result.append(PartRange(start: offset, end: end, cursor: offset))
      offset = end + 1
    }
    return result
  }

  /// Parses an HTTP `Content-Range` header (e.g. `bytes 0-0/811843616` or `bytes 0-1023/*`).
  static func parseContentRange(_ header: String?) -> ParsedContentRange? {
    guard let header else { return nil }
    let trimmed = header.trimmingCharacters(in: .whitespacesAndNewlines)
    guard trimmed.lowercased().hasPrefix("bytes ") else { return nil }
    let remainder = trimmed.dropFirst(6).trimmingCharacters(in: .whitespaces)
    let slashParts = remainder.split(separator: "/", maxSplits: 2, omittingEmptySubsequences: false)
    guard slashParts.count == 2 else { return nil }

    let rangeBounds = slashParts[0].split(separator: "-", maxSplits: 2, omittingEmptySubsequences: false)
    guard rangeBounds.count == 2,
      let start = Int64(rangeBounds[0].trimmingCharacters(in: .whitespaces)),
      let end = Int64(rangeBounds[1].trimmingCharacters(in: .whitespaces)),
      start >= 0,
      end >= start
    else { return nil }

    let totalToken = slashParts[1].trimmingCharacters(in: .whitespaces)
    let total: Int64?
    if totalToken == "*" {
      total = nil
    } else if let parsedTotal = Int64(totalToken), parsedTotal > 0, end < parsedTotal {
      total = parsedTotal
    } else {
      return nil
    }
    return ParsedContentRange(start: start, end: end, total: total)
  }

  /// Parses the total byte size from an HTTP `Content-Range` header (e.g. `bytes 0-0/811843616`).
  static func parseContentRangeTotal(_ header: String?) -> Int64? {
    parseContentRange(header)?.total
  }

  /// Validates that a loaded checkpoint matches the target URL, byte size, optional ETag, and
  /// contiguously covers `[0, expectedTotalBytes - 1]` with valid cursors.
  static func isValidCheckpoint(
    _ checkpoint: Checkpoint,
    expectedURL: String,
    expectedTotalBytes: Int64,
    expectedETag: String?
  ) -> Bool {
    guard checkpoint.url == expectedURL,
      expectedTotalBytes > 0,
      checkpoint.totalBytes == expectedTotalBytes,
      !checkpoint.parts.isEmpty
    else { return false }

    if let savedETag = checkpoint.etag, !savedETag.isEmpty,
      let currentETag = expectedETag, !currentETag.isEmpty,
      savedETag != currentETag
    {
      return false
    }

    var expectedStart: Int64 = 0
    for part in checkpoint.parts {
      guard part.start == expectedStart,
        part.start >= 0,
        part.end >= part.start,
        part.end < expectedTotalBytes,
        part.cursor >= part.start,
        part.cursor <= part.end + 1
      else { return false }
      expectedStart = part.end + 1
    }
    return expectedStart == expectedTotalBytes
  }

  /// Writes all bytes of `data` at `offset` on POSIX descriptor `fd`, handling short writes & EINTR.
  static func pwriteAll(fd: Int32, data: Data, offset: Int64) throws {
    try data.withUnsafeBytes { rawBuffer in
      guard let base = rawBuffer.baseAddress else { return }
      var writtenTotal = 0
      let count = rawBuffer.count
      while writtenTotal < count {
        let ptr = base.advanced(by: writtenTotal)
        let res = Darwin.pwrite(fd, ptr, count - writtenTotal, off_t(offset + Int64(writtenTotal)))
        if res < 0 {
          if errno == EINTR { continue }
          throw DownloadError.ioFailure(String(cString: strerror(errno)))
        }
        if res == 0 {
          throw DownloadError.ioFailure("pwrite returned 0 bytes")
        }
        writtenTotal += res
      }
    }
  }

  static func isRateLimited(_ statusCode: Int) -> Bool {
    statusCode == 429 || statusCode == 503
  }

  /// Returns true when the HTTP response carries a non-identity `Content-Encoding` (e.g. gzip/br),
  /// meaning `Content-Length` / `expectedContentLength` reflects compressed wire bytes rather than
  /// the decompressed payload delivered by `URLSession`.
  static func hasCompressedContentEncoding(_ http: HTTPURLResponse) -> Bool {
    guard let raw = http.value(forHTTPHeaderField: "Content-Encoding") else { return false }
    let normalized = raw.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    return !normalized.isEmpty && normalized != "identity"
  }

  // MARK: - Active download registry

  private let lock = NSLock()
  private var activeRuns: [String: ActiveDownload] = [:]
  private var cancelledBeforeStartOrder: [String] = []
  private var cancelledBeforeStartSet: Set<String> = []
  private var pausedBeforeStartOrder: [String] = []
  private var pausedBeforeStartSet: Set<String> = []

  func download(
    id: String,
    urlString: String,
    destination: URL,
    expectedBytes: Int64?,
    parallelThresholdBytes: Int64 = FastModelDownloader.parallelThresholdBytes,
    onProgress: @escaping @Sendable (_ bytesWritten: Int64, _ totalBytes: Int64) -> Void
  ) async throws {
    guard let sourceURL = URL(string: urlString),
      ["http", "https"].contains(sourceURL.scheme?.lowercased() ?? "")
    else {
      throw DownloadError.invalidURL
    }

    let run = ActiveDownload(
      sourceURL: sourceURL,
      destination: destination,
      expectedBytes: expectedBytes,
      parallelThresholdBytes: parallelThresholdBytes,
      onProgress: onProgress
    )
    let registration = register(run, for: id)
    if registration.cancelledBeforeStart {
      throw DownloadError.cancelled
    }
    if registration.pausedBeforeStart {
      throw DownloadError.backgroundPaused
    }
    if let previous = registration.previous {
      previous.cancel()
      await previous.waitForTeardown()
    }
    defer { unregister(run, for: id) }

    try await run.execute()
  }

  /// Cancels an active download and awaits full teardown (URLSession invalidation, delegate queue
  /// drain, and file descriptor closure) before returning. If `download(id:)` has not registered
  /// yet, records `id` so it aborts immediately upon start.
  func cancel(id: String) async {
    let run: ActiveDownload? = lock.withLock {
      if let existing = activeRuns[id] {
        return existing
      }
      recordCancelledBeforeStart(id)
      return nil
    }
    if let run {
      run.cancel()
      await run.waitForTeardown()
    }
  }

  func pauseForBackground(id: String) {
    let run: ActiveDownload? = lock.withLock {
      if let existing = activeRuns[id] {
        return existing
      }
      recordPausedBeforeStart(id)
      return nil
    }
    run?.pauseForBackground()
  }

  private func register(
    _ run: ActiveDownload,
    for id: String
  ) -> (cancelledBeforeStart: Bool, pausedBeforeStart: Bool, previous: ActiveDownload?) {
    lock.lock()
    defer { lock.unlock() }
    if cancelledBeforeStartSet.remove(id) != nil {
      cancelledBeforeStartOrder.removeAll { $0 == id }
      if pausedBeforeStartSet.remove(id) != nil {
        pausedBeforeStartOrder.removeAll { $0 == id }
      }
      return (true, false, nil)
    }
    if pausedBeforeStartSet.remove(id) != nil {
      pausedBeforeStartOrder.removeAll { $0 == id }
      return (false, true, nil)
    }
    let previous = activeRuns[id]
    activeRuns[id] = run
    return (false, false, previous)
  }

  private func unregister(_ run: ActiveDownload, for id: String) {
    lock.lock()
    if activeRuns[id] === run {
      activeRuns.removeValue(forKey: id)
    }
    lock.unlock()
  }

  private func recordCancelledBeforeStart(_ id: String) {
    guard cancelledBeforeStartSet.insert(id).inserted else { return }
    cancelledBeforeStartOrder.append(id)
    if cancelledBeforeStartOrder.count > Self.maxCancelledBeforeStartCount {
      let oldest = cancelledBeforeStartOrder.removeFirst()
      cancelledBeforeStartSet.remove(oldest)
    }
  }

  private func recordPausedBeforeStart(_ id: String) {
    guard pausedBeforeStartSet.insert(id).inserted else { return }
    pausedBeforeStartOrder.append(id)
    if pausedBeforeStartOrder.count > Self.maxCancelledBeforeStartCount {
      let oldest = pausedBeforeStartOrder.removeFirst()
      pausedBeforeStartSet.remove(oldest)
    }
  }
}

// MARK: - Header-only URL probe (cancels before any response body is buffered)

private struct ProbeResult {
  let resolvedURL: URL
  let totalBytes: Int64
  let supportsRanges: Bool
  let etag: String?
}

private final class ProbeOperation: NSObject, URLSessionDataDelegate, @unchecked Sendable {
  private let sourceURL: URL
  private let expectedBytes: Int64?
  private let lock = NSLock()
  private var finished = false
  private var cancelError: Error?
  private var continuation: CheckedContinuation<ProbeResult, Error>?
  private var session: URLSession?
  private var task: URLSessionDataTask?

  init(sourceURL: URL, expectedBytes: Int64?) {
    self.sourceURL = sourceURL
    self.expectedBytes = expectedBytes
  }

  func run() async throws -> ProbeResult {
    var request = URLRequest(url: sourceURL)
    request.httpMethod = "GET"
    request.setValue("bytes=0-0", forHTTPHeaderField: "Range")
    request.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
    request.setValue(FastModelDownloader.userAgent, forHTTPHeaderField: "User-Agent")
    request.timeoutInterval = FastModelDownloader.probeTimeoutSeconds

    let queue = OperationQueue()
    queue.name = "com.openwhispr.fast-model-downloader.probe"
    queue.qualityOfService = .userInitiated
    queue.maxConcurrentOperationCount = 1

    let config = URLSessionConfiguration.ephemeral
    config.requestCachePolicy = .reloadIgnoringLocalCacheData
    config.urlCache = nil
    config.waitsForConnectivity = false
    config.timeoutIntervalForRequest = FastModelDownloader.probeTimeoutSeconds
    config.timeoutIntervalForResource = FastModelDownloader.probeTimeoutSeconds

    let urlSession = URLSession(configuration: config, delegate: self, delegateQueue: queue)
    let dataTask = urlSession.dataTask(with: request)

    return try await withCheckedThrowingContinuation { continuation in
      lock.lock()
      if finished {
        let earlyError = cancelError ?? FastModelDownloader.DownloadError.cancelled
        lock.unlock()
        urlSession.invalidateAndCancel()
        continuation.resume(throwing: earlyError)
        return
      }
      self.continuation = continuation
      self.session = urlSession
      self.task = dataTask
      lock.unlock()
      dataTask.resume()
    }
  }

  func cancel(with error: Error) {
    let currentTask: URLSessionDataTask?
    let currentSession: URLSession?
    let cont: CheckedContinuation<ProbeResult, Error>?
    lock.lock()
    currentTask = task
    currentSession = session
    task = nil
    session = nil
    if finished {
      cont = nil
    } else {
      finished = true
      cancelError = error
      cont = continuation
      continuation = nil
    }
    lock.unlock()

    currentTask?.cancel()
    currentSession?.invalidateAndCancel()
    cont?.resume(throwing: error)
  }

  func urlSession(
    _ session: URLSession,
    dataTask: URLSessionDataTask,
    didReceive response: URLResponse,
    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
  ) {
    // Always cancel immediately after headers so zero body bytes are buffered even on a 200 OK.
    completionHandler(.cancel)

    guard let http = response as? HTTPURLResponse else {
      finish(.failure(FastModelDownloader.DownloadError.httpStatus(0)))
      return
    }
    if FastModelDownloader.isRateLimited(http.statusCode) {
      finish(.failure(FastModelDownloader.DownloadError.rateLimited(http.statusCode)))
      return
    }
    if http.statusCode < 200 || http.statusCode >= 300 {
      finish(.failure(FastModelDownloader.DownloadError.httpStatus(http.statusCode)))
      return
    }
    if let contentType = http.value(forHTTPHeaderField: "Content-Type")?.lowercased(),
      contentType.contains("text/html")
    {
      finish(.failure(FastModelDownloader.DownloadError.rateLimited(http.statusCode)))
      return
    }

    let resolvedURL = http.url ?? sourceURL
    let etag = http.value(forHTTPHeaderField: "ETag")?.trimmingCharacters(in: .whitespacesAndNewlines)

    if http.statusCode == 206 {
      if let rangeTotal = FastModelDownloader.parseContentRangeTotal(
        http.value(forHTTPHeaderField: "Content-Range")
      ) {
        finish(
          .success(
            ProbeResult(
              resolvedURL: resolvedURL,
              totalBytes: rangeTotal,
              supportsRanges: true,
              etag: etag
            )
          )
        )
        return
      }
      // 206 without a parseable Content-Range total must NOT read Content-Length (which is 1 for bytes=0-0).
      finish(
        .success(
          ProbeResult(
            resolvedURL: resolvedURL,
            totalBytes: expectedBytes ?? 0,
            supportsRanges: false,
            etag: etag
          )
        )
      )
      return
    }

    if http.statusCode == 200 {
      let total: Int64
      if FastModelDownloader.hasCompressedContentEncoding(http) {
        total = expectedBytes ?? 0
      } else {
        let lengthHeader = http.value(forHTTPHeaderField: "Content-Length")
          .flatMap(Int64.init)
          .flatMap { $0 > 0 ? $0 : nil }
        total = lengthHeader
          ?? (http.expectedContentLength > 0 ? http.expectedContentLength : (expectedBytes ?? 0))
      }
      finish(
        .success(
          ProbeResult(
            resolvedURL: resolvedURL,
            totalBytes: total,
            supportsRanges: false,
            etag: etag
          )
        )
      )
      return
    }

    finish(
      .success(
        ProbeResult(
          resolvedURL: resolvedURL,
          totalBytes: expectedBytes ?? 0,
          supportsRanges: false,
          etag: etag
        )
      )
    )
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    if let error {
      finish(.failure(error))
    } else {
      finish(.failure(FastModelDownloader.DownloadError.httpStatus(0)))
    }
  }

  private func finish(_ result: Result<ProbeResult, Error>) {
    let currentSession: URLSession?
    let cont: CheckedContinuation<ProbeResult, Error>?
    lock.lock()
    currentSession = session
    session = nil
    task = nil
    if finished {
      cont = nil
    } else {
      finished = true
      cont = continuation
      continuation = nil
    }
    lock.unlock()

    currentSession?.invalidateAndCancel()
    cont?.resume(with: result)
  }
}

// MARK: - Single download execution

private final class ActiveDownload: NSObject, URLSessionDataDelegate, @unchecked Sendable {
  private enum TerminationMode {
    case cancel
    case backgroundPause
    case abort
  }

  private final class PartTaskState {
    let partIndex: Int
    var cursor: Int64
    let end: Int64
    var lastDataTime: TimeInterval
    var headersValidated = false
    var continuation: CheckedContinuation<Void, Error>?
    var finished = false

    init(partIndex: Int, cursor: Int64, end: Int64, now: TimeInterval) {
      self.partIndex = partIndex
      self.cursor = cursor
      self.end = end
      self.lastDataTime = now
    }
  }

  private let sourceURL: URL
  private let destination: URL
  private let partialURL: URL
  private let checkpointURL: URL
  private let expectedBytes: Int64?
  private let parallelThresholdBytes: Int64
  private let onProgress: @Sendable (Int64, Int64) -> Void

  // Lock ordering: always acquire `fileLock` before `stateLock` when both are needed.
  private let fileLock = NSLock()
  private let stateLock = NSLock()
  private var cancelled = false
  private var pausedForBackground = false
  private var aborted = false
  private var fd: Int32 = -1
  private var checkpoint: FastModelDownloader.Checkpoint?
  private var totalWritten: Int64 = 0
  private var bytesSinceCheckpoint: Int64 = 0
  private var lastProgressSentAt: TimeInterval = 0
  private var taskStates: [Int: PartTaskState] = [:]
  private var activeTasks: [Int: URLSessionDataTask] = [:]
  private var stalledTaskIds: Set<Int> = []
  private var activeProbes: [ObjectIdentifier: ProbeOperation] = [:]
  private var singleStreamCursor: Int64 = 0
  private var singleStreamExpected: Int64 = 0
  private var session: URLSession?
  private var sessionInvalidated = false
  private var invalidationWaiters: [CheckedContinuation<Void, Never>] = []
  private var teardownComplete = false
  private var teardownWaiters: [CheckedContinuation<Void, Never>] = []
  private var stallTimer: DispatchSourceTimer?

  init(
    sourceURL: URL,
    destination: URL,
    expectedBytes: Int64?,
    parallelThresholdBytes: Int64,
    onProgress: @escaping @Sendable (Int64, Int64) -> Void
  ) {
    self.sourceURL = sourceURL
    self.destination = destination
    self.partialURL = FastModelDownloader.partialFileURL(for: destination)
    self.checkpointURL = FastModelDownloader.partsCheckpointURL(for: destination)
    self.expectedBytes = expectedBytes
    self.parallelThresholdBytes = parallelThresholdBytes
    self.onProgress = onProgress
  }

  func cancel() {
    terminate(with: .cancelled, mode: .cancel)
  }

  func pauseForBackground() {
    terminate(with: .backgroundPaused, mode: .backgroundPause)
    persistCheckpoint()
  }

  func waitForTeardown() async {
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      stateLock.lock()
      if teardownComplete {
        stateLock.unlock()
        continuation.resume()
        return
      }
      teardownWaiters.append(continuation)
      stateLock.unlock()
    }
  }

  private func markTeardownComplete() {
    stateLock.lock()
    if teardownComplete {
      stateLock.unlock()
      return
    }
    teardownComplete = true
    let waiters = teardownWaiters
    teardownWaiters.removeAll()
    stateLock.unlock()
    for waiter in waiters {
      waiter.resume()
    }
  }

  private func terminate(
    with error: FastModelDownloader.DownloadError,
    mode: TerminationMode
  ) {
    stateLock.lock()
    switch mode {
    case .cancel:
      cancelled = true
    case .backgroundPause:
      pausedForBackground = true
    case .abort:
      aborted = true
    }
    let tasks = Array(activeTasks.values)
    let states = Array(taskStates.values)
    let probes = Array(activeProbes.values)
    let currentSession = session
    activeTasks.removeAll()
    taskStates.removeAll()
    stalledTaskIds.removeAll()
    activeProbes.removeAll()
    let timer = stallTimer
    stallTimer = nil
    stateLock.unlock()

    timer?.cancel()
    for probe in probes {
      probe.cancel(with: error)
    }
    for task in tasks {
      task.cancel()
    }
    for state in states {
      finish(state: state, result: .failure(error))
    }
    currentSession?.invalidateAndCancel()
  }

  func execute() async throws {
    defer { markTeardownComplete() }

    try checkNotCancelled()
    try FileManager.default.createDirectory(
      at: destination.deletingLastPathComponent(),
      withIntermediateDirectories: true
    )

    let queue = OperationQueue()
    queue.name = "com.openwhispr.fast-model-downloader"
    queue.qualityOfService = .userInitiated
    queue.maxConcurrentOperationCount = 1

    let config = URLSessionConfiguration.default
    config.requestCachePolicy = .reloadIgnoringLocalCacheData
    config.urlCache = nil
    config.httpMaximumConnectionsPerHost = max(8, FastModelDownloader.defaultParallelStreams * 2)
    config.waitsForConnectivity = true
    config.timeoutIntervalForRequest = 60
    config.timeoutIntervalForResource = 60 * 60

    let urlSession = URLSession(configuration: config, delegate: self, delegateQueue: queue)
    stateLock.withLock {
      session = urlSession
    }

    do {
      try checkNotCancelled()
      let probe = try await probeURLWithRetries()
      try checkNotCancelled()

      if let expected = expectedBytes, probe.totalBytes > 0, probe.totalBytes != expected {
        throw FastModelDownloader.DownloadError.incomplete(expected: expected, actual: probe.totalBytes)
      }

      if probe.supportsRanges && probe.totalBytes >= parallelThresholdBytes {
        try await downloadParallel(probe: probe, session: urlSession)
        let incompleteRemaining: Int64 = stateLock.withLock {
          guard let cp = checkpoint else { return probe.totalBytes }
          return cp.parts.reduce(0) { sum, part in
            part.isComplete ? sum : sum + max(0, part.end - part.cursor + 1)
          }
        }
        if incompleteRemaining > 0 {
          throw FastModelDownloader.DownloadError.incomplete(
            expected: probe.totalBytes,
            actual: max(0, probe.totalBytes - incompleteRemaining)
          )
        }
      } else {
        try await downloadSingleStream(
          initialURL: probe.resolvedURL,
          expectedTotal: probe.totalBytes,
          session: urlSession
        )
      }

      try checkNotCancelled()
      await teardown(session: urlSession, queue: queue, flushBeforeClose: true)
      try checkNotCancelled()

      let fm = FileManager.default
      let finalAttrs = try fm.attributesOfItem(atPath: partialURL.path)
      let actualSize = (finalAttrs[.size] as? NSNumber)?.int64Value ?? 0
      let targetSize = expectedBytes ?? (probe.totalBytes > 0 ? probe.totalBytes : actualSize)
      if targetSize > 0 && actualSize != targetSize {
        try? fm.removeItem(at: partialURL)
        try? fm.removeItem(at: checkpointURL)
        throw FastModelDownloader.DownloadError.incomplete(expected: targetSize, actual: actualSize)
      }

      if fm.fileExists(atPath: destination.path) {
        _ = try fm.replaceItemAt(destination, withItemAt: partialURL)
      } else {
        try fm.moveItem(at: partialURL, to: destination)
      }
      try? fm.removeItem(at: checkpointURL)
      onProgress(actualSize, targetSize > 0 ? targetSize : actualSize)
    } catch {
      await teardown(session: urlSession, queue: queue, flushBeforeClose: false)
      throw error
    }
  }

  private func teardown(
    session urlSession: URLSession,
    queue: OperationQueue,
    flushBeforeClose: Bool
  ) async {
    stopStallWatchdog()
    await invalidateSessionAndDrain(urlSession, queue: queue)
    if isPausedForBackground() && !isCancelled() {
      persistCheckpoint()
    } else if flushBeforeClose {
      flushOpenFile()
    }
    closeFile()
  }

  private func invalidateSessionAndDrain(
    _ urlSession: URLSession,
    queue: OperationQueue
  ) async {
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      stateLock.lock()
      if sessionInvalidated {
        stateLock.unlock()
        continuation.resume()
        return
      }
      invalidationWaiters.append(continuation)
      stateLock.unlock()
      urlSession.invalidateAndCancel()
    }
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      queue.addBarrierBlock {
        continuation.resume()
      }
    }
  }

  private func probeURLWithRetries() async throws -> ProbeResult {
    var attempt = 0
    while true {
      try checkNotCancelled()
      do {
        return try await probeURL()
      } catch let error as FastModelDownloader.DownloadError {
        switch error {
        case .cancelled, .backgroundPaused, .rateLimited, .ioFailure, .invalidURL:
          throw error
        case .httpStatus(let code) where (400..<500).contains(code):
          throw error
        default:
          break
        }
        try checkNotCancelled()
        attempt += 1
        if attempt > FastModelDownloader.maxPartRetries { throw error }
        try await retryBackoff(attempt: attempt)
      } catch {
        try checkNotCancelled()
        attempt += 1
        if attempt > FastModelDownloader.maxPartRetries { throw error }
        try await retryBackoff(attempt: attempt)
      }
    }
  }

  private func probeURL() async throws -> ProbeResult {
    try checkNotCancelled()
    let probe = ProbeOperation(sourceURL: sourceURL, expectedBytes: expectedBytes)
    let key = ObjectIdentifier(probe)

    try stateLock.withLock {
      if cancelled { throw FastModelDownloader.DownloadError.cancelled }
      if pausedForBackground { throw FastModelDownloader.DownloadError.backgroundPaused }
      if aborted || Task.isCancelled { throw FastModelDownloader.DownloadError.cancelled }
      activeProbes[key] = probe
    }
    defer {
      _ = stateLock.withLock {
        activeProbes.removeValue(forKey: key)
      }
    }

    return try await probe.run()
  }

  private func downloadParallel(probe: ProbeResult, session: URLSession) async throws {
    let totalBytes = probe.totalBytes
    let initialCheckpoint = loadOrCreateCheckpoint(totalBytes: totalBytes, etag: probe.etag)
    try openAndPreallocateFile(size: totalBytes, resuming: initialCheckpoint.resuming)

    stateLock.withLock {
      checkpoint = initialCheckpoint.value
      totalWritten = initialCheckpoint.value.parts.reduce(0) { $0 + $1.completedBytes }
      lastProgressSentAt = 0
    }
    if !initialCheckpoint.resuming {
      persistCheckpoint()
    }

    emitProgressIfDue(totalBytes: totalBytes, force: true)
    startStallWatchdog()

    let resolvedBox = URLBox(probe.resolvedURL)
    let partCount = initialCheckpoint.value.parts.count

    try await withThrowingTaskGroup(of: Void.self) { group in
      for index in 0..<partCount {
        group.addTask { [weak self] in
          guard let self else { return }
          try await self.downloadPartWithRetries(
            partIndex: index,
            resolvedBox: resolvedBox,
            session: session
          )
        }
      }
      do {
        try await group.waitForAll()
      } catch {
        group.cancelAll()
        self.terminate(with: .cancelled, mode: .abort)
        throw error
      }
    }
  }

  private func downloadPartWithRetries(
    partIndex: Int,
    resolvedBox: URLBox,
    session: URLSession
  ) async throws {
    let maxTotalRetries = FastModelDownloader.maxPartRetries * 4
    var consecutiveFailures = 0
    var totalRetries = 0
    while true {
      try checkNotCancelled()
      let range = currentPartRange(partIndex)
      if range.isComplete { return }
      let cursorBefore = range.cursor

      do {
        try await runPartRangeTask(
          partIndex: partIndex,
          url: resolvedBox.url,
          start: range.cursor,
          end: range.end,
          session: session
        )
        persistCheckpoint()
        return
      } catch let error as FastModelDownloader.DownloadError {
        if case .cancelled = error { throw error }
        if case .backgroundPaused = error { throw error }
        if case .rateLimited = error { throw error }
        if case .ioFailure = error { throw error }
        if case .httpStatus(404) = error { throw error }
        try checkNotCancelled()
        if currentPartRange(partIndex).cursor > cursorBefore {
          consecutiveFailures = 0
        }
        consecutiveFailures += 1
        totalRetries += 1
        if consecutiveFailures > FastModelDownloader.maxPartRetries || totalRetries > maxTotalRetries {
          throw error
        }
        try await refreshResolvedURL(into: resolvedBox)
        try await retryBackoff(attempt: consecutiveFailures)
      } catch {
        try checkNotCancelled()
        if currentPartRange(partIndex).cursor > cursorBefore {
          consecutiveFailures = 0
        }
        consecutiveFailures += 1
        totalRetries += 1
        if consecutiveFailures > FastModelDownloader.maxPartRetries || totalRetries > maxTotalRetries {
          throw error
        }
        try await refreshResolvedURL(into: resolvedBox)
        try await retryBackoff(attempt: consecutiveFailures)
      }
    }
  }

  private func runPartRangeTask(
    partIndex: Int,
    url: URL,
    start: Int64,
    end: Int64,
    session: URLSession
  ) async throws {
    var request = URLRequest(url: url)
    request.httpMethod = "GET"
    request.setValue("bytes=\(start)-\(end)", forHTTPHeaderField: "Range")
    request.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
    request.setValue(FastModelDownloader.userAgent, forHTTPHeaderField: "User-Agent")

    let task = session.dataTask(with: request)
    let state = PartTaskState(partIndex: partIndex, cursor: start, end: end, now: Self.uptime)

    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
      stateLock.lock()
      if cancelled {
        stateLock.unlock()
        continuation.resume(throwing: FastModelDownloader.DownloadError.cancelled)
        return
      }
      if pausedForBackground {
        stateLock.unlock()
        continuation.resume(throwing: FastModelDownloader.DownloadError.backgroundPaused)
        return
      }
      if aborted || Task.isCancelled {
        stateLock.unlock()
        continuation.resume(throwing: FastModelDownloader.DownloadError.cancelled)
        return
      }
      state.continuation = continuation
      taskStates[task.taskIdentifier] = state
      activeTasks[task.taskIdentifier] = task
      stateLock.unlock()
      task.resume()
    }
  }

  private func downloadSingleStream(
    initialURL: URL,
    expectedTotal: Int64,
    session: URLSession
  ) async throws {
    try? FileManager.default.removeItem(at: checkpointURL)
    startStallWatchdog()

    var currentURL = initialURL
    var currentExpected = expectedTotal
    var attempt = 0

    while true {
      try checkNotCancelled()
      try openAndTruncateFile()

      stateLock.withLock {
        checkpoint = nil
        totalWritten = 0
        singleStreamCursor = 0
        singleStreamExpected = currentExpected
        lastProgressSentAt = 0
      }

      do {
        try await runSingleStreamTask(
          url: currentURL,
          expectedTotal: currentExpected,
          session: session
        )
        return
      } catch let error as FastModelDownloader.DownloadError {
        if case .cancelled = error { throw error }
        if case .backgroundPaused = error { throw error }
        if case .rateLimited = error { throw error }
        if case .ioFailure = error { throw error }
        if case .httpStatus(404) = error { throw error }
        try checkNotCancelled()
        attempt += 1
        if attempt > FastModelDownloader.maxPartRetries { throw error }
        if let refreshed = try await refreshProbeForRetry() {
          currentURL = refreshed.resolvedURL
          if refreshed.totalBytes > 0 {
            currentExpected = refreshed.totalBytes
          }
        }
        try await retryBackoff(attempt: attempt)
      } catch {
        try checkNotCancelled()
        attempt += 1
        if attempt > FastModelDownloader.maxPartRetries { throw error }
        if let refreshed = try await refreshProbeForRetry() {
          currentURL = refreshed.resolvedURL
          if refreshed.totalBytes > 0 {
            currentExpected = refreshed.totalBytes
          }
        }
        try await retryBackoff(attempt: attempt)
      }
    }
  }

  private func runSingleStreamTask(
    url: URL,
    expectedTotal: Int64,
    session: URLSession
  ) async throws {
    var request = URLRequest(url: url)
    request.httpMethod = "GET"
    request.setValue("identity", forHTTPHeaderField: "Accept-Encoding")
    request.setValue(FastModelDownloader.userAgent, forHTTPHeaderField: "User-Agent")

    let task = session.dataTask(with: request)
    let state = PartTaskState(
      partIndex: -1,
      cursor: 0,
      end: max(0, expectedTotal - 1),
      now: Self.uptime
    )

    try await withCheckedThrowingContinuation { (continuation: CheckedContinuation<Void, Error>) in
      stateLock.lock()
      if cancelled {
        stateLock.unlock()
        continuation.resume(throwing: FastModelDownloader.DownloadError.cancelled)
        return
      }
      if pausedForBackground {
        stateLock.unlock()
        continuation.resume(throwing: FastModelDownloader.DownloadError.backgroundPaused)
        return
      }
      if aborted || Task.isCancelled {
        stateLock.unlock()
        continuation.resume(throwing: FastModelDownloader.DownloadError.cancelled)
        return
      }
      state.continuation = continuation
      taskStates[task.taskIdentifier] = state
      activeTasks[task.taskIdentifier] = task
      stateLock.unlock()
      task.resume()
    }
  }

  private func refreshResolvedURL(into resolvedBox: URLBox) async throws {
    if let refreshed = try await refreshProbeForRetry() {
      resolvedBox.url = refreshed.resolvedURL
    }
  }

  /// Refreshes the signed CDN redirect URL between retries while propagating terminal errors.
  private func refreshProbeForRetry() async throws -> ProbeResult? {
    do {
      return try await probeURL()
    } catch let error as FastModelDownloader.DownloadError {
      switch error {
      case .cancelled, .backgroundPaused, .rateLimited:
        throw error
      default:
        return nil
      }
    } catch {
      try checkNotCancelled()
      return nil
    }
  }

  private func retryBackoff(attempt: Int) async throws {
    do {
      try await Task.sleep(nanoseconds: UInt64(min(4, attempt)) * 500_000_000)
    } catch {
      try checkNotCancelled()
      throw FastModelDownloader.DownloadError.cancelled
    }
    try checkNotCancelled()
  }

  // MARK: - URLSessionDataDelegate

  func urlSession(_ session: URLSession, didBecomeInvalidWithError error: Error?) {
    stateLock.lock()
    sessionInvalidated = true
    let waiters = invalidationWaiters
    invalidationWaiters.removeAll()
    stateLock.unlock()
    for waiter in waiters {
      waiter.resume()
    }
  }

  func urlSession(
    _ session: URLSession,
    dataTask: URLSessionDataTask,
    didReceive response: URLResponse,
    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
  ) {
    stateLock.lock()
    let state = taskStates[dataTask.taskIdentifier]
    let stopNow = cancelled || pausedForBackground || aborted
    let expectedPartTotal = checkpoint?.totalBytes
    stateLock.unlock()
    guard let state, !stopNow else {
      completionHandler(.cancel)
      return
    }

    guard let http = response as? HTTPURLResponse else {
      completionHandler(.cancel)
      failTask(
        id: dataTask.taskIdentifier,
        state: state,
        error: FastModelDownloader.DownloadError.httpStatus(0)
      )
      return
    }

    if FastModelDownloader.isRateLimited(http.statusCode) {
      completionHandler(.cancel)
      failTask(
        id: dataTask.taskIdentifier,
        state: state,
        error: FastModelDownloader.DownloadError.rateLimited(http.statusCode)
      )
      return
    }

    let expectedStatusOK =
      state.partIndex >= 0
      ? (http.statusCode == 206)
      : (http.statusCode >= 200 && http.statusCode < 300)
    if !expectedStatusOK {
      completionHandler(.cancel)
      failTask(
        id: dataTask.taskIdentifier,
        state: state,
        error: FastModelDownloader.DownloadError.httpStatus(http.statusCode)
      )
      return
    }

    if let contentType = http.value(forHTTPHeaderField: "Content-Type")?.lowercased(),
      contentType.contains("text/html")
    {
      completionHandler(.cancel)
      failTask(
        id: dataTask.taskIdentifier,
        state: state,
        error: FastModelDownloader.DownloadError.rateLimited(http.statusCode)
      )
      return
    }

    if state.partIndex >= 0 {
      guard let rangeHeader = http.value(forHTTPHeaderField: "Content-Range"),
        let parsed = FastModelDownloader.parseContentRange(rangeHeader),
        parsed.start == state.cursor,
        parsed.end >= state.cursor,
        expectedPartTotal == nil || parsed.total == nil || parsed.total == expectedPartTotal
      else {
        completionHandler(.cancel)
        failTask(
          id: dataTask.taskIdentifier,
          state: state,
          error: FastModelDownloader.DownloadError.incomplete(
            expected: max(0, state.end - state.cursor + 1),
            actual: 0
          )
        )
        return
      }
    }

    stateLock.lock()
    state.headersValidated = true
    state.lastDataTime = Self.uptime
    if state.partIndex < 0 && singleStreamExpected == 0 && http.statusCode == 200
      && !FastModelDownloader.hasCompressedContentEncoding(http)
      && http.expectedContentLength > 0
    {
      singleStreamExpected = http.expectedContentLength
    }
    stateLock.unlock()
    completionHandler(.allow)
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    guard !data.isEmpty else { return }

    stateLock.lock()
    if cancelled || pausedForBackground || aborted {
      stateLock.unlock()
      dataTask.cancel()
      return
    }
    guard let state = taskStates[dataTask.taskIdentifier], state.headersValidated else {
      stateLock.unlock()
      return
    }
    let descriptor = fd
    let writeOffset = state.partIndex >= 0 ? state.cursor : singleStreamCursor
    let remainingInPart =
      state.partIndex >= 0 ? max(0, state.end - state.cursor + 1) : Int64(data.count)
    let expectedSingleTotal = singleStreamExpected
    stateLock.unlock()

    guard descriptor >= 0 else { return }

    if state.partIndex >= 0 && Int64(data.count) > remainingInPart {
      dataTask.cancel()
      failTask(
        id: dataTask.taskIdentifier,
        state: state,
        error: FastModelDownloader.DownloadError.incomplete(
          expected: remainingInPart,
          actual: Int64(data.count)
        )
      )
      return
    }
    if state.partIndex < 0 && expectedSingleTotal > 0
      && writeOffset + Int64(data.count) > expectedSingleTotal
    {
      dataTask.cancel()
      failTask(
        id: dataTask.taskIdentifier,
        state: state,
        error: FastModelDownloader.DownloadError.incomplete(
          expected: expectedSingleTotal,
          actual: writeOffset + Int64(data.count)
        )
      )
      return
    }

    do {
      try FastModelDownloader.pwriteAll(fd: descriptor, data: data, offset: writeOffset)
    } catch {
      dataTask.cancel()
      failTask(id: dataTask.taskIdentifier, state: state, error: error)
      return
    }

    let writtenCount = Int64(data.count)
    var shouldFlushCheckpoint = false
    var progressTotal: Int64 = 0

    stateLock.lock()
    state.lastDataTime = Self.uptime
    if state.partIndex >= 0 {
      state.cursor += writtenCount
      if state.partIndex < (checkpoint?.parts.count ?? 0) {
        checkpoint?.parts[state.partIndex].cursor = state.cursor
        progressTotal = checkpoint?.totalBytes ?? 0
      }
      bytesSinceCheckpoint += writtenCount
      if bytesSinceCheckpoint >= FastModelDownloader.checkpointFlushStepBytes {
        bytesSinceCheckpoint = 0
        shouldFlushCheckpoint = true
      }
    } else {
      singleStreamCursor += writtenCount
      progressTotal = singleStreamExpected
    }
    totalWritten += writtenCount
    stateLock.unlock()

    if shouldFlushCheckpoint {
      persistCheckpoint()
    }
    emitProgressIfDue(totalBytes: progressTotal, force: false)
  }

  func urlSession(_ session: URLSession, task: URLSessionTask, didCompleteWithError error: Error?) {
    stateLock.lock()
    let state = taskStates.removeValue(forKey: task.taskIdentifier)
    activeTasks.removeValue(forKey: task.taskIdentifier)
    let wasStalled = stalledTaskIds.remove(task.taskIdentifier) != nil
    let wasCancelled = cancelled
    let wasBackgroundPaused = pausedForBackground
    let wasAborted = aborted
    let currentSingleCursor = singleStreamCursor
    let currentSingleExpected = singleStreamExpected
    stateLock.unlock()

    guard let state else { return }

    if wasCancelled {
      finish(state: state, result: .failure(FastModelDownloader.DownloadError.cancelled))
      return
    }
    if wasBackgroundPaused {
      finish(state: state, result: .failure(FastModelDownloader.DownloadError.backgroundPaused))
      return
    }
    if wasAborted {
      finish(state: state, result: .failure(FastModelDownloader.DownloadError.cancelled))
      return
    }

    if let error {
      if wasStalled {
        finish(state: state, result: .failure(FastModelDownloader.DownloadError.stalled))
      } else {
        let nsErr = error as NSError
        if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled {
          finish(state: state, result: .failure(FastModelDownloader.DownloadError.cancelled))
        } else {
          finish(state: state, result: .failure(error))
        }
      }
      return
    }

    if state.partIndex >= 0 && state.cursor <= state.end {
      finish(
        state: state,
        result: .failure(
          FastModelDownloader.DownloadError.incomplete(
            expected: state.end - state.cursor + 1,
            actual: 0
          )
        )
      )
      return
    }

    if state.partIndex < 0 && currentSingleExpected > 0
      && currentSingleCursor != currentSingleExpected
    {
      finish(
        state: state,
        result: .failure(
          FastModelDownloader.DownloadError.incomplete(
            expected: currentSingleExpected,
            actual: currentSingleCursor
          )
        )
      )
      return
    }

    finish(state: state, result: .success(()))
  }

  // MARK: - File, Checkpoint & Watchdog Helpers

  private func loadOrCreateCheckpoint(
    totalBytes: Int64,
    etag: String?
  ) -> (value: FastModelDownloader.Checkpoint, resuming: Bool) {
    if let data = try? Data(contentsOf: checkpointURL),
      let saved = try? JSONDecoder().decode(FastModelDownloader.Checkpoint.self, from: data),
      FastModelDownloader.isValidCheckpoint(
        saved,
        expectedURL: sourceURL.absoluteString,
        expectedTotalBytes: totalBytes,
        expectedETag: etag
      ),
      let attrs = try? FileManager.default.attributesOfItem(atPath: partialURL.path),
      let fileSize = (attrs[.size] as? NSNumber)?.int64Value,
      fileSize == totalBytes
    {
      return (saved, true)
    }

    let fresh = FastModelDownloader.Checkpoint(
      url: sourceURL.absoluteString,
      totalBytes: totalBytes,
      etag: etag,
      parts: FastModelDownloader.makePartitions(
        totalBytes: totalBytes,
        parallelThresholdBytes: parallelThresholdBytes
      )
    )
    return (fresh, false)
  }

  private static func flushDescriptor(_ descriptor: Int32) {
    #if os(macOS) || os(iOS) || os(tvOS) || os(watchOS)
    if Darwin.fcntl(descriptor, F_BARRIERFSYNC) == 0 {
      return
    }
    #endif
    _ = Darwin.fsync(descriptor)
  }

  private func flushOpenFile() {
    fileLock.lock()
    defer { fileLock.unlock() }
    let descriptor = stateLock.withLock { fd }
    if descriptor >= 0 {
      Self.flushDescriptor(descriptor)
    }
  }

  private func persistCheckpoint() {
    fileLock.lock()
    defer { fileLock.unlock() }

    let (descriptor, snapshot, isAlreadyCancelled): (Int32, FastModelDownloader.Checkpoint?, Bool) =
      stateLock.withLock {
        (fd, checkpoint, cancelled)
      }
    guard !isAlreadyCancelled, descriptor >= 0, let snapshot else { return }

    Self.flushDescriptor(descriptor)
    guard let data = try? JSONEncoder().encode(snapshot) else { return }
    try? data.write(to: checkpointURL, options: .atomic)
  }

  private func openAndPreallocateFile(size: Int64, resuming: Bool) throws {
    fileLock.lock()
    defer { fileLock.unlock() }

    let flags: Int32 = resuming ? (O_RDWR | O_CREAT) : (O_RDWR | O_CREAT | O_TRUNC)
    let descriptor = Darwin.open(partialURL.path, flags, S_IRUSR | S_IWUSR | S_IRGRP | S_IROTH)
    guard descriptor >= 0 else {
      throw FastModelDownloader.DownloadError.ioFailure(String(cString: strerror(errno)))
    }
    if !resuming {
      if Darwin.ftruncate(descriptor, off_t(size)) != 0 {
        let err = String(cString: strerror(errno))
        Darwin.close(descriptor)
        throw FastModelDownloader.DownloadError.ioFailure(err)
      }
    }
    let previous = stateLock.withLock { () -> Int32 in
      let old = fd
      fd = descriptor
      return old
    }
    if previous >= 0 {
      Darwin.close(previous)
    }
  }

  private func openAndTruncateFile() throws {
    fileLock.lock()
    defer { fileLock.unlock() }

    let descriptor = Darwin.open(
      partialURL.path,
      O_RDWR | O_CREAT | O_TRUNC,
      S_IRUSR | S_IWUSR | S_IRGRP | S_IROTH
    )
    guard descriptor >= 0 else {
      throw FastModelDownloader.DownloadError.ioFailure(String(cString: strerror(errno)))
    }
    let previous = stateLock.withLock { () -> Int32 in
      let old = fd
      fd = descriptor
      return old
    }
    if previous >= 0 {
      Darwin.close(previous)
    }
  }

  private func closeFile() {
    fileLock.lock()
    defer { fileLock.unlock() }

    let descriptor = stateLock.withLock { () -> Int32 in
      let current = fd
      fd = -1
      return current
    }
    if descriptor >= 0 {
      Darwin.close(descriptor)
    }
  }

  private func currentPartRange(_ index: Int) -> FastModelDownloader.PartRange {
    stateLock.lock()
    defer { stateLock.unlock() }
    return checkpoint!.parts[index]
  }

  private func failTask(id: Int, state: PartTaskState, error: Error) {
    stateLock.lock()
    taskStates.removeValue(forKey: id)
    activeTasks.removeValue(forKey: id)
    stalledTaskIds.remove(id)
    stateLock.unlock()
    finish(state: state, result: .failure(error))
  }

  private func finish(state: PartTaskState, result: Result<Void, Error>) {
    stateLock.lock()
    guard !state.finished else {
      stateLock.unlock()
      return
    }
    state.finished = true
    let cont = state.continuation
    state.continuation = nil
    stateLock.unlock()
    cont?.resume(with: result)
  }

  private func emitProgressIfDue(totalBytes: Int64, force: Bool) {
    let now = Self.uptime
    stateLock.lock()
    let elapsed = now - lastProgressSentAt
    guard force || elapsed >= FastModelDownloader.progressThrottleSeconds else {
      stateLock.unlock()
      return
    }
    lastProgressSentAt = now
    let written = totalWritten
    stateLock.unlock()
    onProgress(written, totalBytes)
  }

  private func startStallWatchdog() {
    let timer = DispatchSource.makeTimerSource(queue: DispatchQueue.global(qos: .utility))
    timer.schedule(deadline: .now() + 5, repeating: 5)
    timer.setEventHandler { [weak self] in
      self?.checkStalledTasks()
    }
    let previous: DispatchSourceTimer? = stateLock.withLock {
      let old = stallTimer
      stallTimer = timer
      return old
    }
    previous?.cancel()
    timer.resume()
  }

  private func stopStallWatchdog() {
    let timer: DispatchSourceTimer? = stateLock.withLock {
      let old = stallTimer
      stallTimer = nil
      return old
    }
    timer?.cancel()
  }

  private func checkStalledTasks() {
    let now = Self.uptime
    stateLock.lock()
    var stalledTasks: [URLSessionDataTask] = []
    for (taskId, state) in taskStates {
      let timeout =
        state.partIndex >= 0
        ? FastModelDownloader.partStallTimeoutSeconds
        : FastModelDownloader.singleStreamStallTimeoutSeconds
      if now - state.lastDataTime >= timeout,
        let task = activeTasks[taskId]
      {
        stalledTaskIds.insert(taskId)
        stalledTasks.append(task)
      }
    }
    stateLock.unlock()
    for task in stalledTasks {
      task.cancel()
    }
  }

  private func isCancelled() -> Bool {
    stateLock.withLock { cancelled }
  }

  private func isPausedForBackground() -> Bool {
    stateLock.withLock { pausedForBackground }
  }

  private func checkNotCancelled() throws {
    let (isCancelled, isPaused, isAborted) = stateLock.withLock {
      (cancelled, pausedForBackground, aborted)
    }
    if isCancelled {
      throw FastModelDownloader.DownloadError.cancelled
    }
    if isPaused {
      throw FastModelDownloader.DownloadError.backgroundPaused
    }
    if isAborted || Task.isCancelled {
      throw FastModelDownloader.DownloadError.cancelled
    }
  }

  private static var uptime: TimeInterval {
    ProcessInfo.processInfo.systemUptime
  }
}

private final class URLBox: @unchecked Sendable {
  private let lock = NSLock()
  private var _url: URL

  init(_ url: URL) { _url = url }

  var url: URL {
    get {
      lock.lock(); defer { lock.unlock() }
      return _url
    }
    set {
      lock.lock(); defer { lock.unlock() }
      _url = newValue
    }
  }
}
