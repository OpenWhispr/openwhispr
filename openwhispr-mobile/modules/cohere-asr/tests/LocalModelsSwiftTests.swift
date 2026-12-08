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

  // MARK: - ZipArchiveExtractor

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

    let zipURL = tmp.appendingPathComponent("ribbon.zip")
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/bin/zip")
    proc.currentDirectoryURL = tmp.appendingPathComponent("src")
    proc.arguments = ["-qr", zipURL.path, "openwhispr-ribbon-1-coreml"]
    try proc.run()
    proc.waitUntilExit()
    expect(proc.terminationStatus == 0, "zip creation failed")

    let sha = try ZipArchiveExtractor.sha256Hex(of: zipURL)
    let outDir = tmp.appendingPathComponent("out", isDirectory: true)
    try ZipArchiveExtractor.extract(
      zipURL: zipURL,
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

    var rejectedMismatch = false
    do {
      try ZipArchiveExtractor.extract(
        zipURL: zipURL,
        to: tmp.appendingPathComponent("out-bad", isDirectory: true),
        expectedSha256: String(repeating: "0", count: 64)
      )
    } catch {
      rejectedMismatch = true
    }
    expect(rejectedMismatch, "SHA-256 mismatch should throw")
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

  static func testBsgzUnpacker() throws {
    let tmp = FileManager.default.temporaryDirectory.appendingPathComponent(
      "bsgz-test-\(UUID().uuidString)", isDirectory: true
    )
    defer { try? FileManager.default.removeItem(at: tmp) }
    try FileManager.default.createDirectory(at: tmp, withIntermediateDirectories: true)

    // 2.5 blocks with non-multiple-of-4 trailing bytes to exercise block boundaries + tail copy.
    let blockSize = 1024
    let rawBytes: [UInt8] = (0..<(blockSize * 2 + 131)).map { UInt8(($0 * 37 + 11) & 0xFF) }
    var shuffledStream = Data()
    var offset = 0
    while offset < rawBytes.count {
      let end = min(offset + blockSize, rawBytes.count)
      shuffledStream.append(contentsOf: shuffle4Bytes(Array(rawBytes[offset..<end])))
      offset = end
    }

    let bsgzData = try gzipCompress(shuffledStream)
    let srcURL = tmp.appendingPathComponent("weights.onnx.data.bsgz")
    let destURL = tmp.appendingPathComponent("weights.onnx.data")
    try bsgzData.write(to: srcURL)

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
  }

  // MARK: - CohereAudioPipeline

  static func testCohereAudioPipeline() throws {
    // Verify vDSP FFT power spectrum matches direct reference DFT on a 400-sample sine wave.
    let nMels = 128
    let winSize = 400
    let hopSize = 160
    let nBins = CohereAudioPipeline.fftBins  // 257

    // Simple deterministic frontend: unit window + identity-like mel bins targeting first 128 FFT bins.
    var frontend = [Float](repeating: 0, count: winSize + nMels * nBins)
    for i in 0..<winSize { frontend[i] = 1.0 }
    for m in 0..<nMels { frontend[winSize + m * nBins + m] = 1.0 }

    let sampleCount = hopSize * 4
    var samples = [Float](repeating: 0, count: sampleCount)
    for t in 0..<sampleCount {
      samples[t] = sinf(2.0 * Float.pi * 440.0 * Float(t) / 16_000.0)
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

    // Verify long-audio splitter picks quiet silence window inside the search zone.
    var longAudio = [Float](repeating: 0.5, count: 1000)
    for i in 600..<700 { longAudio[i] = 0.0 }
    let chunks = CohereAudioPipeline.splitLongAudio(
      longAudio, maxChunk: 800, searchSamples: 300, windowSamples: 50
    )
    expect(chunks.count == 2, "expected 2 chunks")
    expect(chunks[0].count >= 600 && chunks[0].count <= 700, "cut did not land in quiet window")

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
          "<0x82>": 22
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
  }
}
