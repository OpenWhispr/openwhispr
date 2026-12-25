import Accelerate
@preconcurrency import CoreML
import Darwin
import FluidAudio
import Foundation

// Loopback HTTP sidecar for macOS Apple Silicon CoreML/ANE Parakeet & Orukeet inference.
// Prints "Listening on: 127.0.0.1:<port>" to stderr once the model is loaded and warm.

private let minimumDecodeSamples = 8_000
private let silenceRmsThreshold: Float = 0.0001
private let emptyDecodeRetryRmsThreshold: Float = 0.001
private let warmupCooldownSeconds: CFAbsoluteTime = 1.2
private let sessionTtlSeconds: CFAbsoluteTime = 300.0
private let maxCachedSessions = 2

private func logErr(_ msg: String) {
    let line = msg + "\n"
    if let data = line.data(using: .utf8) {
        FileHandle.standardError.write(data)
    }
}

private struct ServerArgs {
    var modelDir: String = ""
    var version: String = "v3"
    var precision: String = "int8"
    var port: UInt16 = 6030
}

private func parseArgs() -> ServerArgs {
    var args = ServerArgs()
    let argv = CommandLine.arguments
    var i = 1
    while i < argv.count {
        let flag = argv[i]
        func nextVal() -> String {
            guard i + 1 < argv.count else {
                logErr("Missing value for \(flag)")
                exit(2)
            }
            i += 1
            return argv[i]
        }
        switch flag {
        case "--model-dir":
            args.modelDir = nextVal()
        case "--version":
            args.version = nextVal()
        case "--precision":
            args.precision = nextVal()
        case "--port":
            guard let p = UInt16(nextVal()), p > 0 else {
                logErr("Invalid --port")
                exit(2)
            }
            args.port = p
        case "--help", "-h":
            logErr("Usage: parakeet-coreml --model-dir <dir> [--version v3|v2|tdt110m|unified] [--precision int8|int4] [--port 6030]")
            exit(0)
        default:
            logErr("Unknown argument: \(flag)")
            exit(2)
        }
        i += 1
    }
    if args.modelDir.isEmpty {
        logErr("Missing required --model-dir")
        exit(2)
    }
    return args
}

private enum BackendKind {
    case tdt(AsrModelVersion)
    case unified
}

private func parseBackendKind(_ raw: String) -> BackendKind {
    switch raw.lowercased() {
    case "v2": return .tdt(.v2)
    case "v3": return .tdt(.v3)
    case "tdt110m", "tdt-ctc-110m", "110m": return .tdt(.tdtCtc110m)
    case "unified", "parakeet-unified-en-0.6b": return .unified
    default:
        logErr("Unsupported --version: \(raw)")
        exit(2)
    }
}

private func parsePrecision(_ raw: String) -> ParakeetEncoderPrecision {
    switch raw.lowercased() {
    case "int8": return .int8
    case "int4": return .int4
    default:
        logErr("Unsupported --precision: \(raw)")
        exit(2)
    }
}

private enum LoadedBackend {
    case tdt(manager: AsrManager, version: AsrModelVersion, supportsLanguageFilter: Bool)
    case unified(manager: UnifiedAsrManager)
}

private enum AudioInputError: LocalizedError {
    case invalidWavHeader
    case unsupportedWavFormat

    var errorDescription: String? {
        switch self {
        case .invalidWavHeader:
            return "Invalid WAV container"
        case .unsupportedWavFormat:
            return "Unsupported WAV format (expected 16kHz mono PCM16)"
        }
    }
}

