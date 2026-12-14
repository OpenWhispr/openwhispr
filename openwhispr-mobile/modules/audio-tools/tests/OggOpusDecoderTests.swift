import AVFoundation
import AudioToolbox
import Foundation

// Standalone native Swift test runner for OggOpusDecoder (compiled with OggOpusDecoder.swift).
// Verifies real Opus encode -> Ogg mux -> OggOpusDecoder -> 16 kHz mono Float32 PCM round-trips.

private func assertEqual<T: Equatable>(_ actual: T, _ expected: T, _ message: String) {
  if actual != expected {
    fputs("FAIL: \(message) (expected \(expected), got \(actual))\n", stderr)
    exit(1)
  }
}

private func assertTrue(_ condition: Bool, _ message: String) {
  if !condition {
    fputs("FAIL: \(message)\n", stderr)
    exit(1)
  }
}

private let oggCrcTable: [UInt32] = {
  var table = [UInt32](repeating: 0, count: 256)
  for index in 0..<256 {
    var remainder = UInt32(index) << 24
    for _ in 0..<8 {
      remainder = (remainder & 0x8000_0000) != 0 ? (remainder << 1) ^ 0x04c1_1db7 : (remainder << 1)
    }
    table[index] = remainder
  }
  return table
}()

private func oggCrc32(_ bytes: [UInt8]) -> UInt32 {
  var crc: UInt32 = 0
  for byte in bytes {
    crc = (crc << 8) ^ oggCrcTable[Int(((crc >> 24) & 0xff) ^ UInt32(byte))]
  }
  return crc
}

private func makeOggPage(
  packets: [[UInt8]],
  headerType: UInt8,
  granule: UInt64,
  serial: UInt32,
  sequence: UInt32
) -> [UInt8] {
  var segments: [UInt8] = []
  var body: [UInt8] = []
  for pkt in packets {
    var remaining = pkt.count
    var offset = 0
    while remaining >= 255 {
      segments.append(255)
      body.append(contentsOf: pkt[offset..<(offset + 255)])
      offset += 255
      remaining -= 255
    }
    segments.append(UInt8(remaining))
    if remaining > 0 {
      body.append(contentsOf: pkt[offset..<(offset + remaining)])
    }
  }
  var page: [UInt8] = [0x4F, 0x67, 0x67, 0x53, 0x00, headerType]
  for i in 0..<8 { page.append(UInt8((granule >> (i * 8)) & 0xFF)) }
  for i in 0..<4 { page.append(UInt8((serial >> (i * 8)) & 0xFF)) }
  for i in 0..<4 { page.append(UInt8((sequence >> (i * 8)) & 0xFF)) }
  page.append(contentsOf: [0, 0, 0, 0]) // CRC placeholder
  page.append(UInt8(segments.count))
  page.append(contentsOf: segments)
  page.append(contentsOf: body)
  let crc = oggCrc32(page)
  page[22] = UInt8(crc & 0xFF)
  page[23] = UInt8((crc >> 8) & 0xFF)
  page[24] = UInt8((crc >> 16) & 0xFF)
  page[25] = UInt8((crc >> 24) & 0xFF)
  return page
}

private func makeOpusHead(channels: UInt8, preSkip: UInt16 = 312, outputGain: Int16 = 0) -> [UInt8] {
  var head = Array("OpusHead".utf8)
  head.append(1) // version
  head.append(channels)
  head.append(UInt8(preSkip & 0xFF))
  head.append(UInt8((preSkip >> 8) & 0xFF))
  // 48000 Hz input sample rate
  head.append(contentsOf: [0x80, 0xBB, 0x00, 0x00])
  let rawGain = UInt16(bitPattern: outputGain)
  head.append(UInt8(rawGain & 0xFF))
  head.append(UInt8((rawGain >> 8) & 0xFF))
  head.append(0) // channel mapping family 0
  return head
}

private func makeOpusTags() -> [UInt8] {
  var tags = Array("OpusTags".utf8)
  let vendor = Array("OpenWhisprTest".utf8)
  let vLen = UInt32(vendor.count)
  for i in 0..<4 { tags.append(UInt8((vLen >> (i * 8)) & 0xFF)) }
  tags.append(contentsOf: vendor)
  tags.append(contentsOf: [0, 0, 0, 0]) // 0 user comments
  return tags
}

