@preconcurrency import CoreML
import Darwin
import FluidAudio
import Foundation

// Loopback HTTP sidecar for macOS Apple Silicon CoreML/ANE Parakeet & Orukeet inference.
// Protocol:
//   GET  /health                             -> 200 {"status":"ok","engine":"coreml-ane","version":"..."}
//   POST /transcribe?language=<code>         -> body: raw 16kHz mono Float32LE PCM
//                                            -> 200 {"text":"...","processingMs":...}
// Prints "Listening on: 127.0.0.1:<port>" to stderr once the model is loaded and ready.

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

// Serializes CoreML/ANE inference safely across concurrent HTTP connections.
private actor TranscriberEngine {
    private let backend: LoadedBackend
    private var lastVocabularyKey: String = ""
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

    func transcribe(
        pcmData: Data,
        languageHint: String?,
        hotwordsHeader: String?,
        hotwordsBoost: Float?
    ) async throws -> Data {
        let sampleCount = pcmData.count / MemoryLayout<Float>.size
        guard sampleCount > 0 else {
            let obj: [String: Any] = ["text": "", "processingMs": 0]
            return try JSONSerialization.data(withJSONObject: obj)
        }

        let samples: [Float] = pcmData.withUnsafeBytes { rawBuf in
            let floats = rawBuf.bindMemory(to: Float.self)
            return Array(floats.prefix(sampleCount))
        }

        let t0 = CFAbsoluteTimeGetCurrent()
        let text: String
        var tokenTimingsPayload: [[String: Any]]? = nil
        switch backend {
        case .tdt(let manager, let version, let supportsLanguageFilter):
            if supportsLanguageFilter {
                let vocabKey = "\(hotwordsBoost.map { String($0) } ?? "")|\(hotwordsHeader ?? "")"
                if vocabKey != lastVocabularyKey {
                    let terms = parseHotwordTerms(header: hotwordsHeader, boost: hotwordsBoost)
                    await manager.setCustomVocabulary(terms)
                    lastVocabularyKey = vocabKey
                }
            }
            var state = TdtDecoderState.make()
            let language: Language? = (version == .v3 && supportsLanguageFilter)
                ? languageHint.flatMap { Language(rawValue: $0) }
                : nil
            let result = try await manager.transcribe(samples, decoderState: &state, language: language)
            text = result.text
            if let timings = result.tokenTimings, !timings.isEmpty {
                tokenTimingsPayload = timings.map { timing in
                    [
                        "token": timing.token,
                        "startTime": timing.startTime,
                        "endTime": timing.endTime,
                    ]
                }
            }
        case .unified(let manager):
            text = try await manager.transcribe(samples)
        }
        let elapsedMs = Int(((CFAbsoluteTimeGetCurrent() - t0) * 1000.0).rounded())

        var obj: [String: Any] = [
            "text": text,
            "processingMs": elapsedMs,
        ]
        if let tokenTimingsPayload {
            obj["tokenTimings"] = tokenTimingsPayload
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
        let encoderNames = (precision == .int4) ? ["EncoderInt4", "Encoder"] : ["Encoder"]
        encoder = try await loadLocalMLModel(
            baseNames: encoderNames,
            in: dirURL,
            computeUnits: .cpuAndNeuralEngine
        ).model
    }

    let (decoder, _) = try await loadLocalMLModel(
        baseNames: ["Decoder"],
        in: dirURL,
        computeUnits: .cpuAndNeuralEngine
    )

    let jointNames = (version == .v3)
        ? ["JointDecisionv3", "JointDecision"]
        : ["JointDecision", "JointDecisionv3"]
    let (joint, jointName) = try await loadLocalMLModel(
        baseNames: jointNames,
        in: dirURL,
        computeUnits: .cpuAndNeuralEngine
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

private func camelCaseSpacedAlias(_ text: String) -> String? {
    var out = ""
    var prevLower = false
    var inserted = false
    for ch in text {
        if prevLower && ch.isUppercase {
            out.append(" ")
            inserted = true
        }
        out.append(ch)
        prevLower = ch.isLowercase
    }
    return inserted ? out : nil
}

private func parseHotwordTerms(header: String?, boost: Float?) -> [CustomVocabularyTerm] {
    guard let header, !header.isEmpty,
        let data = Data(base64Encoded: header),
        let words = (try? JSONSerialization.jsonObject(with: data)) as? [String]
    else {
        return []
    }
    return words.prefix(100).compactMap { raw in
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !trimmed.isEmpty else { return nil }
        let aliases = camelCaseSpacedAlias(trimmed).map { [$0] }
        return CustomVocabularyTerm(text: trimmed, weight: boost, aliases: aliases)
    }
}

// Minimal HTTP/1.1 loopback parser (handles Content-Length requests cleanly).
private struct HttpRequest {
    let method: String
    let path: String
    let query: [String: String]
    let headers: [String: String]
    let body: Data
}

private func configureClientSocket(fd: Int32) {
    var yes: Int32 = 1
    setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &yes, socklen_t(MemoryLayout<Int32>.size))
    var timeout = timeval(tv_sec: 30, tv_usec: 0)
    setsockopt(fd, SOL_SOCKET, SO_RCVTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
    setsockopt(fd, SOL_SOCKET, SO_SNDTIMEO, &timeout, socklen_t(MemoryLayout<timeval>.size))
}

private func readExact(fd: Int32, count: Int) -> Data? {
    var out = Data()
    out.reserveCapacity(count)
    var buf = [UInt8](repeating: 0, count: min(65536, max(4096, count)))
    while out.count < count {
        let remaining = count - out.count
        let n = recv(fd, &buf, min(buf.count, remaining), 0)
        if n < 0 && errno == EINTR { continue }
        if n <= 0 { return nil }
        out.append(contentsOf: buf[0..<n])
    }
    return out
}

private func readHttpRequest(fd: Int32) -> HttpRequest? {
    let headerDelimiter = Data([13, 10, 13, 10]) // \r\n\r\n
    var raw = Data()
    var buf = [UInt8](repeating: 0, count: 8192)
    var headerEndRange: Range<Data.Index>? = nil

    while headerEndRange == nil {
        let n = recv(fd, &buf, buf.count, 0)
        if n < 0 && errno == EINTR { continue }
        if n <= 0 { return nil }
        raw.append(contentsOf: buf[0..<n])
        if raw.count > 65536 { return nil }
        headerEndRange = raw.range(of: headerDelimiter)
    }

    guard let range = headerEndRange else { return nil }
    let headerData = raw.subdata(in: raw.startIndex..<range.lowerBound)
    let leftover = raw.subdata(in: range.upperBound..<raw.endIndex)
    guard let headerStr = String(data: headerData, encoding: .utf8) else { return nil }

    let lines = headerStr.components(separatedBy: "\r\n")
    guard let firstLine = lines.first else { return nil }
    let parts = firstLine.split(separator: " ", maxSplits: 2)
    guard parts.count >= 2 else { return nil }

    let method = String(parts[0])
    let target = String(parts[1])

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

    var contentLength = 0
    var headers: [String: String] = [:]
    for line in lines.dropFirst() {
        if let colon = line.firstIndex(of: ":") {
            let key = line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()
            let val = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
            headers[key] = val
            if key == "content-length" {
                contentLength = Int(val) ?? 0
            }
        }
    }

    // Cap single request body at 128 MB (~35 min of 16kHz Float32 audio)
    if contentLength < 0 || contentLength > 128 * 1024 * 1024 {
        return nil
    }

    var body = leftover
    if body.count < contentLength {
        guard let rest = readExact(fd: fd, count: contentLength - body.count) else { return nil }
        body.append(rest)
    } else if body.count > contentLength {
        body = body.prefix(contentLength)
    }

    return HttpRequest(method: method, path: pathPart, query: queryMap, headers: headers, body: body)
}

private func writeAll(fd: Int32, data: Data) {
    data.withUnsafeBytes { rawBuf in
        guard let base = rawBuf.baseAddress else { return }
        var sent = 0
        while sent < data.count {
            let n = send(fd, base.advanced(by: sent), data.count - sent, 0)
            if n < 0 && errno == EINTR { continue }
            if n <= 0 { break }
            sent += n
        }
    }
}

private func sendJsonResponse(fd: Int32, statusCode: Int, statusText: String, body: Data) {
    let header =
        "HTTP/1.1 \(statusCode) \(statusText)\r\n" +
        "Content-Type: application/json\r\n" +
        "Content-Length: \(body.count)\r\n" +
        "Connection: close\r\n\r\n"
    writeAll(fd: fd, data: Data(header.utf8))
    writeAll(fd: fd, data: body)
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
            configureClientSocket(fd: clientFd)
            guard let req = readHttpRequest(fd: clientFd) else {
                sendJsonResponse(
                    fd: clientFd,
                    statusCode: 400,
                    statusText: "Bad Request",
                    body: Data("{\"error\":\"malformed request\"}".utf8)
                )
                close(clientFd)
                return
            }
            if req.method == "GET" && req.path == "/health" {
                sendJsonResponse(
                    fd: clientFd,
                    statusCode: 200,
                    statusText: "OK",
                    body: engine.healthBody
                )
                close(clientFd)
                return
            }
            if req.method == "POST" && req.path == "/transcribe" {
                Task {
                    defer { close(clientFd) }
                    do {
                        let lang = req.query["language"]
                        let hotwordsHeader = req.headers["x-hotwords"]
                        let hotwordsBoost = req.headers["x-hotwords-boost"].flatMap { Float($0) }
                        let body = try await engine.transcribe(
                            pcmData: req.body,
                            languageHint: lang,
                            hotwordsHeader: hotwordsHeader,
                            hotwordsBoost: hotwordsBoost
                        )
                        sendJsonResponse(fd: clientFd, statusCode: 200, statusText: "OK", body: body)
                    } catch {
                        let errObj = ["error": error.localizedDescription]
                        let body =
                            (try? JSONSerialization.data(withJSONObject: errObj))
                            ?? Data("{\"error\":\"transcribe failed\"}".utf8)
                        sendJsonResponse(
                            fd: clientFd,
                            statusCode: 500,
                            statusText: "Internal Server Error",
                            body: body
                        )
                    }
                }
                return
            }
            sendJsonResponse(
                fd: clientFd,
                statusCode: 404,
                statusText: "Not Found",
                body: Data("{\"error\":\"not found\"}".utf8)
            )
            close(clientFd)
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
                let manager = AsrManager(config: ASRConfig(tdtConfig: TdtConfig(blankId: blankId)))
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
            let loadMs = Int(((CFAbsoluteTimeGetCurrent() - t0) * 1000.0).rounded())
            logErr("Loaded CoreML Parakeet model (\(args.version), \(args.precision)) in \(loadMs) ms")
            engine = TranscriberEngine(backend: loaded, versionLabel: args.version)
        } catch let error as LocalModelError {
            logErr(error.localizedDescription)
            exit(3)
        } catch {
            logErr("Failed to load CoreML model: \(error.localizedDescription)")
            exit(4)
        }

        let listenFd = bindLoopbackSocket(port: args.port)
        logErr("Listening on: 127.0.0.1:\(args.port)")

        // Graceful shutdown on SIGTERM / SIGINT
        let sigTerm = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .global())
        signal(SIGTERM, SIG_IGN)
        sigTerm.setEventHandler {
            close(listenFd)
            exit(0)
        }
        sigTerm.resume()

        let sigInt = DispatchSource.makeSignalSource(signal: SIGINT, queue: .global())
        signal(SIGINT, SIG_IGN)
        sigInt.setEventHandler {
            close(listenFd)
            exit(0)
        }
        sigInt.resume()

        // Accept loop on a dedicated blocking thread, dispatching each client to Swift concurrency.
        let acceptQueue = DispatchQueue(label: "com.openwhispr.parakeet-coreml.accept")
        acceptQueue.async {
            runAcceptLoop(listenFd: listenFd, engine: engine)
        }
        while !Task.isCancelled {
            try? await Task.sleep(nanoseconds: 3_600_000_000_000)
        }
    }
}
