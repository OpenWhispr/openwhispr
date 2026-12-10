import CryptoKit
import Foundation
import zlib

/// Streaming verifier and `byte-shuffle-gzip-v1` unpacker for Cohere Transcribe 2 Nano ONNX
/// weight files. Mirrors desktop `src/helpers/cohereOnnxBundle.js`:
/// - Verifies packed `.bsgz` SHA-256 while streaming gzip decompression
/// - Reverses 4-plane byte shuffle per `storageBlockBytes` (1 MiB) block
/// - Verifies restored byte count and SHA-256 before atomically moving into place
enum CohereBsgzUnpacker {
  enum UnpackError: LocalizedError {
    case sha256Mismatch(kind: String, expected: String, actual: String)
    case sizeMismatch(expected: UInt64, actual: UInt64)
    case inflateFailed(Int32)
    case invalidBlockSize(Int)

    var errorDescription: String? {
      switch self {
      case .sha256Mismatch(let kind, let expected, let actual):
        return "\(kind) SHA-256 mismatch (expected \(expected.prefix(12))..., got \(actual.prefix(12))...)"
      case .sizeMismatch(let expected, let actual):
        return "Restored file size mismatch (expected \(expected) bytes, got \(actual))"
      case .inflateFailed(let code):
        return "Failed to gunzip Cohere weight archive (zlib error \(code))"
      case .invalidBlockSize(let size):
        return "Invalid storage block size: \(size)"
      }
    }
  }

  private static let ioChunkSize = 64 * 1024

  /// Computes lowercase hex SHA-256 of a file in streaming 1 MiB chunks.
  static func sha256Hex(of fileURL: URL) throws -> String {
    let handle = try FileHandle(forReadingFrom: fileURL)
    defer { try? handle.close() }
    var hasher = SHA256()
    // FileHandle returns autoreleased chunks; without a pool per read the whole file stays resident.
    while try autoreleasepool(invoking: {
      guard let chunk = try handle.read(upToCount: 1024 * 1024), !chunk.isEmpty else { return false }
      hasher.update(data: chunk)
      return true
    }) {}
    return hasher.finalize().map { String(format: "%02x", $0) }.joined()
  }

  /// Verifies an uncompressed file's SHA-256 (and optional byte length).
  static func verifyFile(
    at fileURL: URL,
    expectedSha256: String,
    expectedBytes: UInt64? = nil
  ) throws {
    if let expectedBytes {
      let attrs = try FileManager.default.attributesOfItem(atPath: fileURL.path)
      let actualBytes = (attrs[.size] as? NSNumber)?.uint64Value ?? 0
      guard actualBytes == expectedBytes else {
        throw UnpackError.sizeMismatch(expected: expectedBytes, actual: actualBytes)
      }
    }
    let actualSha = try sha256Hex(of: fileURL)
    guard actualSha == expectedSha256.lowercased() else {
      throw UnpackError.sha256Mismatch(
        kind: "File", expected: expectedSha256.lowercased(), actual: actualSha
      )
    }
  }

  /// Reverses the 4-plane byte shuffle used by `byte-shuffle-gzip-v1` on one block.
  static func unshuffle4Bytes(_ input: UnsafeBufferPointer<UInt8>, into output: inout [UInt8]) {
    guard !input.isEmpty else {
      output = []
      return
    }
    let length = input.count
    if output.count != length {
      output = [UInt8](repeating: 0, count: length)
    }
    let plane = length >> 2
    let aligned = plane << 2
    output.withUnsafeMutableBufferPointer { out in
      let src = input.baseAddress!
      let dst = out.baseAddress!
      let p1 = plane
      let p2 = plane * 2
      let p3 = plane * 3
      var i = 0
      while i < plane {
        let base = i << 2
        dst[base] = src[i]
        dst[base + 1] = src[p1 + i]
        dst[base + 2] = src[p2 + i]
        dst[base + 3] = src[p3 + i]
        i += 1
      }
      var tail = aligned
      while tail < length {
        dst[tail] = src[tail]
        tail += 1
      }
    }
  }