private func encodeTestOpusPackets(
  frequencyHz: Double,
  durationSeconds: Double,
  framesPerPacket: UInt32,
  channels: UInt32
) -> [[UInt8]] {
  let sampleRate = 48_000.0
  let totalFrames = Int(sampleRate * durationSeconds)
  var pcm = [Float](repeating: 0, count: totalFrames * Int(channels))
  for i in 0..<totalFrames {
    let sample = Float(sin(2.0 * .pi * frequencyHz * Double(i) / sampleRate) * 0.5)
    for ch in 0..<Int(channels) {
      pcm[i * Int(channels) + ch] = sample
    }
  }

  var inDesc = AudioStreamBasicDescription(
    mSampleRate: sampleRate,
    mFormatID: kAudioFormatLinearPCM,
    mFormatFlags: kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked,
    mBytesPerPacket: 4 * channels,
    mFramesPerPacket: 1,
    mBytesPerFrame: 4 * channels,
    mChannelsPerFrame: channels,
    mBitsPerChannel: 32,
    mReserved: 0
  )
  var opusDesc = AudioStreamBasicDescription(
    mSampleRate: sampleRate,
    mFormatID: kAudioFormatOpus,
    mFormatFlags: 0,
    mBytesPerPacket: 0,
    mFramesPerPacket: framesPerPacket,
    mBytesPerFrame: 0,
    mChannelsPerFrame: channels,
    mBitsPerChannel: 0,
    mReserved: 0
  )

  var encoder: AudioConverterRef?
  let initStatus = AudioConverterNew(&inDesc, &opusDesc, &encoder)
  assertEqual(initStatus, noErr, "AudioConverterNew encoder")
  defer { AudioConverterDispose(encoder!) }

  final class EncCtx {
    let pcm: [Float]
    let channels: Int
    var frameOffset = 0
    init(pcm: [Float], channels: Int) {
      self.pcm = pcm
      self.channels = channels
    }
  }
  let ctx = EncCtx(pcm: pcm, channels: Int(channels))
  let ctxPtr = Unmanaged.passRetained(ctx).toOpaque()
  defer { Unmanaged<EncCtx>.fromOpaque(ctxPtr).release() }

  var packets: [[UInt8]] = []
  var outBuf = [UInt8](repeating: 0, count: 4000)
  while true {
    var ioPackets: UInt32 = 1
    var pktDesc = AudioStreamPacketDescription()
    let status = outBuf.withUnsafeMutableBytes { raw -> OSStatus in
      var abl = AudioBufferList(
        mNumberBuffers: 1,
        mBuffers: AudioBuffer(
          mNumberChannels: channels,
          mDataByteSize: UInt32(raw.count),
          mData: raw.baseAddress
        )
      )
      return AudioConverterFillComplexBuffer(
        encoder!,
        { _, ioNum, ioData, _, userData in
          let c = Unmanaged<EncCtx>.fromOpaque(userData!).takeUnretainedValue()
          let remaining = (c.pcm.count / c.channels) - c.frameOffset
          if remaining <= 0 {
            ioNum.pointee = 0
            return noErr
          }
          let n = min(remaining, Int(ioNum.pointee))
          c.pcm.withUnsafeBytes { bytes in
            let base = bytes.baseAddress!.advanced(by: c.frameOffset * c.channels * 4)
            ioData.pointee.mBuffers.mData = UnsafeMutableRawPointer(mutating: base)
            ioData.pointee.mBuffers.mDataByteSize = UInt32(n * c.channels * 4)
            ioData.pointee.mBuffers.mNumberChannels = UInt32(c.channels)
          }
          c.frameOffset += n
          ioNum.pointee = UInt32(n)
          return noErr
        },
        ctxPtr,
        &ioPackets,
        &abl,
        &pktDesc
      )
    }
    if ioPackets == 1 && pktDesc.mDataByteSize > 0 {
      packets.append(Array(outBuf[0..<Int(pktDesc.mDataByteSize)]))
    }
    if status != noErr || ioPackets == 0 {
      break
    }
  }
  return packets
}

private func writeOggOpusFile(
  to url: URL,
  channels: UInt8,
  packets: [[UInt8]],
  framesPerPacket: UInt64,
  preSkip: UInt16 = 312
) throws {
  let serial: UInt32 = 0x1234_5678
  var fileBytes: [UInt8] = []
  fileBytes.append(
    contentsOf: makeOggPage(
      packets: [makeOpusHead(channels: channels, preSkip: preSkip)],
      headerType: 0x02, // BOS
      granule: 0,
      serial: serial,
      sequence: 0
    )
  )
  fileBytes.append(
    contentsOf: makeOggPage(
      packets: [makeOpusTags()],
      headerType: 0x00,
      granule: 0,
      serial: serial,
      sequence: 1
    )
  )
  let totalGranule = UInt64(preSkip) + UInt64(packets.count) * framesPerPacket
  fileBytes.append(
    contentsOf: makeOggPage(
      packets: packets,
      headerType: 0x04, // EOS
      granule: totalGranule,
      serial: serial,
      sequence: 2
    )
  )
  try Data(fileBytes).write(to: url)
}

