import AVFoundation
import AudioToolbox
import Foundation

enum OggOpusDecoderError: LocalizedError {
  case invalidStream(String)
  case unsupportedChannels(Int)
  case decoderInitFailed(OSStatus)
  case decodeFailed(OSStatus)

  var errorDescription: String? {
    switch self {
    case .invalidStream(let reason):
      return "Invalid Ogg-Opus stream: \(reason)"
    case .unsupportedChannels(let count):
      return "Unsupported Opus channel count: \(count)"
    case .decoderInitFailed(let status):
      return "Failed to initialize Opus decoder (OSStatus \(status))"
    case .decodeFailed(let status):
      return "Failed to decode Opus audio (OSStatus \(status))"
    }
  }
}

/// Streams Ogg-Opus files (such as WhatsApp `.opus` voice notes) to 16 kHz mono Float32 PCM
/// using Apple's built-in AudioToolbox `kAudioFormatOpus` decoder — zero third-party codecs.
enum OggOpusDecoder {
  private static let opusSampleRate: Double = 48_000
  private static let maxOpusPacketFrames = 5_760 // RFC 6716 §3.2.5: 120 ms at 48 kHz
  private static let oggMagic: [UInt8] = [0x4F, 0x67, 0x67, 0x53] // "OggS"
  private static let opusHeadMagic: [UInt8] = Array("OpusHead".utf8)
  private static let opusTagsMagic: [UInt8] = Array("OpusTags".utf8)
  private static let decodeChunkFrames: UInt32 = 4096