private func extractSamplesFromWav(_ data: Data) throws -> [Float] {
    guard data.count >= 44 else { throw AudioInputError.invalidWavHeader }
    return try data.withUnsafeBytes { raw in
        guard let base = raw.baseAddress?.assumingMemoryBound(to: UInt8.self) else {
            return []
        }
        func u16(_ offset: Int) -> UInt16 {
            var v: UInt16 = 0
            memcpy(&v, base.advanced(by: offset), 2)
            return UInt16(littleEndian: v)
        }
        func u32(_ offset: Int) -> UInt32 {
            var v: UInt32 = 0
            memcpy(&v, base.advanced(by: offset), 4)
            return UInt32(littleEndian: v)
        }
        guard u32(0) == 0x46464952, u32(8) == 0x45564157 else {
            throw AudioInputError.invalidWavHeader
        }

        var offset = 12
        var foundFmt = false
        var dataOffset = -1
        var dataSize = 0

        while offset <= data.count - 8 {
            let chunkId = u32(offset)
            let chunkSize = Int(u32(offset + 4))
            let payloadOffset = offset + 8
            if chunkId == 0x20746d66 {
                guard payloadOffset + 16 <= data.count else {
                    throw AudioInputError.invalidWavHeader
                }
                let audioFormat = u16(payloadOffset)
                let channels = u16(payloadOffset + 2)
                let sampleRate = u32(payloadOffset + 4)
                let bitsPerSample = u16(payloadOffset + 14)
                guard audioFormat == 1, channels == 1, sampleRate == 16000, bitsPerSample == 16 else {
                    throw AudioInputError.unsupportedWavFormat
                }
                foundFmt = true
                if dataOffset >= 0 { break }
            } else if chunkId == 0x61746164 {
                dataOffset = payloadOffset
                dataSize = max(0, min(chunkSize, data.count - payloadOffset))
                if foundFmt { break }
            }
            guard chunkSize >= 0 else { throw AudioInputError.invalidWavHeader }
            let padded = chunkSize + (chunkSize & 1)
            if payloadOffset > data.count - padded { break }
            offset = payloadOffset + padded
        }

        guard foundFmt, dataOffset >= 0 else {
            throw AudioInputError.invalidWavHeader
        }
        let sampleCount = dataSize / 2
        guard sampleCount > 0 else { return [] }

        let srcPtr = base.advanced(by: dataOffset)
        if (Int(bitPattern: srcPtr) & 1) != 0 {
            var aligned = [Int16](repeating: 0, count: sampleCount)
            aligned.withUnsafeMutableBytes { dst in
                if let dstBase = dst.baseAddress {
                    memcpy(dstBase, srcPtr, sampleCount * 2)
                }
            }
            return [Float](unsafeUninitializedCapacity: sampleCount) { outBuf, initializedCount in
                aligned.withUnsafeBufferPointer { intBuf in
                    vDSP_vflt16(intBuf.baseAddress!, 1, outBuf.baseAddress!, 1, vDSP_Length(sampleCount))
                }
                var scale: Float = 32768.0
                vDSP_vsdiv(outBuf.baseAddress!, 1, &scale, outBuf.baseAddress!, 1, vDSP_Length(sampleCount))
                initializedCount = sampleCount
            }
        }

        return [Float](unsafeUninitializedCapacity: sampleCount) { outBuf, initializedCount in
            let int16Ptr = UnsafeRawPointer(srcPtr).assumingMemoryBound(to: Int16.self)
            vDSP_vflt16(int16Ptr, 1, outBuf.baseAddress!, 1, vDSP_Length(sampleCount))
            var scale: Float = 32768.0
            vDSP_vsdiv(outBuf.baseAddress!, 1, &scale, outBuf.baseAddress!, 1, vDSP_Length(sampleCount))
            initializedCount = sampleCount
        }
    }
}

private func extractSamplesFromFloat32(_ pcmData: Data) -> [Float] {
    let sampleCount = pcmData.count / MemoryLayout<Float>.size
    guard sampleCount > 0 else { return [] }
    return [Float](unsafeUninitializedCapacity: sampleCount) { outBuf, initializedCount in
        pcmData.withUnsafeBytes { rawBuf in
            if let src = rawBuf.baseAddress, let dst = outBuf.baseAddress {
                memcpy(dst, src, sampleCount * MemoryLayout<Float>.size)
            }
        }
        initializedCount = sampleCount
    }
}

private func computeSamplesRms(_ samples: [Float]) -> Float {
    guard !samples.isEmpty else { return 0 }
    var rms: Float = 0
    samples.withUnsafeBufferPointer { buf in
        vDSP_rmsqv(buf.baseAddress!, 1, &rms, vDSP_Length(buf.count))
    }
    return rms
}

// Strict FIFO queue so warm-up or window-cache passes never interleave with final transcription
// across Swift actor suspension points.
private actor SerialQueue {
    private var tail: Task<Void, Never>?

    func run<T: Sendable>(_ work: @escaping @Sendable () async throws -> T) async throws -> T {
        let previous = tail
        let task = Task(priority: .userInitiated) { () async throws -> T in
            await previous?.value
            return try await work()
        }
        tail = Task(priority: .userInitiated) { _ = try? await task.value }
        return try await task.value
    }
}

private struct SessionEntry {
    let context: BatchWindowReuseContext
    var lastUsedAt: CFAbsoluteTime
}

