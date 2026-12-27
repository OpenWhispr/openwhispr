import CryptoKit
import Foundation
import zlib

/// Minimal, streaming ZIP archive verifier and extractor using Apple's built-in `CryptoKit` and
/// `zlib` (no third-party Swift dependencies). Designed for large CoreML `.mlmodelc` archives on
/// iOS: verifies SHA-256 and inflates entries in fixed-size 64 KiB chunks so memory stays flat
/// even when extracting 600 MB weight files.
enum ZipArchiveExtractor {
  enum ExtractionError: LocalizedError {
    case unreadableArchive(String)
    case sha256Mismatch(expected: String, actual: String)
    case unsupportedCompression(UInt16, String)
    case corruptArchive(String)
    case unsafeEntryPath(String)
    case inflateFailed(Int32, String)

    var errorDescription: String? {
      switch self {
      case .unreadableArchive(let detail):
        return "Could not read archive: \(detail)"
      case .sha256Mismatch(let expected, let actual):
        return "Archive SHA-256 mismatch (expected \(expected.prefix(12))..., got \(actual.prefix(12))...)"
      case .unsupportedCompression(let method, let entry):
        return "Unsupported ZIP compression method \(method) for \(entry)"
      case .corruptArchive(let detail):
        return "Corrupt ZIP archive: \(detail)"
      case .unsafeEntryPath(let entry):
        return "Refusing unsafe ZIP entry path: \(entry)"
      case .inflateFailed(let code, let entry):
        return "Failed to inflate \(entry) (zlib error \(code))"
      }
    }
  }

  private struct CentralEntry {
    let name: String
    let compressionMethod: UInt16
    let crc32: UInt32
    let compressedSize: UInt64
    let uncompressedSize: UInt64
    let localHeaderOffset: UInt64
    let isDirectory: Bool
  }

  private static let eocdSignature: UInt32 = 0x0605_4b50
  private static let centralSignature: UInt32 = 0x0201_4b50
  private static let localSignature: UInt32 = 0x0403_4b50
  private static let zip64LocatorSignature: UInt32 = 0x0706_4b50
  private static let zip64EocdSignature: UInt32 = 0x0606_4b50
  private static let chunkSize = 64 * 1024
  private static let maxCentralDirectoryBytes: UInt64 = 16 * 1024 * 1024
  private static let maxTotalExtractedBytes: UInt64 = 2 * 1024 * 1024 * 1024

  /// Computes lowercase hex SHA-256 of `fileURL` in streaming 1 MiB chunks.
  static func sha256Hex(of fileURL: URL) throws -> String {
    let handle = try FileHandle(forReadingFrom: fileURL)
    defer { try? handle.close() }
    var hasher = SHA256()
    // Each read is autoreleased; without a pool per chunk the whole archive stays in memory.
    var reachedEnd = false
    while !reachedEnd {
      try autoreleasepool {
        guard let chunk = try handle.read(upToCount: 1024 * 1024), !chunk.isEmpty else {
          reachedEnd = true
          return
        }
        hasher.update(data: chunk)
      }
    }
    return hasher.finalize().map { String(format: "%02x", $0) }.joined()
  }

