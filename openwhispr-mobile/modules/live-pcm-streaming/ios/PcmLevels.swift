import Foundation

// RMS and peak of little-endian PCM16, on the scale the realtime meeting
// service measures in JS: each sample's magnitude over 0x7fff, so a full-scale
// negative sample reads a hair over 1. Kept Foundation-only so it can be
// unit-tested without AVFoundation.
public enum PcmLevels {
  /// Levels of the whole samples in `pcm`; a trailing odd byte is left out.
  /// Reads the bytes in place and allocates nothing, since it runs on the
  /// audio thread.
  public static func measure(_ pcm: Data) -> (rms: Double, peak: Double) {
    let sampleCount = pcm.count / 2
    guard sampleCount > 0 else { return (0, 0) }
    var sumSquares = 0.0
    var peak = 0.0
    pcm.withUnsafeBytes { bytes in
      for index in 0..<sampleCount {
        let low = UInt16(bytes[index * 2])
        let high = UInt16(bytes[index * 2 + 1])
        let sample = abs(Double(Int16(bitPattern: high << 8 | low))) / 32767.0
        if sample > peak { peak = sample }
        sumSquares += sample * sample
      }
    }
    return ((sumSquares / Double(sampleCount)).squareRoot(), peak)
  }
}
