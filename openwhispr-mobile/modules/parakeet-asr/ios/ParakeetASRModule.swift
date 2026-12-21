import AVFoundation
import CoreML
import ExpoModulesCore
import FluidAudio
import UIKit

/// Options for a single transcription run. Memory sampling is benchmark-only — the production
/// dictation path must not pay the sampler-thread cost.
struct ParakeetTranscribeOptions: Record {
  @Field var language: String? = nil
  @Field var tokenTimings: Bool = false
  @Field var sampleMemory: Bool = false
}

// Production wrapper around FluidAudio's Parakeet TDT & OpenWhispr Ribbon 1 CoreML/ANE batch ASR
// (plus dev-only benchmark memory probes). JS-side callers (LocalParakeetService) serialize
// prepare/transcribe/release/deleteModel on an operation chain, so the warm AsrManager is held as
// plain instance state.
//
// Verified against patched FluidAudio 0.18.5 (scripts/ensure-patched-fluidaudio.js):
//   - Offline MLModel loading: never calls FluidAudio's download-on-failure loader.
//   - Ribbon 1 loads as v3 with an 8,198-token vocabulary, so its blank ID follows the
//     vocabulary; the patch keeps it. Parakeet v2, v3 and the 110M keep FluidAudio's own blank ID.
//   - Weights live in the App Group (SharedSpeechModels) so the iOS keyboard extension shares them.
public class ParakeetASRModule: Module {
  // int8 is the only precision we ship (applies to v3 only; v2 and the 110M ignore it). One constant so a
  // future int4 experiment is a one-line change across modelSpec/exists/load.
  private static let encoderPrecision: ParakeetEncoderPrecision = .int8

  // Pinned OpenWhispr Ribbon 1 CoreML ANE archive (matches desktop parakeetCoreMlCatalog.js).
  private static let ribbon1ZipUrl =
    "https://huggingface.co/OpenWhispr/ribbon-1/resolve/ba14e13d579ab6c5966abcd178a82bf4487cad90/coreml/openwhispr-ribbon-1-coreml.zip"
  private static let ribbon1ZipSha256 =
    "7b543746c1877056b2f9e1ea4c89febb7f68a75bd50ed5211d57f68bd212ba72"
  private static let ribbon1ZipExpectedBytes: Double = 556_001_729
  private static let ribbon1ArchiveRoot = "openwhispr-ribbon-1-coreml"
  private static let ribbon1RequiredEntries: [String] = [
    ModelNames.ASR.preprocessorFile,
    ModelNames.ASR.encoderFile,
    ModelNames.ASR.decoderFile,
    ModelNames.ASR.jointV3File,
    ModelNames.ASR.vocabularyFile,
  ]

  // Warm state: a loaded manager kept between runs so dictation pays load cost once, not per clip.
  private var asr: AsrManager?
  private var loadedSlot: SpeechModelSlot?
  // Standalone sampler used to bracket the Whisper benchmark run (driven from JS) with the SAME
  // probe as Parakeet.
  private let externalSampler = PeakSampler()
  private let fastDownloader = FastModelDownloader()

