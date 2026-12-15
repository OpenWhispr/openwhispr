import AVFoundation
import AudioToolbox
import Foundation

// Standalone native Swift test runner for OggOpusDecoder (compiled with OggOpusDecoder.swift).
// Verifies real Opus encode -> Ogg mux -> OggOpusDecoder -> 16 kHz mono Float32 PCM round-trips
// and RFC 3533 / 6716 / 7845 edge cases.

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
  return buildOggPage(
    segments: segments,
    body: body,
    headerType: headerType,
    granule: granule,
    serial: serial,
    sequence: sequence
  )
}

private func buildOggPage(
  segments: [UInt8],
  body: [UInt8],
  headerType: UInt8,
  granule: UInt64,
  serial: UInt32,
  sequence: UInt32,
  version: UInt8 = 0
) -> [UInt8] {
  var page: [UInt8] = [0x4F, 0x67, 0x67, 0x53, version, headerType]
  for i in 0..<8 { page.append(UInt8((granule >> (i * 8)) & 0xFF)) }
  for i in 0..<4 { page.append(UInt8((serial >> (i * 8)) & 0xFF)) }
  for i in 0..<4 { page.append(UInt8((sequence >> (i * 8)) & 0xFF)) }
  page.append(contentsOf: [0, 0, 0, 0]) // CRC placeholder
  page.append(UInt8(segments.count))
  page.append(contentsOf: segments)
  page.append(contentsOf: body)
  let crc = OggOpusDecoder.oggCrc32(page)
  page[22] = UInt8(crc & 0xFF)
  page[23] = UInt8((crc >> 8) & 0xFF)
  page[24] = UInt8((crc >> 16) & 0xFF)
  page[25] = UInt8((crc >> 24) & 0xFF)
  return page
}

/// Splits a single large packet (e.g. >1 MB OpusTags or a >255-byte audio packet) across multiple
/// continuation Ogg pages, each holding at most `maxSegmentsPerPage` lacing entries.
private func makeMultiPagePacket(
  _ packet: [UInt8],
  serial: UInt32,
  startSequence: UInt32,
  finalGranule: UInt64,
  isEos: Bool = false,
  maxSegmentsPerPage: Int = 255
) -> (bytes: [UInt8], nextSequence: UInt32) {
  var allSegments: [UInt8] = []
  var remaining = packet.count
  while remaining >= 255 {
    allSegments.append(255)
    remaining -= 255
  }
  allSegments.append(UInt8(remaining))

  var out: [UInt8] = []
  var segIdx = 0
  var bodyOffset = 0
  var seq = startSequence
  while segIdx < allSegments.count {
    let endIdx = min(segIdx + maxSegmentsPerPage, allSegments.count)
    let pageSegs = Array(allSegments[segIdx..<endIdx])
    let pageBodyLen = pageSegs.reduce(0) { $0 + Int($1) }
    let pageBody = Array(packet[bodyOffset..<(bodyOffset + pageBodyLen)])
    let isFirst = segIdx == 0
    let isLast = endIdx == allSegments.count
    var headerType: UInt8 = isFirst ? 0x00 : 0x01
    if isLast && isEos {
      headerType |= 0x04
    }
    let granule: UInt64 = isLast ? finalGranule : UInt64.max
    out.append(
      contentsOf: buildOggPage(
        segments: pageSegs,
        body: pageBody,
        headerType: headerType,
        granule: granule,
        serial: serial,
        sequence: seq
      )
    )
    segIdx = endIdx
    bodyOffset += pageBodyLen
    seq += 1
  }
  return (out, seq)
}

private func makeOpusHead(
  channels: UInt8,
  preSkip: UInt16 = 312,
  outputGain: Int16 = 0,
  mappingFamily: UInt8 = 0
) -> [UInt8] {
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
  head.append(mappingFamily)
  return head
}