  // Ogg CRC-32: poly 0x04c11db7, no input/output reflection, zero init/xor (RFC 3533 §6).
  private static let oggCrcTable: [UInt32] = {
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

  /// Computes RFC 3533 Ogg CRC-32 over a full page byte buffer (with CRC field bytes 22..25 zeroed).
  static func oggCrc32(_ bytes: [UInt8]) -> UInt32 {
    var crc: UInt32 = 0
    for byte in bytes {
      crc = (crc << 8) ^ oggCrcTable[Int(((crc >> 24) & 0xff) ^ UInt32(byte))]
    }
    return crc
  }

  /// Verifies an Ogg page's CRC-32 in-place inside `buffer[start..<(start + length)]` without copying.
  fileprivate static func verifyOggPageCrc(in buffer: [UInt8], start: Int, length: Int) -> Bool {
    guard length >= 27 else { return false }
    let expected =
      UInt32(buffer[start + 22])
      | (UInt32(buffer[start + 23]) << 8)
      | (UInt32(buffer[start + 24]) << 16)
      | (UInt32(buffer[start + 25]) << 24)
    var crc: UInt32 = 0
    for i in 0..<length {
      let byte: UInt8 = (i >= 22 && i < 26) ? 0 : buffer[start + i]
      crc = (crc << 8) ^ oggCrcTable[Int(((crc >> 24) & 0xff) ^ UInt32(byte))]
    }
    return crc == expected
  }

  enum OggContainerKind {
    case oggOpus
    case nonOpusOgg
    case other
  }

  /// Fast O(1) magic-byte check distinguishing Ogg-Opus, non-Opus Ogg (e.g. Vorbis/FLAC), and other containers.
  static func inspectContainer(at url: URL) -> OggContainerKind {
    guard let handle = try? FileHandle(forReadingFrom: url) else {
      return .other
    }
    defer { try? handle.close() }
    guard let headerData = try? handle.read(upToCount: 512), headerData.count >= 28 else {
      return .other
    }
    let bytes = [UInt8](headerData)
    guard bytes.starts(with: oggMagic) else {
      return .other
    }
    let segmentCount = Int(bytes[26])
    let payloadStart = 27 + segmentCount
    if bytes[4] == 0, (bytes[5] & 0x02) != 0, segmentCount >= 1,
      payloadStart + opusHeadMagic.count <= bytes.count,
      bytes[payloadStart..<(payloadStart + opusHeadMagic.count)].elementsEqual(opusHeadMagic)
    {
      return .oggOpus
    }
    return .nonOpusOgg
  }

  /// Fast O(1) magic-byte check: Ogg v0 BOS page with OpusHead identification packet on page 0.
  static func isOggOpusFile(at url: URL) -> Bool {
    inspectContainer(at: url) == .oggOpus
  }

  /// Decodes an Ogg-Opus file (including chained logical streams) into mono Float32 PCM buffers
  /// at `targetSampleRate` in constant memory.
  static func decodeToMonoFloat(
    inputUrl: URL,
    targetSampleRate: Double,
    onOutput: (AVAudioPCMBuffer) throws -> Void
  ) throws {
    guard targetSampleRate.isFinite, targetSampleRate > 0 else {
      throw OggOpusDecoderError.invalidStream("invalid target sample rate")
    }
    guard
      let monoOutputFormat = AVAudioFormat(
        commonFormat: .pcmFormatFloat32,
        sampleRate: targetSampleRate,
        channels: 1,
        interleaved: false
      )
    else {
      throw OggOpusDecoderError.invalidStream("could not create mono Float32 output format")
    }

    let stream = try OggPacketStream(url: inputUrl)
    defer { stream.close() }

    repeat {
      try decodeLogicalLink(
        stream: stream,
        targetSampleRate: targetSampleRate,
        monoOutputFormat: monoOutputFormat,
        onOutput: onOutput
      )
    } while try stream.advanceToNextChainedStream()
  }

  private static func decodeLogicalLink(
    stream: OggPacketStream,
    targetSampleRate: Double,
    monoOutputFormat: AVAudioFormat,
    onOutput: (AVAudioPCMBuffer) throws -> Void
  ) throws {
    guard let headPacket = try stream.nextPacket() else {
      throw OggOpusDecoderError.invalidStream("missing OpusHead packet")
    }
    let header = try parseOpusHead(headPacket)

    // Verify and stream-skip OpusTags so embedded cover art (>1 MB) stays O(1) in RAM.
    try stream.skipOpusTagsPacket(expectedMagic: opusTagsMagic)

    var srcDesc = AudioStreamBasicDescription(
      mSampleRate: opusSampleRate,
      mFormatID: kAudioFormatOpus,
      mFormatFlags: 0,
      mBytesPerPacket: 0,
      mFramesPerPacket: 0, // Variable Opus packet durations (2.5ms–60ms) supplied per packet
      mBytesPerFrame: 0,
      mChannelsPerFrame: UInt32(header.channelCount),
      mBitsPerChannel: 0,
      mReserved: 0
    )
    let dstBytesPerFrame = UInt32(MemoryLayout<Float>.size * header.channelCount)
    var dstDesc = AudioStreamBasicDescription(
      mSampleRate: targetSampleRate,
      mFormatID: kAudioFormatLinearPCM,
      mFormatFlags: kAudioFormatFlagIsFloat | kAudioFormatFlagIsPacked,
      mBytesPerPacket: dstBytesPerFrame,
      mFramesPerPacket: 1,
      mBytesPerFrame: dstBytesPerFrame,
      mChannelsPerFrame: UInt32(header.channelCount),
      mBitsPerChannel: 32,
      mReserved: 0
    )

    // Keep context alive until after AudioConverterDispose runs (LIFO defer order).
    let context = DecoderContext(stream: stream, channelCount: UInt32(header.channelCount))
    let contextPtr = Unmanaged.passRetained(context).toOpaque()
    defer { Unmanaged<DecoderContext>.fromOpaque(contextPtr).release() }

    var converterRef: AudioConverterRef?
    let initStatus = AudioConverterNew(&srcDesc, &dstDesc, &converterRef)
    guard initStatus == noErr, let converter = converterRef else {
      throw OggOpusDecoderError.decoderInitFailed(initStatus)
    }
    defer { AudioConverterDispose(converter) }

    let resampleScale = targetSampleRate / opusSampleRate
    var preSkipRemaining = Int(round(Double(header.preSkip) * resampleScale))
    var emittedFrames: Int64 = 0
    var interleavedOut = [Float](repeating: 0, count: Int(decodeChunkFrames) * header.channelCount)

    while true {
      var shouldStop = false
      try autoreleasepool {
        var ioFrames = decodeChunkFrames
        let status: OSStatus = interleavedOut.withUnsafeMutableBytes { rawBuffer in
          var bufferList = AudioBufferList(
            mNumberBuffers: 1,
            mBuffers: AudioBuffer(
              mNumberChannels: UInt32(header.channelCount),
              mDataByteSize: UInt32(rawBuffer.count),
              mData: rawBuffer.baseAddress
            )
          )
          return AudioConverterFillComplexBuffer(
            converter,
            opusInputDataProc,
            contextPtr,
            &ioFrames,
            &bufferList,
            nil
          )
        }

        if let readError = context.streamError {
          throw readError
        }

        let produced = Int(ioFrames)
        if produced > 0 {
          let skip = min(preSkipRemaining, produced)
          preSkipRemaining -= skip
          var keepCount = produced - skip

          // Trim trailing Opus end-padding only when an actual EOS page carried a valid granule.
          if stream.reachedEos, let finalGranule = stream.eosGranule {
            if finalGranule <= UInt64(header.preSkip) {
              keepCount = 0
            } else {
              let scaledExpected = round(Double(finalGranule - UInt64(header.preSkip)) * resampleScale)
              if scaledExpected.isFinite && scaledExpected < Double(Int64.max) {
                let expectedTotalFrames = Int64(scaledExpected)
                let remainingAllowed = max(0, expectedTotalFrames - emittedFrames)
                keepCount = min(keepCount, Int(min(Int64(keepCount), remainingAllowed)))
              }
            }
          }

          if keepCount > 0 {
            guard
              let monoBuffer = AVAudioPCMBuffer(
                pcmFormat: monoOutputFormat,
                frameCapacity: AVAudioFrameCount(keepCount)
              ),
              let dst = monoBuffer.floatChannelData?[0]
            else {
              throw OggOpusDecoderError.invalidStream("could not allocate output PCM buffer")
            }

            let gain = header.gainScale
            if header.channelCount == 1 {
              if gain == 1.0 {
                for i in 0..<keepCount {
                  dst[i] = interleavedOut[skip + i]
                }
              } else {
                for i in 0..<keepCount {
                  dst[i] = interleavedOut[skip + i] * gain
                }
              }
            } else {
              let stereoGain = 0.5 * gain
              for i in 0..<keepCount {
                let base = (skip + i) * 2
                dst[i] = (interleavedOut[base] + interleavedOut[base + 1]) * stereoGain
              }
            }

            monoBuffer.frameLength = AVAudioFrameCount(keepCount)
            try onOutput(monoBuffer)
            emittedFrames += Int64(keepCount)
          }
        }

        if status != noErr {
          if status == kAudioConverterErr_InvalidInputSize && context.inputExhausted {
            shouldStop = true
          } else {
            throw OggOpusDecoderError.decodeFailed(status)
          }
        } else if produced == 0 {
          shouldStop = true
        }
      }

      if shouldStop {
        break
      }
    }
  }

  /// Parses an RFC 7845 OpusHead identification packet.
  static func parseOpusHead(_ packet: [UInt8]) throws -> OpusHead {
    guard packet.count >= 19, packet.starts(with: opusHeadMagic) else {
      throw OggOpusDecoderError.invalidStream("malformed OpusHead header")
    }
    let version = packet[8]
    guard (version & 0xF0) == 0 else {
      throw OggOpusDecoderError.invalidStream("unsupported OpusHead version \(version)")
    }
    let channelCount = Int(packet[9])
    guard channelCount == 1 || channelCount == 2 else {
      throw OggOpusDecoderError.unsupportedChannels(channelCount)
    }
    // Apple's kAudioFormatOpus decoder handles single-stream RTP mapping (family 0) only.
    let mappingFamily = packet[18]
    guard mappingFamily == 0 else {
      throw OggOpusDecoderError.invalidStream("unsupported Opus channel mapping family \(mappingFamily)")
    }
    let preSkip = UInt16(packet[10]) | (UInt16(packet[11]) << 8)
    let rawGain = Int16(bitPattern: UInt16(packet[16]) | (UInt16(packet[17]) << 8))
    let gainScale: Float =
      rawGain == 0 ? 1.0 : Float(pow(10.0, Double(rawGain) / (20.0 * 256.0)))
    return OpusHead(channelCount: channelCount, preSkip: preSkip, gainScale: gainScale)
  }

  /// Computes the exact number of 48 kHz samples encoded in an RFC 6716 Opus packet from its TOC byte.
  static func packetFramesAt48k(_ packet: [UInt8]) -> UInt32 {
    guard let toc = packet.first else { return 0 }
    let config = Int(toc >> 3)
    let frameSamples: Int
    if config < 12 {
      // SILK-only: 10, 20, 40, 60 ms
      switch config % 4 {
      case 0: frameSamples = 480
      case 1: frameSamples = 960
      case 2: frameSamples = 1920
      default: frameSamples = 2880
      }
    } else if config < 16 {
      // Hybrid: 10, 20 ms
      frameSamples = (config % 2 == 0) ? 480 : 960
    } else {
      // CELT-only: 2.5, 5, 10, 20 ms
      switch config % 4 {
      case 0: frameSamples = 120
      case 1: frameSamples = 240
      case 2: frameSamples = 480
      default: frameSamples = 960
      }
    }

    let code = toc & 0x03
    let frameCount: Int
    switch code {
    case 0:
      frameCount = 1
    case 1, 2:
      frameCount = 2
    default:
      guard packet.count >= 2 else { return 0 }
      frameCount = Int(packet[1] & 0x3F)
    }
    let totalFrames = frameSamples * frameCount
    guard totalFrames > 0 && totalFrames <= maxOpusPacketFrames else {
      return 0
    }
    return UInt32(totalFrames)
  }

  struct OpusHead {
    let channelCount: Int
    let preSkip: UInt16
    let gainScale: Float
  }

  /// Owns persistent heap buffers handed to CoreAudio's `AudioConverterComplexInputDataProc`
  /// so pointers remain valid after the callback returns until the next invocation or deinit.
  private final class DecoderContext {
    let stream: OggPacketStream
    let channelCount: UInt32
    let packetDescPtr: UnsafeMutablePointer<AudioStreamPacketDescription>
    private var packetDataPtr: UnsafeMutableRawPointer?
    private var packetDataCapacity = 0
    var inputExhausted = false
    var streamError: Error?

    init(stream: OggPacketStream, channelCount: UInt32) {
      self.stream = stream
      self.channelCount = channelCount
      self.packetDescPtr = UnsafeMutablePointer<AudioStreamPacketDescription>.allocate(capacity: 1)
      self.packetDescPtr.initialize(to: AudioStreamPacketDescription())
    }

    deinit {
      packetDescPtr.deinitialize(count: 1)
      packetDescPtr.deallocate()
      packetDataPtr?.deallocate()
    }

    func stagePacket(_ packet: [UInt8], frames: UInt32) -> UnsafeMutableRawPointer {
      let byteCount = packet.count
      if byteCount > packetDataCapacity {
        packetDataPtr?.deallocate()
        let nextCapacity = max(byteCount, 4096)
        packetDataPtr = UnsafeMutableRawPointer.allocate(byteCount: nextCapacity, alignment: 1)
        packetDataCapacity = nextCapacity
      }
      let dst = packetDataPtr!
      packet.withUnsafeBytes { src in
        if let base = src.baseAddress {
          dst.copyMemory(from: base, byteCount: byteCount)
        }
      }
      packetDescPtr.pointee = AudioStreamPacketDescription(
        mStartOffset: 0,
        mVariableFramesInPacket: frames,
        mDataByteSize: UInt32(byteCount)
      )
      return dst
    }
  }

  private static let opusInputDataProc: AudioConverterComplexInputDataProc = {
    _, ioNumberDataPackets, ioData, outDataPacketDescription, inUserData in
    guard let inUserData else {
      ioNumberDataPackets.pointee = 0
      return noErr
    }
    let context = Unmanaged<DecoderContext>.fromOpaque(inUserData).takeUnretainedValue()
    if context.streamError != nil {
      ioNumberDataPackets.pointee = 0
      return noErr
    }
    do {
      while let packet = try context.stream.nextPacket() {
        let frames = OggOpusDecoder.packetFramesAt48k(packet)
        if frames == 0 || packet.isEmpty {
          continue
        }
        let dataPtr = context.stagePacket(packet, frames: frames)
        if let outDataPacketDescription {
          outDataPacketDescription.pointee = context.packetDescPtr
        }
        ioData.pointee.mBuffers.mData = dataPtr
        ioData.pointee.mBuffers.mDataByteSize = UInt32(packet.count)
        ioData.pointee.mBuffers.mNumberChannels = context.channelCount
        ioNumberDataPackets.pointee = 1
        return noErr
      }
      context.inputExhausted = true
      ioNumberDataPackets.pointee = 0
      return noErr
    } catch {
      context.streamError = error
      ioNumberDataPackets.pointee = 0
      return noErr
    }
  }
}

/// Incremental RFC 3533 Ogg packet demuxer reading pages in fixed-size chunks from disk.
private final class OggPacketStream {
  private static let readChunkSize = 65_536
  private static let compactThreshold = 32_768
  private static let maxPacketSize = 1_048_576 // 1 MB safety cap for OpusHead / audio packets

