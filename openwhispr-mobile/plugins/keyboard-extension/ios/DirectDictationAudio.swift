import Foundation

/// Appends 16 kHz mono Int16 little-endian samples to a file as they arrive, so a long take
/// never sits in the keyboard's memory (its limit is small and unpublished).
final class PcmFileWriter {
  static let sampleRate = 16_000

  private let handle: FileHandle
  private(set) var sampleCount = 0
  private var closed = false

  var durationMs: Int { sampleCount * 1000 / Self.sampleRate }

  init(url: URL) throws {
    FileManager.default.createFile(atPath: url.path, contents: nil)
    handle = try FileHandle(forWritingTo: url)
    try handle.truncate(atOffset: 0)
  }

  func append(_ pcm: Data) throws {
    guard !closed, !pcm.isEmpty else { return }
    try handle.write(contentsOf: pcm)
    sampleCount += pcm.count / 2
  }

  func close() {
    guard !closed else { return }
    closed = true
    try? handle.close()
  }

  deinit { close() }
}

/// Without WebKit's call processing the microphone is about 25 dB quieter than with it, so the
/// keyboard applies one factor to the whole take before encoding.
enum DirectGain {
  static let targetPeak: Float = 0.7 * 32_767
  static let maximum: Float = 31.6  // 30 dB
  /// What the waveform adds to a live level: the take's own gain isn't known until it ends,
  /// so the bars use the typical shortfall of a capture without voice processing (25 dB).
  static let displayBoost: Float = 17.8

  /// Where the limiter starts to bend: above the target, so speech at its measured peak passes
  /// unchanged.
  private static let limiterKnee: Float = 0.8 * 32_767

  /// A boosted sample held inside Int16. The peak a take is measured at leaves out its
  /// transients (a tap, a plosive, a burst of laughter), which then overshoot: they are rounded
  /// off toward full scale rather than cut flat.
  static func limited(_ boosted: Float) -> Float {
    let magnitude = abs(boosted)
    guard magnitude > limiterKnee else { return boosted }
    let room = 32_767 - limiterKnee
    let bent = limiterKnee + room * tanh((magnitude - limiterKnee) / room)
    return boosted < 0 ? -bent : bent
  }

  /// clamp(targetPeak / peakSample, 1, maximum); 1 when peakSample is 0.
  static func factor(peakSample: Int) -> Float {
    guard peakSample > 0 else { return 1 }
    return min(max(targetPeak / Float(peakSample), 1), maximum)
  }
}

struct SpeechActivity: Equatable {
  let durationMs: Int
  let speechMs: Int
  let peakDb: Double
  let noSpeechLikely: Bool
  /// too_short | nearly_silent | low_speech_activity | speech_activity_detected | analysis_empty
  let reason: String
}

/// The app's no-speech check (`AppGroupStorageModule.analyzeSpeechActivity`) fed chunk by chunk
/// instead of read back from a file: the same 20 ms frames, thresholds and reasons, so the
/// keyboard and the app agree on what counts as no speech.
struct SpeechActivityMeter {
  /// The sustained level is the median frame peak of the loudest 140 ms stretch. A finger tap on
  /// the record or confirm button next to the mic lasts up to ~40 ms, so it reaches at most 3 of
  /// any 7 frames wherever it falls in the take and can't set that level.
  private static let sustainedPeakWindowFrames = 7
  /// The record and confirm taps land at the take's ends, where a harder press or a double tap
  /// can fill a whole window; speech can't sit only there, since each tap takes longer than this.
  /// So a take long enough to have a middle takes its sustained level from the middle alone.
  private static let edgeFrames = 8
  /// How far above the sustained level a frame may stand and still count as speech (9.5 dB). The
  /// peak of a word of 110 ms and up stays inside it; a shorter one reads as its next-loudest
  /// frame. A full-scale tap on quiet raw capture stands 20 dB and more above the speech around
  /// it and is left out, but a tap's decaying tail or a softer tap inside the band is taken as
  /// speech, which costs at most 9.5 dB of gain.
  private static let transientPeakRatio = 3.0

  private let sampleRate: Int
  private let frameLength: Int
  private var frameDbValues: [Double] = []
  private var framePeakSamples: [Int] = []
  private var analyzedSamples = 0
  private var pending: [Int16] = []
  private var totalSamples = 0

  init(sampleRate: Int = 16_000) {
    self.sampleRate = max(sampleRate, 1)
    frameLength = max(256, Int(Double(self.sampleRate) * 0.02))
  }

  mutating func add(_ pcm: Data) {
    pcm.withUnsafeBytes { raw in
      for sample in raw.bindMemory(to: Int16.self) {
        pending.append(Int16(littleEndian: sample))
      }
    }
    totalSamples += pcm.count / 2
    var start = 0
    while pending.count - start >= frameLength {
      addFrame(pending[start..<(start + frameLength)])
      start += frameLength
    }
    if start > 0 { pending.removeFirst(start) }
  }