private actor TranscriberEngine {
    private static let emptyTranscriptBody = Data("{\"text\":\"\",\"processingMs\":0}".utf8)
    private static let warmCachedBody = Data("{\"status\":\"warm\",\"cached\":true}".utf8)

    private let backend: LoadedBackend
    private let serial = SerialQueue()
    private var activeRequests = 0
    private var lastInferenceEndedAt: CFAbsoluteTime = 0
    private var sessions: [String: SessionEntry] = [:]
    nonisolated let healthBody: Data

    init(backend: LoadedBackend, versionLabel: String) {
        self.backend = backend
        let obj: [String: Any] = [
            "status": "ok",
            "engine": "coreml-ane",
            "version": versionLabel,
        ]
        self.healthBody =
            (try? JSONSerialization.data(withJSONObject: obj)) ?? Data("{\"status\":\"ok\"}".utf8)
    }

    private func pruneSessions(now: CFAbsoluteTime) {
        sessions = sessions.filter { now - $0.value.lastUsedAt <= sessionTtlSeconds }
    }

    private func sessionContext(for sessionId: String?) -> BatchWindowReuseContext? {
        guard let sessionId, !sessionId.isEmpty else { return nil }
        let now = CFAbsoluteTimeGetCurrent()
        pruneSessions(now: now)
        if var existing = sessions[sessionId] {
            existing.lastUsedAt = now
            sessions[sessionId] = existing
            return existing.context
        }
        if sessions.count >= maxCachedSessions,
            let oldestKey = sessions.min(by: { $0.value.lastUsedAt < $1.value.lastUsedAt })?.key
        {
            sessions.removeValue(forKey: oldestKey)
        }
        let context = BatchWindowReuseContext(maximumEntries: 16)
        sessions[sessionId] = SessionEntry(context: context, lastUsedAt: now)
        return context
    }

    func removeSession(_ sessionId: String?) {
        guard let sessionId, !sessionId.isEmpty else { return }
        sessions.removeValue(forKey: sessionId)
    }

    private func shouldSkipWarmup() -> Bool {
        activeRequests > 0 || (CFAbsoluteTimeGetCurrent() - lastInferenceEndedAt) < warmupCooldownSeconds
    }

    private func markInferenceCompleted() {
        lastInferenceEndedAt = CFAbsoluteTimeGetCurrent()
    }

    func warmUp(force: Bool = false) async -> Data {
        if !force && shouldSkipWarmup() {
            return Self.warmCachedBody
        }
        activeRequests += 1
        defer { activeRequests -= 1 }
        let t0 = CFAbsoluteTimeGetCurrent()
        let backend = self.backend
        try? await serial.run {
            if !force {
                let warm = await self.isRecentlyWarm()
                if warm { return }
            }
            let activity = ProcessInfo.processInfo.beginActivity(
                options: [.userInitiated, .latencyCritical],
                reason: "CoreML ANE warmup"
            )
            defer { ProcessInfo.processInfo.endActivity(activity) }
            let silence = [Float](repeating: 0, count: minimumDecodeSamples)
            switch backend {
            case .tdt(let manager, let version, _):
                var state = TdtDecoderState.make(decoderLayers: version.decoderLayers)
                _ = try? await manager.transcribe(silence, decoderState: &state, language: nil)
            case .unified(let manager):
                _ = try? await manager.transcribe(silence)
            }
            await self.markInferenceCompleted()
        }
        let elapsedMs = Int(((CFAbsoluteTimeGetCurrent() - t0) * 1000.0).rounded())
        return Data("{\"status\":\"warm\",\"processingMs\":\(elapsedMs)}".utf8)
    }

    private func isRecentlyWarm() -> Bool {
        (CFAbsoluteTimeGetCurrent() - lastInferenceEndedAt) < warmupCooldownSeconds
    }

    func transcribe(
        body: Data,
        isWavInput: Bool,
        languageHint: String?,
        includeTimings: Bool,
        sessionId: String?,
        closeSession: Bool,
        cacheOnly: Bool
    ) async throws -> Data {
        defer {
            if closeSession {
                removeSession(sessionId)
            }
        }

        let backend = self.backend
        if cacheOnly, case .unified = backend {
            return Self.emptyTranscriptBody
        }

        let rawSamples = isWavInput ? try extractSamplesFromWav(body) : extractSamplesFromFloat32(body)
        guard !rawSamples.isEmpty else {
            return Self.emptyTranscriptBody
        }

        let rms: Float? = isWavInput ? computeSamplesRms(rawSamples) : nil
        if let rms, rms < silenceRmsThreshold {
            return Self.emptyTranscriptBody
        }

        let samples =
            rawSamples.count >= minimumDecodeSamples
            ? rawSamples
            : rawSamples + [Float](repeating: 0, count: minimumDecodeSamples - rawSamples.count)

        let reuseContext: BatchWindowReuseContext?
        if case .tdt = backend {
            reuseContext = sessionContext(for: sessionId)
        } else {
            reuseContext = nil
        }

        activeRequests += 1
        defer { activeRequests -= 1 }

        let t0 = CFAbsoluteTimeGetCurrent()
        let decoded = try await serial.run { () -> (text: String, timings: [TokenTiming]?) in
            let activity = ProcessInfo.processInfo.beginActivity(
                options: [.userInitiated, .latencyCritical],
                reason: "CoreML speech transcription"
            )
            defer { ProcessInfo.processInfo.endActivity(activity) }

            func decodeOnce() async throws -> (text: String, timings: [TokenTiming]?) {
                switch backend {
                case .tdt(let manager, let version, let supportsLanguageFilter):
                    var state = TdtDecoderState.make(decoderLayers: version.decoderLayers)
                    let language: Language? =
                        (version == .v3 && supportsLanguageFilter)
                        ? languageHint.flatMap { Language(rawValue: $0) }
                        : nil
                    let result = try await manager.transcribe(
                        samples,
                        decoderState: &state,
                        language: language,
                        reuse: reuseContext
                    )
                    return (result.text, includeTimings ? result.tokenTimings : nil)
                case .unified(let manager):
                    if includeTimings {
                        let result = try await manager.transcribeWithTimings(samples)
                        return (result.text, result.tokenTimings)
                    }
                    let text = try await manager.transcribe(samples)
                    return (text, nil)
                }
            }

            var out = try await decodeOnce()
            if !cacheOnly,
                let rms,
                rms >= emptyDecodeRetryRmsThreshold,
                out.text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            {
                out = try await decodeOnce()
            }
            await self.markInferenceCompleted()
            return out
        }

        let elapsedMs = Int(((CFAbsoluteTimeGetCurrent() - t0) * 1000.0).rounded())
        if cacheOnly {
            return Data("{\"text\":\"\",\"processingMs\":\(elapsedMs)}".utf8)
        }

        var obj: [String: Any] = [
            "text": decoded.text,
            "processingMs": elapsedMs,
        ]
        if includeTimings, let timings = decoded.timings, !timings.isEmpty {
            obj["tokenTimings"] = timings.map { timing in
                [
                    "token": timing.token,
                    "startTime": timing.startTime,
                    "endTime": timing.endTime,
                ]
            }
        }
        return try JSONSerialization.data(withJSONObject: obj)
    }
}

