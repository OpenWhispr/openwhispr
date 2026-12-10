import AVFoundation
import Accelerate
import Foundation

/// Pure-Swift + Accelerate/vDSP audio frontend, long-audio energy splitter, and SentencePiece BPE
/// decoder for Cohere Transcribe 2 Nano. Mirrors desktop `src/workers/cohereOnnxPipeline.js`
/// numerically while accelerating the 512-pt FFT and 128-bin mel filterbank via `vDSP`.
enum CohereAudioPipeline {
  static let targetSampleRate: Double = 16_000
  static let fftSize = 512
  static let log2FftSize: vDSP_Length = 9
  static let fftBins = fftSize / 2 + 1  // 257
  static let logGuard: Float = pow(2.0, -24.0)
  static let stdEpsilon: Float = 1e-5

  struct ManifestConfig: Decodable {
    let window_size: Int?
    let hop_size: Int?
    let feature_bins: Int?
    let preemphasis: Float?
    let max_chunk_samples: Int?
    let boundary_search_samples: Int?
    let energy_window_samples: Int?
    let max_length: Int?
    let eos_token_id: Int?
    let prompts: [String: [String: [Int]]]?

    var windowSize: Int { window_size ?? 400 }
    var hopSize: Int { hop_size ?? 160 }
    var featureBins: Int { feature_bins ?? 128 }
    var preemphasisValue: Float { preemphasis ?? 0.97 }
    var maxChunkSamples: Int { max_chunk_samples ?? 560_000 }
    var boundarySearchSamples: Int { boundary_search_samples ?? 80_000 }
    var energyWindowSamples: Int { energy_window_samples ?? 1_600 }
    var maxLength: Int { max_length ?? 512 }
    var eosTokenId: Int { eos_token_id ?? 3 }
  }

  struct FeaturesResult {
    let features: [Float]
    let mask: [UInt8]
    let totalFrames: Int
    let validFrames: Int
    let nMels: Int
  }

  /// Reads an audio file (WAV/M4A/etc.) into 16 kHz mono Float32 PCM samples.
  static func loadAudioSamples(from url: URL) throws -> (samples: [Float], durationSeconds: Double) {
    let file = try AVAudioFile(forReading: url)
    let inputFormat = file.processingFormat
    let durationSeconds =
      inputFormat.sampleRate > 0 ? Double(file.length) / inputFormat.sampleRate : 0

    guard
      let targetFormat = AVAudioFormat(
        commonFormat: .pcmFormatFloat32,
        sampleRate: targetSampleRate,
        channels: 1,
        interleaved: false
      )
    else {
      throw NSError(
        domain: "CohereASR", code: 10,
        userInfo: [NSLocalizedDescriptionKey: "Could not create 16 kHz mono Float32 audio format"]
      )
    }

    let readChunkFrames: AVAudioFrameCount = 16_384

    // Fast path: already 16 kHz mono Float32.
    if inputFormat.sampleRate == targetSampleRate && inputFormat.channelCount == 1
      && inputFormat.commonFormat == .pcmFormatFloat32
    {
      guard file.length > 0 else { return ([], durationSeconds) }
      guard let buffer = AVAudioPCMBuffer(pcmFormat: inputFormat, frameCapacity: readChunkFrames)
      else {
        throw NSError(
          domain: "CohereASR", code: 11,
          userInfo: [NSLocalizedDescriptionKey: "Failed to allocate audio buffer"]
        )
      }
      var samples: [Float] = []
      samples.reserveCapacity(Int(file.length))
      while file.framePosition < file.length {
        buffer.frameLength = 0
        try file.read(into: buffer)
        let count = Int(buffer.frameLength)
        if count == 0 { break }
        if let ptr = buffer.floatChannelData?[0] {
          samples.append(contentsOf: UnsafeBufferPointer(start: ptr, count: count))
        }
      }
      return (samples, durationSeconds)
    }

    guard let converter = AVAudioConverter(from: inputFormat, to: targetFormat) else {
      throw NSError(
        domain: "CohereASR", code: 12,
        userInfo: [NSLocalizedDescriptionKey: "Failed to create 16 kHz audio converter"]
      )
    }

    guard let inputBuffer = AVAudioPCMBuffer(pcmFormat: inputFormat, frameCapacity: readChunkFrames)
    else {
      throw NSError(
        domain: "CohereASR", code: 11,
        userInfo: [NSLocalizedDescriptionKey: "Failed to allocate input audio buffer"]
      )
    }

    let ratio = targetSampleRate / max(inputFormat.sampleRate, 1.0)
    let outputCapacity = AVAudioFrameCount(ceil(Double(readChunkFrames) * ratio)) + 1024
    guard let outputBuffer = AVAudioPCMBuffer(pcmFormat: targetFormat, frameCapacity: outputCapacity)
    else {
      throw NSError(
        domain: "CohereASR", code: 11,
        userInfo: [NSLocalizedDescriptionKey: "Failed to allocate output audio buffer"]
      )
    }

    var samples: [Float] = []
    samples.reserveCapacity(max(0, Int(ceil(Double(file.length) * ratio))))
    var eof = false
    var readError: Error?

    while true {
      outputBuffer.frameLength = outputBuffer.frameCapacity
      var convertError: NSError?
      let status = converter.convert(to: outputBuffer, error: &convertError) { _, outStatus in
        if eof || file.framePosition >= file.length {
          eof = true
          outStatus.pointee = .endOfStream
          return nil
        }
        do {
          inputBuffer.frameLength = 0
          try file.read(into: inputBuffer)
          if inputBuffer.frameLength == 0 {
            eof = true
            outStatus.pointee = .endOfStream
            return nil
          }
          outStatus.pointee = .haveData
          return inputBuffer
        } catch {
          readError = error
          eof = true
          outStatus.pointee = .endOfStream
          return nil
        }
      }

      if let readError {
        throw readError
      }
      if let convertError {
        throw convertError
      }
      if status == .error {
        throw NSError(
          domain: "CohereASR", code: 14,
          userInfo: [NSLocalizedDescriptionKey: "Audio resampling failed"]
        )
      }
      let produced = Int(outputBuffer.frameLength)
      if produced > 0, let channel = outputBuffer.floatChannelData?[0] {
        samples.append(contentsOf: UnsafeBufferPointer(start: channel, count: produced))
      }
      if status == .endOfStream || (status == .inputRanDry && eof && produced == 0) {
        break
      }
    }

    return (samples, durationSeconds)
  }

