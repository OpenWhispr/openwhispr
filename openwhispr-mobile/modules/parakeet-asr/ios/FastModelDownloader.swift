import Foundation
import Darwin

/// High-throughput, foreground URLSession model downloader designed for large Hugging Face GGUF
/// and CoreML archives on iOS.
///
/// Why this exists instead of `expo-file-system`'s background download task:
/// - Runs URLSession delegate callbacks on a dedicated background `OperationQueue` (never `.main`),
///   preventing React Native bridge / main-thread backpressure from throttling TCP throughput.
/// - Uses `URLSessionConfiguration.default` (full foreground line speed, no `nsurlsessiond` daemon
///   power-throttling) and up to 4 parallel HTTP `Range` streams into one pre-allocated file via
///   `pwrite`, saturating Wi-Fi even when individual CDN streams are capped.
/// - Persists per-part progress in a tiny `<destination>.parts` sidecar so interrupted transfers
///   resume cleanly across retries without redownloading completed ranges.
/// - Throttles progress callbacks to ~200 ms so JS / React only sees ~5 updates/second.
final class FastModelDownloader {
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
    var parts: [PartRange]
  }

  static let parallelThresholdBytes: Int64 = 16 * 1024 * 1024
  static let defaultParallelStreams = 4
  static let progressThrottleSeconds: TimeInterval = 0.2
  static let partStallTimeoutSeconds: TimeInterval = 30
  static let maxPartRetries = 3
  fileprivate static let checkpointFlushStepBytes: Int64 = 4 * 1024 * 1024
  private static let userAgent = "OpenWhispr/1.0"

  static func partialFileURL(for destination: URL) -> URL {
    URL(fileURLWithPath: destination.path + ".partial")
  }

  static func partsCheckpointURL(for destination: URL) -> URL {
    URL(fileURLWithPath: destination.path + ".partial.parts")
  }

  /// Splits `[0, totalBytes - 1]` into `streams` contiguous inclusive byte ranges.
  static func makePartitions(totalBytes: Int64, streams: Int = defaultParallelStreams) -> [PartRange] {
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

  /// Parses the total byte size from an HTTP `Content-Range` header (e.g. `bytes 0-0/811843616`).
  static func parseContentRangeTotal(_ header: String?) -> Int64? {
    guard let header, let slash = header.lastIndex(of: "/") else { return nil }
    let tail = header[header.index(after: slash)...].trimmingCharacters(in: .whitespaces)
    guard tail != "*", let value = Int64(tail), value > 0 else { return nil }
    return value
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

  // MARK: - Active download registry

  private let lock = NSLock()
  private var activeRuns: [String: ActiveDownload] = [:]

  func download(
    id: String,
    urlString: String,
    destination: URL,
    expectedBytes: Int64?,
    onProgress: @escaping @Sendable (_ bytesWritten: Int64, _ totalBytes: Int64) -> Void
  ) async throws {
    guard let sourceURL = URL(string: urlString), sourceURL.scheme?.hasPrefix("http") == true else {
      throw DownloadError.invalidURL
    }

    let run = ActiveDownload(
      sourceURL: sourceURL,
      destination: destination,
      expectedBytes: expectedBytes,
      onProgress: onProgress
    )
    register(run, for: id)
    defer { unregister(run, for: id) }

    try await run.execute()
  }

  func cancel(id: String) {
    lock.lock()
    let run = activeRuns[id]
    lock.unlock()
    run?.cancel()
  }

  func pauseForBackground(id: String) {
    lock.lock()
    let run = activeRuns[id]
    lock.unlock()
    run?.pauseForBackground()
  }

  private func register(_ run: ActiveDownload, for id: String) {
    lock.lock()
    let previous = activeRuns[id]
    activeRuns[id] = run
    lock.unlock()
    previous?.cancel()
  }

  private func unregister(_ run: ActiveDownload, for id: String) {
    lock.lock()
    if activeRuns[id] === run {
      activeRuns.removeValue(forKey: id)
    }
    lock.unlock()
  }
}

// MARK: - Single download execution

private final class ActiveDownload: NSObject, URLSessionDataDelegate, @unchecked Sendable {
  private struct ProbeResult {
    let resolvedURL: URL
    let totalBytes: Int64
    let supportsRanges: Bool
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
  private let onProgress: @Sendable (Int64, Int64) -> Void

  private let stateLock = NSLock()
  private var cancelled = false
  private var pausedForBackground = false
  private var fd: Int32 = -1
  private var checkpoint: FastModelDownloader.Checkpoint?
  private var totalWritten: Int64 = 0
  private var bytesSinceCheckpoint: Int64 = 0
  private var lastProgressSentAt: TimeInterval = 0
  private var taskStates: [Int: PartTaskState] = [:]
  private var activeTasks: [Int: URLSessionDataTask] = [:]
  private var singleStreamCursor: Int64 = 0
  private var singleStreamExpected: Int64 = 0
  private var session: URLSession?
  private var stallTimer: DispatchSourceTimer?

  init(
    sourceURL: URL,
    destination: URL,
    expectedBytes: Int64?,
    onProgress: @escaping @Sendable (Int64, Int64) -> Void
  ) {
    self.sourceURL = sourceURL
    self.destination = destination
    self.partialURL = FastModelDownloader.partialFileURL(for: destination)
    self.checkpointURL = FastModelDownloader.partsCheckpointURL(for: destination)
    self.expectedBytes = expectedBytes
    self.onProgress = onProgress
  }

  func cancel() {
    terminate(with: .cancelled, markPausedForBackground: false)
  }

  func pauseForBackground() {
    persistCheckpoint()
    terminate(with: .backgroundPaused, markPausedForBackground: true)
  }

  private func terminate(
    with error: FastModelDownloader.DownloadError,
    markPausedForBackground: Bool
  ) {
    stateLock.lock()
    if markPausedForBackground {
      pausedForBackground = true
    } else {
      cancelled = true
    }
    let tasks = Array(activeTasks.values)
    let states = Array(taskStates.values)
    activeTasks.removeAll()
    taskStates.removeAll()
    let timer = stallTimer
    stallTimer = nil
    stateLock.unlock()

    timer?.cancel()
    for task in tasks {
      task.cancel()
    }
    for state in states {
      finish(state: state, result: .failure(error))
    }
  }

  func execute() async throws {
    let queue = OperationQueue()
    queue.name = "com.openwhispr.fast-model-downloader"
    queue.qualityOfService = .userInitiated
    queue.maxConcurrentOperationCount = FastModelDownloader.defaultParallelStreams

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

    defer {
      stopStallWatchdog()
      closeFile()
      urlSession.invalidateAndCancel()
    }

    try checkNotCancelled()
    try FileManager.default.createDirectory(
      at: destination.deletingLastPathComponent(),
      withIntermediateDirectories: true
    )

    let probe = try await probeURL(urlSession)
    try checkNotCancelled()

    if let expected = expectedBytes, probe.totalBytes > 0, probe.totalBytes != expected {
      throw FastModelDownloader.DownloadError.incomplete(expected: expected, actual: probe.totalBytes)
    }

    if probe.supportsRanges && probe.totalBytes >= FastModelDownloader.parallelThresholdBytes {
      try await downloadParallel(probe: probe, session: urlSession)
    } else {
      try await downloadSingleStream(url: probe.resolvedURL, expectedTotal: probe.totalBytes, session: urlSession)
    }

    try checkNotCancelled()
    closeFile()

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
      try fm.removeItem(at: destination)
    }
    try fm.moveItem(at: partialURL, to: destination)
    try? fm.removeItem(at: checkpointURL)
    onProgress(actualSize, targetSize > 0 ? targetSize : actualSize)
  }

  private func probeURL(_ session: URLSession) async throws -> ProbeResult {
    var request = URLRequest(url: sourceURL)
    request.httpMethod = "GET"
    request.setValue("bytes=0-0", forHTTPHeaderField: "Range")
    request.setValue("OpenWhispr/1.0", forHTTPHeaderField: "User-Agent")

    let (_, response) = try await session.data(for: request)
    guard let http = response as? HTTPURLResponse else {
      throw FastModelDownloader.DownloadError.httpStatus(0)
    }
    if FastModelDownloader.isRateLimited(http.statusCode) {
      throw FastModelDownloader.DownloadError.rateLimited(http.statusCode)
    }
    if http.statusCode < 200 || http.statusCode >= 300 {
      throw FastModelDownloader.DownloadError.httpStatus(http.statusCode)
    }
    if let contentType = http.value(forHTTPHeaderField: "Content-Type")?.lowercased(),
      contentType.contains("text/html")
    {
      throw FastModelDownloader.DownloadError.rateLimited(http.statusCode)
    }

    let resolvedURL = http.url ?? sourceURL
    if http.statusCode == 206,
      let rangeTotal = FastModelDownloader.parseContentRangeTotal(http.value(forHTTPHeaderField: "Content-Range"))
    {
      return ProbeResult(resolvedURL: resolvedURL, totalBytes: rangeTotal, supportsRanges: true)
    }

    let lengthHeader = http.value(forHTTPHeaderField: "Content-Length").flatMap(Int64.init)
    let total = lengthHeader ?? (http.expectedContentLength > 0 ? http.expectedContentLength : (expectedBytes ?? 0))
    return ProbeResult(resolvedURL: resolvedURL, totalBytes: total, supportsRanges: false)
  }

  private func downloadParallel(probe: ProbeResult, session: URLSession) async throws {
    let totalBytes = probe.totalBytes
    let initialCheckpoint = loadOrCreateCheckpoint(totalBytes: totalBytes)
    try openAndPreallocateFile(size: totalBytes, resuming: initialCheckpoint.resuming)

    stateLock.withLock {
      checkpoint = initialCheckpoint.value
      totalWritten = initialCheckpoint.value.parts.reduce(0) { $0 + $1.completedBytes }
      lastProgressSentAt = 0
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
        self.cancelActiveTasksOnly()
        throw error
      }
    }
  }

  private func downloadPartWithRetries(
    partIndex: Int,
    resolvedBox: URLBox,
    session: URLSession
  ) async throws {
    var attempt = 0
    while true {
      try checkNotCancelled()
      let range = currentPartRange(partIndex)
      if range.isComplete { return }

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
        attempt += 1
        if attempt > FastModelDownloader.maxPartRetries { throw error }
        // Refresh signed CDN redirect URL on auth/expiry errors or after stalls.
        if let refreshed = try? await probeURL(session) {
          resolvedBox.url = refreshed.resolvedURL
        }
        try await Task.sleep(nanoseconds: UInt64(min(4, attempt)) * 500_000_000)
      } catch {
        if isCancelled() { throw FastModelDownloader.DownloadError.cancelled }
        if isPausedForBackground() { throw FastModelDownloader.DownloadError.backgroundPaused }
        attempt += 1
        if attempt > FastModelDownloader.maxPartRetries { throw error }
        if let refreshed = try? await probeURL(session) {
          resolvedBox.url = refreshed.resolvedURL
        }
        try await Task.sleep(nanoseconds: UInt64(min(4, attempt)) * 500_000_000)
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
    request.setValue("OpenWhispr/1.0", forHTTPHeaderField: "User-Agent")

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
      state.continuation = continuation
      taskStates[task.taskIdentifier] = state
      activeTasks[task.taskIdentifier] = task
      stateLock.unlock()
      task.resume()
    }
  }

  private func downloadSingleStream(url: URL, expectedTotal: Int64, session: URLSession) async throws {
    try? FileManager.default.removeItem(at: checkpointURL)
    try openAndTruncateFile()

    stateLock.withLock {
      checkpoint = nil
      totalWritten = 0
      singleStreamCursor = 0
      singleStreamExpected = expectedTotal
      lastProgressSentAt = 0
    }

    startStallWatchdog()

    var request = URLRequest(url: url)
    request.httpMethod = "GET"
    request.setValue("OpenWhispr/1.0", forHTTPHeaderField: "User-Agent")

    let task = session.dataTask(with: request)
    let state = PartTaskState(partIndex: -1, cursor: 0, end: max(0, expectedTotal - 1), now: Self.uptime)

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
      state.continuation = continuation
      taskStates[task.taskIdentifier] = state
      activeTasks[task.taskIdentifier] = task
      stateLock.unlock()
      task.resume()
    }
  }

  // MARK: - URLSessionDataDelegate

  func urlSession(
    _ session: URLSession,
    dataTask: URLSessionDataTask,
    didReceive response: URLResponse,
    completionHandler: @escaping (URLSession.ResponseDisposition) -> Void
  ) {
    stateLock.lock()
    let state = taskStates[dataTask.taskIdentifier]
    stateLock.unlock()
    guard let state else {
      completionHandler(.cancel)
      return
    }

    guard let http = response as? HTTPURLResponse else {
      completionHandler(.cancel)
      failTask(id: dataTask.taskIdentifier, state: state, error: FastModelDownloader.DownloadError.httpStatus(0))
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

    let expectedStatusOK = state.partIndex >= 0 ? (http.statusCode == 206) : (http.statusCode >= 200 && http.statusCode < 300)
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

    stateLock.lock()
    state.headersValidated = true
    state.lastDataTime = Self.uptime
    if state.partIndex < 0 && singleStreamExpected == 0 && http.expectedContentLength > 0 {
      singleStreamExpected = http.expectedContentLength
    }
    stateLock.unlock()
    completionHandler(.allow)
  }

  func urlSession(_ session: URLSession, dataTask: URLSessionDataTask, didReceive data: Data) {
    guard !data.isEmpty else { return }

    stateLock.lock()
    if cancelled {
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
    let remainingInPart = state.partIndex >= 0 ? max(0, state.end - state.cursor + 1) : Int64(data.count)
    stateLock.unlock()

    guard descriptor >= 0 else { return }

    let slice: Data
    if state.partIndex >= 0 && Int64(data.count) > remainingInPart {
      slice = data.prefix(Int(remainingInPart))
    } else {
      slice = data
    }
    guard !slice.isEmpty else { return }

    do {
      try FastModelDownloader.pwriteAll(fd: descriptor, data: slice, offset: writeOffset)
    } catch {
      dataTask.cancel()
      failTask(id: dataTask.taskIdentifier, state: state, error: error)
      return
    }

    let writtenCount = Int64(slice.count)
    var shouldFlushCheckpoint = false
    var progressTotal: Int64 = 0

    stateLock.lock()
    state.lastDataTime = Self.uptime
    if state.partIndex >= 0 {
      state.cursor += writtenCount
      if var cp = checkpoint, state.partIndex < cp.parts.count {
        cp.parts[state.partIndex].cursor = state.cursor
        checkpoint = cp
        progressTotal = cp.totalBytes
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
    let wasCancelled = cancelled
    let wasBackgroundPaused = pausedForBackground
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

    if let error {
      let nsErr = error as NSError
      if nsErr.domain == NSURLErrorDomain && nsErr.code == NSURLErrorCancelled {
        finish(state: state, result: .failure(FastModelDownloader.DownloadError.stalled))
      } else {
        finish(state: state, result: .failure(error))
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

    finish(state: state, result: .success(()))
  }

  // MARK: - File, Checkpoint & Watchdog Helpers

  private func loadOrCreateCheckpoint(totalBytes: Int64) -> (value: FastModelDownloader.Checkpoint, resuming: Bool) {
    if let data = try? Data(contentsOf: checkpointURL),
      let saved = try? JSONDecoder().decode(FastModelDownloader.Checkpoint.self, from: data),
      saved.url == sourceURL.absoluteString,
      saved.totalBytes == totalBytes,
      !saved.parts.isEmpty,
      let attrs = try? FileManager.default.attributesOfItem(atPath: partialURL.path),
      let fileSize = (attrs[.size] as? NSNumber)?.int64Value,
      fileSize == totalBytes
    {
      return (saved, true)
    }

    let fresh = FastModelDownloader.Checkpoint(
      url: sourceURL.absoluteString,
      totalBytes: totalBytes,
      parts: FastModelDownloader.makePartitions(totalBytes: totalBytes)
    )
    return (fresh, false)
  }

  private func persistCheckpoint() {
    stateLock.lock()
    let snapshot = checkpoint
    stateLock.unlock()
    guard let snapshot, let data = try? JSONEncoder().encode(snapshot) else { return }
    try? data.write(to: checkpointURL, options: .atomic)
  }

  private func openAndPreallocateFile(size: Int64, resuming: Bool) throws {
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
    stateLock.lock()
    fd = descriptor
    stateLock.unlock()
    persistCheckpoint()
  }

  private func openAndTruncateFile() throws {
    let descriptor = Darwin.open(partialURL.path, O_RDWR | O_CREAT | O_TRUNC, S_IRUSR | S_IWUSR | S_IRGRP | S_IROTH)
    guard descriptor >= 0 else {
      throw FastModelDownloader.DownloadError.ioFailure(String(cString: strerror(errno)))
    }
    stateLock.lock()
    fd = descriptor
    stateLock.unlock()
  }

  private func closeFile() {
    stateLock.lock()
    let descriptor = fd
    fd = -1
    stateLock.unlock()
    if descriptor >= 0 {
      Darwin.close(descriptor)
    }
  }

  private func currentPartRange(_ index: Int) -> FastModelDownloader.PartRange {
    stateLock.lock()
    defer { stateLock.unlock() }
    return checkpoint!.parts[index]
  }

  private func cancelActiveTasksOnly() {
    stateLock.lock()
    let tasks = Array(activeTasks.values)
    stateLock.unlock()
    for task in tasks {
      task.cancel()
    }
  }

  private func failTask(id: Int, state: PartTaskState, error: Error) {
    stateLock.lock()
    taskStates.removeValue(forKey: id)
    activeTasks.removeValue(forKey: id)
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
    stateLock.lock()
    stallTimer = timer
    stateLock.unlock()
    timer.resume()
  }

  private func stopStallWatchdog() {
    stateLock.lock()
    let timer = stallTimer
    stallTimer = nil
    stateLock.unlock()
    timer?.cancel()
  }

  private func checkStalledTasks() {
    let now = Self.uptime
    stateLock.lock()
    var stalledTasks: [URLSessionDataTask] = []
    for (taskId, state) in taskStates {
      if now - state.lastDataTime >= FastModelDownloader.partStallTimeoutSeconds,
        let task = activeTasks[taskId]
      {
        stalledTasks.append(task)
      }
    }
    stateLock.unlock()
    for task in stalledTasks {
      task.cancel()
    }
  }

  private func isCancelled() -> Bool {
    stateLock.lock()
    defer { stateLock.unlock() }
    return cancelled
  }

  private func isPausedForBackground() -> Bool {
    stateLock.lock()
    defer { stateLock.unlock() }
    return pausedForBackground
  }

  private func checkNotCancelled() throws {
    if isCancelled() {
      throw FastModelDownloader.DownloadError.cancelled
    }
    if isPausedForBackground() {
      throw FastModelDownloader.DownloadError.backgroundPaused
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