  /// Peak sample (0...32768) of the take's speech: the loudest 20 ms frame that isn't a
  /// transient spike (such as tapping the record/confirm button next to the bottom mic), which
  /// still tracks even a single short spoken word inside a long pause.
  func representativePeakSample() -> Int {
    var peaks = framePeakSamples
    if !pending.isEmpty {
      var trailingPeak = 0
      for sample in pending {
        trailingPeak = max(trailingPeak, abs(Int(sample)))
      }
      peaks.append(trailingPeak)
    }
    guard !peaks.isEmpty else { return 0 }
    let hasMiddle = peaks.count >= 2 * Self.edgeFrames + Self.sustainedPeakWindowFrames
    let core = hasMiddle ? peaks[Self.edgeFrames..<(peaks.count - Self.edgeFrames)] : peaks[...]
    let window = min(Self.sustainedPeakWindowFrames, core.count)
    var sustained = 0
    for start in core.startIndex...(core.endIndex - window) {
      let median = core[start..<(start + window)].sorted()[window / 2]
      sustained = max(sustained, median)
    }
    let ceiling = Int(Double(sustained) * Self.transientPeakRatio)
    return peaks.lazy.filter { $0 <= ceiling }.max() ?? sustained
  }

  /// `gain`: the factor the take will be amplified by before it is sent. The check judges the
  /// take at that level: a capture without WebKit's voice processing is about 25 dB quieter
  /// than the app's recordings, and at its raw level ordinary speech reads as silence.
  func result(gain: Float = 1) -> SpeechActivity {
    var meter = self
    // The app's file loop reads a shorter last frame; so does this.
    if !meter.pending.isEmpty {
      meter.addFrame(meter.pending[...])
      meter.pending.removeAll()
    }
    let durationMs = totalSamples * 1000 / sampleRate
    guard !meter.frameDbValues.isEmpty else {
      return SpeechActivity(
        durationMs: durationMs, speechMs: 0, peakDb: -120, noSpeechLikely: false, reason: "analysis_empty"
      )
    }

    let gainDb = 20 * log10(Double(max(gain, 1)))
    let values = meter.frameDbValues.map { min(0, $0 + gainDb) }
    let analyzedMs = Double(meter.analyzedSamples) / Double(sampleRate) * 1000
    let peakDb = values.max() ?? -120
    let averageDb = values.reduce(0, +) / Double(values.count)
    let noiseFloorDb = Self.percentile(values, 0.20)
    let thresholdDb = max(-48, min(-30, noiseFloorDb + 10))
    let speechFrames = values.filter { $0 >= thresholdDb }.count
    let speechActivityMs = analyzedMs * Double(speechFrames) / Double(values.count)
    let speechRatio = analyzedMs > 0 ? speechActivityMs / analyzedMs : 0

    let tooShort = durationMs < 250
    let nearlySilent = peakDb < -48
    let littleSpeech = speechActivityMs < 160 && speechRatio < 0.08 && peakDb < -34 && averageDb < -45
    let reason: String
    if tooShort {
      reason = "too_short"
    } else if nearlySilent {
      reason = "nearly_silent"
    } else if littleSpeech {
      reason = "low_speech_activity"
    } else {
      reason = "speech_activity_detected"
    }
    return SpeechActivity(
      durationMs: durationMs,
      speechMs: Int(speechActivityMs.rounded()),
      peakDb: peakDb,
      noSpeechLikely: tooShort || nearlySilent || littleSpeech,
      reason: reason
    )
  }

  private mutating func addFrame(_ frame: ArraySlice<Int16>) {
    guard !frame.isEmpty else { return }
    var sumSquares = 0.0
    var framePeak = 0
    for sample in frame {
      let magnitude = abs(Int(sample))
      if magnitude > framePeak { framePeak = magnitude }
      let value = Double(sample) / Double(Int16.max)
      sumSquares += value * value
    }
    let rms = (sumSquares / Double(frame.count)).squareRoot()
    frameDbValues.append(20 * log10(max(rms, 0.000_001)))
    framePeakSamples.append(framePeak)
    analyzedSamples += frame.count
  }

  private static func percentile(_ values: [Double], _ percentile: Double) -> Double {
    guard !values.isEmpty else { return -120 }
    let sorted = values.sorted()
    let index = Int((Double(sorted.count - 1) * max(0, min(percentile, 1))).rounded())
    return sorted[index]
  }
}

/// Speech and speech peak of a take already on disk, for one whose keyboard died before encoding it.
enum PcmFileScan {
  static func scan(_ url: URL) throws -> (activity: SpeechActivity, peakSample: Int) {
    let handle = try FileHandle(forReadingFrom: url)
    defer { try? handle.close() }
    var meter = SpeechActivityMeter()
    while let chunk = try handle.read(upToCount: 64 * 1024), !chunk.isEmpty {
      meter.add(chunk)
    }
    let peak = meter.representativePeakSample()
    return (meter.result(gain: DirectGain.factor(peakSample: peak)), peak)
  }
}

/// The app's waveform mapping (`AppGroupStorageModule.swift`): (dB + 50) / 50, clamped to 0...1.
func directMeterLevel(rms: Float) -> Float {
  let db = 20 * log10(max(rms, 0.000_01))
  return max(0, min(1, (db + 50) / 50))
}
