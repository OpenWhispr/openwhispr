import Darwin
import Foundation

@main
struct FastModelDownloaderTests {
  static func main() async throws {
    signal(SIGPIPE, SIG_IGN)
    testPartitions()
    testContentRangeParsing()
    testCheckpointValidation()
    try testParallelPwriteAssembly()
    testRateLimitDetection()
    await testURLSchemeValidation()
    try await testEndToEndParallelFourStreamDownload()
    try await testProbe200OKDoesNotBufferBodyAndFallsBackToSingleStream()
    try await testProbe206WildcardContentRangeDoesNotReturnOneByte()
    try await testProbe429RateLimit()
    try await testCheckpointResumeAndCorruptCheckpointRejection()
    try await testCancelBeforeStartAndWhileRunning()
    try await testPauseForBackgroundPersistsCheckpointAndResumes()
    try await testSingleStreamRetriesOnTransientFailure()
    try await testMismatchedContentRangeFailsWithoutHang()
    try await testAcceptEncodingIdentityAndGzipped200OKFallback()
    try await testInitialProbeRetriesOnTransient502()
    try await testPauseBeforeStartThrowsBackgroundPaused()
    print("PASS")
  }

  private static func expect(_ condition: Bool, _ message: String) {
    if !condition {
      fputs("FAIL: \(message)\n", stderr)
      exit(1)
    }
  }

  private static func makeTempDir() throws -> URL {
    let dir = FileManager.default.temporaryDirectory.appendingPathComponent(
      "fast-dl-test-\(UUID().uuidString)",
      isDirectory: true
    )
    try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
    return dir
  }

  private static func makeDeterministicData(count: Int) -> Data {
    var bytes = [UInt8](repeating: 0, count: count)
    for i in 0..<count {
      bytes[i] = UInt8((i * 31 + (i >> 8) * 17 + 13) & 0xFF)
    }
    return Data(bytes)
  }

  // MARK: - Unit tests

  private static func testPartitions() {
    expect(FastModelDownloader.makePartitions(totalBytes: 0).isEmpty, "zero bytes -> empty")

    let small = FastModelDownloader.makePartitions(totalBytes: 5 * 1024 * 1024)
    expect(small.count == 1, "below 16 MB uses 1 stream")
    expect(small[0].start == 0 && small[0].end == 5 * 1024 * 1024 - 1, "single partition covers file")

    let modelSize: Int64 = 811_843_616
    let parts = FastModelDownloader.makePartitions(totalBytes: modelSize)
    expect(parts.count == 4, "811 MB uses 4 parallel streams")
    expect(parts.first?.start == 0, "starts at byte 0")
    expect(parts.last?.end == modelSize - 1, "ends at exact last byte")
    var sum: Int64 = 0
    for index in 0..<parts.count {
      expect(parts[index].cursor == parts[index].start, "cursor starts at range start")
      sum += parts[index].totalBytes
      if index > 0 {
        expect(parts[index].start == parts[index - 1].end + 1, "contiguous partitions")
      }
    }
    expect(sum == modelSize, "sum of partition sizes equals exact file size")
  }

  private static func testContentRangeParsing() {
    expect(
      FastModelDownloader.parseContentRangeTotal("bytes 0-0/811843616") == 811_843_616,
      "parses standard 206 Content-Range"
    )
    let parsed = FastModelDownloader.parseContentRange("bytes 100-199/1000")
    expect(
      parsed == FastModelDownloader.ParsedContentRange(start: 100, end: 199, total: 1000),
      "parses start, end, and total"
    )
    let wildcard = FastModelDownloader.parseContentRange("bytes 0-0/*")
    expect(
      wildcard == FastModelDownloader.ParsedContentRange(start: 0, end: 0, total: nil),
      "parses wildcard Content-Range bounds with nil total"
    )
    expect(
      FastModelDownloader.parseContentRangeTotal("bytes 0-0/*") == nil,
      "rejects wildcard total"
    )
    expect(
      FastModelDownloader.parseContentRange("bytes 200-100/1000") == nil,
      "rejects inverted range"
    )
    expect(
      FastModelDownloader.parseContentRange("bytes 0-1000/1000") == nil,
      "rejects end >= total"
    )
    expect(
      FastModelDownloader.parseContentRangeTotal(nil) == nil,
      "handles nil header"
    )
  }