  private let handle: FileHandle
  private var buffer: [UInt8] = []
  private var bufferOffset = 0
  private var fileEof = false

  private var targetSerialNumber: UInt32?
  private var seenNonBosPage = false
  private var pendingPackets: [[UInt8]] = []
  private var pendingIndex = 0
  private var partialPacket: [UInt8] = []
  private var discardingOrphanedContinuation = false

  // Active while streaming through OpusTags so arbitrarily large cover-art tags stay O(1) in RAM.
  private var skippingPacket = false
  private var skippedPacketPrefix: [UInt8] = []
  private var skippedPacketCompleted = false

  private var hasNextChainedStream = false
  private(set) var eosGranule: UInt64?
  private(set) var reachedEos = false

  init(url: URL) throws {
    self.handle = try FileHandle(forReadingFrom: url)
  }

  func close() {
    try? handle.close()
  }

  /// Verifies the next packet starts with `expectedMagic` (e.g., `OpusTags`) and discards its body
  /// incrementally without buffering large metadata blocks in memory.
  func skipOpusTagsPacket(expectedMagic: [UInt8]) throws {
    if pendingIndex < pendingPackets.count {
      let packet = pendingPackets[pendingIndex]
      pendingIndex += 1
      if pendingIndex == pendingPackets.count {
        pendingPackets.removeAll(keepingCapacity: true)
        pendingIndex = 0
      }
      guard packet.starts(with: expectedMagic) else {
        throw OggOpusDecoderError.invalidStream("missing OpusTags packet")
      }
      return
    }

    skippingPacket = true
    skippedPacketPrefix = []
    skippedPacketCompleted = false
    defer {
      skippingPacket = false
      skippedPacketPrefix = []
      skippedPacketCompleted = false
    }

    while !skippedPacketCompleted {
      if reachedEos {
        throw OggOpusDecoderError.invalidStream("missing OpusTags packet")
      }
      guard try readNextPage() else {
        reachedEos = true
        throw OggOpusDecoderError.invalidStream("missing OpusTags packet")
      }
    }
    guard skippedPacketPrefix.starts(with: expectedMagic) else {
      throw OggOpusDecoderError.invalidStream("missing OpusTags packet")
    }
  }

