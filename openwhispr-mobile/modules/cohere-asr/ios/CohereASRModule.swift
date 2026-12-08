import ExpoModulesCore
import Foundation
import onnxruntime_objc

struct CohereTranscribeOptions: Record {
  @Field var language: String? = nil
  @Field var transcriptMode: String? = nil
}

/// On-device Cohere Transcribe 2 Nano runtime using ONNX Runtime 1.24 + CoreML Execution Provider
/// (with graceful fallback to ARM64 NEON/KleidiAI CPU for 4-bit MatMulNBits subgraphs) and
/// Accelerate/vDSP log-Mel feature extraction. Runs the full encoder -> cache_init -> 4-layer
/// KV-cached autoregressive decoder loop natively in Swift so there are zero per-token JS bridge
/// round trips.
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

  private static let numDecoderLayers = 4
  private static let selfKvHeads = 4
  private static let headDim = 128

  // Warm runtime state (serialized by JS LocalCohereService).
  private var env: ORTEnv?
  private var encoderSession: ORTSession?
  private var cacheInitSession: ORTSession?
  private var decoderSession: ORTSession?
  private var frontendFloat32: [Float]?
  private var manifest: CohereAudioPipeline.ManifestConfig?
  private var tokenizer: CohereAudioPipeline.Tokenizer?

  public func definition() -> ModuleDefinition {
    Name("CohereASR")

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
          try CohereBsgzUnpacker.verifyFile(
            at: url,
            expectedSha256: expectedSha256,
            expectedBytes: expectedBytes.map { UInt64($0) }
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
          try CohereBsgzUnpacker.unpack(
            srcURL: srcURL,
            destURL: destURL,
            expectedPackedSha256: expectedPackedSha256,
            expectedRestoredSha256: expectedRestoredSha256,
            expectedRestoredBytes: UInt64(expectedRestoredBytes),
            storageBlockBytes: storageBlockBytes
          )
          promise.resolve(nil)
        } catch {
          promise.reject("UNPACK_ERROR", error.localizedDescription)
        }
      }
    }

    AsyncFunction("deleteModel") { (promise: Promise) in
      Task {
        do {
          self.releaseSessions()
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
      Task.detached(priority: .userInitiated) {
        do {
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
          let floatCount = frontendData.count / MemoryLayout<Float>.size
          var parsedFrontend = [Float](repeating: 0, count: floatCount)
          _ = parsedFrontend.withUnsafeMutableBytes { dst in
            frontendData.copyBytes(to: dst)
          }

          let tokenizerData = try Data(contentsOf: dir.appendingPathComponent("tokenizer.json"))
          let parsedTokenizer = try CohereAudioPipeline.Tokenizer(jsonData: tokenizerData)

          let ortEnv = try ORTEnv(loggingLevel: .warning)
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

          self.releaseSessions()
          self.env = ortEnv
          self.encoderSession = enc
          self.cacheInitSession = cacheInit
          self.decoderSession = dec
          self.frontendFloat32 = parsedFrontend
          self.manifest = parsedManifest
          self.tokenizer = parsedTokenizer

          let loadMs = (CFAbsoluteTimeGetCurrent() - t0) * 1000
          promise.resolve(["loadMs": loadMs, "modelSizeBytes": Double(Self.directorySize(dir))])
        } catch {
          promise.reject("PREPARE_ERROR", error.localizedDescription)
        }
      }
    }

    AsyncFunction("transcribe") { (wavUri: String, options: CohereTranscribeOptions, promise: Promise) in
      Task.detached(priority: .userInitiated) {
        do {
          guard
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
            language: options.language,
            transcriptMode: options.transcriptMode ?? "clean"
          )

          let chunks = CohereAudioPipeline.splitLongAudio(
            samples,
            maxChunk: manifest.maxChunkSamples,
            searchSamples: manifest.boundarySearchSamples,
            windowSamples: manifest.energyWindowSamples
          )

          var parts: [String] = []
          for chunk in chunks {
            let text = try Self.transcribeChunk(
              samples: chunk,
              frontend: frontend,
              manifest: manifest,
              tokenizer: tokenizer,
              promptIds: promptIds,
              encoder: encoder,
              cacheInit: cacheInit,
              decoder: decoder
            )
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

    AsyncFunction("release") { () in
      self.releaseSessions()
    }
  }

  // MARK: - ONNX Runtime Helpers

  /// Creates an ORTSession trying CoreML Execution Provider first (to accelerate supported ops on
  /// ANE/GPU), falling back cleanly to optimized ARM64 CPU/KleidiAI kernels if CoreML EP rejects
  /// a quantized subgraph (such as 4-bit MatMulNBits).
  private static func createSession(env: ORTEnv, modelPath: String) throws -> ORTSession {
    let threads = Int32(min(4, max(2, ProcessInfo.processInfo.activeProcessorCount / 2)))

    let coreMlOptions = try ORTSessionOptions()
    try coreMlOptions.setIntraOpNumThreads(threads)
    try coreMlOptions.setGraphOptimizationLevel(.all)
    let epOptions = ORTCoreMLExecutionProviderOptions()
    epOptions.useCPUOnly = false
    epOptions.enableOnSubgraphs = true
    epOptions.onlyEnableForDevicesWithANE = false
    do {
      try coreMlOptions.appendCoreMLExecutionProvider(with: epOptions)
      return try ORTSession(env: env, modelPath: modelPath, sessionOptions: coreMlOptions)
    } catch {
      NSLog(
        "[CohereASR] CoreML EP unavailable for %@ (%@); falling back to ARM64 CPU EP",
        (modelPath as NSString).lastPathComponent,
        error.localizedDescription
      )
      let cpuOptions = try ORTSessionOptions()
      try cpuOptions.setIntraOpNumThreads(threads)
      try cpuOptions.setGraphOptimizationLevel(.all)
      return try ORTSession(env: env, modelPath: modelPath, sessionOptions: cpuOptions)
    }
  }

  private static func transcribeChunk(
    samples: ArraySlice<Float>,
    frontend: [Float],
    manifest: CohereAudioPipeline.ManifestConfig,
    tokenizer: CohereAudioPipeline.Tokenizer,
    promptIds: [Int],
    encoder: ORTSession,
    cacheInit: ORTSession,
    decoder: ORTSession
  ) throws -> String {
    let feat = CohereAudioPipeline.computeFeatures(
      samples: samples,
      frontendFloat32: frontend,
      config: manifest
    )
    if feat.validFrames == 0 {
      return ""
    }

    // Stage 1: Encoder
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
    let maskTensor = try ORTValue(
      tensorData: maskData,
      elementType: .boolean,
      shape: [1, NSNumber(value: feat.totalFrames)]
    )

    let encOut = try encoder.run(
      withInputs: [
        "input_features": featuresTensor,
        "input.attention_mask": maskTensor,
      ],
      outputNames: ["last_hidden_state", "output.attention_mask"],
      runOptions: nil
    )

    guard
      let encHidden = encOut["last_hidden_state"],
      let encMask = encOut["output.attention_mask"]
    else {
      throw NSError(
        domain: "CohereASR", code: 20,
        userInfo: [NSLocalizedDescriptionKey: "Encoder did not produce expected outputs"]
      )
    }

    // Stage 2: Cross-attention KV cache init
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

    var crossFeeds: [String: ORTValue] = [:]
    for (name, tensor) in crossOut {
      crossFeeds["input.\(name)"] = tensor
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

    var lastLogits: ORTValue?
    for tokenId in promptIds {
      lastLogits = try step(tokenId)
    }

    let maxGen = max(0, manifest.maxLength - promptIds.count)
    var generated: [Int] = []
    generated.reserveCapacity(min(maxGen, 256))

    for _ in 0..<maxGen {
      guard let logits = lastLogits else { break }
      let logitsData = try logits.tensorData() as Data
      let bestId = logitsData.withUnsafeBytes { raw in
        CohereAudioPipeline.argmax(raw.bindMemory(to: Float.self))
      }
      if bestId == manifest.eosTokenId {
        break
      }
      generated.append(bestId)
      lastLogits = try step(bestId)
    }

    return tokenizer.decode(generated)
  }

  private func releaseSessions() {
    encoderSession = nil
    cacheInitSession = nil
    decoderSession = nil
    env = nil
    frontendFloat32 = nil
    manifest = nil
    tokenizer = nil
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