  private static func testCheckpointValidation() {
    let url = "https://example.com/model.bin"
    let valid = FastModelDownloader.Checkpoint(
      url: url,
      totalBytes: 1000,
      etag: "\"v1\"",
      parts: [
        FastModelDownloader.PartRange(start: 0, end: 499, cursor: 500),
        FastModelDownloader.PartRange(start: 500, end: 999, cursor: 600),
      ]
    )
    expect(
      FastModelDownloader.isValidCheckpoint(
        valid,
        expectedURL: url,
        expectedTotalBytes: 1000,
        expectedETag: "\"v1\""
      ),
      "valid checkpoint passes"
    )
    expect(
      FastModelDownloader.isValidCheckpoint(
        valid,
        expectedURL: url,
        expectedTotalBytes: 1000,
        expectedETag: nil
      ),
      "valid checkpoint passes when server omits ETag"
    )
    expect(
      !FastModelDownloader.isValidCheckpoint(
        valid,
        expectedURL: url,
        expectedTotalBytes: 1000,
        expectedETag: "\"v2\""
      ),
      "mismatched ETag fails validation"
    )

    let overlapping = FastModelDownloader.Checkpoint(
      url: url,
      totalBytes: 1000,
      parts: [
        FastModelDownloader.PartRange(start: 0, end: 500, cursor: 500),
        FastModelDownloader.PartRange(start: 500, end: 999, cursor: 500),
      ]
    )
    expect(
      !FastModelDownloader.isValidCheckpoint(
        overlapping,
        expectedURL: url,
        expectedTotalBytes: 1000,
        expectedETag: nil
      ),
      "overlapping parts fail validation"
    )

    let outOfBoundsCursor = FastModelDownloader.Checkpoint(
      url: url,
      totalBytes: 1000,
      parts: [
        FastModelDownloader.PartRange(start: 0, end: 999, cursor: 1001)
      ]
    )
    expect(
      !FastModelDownloader.isValidCheckpoint(
        outOfBoundsCursor,
        expectedURL: url,
        expectedTotalBytes: 1000,
        expectedETag: nil
      ),
      "cursor past end+1 fails validation"
    )
  }