  /// Splits waveforms longer than `maxChunkSamples` at the lowest-energy window near the boundary.
  static func splitLongAudio(
    _ samples: [Float],
    maxChunk: Int = 560_000,
    searchSamples: Int = 80_000,
    windowSamples: Int = 1_600
  ) -> [ArraySlice<Float>] {
    let safeMaxChunk = max(1, maxChunk)
    if samples.count <= safeMaxChunk {
      return [samples[...]]
    }

    let clampedSearch = max(0, min(searchSamples, safeMaxChunk - 1))
    let clampedWindow = max(1, windowSamples)
    var chunks: [ArraySlice<Float>] = []
    var offset = 0

    while offset < samples.count {
      if samples.count - offset <= safeMaxChunk {
        chunks.append(samples[offset..<samples.count])
        break
      }
      let limit = offset + safeMaxChunk
      let searchStart = max(offset + clampedWindow, limit - clampedSearch)
      var bestCut = limit
      var bestEnergy = Float.infinity

      var pos = searchStart
      while pos + clampedWindow <= limit {
        var energy: Float = 0
        samples.withUnsafeBufferPointer { ptr in
          vDSP_svesq(ptr.baseAddress! + pos, 1, &energy, vDSP_Length(clampedWindow))
        }
        if energy < bestEnergy {
          bestEnergy = energy
          bestCut = pos + (clampedWindow >> 1)
        }
        pos += clampedWindow
      }

      chunks.append(samples[offset..<bestCut])
      offset = bestCut
    }

    return chunks
  }

