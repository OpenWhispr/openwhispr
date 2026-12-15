import FluidAudio
import Foundation

/// Identifies a CoreML/FluidAudio speech model slot stored inside the App Group container.
enum SpeechModelSlot: String, Equatable {
  case v2 = "v2"
  case v3 = "v3"
  case ribbon1 = "ribbon-1"

  var folderName: String {
    switch self {
    case .v2: return SharedSpeechModels.v2FolderName
    case .v3: return SharedSpeechModels.v3FolderName
    case .ribbon1: return SharedSpeechModels.ribbon1FolderName
    }
  }

  /// Underlying FluidAudio TDT model architecture version.
  var asrModelVersion: AsrModelVersion {
    switch self {
    case .v2: return .v2
    case .v3, .ribbon1: return .v3
    }
  }

  /// Whether this model accepts per-language ISO-639-1 hints via the v3 joint decoder.
  var supportsLanguageHint: Bool {
    switch self {
    case .v2: return false
    case .v3, .ribbon1: return true
    }
  }
}

/// Where the app keeps Parakeet and Ribbon 1 weights: in the App Group container, so the keyboard
/// extension loads the very copy the app downloaded instead of needing its own.
///
/// Path shape (the keyboard builds this same path itself from the folder names below, without
/// importing this module, so the two must never drift):
///
///     <App Group container>/Library/Application Support/SpeechModels/<folder name>
///     v2:       parakeet-tdt-0.6b-v2
///     v3:       parakeet-tdt-0.6b-v3
///     ribbon-1: openwhispr-ribbon-1
///
/// The v2 and v3 folder names are FluidAudio's `Repo.folderName`, which `AsrModels.modelsExist`
/// requires: it reads the files from `directory.deletingLastPathComponent()/<folderName>`. They
/// are also the last component of `AsrModels.defaultCacheDirectory`, so the legacy move below
/// keeps the same name.
///
/// Staging for a download in progress is the same path with ".downloading" appended: a sibling in
/// the same folder, so the downloader's final move is a same-volume rename and a keyboard loading
/// at that moment never sees a half-written set.
///
/// `SpeechModels` is excluded from backup (it holds ~0.5 GB per model that can be downloaded
/// again), which covers everything inside it.
enum SharedSpeechModels {
  static let v2FolderName = "parakeet-tdt-0.6b-v2"
  static let v3FolderName = "parakeet-tdt-0.6b-v3"
  static let ribbon1FolderName = "openwhispr-ribbon-1"

  private static let stagingSuffix = ".downloading"
  private static let cleanupMigrationLock = NSLock()

  /// The App Group install directory for `slot`, or nil when the App Group container is
  /// unavailable (simulator without the entitlement, unsigned builds).
  static func directory(for slot: SpeechModelSlot, appGroupId: String) -> URL? {
    guard let root = speechModelsRoot(appGroupId: appGroupId) else { return nil }
    return root.appendingPathComponent(slot.folderName, isDirectory: true)
  }

  /// Where the JS downloader stages a transfer for `slot`; nil when `directory` is nil.
  static func stagingDirectory(for slot: SpeechModelSlot, appGroupId: String) -> URL? {
    directory(for: slot, appGroupId: appGroupId).map(staging(of:))
  }

  /// The directory the app installs to and loads from: the App Group one, or FluidAudio's own
  /// cache directory when there is no App Group container, so those builds keep working.
  static func resolvedDirectory(for slot: SpeechModelSlot, appGroupId: String) -> URL {
    if let shared = directory(for: slot, appGroupId: appGroupId) {
      return shared
    }
    if slot == .ribbon1 {
      let fallbackBase = AsrModels.defaultCacheDirectory(for: .v3).deletingLastPathComponent()
      return fallbackBase.appendingPathComponent(ribbon1FolderName, isDirectory: true)
    }
    return AsrModels.defaultCacheDirectory(for: slot.asrModelVersion)
  }

  /// Staging beside `resolvedDirectory`.
  static func resolvedStagingDirectory(for slot: SpeechModelSlot, appGroupId: String) -> URL {
    staging(of: resolvedDirectory(for: slot, appGroupId: appGroupId))
  }

