import AVFoundation
import ExpoModulesCore
import Foundation

private enum AudioToolsError: LocalizedError {
  case invalidUri(String)
  case missingFile(String)
  case unsupportedOggCodec
  case conversionFailed(String)

  var errorDescription: String? {
    switch self {
    case .invalidUri(let uri): return "Invalid audio uri: \(uri)"
    case .missingFile(let path): return "Audio file does not exist: \(path)"
    case .unsupportedOggCodec:
      return "Only Opus audio inside Ogg containers is supported on this device."
    case .conversionFailed(let reason): return "Audio conversion failed: \(reason)"
    }
  }
}

// whisper.rn only decodes 16kHz mono 16-bit PCM WAV, and the cloud endpoint
// caps each request well below the size of a long recording, so uploads are
// normalized to 16kHz mono WAV here before transcription (one file for local,
// segment-sized files for cloud). WAV is used for both because the cloud's audio
// format detection only recognizes a fixed set of container magic bytes (RIFF
// among them, but not the box-size-prefixed MPEG-4 'ftyp').
private enum AudioTranscoder {
  static let targetSampleRate: Double = 16000
  private static let inputFrameCapacity: AVAudioFrameCount = 4096
  private static let wavSettings: [String: Any] = [
    AVFormatIDKey: kAudioFormatLinearPCM,
    AVSampleRateKey: targetSampleRate,
    AVNumberOfChannelsKey: 1,
    AVLinearPCMBitDepthKey: 16,
    AVLinearPCMIsFloatKey: false,
    AVLinearPCMIsBigEndianKey: false,
  ]

  static func fileUrl(from uri: String) -> URL? {
    if uri.hasPrefix("file://") {
      if let parsed = URL(string: uri), parsed.isFileURL,
        FileManager.default.fileExists(atPath: parsed.path)
      {
        return parsed
      }
      // Fallback for file:// URIs carrying unencoded spaces, '#', or Unicode characters.
      var stripped = String(uri.dropFirst("file://".count))
      if stripped.lowercased().hasPrefix("localhost/") {
        stripped = String(stripped.dropFirst("localhost".count))
      }
      if !stripped.isEmpty {
        let decoded = stripped.removingPercentEncoding ?? stripped
        if FileManager.default.fileExists(atPath: decoded) {
          return URL(fileURLWithPath: decoded)
        }
        return URL(fileURLWithPath: stripped)
      }
      return URL(string: uri)
    }
    return URL(fileURLWithPath: uri)
  }

  static func transcodeToWav(inputUri: String) throws -> [String: Any] {
    let inputUrl = try resolveExistingFile(inputUri)
    let outputUrl = makeTempUrl(suffix: "transcode_\(UUID().uuidString)", fileExtension: "wav")

    // Stream 16-bit PCM directly to disk with a canonical 44-byte WAV header.
    // AVAudioFile emits a non-canonical WAV container that whisper.rn's parser rejects
    // ("Invalid WAV file"), and buffering full PCM in memory risks Jetsam OOM on long calls.
    let placeholderHeader = canonicalWavHeader(
      dataSize: 0,
      sampleRate: UInt32(targetSampleRate),
      channels: 1,
      bitsPerSample: 16
    )
    var totalFrames = 0
    var totalPcmBytes: UInt64 = 0
    var sampleScratch: [Int16] = []

    do {
      try placeholderHeader.write(to: outputUrl)
      let handle = try FileHandle(forWritingTo: outputUrl)
      defer { try? handle.close() }
      try handle.seekToEnd()

      try decodeToMonoFloat(inputUrl: inputUrl) { buffer in
        let written = try writeInt16Pcm(from: buffer, to: handle, scratch: &sampleScratch)
        totalPcmBytes += UInt64(written)
        totalFrames += Int(buffer.frameLength)
      }

      if totalPcmBytes > UInt64(UInt32.max - 36) {
        throw AudioToolsError.conversionFailed("audio exceeds maximum WAV file size")
      }

      let finalHeader = canonicalWavHeader(
        dataSize: UInt32(totalPcmBytes),
        sampleRate: UInt32(targetSampleRate),
        channels: 1,
        bitsPerSample: 16
      )
      try handle.seek(toOffset: 0)
      try handle.write(contentsOf: finalHeader)
    } catch {
      try? FileManager.default.removeItem(at: outputUrl)
      throw error
    }

    let durationMs = Int(Double(totalFrames) / targetSampleRate * 1000)
    return ["uri": outputUrl.absoluteString, "durationMs": durationMs]
  }