  /// Advances to a subsequent chained logical Ogg stream if one begins after EOS,
  /// skipping any trailing non-BOS pages from sibling streams in a multiplexed link.
  func advanceToNextChainedStream() throws -> Bool {
    if !hasNextChainedStream {
      while true {
        guard try ensureBytes(27) else {
          return false
        }
        guard
          buffer[bufferOffset] == 0x4F,
          buffer[bufferOffset + 1] == 0x67,
          buffer[bufferOffset + 2] == 0x67,
          buffer[bufferOffset + 3] == 0x53,
          buffer[bufferOffset + 4] == 0
        else {
          return false
        }
        let headerType = buffer[bufferOffset + 5]
        if (headerType & 0x02) != 0 {
          break
        }
        let serialNumber = readUInt32LE(at: bufferOffset + 14)
        guard serialNumber != targetSerialNumber else {
          return false
        }
        let segmentCount = Int(buffer[bufferOffset + 26])
        let headerLength = 27 + segmentCount
        guard try ensureBytes(headerLength) else {
          return false
        }
        var bodyLength = 0
        for i in 0..<segmentCount {
          bodyLength += Int(buffer[bufferOffset + 27 + i])
        }
        let pageLength = headerLength + bodyLength
        guard try ensureBytes(pageLength),
          OggOpusDecoder.verifyOggPageCrc(in: buffer, start: bufferOffset, length: pageLength)
        else {
          return false
        }
        bufferOffset += pageLength
      }
    }

    targetSerialNumber = nil
    seenNonBosPage = false
    pendingPackets.removeAll(keepingCapacity: true)
    pendingIndex = 0
    partialPacket.removeAll(keepingCapacity: true)
    discardingOrphanedContinuation = false
    hasNextChainedStream = false
    eosGranule = nil
    reachedEos = false
    return true
  }