private enum LocalModelError: LocalizedError {
    case missingComponent(String, URL)
    case missingVocabulary(URL)
    case invalidVocabulary(URL)

    var errorDescription: String? {
        switch self {
        case .missingComponent(let name, let dir):
            return "Missing required CoreML component \(name) (.mlmodelc or .mlpackage) in \(dir.path)"
        case .missingVocabulary(let dir):
            return "Missing parakeet_vocab.json in \(dir.path)"
        case .invalidVocabulary(let url):
            return "Invalid vocabulary JSON format in \(url.path)"
        }
    }
}

// Resolves <base>.mlmodelc directly or compiles <base>.mlpackage once and caches
// the compiled .mlmodelc beside it so subsequent startups skip CoreML compilation.
private func loadLocalMLModel(
    baseNames: [String],
    in dirURL: URL,
    computeUnits: MLComputeUnits
) async throws -> (model: MLModel, matchedBase: String) {
    let fm = FileManager.default
    let config = MLModelConfiguration()
    config.computeUnits = computeUnits

    for base in baseNames {
        let compiledURL = dirURL.appendingPathComponent("\(base).mlmodelc", isDirectory: true)
        if fm.fileExists(atPath: compiledURL.path) {
            let model = try MLModel(contentsOf: compiledURL, configuration: config)
            return (model, base)
        }
        let packageURL = dirURL.appendingPathComponent("\(base).mlpackage", isDirectory: true)
        if fm.fileExists(atPath: packageURL.path) {
            logErr("Compiling \(base).mlpackage -> \(base).mlmodelc (one-time)...")
            let tempCompiled = try await MLModel.compileModel(at: packageURL)
            if !fm.fileExists(atPath: compiledURL.path) {
                do {
                    try fm.moveItem(at: tempCompiled, to: compiledURL)
                    try? fm.removeItem(at: packageURL)
                } catch {
                    let model = try MLModel(contentsOf: tempCompiled, configuration: config)
                    return (model, base)
                }
            }
            let model = try MLModel(contentsOf: compiledURL, configuration: config)
            return (model, base)
        }
    }

    throw LocalModelError.missingComponent(baseNames.joined(separator: " | "), dirURL)
}