  // Each chunk is at most segmentSeconds long and ends in a pause where one is near (see
  // SilenceChunker), so `bounds` reports where on the recording each chunk really starts.
  static func splitToChunks(inputUri: String, segmentSeconds: Int) throws -> [String: Any] {
    guard segmentSeconds > 0 else {
      throw AudioToolsError.conversionFailed("segmentSeconds must be positive")
    }
    let inputUrl = try resolveExistingFile(inputUri)
    guard
      let chunkFormat = AVAudioFormat(
        commonFormat: .pcmFormatFloat32,
        sampleRate: targetSampleRate,
        channels: 1,
        interleaved: false
      )
    else {
      throw AudioToolsError.conversionFailed("could not create mono audio format")
    }

    let batchId = UUID().uuidString
    var chunkUris: [String] = []
    var currentFile: AVAudioFile?
    var chunker = SilenceChunker(
      maxFrames: Int(Double(segmentSeconds) * targetSampleRate),
      sampleRate: Int(targetSampleRate)
    )

    let write: (UnsafeBufferPointer<Float>) throws -> Void = { samples in
      guard let source = samples.baseAddress, !samples.isEmpty else { return }
      if currentFile == nil {
        let chunkUrl = makeTempUrl(
          suffix: "\(batchId)_chunk-\(String(format: "%03d", chunkUris.count))",
          fileExtension: "wav"
        )
        chunkUris.append(chunkUrl.absoluteString)
        currentFile = try AVAudioFile(forWriting: chunkUrl, settings: wavSettings)
      }
      guard
        let buffer = AVAudioPCMBuffer(
          pcmFormat: chunkFormat,
          frameCapacity: AVAudioFrameCount(samples.count)
        ),
        let destination = buffer.floatChannelData?[0]
      else {
        throw AudioToolsError.conversionFailed("could not allocate chunk buffer")
      }
      destination.update(from: source, count: samples.count)
      buffer.frameLength = AVAudioFrameCount(samples.count)
      try currentFile?.write(from: buffer)
    }

    do {
      try decodeToMonoFloat(inputUrl: inputUrl) { buffer in
        guard let channel = buffer.floatChannelData?[0] else {
          throw AudioToolsError.conversionFailed("missing float channel data")
        }
        try chunker.append(
          UnsafeBufferPointer(start: channel, count: Int(buffer.frameLength)),
          write: write,
          // Releasing the file finalizes the chunk before it is uploaded.
          endChunk: { currentFile = nil }
        )
      }
      try chunker.finish(write: write)
      currentFile = nil
    } catch {
      currentFile = nil
      for chunkUri in chunkUris {
        if let url = fileUrl(from: chunkUri) {
          try? FileManager.default.removeItem(at: url)
        }
      }
      throw error
    }

    let milliseconds = { (frames: Int) in Int(Double(frames) / targetSampleRate * 1000) }
    let bounds = chunker.chunks.map { chunk in
      ["startMs": milliseconds(chunk.startFrame), "durationMs": milliseconds(chunk.frameCount)]
    }
    let totalFrames = chunker.chunks.last.map { $0.startFrame + $0.frameCount } ?? 0
    return ["chunks": chunkUris, "bounds": bounds, "durationMs": milliseconds(totalFrames)]
  }