  /// Computes log-Mel spectrogram features per Cohere Transcribe 2 ONNX spec using `vDSP`:
  /// pre-emphasis -> centered Hann window -> symmetric 512-pt FFT -> 128-bin mel
  /// -> log(E + 2^-24) -> per-bin valid-frame mean/std normalization + 1 zero pad frame.
  static func computeFeatures(
    samples: ArraySlice<Float>,
    frontendFloat32: [Float],
    config: ManifestConfig
  ) -> FeaturesResult {
    let winSize = config.windowSize
    let hopSize = config.hopSize
    let nMels = config.featureBins
    let nBins = fftBins
    let preemph = config.preemphasisValue

    guard winSize > 0, hopSize > 0, nMels > 0 else {
      return FeaturesResult(
        features: [], mask: [], totalFrames: 0, validFrames: 0, nMels: max(0, nMels)
      )
    }

    let sampleCount = samples.count
    let validFrames = sampleCount / hopSize
    let totalFrames = validFrames + 1
    var features = [Float](repeating: 0, count: totalFrames * nMels)
    var mask = [UInt8](repeating: 0, count: totalFrames)

    guard validFrames > 0, frontendFloat32.count >= winSize + nMels * nBins else {
      return FeaturesResult(
        features: features, mask: mask, totalFrames: totalFrames, validFrames: 0, nMels: nMels
      )
    }

    // 1. Pre-emphasis
    var emphasized = [Float](repeating: 0, count: sampleCount)
    samples.withUnsafeBufferPointer { src in
      emphasized[0] = src[0]
      var t = 1
      while t < sampleCount {
        emphasized[t] = src[t] - preemph * src[t - 1]
        t += 1
      }
    }

    guard let fftSetup = vDSP_create_fftsetup(log2FftSize, FFTRadix(kFFTRadix2)) else {
      return FeaturesResult(
        features: features, mask: mask, totalFrames: totalFrames, validFrames: 0, nMels: nMels
      )
    }
    defer { vDSP_destroy_fftsetup(fftSetup) }

    let padLeft = (fftSize - winSize) >> 1
    let halfWin = winSize >> 1
    let halfN = fftSize >> 1

    var paddedFrame = [Float](repeating: 0, count: fftSize)
    var splitReal = [Float](repeating: 0, count: halfN)
    var splitImag = [Float](repeating: 0, count: halfN)
    var power = [Float](repeating: 0, count: nBins)

    frontendFloat32.withUnsafeBufferPointer { frontendPtr in
      let windowPtr = frontendPtr.baseAddress!
      let melPtr = frontendPtr.baseAddress! + winSize

      for f in 0..<validFrames {
        mask[f] = 1
        let start = f * hopSize - halfWin
        paddedFrame.withUnsafeMutableBufferPointer { buf in
          buf.initialize(repeating: 0)
          let lo = max(0, -start)
          let hi = min(winSize, sampleCount - start)
          if lo < hi {
            var i = lo
            while i < hi {
              buf[padLeft + i] = emphasized[start + i] * windowPtr[i]
              i += 1
            }
          }
        }

        // Real-to-complex 512-pt FFT via Accelerate vDSP.
        // Note: vDSP_fft_zrip scales the forward DFT by 2.0, so power magnitudes are scaled by 4.0.
        splitReal.withUnsafeMutableBufferPointer { realBuf in
          splitImag.withUnsafeMutableBufferPointer { imagBuf in
            var split = DSPSplitComplex(realp: realBuf.baseAddress!, imagp: imagBuf.baseAddress!)
            paddedFrame.withUnsafeBytes { raw in
              let complexPtr = raw.bindMemory(to: DSPComplex.self).baseAddress!
              vDSP_ctoz(complexPtr, 2, &split, 1, vDSP_Length(halfN))
            }
            vDSP_fft_zrip(fftSetup, &split, 1, log2FftSize, FFTDirection(kFFTDirection_Forward))

            // DC (k=0) is in realp[0], Nyquist (k=256) is packed in imagp[0].
            let dc = realBuf[0]
            let nyquist = imagBuf[0]
            power[0] = (dc * dc) * 0.25
            power[halfN] = (nyquist * nyquist) * 0.25

            var k = 1
            while k < halfN {
              let re = realBuf[k]
              let im = imagBuf[k]
              power[k] = (re * re + im * im) * 0.25
              k += 1
            }
          }
        }

        let frameOffset = f * nMels
        power.withUnsafeBufferPointer { powerPtr in
          for m in 0..<nMels {
            var dot: Float = 0
            vDSP_dotpr(melPtr + m * nBins, 1, powerPtr.baseAddress!, 1, &dot, vDSP_Length(nBins))
            features[frameOffset + m] = logf(dot + logGuard)
          }
        }
      }
    }

    // Per-bin sample mean/std normalization across valid frames (Double accumulation for parity).
    let invValidFrames = 1.0 / Double(validFrames)
    for m in 0..<nMels {
      var mean = 0.0
      for f in 0..<validFrames {
        mean += Double(features[f * nMels + m])
      }
      mean *= invValidFrames

      var varSum = 0.0
      for f in 0..<validFrames {
        let diff = Double(features[f * nMels + m]) - mean
        varSum += diff * diff
      }
      let std = validFrames > 1 ? sqrt(varSum / Double(validFrames - 1)) : 0.0
      let denom = std + Double(stdEpsilon)
      for f in 0..<validFrames {
        features[f * nMels + m] = Float((Double(features[f * nMels + m]) - mean) / denom)
      }
    }

    return FeaturesResult(
      features: features,
      mask: mask,
      totalFrames: totalFrames,
      validFrames: validFrames,
      nMels: nMels
    )
  }