private func makeOpusTags(extraPaddingBytes: Int = 0) -> [UInt8] {
  var tags = Array("OpusTags".utf8)
  let vendor = Array("OpenWhisprTest".utf8)
  let vLen = UInt32(vendor.count)
  for i in 0..<4 { tags.append(UInt8((vLen >> (i * 8)) & 0xFF)) }
  tags.append(contentsOf: vendor)
  if extraPaddingBytes > 0 {
    tags.append(contentsOf: [1, 0, 0, 0]) // 1 user comment
    let commentLen = UInt32(extraPaddingBytes)
    for i in 0..<4 { tags.append(UInt8((commentLen >> (i * 8)) & 0xFF)) }
    tags.append(contentsOf: [UInt8](repeating: 0x41, count: extraPaddingBytes))
  } else {
    tags.append(contentsOf: [0, 0, 0, 0]) // 0 user comments
  }
  return tags
}

private func encodeTestOpusPackets(
  frequencyHz: Double,
  durationSeconds: Double,
  framesPerPacket: UInt32,
  channels: UInt32,
  amplitude: Double = 0.5
) -> [[UInt8]] {
  let sampleRate = 48_000.0
  let totalFrames = Int(sampleRate * durationSeconds)
  var pcm = [Float](repeating: 0, count: totalFrames * Int(channels))
  for i in 0..<totalFrames {
    let sample = Float(sin(2.0 * .pi * frequencyHz * Double(i) / sampleRate) * amplitude)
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
    let baseAddress: UnsafeRawPointer
    let totalFrames: Int
    let channels: Int
    var frameOffset = 0
    init(baseAddress: UnsafeRawPointer, totalFrames: Int, channels: Int) {
      self.baseAddress = baseAddress
      self.totalFrames = totalFrames
      self.channels = channels
    }
  }

  var packets: [[UInt8]] = []
  var outBuf = [UInt8](repeating: 0, count: 4000)

  // Keep `pcm` pinned across the entire encode loop so the pointer handed to CoreAudio never escapes.
  pcm.withUnsafeBytes { pcmBytes in
    let ctx = EncCtx(
      baseAddress: pcmBytes.baseAddress!,
      totalFrames: totalFrames,
      channels: Int(channels)
    )
    let ctxPtr = Unmanaged.passRetained(ctx).toOpaque()
    defer { Unmanaged<EncCtx>.fromOpaque(ctxPtr).release() }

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
            let remaining = c.totalFrames - c.frameOffset
            if remaining <= 0 {
              ioNum.pointee = 0
              return noErr
            }
            let n = min(remaining, Int(ioNum.pointee))
            let base = c.baseAddress.advanced(by: c.frameOffset * c.channels * 4)
            ioData.pointee.mBuffers.mData = UnsafeMutableRawPointer(mutating: base)
            ioData.pointee.mBuffers.mDataByteSize = UInt32(n * c.channels * 4)
            ioData.pointee.mBuffers.mNumberChannels = UInt32(c.channels)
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
  }
  return packets
}