private func loadLocalVocabulary(in dirURL: URL) throws -> [Int: String] {
    let fm = FileManager.default
    let candidates = ["parakeet_vocab.json", "parakeet_v3_vocab.json"]
    guard let vocabURL = candidates
        .map({ dirURL.appendingPathComponent($0) })
        .first(where: { fm.fileExists(atPath: $0.path) })
    else {
        throw LocalModelError.missingVocabulary(dirURL)
    }

    let data = try Data(contentsOf: vocabURL)
    let json = try JSONSerialization.jsonObject(with: data)
    var vocab: [Int: String] = [:]
    if let arr = json as? [String] {
        for (idx, tok) in arr.enumerated() {
            vocab[idx] = tok
        }
    } else if let dict = json as? [String: String] {
        for (k, v) in dict {
            if let id = Int(k) {
                vocab[id] = v
            }
        }
    } else {
        throw LocalModelError.invalidVocabulary(vocabURL)
    }
    return vocab
}

private func loadLocalAsrModels(
    from dirURL: URL,
    version: AsrModelVersion,
    precision: ParakeetEncoderPrecision
) async throws -> (models: AsrModels, supportsLanguageFilter: Bool) {
    let baseConfig = MLModelConfiguration()
    baseConfig.computeUnits = .cpuAndNeuralEngine

    let preprocessorUnits: MLComputeUnits = version.hasFusedEncoder ? .cpuAndNeuralEngine : .cpuOnly
    let (preprocessor, _) = try await loadLocalMLModel(
        baseNames: ["Preprocessor"],
        in: dirURL,
        computeUnits: preprocessorUnits
    )

    let encoder: MLModel?
    if version.hasFusedEncoder {
        encoder = nil
    } else {
        // FluidAudio's Conformer encoder runs ~25% faster on Apple Silicon GPU and
        // pipelines cleanly with ANE decoder steps on multi-window audio.
        let encoderNames = (precision == .int4) ? ["EncoderInt4", "Encoder"] : ["Encoder"]
        encoder = try await loadLocalMLModel(
            baseNames: encoderNames,
            in: dirURL,
            computeUnits: .cpuAndGPU
        ).model
    }

    let (decoder, _) = try await loadLocalMLModel(
        baseNames: ["Decoder"],
        in: dirURL,
        computeUnits: .cpuAndNeuralEngine
    )

    // JointDecision runs dozens of tiny sequential steps per window; CPU/AMX avoids
    // per-step ANE dispatch overhead while leaving ANE/GPU free for encoder & decoder.
    let jointNames = (version == .v3)
        ? ["JointDecisionv3", "JointDecision"]
        : ["JointDecision", "JointDecisionv3"]
    let (joint, jointName) = try await loadLocalMLModel(
        baseNames: jointNames,
        in: dirURL,
        computeUnits: .cpuOnly
    )

    let vocab = try loadLocalVocabulary(in: dirURL)
    let asrModels = AsrModels(
        encoder: encoder,
        preprocessor: preprocessor,
        decoder: decoder,
        joint: joint,
        configuration: baseConfig,
        vocabulary: vocab,
        version: version
    )
    return (asrModels, jointName == "JointDecisionv3")
}

private struct HttpRequest: Sendable {
    let method: String
    let path: String
    let query: [String: String]
    let headers: [String: String]
    let body: Data
    let wantsClose: Bool
}

private enum HttpReadOutcome {
    case request(HttpRequest)
    case closed
    case malformed
}

private func configureClientSocket(fd: Int32) {
    var yes: Int32 = 1
    setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, socklen_t(MemoryLayout<Int32>.size))
    setsockopt(fd, IPPROTO_TCP, TCP_NODELAY, &yes, socklen_t(MemoryLayout<Int32>.size))
    var rcvTimeout = timeval(tv_sec: 60, tv_usec: 0)
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &rcvTimeout, socklen_t(MemoryLayout<timeval>.size))
    var sndTimeout = timeval(tv_sec: 30, tv_usec: 0)
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &sndTimeout, socklen_t(MemoryLayout<timeval>.size))
}