  // Decodes any AVFoundation-readable file or Ogg-Opus stream into 16kHz mono float32 buffers,
  // downmixing all channels (including discrete multichannel layouts) and
  // resampling as needed. Shared by transcodeToWav and splitToChunks.
  private static func decodeToMonoFloat(
    inputUrl: URL,
    onOutput: (AVAudioPCMBuffer) throws -> Void
  ) throws {
    switch OggOpusDecoder.inspectContainer(at: inputUrl) {
    case .oggOpus:
      try OggOpusDecoder.decodeToMonoFloat(
        inputUrl: inputUrl,
        targetSampleRate: targetSampleRate,
        onOutput: onOutput
      )
      return
    case .nonOpusOgg:
      throw AudioToolsError.unsupportedOggCodec
    case .other:
      break
    }
    let inputFile = try AVAudioFile(
      forReading: inputUrl,
      commonFormat: .pcmFormatFloat32,
      interleaved: false
    )
    let inputFormat = inputFile.processingFormat
    guard inputFormat.sampleRate.isFinite, inputFormat.sampleRate > 0, inputFormat.channelCount > 0
    else {
      throw AudioToolsError.conversionFailed("invalid source audio format")
    }

    guard
      let monoInputFormat = AVAudioFormat(
        commonFormat: .pcmFormatFloat32,
        sampleRate: inputFormat.sampleRate,
        channels: 1,
        interleaved: false
      ),
      let outputFormat = AVAudioFormat(
        commonFormat: .pcmFormatFloat32,
        sampleRate: targetSampleRate,
        channels: 1,
        interleaved: false
      )
    else {
      throw AudioToolsError.conversionFailed("could not create mono audio format")
    }

    if inputFormat.sampleRate == targetSampleRate {
      while true {
        var didEmit = false
        try autoreleasepool {
          if let monoBuffer = try readMonoChunk(
            from: inputFile,
            inputFormat: inputFormat,
            monoFormat: monoInputFormat,
            maxFrames: inputFrameCapacity
          ) {
            try onOutput(monoBuffer)
            didEmit = true
          }
        }
        if !didEmit {
          break
        }
      }
      return
    }

    guard let converter = AVAudioConverter(from: monoInputFormat, to: outputFormat) else {
      throw AudioToolsError.conversionFailed("unsupported source format")
    }

    let resampleRatio = outputFormat.sampleRate / monoInputFormat.sampleRate
    let estimatedCapacity = Double(inputFrameCapacity) * resampleRatio + 1024
    let clampedCapacity = min(max(estimatedCapacity, 1024), 131_072)
    let outputCapacity = AVAudioFrameCount(clampedCapacity)
    var inputExhausted = false
    var reachedEof = false

    while !inputExhausted {
      try autoreleasepool {
        guard
          let outputBuffer = AVAudioPCMBuffer(
            pcmFormat: outputFormat,
            frameCapacity: outputCapacity
          )
        else {
          throw AudioToolsError.conversionFailed("could not allocate output buffer")
        }

        var readError: Error?
        var conversionError: NSError?
        let status = converter.convert(to: outputBuffer, error: &conversionError) {
          _, inputStatus in
          if reachedEof {
            inputStatus.pointee = .endOfStream
            return nil
          }
          do {
            guard
              let monoBuffer = try readMonoChunk(
                from: inputFile,
                inputFormat: inputFormat,
                monoFormat: monoInputFormat,
                maxFrames: inputFrameCapacity
              )
            else {
              reachedEof = true
              inputStatus.pointee = .endOfStream
              return nil
            }
            inputStatus.pointee = .haveData
            return monoBuffer
          } catch {
            readError = error
            reachedEof = true
            inputStatus.pointee = .endOfStream
            return nil
          }
        }

        if let readError {
          throw readError
        }
        if let conversionError {
          throw conversionError
        }
        if status == .error {
          throw AudioToolsError.conversionFailed("audio converter failed")
        }
        if outputBuffer.frameLength > 0 {
          try onOutput(outputBuffer)
        }
        if status == .endOfStream || (reachedEof && outputBuffer.frameLength == 0)
          || (status == .inputRanDry && reachedEof)
        {
          inputExhausted = true
        }
      }
    }
  }