private func estimateFrequencyHz(_ samples: [Float], sampleRate: Double) -> Double {
  let start = min(samples.count / 4, 4000)
  let end = min(samples.count * 3 / 4, 12000)
  guard end > start + 10 else { return 0 }
  var crossings = 0
  for i in (start + 1)..<end {
    if samples[i - 1] <= 0 && samples[i] > 0 {
      crossings += 1
    }
  }
  return Double(crossings) * sampleRate / Double(end - start - 1)
}

@main
struct OggOpusDecoderTestRunner {
  static func main() throws {
    let tmpDir = URL(fileURLWithPath: NSTemporaryDirectory())
      .appendingPathComponent("ogg-opus-tests-\(UUID().uuidString)", isDirectory: true)
    try FileManager.default.createDirectory(at: tmpDir, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: tmpDir) }

    // 1. Round-trip 20ms mono, 60ms mono (WhatsApp voice notes), and 20ms stereo downmix
    let cases: [(name: String, fpp: UInt32, ch: UInt8)] = [
      ("mono-20ms", 960, 1),
      ("mono-60ms", 2880, 1),
      ("stereo-20ms", 960, 2),
    ]
    for testCase in cases {
      let url = tmpDir.appendingPathComponent("\(testCase.name).opus")
      let packets = encodeTestOpusPackets(
        frequencyHz: 440.0,
        durationSeconds: 1.0,
        framesPerPacket: testCase.fpp,
        channels: UInt32(testCase.ch)
      )
      assertTrue(!packets.isEmpty, "\(testCase.name) produced Opus packets")
      try writeOggOpusFile(
        to: url,
        channels: testCase.ch,
        packets: packets,
        framesPerPacket: UInt64(testCase.fpp)
      )

      assertTrue(OggOpusDecoder.isOggOpusFile(at: url), "\(testCase.name) detected as Ogg-Opus")

      var monoSamples: [Float] = []
      try OggOpusDecoder.decodeToMonoFloat(inputUrl: url, targetSampleRate: 16_000) { buffer in
        assertEqual(buffer.format.channelCount, 1, "\(testCase.name) output must be mono")
        assertEqual(buffer.format.sampleRate, 16_000, "\(testCase.name) output must be 16 kHz")
        if let ch0 = buffer.floatChannelData?[0] {
          for i in 0..<Int(buffer.frameLength) {
            monoSamples.append(ch0[i])
          }
        }
      }

      assertTrue(
        monoSamples.count >= 15_000 && monoSamples.count <= 17_000,
        "\(testCase.name) decoded ~1.0s at 16 kHz (got \(monoSamples.count) samples)"
      )
      let peak = monoSamples.map { abs($0) }.max() ?? 0
      assertTrue(peak > 0.25 && peak < 0.9, "\(testCase.name) signal amplitude sane (peak=\(peak))")
      let freq = estimateFrequencyHz(monoSamples, sampleRate: 16_000)
      assertTrue(abs(freq - 440.0) < 15.0, "\(testCase.name) decoded 440 Hz tone (got \(freq) Hz)")
      print("PASS: \(testCase.name) (\(monoSamples.count) samples, \(String(format: "%.1f", freq)) Hz)")
    }

    // 2. Magic-byte detection works even without .opus extension, and rejects non-Opus Ogg / WAV
    let renamedUrl = tmpDir.appendingPathComponent("whatsapp-voice-note.tmp")
    let samplePackets = encodeTestOpusPackets(frequencyHz: 440, durationSeconds: 0.2, framesPerPacket: 960, channels: 1)
    try writeOggOpusFile(to: renamedUrl, channels: 1, packets: samplePackets, framesPerPacket: 960)
    assertTrue(OggOpusDecoder.isOggOpusFile(at: renamedUrl), "detects Ogg-Opus by magic bytes even as .tmp")

    let vorbisUrl = tmpDir.appendingPathComponent("fake.ogg")
    try Data(makeOggPage(packets: [Array("\u{01}vorbis".utf8)], headerType: 0x02, granule: 0, serial: 1, sequence: 0)).write(to: vorbisUrl)
    assertTrue(!OggOpusDecoder.isOggOpusFile(at: vorbisUrl), "rejects non-Opus Ogg-Vorbis header")

    // 3. Rejects unsupported surround channel count cleanly
    var threwUnsupported = false
    do {
      _ = try OggOpusDecoder.parseOpusHead(makeOpusHead(channels: 6))
    } catch OggOpusDecoderError.unsupportedChannels(6) {
      threwUnsupported = true
    }
    assertTrue(threwUnsupported, "rejects 6-channel OpusHead cleanly")
    print("PASS: magic-byte detection & malformed/channel guards")
  }
}