  /// Verifies `expectedSha256` (when non-nil) and extracts `zipURL` into `destinationDir`.
  /// If `archiveRoot` is provided (e.g. `"openwhispr-ribbon-1-coreml"`), entries under
  /// `<archiveRoot>/` are stripped of that leading component.
  static func extract(
    zipURL: URL,
    to destinationDir: URL,
    expectedSha256: String? = nil,
    archiveRoot: String? = nil
  ) throws {
    if let expected = expectedSha256?.lowercased(), !expected.isEmpty {
      let actual = try sha256Hex(of: zipURL)
      guard actual == expected else {
        throw ExtractionError.sha256Mismatch(expected: expected, actual: actual)
      }
    }

    let handle = try FileHandle(forReadingFrom: zipURL)
    defer { try? handle.close() }

    let fileSize = try handle.seekToEnd()
    guard fileSize >= 22 else {
      throw ExtractionError.corruptArchive("archive too small")
    }

    let entries = try readCentralDirectory(handle: handle, fileSize: fileSize)
    let fm = FileManager.default
    try fm.createDirectory(at: destinationDir, withIntermediateDirectories: true)
    // Resolve symlinks once on the existing root and derive child paths lexically with
    // `.standardized` instead of `.standardizedFileURL`. On Darwin, `.standardizedFileURL`
    // strips `/private` from existing `/private/var/...` (App Group) paths while keeping
    // `/private` on non-existent children, making the prefix check fail for every entry.
    let canonicalRootURL = destinationDir.resolvingSymlinksInPath().standardized
    let canonicalRoot = canonicalRootURL.path

    let normalizedPrefix: String? = archiveRoot.flatMap { raw in
      let trimmed = raw.trimmingCharacters(in: CharacterSet(charactersIn: "/"))
      return trimmed.isEmpty ? nil : trimmed + "/"
    }

    var totalExtractedBytes: UInt64 = 0

    for entry in entries {
      if entry.name.contains("\0") {
        throw ExtractionError.unsafeEntryPath(entry.name)
      }

      // Skip macOS AppleDouble / Finder metadata entries.
      if entry.name.hasPrefix("__MACOSX/") || entry.name == "__MACOSX" {
        continue
      }

      var relativePath = entry.name
      if let prefix = normalizedPrefix {
        if relativePath == String(prefix.dropLast()) || relativePath == prefix {
          continue
        }
        if relativePath.hasPrefix(prefix) {
          relativePath = String(relativePath.dropFirst(prefix.count))
        }
      }

      while relativePath.hasPrefix("/") {
        relativePath.removeFirst()
      }
      if relativePath.isEmpty {
        continue
      }

      // Guard against zip-slip traversal.
      let parts = relativePath.split(separator: "/")
      if parts.contains("..") || parts.contains(".") {
        throw ExtractionError.unsafeEntryPath(entry.name)
      }

      let targetURL = canonicalRootURL.appendingPathComponent(relativePath).standardized
      let targetPath = targetURL.path
      guard targetPath == canonicalRoot || targetPath.hasPrefix(canonicalRoot + "/") else {
        throw ExtractionError.unsafeEntryPath(entry.name)
      }

      if entry.isDirectory {
        try fm.createDirectory(at: targetURL, withIntermediateDirectories: true)
        continue
      }

      try fm.createDirectory(
        at: targetURL.deletingLastPathComponent(),
        withIntermediateDirectories: true
      )
      try extractFileEntry(
        entry,
        handle: handle,
        fileSize: fileSize,
        to: targetURL,
        totalExtractedBytes: &totalExtractedBytes
      )
    }
  }

  // MARK: - Central Directory Parsing