  private static func readMonoChunk(
    from inputFile: AVAudioFile,
    inputFormat: AVAudioFormat,
    monoFormat: AVAudioFormat,
    maxFrames: AVAudioFrameCount
  ) throws -> AVAudioPCMBuffer? {
    if inputFile.framePosition >= inputFile.length {
      return nil
    }
    guard
      let inputBuffer = AVAudioPCMBuffer(
        pcmFormat: inputFormat,
        frameCapacity: maxFrames
      )
    else {
      throw AudioToolsError.conversionFailed("could not allocate input buffer")
    }
    do {
      try inputFile.read(into: inputBuffer)
    } catch {
      let nsError = error as NSError
      // Compressed VBR streams (e.g. MP3/M4A) can signal EOF with CoreAudio eofErr (-39)
      // slightly before AVAudioFile.length when header duration estimates exceed decoded frames.
      if nsError.domain == NSOSStatusErrorDomain && nsError.code == -39 {
        return nil
      }
      throw error
    }
    let frameCount = Int(inputBuffer.frameLength)
    guard frameCount > 0 else {
      return nil
    }
    if inputFormat.channelCount == 1 && inputFormat == monoFormat {
      return inputBuffer
    }
    guard
      let monoBuffer = AVAudioPCMBuffer(
        pcmFormat: monoFormat,
        frameCapacity: inputBuffer.frameLength
      )
    else {
      throw AudioToolsError.conversionFailed("could not allocate mono buffer")
    }
    monoBuffer.frameLength = inputBuffer.frameLength
    guard
      let srcChannels = inputBuffer.floatChannelData,
      let dstChannel = monoBuffer.floatChannelData?[0]
    else {
      throw AudioToolsError.conversionFailed("missing float channel data")
    }
    let channelCount = Int(inputFormat.channelCount)
    let firstChannel = srcChannels[0]
    for frame in 0..<frameCount {
      dstChannel[frame] = firstChannel[frame]
    }
    if channelCount > 1 {
      // Average every channel explicitly so discrete dual-mono and multichannel layouts
      // never lose channels 1..N when AVAudioConverter skips downmixing.
      for channel in 1..<channelCount {
        let src = srcChannels[channel]
        for frame in 0..<frameCount {
          dstChannel[frame] += src[frame]
        }
      }
      let scale = 1.0 / Float(channelCount)
      for frame in 0..<frameCount {
        dstChannel[frame] *= scale
      }
    }
    return monoBuffer
  }

  private static func resolveExistingFile(_ uri: String) throws -> URL {
    guard let url = fileUrl(from: uri) else {
      throw AudioToolsError.invalidUri(uri)
    }
    guard FileManager.default.fileExists(atPath: url.path) else {
      throw AudioToolsError.missingFile(url.path)
    }
    return url
  }

  private static let staleTempSweepLock = NSLock()
  private static var lastStaleTempSweepAt: Date?
  private static let staleTempMaxAge: TimeInterval = 24 * 60 * 60

  // Write temp files into Caches/audiotools rather than NSTemporaryDirectory(): expo-file-system's
  // scoped directories include Caches/Documents/Application Support/App Groups, whereas
  // NSTemporaryDirectory falls through to an unstandardized `.../file.wav/..` write check that
  // fails FileSystem.moveAsync.
  static func makeTempUrl(suffix: String, fileExtension: String) -> URL {
    let baseDir: URL
    if let cachesDir = FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask).first {
      let audioToolsDir = cachesDir.appendingPathComponent("audiotools", isDirectory: true)
      do {
        try FileManager.default.createDirectory(at: audioToolsDir, withIntermediateDirectories: true)
        sweepStaleTempFilesIfNeeded(in: audioToolsDir)
        baseDir = audioToolsDir
      } catch {
        baseDir = URL(fileURLWithPath: NSTemporaryDirectory())
      }
    } else {
      baseDir = URL(fileURLWithPath: NSTemporaryDirectory())
    }
    let name = "audiotools_\(suffix).\(fileExtension)"
    return baseDir.appendingPathComponent(name)
  }

  private static func sweepStaleTempFilesIfNeeded(in directory: URL) {
    let now = Date()
    staleTempSweepLock.lock()
    if let last = lastStaleTempSweepAt, now.timeIntervalSince(last) < staleTempMaxAge {
      staleTempSweepLock.unlock()
      return
    }
    lastStaleTempSweepAt = now
    staleTempSweepLock.unlock()

    let cutoff = now.addingTimeInterval(-staleTempMaxAge)
    guard
      let entries = try? FileManager.default.contentsOfDirectory(
        at: directory,
        includingPropertiesForKeys: [.contentModificationDateKey],
        options: [.skipsHiddenFiles]
      )
    else {
      return
    }
    for entry in entries where entry.lastPathComponent.hasPrefix("audiotools_") {
      if let values = try? entry.resourceValues(forKeys: [.contentModificationDateKey]),
        let modified = values.contentModificationDate,
        modified < cutoff
      {
        try? FileManager.default.removeItem(at: entry)
      }
    }
  }

  private static func writeInt16Pcm(
    from buffer: AVAudioPCMBuffer,
    to handle: FileHandle,
    scratch: inout [Int16]
  ) throws -> Int {
    guard let channel = buffer.floatChannelData?[0] else { return 0 }
    let frames = Int(buffer.frameLength)
    guard frames > 0 else { return 0 }

    if scratch.count < frames {
      scratch = [Int16](repeating: 0, count: frames)
    }
    for index in 0..<frames {
      let clamped = max(-1.0, min(1.0, channel[index]))
      scratch[index] = Int16(clamped * 32767.0).littleEndian
    }
    let byteCount = frames * MemoryLayout<Int16>.size
    try scratch.withUnsafeBytes { rawBuffer in
      if let base = rawBuffer.baseAddress {
        try handle.write(contentsOf: UnsafeRawBufferPointer(start: base, count: byteCount))
      }
    }
    return byteCount
  }

  private static func canonicalWavHeader(
    dataSize: UInt32,
    sampleRate: UInt32,
    channels: UInt16,
    bitsPerSample: UInt16
  ) -> Data {
    var data = Data()
    data.reserveCapacity(44)
    func appendLE32(_ value: UInt32) {
      var le = value.littleEndian
      withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
    }
    func appendLE16(_ value: UInt16) {
      var le = value.littleEndian
      withUnsafeBytes(of: &le) { data.append(contentsOf: $0) }
    }

    let byteRate = sampleRate * UInt32(channels) * UInt32(bitsPerSample / 8)
    let blockAlign = channels * (bitsPerSample / 8)

    data.append(Data("RIFF".utf8))
    appendLE32(36 + dataSize)
    data.append(Data("WAVE".utf8))
    data.append(Data("fmt ".utf8))
    appendLE32(16)
    appendLE16(1) // PCM
    appendLE16(channels)
    appendLE32(sampleRate)
    appendLE32(byteRate)
    appendLE16(blockAlign)
    appendLE16(bitsPerSample)
    data.append(Data("data".utf8))
    appendLE32(dataSize)
    return data
  }
}

