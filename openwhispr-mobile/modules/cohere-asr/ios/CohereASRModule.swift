import ExpoModulesCore
import Foundation
import onnxruntime_objc
#if canImport(UIKit)
import UIKit
#endif

struct CohereTranscribeOptions: Record {
  @Field var language: String? = nil
}

/// On-device Cohere Transcribe 2 Nano runtime using ONNX Runtime 1.24 ARM64 CPU / KleidiAI
/// kernels and Accelerate/vDSP log-Mel feature extraction. Runs the full encoder -> cache_init
/// -> 4-layer KV-cached autoregressive decoder loop natively in Swift so there are zero per-token
/// JS bridge round trips.
public class CohereASRModule: Module {
  private static let modelFolderName = "cohere-transcribe-2.0-nano"
  private static let stagingSuffix = ".downloading"
  private static let manifestUrl =
    "https://huggingface.co/whisperian/cohere-transcribe-2.0-nano-onnx/resolve/d3beeb71aba1920e59e2e3b83ecae8a5501c42bf/manifest.json"
  private static let manifestSha256 =
    "ab3f434734deb2dcaa79f08d1100abe6800c309ec5635a6781126f15728ba0a6"

  private static let requiredFiles = [
    "manifest.json",
    "frontend.f32",
    "tokenizer.json",
    "encoder/model.onnx",
    "encoder/model.onnx.data",
    "cache_init/model.onnx",
    "cache_init/model.onnx.data",
    "decoder/model.onnx",
    "decoder/model.onnx.data",
  ]

  /// The encoder's `input.attention_mask` is a bool tensor. onnxruntime-objc cannot create one (its
  /// element-type enum has no bool case) but hands a session's bool output on untouched, so this
  /// one-node graph makes it: Cast(uint8 -> bool), `mask_uint8` -> `mask_bool`, [batch, frames],
  /// IR 8, opset 13.
  private static let maskCastModelBase64 =
    "CAg6hgEKKAoKbWFza191aW50OBIJbWFza19ib29sIgRDYXN0KgkKAnRvGAmgAQISCW1hc2tfY2FzdFonCgptYXNrX3VpbnQ4"
    + "EhkKFwgCEhMKBxIFYmF0Y2gKCBIGZnJhbWVzYiYKCW1hc2tfYm9vbBIZChcICRITCgcSBWJhdGNoCggSBmZyYW1lc0ICEA0="

  private static let numDecoderLayers = 4
  private static let selfKvHeads = 4
  private static let headDim = 128

  // Serializes all ORT session lifecycle & inference access.
  private let runtimeQueue = DispatchQueue(label: "com.openwhispr.cohere.asr", qos: .userInitiated)
  private let stateLock = NSLock()
  private var isTranscribing = false
  private var evictedByMemoryWarning = false
  private var memoryWarningObserver: NSObjectProtocol?

  // Warm runtime state (accessed exclusively on `runtimeQueue`).
  private var env: ORTEnv?
  private var maskCastSession: ORTSession?
  private var encoderSession: ORTSession?
  private var cacheInitSession: ORTSession?
  private var decoderSession: ORTSession?
  private var frontendFloat32: [Float]?
  private var manifest: CohereAudioPipeline.ManifestConfig?
  private var tokenizer: CohereAudioPipeline.Tokenizer?

  deinit {
    if let observer = memoryWarningObserver {
      NotificationCenter.default.removeObserver(observer)
    }
  }