  private static func readCentralDirectory(
    handle: FileHandle,
    fileSize: UInt64
  ) throws -> [CentralEntry] {
    let tailSize = min(fileSize, UInt64(22 + 65_535))
    let tailOffset = fileSize - tailSize
    try handle.seek(toOffset: tailOffset)
    guard let tail = try handle.read(upToCount: Int(tailSize)), tail.count == Int(tailSize) else {
      throw ExtractionError.unreadableArchive("could not read end-of-central-directory")
    }

    var eocdIndex: Int?
    if tail.count >= 22 {
      for idx in stride(from: tail.count - 22, through: 0, by: -1) {
        if readUInt32(tail, at: idx) == eocdSignature {
          let commentLen = Int(readUInt16(tail, at: idx + 20))
          if idx + 22 + commentLen == tail.count {
            eocdIndex = idx
            break
          }
        }
      }
    }
    guard let eocdPos = eocdIndex else {
      throw ExtractionError.corruptArchive("missing end-of-central-directory record")
    }

    var entryCount = UInt64(readUInt16(tail, at: eocdPos + 10))
    var cdSize = UInt64(readUInt32(tail, at: eocdPos + 12))
    var cdOffset = UInt64(readUInt32(tail, at: eocdPos + 16))

    // Handle ZIP64 EOCD when 32-bit fields are saturated.
    if entryCount == 0xFFFF || cdSize == 0xFFFF_FFFF || cdOffset == 0xFFFF_FFFF {
      let eocdFileOffset = tailOffset + UInt64(eocdPos)
      guard eocdFileOffset >= 20 else {
        throw ExtractionError.corruptArchive("missing ZIP64 locator")
      }
      try handle.seek(toOffset: eocdFileOffset - 20)
      guard let locator = try handle.read(upToCount: 20), locator.count == 20,
        readUInt32(locator, at: 0) == zip64LocatorSignature
      else {
        throw ExtractionError.corruptArchive("invalid ZIP64 locator")
      }
      let zip64EocdOffset = readUInt64(locator, at: 8)
      let (z64End, z64Overflow) = zip64EocdOffset.addingReportingOverflow(56)
      guard !z64Overflow, z64End <= fileSize else {
        throw ExtractionError.corruptArchive("ZIP64 EOCD exceeds file size")
      }
      try handle.seek(toOffset: zip64EocdOffset)
      guard let z64 = try handle.read(upToCount: 56), z64.count == 56,
        readUInt32(z64, at: 0) == zip64EocdSignature
      else {
        throw ExtractionError.corruptArchive("invalid ZIP64 EOCD")
      }
      entryCount = readUInt64(z64, at: 32)
      cdSize = readUInt64(z64, at: 40)
      cdOffset = readUInt64(z64, at: 48)
    }

    guard cdSize <= maxCentralDirectoryBytes else {
      throw ExtractionError.corruptArchive("central directory exceeds maximum allowed size")
    }
    let (cdEnd, cdOverflow) = cdOffset.addingReportingOverflow(cdSize)
    guard !cdOverflow, cdEnd <= fileSize else {
      throw ExtractionError.corruptArchive("central directory exceeds file size")
    }

    try handle.seek(toOffset: cdOffset)
    guard let cdData = try handle.read(upToCount: Int(cdSize)), cdData.count == Int(cdSize) else {
      throw ExtractionError.unreadableArchive("could not read central directory")
    }

    var entries: [CentralEntry] = []
    entries.reserveCapacity(Int(min(entryCount, 4096)))
    var cursor = 0

    for _ in 0..<entryCount {
      guard cursor + 46 <= cdData.count, readUInt32(cdData, at: cursor) == centralSignature else {
        throw ExtractionError.corruptArchive("invalid central directory entry header")
      }
      let compressionMethod = readUInt16(cdData, at: cursor + 10)
      let entryCrc32 = readUInt32(cdData, at: cursor + 16)
      var compressedSize = UInt64(readUInt32(cdData, at: cursor + 20))
      var uncompressedSize = UInt64(readUInt32(cdData, at: cursor + 24))
      let nameLen = Int(readUInt16(cdData, at: cursor + 28))
      let extraLen = Int(readUInt16(cdData, at: cursor + 30))
      let commentLen = Int(readUInt16(cdData, at: cursor + 32))
      let externalAttr = readUInt32(cdData, at: cursor + 38)
      var localOffset = UInt64(readUInt32(cdData, at: cursor + 42))

      let nameStart = cursor + 46
      let extraStart = nameStart + nameLen
      let nextCursor = extraStart + extraLen + commentLen
      guard nextCursor <= cdData.count else {
        throw ExtractionError.corruptArchive("central directory entry truncated")
      }

      let nameData = cdData.subdata(in: nameStart..<extraStart)
      guard let name = String(data: nameData, encoding: .utf8) else {
        throw ExtractionError.corruptArchive("non-UTF8 entry name")
      }
      if name.contains("\0") {
        throw ExtractionError.unsafeEntryPath(name)
      }

      // Parse ZIP64 extra field (header ID 0x0001) when any 32-bit field is saturated.
      if compressedSize == 0xFFFF_FFFF || uncompressedSize == 0xFFFF_FFFF || localOffset == 0xFFFF_FFFF {
        var extraCursor = extraStart
        let extraEnd = extraStart + extraLen
        while extraCursor + 4 <= extraEnd {
          let headerId = readUInt16(cdData, at: extraCursor)
          let fieldSize = Int(readUInt16(cdData, at: extraCursor + 2))
          extraCursor += 4
          if headerId == 0x0001 && extraCursor + fieldSize <= extraEnd {
            var zCursor = extraCursor
            if uncompressedSize == 0xFFFF_FFFF && zCursor + 8 <= extraCursor + fieldSize {
              uncompressedSize = readUInt64(cdData, at: zCursor)
              zCursor += 8
            }
            if compressedSize == 0xFFFF_FFFF && zCursor + 8 <= extraCursor + fieldSize {
              compressedSize = readUInt64(cdData, at: zCursor)
              zCursor += 8
            }
            if localOffset == 0xFFFF_FFFF && zCursor + 8 <= extraCursor + fieldSize {
              localOffset = readUInt64(cdData, at: zCursor)
            }
            break
          }
          extraCursor += fieldSize
        }
      }

      // Reject symlinks encoded in POSIX external attributes (S_IFLNK = 0o120000).
      let posixMode = (externalAttr >> 16) & 0xF000
      if posixMode == 0xA000 {
        throw ExtractionError.unsafeEntryPath(name)
      }

      let isDirectory = name.hasSuffix("/") || posixMode == 0x4000
      entries.append(
        CentralEntry(
          name: name,
          compressionMethod: compressionMethod,
          crc32: entryCrc32,
          compressedSize: compressedSize,
          uncompressedSize: uncompressedSize,
          localHeaderOffset: localOffset,
          isDirectory: isDirectory
        )
      )
      cursor = nextCursor
    }

    return entries
  }