// Splits a single-link Ogg-Opus or Ogg-Vorbis file into smaller, standalone Ogg files
// by re-paginating at the container level without re-encoding. Each chunk replays the
// codec header pages and carries a run of audio pages, renumbered with recomputed CRCs,
// so the cloud transcriber can decode each chunk independently.
private enum OggSplitter {
  private static let opusHeadMagic: [UInt8] = Array("OpusHead".utf8)
  private static let vorbisHeadMagic: [UInt8] = Array("\u{01}vorbis".utf8)

  private struct Page {
    let bytes: [UInt8]
    let headerType: UInt8
    let granule: UInt64
    let serialNumber: UInt32
    let completedPackets: Int
  }

  private static func requiredHeaderPackets(for page0: Page) -> (count: Int, isOpus: Bool)? {
    guard page0.bytes.count >= 28 else { return nil }
    let segmentCount = Int(page0.bytes[26])
    let payloadStart = 27 + segmentCount
    guard payloadStart < page0.bytes.count else { return nil }
    let payload = page0.bytes[payloadStart...]
    if payload.count >= opusHeadMagic.count,
      payload.prefix(opusHeadMagic.count).elementsEqual(opusHeadMagic)
    {
      return (2, true) // OpusHead + OpusTags
    }
    if payload.count >= vorbisHeadMagic.count,
      payload.prefix(vorbisHeadMagic.count).elementsEqual(vorbisHeadMagic)
    {
      return (3, false) // Vorbis identification + comment + setup
    }
    return nil
  }