  private static func testParallelPwriteAssembly() throws {
    let tmpDir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: tmpDir) }

    let fileURL = tmpDir.appendingPathComponent("assembled.bin")
    let total = 4096
    let fd = Darwin.open(fileURL.path, O_RDWR | O_CREAT | O_TRUNC, S_IRUSR | S_IWUSR)
    expect(fd >= 0, "opens temp file")
    defer { Darwin.close(fd) }
    expect(Darwin.ftruncate(fd, off_t(total)) == 0, "preallocates file")

    let part3 = Data(repeating: 0x33, count: 1024)
    let part1 = Data(repeating: 0x11, count: 1024)
    let part0 = Data(repeating: 0x00, count: 1024)
    let part2 = Data(repeating: 0x22, count: 1024)
    try FastModelDownloader.pwriteAll(fd: fd, data: part3, offset: 3072)
    try FastModelDownloader.pwriteAll(fd: fd, data: part1, offset: 1024)
    try FastModelDownloader.pwriteAll(fd: fd, data: part0, offset: 0)
    try FastModelDownloader.pwriteAll(fd: fd, data: part2, offset: 2048)

    let assembled = try Data(contentsOf: fileURL)
    expect(assembled.count == total, "assembled size matches")
    expect(assembled == part0 + part1 + part2 + part3, "out-of-order pwrite assembles exact bytes")
  }

  private static func testRateLimitDetection() {
    expect(FastModelDownloader.isRateLimited(429), "429 is rate limited")
    expect(FastModelDownloader.isRateLimited(503), "503 is rate limited")
    expect(!FastModelDownloader.isRateLimited(200), "200 is not rate limited")
    expect(!FastModelDownloader.isRateLimited(404), "404 is not rate limited")
  }

  private static func testURLSchemeValidation() async {
    let downloader = FastModelDownloader()
    let dest = FileManager.default.temporaryDirectory.appendingPathComponent("unused.bin")
    for badURL in ["httpx://example.com/a", "file:///etc/passwd", "ftp://example.com/a"] {
      do {
        try await downloader.download(id: "bad-\(badURL)", urlString: badURL, destination: dest, expectedBytes: nil) { _, _ in }
        expect(false, "expected invalidURL for \(badURL)")
      } catch let err as FastModelDownloader.DownloadError {
        expect(err == .invalidURL, "expected invalidURL for \(badURL), got \(err)")
      } catch {
        expect(false, "unexpected error for \(badURL): \(error)")
      }
    }
  }

  // MARK: - End-to-end HTTP tests

  private static func testEndToEndParallelFourStreamDownload() async throws {
    let payload = makeDeterministicData(count: 512 * 1024)
    let recordedLock = NSLock()
    var recordedRanges: [String] = []
    var sawExpectedUA = true

    let server = try LocalHTTPServer { req, clientFD in
      let ua = req.headers["user-agent"]
      recordedLock.withLock {
        if ua != "OpenWhispr/1.0" { sawExpectedUA = false }
        if let range = req.headers["range"] { recordedRanges.append(range) }
      }
      LocalHTTPServer.serveRangePayload(
        req: req,
        clientFD: clientFD,
        payload: payload,
        etag: "\"parallel-v1\""
      )
    }
    defer { server.stop() }

    let tmpDir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: tmpDir) }
    let dest = tmpDir.appendingPathComponent("model.bin")

    let downloader = FastModelDownloader()
    let lastBytesBox = LockedBox<Int64>(0)
    try await downloader.download(
      id: "e2e-parallel",
      urlString: server.url("/model.bin"),
      destination: dest,
      expectedBytes: Int64(payload.count),
      parallelThresholdBytes: 64 * 1024
    ) { written, _ in
      lastBytesBox.update { $0 = max($0, written) }
    }

    let downloaded = try Data(contentsOf: dest)
    expect(downloaded == payload, "4-stream parallel download matches payload byte-for-byte")
    expect(sawExpectedUA, "requests send OpenWhispr/1.0 User-Agent")
    let partRangeCount = recordedLock.withLock {
      recordedRanges.filter { $0 != "bytes=0-0" }.count
    }
    expect(partRangeCount == 4, "expected 4 parallel range requests, got \(partRangeCount)")
    expect(
      !FileManager.default.fileExists(atPath: FastModelDownloader.partialFileURL(for: dest).path),
      ".partial removed after promotion"
    )
    expect(
      !FileManager.default.fileExists(atPath: FastModelDownloader.partsCheckpointURL(for: dest).path),
      ".partial.parts removed after promotion"
    )
    expect(
      lastBytesBox.get() == Int64(payload.count),
      "final progress reaches full byte count"
    )
  }

  private static func testProbe200OKDoesNotBufferBodyAndFallsBackToSingleStream() async throws {
    let payload = makeDeterministicData(count: 2 * 1024 * 1024)
    let stateLock = NSLock()
    var probeBytesSent: Int = 0
    var probeSeen = false
    var fullGetSeen = false

    let server = try LocalHTTPServer { req, clientFD in
      let isProbe = req.headers["range"] == "bytes=0-0"
      let header =
        "HTTP/1.1 200 OK\r\n"
        + "Content-Length: \(payload.count)\r\n"
        + "Content-Type: application/octet-stream\r\n"
        + "Connection: close\r\n\r\n"
      guard LocalHTTPServer.writeAll(fd: clientFD, data: Data(header.utf8)) else { return }

      if isProbe {
        stateLock.withLock { probeSeen = true }
        // Stream slowly in 16 KB chunks; downloader must cancel right after headers!
        let chunkSize = 16 * 1024
        var offset = 0
        while offset < payload.count {
          let end = min(offset + chunkSize, payload.count)
          let chunk = payload.subdata(in: offset..<end)
          if !LocalHTTPServer.writeAll(fd: clientFD, data: chunk) {
            break
          }
          offset = end
          stateLock.withLock { probeBytesSent = offset }
          usleep(20_000)
        }
      } else {
        stateLock.withLock { fullGetSeen = true }
        _ = LocalHTTPServer.writeAll(fd: clientFD, data: payload)
      }
    }
    defer { server.stop() }

    let tmpDir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: tmpDir) }
    let dest = tmpDir.appendingPathComponent("single-stream.bin")

    let downloader = FastModelDownloader()
    // Also exercises the default 4-arg + trailing closure call shape used by ParakeetASRModule.
    try await downloader.download(
      id: "probe-200",
      urlString: server.url("/file.bin"),
      destination: dest,
      expectedBytes: Int64(payload.count)
    ) { _, _ in }

    let (sawProbe, sawFull, bytesSentOnProbe) = stateLock.withLock {
      (probeSeen, fullGetSeen, probeBytesSent)
    }
    expect(sawProbe, "probe request was made")
    expect(sawFull, "fell back to single-stream GET after 200 OK probe")
    expect(
      bytesSentOnProbe < 256 * 1024,
      "200 OK probe cancelled before buffering body (sent \(bytesSentOnProbe) bytes)"
    )
    expect(try Data(contentsOf: dest) == payload, "single-stream fallback payload matches byte-for-byte")
  }

  private static func testProbe206WildcardContentRangeDoesNotReturnOneByte() async throws {
    let payload = makeDeterministicData(count: 32 * 1024)
    let server = try LocalHTTPServer { req, clientFD in
      if req.headers["range"] == "bytes=0-0" {
        let header =
          "HTTP/1.1 206 Partial Content\r\n"
          + "Content-Range: bytes 0-0/*\r\n"
          + "Content-Length: 1\r\n"
          + "Connection: close\r\n\r\n"
        _ = LocalHTTPServer.writeAll(fd: clientFD, data: Data(header.utf8) + payload.prefix(1))
        return
      }
      let header =
        "HTTP/1.1 200 OK\r\n"
        + "Content-Length: \(payload.count)\r\n"
        + "Connection: close\r\n\r\n"
      _ = LocalHTTPServer.writeAll(fd: clientFD, data: Data(header.utf8) + payload)
    }
    defer { server.stop() }

    let tmpDir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: tmpDir) }
    let dest = tmpDir.appendingPathComponent("wildcard-206.bin")

    let downloader = FastModelDownloader()
    try await downloader.download(
      id: "wildcard-206",
      urlString: server.url("/wildcard.bin"),
      destination: dest,
      expectedBytes: Int64(payload.count)
    ) { _, _ in }

    expect(try Data(contentsOf: dest) == payload, "206 wildcard falls back to full download")
  }

  private static func testProbe429RateLimit() async throws {
    let server = try LocalHTTPServer { _, clientFD in
      let response = "HTTP/1.1 429 Too Many Requests\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
      _ = LocalHTTPServer.writeAll(fd: clientFD, data: Data(response.utf8))
    }
    defer { server.stop() }

    let tmpDir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: tmpDir) }
    let dest = tmpDir.appendingPathComponent("rate-limited.bin")

    let downloader = FastModelDownloader()
    do {
      try await downloader.download(
        id: "rate-limit",
        urlString: server.url("/limited.bin"),
        destination: dest,
        expectedBytes: 1024
      ) { _, _ in }
      expect(false, "expected rateLimited error")
    } catch let err as FastModelDownloader.DownloadError {
      expect(err == .rateLimited(429), "expected rateLimited(429), got \(err)")
    }
  }

  private static func testCheckpointResumeAndCorruptCheckpointRejection() async throws {
    let payload = makeDeterministicData(count: 256 * 1024)
    let requestedLock = NSLock()
    var requestedRanges: [String] = []

    let server = try LocalHTTPServer { req, clientFD in
      if let r = req.headers["range"], r != "bytes=0-0" {
        requestedLock.withLock { requestedRanges.append(r) }
      }
      LocalHTTPServer.serveRangePayload(
        req: req,
        clientFD: clientFD,
        payload: payload,
        etag: "\"resume-etag\""
      )
    }
    defer { server.stop() }

    let tmpDir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: tmpDir) }
    let urlString = server.url("/resumable.bin")

    // 1. Valid partial checkpoint: parts 0 and 1 already completed, parts 2 and 3 pending.
    let dest1 = tmpDir.appendingPathComponent("resumed.bin")
    let partial1 = FastModelDownloader.partialFileURL(for: dest1)
    let cpURL1 = FastModelDownloader.partsCheckpointURL(for: dest1)
    var partialData = Data(repeating: 0, count: payload.count)
    partialData.replaceSubrange(0..<(128 * 1024), with: payload.prefix(128 * 1024))
    try partialData.write(to: partial1)

    let parts = FastModelDownloader.makePartitions(
      totalBytes: Int64(payload.count),
      parallelThresholdBytes: 64 * 1024
    )
    var savedParts = parts
    savedParts[0].cursor = savedParts[0].end + 1
    savedParts[1].cursor = savedParts[1].end + 1
    let savedCP = FastModelDownloader.Checkpoint(
      url: urlString,
      totalBytes: Int64(payload.count),
      etag: "\"resume-etag\"",
      parts: savedParts
    )
    try JSONEncoder().encode(savedCP).write(to: cpURL1)

    let downloader = FastModelDownloader()
    try await downloader.download(
      id: "resume-valid",
      urlString: urlString,
      destination: dest1,
      expectedBytes: Int64(payload.count),
      parallelThresholdBytes: 64 * 1024
    ) { _, _ in }

    expect(try Data(contentsOf: dest1) == payload, "resumed file matches payload byte-for-byte")
    let rangesForResume = requestedLock.withLock { requestedRanges }
    expect(rangesForResume.count == 2, "only 2 incomplete parts fetched on resume, got \(rangesForResume)")

    // 2. Corrupt checkpoint (overlapping parts): must be discarded and all 4 parts downloaded fresh.
    requestedLock.withLock { requestedRanges.removeAll() }
    let dest2 = tmpDir.appendingPathComponent("corrupt-cp.bin")
    try Data(repeating: 0xAA, count: payload.count).write(to: FastModelDownloader.partialFileURL(for: dest2))
    let corruptCP = FastModelDownloader.Checkpoint(
      url: urlString,
      totalBytes: Int64(payload.count),
      etag: "\"resume-etag\"",
      parts: [
        FastModelDownloader.PartRange(start: 0, end: 131_072, cursor: 131_073),
        FastModelDownloader.PartRange(start: 131_072, end: Int64(payload.count - 1), cursor: 131_072),
      ]
    )
    try JSONEncoder().encode(corruptCP).write(to: FastModelDownloader.partsCheckpointURL(for: dest2))

    try await downloader.download(
      id: "resume-corrupt",
      urlString: urlString,
      destination: dest2,
      expectedBytes: Int64(payload.count),
      parallelThresholdBytes: 64 * 1024
    ) { _, _ in }

    expect(try Data(contentsOf: dest2) == payload, "corrupt checkpoint falls back to clean download")
    let rangesForFresh = requestedLock.withLock { requestedRanges }
    expect(rangesForFresh.count == 4, "corrupt checkpoint triggers all 4 fresh parts, got \(rangesForFresh.count)")
  }

  private static func testCancelBeforeStartAndWhileRunning() async throws {
    let hitLock = NSLock()
    var preCancelHits = 0
    let payload = makeDeterministicData(count: 256 * 1024)

    let server = try LocalHTTPServer { req, clientFD in
      if req.path == "/pre-cancel" {
        hitLock.withLock { preCancelHits += 1 }
      }
      if req.headers["range"] == "bytes=0-0" {
        LocalHTTPServer.serveRangePayload(req: req, clientFD: clientFD, payload: payload, etag: "\"c\"")
        return
      }
      // Stream slowly so cancellation lands mid-flight.
      LocalHTTPServer.serveRangePayload(
        req: req,
        clientFD: clientFD,
        payload: payload,
        etag: "\"c\"",
        chunkSize: 2048,
        chunkDelayUsec: 15_000
      )
    }
    defer { server.stop() }

    let tmpDir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: tmpDir) }
    let downloader = FastModelDownloader()

    // 1. Pre-start cancel
    await downloader.cancel(id: "pre-cancel-id")
    do {
      try await downloader.download(
        id: "pre-cancel-id",
        urlString: server.url("/pre-cancel"),
        destination: tmpDir.appendingPathComponent("never.bin"),
        expectedBytes: Int64(payload.count)
      ) { _, _ in }
      expect(false, "pre-start cancelled download must throw .cancelled")
    } catch let err as FastModelDownloader.DownloadError {
      expect(err == .cancelled, "expected .cancelled for pre-start cancel, got \(err)")
    }
    expect(hitLock.withLock { preCancelHits } == 0, "pre-start cancel makes zero network requests")

    // 2. Active cancel drains session & closes fd before returning
    let dest = tmpDir.appendingPathComponent("active-cancel.bin")
    let started = AsyncSignal()

    let task = Task {
      try await downloader.download(
        id: "active-cancel-id",
        urlString: server.url("/slow"),
        destination: dest,
        expectedBytes: Int64(payload.count),
        parallelThresholdBytes: 64 * 1024
      ) { written, _ in
        if written > 0 {
          started.signal()
        }
      }
    }

    await started.wait()
    await downloader.cancel(id: "active-cancel-id")

    // Immediately clean up files after await cancel() — late callbacks must NOT resurrect them.
    let partial = FastModelDownloader.partialFileURL(for: dest)
    let cp = FastModelDownloader.partsCheckpointURL(for: dest)
    try? FileManager.default.removeItem(at: partial)
    try? FileManager.default.removeItem(at: cp)

    do {
      try await task.value
      expect(false, "active cancelled download must throw .cancelled")
    } catch let err as FastModelDownloader.DownloadError {
      expect(err == .cancelled, "expected .cancelled, got \(err)")
    }

    try await Task.sleep(nanoseconds: 100_000_000)
    expect(!FileManager.default.fileExists(atPath: partial.path), ".partial must not be resurrected after cancel")
    expect(!FileManager.default.fileExists(atPath: cp.path), ".partial.parts must not be resurrected after cancel")
  }

  private static func testPauseForBackgroundPersistsCheckpointAndResumes() async throws {
    let payload = makeDeterministicData(count: 256 * 1024)
    let pauseModeLock = NSLock()
    var slowMode = true

    let server = try LocalHTTPServer { req, clientFD in
      let isSlow = pauseModeLock.withLock { slowMode }
      if req.headers["range"] == "bytes=0-0" || !isSlow {
        LocalHTTPServer.serveRangePayload(req: req, clientFD: clientFD, payload: payload, etag: "\"bg\"")
        return
      }
      LocalHTTPServer.serveRangePayload(
        req: req,
        clientFD: clientFD,
        payload: payload,
        etag: "\"bg\"",
        chunkSize: 4096,
        chunkDelayUsec: 20_000
      )
    }
    defer { server.stop() }

    let tmpDir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: tmpDir) }
    let dest = tmpDir.appendingPathComponent("bg-paused.bin")
    let downloader = FastModelDownloader()

    let progressReady = AsyncSignal()

    let task = Task {
      try await downloader.download(
        id: "bg-pause-id",
        urlString: server.url("/bg"),
        destination: dest,
        expectedBytes: Int64(payload.count),
        parallelThresholdBytes: 64 * 1024
      ) { written, _ in
        if written >= 16 * 1024 {
          progressReady.signal()
        }
      }
    }

    await progressReady.wait()
    downloader.pauseForBackground(id: "bg-pause-id")

    do {
      try await task.value
      expect(false, "background pause must throw .backgroundPaused")
    } catch let err as FastModelDownloader.DownloadError {
      expect(err == .backgroundPaused, "expected .backgroundPaused, got \(err)")
    }

    let cpURL = FastModelDownloader.partsCheckpointURL(for: dest)
    let cpData = try Data(contentsOf: cpURL)
    let saved = try JSONDecoder().decode(FastModelDownloader.Checkpoint.self, from: cpData)
    expect(
      FastModelDownloader.isValidCheckpoint(
        saved,
        expectedURL: server.url("/bg"),
        expectedTotalBytes: Int64(payload.count),
        expectedETag: "\"bg\""
      ),
      "persisted background checkpoint is valid"
    )
    let savedBytes = saved.parts.reduce(0) { $0 + $1.completedBytes }
    expect(savedBytes > 0, "persisted background checkpoint records non-zero progress")

    // Resume in fast mode and verify exact integrity.
    pauseModeLock.withLock { slowMode = false }
    try await downloader.download(
      id: "bg-resume-id",
      urlString: server.url("/bg"),
      destination: dest,
      expectedBytes: Int64(payload.count),
      parallelThresholdBytes: 64 * 1024
    ) { _, _ in }

    expect(try Data(contentsOf: dest) == payload, "download resumed after background pause matches payload")
  }

  private static func testSingleStreamRetriesOnTransientFailure() async throws {
    let payload = makeDeterministicData(count: 32 * 1024)
    let attemptLock = NSLock()
    var fullGetAttempts = 0

    let server = try LocalHTTPServer { req, clientFD in
      if req.headers["range"] == "bytes=0-0" {
        let header =
          "HTTP/1.1 200 OK\r\n"
          + "Content-Length: \(payload.count)\r\n"
          + "Connection: close\r\n\r\n"
        _ = LocalHTTPServer.writeAll(fd: clientFD, data: Data(header.utf8) + payload)
        return
      }
      let attempt = attemptLock.withLock { () -> Int in
        fullGetAttempts += 1
        return fullGetAttempts
      }
      if attempt == 1 {
        let errResp = "HTTP/1.1 500 Internal Server Error\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
        _ = LocalHTTPServer.writeAll(fd: clientFD, data: Data(errResp.utf8))
        return
      }
      let header =
        "HTTP/1.1 200 OK\r\n"
        + "Content-Length: \(payload.count)\r\n"
        + "Connection: close\r\n\r\n"
      _ = LocalHTTPServer.writeAll(fd: clientFD, data: Data(header.utf8) + payload)
    }
    defer { server.stop() }

    let tmpDir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: tmpDir) }
    let dest = tmpDir.appendingPathComponent("retry-single.bin")

    let downloader = FastModelDownloader()
    try await downloader.download(
      id: "retry-single",
      urlString: server.url("/flaky"),
      destination: dest,
      expectedBytes: Int64(payload.count)
    ) { _, _ in }

    expect(attemptLock.withLock { fullGetAttempts } == 2, "single-stream retried once after HTTP 500")
    expect(try Data(contentsOf: dest) == payload, "retried single-stream matches payload")
  }

  private static func testMismatchedContentRangeFailsWithoutHang() async throws {
    let payload = makeDeterministicData(count: 128 * 1024)
    let server = try LocalHTTPServer { req, clientFD in
      if req.headers["range"] == "bytes=0-0" {
        LocalHTTPServer.serveRangePayload(req: req, clientFD: clientFD, payload: payload, etag: "\"bad\"")
        return
      }
      // Return wrong start offset in Content-Range so part validation fails cleanly.
      let header =
        "HTTP/1.1 206 Partial Content\r\n"
        + "Content-Range: bytes 9999-10099/\(payload.count)\r\n"
        + "Content-Length: 101\r\n"
        + "Connection: close\r\n\r\n"
      _ = LocalHTTPServer.writeAll(fd: clientFD, data: Data(header.utf8) + Data(repeating: 0, count: 101))
    }
    defer { server.stop() }

    let tmpDir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: tmpDir) }
    let dest = tmpDir.appendingPathComponent("bad-range.bin")

    let downloader = FastModelDownloader()
    do {
      try await downloader.download(
        id: "bad-range",
        urlString: server.url("/bad-range"),
        destination: dest,
        expectedBytes: Int64(payload.count),
        parallelThresholdBytes: 64 * 1024
      ) { _, _ in }
      expect(false, "mismatched Content-Range must fail")
    } catch let err as FastModelDownloader.DownloadError {
      if case .incomplete = err {
        // expected
      } else {
        expect(false, "expected .incomplete for mismatched Content-Range, got \(err)")
      }
    }
  }

  private static func testAcceptEncodingIdentityAndGzipped200OKFallback() async throws {
    let line = "{\"vocab\":[\"openwhispr\",\"parakeet\",\"ribbon\",\"transcription\"]}\n"
    let rawPayload = Data(String(repeating: line, count: 20).utf8)
    let gzippedPayload = Data([
      0x1f, 0x8b, 0x08, 0x00, 0x27, 0x93, 0x21, 0x6b, 0x02, 0xff, 0xab, 0x56, 0x2a, 0xcb, 0x4f,
      0x4e, 0x4c, 0x52, 0xb2, 0x8a, 0x56, 0xca, 0x2f, 0x48, 0xcd, 0x2b, 0xcf, 0xc8, 0x2c, 0x2e,
      0x28, 0x52, 0xd2, 0x51, 0x2a, 0x48, 0x2c, 0x4a, 0xcc, 0x4e, 0x4d, 0x2d, 0x01, 0x32, 0x8b,
      0x32, 0x93, 0x92, 0xf2, 0xf3, 0x80, 0x8c, 0x92, 0xa2, 0xc4, 0xbc, 0xe2, 0xe4, 0xa2, 0xcc,
      0x82, 0x92, 0x4c, 0x20, 0x3f, 0xb6, 0x96, 0xab, 0x7a, 0x54, 0xf3, 0xa8, 0xe6, 0x51, 0xcd,
      0xa3, 0x9a, 0x07, 0x56, 0x33, 0x00, 0x13, 0x5d, 0x37, 0x3e, 0xc4, 0x04, 0x00, 0x00,
    ])
    let acceptEncodings = LockedBox<[String]>([])

    let server = try LocalHTTPServer { req, clientFD in
      acceptEncodings.update { $0.append(req.headers["accept-encoding"] ?? "") }
      // Simulate a CDN (like CloudFront) ignoring Range and returning 200 OK + Content-Encoding: gzip
      // with compressed Content-Length (89) much smaller than the uncompressed file size (1220).
      let header =
        "HTTP/1.1 200 OK\r\n"
        + "Content-Type: application/json\r\n"
        + "Content-Encoding: gzip\r\n"
        + "Content-Length: \(gzippedPayload.count)\r\n"
        + "Connection: close\r\n\r\n"
      guard LocalHTTPServer.writeAll(fd: clientFD, data: Data(header.utf8)) else { return }
      _ = LocalHTTPServer.writeAll(fd: clientFD, data: gzippedPayload)
    }
    defer { server.stop() }

    let tmpDir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: tmpDir) }
    let dest = tmpDir.appendingPathComponent("parakeet_vocab.json")

    let downloader = FastModelDownloader()
    try await downloader.download(
      id: "gzip-200",
      urlString: server.url("/parakeet_vocab.json"),
      destination: dest,
      expectedBytes: Int64(rawPayload.count),
      parallelThresholdBytes: 64 * 1024
    ) { _, _ in }

    let seenEncodings = acceptEncodings.get()
    expect(seenEncodings.count >= 2, "probe and single-stream requests were sent")
    expect(seenEncodings.allSatisfy { $0.lowercased() == "identity" }, "all requests send Accept-Encoding: identity")
    let downloaded = try Data(contentsOf: dest)
    expect(downloaded == rawPayload, "gzipped 200 OK decompresses to exact uncompressed payload")
  }

  private static func testInitialProbeRetriesOnTransient502() async throws {
    let payload = makeDeterministicData(count: 32 * 1024)
    let probeHits = LockedBox<Int>(0)

    let server = try LocalHTTPServer { req, clientFD in
      if req.headers["range"] == "bytes=0-0" {
        var hit = 0
        probeHits.update {
          $0 += 1
          hit = $0
        }
        if hit == 1 {
          let err = "HTTP/1.1 502 Bad Gateway\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
          _ = LocalHTTPServer.writeAll(fd: clientFD, data: Data(err.utf8))
          return
        }
      }
      LocalHTTPServer.serveRangePayload(req: req, clientFD: clientFD, payload: payload, etag: "\"v1\"")
    }
    defer { server.stop() }

    let tmpDir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: tmpDir) }
    let dest = tmpDir.appendingPathComponent("probe-retry.bin")

    let downloader = FastModelDownloader()
    try await downloader.download(
      id: "probe-retry",
      urlString: server.url("/probe-retry.bin"),
      destination: dest,
      expectedBytes: Int64(payload.count),
      parallelThresholdBytes: 64 * 1024
    ) { _, _ in }

    expect(probeHits.get() == 2, "initial probe retried after transient 502")
    expect(try Data(contentsOf: dest) == payload, "downloaded exact payload after probe retry")
  }

  private static func testPauseBeforeStartThrowsBackgroundPaused() async throws {
    let tmpDir = try makeTempDir()
    defer { try? FileManager.default.removeItem(at: tmpDir) }
    let dest = tmpDir.appendingPathComponent("paused-before-start.bin")

    let downloader = FastModelDownloader()
    downloader.pauseForBackground(id: "early-pause")
    do {
      try await downloader.download(
        id: "early-pause",
        urlString: "https://example.invalid/model.bin",
        destination: dest,
        expectedBytes: nil
      ) { _, _ in }
      expect(false, "paused-before-start download must throw backgroundPaused")
    } catch let err as FastModelDownloader.DownloadError {
      expect(err == .backgroundPaused, "expected .backgroundPaused, got \(err)")
    }
  }
}