  /// Streams `.bsgz` from `srcURL`, verifies packed SHA-256, gunzips and unshuffles in
  /// `storageBlockBytes` blocks, verifies restored byte length & SHA-256, and writes atomically
  /// to `destURL`.
  static func unpack(
    srcURL: URL,
    destURL: URL,
    expectedPackedSha256: String,
    expectedRestoredSha256: String,
    expectedRestoredBytes: UInt64,
    storageBlockBytes: Int = 1_048_576
  ) throws {
    guard storageBlockBytes > 0 else {
      throw UnpackError.invalidBlockSize(storageBlockBytes)
    }

    let fm = FileManager.default
    let destDirectory = destURL.deletingLastPathComponent()
    try fm.createDirectory(at: destDirectory, withIntermediateDirectories: true)

    // An unpack killed mid-write leaves its temp file behind, and staging is installed whole:
    // remove those before they ship with the model.
    let tmpPrefix = destURL.lastPathComponent + ".unpacking-"
    for name in try fm.contentsOfDirectory(atPath: destDirectory.path)
    where name.hasPrefix(tmpPrefix) {
      try? fm.removeItem(at: destDirectory.appendingPathComponent(name))
    }

    let tmpURL = destDirectory.appendingPathComponent(tmpPrefix + UUID().uuidString)
    fm.createFile(atPath: tmpURL.path, contents: nil)
    defer {
      if fm.fileExists(atPath: tmpURL.path) {
        try? fm.removeItem(at: tmpURL)
      }
    }

    let inHandle = try FileHandle(forReadingFrom: srcURL)
    defer { try? inHandle.close() }
    let outHandle = try FileHandle(forWritingTo: tmpURL)
    defer { try? outHandle.close() }

    var stream = z_stream()
    let initStatus = inflateInit2_(
      &stream,
      16 + MAX_WBITS,
      ZLIB_VERSION,
      Int32(MemoryLayout<z_stream>.size)
    )
    guard initStatus == Z_OK else {
      throw UnpackError.inflateFailed(initStatus)
    }
    defer { inflateEnd(&stream) }

    var packedHasher = SHA256()
    var restoredHasher = SHA256()
    var totalRestored: UInt64 = 0

    var blockBuffer = [UInt8](repeating: 0, count: storageBlockBytes)
    var blockFill = 0
    var unshuffled = [UInt8]()
    var inflateOut = [UInt8](repeating: 0, count: ioChunkSize)

    func flushBlock() throws {
      guard blockFill > 0 else { return }
      let count = blockFill
      let count64 = UInt64(count)
      if count64 > expectedRestoredBytes || totalRestored > expectedRestoredBytes - count64 {
        throw UnpackError.sizeMismatch(
          expected: expectedRestoredBytes,
          actual: totalRestored.addingReportingOverflow(count64).partialValue
        )
      }
      blockBuffer.withUnsafeBufferPointer { raw in
        let slice = UnsafeBufferPointer(start: raw.baseAddress, count: count)
        unshuffle4Bytes(slice, into: &unshuffled)
      }
      let data = Data(bytes: unshuffled, count: count)
      try outHandle.write(contentsOf: data)
      restoredHasher.update(data: data)
      totalRestored += count64
      blockFill = 0
    }

    func consumeProduced(_ produced: Int) throws {
      let pending = UInt64(blockFill) + UInt64(produced)
      if pending > expectedRestoredBytes || totalRestored > expectedRestoredBytes - pending {
        throw UnpackError.sizeMismatch(
          expected: expectedRestoredBytes,
          actual: totalRestored.addingReportingOverflow(pending).partialValue
        )
      }
      var offset = 0
      while offset < produced {
        let take = min(produced - offset, storageBlockBytes - blockFill)
        blockBuffer.replaceSubrange(
          blockFill..<(blockFill + take),
          with: inflateOut[offset..<(offset + take)]
        )
        blockFill += take
        offset += take
        if blockFill == storageBlockBytes {
          try flushBlock()
        }
      }
    }

    var streamDone = false
    while try autoreleasepool(invoking: {
      guard let chunk = try inHandle.read(upToCount: ioChunkSize), !chunk.isEmpty else { return false }
      packedHasher.update(data: chunk)
      if streamDone { return true }

      try chunk.withUnsafeBytes { rawIn in
        guard let baseIn = rawIn.bindMemory(to: Bytef.self).baseAddress else { return }
        stream.next_in = UnsafeMutablePointer(mutating: baseIn)
        stream.avail_in = uInt(chunk.count)

        while !streamDone && (stream.avail_in > 0 || stream.avail_out == 0) {
          let status: Int32 = inflateOut.withUnsafeMutableBytes { rawOut in
            let baseOut = rawOut.bindMemory(to: Bytef.self).baseAddress!
            stream.next_out = baseOut
            stream.avail_out = uInt(ioChunkSize)
            return inflate(&stream, Z_NO_FLUSH)
          }

          let produced = ioChunkSize - Int(stream.avail_out)
          if produced > 0 {
            try consumeProduced(produced)
          }

          if status == Z_STREAM_END {
            streamDone = true
          } else if status == Z_BUF_ERROR && produced == 0 {
            break
          } else if status != Z_OK && status != Z_BUF_ERROR {
            throw UnpackError.inflateFailed(status)
          }
        }
      }
      return true
    }) {}

    while !streamDone {
      stream.next_in = nil
      stream.avail_in = 0
      let status: Int32 = inflateOut.withUnsafeMutableBytes { rawOut in
        let baseOut = rawOut.bindMemory(to: Bytef.self).baseAddress!
        stream.next_out = baseOut
        stream.avail_out = uInt(ioChunkSize)
        return inflate(&stream, Z_FINISH)
      }

      let produced = ioChunkSize - Int(stream.avail_out)
      if produced > 0 {
        try consumeProduced(produced)
      }

      if status == Z_STREAM_END {
        streamDone = true
      } else if status == Z_BUF_ERROR && produced == 0 {
        break
      } else if status != Z_OK && status != Z_BUF_ERROR {
        throw UnpackError.inflateFailed(status)
      }
    }

    guard streamDone else {
      throw UnpackError.inflateFailed(Z_DATA_ERROR)
    }
    try flushBlock()
    try outHandle.close()

    let actualPackedSha = packedHasher.finalize().map { String(format: "%02x", $0) }.joined()
    guard actualPackedSha == expectedPackedSha256.lowercased() else {
      throw UnpackError.sha256Mismatch(
        kind: "Packed archive",
        expected: expectedPackedSha256.lowercased(),
        actual: actualPackedSha
      )
    }

    guard totalRestored == expectedRestoredBytes else {
      throw UnpackError.sizeMismatch(expected: expectedRestoredBytes, actual: totalRestored)
    }

    let actualRestoredSha = restoredHasher.finalize().map { String(format: "%02x", $0) }.joined()
    guard actualRestoredSha == expectedRestoredSha256.lowercased() else {
      throw UnpackError.sha256Mismatch(
        kind: "Restored weight",
        expected: expectedRestoredSha256.lowercased(),
        actual: actualRestoredSha
      )
    }

    if fm.fileExists(atPath: destURL.path) {
      try fm.removeItem(at: destURL)
    }
    try fm.moveItem(at: tmpURL, to: destURL)
  }
}