  public func definition() -> ModuleDefinition {
    Name("CohereASR")

    OnCreate { [weak self] in
      self?.registerMemoryWarningObserver()
    }

    OnDestroy { [weak self] in
      guard let self else { return }
      self.unregisterMemoryWarningObserver()
      self.runtimeQueue.sync {
        self.releaseSessionsLocked(evictedByMemoryWarning: false)
      }
    }

    AsyncFunction("isModelDownloaded") { () -> Bool in
      return Self.modelsExist(at: Self.modelDirectory())
    }

    AsyncFunction("modelSpec") { () -> [String: Any] in
      return [
        "manifestUrl": Self.manifestUrl,
        "manifestSha256": Self.manifestSha256,
        "directory": Self.modelDirectory().path,
        "stagingDirectory": Self.stagingDirectory().path,
        "requiredFiles": Self.requiredFiles,
      ]
    }

    AsyncFunction("verifyFileSha256") {
      (fileUri: String, expectedSha256: String, expectedBytes: Double?, promise: Promise) in
      Task.detached(priority: .userInitiated) {
        do {
          let url = Self.fileURL(from: fileUri)
          let byteCount = try expectedBytes.map { try Self.parseByteCount($0, label: "expectedBytes") }
          try CohereBsgzUnpacker.verifyFile(
            at: url,
            expectedSha256: expectedSha256,
            expectedBytes: byteCount
          )
          promise.resolve(nil)
        } catch {
          promise.reject("VERIFY_ERROR", error.localizedDescription)
        }
      }
    }

    AsyncFunction("unpackBsgzFile") {
      (
        srcUri: String,
        destUri: String,
        expectedPackedSha256: String,
        expectedRestoredSha256: String,
        expectedRestoredBytes: Double,
        storageBlockBytes: Int,
        promise: Promise
      ) in
      Task.detached(priority: .userInitiated) {
        do {
          let srcURL = Self.fileURL(from: srcUri)
          let destURL = Self.fileURL(from: destUri)
          let restoredByteCount = try Self.parseByteCount(
            expectedRestoredBytes,
            label: "expectedRestoredBytes"
          )
          try CohereBsgzUnpacker.unpack(
            srcURL: srcURL,
            destURL: destURL,
            expectedPackedSha256: expectedPackedSha256,
            expectedRestoredSha256: expectedRestoredSha256,
            expectedRestoredBytes: restoredByteCount,
            storageBlockBytes: storageBlockBytes
          )
          promise.resolve(nil)
        } catch let error as CohereBsgzUnpacker.UnpackError {
          promise.reject("UNPACK_CORRUPT", error.localizedDescription)
        } catch {
          promise.reject("UNPACK_ERROR", error.localizedDescription)
        }
      }
    }

    AsyncFunction("deleteModel") { (promise: Promise) in
      self.runtimeQueue.async {
        do {
          self.releaseSessionsLocked(evictedByMemoryWarning: false)
          let fm = FileManager.default
          for url in [Self.modelDirectory(), Self.stagingDirectory()]
          where fm.fileExists(atPath: url.path) {
            try fm.removeItem(at: url)
          }
          promise.resolve(nil)
        } catch {
          promise.reject("MODEL_DELETE_ERROR", error.localizedDescription)
        }
      }
    }

    AsyncFunction("modelSizeBytes") { () -> Double in
      Double(
        Self.directorySize(Self.modelDirectory()) + Self.directorySize(Self.stagingDirectory())
      )
    }

    AsyncFunction("prepare") { (promise: Promise) in
      self.runtimeQueue.async {
        do {
          let (loadMs, sizeBytes) = try self.prepareLocked()
          promise.resolve(["loadMs": loadMs, "modelSizeBytes": Double(sizeBytes)])
        } catch {
          promise.reject("PREPARE_ERROR", error.localizedDescription)
        }
      }
    }

    AsyncFunction("transcribe") { (wavUri: String, options: CohereTranscribeOptions, promise: Promise) in
      self.runtimeQueue.async {
        self.stateLock.lock()
        self.isTranscribing = true
        self.stateLock.unlock()
        defer {
          self.stateLock.lock()
          self.isTranscribing = false
          self.stateLock.unlock()
        }

        do {
          if self.encoderSession == nil && self.evictedByMemoryWarning {
            _ = try self.prepareLocked()
          }

          guard
            let maskCast = self.maskCastSession,
            let encoder = self.encoderSession,
            let cacheInit = self.cacheInitSession,
            let decoder = self.decoderSession,
            let frontend = self.frontendFloat32,
            let manifest = self.manifest,
            let tokenizer = self.tokenizer
          else {
            throw NSError(
              domain: "CohereASR", code: 1,
              userInfo: [NSLocalizedDescriptionKey: "prepare() must be called before transcribe"]
            )
          }

          let t0 = CFAbsoluteTimeGetCurrent()
          let audioURL = Self.fileURL(from: wavUri)
          let (samples, audioSeconds) = try CohereAudioPipeline.loadAudioSamples(from: audioURL)
          let promptIds = try CohereAudioPipeline.resolvePromptIds(
            manifest: manifest,
            language: options.language
          )

          let chunks = CohereAudioPipeline.splitLongAudio(
            samples,
            maxChunk: manifest.maxChunkSamples,
            searchSamples: manifest.boundarySearchSamples,
            windowSamples: manifest.energyWindowSamples
          )

          var parts: [String] = []
          for chunk in chunks {
            let text = try autoreleasepool {
              try Self.transcribeChunk(
                samples: chunk,
                frontend: frontend,
                manifest: manifest,
                tokenizer: tokenizer,
                promptIds: promptIds,
                maskCast: maskCast,
                encoder: encoder,
                cacheInit: cacheInit,
                decoder: decoder
              )
            }
            if !text.isEmpty {
              parts.append(text)
            }
          }

          let inferSeconds = CFAbsoluteTimeGetCurrent() - t0
          promise.resolve([
            "text": parts.joined(separator: " "),
            "audioSeconds": audioSeconds,
            "inferMs": inferSeconds * 1000,
            "rtfx": inferSeconds > 0 ? audioSeconds / inferSeconds : 0,
          ])
        } catch {
          promise.reject("TRANSCRIBE_ERROR", error.localizedDescription)
        }
      }
    }

    AsyncFunction("release") { (promise: Promise) in
      self.runtimeQueue.async {
        self.releaseSessionsLocked(evictedByMemoryWarning: false)
        promise.resolve(nil)
      }
    }
  }

