import Foundation
import zlib

@main
struct ZipArchiveExtractorTests {
  static func main() throws {
    try testZipArchiveExtractor()
    print("PASS")
  }

  static func expect(_ condition: Bool, _ message: String) {
    if !condition {
      fputs("FAIL: \(message)\n", stderr)
      exit(1)
    }
  }

  static func expectExtractionError(
    _ message: String,
    matching predicate: (ZipArchiveExtractor.ExtractionError) -> Bool,
    _ block: () throws -> Void
  ) {
    do {
      try block()
      fputs("FAIL: expected error: \(message)\n", stderr)
      exit(1)
    } catch let error as ZipArchiveExtractor.ExtractionError {
      if !predicate(error) {
        fputs("FAIL: wrong ExtractionError (\(error)): \(message)\n", stderr)
        exit(1)
      }
    } catch {
      fputs("FAIL: expected ExtractionError but got \(error): \(message)\n", stderr)
      exit(1)
    }
  }

  // MARK: - ZipArchiveExtractor

  private static func appendLE16(_ data: inout Data, _ value: UInt16) {
    var v = value.littleEndian
    withUnsafeBytes(of: &v) { data.append(contentsOf: $0) }
  }

  private static func appendLE32(_ data: inout Data, _ value: UInt32) {
    var v = value.littleEndian
    withUnsafeBytes(of: &v) { data.append(contentsOf: $0) }
  }

  /// Builds a minimal single-entry stored ZIP archive (used to craft Zip Slip / CRC test cases).
  private static func buildStoredZip(entryName: String, payload: Data, overrideCrc32: UInt32? = nil) -> Data {
    let nameData = Data(entryName.utf8)
    let crc: UInt32 =
      overrideCrc32
      ?? payload.withUnsafeBytes { raw in
        let base = raw.bindMemory(to: Bytef.self).baseAddress
        return UInt32(zlib.crc32(0, base, uInt(payload.count)))
      }

    var zip = Data()
    // Local file header
    appendLE32(&zip, 0x0403_4b50)
    appendLE16(&zip, 20)  // version needed
    appendLE16(&zip, 0)  // flags
    appendLE16(&zip, 0)  // method: stored
    appendLE16(&zip, 0)  // mod time
    appendLE16(&zip, 0)  // mod date
    appendLE32(&zip, crc)
    appendLE32(&zip, UInt32(payload.count))
    appendLE32(&zip, UInt32(payload.count))
    appendLE16(&zip, UInt16(nameData.count))
    appendLE16(&zip, 0)  // extra len
    zip.append(nameData)
    zip.append(payload)

    let cdOffset = UInt32(zip.count)
    // Central directory header
    appendLE32(&zip, 0x0201_4b50)
    appendLE16(&zip, 0x0314)  // version made by (Unix)
    appendLE16(&zip, 20)  // version needed
    appendLE16(&zip, 0)  // flags
    appendLE16(&zip, 0)  // method: stored
    appendLE16(&zip, 0)  // mod time
    appendLE16(&zip, 0)  // mod date
    appendLE32(&zip, crc)
    appendLE32(&zip, UInt32(payload.count))
    appendLE32(&zip, UInt32(payload.count))
    appendLE16(&zip, UInt16(nameData.count))
    appendLE16(&zip, 0)  // extra len
    appendLE16(&zip, 0)  // comment len
    appendLE16(&zip, 0)  // disk start
    appendLE16(&zip, 0)  // internal attr
    appendLE32(&zip, 0o100644 << 16)  // external attr (regular file)
    appendLE32(&zip, 0)  // local header offset
    zip.append(nameData)

    let cdSize = UInt32(zip.count) - cdOffset
    // EOCD
    appendLE32(&zip, 0x0605_4b50)
    appendLE16(&zip, 0)  // disk number
    appendLE16(&zip, 0)  // cd start disk
    appendLE16(&zip, 1)  // entries on disk
    appendLE16(&zip, 1)  // total entries
    appendLE32(&zip, cdSize)
    appendLE32(&zip, cdOffset)
    appendLE16(&zip, 0)  // comment len
    return zip
  }

  static func testZipArchiveExtractor() throws {
    let tmp = FileManager.default.temporaryDirectory.appendingPathComponent(
      "zip-test-\(UUID().uuidString)", isDirectory: true
    )
    defer { try? FileManager.default.removeItem(at: tmp) }
    try FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)