  public func definition() -> ModuleDefinition {
    Name("ParakeetASR")

    Events("onDownloadProgress")

    // --- Model management (consent-gated in JS, mirroring the diarization module) ---

    AsyncFunction("isModelDownloaded") { (version: String) -> Bool in
      let slot = try Self.parseSlot(version)
      Self.migrateLegacyModels()
      return Self.modelsExist(at: Self.modelDirectory(for: slot), slot: slot)
    }

    // Everything the JS downloader needs to fetch a model into the exact layout prepare() expects.
    AsyncFunction("modelSpec") { (version: String) -> [String: Any] in
      let slot = try Self.parseSlot(version)
      Self.migrateLegacyModels()
      let dir = Self.modelDirectory(for: slot).path
      let staging = Self.stagingDirectory(for: slot).path

      if slot == .ribbon1 {
        return [
          "kind": "zip",
          "repo": "OpenWhispr/ribbon-1",
          "url": Self.ribbon1ZipUrl,
          "sha256": Self.ribbon1ZipSha256,
          "expectedSizeBytes": Self.ribbon1ZipExpectedBytes,
          "archiveRoot": Self.ribbon1ArchiveRoot,
          "directory": dir,
          "stagingDirectory": staging,
          "entries": Self.ribbon1RequiredEntries,
        ]
      }

      let repo: Repo
      let bundles: Set<String>
      switch slot.asrModelVersion {
      case .v3:
        repo = .parakeetV3
        bundles = ModelNames.ASR.requiredModelsV3(precision: Self.encoderPrecision)
      case .tdtCtc110m:
        // The 110M model fuses the encoder into Preprocessor.mlmodelc, so it has no Encoder bundle.
        repo = .parakeetTdtCtc110m
        bundles = ModelNames.ASR.requiredModelsFused
      default:
        repo = .parakeetV2
        bundles = ModelNames.ASR.requiredModels
      }
      return [
        "kind": "hf-tree",
        "repo": repo.remotePath,
        "directory": dir,
        "stagingDirectory": staging,
        "entries": bundles.sorted() + [ModelNames.ASR.vocabularyFile],
      ]
    }

    // Verify SHA-256 of a downloaded zip archive, stream-extract it into staging, check all
    // required CoreML bundles + vocabulary are present, and atomically swap into the install dir.
    AsyncFunction("installZipArchive") {
      (zipUri: String, version: String, expectedSha256: String?, archiveRoot: String?, promise: Promise) in
      Task.detached(priority: .userInitiated) {
        let fm = FileManager.default
        var extractDirToClean: URL?
        do {
          let slot = try Self.parseSlot(version)
          // Only Ribbon 1 ships as an archive, and only its hash is pinned here; nothing is
          // extracted on a hash JS supplies alone.
          guard slot == .ribbon1 else {
            throw NSError(
              domain: "ParakeetASR", code: 8,
              userInfo: [
                NSLocalizedDescriptionKey: "Model \(version) is not installed from an archive."
              ])
          }
          if let provided = expectedSha256?.trimmingCharacters(in: .whitespacesAndNewlines).lowercased(),
            !provided.isEmpty, provided != Self.ribbon1ZipSha256
          {
            throw ZipArchiveExtractor.ExtractionError.sha256Mismatch(
              expected: Self.ribbon1ZipSha256, actual: provided
            )
          }

          let zipURL = Self.fileURL(from: zipUri)
          let installDir = Self.modelDirectory(for: slot)
          let stagingDir = Self.stagingDirectory(for: slot)
          let extractDir = stagingDir.appendingPathComponent("extracted", isDirectory: true)
          extractDirToClean = extractDir

          if fm.fileExists(atPath: extractDir.path) {
            try fm.removeItem(at: extractDir)
          }

          try ZipArchiveExtractor.extract(
            zipURL: zipURL,
            to: extractDir,
            expectedSha256: Self.ribbon1ZipSha256,
            archiveRoot: archiveRoot
          )

          guard Self.modelsExist(at: extractDir, slot: slot) else {
            throw NSError(
              domain: "ParakeetASR", code: 4,
              userInfo: [
                NSLocalizedDescriptionKey:
                  "Downloaded \(version) archive is missing required CoreML model files."
              ]
            )
          }

          try fm.createDirectory(
            at: installDir.deletingLastPathComponent(),
            withIntermediateDirectories: true
          )
          if fm.fileExists(atPath: installDir.path) {
            _ = try fm.replaceItemAt(installDir, withItemAt: extractDir)
          } else {
            try fm.moveItem(at: extractDir, to: installDir)
          }
          extractDirToClean = nil
          try? fm.removeItem(at: stagingDir)
          promise.resolve(nil)
        } catch {
          if let extractDir = extractDirToClean {
            try? fm.removeItem(at: extractDir)
          }
          // A bad archive is reported apart from other failures (no space, a failed move), so JS
          // re-downloads only what cannot install from the staged file.
          let missingFiles = (error as NSError).domain == "ParakeetASR" && (error as NSError).code == 4
          let corrupt = error is ZipArchiveExtractor.ExtractionError || missingFiles
          promise.reject(
            corrupt ? "ARCHIVE_CORRUPT" : "ARCHIVE_INSTALL_ERROR", error.localizedDescription)
        }
      }
    }

    AsyncFunction("verifyFileSha256") {
      (filePath: String, expectedSha256: String, expectedBytes: Double?, promise: Promise) in
      Task.detached(priority: .userInitiated) {
        do {
          let url = Self.fileURL(from: filePath)
          let normalizedSha = expectedSha256
            .trimmingCharacters(in: .whitespacesAndNewlines)
            .lowercased()
          guard !normalizedSha.isEmpty else {
            throw NSError(
              domain: "ParakeetASR", code: 5,
              userInfo: [NSLocalizedDescriptionKey: "Expected SHA-256 must not be empty."]
            )
          }
          if let expectedBytes {
            guard expectedBytes.isFinite, expectedBytes >= 0, expectedBytes <= Double(Int64.max) else {
              throw NSError(
                domain: "ParakeetASR", code: 6,
                userInfo: [NSLocalizedDescriptionKey: "Invalid expected byte count: \(expectedBytes)."]
              )
            }
            let expectedSize = UInt64(expectedBytes)
            let attrs = try FileManager.default.attributesOfItem(atPath: url.path)
            let actualSize = (attrs[.size] as? NSNumber)?.uint64Value ?? 0
            guard actualSize == expectedSize else {
              throw NSError(
                domain: "ParakeetASR", code: 7,
                userInfo: [
                  NSLocalizedDescriptionKey:
                    "File size mismatch for \(url.lastPathComponent) (expected \(expectedSize) bytes, got \(actualSize))."
                ]
              )
            }
          }
          let actualSha = try ZipArchiveExtractor.sha256Hex(of: url)
          guard actualSha == normalizedSha else {
            throw ZipArchiveExtractor.ExtractionError.sha256Mismatch(
              expected: normalizedSha, actual: actualSha
            )
          }
          promise.resolve(nil)
        } catch {
          promise.reject("VERIFY_ERROR", error.localizedDescription)
        }
      }
    }

    AsyncFunction("cleanupModelsDirectory") { () -> String in
      return try SharedSpeechModels.cleanupModelsDirectory().path
    }

    AsyncFunction("downloadFile") {
      (id: String, url: String, destinationUri: String, expectedBytes: Double?, promise: Promise) in
      let expectedInt64: Int64?
      if let expectedBytes {
        guard expectedBytes.isFinite, expectedBytes >= 0, expectedBytes < Double(Int64.max) else {
          promise.reject("INVALID_ARGUMENT", "Invalid expected byte count: \(expectedBytes).")
          return
        }
        expectedInt64 = Int64(expectedBytes)
      } else {
        expectedInt64 = nil
      }
      let destinationURL = Self.fileURL(from: destinationUri)
      Task.detached(priority: .userInitiated) { [weak self] in
        guard let self else {
          promise.reject("CANCELLED", "Download cancelled.")
          return
        }
        let bgTask = await BackgroundTaskGuard.begin(name: "OpenWhisprModelDownload") {
          self.fastDownloader.pauseForBackground(id: id)
        }
        defer {
          bgTask.endOnce()
        }
        if bgTask.isExpired {
          promise.reject(
            FastModelDownloader.DownloadError.backgroundPaused.code,
            FastModelDownloader.DownloadError.backgroundPaused.localizedDescription
          )
          return
        }
        do {
          try await self.fastDownloader.download(
            id: id,
            urlString: url,
            destination: destinationURL,
            expectedBytes: expectedInt64
          ) { [weak self] bytesWritten, totalBytes in
            self?.sendEvent(
              "onDownloadProgress",
              [
                "id": id,
                "bytesWritten": Double(bytesWritten),
                "totalBytes": Double(totalBytes),
              ]
            )
          }
          promise.resolve(nil)
        } catch let error as FastModelDownloader.DownloadError {
          promise.reject(error.code, error.localizedDescription)
        } catch {
          promise.reject("DOWNLOAD_ERROR", error.localizedDescription)
        }
      }
    }

    AsyncFunction("cancelDownload") { (id: String, promise: Promise) in
      Task {
        await self.fastDownloader.cancel(id: id)
        promise.resolve(nil)
      }
    }

    AsyncFunction("existingCleanupModelsDirectory") { () -> String? in
      return SharedSpeechModels.existingCleanupModelsDirectory()?.path
    }

    AsyncFunction("deleteModel") { (version: String, promise: Promise) in
      Task {
        do {
          let slot = try Self.parseSlot(version)
          if self.loadedSlot == slot { await self.releaseManager() }
          let dir = Self.modelDirectory(for: slot)
          if FileManager.default.fileExists(atPath: dir.path) {
            try FileManager.default.removeItem(at: dir)
          }
          // A failed or cancelled download leaves partial weights in the JS staging sibling;
          // "Delete model" is the only thing that reclaims them.
          let staging = Self.stagingDirectory(for: slot)
          if FileManager.default.fileExists(atPath: staging.path) {
            try FileManager.default.removeItem(at: staging)
          }
          SharedSpeechModels.removeLegacy(slot: slot)
          promise.resolve(nil)
        } catch {
          promise.reject("MODEL_DELETE_ERROR", error.localizedDescription)
        }
      }
    }

    // On-disk footprint of this version: installed weights plus anything a previous attempt left
    // staged. Includes the staged partial download so the reported footprint matches what
    // deleteModel reclaims. Bytes as a Double (safe: sizes are far under 2^53). Returns 0 if
    // nothing is downloaded or staged for this version.
    AsyncFunction("modelSizeBytes") { (version: String) -> Double in
      let slot = try Self.parseSlot(version)
      return Double(
        Self.directorySize(Self.modelDirectory(for: slot))
          + Self.directorySize(Self.stagingDirectory(for: slot)))
    }

    // Device context for the benchmark screen so results are interpretable across hardware.
    AsyncFunction("deviceInfo") { () -> [String: Any] in
      return [
        "model": Self.deviceIdentifier(),
        "totalMemoryBytes": Double(ProcessInfo.processInfo.physicalMemory),
        "osVersion": UIDevice.current.systemVersion,
      ]
    }

    // --- Engine lifecycle + transcription ---

    // Load already-downloaded weights + build the warm AsrManager on ANE (100% offline). The
    // first load after a download is where CoreML's one-time ANE compile happens (~seconds), and
    // the download UI owns that wait ("Preparing model…") — a dictation tap must never pay it.
    AsyncFunction("prepare") { (version: String, promise: Promise) in
      Task {
        do {
          let slot = try Self.parseSlot(version)
          Self.migrateLegacyModels()
          let dir = Self.modelDirectory(for: slot)
          guard Self.modelsExist(at: dir, slot: slot) else {
            throw NSError(
              domain: "ParakeetASR", code: 3,
              userInfo: [
                NSLocalizedDescriptionKey:
                  "Model \(version) is not downloaded. Please download it first."
              ])
          }
          if self.loadedSlot != nil {
            await self.releaseManager()
          }
          let t0 = CFAbsoluteTimeGetCurrent()
          let models = try await Task.detached(priority: .userInitiated) {
            try Self.loadModelsOffline(from: dir, slot: slot)
          }.value
          let blankId =
            slot == .ribbon1 ? (models.vocabulary.keys.max() ?? -1) + 1 : models.version.blankId
          let manager = AsrManager(config: ASRConfig(tdtConfig: TdtConfig(blankId: blankId)))
          try await manager.loadModels(models)
          let loadMs = (CFAbsoluteTimeGetCurrent() - t0) * 1000

          self.asr = manager
          self.loadedSlot = slot

          promise.resolve(["loadMs": loadMs, "modelSizeBytes": Double(Self.directorySize(dir))])
        } catch {
          promise.reject("PREPARE_ERROR", error.localizedDescription)
        }
      }
    }

    // One transcription on the already-prepared warm manager.
    AsyncFunction("transcribe") {
      (wavUri: String, version: String, options: ParakeetTranscribeOptions, promise: Promise) in
      Task {
        do {
          let slot = try Self.parseSlot(version)
          guard let manager = self.asr, self.loadedSlot == slot else {
            throw NSError(
              domain: "ParakeetASR", code: 1,
              userInfo: [
                NSLocalizedDescriptionKey:
                  "prepare(\(version)) must be called before transcribe"
              ])
          }
          let url = Self.fileURL(from: wavUri)
          let audioSeconds = Self.wavDurationSeconds(url) ?? 0

          var sampler: PeakSampler?
          if options.sampleMemory {
            sampler = PeakSampler()
            sampler?.start()
          }
          // The decoder state's shape follows the model: two LSTM layers, one for the 110M.
          var state = TdtDecoderState.make(decoderLayers: slot.asrModelVersion.decoderLayers)
          // Unknown codes fall back to nil (auto language ID).
          let language: Language? =
            slot.supportsLanguageHint ? options.language.flatMap { Language(rawValue: $0) } : nil
          let result = try await manager.transcribe(url, decoderState: &state, language: language)
          let mem = sampler?.stop()

          let inferSeconds = result.processingTime
          var payload: [String: Any] = [
            "text": result.text,
            "confidence": Double(result.confidence),
            "rtfx": inferSeconds > 0 ? audioSeconds / inferSeconds : 0,
            "inferMs": inferSeconds * 1000,
            "audioSeconds": audioSeconds,
          ]
          if options.tokenTimings {
            payload["tokenTimings"] = (result.tokenTimings ?? []).map { timing in
              [
                "token": timing.token,
                "startTime": timing.startTime,
                "endTime": timing.endTime,
                "confidence": Double(timing.confidence),
              ]
            }
          }
          if let mem {
            payload["peakBytes"] = Double(mem.peak)
            payload["baselineBytes"] = Double(mem.baseline)
            payload["minAvailableBytes"] = Double(mem.minAvailable)
          }
          promise.resolve(payload)
        } catch {
          promise.reject("TRANSCRIBE_ERROR", error.localizedDescription)
        }
      }
    }

    // Release the warm manager + its CoreML models (frees ~600 MB when another engine or the
    // system needs the memory; also how JS-side cancellation discards an in-flight engine).
    AsyncFunction("release") { (promise: Promise) in
      Task {
        await self.releaseManager()
        promise.resolve(nil)
      }
    }

    // --- Memory probe exposed for the Whisper benchmark run (measured with the identical sampler) ---

    AsyncFunction("startMemorySampling") { () in
      self.externalSampler.start()
    }

    AsyncFunction("stopMemorySampling") { () -> [String: Any] in
      let mem = self.externalSampler.stop()
      return [
        "peakBytes": Double(mem.peak),
        "baselineBytes": Double(mem.baseline),
        "minAvailableBytes": Double(mem.minAvailable),
      ]
    }
  }