  // MARK: - Session Lifecycle

  private func prepareLocked() throws -> (loadMs: Double, modelSizeBytes: UInt64) {
    let dir = Self.modelDirectory()
    guard Self.modelsExist(at: dir) else {
      throw NSError(
        domain: "CohereASR", code: 3,
        userInfo: [
          NSLocalizedDescriptionKey:
            "Model \"Cohere Transcribe 2 Nano\" is not available. Please download it first from Settings."
        ]
      )
    }

    let t0 = CFAbsoluteTimeGetCurrent()
    let manifestData = try Data(contentsOf: dir.appendingPathComponent("manifest.json"))
    let parsedManifest = try JSONDecoder().decode(
      CohereAudioPipeline.ManifestConfig.self,
      from: manifestData
    )

    let frontendData = try Data(contentsOf: dir.appendingPathComponent("frontend.f32"))
    let minFrontendFloats =
      parsedManifest.windowSize + parsedManifest.featureBins * CohereAudioPipeline.fftBins
    guard
      parsedManifest.windowSize > 0,
      parsedManifest.featureBins > 0,
      frontendData.count % MemoryLayout<Float>.size == 0,
      frontendData.count >= minFrontendFloats * MemoryLayout<Float>.size
    else {
      throw NSError(
        domain: "CohereASR", code: 4,
        userInfo: [NSLocalizedDescriptionKey: "Invalid frontend.f32 dimensions or byte length"]
      )
    }

    let floatCount = frontendData.count / MemoryLayout<Float>.size
    var parsedFrontend = [Float](repeating: 0, count: floatCount)
    _ = parsedFrontend.withUnsafeMutableBytes { dst in
      frontendData.copyBytes(to: dst)
    }

    let tokenizerData = try Data(contentsOf: dir.appendingPathComponent("tokenizer.json"))
    let parsedTokenizer = try CohereAudioPipeline.Tokenizer(jsonData: tokenizerData)

    // Release any existing sessions before allocating new ones to avoid a double-RAM spike.
    self.releaseSessionsLocked(evictedByMemoryWarning: false)

    let ortEnv = try ORTEnv(loggingLevel: .warning)
    let maskCast = try Self.createMaskCastSession(env: ortEnv)
    let enc = try Self.createSession(
      env: ortEnv,
      modelPath: dir.appendingPathComponent("encoder/model.onnx").path
    )
    let cacheInit = try Self.createSession(
      env: ortEnv,
      modelPath: dir.appendingPathComponent("cache_init/model.onnx").path
    )
    let dec = try Self.createSession(
      env: ortEnv,
      modelPath: dir.appendingPathComponent("decoder/model.onnx").path
    )

    self.env = ortEnv
    self.maskCastSession = maskCast
    self.encoderSession = enc
    self.cacheInitSession = cacheInit
    self.decoderSession = dec
    self.frontendFloat32 = parsedFrontend
    self.manifest = parsedManifest
    self.tokenizer = parsedTokenizer
    self.evictedByMemoryWarning = false

    let loadMs = (CFAbsoluteTimeGetCurrent() - t0) * 1000
    return (loadMs, Self.directorySize(dir))
  }