  static func split(inputUri: String, maxBytes: Int) throws -> [String: Any] {
    guard let inputUrl = AudioTranscoder.fileUrl(from: inputUri) else {
      throw AudioToolsError.invalidUri(inputUri)
    }
    guard FileManager.default.fileExists(atPath: inputUrl.path) else {
      throw AudioToolsError.missingFile(inputUrl.path)
    }

    let bytes = [UInt8](try Data(contentsOf: inputUrl))
    let pages = try parsePages(bytes)
    guard let firstPage = pages.first, let headerSpec = requiredHeaderPackets(for: firstPage) else {
      throw AudioToolsError.conversionFailed("not a splittable Ogg stream")
    }
    let primarySerial = firstPage.serialNumber
    // Container-level splitting only supports single-link, non-multiplexed Ogg files;
    // chained/multiplexed Ogg-Opus files fall back to splitToChunks WAV decoding.
    for (index, page) in pages.enumerated() {
      if page.serialNumber != primarySerial || (index > 0 && (page.headerType & 0x02) != 0) {
        throw AudioToolsError.conversionFailed("not a splittable Ogg stream")
      }
    }

    // Counting completed packets handles multi-page comment/OpusTags headers whose
    // intermediate pages carry granule -1 (UInt64.max).
    var headerCount = 0
    var completedHeaderPackets = 0
    for page in pages {
      headerCount += 1
      completedHeaderPackets += page.completedPackets
      if completedHeaderPackets >= headerSpec.count {
        break
      }
    }
    guard completedHeaderPackets >= headerSpec.count, headerCount < pages.count else {
      throw AudioToolsError.conversionFailed("not a splittable Ogg stream")
    }

    let headerPages = Array(pages[0..<headerCount])
    let audioPages = Array(pages[headerCount...])
    let headerSize = headerPages.reduce(0) { $0 + $1.bytes.count }
    // Ensure oversized headers (e.g. >4 MB cover art) trigger WAV fallback instead of 413s.
    guard headerSize < maxBytes else {
      throw AudioToolsError.conversionFailed("Ogg headers exceed chunk size limit")
    }

    var groups: [[Page]] = []
    var current: [Page] = []
    var currentSize = headerSize
    for page in audioPages {
      let startsFreshPacket = (page.headerType & 0x01) == 0
      if !current.isEmpty && startsFreshPacket && currentSize + page.bytes.count > maxBytes {
        groups.append(current)
        current = []
        currentSize = headerSize
      }
      current.append(page)
      currentSize += page.bytes.count
    }
    if !current.isEmpty {
      groups.append(current)
    }

    let batchId = UUID().uuidString
    var chunkUris: [String] = []
    do {
      for (groupIndex, group) in groups.enumerated() {
        let allPages = headerPages + group
        var out: [UInt8] = []
        for (pageIndex, page) in allPages.enumerated() {
          out.append(
            contentsOf: reserialize(
              page: page.bytes,
              sequence: UInt32(pageIndex),
              isFirst: pageIndex == 0,
              isLast: pageIndex == allPages.count - 1
            )
          )
        }
        let chunkUrl = AudioTranscoder.makeTempUrl(
          suffix: "\(batchId)_opus-\(String(format: "%03d", groupIndex))",
          fileExtension: "ogg"
        )
        chunkUris.append(chunkUrl.absoluteString)
        try Data(out).write(to: chunkUrl)
      }
    } catch {
      for chunkUri in chunkUris {
        if let url = AudioTranscoder.fileUrl(from: chunkUri) {
          try? FileManager.default.removeItem(at: url)
        }
      }
      throw error
    }

    let lastGranule = audioPages.last(where: { $0.granule != UInt64.max })?.granule ?? 0
    let durationMs = headerSpec.isOpus ? Int(Double(lastGranule) / 48000.0 * 1000) : 0
    return ["chunks": chunkUris, "durationMs": durationMs]
  }

  private static func parsePages(_ bytes: [UInt8]) throws -> [Page] {
    var pages: [Page] = []
    var offset = 0
    while offset + 27 <= bytes.count {
      guard
        bytes[offset] == 0x4F, bytes[offset + 1] == 0x67,
        bytes[offset + 2] == 0x67, bytes[offset + 3] == 0x53
      else {
        throw AudioToolsError.conversionFailed("invalid Ogg page header")
      }
      let segmentCount = Int(bytes[offset + 26])
      let segmentTableStart = offset + 27
      guard segmentTableStart + segmentCount <= bytes.count else {
        throw AudioToolsError.conversionFailed("truncated Ogg segment table")
      }
      var bodyLength = 0
      var completedPackets = 0
      for i in 0..<segmentCount {
        let lace = Int(bytes[segmentTableStart + i])
        bodyLength += lace
        if lace < 255 {
          completedPackets += 1
        }
      }
      let pageLength = 27 + segmentCount + bodyLength
      guard offset + pageLength <= bytes.count else {
        throw AudioToolsError.conversionFailed("truncated Ogg page")
      }
      pages.append(
        Page(
          bytes: Array(bytes[offset..<(offset + pageLength)]),
          headerType: bytes[offset + 5],
          granule: readUInt64LE(bytes, offset + 6),
          serialNumber: readUInt32LE(bytes, offset + 14),
          completedPackets: completedPackets
        )
      )
      offset += pageLength
    }
    return pages
  }