private func readExact(fd: Int32, count: Int) -> Data? {
    var out = Data()
    out.reserveCapacity(count)
    var buf = [UInt8](repeating: 0, count: min(262_144, max(4096, count)))
    while out.count < count {
        let remaining = count - out.count
        let n = recv(fd, &buf, min(buf.count, remaining), 0)
        if n < 0 && errno == EINTR { continue }
        if n <= 0 { return nil }
        out.append(contentsOf: buf[0..<n])
    }
    return out
}

private func readHttpRequest(fd: Int32, carryover: inout Data) -> HttpReadOutcome {
    let headerDelimiter = Data([13, 10, 13, 10])
    var raw = carryover
    carryover.removeAll(keepingCapacity: false)
    var buf = [UInt8](repeating: 0, count: 16_384)
    var headerEndRange = raw.range(of: headerDelimiter)

    while headerEndRange == nil {
        let n = recv(fd, &buf, buf.count, 0)
        if n < 0 && errno == EINTR { continue }
        if n <= 0 {
            return raw.isEmpty ? .closed : .malformed
        }
        raw.append(contentsOf: buf[0..<n])
        if raw.count > 65_536 { return .malformed }
        headerEndRange = raw.range(of: headerDelimiter)
    }

    guard let range = headerEndRange else { return .malformed }
    let headerData = raw.subdata(in: raw.startIndex..<range.lowerBound)
    let afterHeader = raw.subdata(in: range.upperBound..<raw.endIndex)
    guard let headerStr = String(data: headerData, encoding: .utf8) else { return .malformed }

    let lines = headerStr.components(separatedBy: "\r\n")
    guard let firstLine = lines.first else { return .malformed }
    let parts = firstLine.split(separator: " ", maxSplits: 2)
    guard parts.count >= 2 else { return .malformed }

    let method = String(parts[0])
    let target = String(parts[1])
    let httpVersion = parts.count >= 3 ? String(parts[2]).uppercased() : "HTTP/1.1"

    var pathPart = target
    var queryMap: [String: String] = [:]
    if let qIdx = target.firstIndex(of: "?") {
        pathPart = String(target[..<qIdx])
        let qStr = String(target[target.index(after: qIdx)...])
        for pair in qStr.split(separator: "&") {
            let kv = pair.split(separator: "=", maxSplits: 1)
            if kv.count == 2 {
                let k = String(kv[0]).removingPercentEncoding ?? String(kv[0])
                let v = String(kv[1]).removingPercentEncoding ?? String(kv[1])
                queryMap[k] = v
            }
        }
    }

    var headers: [String: String] = [:]
    for line in lines.dropFirst() {
        if let colon = line.firstIndex(of: ":") {
            let key = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
            let val = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
            headers[key] = val
        }
    }

    let contentLength: Int
    if let rawLen = headers["content-length"] {
        guard let parsed = Int(rawLen), parsed >= 0 else { return .malformed }
        contentLength = parsed
    } else {
        contentLength = 0
    }

    if contentLength > 128 * 1024 * 1024 {
        return .malformed
    }

    let body: Data
    if afterHeader.count < contentLength {
        guard let rest = readExact(fd: fd, count: contentLength - afterHeader.count) else {
            return .malformed
        }
        var combined = Data()
        combined.reserveCapacity(contentLength)
        combined.append(afterHeader)
        combined.append(rest)
        body = combined
    } else if afterHeader.count > contentLength {
        body = afterHeader.subdata(in: 0..<contentLength)
        carryover = afterHeader.subdata(in: contentLength..<afterHeader.count)
    } else {
        body = afterHeader
    }

    let connHeader = headers["connection"]?.lowercased() ?? ""
    let wantsClose =
        connHeader.contains("close") || (httpVersion == "HTTP/1.0" && !connHeader.contains("keep-alive"))

    return .request(
        HttpRequest(
            method: method,
            path: pathPart,
            query: queryMap,
            headers: headers,
            body: body,
            wantsClose: wantsClose
        )
    )
}

@discardableResult
private func writeAll(fd: Int32, data: Data) -> Bool {
    data.withUnsafeBytes { rawBuf in
        guard let base = rawBuf.baseAddress else { return true }
        var sent = 0
        while sent < data.count {
            let n = send(fd, base.advanced(by: sent), data.count - sent, 0)
            if n < 0 && errno == EINTR { continue }
            if n <= 0 { return false }
            sent += n
        }
        return true
    }
}