  private func releaseSessionsLocked(evictedByMemoryWarning: Bool) {
    maskCastSession = nil
    encoderSession = nil
    cacheInitSession = nil
    decoderSession = nil
    env = nil
    frontendFloat32 = nil
    manifest = nil
    tokenizer = nil
    self.evictedByMemoryWarning = evictedByMemoryWarning
  }

  private func registerMemoryWarningObserver() {
    #if canImport(UIKit)
    stateLock.lock()
    defer { stateLock.unlock() }
    guard memoryWarningObserver == nil else { return }
    memoryWarningObserver = NotificationCenter.default.addObserver(
      forName: UIApplication.didReceiveMemoryWarningNotification,
      object: nil,
      queue: nil
    ) { [weak self] _ in
      guard let self else { return }
      self.stateLock.lock()
      let busy = self.isTranscribing
      self.stateLock.unlock()
      guard !busy else { return }
      self.runtimeQueue.async { [weak self] in
        guard let self else { return }
        self.stateLock.lock()
        let busyNow = self.isTranscribing
        self.stateLock.unlock()
        guard !busyNow, self.encoderSession != nil else { return }
        self.releaseSessionsLocked(evictedByMemoryWarning: true)
      }
    }
    #endif
  }

  private func unregisterMemoryWarningObserver() {
    stateLock.lock()
    let observer = memoryWarningObserver
    memoryWarningObserver = nil
    stateLock.unlock()
    if let observer {
      NotificationCenter.default.removeObserver(observer)
    }
  }

  // MARK: - ONNX Runtime Helpers

  /// Creates an ORTSession using the ARM64 CPU / KleidiAI Execution Provider (matching desktop
  /// `cohereOnnxWorker.js`). CoreML EP is not enabled because Metal GPU execution triggers iOS 26
  /// background SIGABRT during keyboard handoff and fragments 4-bit MatMulNBits graphs and 0-dim
  /// KV-cache inputs.
  private static func createSession(env: ORTEnv, modelPath: String) throws -> ORTSession {
    let threads = Int32(min(4, max(2, ProcessInfo.processInfo.activeProcessorCount / 2)))
    let options = try ORTSessionOptions()
    try options.setIntraOpNumThreads(threads)
    try options.setGraphOptimizationLevel(.all)
    return try ORTSession(env: env, modelPath: modelPath, sessionOptions: options)
  }

  private static func createMaskCastSession(env: ORTEnv) throws -> ORTSession {
    // ORTSession loads from a path only; the graph is held in memory once the session exists.
    let url = FileManager.default.temporaryDirectory
      .appendingPathComponent("cohere-mask-cast-\(UUID().uuidString).onnx")
    try Data(base64Encoded: maskCastModelBase64)!.write(to: url)
    defer { try? FileManager.default.removeItem(at: url) }
    return try createSession(env: env, modelPath: url.path)
  }