private func buildOggOpusLink(
  channels: UInt8,
  packets: [[UInt8]],
  framesPerPacket: UInt64,
  serial: UInt32 = 0x1234_5678,
  preSkip: UInt16 = 312,
  outputGain: Int16 = 0,
  eosGranuleOverride: UInt64? = nil
) -> [UInt8] {
  var fileBytes: [UInt8] = []
  fileBytes.append(
    contentsOf: makeOggPage(
      packets: [makeOpusHead(channels: channels, preSkip: preSkip, outputGain: outputGain)],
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
  // Per RFC 7845 §4, granule position counts total decoded samples including preSkip priming samples.
  let totalGranule = eosGranuleOverride ?? (UInt64(packets.count) * framesPerPacket)
  fileBytes.append(
    contentsOf: makeOggPage(
      packets: packets,
      headerType: 0x04, // EOS
      granule: totalGranule,
      serial: serial,
      sequence: 2
    )
  )
  return fileBytes
}

private func writeOggOpusFile(
  to url: URL,
  channels: UInt8,
  packets: [[UInt8]],
  framesPerPacket: UInt64,
  preSkip: UInt16 = 312,
  outputGain: Int16 = 0,
  eosGranuleOverride: UInt64? = nil
) throws {
  let bytes = buildOggOpusLink(
    channels: channels,
    packets: packets,
    framesPerPacket: framesPerPacket,
    preSkip: preSkip,
    outputGain: outputGain,
    eosGranuleOverride: eosGranuleOverride
  )
  try Data(bytes).write(to: url)
}

private func decodeSamples(at url: URL, targetSampleRate: Double = 16_000) throws -> [Float] {
  var monoSamples: [Float] = []
  try OggOpusDecoder.decodeToMonoFloat(inputUrl: url, targetSampleRate: targetSampleRate) { buffer in
    assertEqual(buffer.format.channelCount, 1, "output must be mono")
    assertEqual(buffer.format.sampleRate, targetSampleRate, "output must match targetSampleRate")
    if let ch0 = buffer.floatChannelData?[0] {
      for i in 0..<Int(buffer.frameLength) {
        monoSamples.append(ch0[i])
      }
    }
  }
  return monoSamples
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
      let monoSamples = try decodeSamples(at: url)

      assertTrue(
        monoSamples.count >= 15_500 && monoSamples.count <= 16_500,
        "\(testCase.name) decoded ~1.0s at 16 kHz (got \(monoSamples.count) samples)"
      )
      let peak = monoSamples.map { abs($0) }.max() ?? 0
      assertTrue(peak > 0.25 && peak < 0.9, "\(testCase.name) signal amplitude sane (peak=\(peak))")
      let freq = estimateFrequencyHz(monoSamples, sampleRate: 16_000)
      assertTrue(abs(freq - 440.0) < 15.0, "\(testCase.name) decoded 440 Hz tone (got \(freq) Hz)")
      print("PASS: \(testCase.name) (\(monoSamples.count) samples, \(String(format: "%.1f", freq)) Hz)")
    }

    // 2. EOS end-padding trimming + EOS granule < preSkip + EOS granule == -1 (no stale-granule truncation)
    let packets1s = encodeTestOpusPackets(frequencyHz: 440.0, durationSeconds: 1.0, framesPerPacket: 960, channels: 1)
    let trimmedUrl = tmpDir.appendingPathComponent("eos-trimmed.opus")
    // Request exact 0.8s (12,800 samples @ 16 kHz -> 38,400 @ 48 kHz + 312 preSkip)
    try writeOggOpusFile(
      to: trimmedUrl,
      channels: 1,
      packets: packets1s,
      framesPerPacket: 960,
      preSkip: 312,
      eosGranuleOverride: 312 + 38_400
    )
    let trimmedSamples = try decodeSamples(at: trimmedUrl)
    assertEqual(trimmedSamples.count, 12_800, "EOS granule trims trailing Opus end-padding exactly")

    let underPreSkipUrl = tmpDir.appendingPathComponent("eos-under-preskip.opus")
    try writeOggOpusFile(
      to: underPreSkipUrl,
      channels: 1,
      packets: Array(packets1s.prefix(10)),
      framesPerPacket: 960,
      preSkip: 312,
      eosGranuleOverride: 200
    )
    let underPreSkipSamples = try decodeSamples(at: underPreSkipUrl)
    assertEqual(underPreSkipSamples.count, 0, "EOS granule <= preSkip yields 0 playable samples")

    let half = packets1s.count / 2
    let firstHalf = Array(packets1s[0..<half])
    let secondHalf = Array(packets1s[half...])
    var unsetEosGranuleBytes: [UInt8] = []
    unsetEosGranuleBytes.append(contentsOf: makeOggPage(packets: [makeOpusHead(channels: 1)], headerType: 0x02, granule: 0, serial: 42, sequence: 0))
    unsetEosGranuleBytes.append(contentsOf: makeOggPage(packets: [makeOpusTags()], headerType: 0x00, granule: 0, serial: 42, sequence: 1))
    unsetEosGranuleBytes.append(contentsOf: makeOggPage(packets: firstHalf, headerType: 0x00, granule: UInt64(firstHalf.count) * 960, serial: 42, sequence: 2))
    unsetEosGranuleBytes.append(contentsOf: makeOggPage(packets: secondHalf, headerType: 0x04, granule: UInt64.max, serial: 42, sequence: 3))
    let unsetEosUrl = tmpDir.appendingPathComponent("eos-granule-unset.opus")
    try Data(unsetEosGranuleBytes).write(to: unsetEosUrl)
    let unsetEosSamples = try decodeSamples(at: unsetEosUrl)
    assertTrue(
      unsetEosSamples.count >= 15_500,
      "EOS page with granule=-1 must not truncate final page to prior page granule (got \(unsetEosSamples.count))"
    )
    print("PASS: EOS granule trim, granule <= preSkip, and granule=-1 non-truncation")

    // 3. Large >1 MB multi-page OpusTags (embedded album art) stays O(1) and decodes cleanly
    let bigTags = makeOpusTags(extraPaddingBytes: 1_150_000)
    var bigTagsFile: [UInt8] = []
    bigTagsFile.append(contentsOf: makeOggPage(packets: [makeOpusHead(channels: 1)], headerType: 0x02, granule: 0, serial: 77, sequence: 0))
    let (tagsPages, nextSeq) = makeMultiPagePacket(bigTags, serial: 77, startSequence: 1, finalGranule: 0)
    bigTagsFile.append(contentsOf: tagsPages)
    let shortPackets = Array(packets1s.prefix(20))
    bigTagsFile.append(
      contentsOf: makeOggPage(
        packets: shortPackets,
        headerType: 0x04,
        granule: UInt64(shortPackets.count) * 960,
        serial: 77,
        sequence: nextSeq
      )
    )
    let bigTagsUrl = tmpDir.appendingPathComponent("big-tags.opus")
    try Data(bigTagsFile).write(to: bigTagsUrl)
    let bigTagsSamples = try decodeSamples(at: bigTagsUrl)
    assertTrue(bigTagsSamples.count >= 6_000, "decodes Ogg-Opus with >1 MB multi-page OpusTags (got \(bigTagsSamples.count))")
    print("PASS: >1 MB multi-page OpusTags streaming skip")

    // 4. Multiplexed Ogg stream (sibling BOS page) + Chained Ogg-Opus stream (2 links)
    var muxedBytes: [UInt8] = []
    muxedBytes.append(contentsOf: makeOggPage(packets: [makeOpusHead(channels: 1)], headerType: 0x02, granule: 0, serial: 1, sequence: 0))
    muxedBytes.append(contentsOf: makeOggPage(packets: [Array("fishead\0".utf8)], headerType: 0x02, granule: 0, serial: 2, sequence: 0))
    muxedBytes.append(contentsOf: makeOggPage(packets: [makeOpusTags()], headerType: 0x00, granule: 0, serial: 1, sequence: 1))
    muxedBytes.append(contentsOf: makeOggPage(packets: shortPackets, headerType: 0x04, granule: UInt64(shortPackets.count) * 960, serial: 1, sequence: 2))
    let muxedUrl = tmpDir.appendingPathComponent("muxed.opus")
    try Data(muxedBytes).write(to: muxedUrl)
    let muxedSamples = try decodeSamples(at: muxedUrl)
    assertTrue(muxedSamples.count >= 6_000, "multiplexed Ogg stream skips sibling BOS page (got \(muxedSamples.count))")

    let link1 = buildOggOpusLink(channels: 1, packets: shortPackets, framesPerPacket: 960, serial: 101)
    let link2 = buildOggOpusLink(channels: 1, packets: shortPackets, framesPerPacket: 960, serial: 102)
    let chainedUrl = tmpDir.appendingPathComponent("chained.opus")
    try Data(link1 + link2).write(to: chainedUrl)
    let chainedSamples = try decodeSamples(at: chainedUrl)
    assertTrue(
      chainedSamples.count >= 12_000,
      "chained Ogg-Opus stream decodes both links (got \(chainedSamples.count))"
    )

    // Multiplexed Link 1 whose sibling EOS page follows Opus's EOS page, chained with Link 2
    var muxChainedBytes: [UInt8] = []
    muxChainedBytes.append(contentsOf: makeOggPage(packets: [makeOpusHead(channels: 1)], headerType: 0x02, granule: 0, serial: 1, sequence: 0))
    muxChainedBytes.append(contentsOf: makeOggPage(packets: [Array("fishead\0".utf8)], headerType: 0x02, granule: 0, serial: 2, sequence: 0))
    muxChainedBytes.append(contentsOf: makeOggPage(packets: [makeOpusTags()], headerType: 0x00, granule: 0, serial: 1, sequence: 1))
    muxChainedBytes.append(contentsOf: makeOggPage(packets: shortPackets, headerType: 0x04, granule: UInt64(shortPackets.count) * 960, serial: 1, sequence: 2))
    muxChainedBytes.append(contentsOf: makeOggPage(packets: [Array("fisbone\0".utf8)], headerType: 0x04, granule: 0, serial: 2, sequence: 1))
    muxChainedBytes.append(contentsOf: buildOggOpusLink(channels: 1, packets: shortPackets, framesPerPacket: 960, serial: 3))
    let muxChainedUrl = tmpDir.appendingPathComponent("mux-chained.opus")
    try Data(muxChainedBytes).write(to: muxChainedUrl)
    let muxChainedSamples = try decodeSamples(at: muxChainedUrl)
    assertTrue(
      muxChainedSamples.count >= 12_000,
      "multiplexed chained stream skips sibling EOS page before Link 2 (got \(muxChainedSamples.count))"
    )

    // Chained stream missing EOS on Link 1 reusing the exact same serial number in Link 2
    var sameSerialNoEos: [UInt8] = []
    sameSerialNoEos.append(contentsOf: makeOggPage(packets: [makeOpusHead(channels: 1)], headerType: 0x02, granule: 0, serial: 7, sequence: 0))
    sameSerialNoEos.append(contentsOf: makeOggPage(packets: [makeOpusTags()], headerType: 0x00, granule: 0, serial: 7, sequence: 1))
    sameSerialNoEos.append(contentsOf: makeOggPage(packets: shortPackets, headerType: 0x00, granule: UInt64(shortPackets.count) * 960, serial: 7, sequence: 2))
    sameSerialNoEos.append(contentsOf: buildOggOpusLink(channels: 1, packets: shortPackets, framesPerPacket: 960, serial: 7))
    let sameSerialUrl = tmpDir.appendingPathComponent("chained-same-serial.opus")
    try Data(sameSerialNoEos).write(to: sameSerialUrl)
    let sameSerialSamples = try decodeSamples(at: sameSerialUrl)
    assertTrue(
      sameSerialSamples.count >= 12_000,
      "chained stream reusing serial number without Link 1 EOS decodes both links (got \(sameSerialSamples.count))"
    )
    print("PASS: multiplexed BOS & chained Ogg-Opus streams (incl. sibling EOS & reused serial)")

    // 5. OutputGain scaling (+6 dB doubles amplitude)
    let quietPackets = encodeTestOpusPackets(frequencyHz: 440.0, durationSeconds: 0.5, framesPerPacket: 960, channels: 1, amplitude: 0.25)
    let unityUrl = tmpDir.appendingPathComponent("gain-0db.opus")
    let boostedUrl = tmpDir.appendingPathComponent("gain-6db.opus")
    try writeOggOpusFile(to: unityUrl, channels: 1, packets: quietPackets, framesPerPacket: 960, outputGain: 0)
    try writeOggOpusFile(to: boostedUrl, channels: 1, packets: quietPackets, framesPerPacket: 960, outputGain: 1536) // +6.0 dB in Q7.8
    let unityPeak = (try decodeSamples(at: unityUrl)).map { abs($0) }.max() ?? 0
    let boostedPeak = (try decodeSamples(at: boostedUrl)).map { abs($0) }.max() ?? 0
    assertTrue(boostedPeak > unityPeak * 1.8 && boostedPeak < unityPeak * 2.2, "outputGain +6 dB doubles amplitude (\(unityPeak) -> \(boostedPeak))")
    print("PASS: Q7.8 outputGain scaling")

    // 6. Multi-page streaming compaction (>65 KB)
    let longPackets = encodeTestOpusPackets(frequencyHz: 440.0, durationSeconds: 4.0, framesPerPacket: 960, channels: 1)
    var multiPageBytes: [UInt8] = []
    multiPageBytes.append(contentsOf: makeOggPage(packets: [makeOpusHead(channels: 1)], headerType: 0x02, granule: 0, serial: 99, sequence: 0))
    multiPageBytes.append(contentsOf: makeOggPage(packets: [makeOpusTags()], headerType: 0x00, granule: 0, serial: 99, sequence: 1))
    var seq: UInt32 = 2
    var pktIdx = 0
    while pktIdx < longPackets.count {
      let endIdx = min(pktIdx + 5, longPackets.count)
      let batch = Array(longPackets[pktIdx..<endIdx])
      let isLast = endIdx == longPackets.count
      multiPageBytes.append(
        contentsOf: makeOggPage(
          packets: batch,
          headerType: isLast ? 0x04 : 0x00,
          granule: UInt64(endIdx) * 960,
          serial: 99,
          sequence: seq
        )
      )
      pktIdx = endIdx
      seq += 1
    }
    let multiPageUrl = tmpDir.appendingPathComponent("multi-page.opus")
    try Data(multiPageBytes).write(to: multiPageUrl)
    let multiPageSamples = try decodeSamples(at: multiPageUrl)
    assertTrue(multiPageSamples.count >= 63_000 && multiPageSamples.count <= 65_000, "multi-page 4s stream decoded ~64k samples (got \(multiPageSamples.count))")

    // Mixed packet durations mid-stream (20ms + 60ms + 20ms) and multi-page >255-byte audio packet
    let pkts20 = encodeTestOpusPackets(frequencyHz: 440.0, durationSeconds: 0.4, framesPerPacket: 960, channels: 1)
    let pkts60 = encodeTestOpusPackets(frequencyHz: 440.0, durationSeconds: 0.6, framesPerPacket: 2880, channels: 1)
    var mixedBytes: [UInt8] = []
    mixedBytes.append(contentsOf: makeOggPage(packets: [makeOpusHead(channels: 1)], headerType: 0x02, granule: 0, serial: 120, sequence: 0))
    mixedBytes.append(contentsOf: makeOggPage(packets: [makeOpusTags()], headerType: 0x00, granule: 0, serial: 120, sequence: 1))
    let totalMixed48k = UInt64(pkts20.count * 2) * 960 + UInt64(pkts60.count) * 2880
    mixedBytes.append(
      contentsOf: makeOggPage(
        packets: pkts20 + pkts60 + pkts20,
        headerType: 0x04,
        granule: totalMixed48k,
        serial: 120,
        sequence: 2
      )
    )
    let mixedUrl = tmpDir.appendingPathComponent("mixed-durations.opus")
    try Data(mixedBytes).write(to: mixedUrl)
    let mixedSamples = try decodeSamples(at: mixedUrl)
    let expectedMixed = Int(Double(totalMixed48k - 312) / 3.0)
    assertTrue(
      abs(mixedSamples.count - expectedMixed) <= 200,
      "mixed 20ms/60ms stream decoded ~\(expectedMixed) samples (got \(mixedSamples.count))"
    )

    // Multi-page audio packet: RFC 6716 Code-3 padded packet >300 bytes split across 2 Ogg pages
    let baseFrame = pkts20[0]
    let tocBase = baseFrame[0] & 0xFC
    let paddedPkt: [UInt8] = [tocBase | 0x03, 0x41, 255, 50] + Array(baseFrame.dropFirst()) + [UInt8](repeating: 0, count: 304)
    var splitPktFile: [UInt8] = []
    splitPktFile.append(contentsOf: makeOggPage(packets: [makeOpusHead(channels: 1, preSkip: 0)], headerType: 0x02, granule: 0, serial: 121, sequence: 0))
    splitPktFile.append(contentsOf: makeOggPage(packets: [makeOpusTags()], headerType: 0x00, granule: 0, serial: 121, sequence: 1))
    let (splitPktPages, _) = makeMultiPagePacket(paddedPkt, serial: 121, startSequence: 2, finalGranule: 960, isEos: true, maxSegmentsPerPage: 1)
    splitPktFile.append(contentsOf: splitPktPages)
    let splitPktUrl = tmpDir.appendingPathComponent("multi-page-audio-pkt.opus")
    try Data(splitPktFile).write(to: splitPktUrl)
    let splitPktSamples = try decodeSamples(at: splitPktUrl)
    assertTrue(splitPktSamples.count >= 250 && splitPktSamples.count <= 320, "multi-page audio packet decoded ~320 samples (got \(splitPktSamples.count))")
    print("PASS: multi-page streaming, mixed 20ms/60ms durations & multi-page audio packet")

    // 7. Magic-byte detection, CRC-32 verification, mappingFamily, orphaned continuation, and RFC 6716 cap
    let renamedUrl = tmpDir.appendingPathComponent("whatsapp-voice-note.tmp")
    try writeOggOpusFile(to: renamedUrl, channels: 1, packets: shortPackets, framesPerPacket: 960)
    assertTrue(OggOpusDecoder.isOggOpusFile(at: renamedUrl), "detects Ogg-Opus by magic bytes even as .tmp")

    let vorbisUrl = tmpDir.appendingPathComponent("fake.ogg")
    try Data(makeOggPage(packets: [Array("\u{01}vorbis".utf8)], headerType: 0x02, granule: 0, serial: 1, sequence: 0)).write(to: vorbisUrl)
    assertTrue(!OggOpusDecoder.isOggOpusFile(at: vorbisUrl), "rejects non-Opus Ogg-Vorbis header")
    assertEqual(OggOpusDecoder.inspectContainer(at: vorbisUrl), .nonOpusOgg, "inspectContainer classifies Vorbis as nonOpusOgg")
    assertEqual(OggOpusDecoder.inspectContainer(at: renamedUrl), .oggOpus, "inspectContainer classifies Opus as oggOpus")

    // Malformed multi-page OpusTags missing continuation bit on page 2 fails fast
    var brokenTagsBytes: [UInt8] = []
    brokenTagsBytes.append(contentsOf: makeOggPage(packets: [makeOpusHead(channels: 1)], headerType: 0x02, granule: 0, serial: 88, sequence: 0))
    let tagsHead = Array("OpusTags".utf8) + [UInt8](repeating: 0x41, count: 247)
    brokenTagsBytes.append(contentsOf: buildOggPage(segments: [255], body: tagsHead, headerType: 0x00, granule: UInt64.max, serial: 88, sequence: 1))
    brokenTagsBytes.append(contentsOf: makeOggPage(packets: shortPackets, headerType: 0x04, granule: UInt64(shortPackets.count) * 960, serial: 88, sequence: 2))
    let brokenTagsUrl = tmpDir.appendingPathComponent("broken-tags.opus")
    try Data(brokenTagsBytes).write(to: brokenTagsUrl)
    var threwBrokenTags = false
    do {
      _ = try decodeSamples(at: brokenTagsUrl)
    } catch OggOpusDecoderError.invalidStream {
      threwBrokenTags = true
    }
    assertTrue(threwBrokenTags, "rejects multi-page OpusTags missing continuation flag")

    let nonBosUrl = tmpDir.appendingPathComponent("non-bos.opus")
    try Data(makeOggPage(packets: [makeOpusHead(channels: 1)], headerType: 0x00, granule: 0, serial: 1, sequence: 0)).write(to: nonBosUrl)
    assertTrue(!OggOpusDecoder.isOggOpusFile(at: nonBosUrl), "rejects page 0 without BOS flag")

    var badCrcBytes = link1
    badCrcBytes[22] ^= 0xFF
    let badCrcUrl = tmpDir.appendingPathComponent("bad-crc.opus")
    try Data(badCrcBytes).write(to: badCrcUrl)
    var threwCrc = false
    do {
      _ = try decodeSamples(at: badCrcUrl)
    } catch OggOpusDecoderError.invalidStream {
      threwCrc = true
    }
    assertTrue(threwCrc, "rejects Ogg page with invalid CRC-32")

    var threwUnsupportedChannels = false
    do {
      _ = try OggOpusDecoder.parseOpusHead(makeOpusHead(channels: 6))
    } catch OggOpusDecoderError.unsupportedChannels(6) {
      threwUnsupportedChannels = true
    }
    assertTrue(threwUnsupportedChannels, "rejects 6-channel OpusHead cleanly")

    var threwMappingFamily = false
    do {
      _ = try OggOpusDecoder.parseOpusHead(makeOpusHead(channels: 2, mappingFamily: 1))
    } catch OggOpusDecoderError.invalidStream {
      threwMappingFamily = true
    }
    assertTrue(threwMappingFamily, "rejects non-zero channelMappingFamily cleanly")

    // RFC 6716 §3.2.5: 60ms config (config=3 -> 2880 samples) * M=63 exceeds 120ms (5760) max -> must return 0
    assertEqual(OggOpusDecoder.packetFramesAt48k([UInt8((3 << 3) | 0x03), 63]), 0, "rejects >120ms TOC code-3 packet")
    // Valid 60ms * 2 = 120ms (5760 samples)
    assertEqual(OggOpusDecoder.packetFramesAt48k([UInt8((3 << 3) | 0x01)]), 5760, "accepts 120ms TOC code-1 packet")

    // Orphaned continuation page before valid audio packet is dropped rather than fed to CoreAudio
    var orphanContBytes: [UInt8] = []
    orphanContBytes.append(contentsOf: makeOggPage(packets: [makeOpusHead(channels: 1)], headerType: 0x02, granule: 0, serial: 55, sequence: 0))
    orphanContBytes.append(contentsOf: makeOggPage(packets: [makeOpusTags()], headerType: 0x00, granule: 0, serial: 55, sequence: 1))
    orphanContBytes.append(contentsOf: makeOggPage(packets: [[0xDE, 0xAD, 0xBE, 0xEF]] + shortPackets, headerType: 0x05, granule: UInt64(shortPackets.count) * 960, serial: 55, sequence: 2))
    let orphanContUrl = tmpDir.appendingPathComponent("orphan-cont.opus")
    try Data(orphanContBytes).write(to: orphanContUrl)
    let orphanSamples = try decodeSamples(at: orphanContUrl)
    assertTrue(orphanSamples.count >= 6_000, "drops orphaned continuation tail and decodes subsequent valid packets (got \(orphanSamples.count))")
    print("PASS: magic-byte, CRC-32, channel/mappingFamily, RFC 6716 cap & orphaned continuation guards")
  }
}
