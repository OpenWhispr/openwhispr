import Darwin
import Foundation

@main
struct FastModelDownloaderTests {
  static func main() throws {
    testPartitions()
    testContentRangeParsing()
    try testParallelPwriteAssembly()
    testRateLimitDetection()
    print("PASS")
  }

  private static func expect(_ condition: Bool, _ message: String) {
    if !condition {
      fputs("FAIL: \(message)\n", stderr)
      exit(1)
    }
  }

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
    expect(
      FastModelDownloader.parseContentRangeTotal("bytes 0-0/*") == nil,
      "rejects wildcard total"
    )
    expect(
      FastModelDownloader.parseContentRangeTotal(nil) == nil,
      "handles nil header"
    )
  }

  private static func testParallelPwriteAssembly() throws {
    let tmpDir = FileManager.default.temporaryDirectory.appendingPathComponent(
      "fast-dl-test-\(UUID().uuidString)", isDirectory: true
    )
    try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tmpDir) }

    let fileURL = tmpDir.appendingPathComponent("assembled.bin")
    let total = 4096
    let fd = Darwin.open(fileURL.path, O_RDWR | O_CREAT | O_TRUNC, S_IRUSR | S_IWUSR)
    expect(fd >= 0, "opens temp file")
    defer { Darwin.close(fd) }
    expect(Darwin.ftruncate(fd, off_t(total)) == 0, "preallocates file")

    // Write 4 parts out of order using pwriteAll.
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
}
