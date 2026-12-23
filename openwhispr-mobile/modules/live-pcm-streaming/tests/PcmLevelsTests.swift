import Foundation

@main
struct PcmLevelsTests {
  static func main() {
    silenceAndEmptyReadZero()
    matchesTheJsMeasurement()
    fullScaleNegativeReadsJustOverOne()
    trailingOddByteIsLeftOut()
    readsASliceThatStartsMidBuffer()
    print("PcmLevelsTests: all passed")
  }

  static func expect(_ condition: Bool, _ message: String) {
    precondition(condition, message)
  }

  static func pcm(_ samples: [Int16]) -> Data {
    var data = Data(capacity: samples.count * 2)
    for sample in samples {
      let bits = UInt16(bitPattern: sample)
      data.append(UInt8(bits & 0xff))
      data.append(UInt8(bits >> 8))
    }
    return data
  }

  static func silenceAndEmptyReadZero() {
    expect(PcmLevels.measure(Data()) == (0, 0), "empty")
    expect(PcmLevels.measure(Data([7])) == (0, 0), "a single byte holds no sample")
    expect(PcmLevels.measure(pcm([0, 0, 0, 0])) == (0, 0), "silence")
  }

  // The same loop the JS service runs: abs(sample) / 0x7fff, summed in order.
  static func matchesTheJsMeasurement() {
    let samples: [Int16] = [0, 1, -1, 300, -300, 32767, -32768, 12345, -23456, 77]
    var sumSquares = 0.0
    var peak = 0.0
    for sample in samples {
      let value = abs(Double(sample)) / 32767.0
      if value > peak { peak = value }
      sumSquares += value * value
    }
    let levels = PcmLevels.measure(pcm(samples))
    expect(levels.rms == (sumSquares / Double(samples.count)).squareRoot(), "rms")
    expect(levels.peak == peak, "peak")
  }

  static func fullScaleNegativeReadsJustOverOne() {
    let levels = PcmLevels.measure(pcm([-32768]))
    expect(levels.peak == 32768.0 / 32767.0, "peak of Int16.min")
    expect(levels.rms == 32768.0 / 32767.0, "rms of Int16.min")
    expect(PcmLevels.measure(pcm([32767])).peak == 1, "peak of Int16.max")
  }

  static func trailingOddByteIsLeftOut() {
    var data = pcm([1000, -2000])
    data.append(0xff)
    expect(PcmLevels.measure(data) == PcmLevels.measure(pcm([1000, -2000])), "odd tail")
  }

  static func readsASliceThatStartsMidBuffer() {
    let whole = Data([0xaa]) + pcm([1000, -2000, 3000])
    let slice = whole[1...]
    expect(PcmLevels.measure(slice) == PcmLevels.measure(pcm([1000, -2000, 3000])), "slice")
  }
}