  /// Moves weights an earlier build left in FluidAudio's cache directory (inside the app's own
  /// container, which the keyboard can't read) into the App Group, along with any staged partial
  /// download so it can resume. Never downloads. Leaves the old folder alone when the App Group
  /// already holds this version; once migrated it costs one `fileExists` per folder.
  static func migrateLegacy(version: AsrModelVersion, appGroupId: String) {
    let slot: SpeechModelSlot = (version == .v2) ? .v2 : .v3
    guard let target = directory(for: slot, appGroupId: appGroupId) else { return }
    let legacy = AsrModels.defaultCacheDirectory(for: version)
    moveIfNeeded(from: legacy, to: target)
    moveIfNeeded(from: staging(of: legacy), to: staging(of: target))
  }

  /// Removes the old FluidAudio-cache copy and its staging folder for `slot`. `moveIfNeeded`
  /// leaves them when the App Group holds the version too, so without this a deleted model's old
  /// copy would be moved back in by the next `migrateLegacy`, and stay on disk meanwhile. A
  /// failure is logged, never thrown: the delete itself already succeeded.
  static func removeLegacy(slot: SpeechModelSlot) {
    guard slot == .v2 || slot == .v3 else { return }
    let fm = FileManager.default
    let legacy = AsrModels.defaultCacheDirectory(for: slot.asrModelVersion)
    for url in [legacy, staging(of: legacy)] where fm.fileExists(atPath: url.path) {
      do {
        try fm.removeItem(at: url)
      } catch {
        NSLog(
          "[ParakeetASR] Could not remove legacy %@: %@", url.lastPathComponent,
          error.localizedDescription)
      }
    }
  }

  /// Shared `<AppGroup>/Library/Application Support/CleanupModels` directory so both the app and
  /// extensions can access downloaded GGUF models without copying weights. Migrates any GGUF files
  /// left in the app-private `Application Support/CleanupModels` directory without creating the
  /// private directory when the App Group is available.
  static func cleanupModelsDirectory(appGroupId: String) throws -> URL {
    let fm = FileManager.default
    guard let sharedDir = appGroupSubdirectory(appGroupId: appGroupId, named: "CleanupModels") else {
      return try privateCleanupModelsDirectory()
    }
    if let privateDir = existingPrivateCleanupModelsDirectory() {
      cleanupMigrationLock.lock()
      defer { cleanupMigrationLock.unlock() }
      migrateLegacyCleanupModels(from: privateDir, to: sharedDir, fileManager: fm)
    }
    return sharedDir
  }

  private static func privateCleanupModelsDirectory() throws -> URL {
    let fm = FileManager.default
    let appSupport = try fm.url(
      for: .applicationSupportDirectory,
      in: .userDomainMask,
      appropriateFor: nil,
      create: true
    )
    var dir = appSupport.appendingPathComponent("CleanupModels", isDirectory: true)
    if !fm.fileExists(atPath: dir.path) {
      try fm.createDirectory(at: dir, withIntermediateDirectories: true)
    }
    excludeFromBackup(&dir)
    return dir
  }

  private static func migrateLegacyCleanupModels(
    from sourceDir: URL,
    to destinationDir: URL,
    fileManager fm: FileManager
  ) {
    guard sourceDir.standardizedFileURL != destinationDir.standardizedFileURL,
      let items = try? fm.contentsOfDirectory(
        at: sourceDir,
        includingPropertiesForKeys: [.isRegularFileKey, .fileSizeKey],
        options: [.skipsHiddenFiles]
      )
    else { return }

    for source in items {
      guard source.pathExtension.lowercased() == "gguf" else { continue }
      let destination = destinationDir.appendingPathComponent(source.lastPathComponent)
      if fm.fileExists(atPath: destination.path) {
        let srcSize = (try? source.resourceValues(forKeys: [.fileSizeKey]))?.fileSize
        let dstSize = (try? destination.resourceValues(forKeys: [.fileSizeKey]))?.fileSize
        if let srcSize, let dstSize, srcSize == dstSize {
          try? fm.removeItem(at: source)
        }
        continue
      }
      moveIfNeeded(from: source, to: destination)
    }
  }

