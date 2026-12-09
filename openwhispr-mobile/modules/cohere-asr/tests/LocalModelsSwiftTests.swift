import CryptoKit
import Foundation
import zlib

@main
struct LocalModelsSwiftTests {
  static func main() throws {
    try testZipArchiveExtractor()
    try testBsgzUnpacker()
    try testCohereAudioPipeline()
    try testCohereTokenizer()
    print("PASS")
  }

  static func expect(_ condition: Bool, _ message: String) {
    if !condition {
      fputs("FAIL: \(message)\n", stderr)
      exit(1)
    }
  }

  static func expectThrows(_ message: String, _ block: () throws -> Void) {
    do {
      try block()
      fputs("FAIL: expected error: \(message)\n", stderr)
      exit(1)
    } catch {
      // Expected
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
    expectThrows("SHA-256 mismatch should throw") {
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
    expectThrows("CRC-32 mismatch should throw") {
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
    expectThrows("Zip Slip ../ entry should be rejected") {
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

    expectThrows("symlink ZIP entry should be rejected") {
      try ZipArchiveExtractor.extract(
        zipURL: symZipURL,
        to: tmp.appendingPathComponent("out-sym", isDirectory: true)
      )
    }
  }

  // MARK: - CohereBsgzUnpacker

  static func shuffle4Bytes(_ input: [UInt8]) -> [UInt8] {
    let length = input.count
    let plane = length >> 2
    let aligned = plane << 2
    var out = [UInt8](repeating: 0, count: length)
    for i in 0..<plane {
      out[i] = input[i * 4]
      out[plane + i] = input[i * 4 + 1]
      out[plane * 2 + i] = input[i * 4 + 2]
      out[plane * 3 + i] = input[i * 4 + 3]
    }
    for tail in aligned..<length {
      out[tail] = input[tail]
    }
    return out
  }

  static func gzipCompress(_ data: Data) throws -> Data {
    var stream = z_stream()
    let status = deflateInit2_(
      &stream,
      Z_DEFAULT_COMPRESSION,
      Z_DEFLATED,
      16 + MAX_WBITS,
      8,
      Z_DEFAULT_STRATEGY,
      ZLIB_VERSION,
      Int32(MemoryLayout<z_stream>.size)
    )
    expect(status == Z_OK, "deflateInit2_ failed")
    defer { deflateEnd(&stream) }

    var output = Data()
    let bufLen = 16_384
    var buf = [UInt8](repeating: 0, count: bufLen)
    data.withUnsafeBytes { rawIn in
      stream.next_in = UnsafeMutablePointer(mutating: rawIn.bindMemory(to: Bytef.self).baseAddress!)
      stream.avail_in = uInt(data.count)
      var res: Int32 = Z_OK
      while res != Z_STREAM_END {
        res = buf.withUnsafeMutableBytes { rawOut in
          stream.next_out = rawOut.bindMemory(to: Bytef.self).baseAddress!
          stream.avail_out = uInt(bufLen)
          return deflate(&stream, Z_FINISH)
        }
        let produced = bufLen - Int(stream.avail_out)
        if produced > 0 {
          output.append(buf, count: produced)
        }
      }
    }
    return output
  }

  static func packBsgz(_ rawBytes: [UInt8], blockSize: Int) throws -> Data {
    var shuffledStream = Data()
    var offset = 0
    while offset < rawBytes.count {
      let end = min(offset + blockSize, rawBytes.count)
      shuffledStream.append(contentsOf: shuffle4Bytes(Array(rawBytes[offset..<end])))
      offset = end
    }
    return try gzipCompress(shuffledStream)
  }

  static func testBsgzUnpacker() throws {
    let tmp = FileManager.default.temporaryDirectory.appendingPathComponent(
      "bsgz-test-\(UUID().uuidString)", isDirectory: true
    )
    defer { try? FileManager.default.removeItem(at: tmp) }
    try FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)

    // Empty input guard for unshuffle4Bytes
    var emptyOut: [UInt8] = [1, 2, 3]
    [UInt8]().withUnsafeBufferPointer { emptyPtr in
      CohereBsgzUnpacker.unshuffle4Bytes(emptyPtr, into: &emptyOut)
    }
    expect(emptyOut.isEmpty, "unshuffle4Bytes on empty input must produce empty output")

    // 1. 2.5 blocks with non-multiple-of-4 trailing bytes to exercise block boundaries + tail copy.
    let blockSize = 1024
    let rawBytes: [UInt8] = (0..<(blockSize * 2 + 131)).map { UInt8(($0 * 37 + 11) & 0xFF) }
    let bsgzData = try packBsgz(rawBytes, blockSize: blockSize)
    let srcURL = tmp.appendingPathComponent("weights.onnx.data.bsgz")
    let destURL = tmp.appendingPathComponent("weights.onnx.data")
    try bsgzData.write(to: srcURL)
    let staleTmpURL = tmp.appendingPathComponent("weights.onnx.data.unpacking-killed")
    try Data([0xFF]).write(to: staleTmpURL)

    let packedSha = SHA256.hash(data: bsgzData).map { String(format: "%02x", $0) }.joined()
    let restoredSha = SHA256.hash(data: Data(rawBytes)).map { String(format: "%02x", $0) }.joined()

    try CohereBsgzUnpacker.unpack(
      srcURL: srcURL,
      destURL: destURL,
      expectedPackedSha256: packedSha,
      expectedRestoredSha256: restoredSha,
      expectedRestoredBytes: UInt64(rawBytes.count),
      storageBlockBytes: blockSize
    )

    let restored = try Data(contentsOf: destURL)
    expect(Array(restored) == rawBytes, "bsgz unpacked bytes do not match original")
    expect(
      try FileManager.default.contentsOfDirectory(atPath: tmp.path).sorted()
        == ["weights.onnx.data", "weights.onnx.data.bsgz"],
      "unpack must leave no temp file, including one from a killed earlier unpack"
    )

    // 2. >256 KiB highly compressible payload (single small compressed chunk expands past 64 KiB!)
    let bigSize = 512 * 1024 + 37
    var bigRaw = [UInt8](repeating: 0, count: bigSize)
    bigRaw[0] = 0x12
    bigRaw[bigSize / 2] = 0x34
    bigRaw[bigSize - 1] = 0x56
    let bigBsgz = try packBsgz(bigRaw, blockSize: 64 * 1024)
    expect(bigBsgz.count < 8 * 1024, "expected highly compressible payload to shrink below 8 KiB")

    let bigSrcURL = tmp.appendingPathComponent("big.onnx.data.bsgz")
    let bigDestURL = tmp.appendingPathComponent("big.onnx.data")
    try bigBsgz.write(to: bigSrcURL)
    let bigPackedSha = SHA256.hash(data: bigBsgz).map { String(format: "%02x", $0) }.joined()
    let bigRestoredSha = SHA256.hash(data: Data(bigRaw)).map { String(format: "%02x", $0) }.joined()

    try CohereBsgzUnpacker.unpack(
      srcURL: bigSrcURL,
      destURL: bigDestURL,
      expectedPackedSha256: bigPackedSha,
      expectedRestoredSha256: bigRestoredSha,
      expectedRestoredBytes: UInt64(bigRaw.count),
      storageBlockBytes: 64 * 1024
    )
    let bigRestored = try Data(contentsOf: bigDestURL)
    expect(Array(bigRestored) == bigRaw, ">256 KiB highly compressible bsgz mismatch")

    // 3. Decompression bomb (actual restored bytes exceed expectedRestoredBytes mid-stream)
    expectThrows("decompression bomb exceeding expectedRestoredBytes should throw") {
      try CohereBsgzUnpacker.unpack(
        srcURL: bigSrcURL,
        destURL: tmp.appendingPathComponent("bomb.out"),
        expectedPackedSha256: bigPackedSha,
        expectedRestoredSha256: bigRestoredSha,
        expectedRestoredBytes: 100_000,
        storageBlockBytes: 64 * 1024
      )
    }

    // 4. Packed SHA-256 mismatch
    expectThrows("packed SHA mismatch should throw") {
      try CohereBsgzUnpacker.unpack(
        srcURL: srcURL,
        destURL: tmp.appendingPathComponent("bad-packed.out"),
        expectedPackedSha256: String(repeating: "0", count: 64),
        expectedRestoredSha256: restoredSha,
        expectedRestoredBytes: UInt64(rawBytes.count),
        storageBlockBytes: blockSize
      )
    }

    // 5. Restored SHA-256 mismatch
    expectThrows("restored SHA mismatch should throw") {
      try CohereBsgzUnpacker.unpack(
        srcURL: srcURL,
        destURL: tmp.appendingPathComponent("bad-restored.out"),
        expectedPackedSha256: packedSha,
        expectedRestoredSha256: String(repeating: "f", count: 64),
        expectedRestoredBytes: UInt64(rawBytes.count),
        storageBlockBytes: blockSize
      )
    }

    // 6. Truncated gzip stream
    let truncURL = tmp.appendingPathComponent("truncated.bsgz")
    let truncData = bigBsgz.prefix(max(1, bigBsgz.count - 16))
    try truncData.write(to: truncURL)
    let truncSha = SHA256.hash(data: truncData).map { String(format: "%02x", $0) }.joined()
    expectThrows("truncated gzip should throw") {
      try CohereBsgzUnpacker.unpack(
        srcURL: truncURL,
        destURL: tmp.appendingPathComponent("trunc.out"),
        expectedPackedSha256: truncSha,
        expectedRestoredSha256: bigRestoredSha,
        expectedRestoredBytes: UInt64(bigRaw.count),
        storageBlockBytes: 64 * 1024
      )
    }
  }

  // MARK: - CohereAudioPipeline

  /// Direct O(N^2) reference log-Mel feature extractor in Double for validating vDSP FFT & scaling.
  static func referenceComputeFeatures(
    samples: [Float],
    frontend: [Float],
    winSize: Int,
    hopSize: Int,
    nMels: Int,
    preemph: Float
  ) -> [Float] {
    let fftSize = CohereAudioPipeline.fftSize
    let nBins = CohereAudioPipeline.fftBins
    let validFrames = samples.count / hopSize
    let totalFrames = validFrames + 1

    var emphasized = [Float](repeating: 0, count: samples.count)
    emphasized[0] = samples[0]
    for t in 1..<samples.count {
      emphasized[t] = samples[t] - preemph * samples[t - 1]
    }

    let padLeft = (fftSize - winSize) >> 1
    let halfWin = winSize >> 1
    var raw = [Double](repeating: 0, count: totalFrames * nMels)

    for f in 0..<validFrames {
      var frame = [Double](repeating: 0, count: fftSize)
      let start = f * hopSize - halfWin
      for i in 0..<winSize {
        let idx = start + i
        if idx >= 0 && idx < samples.count {
          frame[padLeft + i] = Double(emphasized[idx] * frontend[i])
        }
      }

      var power = [Double](repeating: 0, count: nBins)
      for k in 0..<nBins {
        var re = 0.0
        var im = 0.0
        let freq = -2.0 * Double.pi * Double(k) / Double(fftSize)
        for n in 0..<fftSize where frame[n] != 0.0 {
          let angle = freq * Double(n)
          re += frame[n] * cos(angle)
          im += frame[n] * sin(angle)
        }
        power[k] = re * re + im * im
      }

      for m in 0..<nMels {
        var dot = 0.0
        let melOffset = winSize + m * nBins
        for k in 0..<nBins {
          dot += Double(frontend[melOffset + k]) * power[k]
        }
        raw[f * nMels + m] = log(dot + Double(CohereAudioPipeline.logGuard))
      }
    }

    var out = [Float](repeating: 0, count: totalFrames * nMels)
    for m in 0..<nMels {
      var mean = 0.0
      for f in 0..<validFrames { mean += raw[f * nMels + m] }
      mean /= Double(validFrames)

      var varSum = 0.0
      for f in 0..<validFrames {
        let diff = raw[f * nMels + m] - mean
        varSum += diff * diff
      }
      let std = validFrames > 1 ? sqrt(varSum / Double(validFrames - 1)) : 0.0
      let denom = std + Double(CohereAudioPipeline.stdEpsilon)
      for f in 0..<validFrames {
        out[f * nMels + m] = Float((raw[f * nMels + m] - mean) / denom)
      }
    }
    return out
  }

  static func testCohereAudioPipeline() throws {
    // Verify vDSP FFT power spectrum + Mel + normalization matches direct reference DFT.
    let nMels = 128
    let winSize = 400
    let hopSize = 160
    let nBins = CohereAudioPipeline.fftBins  // 257

    // Deterministic Hann-like window + mel matrix covering DC (0), mid bins, and Nyquist (256).
    var frontend = [Float](repeating: 0, count: winSize + nMels * nBins)
    for i in 0..<winSize {
      frontend[i] = 0.5 - 0.5 * cosf(2.0 * Float.pi * Float(i) / Float(winSize))
    }
    for m in 0..<nMels {
      let bin = (m == nMels - 1) ? (nBins - 1) : (m * 2)
      frontend[winSize + m * nBins + bin] = 1.0
    }

    let sampleCount = hopSize * 4
    var samples = [Float](repeating: 0, count: sampleCount)
    for t in 0..<sampleCount {
      // Multi-tone signal including DC offset and Nyquist alternation so bins 0, mid, and 256 all carry energy.
      let nyquistComponent: Float = (t % 2 == 0) ? 0.15 : -0.15
      samples[t] =
        0.1 + 0.6 * sinf(2.0 * Float.pi * 440.0 * Float(t) / 16_000.0)
        + 0.3 * cosf(2.0 * Float.pi * 1750.0 * Float(t) / 16_000.0)
        + nyquistComponent
    }

    let manifest = CohereAudioPipeline.ManifestConfig(
      window_size: winSize,
      hop_size: hopSize,
      feature_bins: nMels,
      preemphasis: 0.97,
      max_chunk_samples: 560_000,
      boundary_search_samples: 80_000,
      energy_window_samples: 1_600,
      max_length: 512,
      eos_token_id: 3,
      prompts: [
        "auto": ["clean": [13764, 7, 4, 5, 222, 21]],
        "ja": ["clean": [13764, 7, 4, 5, 222, 98]],
      ]
    )

    let result = CohereAudioPipeline.computeFeatures(
      samples: samples[...],
      frontendFloat32: frontend,
      config: manifest
    )
    expect(result.validFrames == 4, "expected 4 valid frames")
    expect(result.totalFrames == 5, "expected 5 total frames including zero pad frame")
    expect(result.mask == [1, 1, 1, 1, 0], "unexpected attention mask")
    expect(result.features.allSatisfy { $0.isFinite }, "features contain NaN or Inf")

    let expected = referenceComputeFeatures(
      samples: samples,
      frontend: frontend,
      winSize: winSize,
      hopSize: hopSize,
      nMels: nMels,
      preemph: 0.97
    )
    expect(result.features.count == expected.count, "feature tensor size mismatch")
    var maxDiff: Float = 0
    for idx in 0..<expected.count {
      let diff = abs(result.features[idx] - expected[idx])
      if diff > maxDiff { maxDiff = diff }
    }
    expect(maxDiff < 1e-4, "vDSP features diverged from direct reference DFT (maxDiff=\(maxDiff))")

    // Verify truncated frontend returns validFrames == 0 cleanly.
    let shortResult = CohereAudioPipeline.computeFeatures(
      samples: samples[...],
      frontendFloat32: [Float](repeating: 0, count: 10),
      config: manifest
    )
    expect(shortResult.validFrames == 0, "short frontend should report validFrames == 0")

    // Verify long-audio splitter picks quiet silence window inside the search zone.
    var longAudio = [Float](repeating: 0.5, count: 1000)
    for i in 600..<700 { longAudio[i] = 0.0 }
    let chunks = CohereAudioPipeline.splitLongAudio(
      longAudio, maxChunk: 800, searchSamples: 300, windowSamples: 50
    )
    expect(chunks.count == 2, "expected 2 chunks")
    expect(chunks[0].count >= 600 && chunks[0].count <= 700, "cut did not land in quiet window")

    // Verify malformed maxChunk <= 0 does not infinite-loop.
    let degenerateChunks = CohereAudioPipeline.splitLongAudio(
      [0.1, 0.2, 0.3], maxChunk: 0, searchSamples: 10, windowSamples: 10
    )
    expect(degenerateChunks.count == 3, "malformed maxChunk <= 0 should clamp safely to 1")

    // Verify prompt resolution and language normalization.
    let jaIds = try CohereAudioPipeline.resolvePromptIds(manifest: manifest, language: "ja-JP")
    expect(jaIds == [13764, 7, 4, 5, 222, 98], "ja-JP prompt IDs mismatch")
    let autoIds = try CohereAudioPipeline.resolvePromptIds(manifest: manifest, language: "unknown")
    expect(autoIds == [13764, 7, 4, 5, 222, 21], "fallback auto prompt IDs mismatch")
  }

  static func testCohereTokenizer() throws {
    let json = """
    {
      "model": {
        "vocab": {
          "▁hello": 10,
          "▁world": 11,
          "<0xE3>": 20,
          "<0x81>": 21,
          "<0x82>": 22,
          "<0x+1>": 30
        }
      },
      "added_tokens": [
        { "id": 3, "content": "<|endoftext|>", "special": true }
      ]
    }
    """
    let tokenizer = try CohereAudioPipeline.Tokenizer(jsonData: Data(json.utf8))
    let decoded = tokenizer.decode([10, 11, 3])
    expect(decoded == "hello world", "decoded text mismatch: '\(decoded)'")
    // <0xE3><0x81><0x82> = UTF-8 for Japanese Hiragana "あ"
    let decodedUtf8 = tokenizer.decode([20, 21, 22])
    expect(decodedUtf8 == "あ", "byte-fallback UTF-8 mismatch: '\(decodedUtf8)'")
    // "<0x+1>" is not valid hex digits and must not be parsed as byte 0x01.
    let decodedNonHex = tokenizer.decode([30])
    expect(decodedNonHex == "<0x+1>", "non-hex byte token should stay literal: '\(decodedNonHex)'")
  }
}