// MARK: - Concurrency helpers for Swift 5/6 clean tests

private final class LockedBox<T>: @unchecked Sendable {
  private let lock = NSLock()
  private var value: T

  init(_ value: T) { self.value = value }

  func get() -> T {
    lock.withLock { value }
  }

  func update(_ body: (inout T) -> Void) {
    lock.withLock { body(&value) }
  }
}

private final class AsyncSignal: @unchecked Sendable {
  private let lock = NSLock()
  private var signalled = false
  private var waiters: [CheckedContinuation<Void, Never>] = []

  func signal() {
    let toResume: [CheckedContinuation<Void, Never>] = lock.withLock {
      if signalled { return [] }
      signalled = true
      let list = waiters
      waiters.removeAll()
      return list
    }
    for waiter in toResume {
      waiter.resume()
    }
  }

  func wait() async {
    await withCheckedContinuation { (continuation: CheckedContinuation<Void, Never>) in
      lock.lock()
      if signalled {
        lock.unlock()
        continuation.resume()
        return
      }
      waiters.append(continuation)
      lock.unlock()
    }
  }
}

// MARK: - Minimal POSIX TCP HTTP test server (zero external dependencies)

private final class LocalHTTPServer: @unchecked Sendable {
  struct Request {
    let method: String
    let path: String
    let headers: [String: String]
  }