@discardableResult
private func sendJsonResponse(
    fd: Int32,
    statusCode: Int,
    statusText: String,
    body: Data,
    keepAlive: Bool
) -> Bool {
    let connection = keepAlive ? "keep-alive" : "close"
    let header =
        "HTTP/1.1 \(statusCode) \(statusText)\r\n" +
        "Content-Type: application/json\r\n" +
        "Content-Length: \(body.count)\r\n" +
        "Connection: \(connection)\r\n\r\n"
    let headerBytes = Data(header.utf8)
    var packet = Data()
    packet.reserveCapacity(headerBytes.count + body.count)
    packet.append(headerBytes)
    packet.append(body)
    return writeAll(fd: fd, data: packet)
}

private func handleAsyncRoute(req: HttpRequest, engine: TranscriberEngine) async -> (Int, String, Data) {
    if req.method == "POST" && req.path == "/warmup" {
        let body = await engine.warmUp()
        return (200, "OK", body)
    }
    if req.method == "DELETE" && req.path == "/session" {
        await engine.removeSession(req.query["id"])
        return (200, "OK", Data("{\"status\":\"ok\"}".utf8))
    }
    if req.method == "POST" && req.path == "/transcribe" {
        let contentType = req.headers["content-type"]?.lowercased() ?? ""
        let isWavInput = contentType.contains("audio/wav") || contentType.contains("audio/wave")
        let includeTimings = req.query["timings"] != "0"
        let sessionId = req.query["session"]
        let closeSession = req.query["closeSession"] == "1"
        let cacheOnly = req.query["cacheOnly"] == "1"
        do {
            let body = try await engine.transcribe(
                body: req.body,
                isWavInput: isWavInput,
                languageHint: req.query["language"],
                includeTimings: includeTimings,
                sessionId: sessionId,
                closeSession: closeSession,
                cacheOnly: cacheOnly
            )
            return (200, "OK", body)
        } catch let error as AudioInputError {
            let errObj = ["error": error.localizedDescription]
            let body =
                (try? JSONSerialization.data(withJSONObject: errObj))
                ?? Data("{\"error\":\"invalid audio\"}".utf8)
            return (400, "Bad Request", body)
        } catch {
            let errObj = ["error": error.localizedDescription]
            let body =
                (try? JSONSerialization.data(withJSONObject: errObj))
                ?? Data("{\"error\":\"transcribe failed\"}".utf8)
            return (500, "Internal Server Error", body)
        }
    }
    return (404, "Not Found", Data("{\"error\":\"not found\"}".utf8))
}

private func bindLoopbackSocket(port: UInt16) -> Int32 {
    let fd = socket(AF_INET, SOCK_STREAM, 0)
    guard fd >= 0 else {
        logErr("Failed to create socket: errno=\(errno)")
        exit(1)
    }
    var yes: Int32 = 1
    setsockopt(fd, SOL_SOCKET, SO_REUSEADDR, &yes, socklen_t(MemoryLayout<Int32>.size))

    var addr = sockaddr_in()
    addr.sin_len = UInt8(MemoryLayout<sockaddr_in>.size)
    addr.sin_family = sa_family_t(AF_INET)
    addr.sin_port = port.bigEndian
    addr.sin_addr.s_addr = inet_addr("127.0.0.1")

    let bindResult = withUnsafePointer(to: &addr) { ptr in
        ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
            bind(fd, sockPtr, socklen_t(MemoryLayout<sockaddr_in>.size))
        }
    }
    guard bindResult == 0 else {
        logErr("Failed to bind 127.0.0.1:\(port): errno=\(errno)")
        close(fd)
        exit(1)
    }
    guard listen(fd, 16) == 0 else {
        logErr("Failed to listen on 127.0.0.1:\(port): errno=\(errno)")
        close(fd)
        exit(1)
    }
    return fd
}