  /// Read-only lookup for every existing `CleanupModels` directory (App Group + app-private);
  /// never creates or migrates directories.
  static func existingCleanupModelsDirectories(appGroupId: String) -> [URL] {
    var result: [URL] = []
    var seen = Set<String>()
    if let shared = existingAppGroupSubdirectory(appGroupId: appGroupId, named: "CleanupModels") {
      let key = shared.standardizedFileURL.path
      if seen.insert(key).inserted {
        result.append(shared)
      }
    }
    if let privateDir = existingPrivateCleanupModelsDirectory() {
      let key = privateDir.standardizedFileURL.path
      if seen.insert(key).inserted {
        result.append(privateDir)
      }
    }
    return result
  }

  private static func existingPrivateCleanupModelsDirectory() -> URL? {
    let fm = FileManager.default
    guard
      let appSupport = try? fm.url(
        for: .applicationSupportDirectory,
        in: .userDomainMask,
        appropriateFor: nil,
        create: false
      )
    else { return nil }
    let dir = appSupport.appendingPathComponent("CleanupModels", isDirectory: true)
    return fm.fileExists(atPath: dir.path) ? dir : nil
  }

  private static func existingAppGroupSubdirectory(appGroupId: String, named folder: String) -> URL? {
    let fm = FileManager.default
    guard let container = fm.containerURL(forSecurityApplicationGroupIdentifier: appGroupId)
    else { return nil }
    let dir =
      container
      .appendingPathComponent("Library", isDirectory: true)
      .appendingPathComponent("Application Support", isDirectory: true)
      .appendingPathComponent(folder, isDirectory: true)
    return fm.fileExists(atPath: dir.path) ? dir : nil
  }

  // MARK: - Helpers

  private static func staging(of directory: URL) -> URL {
    URL(fileURLWithPath: directory.path + stagingSuffix, isDirectory: true)
  }

  /// `<container>/Library/Application Support/SpeechModels`, created and excluded from backup on
  /// first use. Nil without an App Group container, or if the folder can't be created.
  private static func speechModelsRoot(appGroupId: String) -> URL? {
    appGroupSubdirectory(appGroupId: appGroupId, named: "SpeechModels")
  }

  /// `<container>/Library/Application Support/<folder>`, created and excluded from backup on
  /// first use. Nil without an App Group container, or if the folder can't be created.
  private static func appGroupSubdirectory(appGroupId: String, named folder: String) -> URL? {
    let fm = FileManager.default
    guard let container = fm.containerURL(forSecurityApplicationGroupIdentifier: appGroupId)
    else { return nil }
    var root =
      container
      .appendingPathComponent("Library", isDirectory: true)
      .appendingPathComponent("Application Support", isDirectory: true)
      .appendingPathComponent(folder, isDirectory: true)
    if !fm.fileExists(atPath: root.path) {
      do {
        try fm.createDirectory(at: root, withIntermediateDirectories: true)
      } catch {
        NSLog("[ParakeetASR] Could not create %@: %@", root.path, error.localizedDescription)
        return nil
      }
    }
    excludeFromBackup(&root)
    return root
  }

  private static func moveIfNeeded(from source: URL, to destination: URL) {
    let fm = FileManager.default
    guard fm.fileExists(atPath: source.path), !fm.fileExists(atPath: destination.path) else {
      return
    }
    do {
      try fm.moveItem(at: source, to: destination)
      var moved = destination
      excludeFromBackup(&moved)
    } catch {
      NSLog(
        "[ParakeetASR] Could not move %@ to the App Group: %@", source.lastPathComponent,
        error.localizedDescription)
    }
  }

  private static func excludeFromBackup(_ url: inout URL) {
    if (try? url.resourceValues(forKeys: [.isExcludedFromBackupKey]))?.isExcludedFromBackup == true {
      return
    }
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    do {
      try url.setResourceValues(values)
    } catch {
      NSLog("[ParakeetASR] Could not exclude %@ from backup: %@", url.path, error.localizedDescription)
    }
  }
}