    let srcDir = tmp.appendingPathComponent("src/openwhispr-ribbon-1-coreml", isDirectory: true)
    try FileManager.default.createDirectory(
      at: srcDir.appendingPathComponent("Encoder.mlmodelc", isDirectory: true),
      withIntermediateDirectories: true
    )
    let vocabPayload = #"{"0":"<unk>","8197":"▁test"}"#
    try vocabPayload.write(
      to: srcDir.appendingPathComponent("parakeet_vocab.json"), atomically: true, encoding: .utf8
    )
    let weightsPayload = Data((0..<4096).map { UInt8($0 & 0xFF) })
    try weightsPayload.write(
      to: srcDir.appendingPathComponent("Encoder.mlmodelc/weight.bin")
    )
    // >256 KiB highly compressible payload (compresses to <2 KiB, expands across multiple 64 KiB chunks).
    var bigCompressible = Data(repeating: 0x00, count: 512 * 1024)
    bigCompressible[0] = 0xAA
    bigCompressible[bigCompressible.count / 2] = 0x55
    bigCompressible[bigCompressible.count - 1] = 0xFF
    try bigCompressible.write(
      to: srcDir.appendingPathComponent("Encoder.mlmodelc/zeros.bin")
    )

    // 1. Deflated archive with >256 KiB highly compressible entry
    let deflatedZipURL = tmp.appendingPathComponent("ribbon-deflated.zip")
    let zipDeflate = Process()
    zipDeflate.executableURL = URL(fileURLWithPath: "/usr/bin/zip")
    zipDeflate.currentDirectoryURL = tmp.appendingPathComponent("src")
    zipDeflate.arguments = ["-qr9", deflatedZipURL.path, "openwhispr-ribbon-1-coreml"]
    try zipDeflate.run()
    zipDeflate.waitUntilExit()
    expect(zipDeflate.terminationStatus == 0, "deflated zip creation failed")

    let sha = try ZipArchiveExtractor.sha256Hex(of: deflatedZipURL)
    let outDir = tmp.appendingPathComponent("out-deflated", isDirectory: true)
    try ZipArchiveExtractor.extract(
      zipURL: deflatedZipURL,
      to: outDir,
      expectedSha256: sha,
      archiveRoot: "openwhispr-ribbon-1-coreml"
    )

    let extractedVocab = try String(
      contentsOf: outDir.appendingPathComponent("parakeet_vocab.json"), encoding: .utf8
    )
    expect(extractedVocab == vocabPayload, "extracted vocab mismatch")
    let extractedWeights = try Data(
      contentsOf: outDir.appendingPathComponent("Encoder.mlmodelc/weight.bin")
    )
    expect(extractedWeights == weightsPayload, "extracted binary weight mismatch")
    let extractedBig = try Data(
      contentsOf: outDir.appendingPathComponent("Encoder.mlmodelc/zeros.bin")
    )
    expect(extractedBig == bigCompressible, "extracted >256 KiB compressible entry mismatch")

    // 2. Stored (uncompressed) archive
    let storedZipURL = tmp.appendingPathComponent("ribbon-stored.zip")
    let zipStore = Process()
    zipStore.executableURL = URL(fileURLWithPath: "/usr/bin/zip")
    zipStore.currentDirectoryURL = tmp.appendingPathComponent("src")
    zipStore.arguments = ["-qr0", storedZipURL.path, "openwhispr-ribbon-1-coreml"]
    try zipStore.run()
    zipStore.waitUntilExit()
    expect(zipStore.terminationStatus == 0, "stored zip creation failed")

    let storedSha = try ZipArchiveExtractor.sha256Hex(of: storedZipURL)
    let outStoredDir = tmp.appendingPathComponent("out-stored", isDirectory: true)
    try ZipArchiveExtractor.extract(
      zipURL: storedZipURL,
      to: outStoredDir,
      expectedSha256: storedSha,
      archiveRoot: "openwhispr-ribbon-1-coreml"
    )
    let storedExtractedBig = try Data(
      contentsOf: outStoredDir.appendingPathComponent("Encoder.mlmodelc/zeros.bin")
    )
    expect(storedExtractedBig == bigCompressible, "stored entry extraction mismatch")