  private static func transcribeChunk(
    samples: ArraySlice<Float>,
    frontend: [Float],
    manifest: CohereAudioPipeline.ManifestConfig,
    tokenizer: CohereAudioPipeline.Tokenizer,
    promptIds: [Int],
    maskCast: ORTSession,
    encoder: ORTSession,
    cacheInit: ORTSession,
    decoder: ORTSession
  ) throws -> String {
    let encMask: ORTValue
    let crossFeeds: [String: ORTValue]

    do {
      // Stage 1: Feature extraction + Encoder (scoped so input tensors release immediately).
      let (encHidden, maskOut): (ORTValue, ORTValue) = try autoreleasepool {
        let feat = CohereAudioPipeline.computeFeatures(
          samples: samples,
          frontendFloat32: frontend,
          config: manifest
        )
        if feat.validFrames == 0 {
          throw EmptyChunkSignal()
        }

        let featuresData = NSMutableData(
          bytes: feat.features,
          length: feat.features.count * MemoryLayout<Float>.size
        )
        let featuresTensor = try ORTValue(
          tensorData: featuresData,
          elementType: .float,
          shape: [1, NSNumber(value: feat.totalFrames), NSNumber(value: feat.nMels)]
        )
        let maskData = NSMutableData(bytes: feat.mask, length: feat.mask.count)
        let maskBytes = try ORTValue(
          tensorData: maskData,
          elementType: .uInt8,
          shape: [1, NSNumber(value: feat.totalFrames)]
        )
        let castOut = try maskCast.run(
          withInputs: ["mask_uint8": maskBytes],
          outputNames: ["mask_bool"],
          runOptions: nil
        )
        guard let maskTensor = castOut["mask_bool"] else {
          throw NSError(
            domain: "CohereASR", code: 23,
            userInfo: [NSLocalizedDescriptionKey: "Mask cast did not produce a bool tensor"]
          )
        }

        let encOut = try encoder.run(
          withInputs: [
            "input_features": featuresTensor,
            "input.attention_mask": maskTensor,
          ],
          outputNames: ["last_hidden_state", "output.attention_mask"],
          runOptions: nil
        )

        guard
          let hidden = encOut["last_hidden_state"],
          let mask = encOut["output.attention_mask"]
        else {
          throw NSError(
            domain: "CohereASR", code: 20,
            userInfo: [NSLocalizedDescriptionKey: "Encoder did not produce expected outputs"]
          )
        }
        return (hidden, mask)
      }

      encMask = maskOut

      // Stage 2: Cross-attention KV cache init (scoped so encHidden releases right after).
      crossFeeds = try autoreleasepool {
        var crossOutputNames: Set<String> = []
        for l in 0..<numDecoderLayers {
          crossOutputNames.insert("cache.cross_attention_cache.layers.\(l).keys")
          crossOutputNames.insert("cache.cross_attention_cache.layers.\(l).values")
        }
        let crossOut = try cacheInit.run(
          withInputs: [
            "encoder_outputs.last_hidden_state": encHidden,
            "encoder_outputs.attention_mask": encMask,
          ],
          outputNames: crossOutputNames,
          runOptions: nil
        )

        var feeds: [String: ORTValue] = [:]
        for (name, tensor) in crossOut {
          feeds["input.\(name)"] = tensor
        }
        return feeds
      }
    } catch is EmptyChunkSignal {
      return ""
    }

    // Stage 3: 4-layer KV-cached autoregressive decoder
    var selfFeeds: [String: ORTValue] = [:]
    let emptySelfShape: [NSNumber] = [
      1, NSNumber(value: selfKvHeads), 0, NSNumber(value: headDim),
    ]
    for l in 0..<numDecoderLayers {
      selfFeeds["input.cache.self_attention_cache.layers.\(l).keys"] = try ORTValue(
        tensorData: NSMutableData(),
        elementType: .float,
        shape: emptySelfShape
      )
      selfFeeds["input.cache.self_attention_cache.layers.\(l).values"] = try ORTValue(
        tensorData: NSMutableData(),
        elementType: .float,
        shape: emptySelfShape
      )
    }

    var decoderOutputNames: Set<String> = ["logits"]
    for l in 0..<numDecoderLayers {
      decoderOutputNames.insert("output.cache.self_attention_cache.layers.\(l).keys")
      decoderOutputNames.insert("output.cache.self_attention_cache.layers.\(l).values")
    }

    func step(_ tokenId: Int) throws -> ORTValue {
      try autoreleasepool {
        var idVal = Int64(tokenId)
        let idData = NSMutableData(bytes: &idVal, length: MemoryLayout<Int64>.size)
        let inputIds = try ORTValue(tensorData: idData, elementType: .int64, shape: [1, 1])

        var feeds: [String: ORTValue] = [
          "decoder_input_ids": inputIds,
          "encoder_outputs.attention_mask": encMask,
        ]
        for (k, v) in crossFeeds { feeds[k] = v }
        for (k, v) in selfFeeds { feeds[k] = v }

        let out = try decoder.run(withInputs: feeds, outputNames: decoderOutputNames, runOptions: nil)
        var nextSelf: [String: ORTValue] = [:]
        for l in 0..<numDecoderLayers {
          guard
            let k = out["output.cache.self_attention_cache.layers.\(l).keys"],
            let v = out["output.cache.self_attention_cache.layers.\(l).values"]
          else {
            throw NSError(
              domain: "CohereASR", code: 21,
              userInfo: [NSLocalizedDescriptionKey: "Decoder missing self-attention KV output"]
            )
          }
          nextSelf["input.cache.self_attention_cache.layers.\(l).keys"] = k
          nextSelf["input.cache.self_attention_cache.layers.\(l).values"] = v
        }
        selfFeeds = nextSelf
        guard let logits = out["logits"] else {
          throw NSError(
            domain: "CohereASR", code: 22,
            userInfo: [NSLocalizedDescriptionKey: "Decoder did not produce logits"]
          )
        }
        return logits
      }
    }

    var lastLogits: ORTValue?
    for tokenId in promptIds {
      lastLogits = nil
      lastLogits = try step(tokenId)
    }

    let maxGen = max(0, manifest.maxLength - promptIds.count)
    var generated: [Int] = []
    generated.reserveCapacity(min(maxGen, 256))

    for _ in 0..<maxGen {
      let bestId: Int? = try autoreleasepool {
        guard let logits = lastLogits else { return nil }
        let logitsData = try logits.tensorData() as Data
        return logitsData.withUnsafeBytes { raw in
          CohereAudioPipeline.argmax(raw.bindMemory(to: Float.self))
        }
      }
      lastLogits = nil
      guard let bestId, bestId != manifest.eosTokenId else {
        break
      }
      generated.append(bestId)
      lastLogits = try step(bestId)
    }

    return tokenizer.decode(generated)
  }