  // MARK: - Streaming Entry Extraction

  private static func extractFileEntry(
    _ entry: CentralEntry,
    handle: FileHandle,
    fileSize: UInt64,
    to destinationURL: URL,
    totalExtractedBytes: inout UInt64
  ) throws {
    let (headerEnd, headerOverflow) = entry.localHeaderOffset.addingReportingOverflow(30)
    guard !headerOverflow, headerEnd <= fileSize else {
      throw ExtractionError.corruptArchive("local file header exceeds archive size for \(entry.name)")
    }
    try handle.seek(toOffset: entry.localHeaderOffset)
    guard let localHeader = try handle.read(upToCount: 30), localHeader.count == 30,
      readUInt32(localHeader, at: 0) == localSignature
    else {
      throw ExtractionError.corruptArchive("invalid local file header for \(entry.name)")
    }
    let localNameLen = UInt64(readUInt16(localHeader, at: 26))
    let localExtraLen = UInt64(readUInt16(localHeader, at: 28))
    let (afterName, nameOverflow) = headerEnd.addingReportingOverflow(localNameLen)
    let (dataOffset, extraOverflow) = afterName.addingReportingOverflow(localExtraLen)
    let (dataEnd, dataOverflow) = dataOffset.addingReportingOverflow(entry.compressedSize)
    guard !nameOverflow, !extraOverflow, !dataOverflow, dataEnd <= fileSize else {
      throw ExtractionError.corruptArchive("local file data exceeds archive bounds for \(entry.name)")
    }
    try handle.seek(toOffset: dataOffset)

    FileManager.default.createFile(atPath: destinationURL.path, contents: nil)
    let outHandle = try FileHandle(forWritingTo: destinationURL)
    defer { try? outHandle.close() }

    var totalWritten: UInt64 = 0
    var runningCrc: uLong = zlib.crc32(0, nil, 0)

    func writeVerified(_ data: Data) throws {
      let count = UInt64(data.count)
      guard count > 0 else { return }
      let (nextEntryWritten, entryOverflow) = totalWritten.addingReportingOverflow(count)
      guard !entryOverflow, nextEntryWritten <= entry.uncompressedSize else {
        throw ExtractionError.corruptArchive(
          "entry \(entry.name) exceeds declared uncompressed size"
        )
      }
      let (nextTotal, totalOverflow) = totalExtractedBytes.addingReportingOverflow(count)
      guard !totalOverflow, nextTotal <= maxTotalExtractedBytes else {
        throw ExtractionError.corruptArchive("archive exceeds maximum extracted size")
      }
      try outHandle.write(contentsOf: data)
      data.withUnsafeBytes { raw in
        if let base = raw.bindMemory(to: Bytef.self).baseAddress {
          runningCrc = zlib.crc32(runningCrc, base, uInt(data.count))
        }
      }
      totalWritten = nextEntryWritten
      totalExtractedBytes = nextTotal
    }

    switch entry.compressionMethod {
    case 0:  // Stored (uncompressed)
      guard entry.compressedSize == entry.uncompressedSize else {
        throw ExtractionError.corruptArchive("stored entry size mismatch for \(entry.name)")
      }
      var remaining = entry.compressedSize
      while remaining > 0 {
        try autoreleasepool {
          let toRead = Int(min(remaining, UInt64(chunkSize)))
          guard let chunk = try handle.read(upToCount: toRead), !chunk.isEmpty else {
            throw ExtractionError.corruptArchive("unexpected EOF reading \(entry.name)")
          }
          try writeVerified(chunk)
          remaining -= UInt64(chunk.count)
        }
      }

    case 8:  // Deflate (raw RFC 1951 stream)
      var stream = z_stream()
      let initStatus = inflateInit2_(
        &stream,
        -MAX_WBITS,
        ZLIB_VERSION,
        Int32(MemoryLayout<z_stream>.size)
      )
      guard initStatus == Z_OK else {
        throw ExtractionError.inflateFailed(initStatus, entry.name)
      }
      defer { inflateEnd(&stream) }

      var remaining = entry.compressedSize
      var outBuffer = [UInt8](repeating: 0, count: chunkSize)
      var finished = false

      while remaining > 0 && !finished {
        try autoreleasepool {
          let toRead = Int(min(remaining, UInt64(chunkSize)))
          guard let chunk = try handle.read(upToCount: toRead), !chunk.isEmpty else {
            throw ExtractionError.corruptArchive("unexpected EOF inflating \(entry.name)")
          }
          remaining -= UInt64(chunk.count)

          try chunk.withUnsafeBytes { rawIn in
            guard let baseIn = rawIn.bindMemory(to: Bytef.self).baseAddress else { return }
            stream.next_in = UnsafeMutablePointer(mutating: baseIn)
            stream.avail_in = uInt(chunk.count)

            repeat {
              let status: Int32 = outBuffer.withUnsafeMutableBytes { rawOut in
                let baseOut = rawOut.bindMemory(to: Bytef.self).baseAddress!
                stream.next_out = baseOut
                stream.avail_out = uInt(chunkSize)
                return inflate(&stream, Z_NO_FLUSH)
              }

              let produced = chunkSize - Int(stream.avail_out)
              if produced > 0 {
                try writeVerified(Data(bytes: outBuffer, count: produced))
              }

              if status == Z_STREAM_END {
                finished = true
                break
              } else if status == Z_BUF_ERROR && produced == 0 {
                break
              } else if status != Z_OK && status != Z_BUF_ERROR {
                throw ExtractionError.inflateFailed(status, entry.name)
              }
            } while !finished && (stream.avail_in > 0 || stream.avail_out == 0)
          }
        }
      }

      if !finished {
        stream.next_in = nil
        stream.avail_in = 0
        while !finished {
          let status: Int32 = outBuffer.withUnsafeMutableBytes { rawOut in
            let baseOut = rawOut.bindMemory(to: Bytef.self).baseAddress!
            stream.next_out = baseOut
            stream.avail_out = uInt(chunkSize)
            return inflate(&stream, Z_FINISH)
          }

          let produced = chunkSize - Int(stream.avail_out)
          if produced > 0 {
            try writeVerified(Data(bytes: outBuffer, count: produced))
          }

          if status == Z_STREAM_END {
            finished = true
          } else if status == Z_OK || (status == Z_BUF_ERROR && produced > 0) {
            continue
          } else {
            throw ExtractionError.inflateFailed(status, entry.name)
          }
        }
      }

      guard finished else {
        throw ExtractionError.corruptArchive("incomplete deflate stream for \(entry.name)")
      }

    default:
      throw ExtractionError.unsupportedCompression(entry.compressionMethod, entry.name)
    }

    guard totalWritten == entry.uncompressedSize else {
      throw ExtractionError.corruptArchive(
        "uncompressed size mismatch for \(entry.name) (expected \(entry.uncompressedSize), got \(totalWritten))"
      )
    }
    let actualCrc = UInt32(truncatingIfNeeded: runningCrc)
    guard actualCrc == entry.crc32 else {
      throw ExtractionError.corruptArchive(
        String(
          format: "CRC-32 mismatch for %@ (expected %08x, got %08x)",
          entry.name, entry.crc32, actualCrc
        )
      )
    }
  }

  // MARK: - Little-Endian Readers

  private static func readUInt16(_ data: Data, at offset: Int) -> UInt16 {
    UInt16(data[offset]) | (UInt16(data[offset + 1]) << 8)
  }

  private static func readUInt32(_ data: Data, at offset: Int) -> UInt32 {
    UInt32(data[offset])
      | (UInt32(data[offset + 1]) << 8)
      | (UInt32(data[offset + 2]) << 16)
      | (UInt32(data[offset + 3]) << 24)
  }

  private static func readUInt64(_ data: Data, at offset: Int) -> UInt64 {
    UInt64(readUInt32(data, at: offset)) | (UInt64(readUInt32(data, at: offset + 4)) << 32)
  }
}