  /// Normalizes an ISO language string (`"ja-JP"`, `"zh_CN"`, `"auto"`, `nil`) to its prompt key.
  static func normalizeLanguageKey(_ language: String?) -> String {
    guard let language else { return "auto" }
    let normalized = language.trimmingCharacters(in: .whitespacesAndNewlines)
      .replacingOccurrences(of: "_", with: "-")
    let base = normalized.split(separator: "-").first.map(String.init)?.lowercased() ?? ""
    return (base.isEmpty || base == "auto") ? "auto" : base
  }

  /// Resolves the 6-token prompt prefix from `manifest.json`.
  static func resolvePromptIds(
    manifest: ManifestConfig,
    language: String?,
    transcriptMode: String = "clean"
  ) throws -> [Int] {
    let mode = transcriptMode == "verbatim" ? "verbatim" : "clean"
    let key = normalizeLanguageKey(language)
    let entry = manifest.prompts?[key] ?? manifest.prompts?["auto"]
    if let ids = entry?[mode] ?? entry?["clean"] ?? manifest.prompts?["auto"]?["clean"], !ids.isEmpty {
      return ids
    }
    throw NSError(
      domain: "CohereASR", code: 13,
      userInfo: [NSLocalizedDescriptionKey: "Missing prompt token IDs for language '\(key)' (\(mode))"]
    )
  }

  static func argmax(_ values: UnsafeBufferPointer<Float>) -> Int {
    guard values.count > 0 else { return 0 }
    var bestVal: Float = -.infinity
    var bestIdx: vDSP_Length = 0
    vDSP_maxvi(values.baseAddress!, 1, &bestVal, &bestIdx, vDSP_Length(values.count))
    return Int(bestIdx)
  }

  // MARK: - SentencePiece BPE Decoder

  final class Tokenizer {
    private let idToPiece: [Int: String]
    private let specialIds: Set<Int>

    init(jsonData: Data) throws {
      guard let root = try JSONSerialization.jsonObject(with: jsonData) as? [String: Any] else {
        throw CocoaError(.fileReadCorruptFile)
      }
      var map: [Int: String] = [:]
      if let model = root["model"] as? [String: Any],
        let vocab = model["vocab"] as? [String: Any]
      {
        map.reserveCapacity(vocab.count)
        for (piece, rawId) in vocab {
          if let id = rawId as? Int {
            map[id] = piece
          } else if let num = rawId as? NSNumber {
            map[num.intValue] = piece
          }
        }
      }
      var specials: Set<Int> = []
      if let added = root["added_tokens"] as? [[String: Any]] {
        for tok in added {
          let id = (tok["id"] as? Int) ?? (tok["id"] as? NSNumber)?.intValue
          if let id {
            if let content = tok["content"] as? String {
              map[id] = content
            }
            if (tok["special"] as? Bool) == true {
              specials.insert(id)
            }
          }
        }
      }
      self.idToPiece = map
      self.specialIds = specials
    }

    func decode(_ ids: [Int]) -> String {
      var bytes: [UInt8] = []
      bytes.reserveCapacity(ids.count * 4)

      for id in ids {
        if specialIds.contains(id) { continue }
        guard let piece = idToPiece[id], !piece.isEmpty else { continue }
        if let byteValue = Self.parseByteToken(piece) {
          bytes.append(byteValue)
        } else {
          let replaced = piece.replacingOccurrences(of: "\u{2581}", with: " ")
          bytes.append(contentsOf: replaced.utf8)
        }
      }

      var text = String(decoding: bytes, as: UTF8.self)
      if text.hasPrefix(" ") {
        text.removeFirst()
      }
      return text.trimmingCharacters(in: .whitespacesAndNewlines)
    }

    private static func parseByteToken(_ piece: String) -> UInt8? {
      guard piece.count == 6, piece.hasPrefix("<0x"), piece.hasSuffix(">") else { return nil }
      let start = piece.index(piece.startIndex, offsetBy: 3)
      let end = piece.index(piece.endIndex, offsetBy: -1)
      let hex = piece[start..<end]
      guard hex.allSatisfy(\.isHexDigit) else { return nil }
      return UInt8(hex, radix: 16)
    }
  }
}