  private static func reserialize(
    page bytes: [UInt8],
    sequence: UInt32,
    isFirst: Bool,
    isLast: Bool
  ) -> [UInt8] {
    var out = bytes
    var headerType = out[5] & 0x01  // preserve the "continued packet" bit
    if isFirst { headerType |= 0x02 }  // beginning of stream
    if isLast { headerType |= 0x04 }  // end of stream
    out[5] = headerType
    out[18] = UInt8(sequence & 0xff)
    out[19] = UInt8((sequence >> 8) & 0xff)
    out[20] = UInt8((sequence >> 16) & 0xff)
    out[21] = UInt8((sequence >> 24) & 0xff)
    out[22] = 0
    out[23] = 0
    out[24] = 0
    out[25] = 0
    let crc = OggOpusDecoder.oggCrc32(out)
    out[22] = UInt8(crc & 0xff)
    out[23] = UInt8((crc >> 8) & 0xff)
    out[24] = UInt8((crc >> 16) & 0xff)
    out[25] = UInt8((crc >> 24) & 0xff)
    return out
  }

  private static func readUInt32LE(_ bytes: [UInt8], _ offset: Int) -> UInt32 {
    UInt32(bytes[offset])
      | (UInt32(bytes[offset + 1]) << 8)
      | (UInt32(bytes[offset + 2]) << 16)
      | (UInt32(bytes[offset + 3]) << 24)
  }

  private static func readUInt64LE(_ bytes: [UInt8], _ offset: Int) -> UInt64 {
    var value: UInt64 = 0
    for i in 0..<8 {
      value |= UInt64(bytes[offset + i]) << (8 * i)
    }
    return value
  }
}

public class AudioToolsModule: Module {
  public func definition() -> ModuleDefinition {
    Name("AudioTools")

    AsyncFunction("transcodeToWav") { (inputUri: String, promise: Promise) in
      DispatchQueue.global(qos: .userInitiated).async {
        do {
          promise.resolve(try AudioTranscoder.transcodeToWav(inputUri: inputUri))
        } catch {
          promise.reject(
            Self.rejectCode(for: error, fallback: "AUDIO_TRANSCODE_ERROR"),
            error.localizedDescription
          )
        }
      }
    }

    AsyncFunction("splitOggOpus") { (inputUri: String, maxBytes: Int, promise: Promise) in
      DispatchQueue.global(qos: .userInitiated).async {
        do {
          promise.resolve(try OggSplitter.split(inputUri: inputUri, maxBytes: maxBytes))
        } catch {
          promise.reject(
            Self.rejectCode(for: error, fallback: "AUDIO_CHUNK_ERROR"),
            error.localizedDescription
          )
        }
      }
    }

    AsyncFunction("splitToChunks") { (inputUri: String, segmentSeconds: Int, promise: Promise) in
      DispatchQueue.global(qos: .userInitiated).async {
        do {
          promise.resolve(
            try AudioTranscoder.splitToChunks(inputUri: inputUri, segmentSeconds: segmentSeconds)
          )
        } catch {
          promise.reject(
            Self.rejectCode(for: error, fallback: "AUDIO_CHUNK_ERROR"),
            error.localizedDescription
          )
        }
      }
    }

    AsyncFunction("cleanup") { (uris: [String]) in
      for uri in uris {
        if let url = AudioTranscoder.fileUrl(from: uri) {
          try? FileManager.default.removeItem(at: url)
        }
      }
    }
  }

  private static func rejectCode(for error: Error, fallback: String) -> String {
    if isOutOfSpaceError(error) {
      return "AUDIO_DISK_FULL_ERROR"
    }
    if case AudioToolsError.unsupportedOggCodec = error {
      return "AUDIO_UNSUPPORTED_OGG_CODEC"
    }
    return fallback
  }

  private static func isOutOfSpaceError(_ error: Error) -> Bool {
    let nsError = error as NSError
    if nsError.domain == NSCocoaErrorDomain && nsError.code == NSFileWriteOutOfSpaceError {
      return true
    }
    if nsError.domain == NSPOSIXErrorDomain && nsError.code == Int(ENOSPC) {
      return true
    }
    // CoreAudio / Carbon dskFulErr (-34) or ENOSPC can surface from AVAudioFile writes on full volumes.
    if nsError.domain == NSOSStatusErrorDomain && (nsError.code == -34 || nsError.code == Int(ENOSPC)) {
      return true
    }
    if let underlying = nsError.userInfo[NSUnderlyingErrorKey] as? Error {
      return isOutOfSpaceError(underlying)
    }
    return false
  }
}
