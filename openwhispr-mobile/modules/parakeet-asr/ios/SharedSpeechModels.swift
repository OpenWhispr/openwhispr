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
enum SharedSpeechModels {
  static let v2FolderName = "parakeet-tdt-0.6b-v2"
  static let v3FolderName = "parakeet-tdt-0.6b-v3"
  static let ribbon1FolderName = "openwhispr-ribbon-1"

  private static let stagingSuffix = ".downloading"

  static func directory(for slot: SpeechModelSlot, appGroupId: String) -> URL? {
    guard let root = speechModelsRoot(appGroupId: appGroupId) else { return nil }
    return root.appendingPathComponent(slot.folderName, isDirectory: true)
  }

  static func stagingDirectory(for slot: SpeechModelSlot, appGroupId: String) -> URL? {
    directory(for: slot, appGroupId: appGroupId).map(staging(of:))
  }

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

  static func resolvedStagingDirectory(for slot: SpeechModelSlot, appGroupId: String) -> URL {
    staging(of: resolvedDirectory(for: slot, appGroupId: appGroupId))
  }

  static func migrateLegacy(version: AsrModelVersion, appGroupId: String) {
    let slot: SpeechModelSlot = (version == .v2) ? .v2 : .v3
    guard let target = directory(for: slot, appGroupId: appGroupId) else { return }
    let legacy = AsrModels.defaultCacheDirectory(for: version)
    moveIfNeeded(from: legacy, to: target)
    moveIfNeeded(from: staging(of: legacy), to: staging(of: target))
  }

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

  // MARK: - Helpers

  private static func staging(of directory: URL) -> URL {
    URL(fileURLWithPath: directory.path + stagingSuffix, isDirectory: true)
  }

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
