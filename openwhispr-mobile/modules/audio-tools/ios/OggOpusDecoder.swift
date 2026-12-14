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
  private static let oggMagic: [UInt8] = [0x4F, 0x67, 0x67, 0x53] // "OggS"
  private static let opusHeadMagic: [UInt8] = Array("OpusHead".utf8)
  private static let opusTagsMagic: [UInt8] = Array("OpusTags".utf8)
  private static let decodeChunkFrames: UInt32 = 4096

  /// Fast O(1) magic-byte check: Ogg capture pattern + OpusHead identification packet on page 0.
  static func isOggOpusFile(at url: URL) -> Bool {
    guard let handle = try? FileHandle(forReadingFrom: url) else {
      return false
    }
    defer { try? handle.close() }
    guard let headerData = try? handle.read(upToCount: 512), headerData.count >= 35 else {
      return false
    }
    let bytes = [UInt8](headerData)
    guard bytes.starts(with: oggMagic) else {
      return false
    }
    let segmentCount = Int(bytes[26])
    let payloadStart = 27 + segmentCount
    guard payloadStart + opusHeadMagic.count <= bytes.count else {
      return false
    }
    return bytes[payloadStart..<(payloadStart + opusHeadMagic.count)].elementsEqual(opusHeadMagic)
  }

  /// Decodes an Ogg-Opus file into mono Float32 PCM buffers at `targetSampleRate` in constant memory.
  static func decodeToMonoFloat(
    inputUrl: URL,
    targetSampleRate: Double,
    onOutput: (AVAudioPCMBuffer) throws -> Void
  ) throws {
    let stream = try OggPacketStream(url: inputUrl)
    defer { stream.close() }

    guard let headPacket = try stream.nextPacket() else {
      throw OggOpusDecoderError.invalidStream("missing OpusHead packet")
    }
    let header = try parseOpusHead(headPacket)

    guard let tagsPacket = try stream.nextPacket(), tagsPacket.starts(with: opusTagsMagic) else {
      throw OggOpusDecoderError.invalidStream("missing OpusTags packet")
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

    var converterRef: AudioConverterRef?
    let initStatus = AudioConverterNew(&srcDesc, &dstDesc, &converterRef)
    guard initStatus == noErr, let converter = converterRef else {
      throw OggOpusDecoderError.decoderInitFailed(initStatus)
    }
    defer { AudioConverterDispose(converter) }

    let context = DecoderContext(stream: stream, channelCount: UInt32(header.channelCount))
    let contextPtr = Unmanaged.passRetained(context).toOpaque()
    defer { Unmanaged<DecoderContext>.fromOpaque(contextPtr).release() }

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
        if status != noErr && status != kAudioConverterErr_InvalidInputSize && ioFrames == 0 {
          throw OggOpusDecoderError.decodeFailed(status)
        }

        let produced = Int(ioFrames)
        if produced > 0 {
          let skip = min(preSkipRemaining, produced)
          preSkipRemaining -= skip
          var keepCount = produced - skip

          // When the Ogg EOS granule position is known, trim trailing Opus end-padding.
          if stream.reachedEos, let finalGranule = stream.lastValidGranule,
            finalGranule >= UInt64(header.preSkip)
          {
            let expectedTotalFrames = Int64(
              round(Double(finalGranule - UInt64(header.preSkip)) * resampleScale)
            )
            let remainingAllowed = max(0, expectedTotalFrames - emittedFrames)
            keepCount = min(keepCount, Int(min(Int64(keepCount), remainingAllowed)))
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

        if status != noErr && ioFrames == 0 {
          throw OggOpusDecoderError.decodeFailed(status)
        }
        if produced == 0 {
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
    return UInt32(frameSamples * frameCount)
  }

  struct OpusHead {
    let channelCount: Int
    let preSkip: UInt16
    let gainScale: Float
  }

  private final class DecoderContext {
    let stream: OggPacketStream
    let channelCount: UInt32
    var currentPacket: [UInt8] = []
    var packetDesc = AudioStreamPacketDescription()
    var streamError: Error?

    init(stream: OggPacketStream, channelCount: UInt32) {
      self.stream = stream
      self.channelCount = channelCount
    }
  }

  private static let opusInputDataProc: AudioConverterComplexInputDataProc = {
    _, ioNumberDataPackets, ioData, outDataPacketDescription, inUserData in
    guard let inUserData else {
      ioNumberDataPackets.pointee = 0
      return noErr
    }
    let context = Unmanaged<DecoderContext>.fromOpaque(inUserData).takeUnretainedValue()
    do {
      while let packet = try context.stream.nextPacket() {
        let frames = OggOpusDecoder.packetFramesAt48k(packet)
        if frames == 0 || packet.isEmpty {
          continue
        }
        context.currentPacket = packet
        context.packetDesc = AudioStreamPacketDescription(
          mStartOffset: 0,
          mVariableFramesInPacket: frames,
          mDataByteSize: UInt32(packet.count)
        )
        if let outDataPacketDescription {
          withUnsafeMutablePointer(to: &context.packetDesc) { ptr in
            outDataPacketDescription.pointee = ptr
          }
        }
        context.currentPacket.withUnsafeMutableBytes { raw in
          ioData.pointee.mBuffers.mData = raw.baseAddress
          ioData.pointee.mBuffers.mDataByteSize = UInt32(raw.count)
          ioData.pointee.mBuffers.mNumberChannels = context.channelCount
        }
        ioNumberDataPackets.pointee = 1
        return noErr
      }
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
  private static let maxPacketSize = 1_048_576 // 1 MB safety cap against malformed lacing

  private let handle: FileHandle
  private var buffer: [UInt8] = []
  private var bufferOffset = 0
  private var fileEof = false

  private var targetSerialNumber: UInt32?
  private var pendingPackets: [[UInt8]] = []
  private var pendingIndex = 0
  private var partialPacket: [UInt8] = []

  private(set) var lastValidGranule: UInt64?
  private(set) var reachedEos = false

  init(url: URL) throws {
    self.handle = try FileHandle(forReadingFrom: url)
  }

  func close() {
    try? handle.close()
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

    let isContinuation = (headerType & 0x01) != 0
    let isBos = (headerType & 0x02) != 0
    let isEos = (headerType & 0x04) != 0

    if targetSerialNumber == nil {
      targetSerialNumber = serialNumber
    } else if isBos && serialNumber != targetSerialNumber {
      // Stop at a chained logical stream boundary rather than mixing streams.
      bufferOffset += pageLength
      reachedEos = true
      return false
    }

    if serialNumber == targetSerialNumber {
      if granule != UInt64.max && granule > 0 {
        lastValidGranule = granule
      }
      if !isContinuation && !partialPacket.isEmpty {
        partialPacket.removeAll(keepingCapacity: true)
      }

      var dataCursor = bufferOffset + headerLength
      for i in 0..<segmentCount {
        let lace = Int(buffer[bufferOffset + 27 + i])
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
