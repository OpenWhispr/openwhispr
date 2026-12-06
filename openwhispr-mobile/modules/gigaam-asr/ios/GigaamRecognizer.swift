import AVFoundation
import Foundation
import SherpaOnnxC

enum GigaamError: LocalizedError {
  case loadFailed
  case invalidRecording

  var errorDescription: String? {
    switch self {
    case .loadFailed:
      return "Could not load GigaAM v4 CTC. Delete the model and download it again."
    case .invalidRecording:
      return "Could not read the recording for GigaAM v4 CTC."
    }
  }
}

struct GigaamRecognizer {
  let modelDirectory: URL
  private let sampleRate = 16_000
  private let windowFrames = 1_600

  func transcribe(wav: URL) throws -> String {
    let file = try AVAudioFile(forReading: wav)
    let format = file.processingFormat
    let chunkFrames = 28 * sampleRate
    let tailAllowance = sampleRate / 2
    guard format.sampleRate == Double(sampleRate),
      format.channelCount == 1,
      let buffer = AVAudioPCMBuffer(
        pcmFormat: format, frameCapacity: AVAudioFrameCount(chunkFrames + tailAllowance))
    else { throw GigaamError.invalidRecording }

    // The exported model accepts at most 30 seconds per inference.
    var recognizer: OpaquePointer?
    defer {
      if let recognizer { SherpaOnnxDestroyOfflineRecognizer(recognizer) }
    }
    var pieces: [String] = []
    while file.framePosition < file.length {
      let remaining = file.length - file.framePosition
      let frames = remaining <= chunkFrames + tailAllowance ? Int(remaining) : chunkFrames
      try file.read(into: buffer, frameCount: AVAudioFrameCount(frames))
      guard buffer.frameLength >= 320 else { break }
      guard let samples = buffer.floatChannelData?[0] else { throw GigaamError.invalidRecording }
      let batch = UnsafeBufferPointer(start: samples, count: Int(buffer.frameLength))
      let cut = file.framePosition < file.length ? cutAtPause(in: batch) : batch.count
      file.framePosition -= AVAudioFramePosition(batch.count - cut)
      let waveform = UnsafeBufferPointer(start: samples, count: cut)
      guard hasSpeechWindow(in: waveform) else { continue }
      let engine = try recognizer ?? makeRecognizer()
      recognizer = engine
      let text = try decode(waveform: waveform, recognizer: engine)
      if !text.isEmpty { pieces.append(text) }
    }
    return pieces.joined(separator: " ")
  }

  private func hasSpeechWindow(in samples: UnsafeBufferPointer<Float>) -> Bool {
    guard samples.count >= windowFrames else { return isAudible(samples[...]) }
    let finalOffset = samples.count - windowFrames
    return stride(from: 0, to: finalOffset, by: windowFrames).contains { offset in
      containsSpeech(samples[offset..<(offset + windowFrames)])
    } || containsSpeech(samples[finalOffset...])
  }

  private func containsSpeech(_ window: Slice<UnsafeBufferPointer<Float>>) -> Bool {
    let count = Double(window.count)
    let power = windowPower(window)
    guard power >= count * 0.000_001 else { return false }
    if power >= count * 0.000_1 { return true }

    // Quiet speech is more correlated than white noise across adjacent samples.
    let adjacentPower = zip(window, window.dropFirst()).reduce(0.0) { sum, pair in
      sum + Double(pair.0) * Double(pair.1)
    }
    return adjacentPower >= 0.35 * power
  }

  /// If the limit lands in speech, try the latest audible gap in the previous four seconds.
  private func cutAtPause(in samples: UnsafeBufferPointer<Float>) -> Int {
    let last = samples.count - windowFrames
    guard last >= 0, isAudible(samples[last..<samples.count]) else { return samples.count }
    let earliest = max(0, samples.count - 4 * sampleRate)
    for start in stride(from: last - windowFrames, through: earliest, by: -windowFrames) {
      if !isAudible(samples[start..<(start + windowFrames)]) {
        return start + windowFrames / 2
      }
    }
    return samples.count
  }

  private func isAudible(_ window: Slice<UnsafeBufferPointer<Float>>) -> Bool {
    windowPower(window) >= Double(window.count) * 0.000_001
  }

  private func windowPower(_ window: Slice<UnsafeBufferPointer<Float>>) -> Double {
    window.reduce(0.0) { sum, sample in sum + Double(sample) * Double(sample) }
  }

  private func makeRecognizer() throws -> OpaquePointer {
    let model = modelDirectory.appendingPathComponent("model.int8.onnx").path
    let tokens = modelDirectory.appendingPathComponent("tokens.txt").path
    return try model.withCString { modelPath in
      try tokens.withCString { tokensPath in
        var config = SherpaOnnxOfflineRecognizerConfig()
        config.feat_config.sample_rate = Int32(sampleRate)
        config.feat_config.feature_dim = 64
        config.model_config.nemo_ctc.model = modelPath
        config.model_config.tokens = tokensPath
        config.model_config.num_threads = 2
        guard let recognizer = SherpaOnnxCreateOfflineRecognizer(&config) else {
          throw GigaamError.loadFailed
        }
        return recognizer
      }
    }
  }

  private func decode(
    waveform: UnsafeBufferPointer<Float>,
    recognizer: OpaquePointer
  ) throws -> String {
    guard let stream = SherpaOnnxCreateOfflineStream(recognizer) else {
      throw GigaamError.invalidRecording
    }
    defer { SherpaOnnxDestroyOfflineStream(stream) }
    SherpaOnnxAcceptWaveformOffline(stream, Int32(sampleRate), waveform.baseAddress, Int32(waveform.count))
    SherpaOnnxDecodeOfflineStream(recognizer, stream)
    guard let result = SherpaOnnxGetOfflineStreamResult(stream) else {
      throw GigaamError.invalidRecording
    }
    defer { SherpaOnnxDestroyOfflineRecognizerResult(result) }
    guard let text = result.pointee.text else { throw GigaamError.invalidRecording }
    return String(cString: text).trimmingCharacters(in: .whitespacesAndNewlines)
  }
}