  private struct EmptyChunkSignal: Error {}

  private static func parseByteCount(_ value: Double, label: String) throws -> UInt64 {
    guard value.isFinite && value >= 0 && value < Double(UInt64.max) else {
      throw NSError(
        domain: "CohereASR", code: 5,
        userInfo: [NSLocalizedDescriptionKey: "Invalid \(label): \(value)"]
      )
    }
    return UInt64(value)
  }

  // MARK: - Storage Helpers

  private static var appGroupId: String {
    "group.\(Bundle.main.bundleIdentifier ?? "com.gizmolabs.openwhispr")"
  }

  private static func speechModelsRoot() -> URL {
    let fm = FileManager.default
    let base: URL
    if let container = fm.containerURL(forSecurityApplicationGroupIdentifier: appGroupId) {
      base = container
        .appendingPathComponent("Library", isDirectory: true)
        .appendingPathComponent("Application Support", isDirectory: true)
        .appendingPathComponent("SpeechModels", isDirectory: true)
    } else {
      let appSupport = fm.urls(for: .applicationSupportDirectory, in: .userDomainMask).first!
      base = appSupport.appendingPathComponent("SpeechModels", isDirectory: true)
    }
    if !fm.fileExists(atPath: base.path) {
      try? fm.createDirectory(at: base, withIntermediateDirectories: true)
    }
    var mutable = base
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try? mutable.setResourceValues(values)
    return base
  }

  private static func modelDirectory() -> URL {
    speechModelsRoot().appendingPathComponent(modelFolderName, isDirectory: true)
  }

  private static func stagingDirectory() -> URL {
    URL(fileURLWithPath: modelDirectory().path + stagingSuffix, isDirectory: true)
  }

  private static func modelsExist(at dir: URL) -> Bool {
    let fm = FileManager.default
    return requiredFiles.allSatisfy { rel in
      fm.fileExists(atPath: dir.appendingPathComponent(rel).path)
    }
  }

  private static func fileURL(from uriOrPath: String) -> URL {
    if uriOrPath.hasPrefix("file://") {
      if let url = URL(string: uriOrPath), url.isFileURL {
        return url
      }
      return URL(fileURLWithPath: String(uriOrPath.dropFirst(7)))
    }
    return URL(fileURLWithPath: uriOrPath)
  }

  private static func directorySize(_ dir: URL) -> UInt64 {
    let fm = FileManager.default
    guard let en = fm.enumerator(at: dir, includingPropertiesForKeys: [.fileSizeKey, .isRegularFileKey])
    else { return 0 }
    var total: UInt64 = 0
    for case let url as URL in en {
      let values = try? url.resourceValues(forKeys: [.fileSizeKey, .isRegularFileKey])
      if values?.isRegularFile == true, let size = values?.fileSize { total += UInt64(size) }
    }
    return total
  }
}