  // MARK: - Helpers

  // AsrManager is an actor, so cleanup() is actor-isolated and must be awaited.
  private func releaseManager() async {
    await asr?.cleanup()
    asr = nil
    loadedSlot = nil
  }

  private static func parseSlot(_ s: String) throws -> SpeechModelSlot {
    guard let slot = SpeechModelSlot(rawValue: s) else {
      throw NSError(
        domain: "ParakeetASR", code: 2,
        userInfo: [
          NSLocalizedDescriptionKey: "Unknown model version '\(s)' (expected v2, v3, ribbon-1, or 110m)"
        ])
    }
    return slot
  }

  private static func modelsExist(at dir: URL, slot: SpeechModelSlot) -> Bool {
    if slot == .ribbon1 {
      let fm = FileManager.default
      return ribbon1RequiredEntries.allSatisfy { entry in
        fm.fileExists(atPath: dir.appendingPathComponent(entry).path)
      }
    }
    return AsrModels.modelsExist(
      at: dir, version: slot.asrModelVersion, encoderPrecision: Self.encoderPrecision)
  }

  private static func loadModelsOffline(from dir: URL, slot: SpeechModelSlot) throws -> AsrModels {
    func loadBundle(_ name: String, units: MLComputeUnits) throws -> MLModel {
      let config = AsrModels.defaultConfiguration()
      config.computeUnits = units
      return try MLModel(contentsOf: dir.appendingPathComponent(name), configuration: config)
    }
    let vocabularyURL = dir.appendingPathComponent(ModelNames.ASR.vocabularyFile)

    let encoderFile: String
    let jointFile: String
    switch slot {
    case .v2:
      encoderFile = ModelNames.ASR.encoderFile
      jointFile = ModelNames.ASR.jointFile
    case .v3:
      encoderFile = Self.encoderPrecision.encoderFileName
      jointFile = ModelNames.ASR.jointV3File
    case .ribbon1:
      encoderFile = ModelNames.ASR.encoderFile
      jointFile = ModelNames.ASR.jointV3File
    case .tdtCtc110m:
      // Preprocessor.mlmodelc holds the conformer encoder too, so it runs on the Neural Engine
      // (where FluidAudio's own loader places it) and there is no separate encoder.
      return AsrModels(
        encoder: nil,
        preprocessor: try loadBundle(ModelNames.ASR.preprocessorFile, units: .cpuAndNeuralEngine),
        decoder: try loadBundle(ModelNames.ASR.decoderFile, units: .cpuAndNeuralEngine),
        joint: try loadBundle(ModelNames.ASR.jointFile, units: .cpuAndNeuralEngine),
        configuration: AsrModels.defaultConfiguration(),
        vocabulary: try loadVocabulary(vocabularyURL),
        version: slot.asrModelVersion
      )
    }

    let preprocessor = try loadBundle(ModelNames.ASR.preprocessorFile, units: .cpuOnly)
    let encoder = try loadBundle(encoderFile, units: .cpuAndNeuralEngine)
    let decoder = try loadBundle(ModelNames.ASR.decoderFile, units: .cpuAndNeuralEngine)
    let joint = try loadBundle(jointFile, units: .cpuAndNeuralEngine)
    let vocabulary = try loadVocabulary(vocabularyURL)

    return AsrModels(
      encoder: encoder,
      preprocessor: preprocessor,
      decoder: decoder,
      joint: joint,
      configuration: AsrModels.defaultConfiguration(),
      vocabulary: vocabulary,
      version: slot.asrModelVersion
    )
  }