  func nextPacket() throws -> [UInt8]? {
    while true {
      if pendingIndex < pendingPackets.count {
        let packet = pendingPackets[pendingIndex]
        pendingIndex += 1
        if pendingIndex == pendingPackets.count {
          pendingPackets.removeAll(keepingCapacity: true)
          pendingIndex = 0
        }
        return packet
      }
      if reachedEos {
        return nil
      }
      guard try readNextPage() else {
        reachedEos = true
        return nil
      }
    }
  }

  private func availableBytes() -> Int {
    buffer.count - bufferOffset
  }

  private func ensureBytes(_ count: Int) throws -> Bool {
    while availableBytes() < count && !fileEof {
      if bufferOffset >= Self.compactThreshold {
        buffer.removeFirst(bufferOffset)
        bufferOffset = 0
      }
      guard let chunk = try handle.read(upToCount: Self.readChunkSize), !chunk.isEmpty else {
        fileEof = true
        break
      }
      buffer.append(contentsOf: chunk)
    }
    return availableBytes() >= count
  }

  private func readNextPage() throws -> Bool {
    guard try ensureBytes(27) else {
      return false
    }

    guard
      buffer[bufferOffset] == 0x4F,
      buffer[bufferOffset + 1] == 0x67,
      buffer[bufferOffset + 2] == 0x67,
      buffer[bufferOffset + 3] == 0x53
    else {
      throw OggOpusDecoderError.invalidStream("invalid OggS page capture pattern")
    }
    guard buffer[bufferOffset + 4] == 0 else {
      throw OggOpusDecoderError.invalidStream("unsupported Ogg page version \(buffer[bufferOffset + 4])")
    }

    let headerType = buffer[bufferOffset + 5]
    let granule = readUInt64LE(at: bufferOffset + 6)
    let serialNumber = readUInt32LE(at: bufferOffset + 14)
    let segmentCount = Int(buffer[bufferOffset + 26])

    let headerLength = 27 + segmentCount
    guard try ensureBytes(headerLength) else {
      throw OggOpusDecoderError.invalidStream("truncated Ogg page segment table")
    }

    var bodyLength = 0
    for i in 0..<segmentCount {
      bodyLength += Int(buffer[bufferOffset + 27 + i])
    }

    let pageLength = headerLength + bodyLength
    guard try ensureBytes(pageLength) else {
      throw OggOpusDecoderError.invalidStream("truncated Ogg page body")
    }

    guard OggOpusDecoder.verifyOggPageCrc(in: buffer, start: bufferOffset, length: pageLength) else {
      throw OggOpusDecoderError.invalidStream("Ogg page CRC mismatch")
    }

    let isContinuation = (headerType & 0x01) != 0
    let isBos = (headerType & 0x02) != 0
    let isEos = (headerType & 0x04) != 0

    if !isBos {
      seenNonBosPage = true
    }

    if targetSerialNumber == nil {
      targetSerialNumber = serialNumber
    } else if isBos {
      if !seenNonBosPage && serialNumber != targetSerialNumber {
        // Sibling logical stream BOS page in a multiplexed Ogg container; skip it.
        bufferOffset += pageLength
        return true
      }
      if seenNonBosPage {
        // Chained logical stream boundary (even if serialNumber is reused) — leave buffered for advanceToNextChainedStream().
        hasNextChainedStream = true
        reachedEos = true
        return false
      }
    }

    if serialNumber == targetSerialNumber {
      if !isContinuation {
        if skippingPacket && !skippedPacketPrefix.isEmpty && !skippedPacketCompleted {
          throw OggOpusDecoderError.invalidStream("truncated OpusTags packet")
        }
        if !partialPacket.isEmpty {
          partialPacket.removeAll(keepingCapacity: true)
        }
        discardingOrphanedContinuation = false
      } else if partialPacket.isEmpty && !skippingPacket {
        // Continuation flag without an in-progress packet: drop the orphaned tail per RFC 3533.
        discardingOrphanedContinuation = true
      }

      var dataCursor = bufferOffset + headerLength
      for i in 0..<segmentCount {
        let lace = Int(buffer[bufferOffset + 27 + i])

        if discardingOrphanedContinuation {
          dataCursor += lace
          if lace < 255 {
            discardingOrphanedContinuation = false
          }
          continue
        }

        if skippingPacket && !skippedPacketCompleted {
          if lace > 0 {
            let need = max(0, 8 - skippedPacketPrefix.count)
            if need > 0 {
              let take = min(need, lace)
              skippedPacketPrefix.append(contentsOf: buffer[dataCursor..<(dataCursor + take)])
            }
            dataCursor += lace
          }
          if lace < 255 {
            skippedPacketCompleted = true
          }
          continue
        }

        if lace > 0 {
          if partialPacket.count + lace > Self.maxPacketSize {
            throw OggOpusDecoderError.invalidStream("Ogg packet exceeds maximum allowed size")
          }
          partialPacket.append(contentsOf: buffer[dataCursor..<(dataCursor + lace)])
          dataCursor += lace
        }
        if lace < 255 {
          pendingPackets.append(partialPacket)
          partialPacket = []
        }
      }

      if isEos {
        if granule != UInt64.max && granule <= UInt64(Int64.max) {
          eosGranule = granule
        } else {
          eosGranule = nil
        }
        reachedEos = true
      }
    }

    bufferOffset += pageLength
    return true
  }

  private func readUInt32LE(at offset: Int) -> UInt32 {
    UInt32(buffer[offset])
      | (UInt32(buffer[offset + 1]) << 8)
      | (UInt32(buffer[offset + 2]) << 16)
      | (UInt32(buffer[offset + 3]) << 24)
  }

  private func readUInt64LE(at offset: Int) -> UInt64 {
    var value: UInt64 = 0
    for i in 0..<8 {
      value |= UInt64(buffer[offset + i]) << (8 * i)
    }
    return value
  }
}