  private let listenFD: Int32
  let port: UInt16
  private let lock = NSLock()
  private var stopped = false
  private let acceptQueue = DispatchQueue(label: "fast-dl-test.server.accept")
  private let workerQueue = DispatchQueue(label: "fast-dl-test.server.worker", attributes: .concurrent)
  private let handler: (Request, Int32) -> Void

  init(handler: @escaping (Request, Int32) -> Void) throws {
    self.handler = handler
    let fd = Darwin.socket(AF_INET, SOCK_STREAM, 0)
    guard fd >= 0 else {
      throw NSError(domain: "LocalHTTPServer", code: Int(errno))
    }
    var yes: Int32 = 1
    Darwin.setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))

    var addr = sockaddr_in()
    addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    addr.sin_family = sa_family_t(AF_INET)
    addr.sin_port = 0
    addr.sin_addr = in_addr(s_addr: inet_addr("127.0.0.1"))

    let bindRes = withUnsafePointer(to: &addr) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        Darwin.bind(fd, $0, socklen_t(MemoryLayout<sockaddr_in>.size))
      }
    }
    guard bindRes == 0 else {
      Darwin.close(fd)
      throw NSError(domain: "LocalHTTPServer", code: Int(errno))
    }
    guard Darwin.listen(fd, 64) == 0 else {
      Darwin.close(fd)
      throw NSError(domain: "LocalHTTPServer", code: Int(errno))
    }

    var boundAddr = sockaddr_in()
    var addrLen = socklen_t(MemoryLayout<sockaddr_in>.size)
    let nameRes = withUnsafeMutablePointer(to: &boundAddr) {
      $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
        Darwin.getsockname(fd, $0, &addrLen)
      }
    }
    guard nameRes == 0 else {
      Darwin.close(fd)
      throw NSError(domain: "LocalHTTPServer", code: Int(errno))
    }
    self.listenFD = fd
    self.port = UInt16(bigEndian: boundAddr.sin_port)

    acceptQueue.async { [weak self] in
      self?.acceptLoop()
    }
  }

  func url(_ path: String) -> String {
    "http://127.0.0.1:\(port)\(path)"
  }

  func stop() {
    let shouldClose = lock.withLock { () -> Bool in
      if stopped { return false }
      stopped = true
      return true
    }
    if shouldClose {
      Darwin.shutdown(listenFD, SHUT_RDWR)
      Darwin.close(listenFD)
    }
  }

  private func acceptLoop() {
    while true {
      var clientAddr = sockaddr_in()
      var len = socklen_t(MemoryLayout<sockaddr_in>.size)
      let clientFD = withUnsafeMutablePointer(to: &clientAddr) {
        $0.withMemoryRebound(to: sockaddr.self, capacity: 1) {
          Darwin.accept(listenFD, $0, &len)
        }
      }
      if clientFD < 0 {
        if lock.withLock({ stopped }) { return }
        if errno == EINTR { continue }
        return
      }
      var noSigPipe: Int32 = 1
      Darwin.setsockopt(clientFD, SOL_SOCKET, SO_NOSIGPIPE, &noSigPipe, socklen_t(MemoryLayout<Int32>.size))
      workerQueue.async { [weak self] in
        defer { Darwin.close(clientFD) }
        guard let self, let req = Self.readRequest(fd: clientFD) else { return }
        self.handler(req, clientFD)
      }
    }
  }

  private static func readRequest(fd: Int32) -> Request? {
    var buffer = Data()
    var chunk = [UInt8](repeating: 0, count: 4096)
    let separator = Data("\r\n\r\n".utf8)
    while buffer.count < 64 * 1024 {
      let n = Darwin.read(fd, &chunk, chunk.count)
      if n <= 0 { break }
      buffer.append(contentsOf: chunk[0..<n])
      if buffer.range(of: separator) != nil { break }
    }
    guard let headerEnd = buffer.range(of: separator),
      let text = String(data: buffer.subdata(in: 0..<headerEnd.lowerBound), encoding: .utf8)
    else { return nil }
    let lines = text.components(separatedBy: "\r\n")
    guard let requestLine = lines.first else { return nil }
    let parts = requestLine.split(separator: " ")
    guard parts.count >= 2 else { return nil }
    var headers: [String: String] = [:]
    for line in lines.dropFirst() {
      guard let colon = line.firstIndex(of: ":") else { continue }
      let key = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
      let val = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
      headers[key] = val
    }
    return Request(method: String(parts[0]), path: String(parts[1]), headers: headers)
  }

  static func writeAll(fd: Int32, data: Data) -> Bool {
    data.withUnsafeBytes { raw in
      guard let base = raw.baseAddress else { return true }
      var sent = 0
      while sent < raw.count {
        let res = Darwin.write(fd, base.advanced(by: sent), raw.count - sent)
        if res < 0 {
          if errno == EINTR { continue }
          return false
        }
        if res == 0 { return false }
        sent += res
      }
      return true
    }
  }

  static func serveRangePayload(
    req: Request,
    clientFD: Int32,
    payload: Data,
    etag: String?,
    chunkSize: Int = 64 * 1024,
    chunkDelayUsec: useconds_t = 0
  ) {
    let etagHeader = etag.map { "ETag: \($0)\r\n" } ?? ""
    if let range = req.headers["range"], range.lowercased().hasPrefix("bytes=") {
      let spec = range.dropFirst(6)
      let bounds = spec.split(separator: "-", maxSplits: 1, omittingEmptySubsequences: false)
      if bounds.count == 2,
        let start = Int(bounds[0]),
        start >= 0,
        start < payload.count
      {
        let end = bounds[1].isEmpty ? (payload.count - 1) : min(payload.count - 1, Int(bounds[1]) ?? (payload.count - 1))
        let slice = payload.subdata(in: start..<(end + 1))
        let header =
          "HTTP/1.1 206 Partial Content\r\n"
          + "Accept-Ranges: bytes\r\n"
          + "Content-Range: bytes \(start)-\(end)/\(payload.count)\r\n"
          + "Content-Length: \(slice.count)\r\n"
          + etagHeader
          + "Connection: close\r\n\r\n"
        guard writeAll(fd: clientFD, data: Data(header.utf8)) else { return }
        var offset = 0
        while offset < slice.count {
          let next = min(offset + chunkSize, slice.count)
          if !writeAll(fd: clientFD, data: slice.subdata(in: offset..<next)) { return }
          offset = next
          if chunkDelayUsec > 0 && offset < slice.count {
            usleep(chunkDelayUsec)
          }
        }
        return
      }
    }

    let header =
      "HTTP/1.1 200 OK\r\n"
      + "Accept-Ranges: bytes\r\n"
      + "Content-Length: \(payload.count)\r\n"
      + etagHeader
      + "Connection: close\r\n\r\n"
    guard writeAll(fd: clientFD, data: Data(header.utf8)) else { return }
    _ = writeAll(fd: clientFD, data: payload)
  }
}
