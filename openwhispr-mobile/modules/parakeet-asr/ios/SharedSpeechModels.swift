import FluidAudio
import Foundation

/// Identifies a CoreML/FluidAudio speech model slot stored inside the App Group container.
enum SpeechModelSlot: String, Equatable {
  case v2 = "v2"
  case v3 = "v3"
  case ribbon1 = "ribbon-1"
  case tdtCtc110m = "110m"

  var folderName: String {
    switch self {
    case .v2: return SharedSpeechModels.v2FolderName
    case .v3: return SharedSpeechModels.v3FolderName
    case .ribbon1: return SharedSpeechModels.ribbon1FolderName
    case .tdtCtc110m: return SharedSpeechModels.tdtCtc110mFolderName
    }
  }

  /// Underlying FluidAudio TDT model architecture version.
  var asrModelVersion: AsrModelVersion {
    switch self {
    case .v2: return .v2
    case .v3, .ribbon1: return .v3
    case .tdtCtc110m: return .tdtCtc110m
    }
  }

  /// Whether this model accepts per-language ISO-639-1 hints via the v3 joint decoder.
  var supportsLanguageHint: Bool {
    switch self {
    case .v2, .tdtCtc110m: return false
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
///     110m:     parakeet-tdt-ctc-110m
///
/// The v2, v3 and 110m folder names are FluidAudio's `Repo.folderName`, which `AsrModels.modelsExist`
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
  static let tdtCtc110mFolderName = "parakeet-tdt-ctc-110m"

  private static let stagingSuffix = ".downloading"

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

  static func cleanupModelsDirectory() throws -> URL {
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

  /// Read-only lookup for `Application Support/CleanupModels`; returns nil without creating the
  /// directory when no cleanup models have ever been stored there.
  static func existingCleanupModelsDirectory() -> URL? {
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

  // MARK: - Helpers

  private static func staging(of directory: URL) -> URL {
    URL(fileURLWithPath: directory.path + stagingSuffix, isDirectory: true)
  }

  /// `<container>/Library/Application Support/SpeechModels`, created and excluded from backup on
  /// first use. Nil without an App Group container, or if the folder can't be created.
  private static func speechModelsRoot(appGroupId: String) -> URL? {
    let fm = FileManager.default
    guard let container = fm.containerURL(forSecurityApplicationGroupIdentifier: appGroupId)
    else { return nil }
    var root =
      container
      .appendingPathComponent("Library", isDirectory: true)
      .appendingPathComponent("Application Support", isDirectory: true)
      .appendingPathComponent("SpeechModels", isDirectory: true)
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