  private static func loadVocabulary(_ url: URL) throws -> [Int: String] {
    guard
      let entries = try JSONSerialization.jsonObject(with: Data(contentsOf: url)) as? [String: String]
    else {
      throw CocoaError(.fileReadCorruptFile)
    }
    var vocabulary: [Int: String] = [:]
    vocabulary.reserveCapacity(entries.count)
    for (key, token) in entries {
      if let id = Int(key) {
        vocabulary[id] = token
      }
    }
    return vocabulary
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

  private static func wavDurationSeconds(_ url: URL) -> Double? {
    guard let file = try? AVAudioFile(forReading: url) else { return nil }
    let sampleRate = file.processingFormat.sampleRate
    guard sampleRate > 0 else { return nil }
    return Double(file.length) / sampleRate
  }

  /// Same id `AppGroupStorageModule` builds, so the app, its modules and the keyboard extension
  /// all read one container.
  private static var appGroupId: String {
    "group.\(Bundle.main.bundleIdentifier ?? "com.gizmolabs.openwhispr")"
  }

  /// Where a model's weights are installed and loaded from (see SharedSpeechModels).
  private static func modelDirectory(for slot: SpeechModelSlot) -> URL {
    SharedSpeechModels.resolvedDirectory(for: slot, appGroupId: appGroupId)
  }

  /// Where the JS downloader stages an in-progress transfer: a sibling of the install directory
  /// (SharedSpeechModels defines the suffix), so its final move is a same-volume rename. JS reads
  /// the path from `modelSpec` instead of rebuilding it. Staging is kept between attempts so
  /// completed files are reused, which also means a failed run leaves it behind.
  private static func stagingDirectory(for slot: SpeechModelSlot) -> URL {
    SharedSpeechModels.resolvedStagingDirectory(for: slot, appGroupId: appGroupId)
  }

  /// Moves weights an earlier build kept in the app's own container into the App Group. Once
  /// migrated it costs a few file checks per version, so every entry point can call it.
  private static func migrateLegacyModels() {
    for v in [AsrModelVersion.v2, .v3] {
      SharedSpeechModels.migrateLegacy(version: v, appGroupId: appGroupId)
    }
  }

  /// Recursive sum of on-disk allocated file sizes under `dir` (`.mlmodelc` are directories of
  /// weight files; `.totalFileAllocatedSizeKey` avoids counting sparse `ftruncate` holes).
  private static func directorySize(_ dir: URL) -> UInt64 {
    let fm = FileManager.default
    let keys: [URLResourceKey] = [.totalFileAllocatedSizeKey, .fileSizeKey, .isRegularFileKey]
    guard let en = fm.enumerator(at: dir, includingPropertiesForKeys: keys)
    else { return 0 }
    var total: UInt64 = 0
    for case let url as URL in en {
      let values = try? url.resourceValues(forKeys: Set(keys))
      if values?.isRegularFile == true,
        let size = values?.totalFileAllocatedSize ?? values?.fileSize
      {
        total += UInt64(max(0, size))
      }
    }
    return total
  }

  private static func deviceIdentifier() -> String {
    var sysinfo = utsname()
    uname(&sysinfo)
    let mirror = Mirror(reflecting: sysinfo.machine)
    return mirror.children.reduce(into: "") { result, element in
      guard let value = element.value as? Int8, value != 0 else { return }
      result.append(Character(UnicodeScalar(UInt8(value))))
    }
  }
}

/// Ensures `UIApplication.shared.endBackgroundTask(_:)` is invoked at most once even when both the
/// iOS expiration handler and the download completion `defer` race.
private final class BackgroundTaskGuard: @unchecked Sendable {
  private let lock = NSLock()
  private var taskId: UIBackgroundTaskIdentifier = .invalid
  private var expired = false

  var isExpired: Bool {
    lock.withLock { expired }
  }

  static func begin(
    name: String,
    onExpire: @escaping @Sendable () -> Void
  ) async -> BackgroundTaskGuard {
    let guardBox = BackgroundTaskGuard()
    await MainActor.run {
      let id = UIApplication.shared.beginBackgroundTask(withName: name) {
        guardBox.lock.lock()
        guardBox.expired = true
        guardBox.lock.unlock()
        onExpire()
        guardBox.endOnce()
      }
      let deniedInBackground =
        id == .invalid && UIApplication.shared.applicationState == .background
      guardBox.lock.lock()
      guardBox.taskId = id
      if deniedInBackground {
        guardBox.expired = true
      }
      guardBox.lock.unlock()
    }
    return guardBox
  }

  func endOnce() {
    lock.lock()
    let id = taskId
    taskId = .invalid
    lock.unlock()
    guard id != .invalid else { return }
    if Thread.isMainThread {
      UIApplication.shared.endBackgroundTask(id)
    } else {
      DispatchQueue.main.async {
        UIApplication.shared.endBackgroundTask(id)
      }
    }
  }
}