private func runAcceptLoop(listenFd: Int32, engine: TranscriberEngine) {
    while true {
        var clientAddr = sockaddr_in()
        var clientLen = socklen_t(MemoryLayout<sockaddr_in>.size)
        let clientFd = withUnsafeMutablePointer(to: &clientAddr) { ptr in
            ptr.withMemoryRebound(to: sockaddr.self, capacity: 1) { sockPtr in
                accept(listenFd, sockPtr, &clientLen)
            }
        }
        if clientFd < 0 {
            if errno == EINTR { continue }
            break
        }
        DispatchQueue.global(qos: .userInitiated).async {
            defer { close(clientFd) }
            configureClientSocket(fd: clientFd)
            var carryover = Data()
            while true {
                switch readHttpRequest(fd: clientFd, carryover: &carryover) {
                case .closed:
                    return
                case .malformed:
                    sendJsonResponse(
                        fd: clientFd,
                        statusCode: 400,
                        statusText: "Bad Request",
                        body: Data("{\"error\":\"malformed request\"}".utf8),
                        keepAlive: false
                    )
                    return
                case .request(let req):
                    let keepAlive = !req.wantsClose
                    if req.method == "GET" && req.path == "/health" {
                        if !sendJsonResponse(
                            fd: clientFd,
                            statusCode: 200,
                            statusText: "OK",
                            body: engine.healthBody,
                            keepAlive: keepAlive
                        ) || !keepAlive {
                            return
                        }
                        continue
                    }

                    let sem = DispatchSemaphore(value: 0)
                    nonisolated(unsafe) var routeResult: (Int, String, Data) = (
                        500,
                        "Internal Server Error",
                        Data("{\"error\":\"internal error\"}".utf8)
                    )
                    Task(priority: .userInitiated) {
                        routeResult = await handleAsyncRoute(req: req, engine: engine)
                        sem.signal()
                    }
                    sem.wait()

                    let (statusCode, statusText, body) = routeResult
                    if !sendJsonResponse(
                        fd: clientFd,
                        statusCode: statusCode,
                        statusText: statusText,
                        body: body,
                        keepAlive: keepAlive
                    ) || !keepAlive {
                        return
                    }
                }
            }
        }
    }
}

@main
struct ParakeetCoreMLMain {
    static func main() async {
        signal(SIGPIPE, SIG_IGN)
        let args = parseArgs()
        let backendKind = parseBackendKind(args.version)
        let precision = parsePrecision(args.precision)
        let dirURL = URL(fileURLWithPath: args.modelDir, isDirectory: true)

        // Never let FluidAudio download over the network; Electron manages downloads & consent.
        ModelHub.offlineMode = true

        guard FileManager.default.fileExists(atPath: dirURL.path) else {
            logErr("CoreML model directory does not exist: \(dirURL.path)")
            exit(3)
        }

        let engine: TranscriberEngine
        do {
            let t0 = CFAbsoluteTimeGetCurrent()
            let loaded: LoadedBackend
            switch backendKind {
            case .tdt(let version):
                let (models, supportsLanguageFilter) = try await loadLocalAsrModels(
                    from: dirURL,
                    version: version,
                    precision: precision
                )
                let blankId = max(version.blankId, (models.vocabulary.keys.max() ?? -1) + 1)
                let manager = AsrManager(
                    config: ASRConfig(
                        tdtConfig: TdtConfig(blankId: blankId),
                        parallelChunkConcurrency: 6,
                        seamGapRepair: false
                    )
                )
                try await manager.loadModels(models)
                loaded = .tdt(
                    manager: manager,
                    version: version,
                    supportsLanguageFilter: supportsLanguageFilter
                )
                logErr("TDT vocabulary=\(models.vocabulary.count), blankId=\(blankId)")
            case .unified:
                let manager = UnifiedAsrManager(
                    config: UnifiedConfig(family: .parakeetEnglish),
                    encoderPrecision: .int8
                )
                try await manager.loadModels(from: dirURL)
                loaded = .unified(manager: manager)
            }
            engine = TranscriberEngine(backend: loaded, versionLabel: args.version)
            _ = await engine.warmUp(force: true)
            let loadMs = Int(((CFAbsoluteTimeGetCurrent() - t0) * 1000.0).rounded())
            logErr("Loaded CoreML Parakeet model (\(args.version), \(args.precision)) in \(loadMs) ms")
        } catch let error as LocalModelError {
            logErr(error.localizedDescription)
            exit(3)
        } catch {
            logErr("Failed to load CoreML model: \(error.localizedDescription)")
            exit(4)
        }

        let listenFd = bindLoopbackSocket(port: args.port)
        logErr("Listening on: 127.0.0.1:\(args.port)")

        let sigTerm = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
        signal(SIGTERM, SIG_IGN)
        sigTerm.setEventHandler { @Sendable in
            close(listenFd)
            exit(0)
        }
        sigTerm.resume()

        let sigInt = DispatchSource.makeSignalSource(signal: SIGINT, queue: .global())
        signal(SIGINT, SIG_IGN)
        sigInt.setEventHandler { @Sendable in
            close(listenFd)
            exit(0)
        }
        sigInt.resume()

        let acceptQueue = DispatchQueue(label: "com.openwhispr.parakeet-coreml.accept")
        acceptQueue.async {
            runAcceptLoop(listenFd: listenFd, engine: engine)
        }
        while !Task.isCancelled {
            try? await Task.sleep(nanoseconds: 3_600_000_000_000)
        }
    }
}