    // 3. SHA-256 mismatch
    expectExtractionError("SHA-256 mismatch should throw sha256Mismatch", matching: {
      if case .sha256Mismatch = $0 { return true }
      return false
    }) {
      try ZipArchiveExtractor.extract(
        zipURL: deflatedZipURL,
        to: tmp.appendingPathComponent("out-bad-sha", isDirectory: true),
        expectedSha256: String(repeating: "0", count: 64)
      )
    }

    // 4. CRC-32 mismatch
    let badCrcZipURL = tmp.appendingPathComponent("bad-crc.zip")
    let badCrcData = buildStoredZip(
      entryName: "vocab.json",
      payload: Data("corrupted-payload".utf8),
      overrideCrc32: 0xDEAD_BEEF
    )
    try badCrcData.write(to: badCrcZipURL)
    let badCrcSha = try ZipArchiveExtractor.sha256Hex(of: badCrcZipURL)
    expectExtractionError("CRC-32 mismatch should throw corruptArchive", matching: {
      if case .corruptArchive(let detail) = $0 { return detail.contains("CRC-32") }
      return false
    }) {
      try ZipArchiveExtractor.extract(
        zipURL: badCrcZipURL,
        to: tmp.appendingPathComponent("out-bad-crc", isDirectory: true),
        expectedSha256: badCrcSha
      )
    }

    // 5. Zip Slip `../` traversal rejection
    let slipZipURL = tmp.appendingPathComponent("zip-slip.zip")
    let slipData = buildStoredZip(entryName: "../evil.txt", payload: Data("pwn".utf8))
    try slipData.write(to: slipZipURL)
    expectExtractionError("Zip Slip ../ entry should throw unsafeEntryPath", matching: {
      if case .unsafeEntryPath = $0 { return true }
      return false
    }) {
      try ZipArchiveExtractor.extract(
        zipURL: slipZipURL,
        to: tmp.appendingPathComponent("out-slip", isDirectory: true)
      )
    }

    // 6. Symlink entry rejection
    let symSrc = tmp.appendingPathComponent("sym-src", isDirectory: true)
    try FileManager.default.createDirectory(at: symSrc, withIntermediateDirectories: true)
    try FileManager.default.createSymbolicLink(
      atPath: symSrc.appendingPathComponent("link.txt").path,
      withDestinationPath: "/etc/hosts"
    )
    let symZipURL = tmp.appendingPathComponent("symlink.zip")
    let zipSym = Process()
    zipSym.executableURL = URL(fileURLWithPath: "/usr/bin/zip")
    zipSym.currentDirectoryURL = symSrc
    zipSym.arguments = ["-qry", symZipURL.path, "link.txt"]
    try zipSym.run()
    zipSym.waitUntilExit()
    expect(zipSym.terminationStatus == 0, "symlink zip creation failed")

    expectExtractionError("symlink ZIP entry should throw unsafeEntryPath", matching: {
      if case .unsafeEntryPath = $0 { return true }
      return false
    }) {
      try ZipArchiveExtractor.extract(
        zipURL: symZipURL,
        to: tmp.appendingPathComponent("out-sym", isDirectory: true)
      )
    }

    // 7. `/private/...` destination path (matches iOS App Group container paths under `/private/var/...`)
    let privateTmpRoot = URL(
      fileURLWithPath: "/private/tmp/zip-private-test-\(UUID().uuidString)",
      isDirectory: true
    )
    defer { try? FileManager.default.removeItem(at: privateTmpRoot) }
    let privateDest = privateTmpRoot.appendingPathComponent(
      "Application Support/SpeechModels/openwhispr-ribbon-1.downloading/extracted",
      isDirectory: true
    )
    try ZipArchiveExtractor.extract(
      zipURL: deflatedZipURL,
      to: privateDest,
      expectedSha256: sha,
      archiveRoot: "openwhispr-ribbon-1-coreml"
    )
    let privateExtractedWeights = try Data(
      contentsOf: privateDest.appendingPathComponent("Encoder.mlmodelc/weight.bin")
    )
    expect(
      privateExtractedWeights == weightsPayload,
      "extraction into /private/... destination failed"
    )

    // 8. Zip Slip must still be rejected when extracting into a `/private/...` destination
    expectExtractionError("Zip Slip into /private/... should throw unsafeEntryPath", matching: {
      if case .unsafeEntryPath = $0 { return true }
      return false
    }) {
      try ZipArchiveExtractor.extract(
        zipURL: slipZipURL,
        to: privateTmpRoot.appendingPathComponent("Application Support/out-slip", isDirectory: true)
      )
    }
  }
}
