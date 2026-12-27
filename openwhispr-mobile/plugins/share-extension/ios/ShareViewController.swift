import Foundation
import os
import UIKit
import UniformTypeIdentifiers

private let shareLogger = Logger(
  subsystem: Bundle.main.bundleIdentifier ?? "com.gizmolabs.openwhispr.share",
  category: "ShareImport"
)

private struct SharedCallImportManifest: Encodable, Sendable {
  let version: Int
  let importId: String
  let fileName: String
  let audioFile: String
  let fileExtension: String
  let createdAtMs: Int64
  let suggestedTitle: String?
  let ownerAccountId: String?
}

private struct StagedAudioImport: Sendable {
  let importId: String
  let audioFile: String
}

private struct StagingState: Sendable {
  var isCancelled = false
  var staged: [StagedAudioImport] = []
}

private enum ShareImportError: LocalizedError, Sendable {
  case missingAppGroup
  case invalidFileURL
  case emptyAudio
  case pinSetupFile
  case unsupportedFormat(String)
  case diskFull
  case copyFailed

  var errorDescription: String? {
    switch self {
    case .missingAppGroup:
      return "Couldn't access OpenWhispr's shared container."
    case .invalidFileURL:
      return "Couldn't read the shared audio file."
    case .emptyAudio:
      return "This audio file doesn't contain any playable audio."
    case .pinSetupFile:
      return "To pin OpenWhispr, swipe the app row to More (…) → Edit, then tap + next to OpenWhispr and Done."
    case .unsupportedFormat(let ext):
      if ext == "webm" {
        return "WebM audio isn't supported yet. Export as M4A, WAV, MP3, or OPUS."
      }
      if ext == "non-opus-ogg" {
        return "Only Opus audio inside Ogg files is supported. Export as M4A, WAV, MP3, or OPUS."
      }
      return "Unsupported audio format. Share an M4A, WAV, MP3, OPUS, AAC, CAF, AIFF, or FLAC file."
    case .diskFull:
      return "Not enough storage space to import this recording. Free up space and try again."
    case .copyFailed:
      return "Couldn't copy the audio recording into OpenWhispr."
    }
  }
}

/// Nonisolated staging helper so NSItemProvider's @Sendable background callbacks can stream-copy
/// temporary files synchronously without violating @MainActor isolation under Swift 6 / Xcode 16+.
private enum SharedAudioStager {
  private struct ActiveOwner: Decodable {
    let accountId: String
  }

  static let importsFolderName = "shared-imports"
  static let activeOwnerFileName = "shared-call-owner.json"
  static let shareSheetPinSetupFileName = "openwhispr-share-setup.wav"
  static let manifestVersion = 1

  static let allowedAudioExtensions: Set<String> = [
    "m4a",
    "mp3",
    "wav",
    "opus",
    "ogg",
    "oga",
    "aac",
    "caf",
    "aiff",
    "aif",
    "flac",
    "mp4",
  ]

  static let unsupportedAudioTypeIdentifiers: Set<String> = [
    "org.webmproject.webm",
  ]

  static func stageAudioFile(
    from sourceURL: URL,
    typeIdentifier: String,
    suggestedTitle: String?,
    appGroupId: String,
    stagingState: OSAllocatedUnfairLock<StagingState>
  ) throws -> StagedAudioImport {
    if stagingState.withLock({ $0.isCancelled }) {
      throw CancellationError()
    }

    guard sourceURL.isFileURL else {
      throw ShareImportError.invalidFileURL
    }

    let didAccess = sourceURL.startAccessingSecurityScopedResource()
    defer {
      if didAccess {
        sourceURL.stopAccessingSecurityScopedResource()
      }
    }

    let resolvedURL = sourceURL.resolvingSymlinksInPath()
    let normalizedSourceName = sourceURL.lastPathComponent
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .lowercased()
    let normalizedResolvedName = resolvedURL.lastPathComponent
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .lowercased()
    let normalizedSuggestedName = suggestedTitle?
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .lowercased()
    if normalizedSourceName == shareSheetPinSetupFileName
      || normalizedResolvedName == shareSheetPinSetupFileName
      || normalizedSuggestedName == shareSheetPinSetupFileName
    {
      throw ShareImportError.pinSetupFile
    }
    let resourceValues = try? resolvedURL.resourceValues(forKeys: [.isRegularFileKey, .fileSizeKey])
    guard resourceValues?.isRegularFile == true else {
      throw ShareImportError.invalidFileURL
    }
    guard let fileSize = resourceValues?.fileSize, fileSize > 0 else {
      throw ShareImportError.emptyAudio
    }

    guard let containerURL = FileManager.default.containerURL(
      forSecurityApplicationGroupIdentifier: appGroupId
    ) else {
      throw ShareImportError.missingAppGroup
    }

    let fileExtension = try resolveExtension(
      sourceURL: sourceURL,
      resolvedURL: resolvedURL,
      typeIdentifier: typeIdentifier
    )

    let importsDir = containerURL.appendingPathComponent(importsFolderName, isDirectory: true)
    try FileManager.default.createDirectory(at: importsDir, withIntermediateDirectories: true)
    excludeFromBackup(importsDir)

    let importId = UUID().uuidString.lowercased()
    let audioFileName = "\(importId).\(fileExtension)"
    let tempAudioURL = importsDir.appendingPathComponent("\(audioFileName).tmp")
    let destinationAudioURL = importsDir.appendingPathComponent(audioFileName)

    if FileManager.default.fileExists(atPath: tempAudioURL.path) {
      try FileManager.default.removeItem(at: tempAudioURL)
    }
    if FileManager.default.fileExists(atPath: destinationAudioURL.path) {
      try FileManager.default.removeItem(at: destinationAudioURL)
    }

    do {
      try FileManager.default.copyItem(at: resolvedURL, to: tempAudioURL)
    } catch {
      let nsError = error as NSError
      shareLogger.error(
        "Audio copy to temp failed: domain=\(nsError.domain, privacy: .public) code=\(nsError.code, privacy: .public) desc=\(nsError.localizedDescription, privacy: .private)"
      )
      try? FileManager.default.removeItem(at: tempAudioURL)
      throw isOutOfSpaceError(error) ? ShareImportError.diskFull : ShareImportError.copyFailed
    }

    if stagingState.withLock({ $0.isCancelled }) {
      try? FileManager.default.removeItem(at: tempAudioURL)
      throw CancellationError()
    }

    // Refresh mtime on the temp file before renaming so the host app's orphan-audio sweep
    // never observes an in-flight copy or an old recording mtime preserved by copyItem.
    try? FileManager.default.setAttributes(
      [.modificationDate: Date()],
      ofItemAtPath: tempAudioURL.path
    )
    excludeFromBackup(tempAudioURL)

    do {
      try FileManager.default.moveItem(at: tempAudioURL, to: destinationAudioURL)
    } catch {
      let nsError = error as NSError
      shareLogger.error(
        "Audio rename from temp failed: domain=\(nsError.domain, privacy: .public) code=\(nsError.code, privacy: .public) desc=\(nsError.localizedDescription, privacy: .private)"
      )
      try? FileManager.default.removeItem(at: tempAudioURL)
      try? FileManager.default.removeItem(at: destinationAudioURL)
      throw ShareImportError.copyFailed
    }

    if stagingState.withLock({ $0.isCancelled }) {
      try? FileManager.default.removeItem(at: destinationAudioURL)
      throw CancellationError()
    }

    let originalFileName = sourceURL.lastPathComponent.trimmingCharacters(in: .whitespacesAndNewlines)
    let ownerAccountId = readActiveOwnerAccountId(in: containerURL)
    let manifest = SharedCallImportManifest(
      version: manifestVersion,
      importId: importId,
      fileName: originalFileName.isEmpty ? "Call Recording.\(fileExtension)" : originalFileName,
      audioFile: audioFileName,
      fileExtension: fileExtension,
      createdAtMs: Int64(Date().timeIntervalSince1970 * 1000),
      suggestedTitle: suggestedTitle,
      ownerAccountId: ownerAccountId
    )

    let manifestURL = importsDir.appendingPathComponent("\(importId).json")
    do {
      let manifestData = try JSONEncoder().encode(manifest)
      // Write atomically AFTER copy and rename succeed so the host app never reads a partial file.
      try manifestData.write(to: manifestURL, options: .atomic)
      excludeFromBackup(manifestURL)
    } catch {
      let nsError = error as NSError
      shareLogger.error(
        "Manifest write failed: domain=\(nsError.domain, privacy: .public) code=\(nsError.code, privacy: .public) desc=\(nsError.localizedDescription, privacy: .private)"
      )
      try? FileManager.default.removeItem(at: destinationAudioURL)
      try? FileManager.default.removeItem(at: manifestURL)
      throw isOutOfSpaceError(error) ? ShareImportError.diskFull : ShareImportError.copyFailed
    }

    let staged = StagedAudioImport(importId: importId, audioFile: audioFileName)
    let accepted = stagingState.withLock { state -> Bool in
      if state.isCancelled {
        return false
      }
      state.staged.append(staged)
      return true
    }
    if !accepted {
      try? FileManager.default.removeItem(at: manifestURL)
      try? FileManager.default.removeItem(at: destinationAudioURL)
      throw CancellationError()
    }

    return staged
  }

  static func removeStagedImports(_ items: [StagedAudioImport], appGroupId: String) {
    guard
      !items.isEmpty,
      let containerURL = FileManager.default.containerURL(
        forSecurityApplicationGroupIdentifier: appGroupId
      )
    else {
      return
    }
    let importsDir = containerURL.appendingPathComponent(importsFolderName, isDirectory: true)
    for item in items {
      try? FileManager.default.removeItem(at: importsDir.appendingPathComponent("\(item.importId).json"))
      try? FileManager.default.removeItem(at: importsDir.appendingPathComponent(item.audioFile))
    }
  }

  private enum OggSniffResult {
    case oggOpus
    case nonOpusOgg
    case other
  }

  private static func sniffOggContainer(at url: URL) -> OggSniffResult {
    guard let handle = try? FileHandle(forReadingFrom: url) else {
      return .other
    }
    defer { try? handle.close() }
    guard let header = try? handle.read(upToCount: 512), header.count >= 28 else {
      return .other
    }
    let bytes = [UInt8](header)
    guard bytes[0] == 0x4F, bytes[1] == 0x67, bytes[2] == 0x67, bytes[3] == 0x53 else {
      return .other
    }
    let segmentCount = Int(bytes[26])
    let payloadStart = 27 + segmentCount
    let opusHeadMagic = Array("OpusHead".utf8)
    if bytes[4] == 0, (bytes[5] & 0x02) != 0, segmentCount >= 1,
      payloadStart + opusHeadMagic.count <= bytes.count,
      bytes[payloadStart..<(payloadStart + opusHeadMagic.count)].elementsEqual(opusHeadMagic)
    {
      return .oggOpus
    }
    return .nonOpusOgg
  }

  private static func isOutOfSpaceError(_ error: Error) -> Bool {
    let nsError = error as NSError
    if nsError.domain == NSCocoaErrorDomain && nsError.code == NSFileWriteOutOfSpaceError {
      return true
    }
    if nsError.domain == NSPOSIXErrorDomain && nsError.code == Int(ENOSPC) {
      return true
    }
    if let underlying = nsError.userInfo[NSUnderlyingErrorKey] as? Error {
      return isOutOfSpaceError(underlying)
    }
    return false
  }

  private static func resolveExtension(
    sourceURL: URL,
    resolvedURL: URL,
    typeIdentifier: String
  ) throws -> String {
    let sourceExt = sourceURL.pathExtension.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    let resolvedExt = resolvedURL.pathExtension.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    for ext in [sourceExt, resolvedExt] where ext == "webm" {
      throw ShareImportError.unsupportedFormat(ext)
    }
    let normalizedType = typeIdentifier.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if unsupportedAudioTypeIdentifiers.contains(normalizedType) || normalizedType.contains("webm") {
      throw ShareImportError.unsupportedFormat("webm")
    }
    let oggSniff = sniffOggContainer(at: resolvedURL)
    if oggSniff == .nonOpusOgg {
      throw ShareImportError.unsupportedFormat("non-opus-ogg")
    }
    if allowedAudioExtensions.contains(sourceExt) {
      return sourceExt
    }
    if allowedAudioExtensions.contains(resolvedExt) {
      return resolvedExt
    }
    if oggSniff == .oggOpus {
      return "opus"
    }
    if normalizedType == "org.xiph.opus" || normalizedType == "public.opus" {
      return "opus"
    }
    if normalizedType == "org.xiph.ogg"
      || normalizedType == "org.xiph.ogg-audio"
      || normalizedType == "public.ogg-audio"
    {
      return "ogg"
    }
    if let preferred = UTType(typeIdentifier)?.preferredFilenameExtension?.lowercased(),
       allowedAudioExtensions.contains(preferred) {
      return preferred
    }
    let nonEmptyExt = !sourceExt.isEmpty ? sourceExt : resolvedExt
    if !nonEmptyExt.isEmpty {
      throw ShareImportError.unsupportedFormat(nonEmptyExt)
    }
    // Generic public.audio without an extension defaults to m4a (Apple Notes / Voice Memos).
    if typeIdentifier == UTType.audio.identifier || typeIdentifier == "com.apple.m4a-audio" {
      return "m4a"
    }
    throw ShareImportError.unsupportedFormat(typeIdentifier)
  }

  static func extractFileURL(from item: NSSecureCoding?) -> URL? {
    if let url = item as? URL {
      return url.isFileURL ? url : nil
    }
    if let data = item as? Data,
      let url = URL(dataRepresentation: data, relativeTo: nil)
    {
      return url.isFileURL ? url : nil
    }
    if let string = item as? String,
      let url = URL(string: string.trimmingCharacters(in: .whitespacesAndNewlines))
    {
      return url.isFileURL ? url : nil
    }
    return nil
  }

  private static func readActiveOwnerAccountId(in containerURL: URL) -> String? {
    let ownerURL = containerURL.appendingPathComponent(activeOwnerFileName)
    guard
      let data = try? Data(contentsOf: ownerURL),
      let owner = try? JSONDecoder().decode(ActiveOwner.self, from: data)
    else {
      return nil
    }
    let trimmed = owner.accountId.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
  }

  private static func excludeFromBackup(_ url: URL) {
    var resourceURL = url
    var values = URLResourceValues()
    values.isExcludedFromBackup = true
    try? resourceURL.setResourceValues(values)
  }
}

final class ShareViewController: UIViewController {
  private static let maxSuggestedTitleLength = 120
  private static let fallbackAppGroupId = "group.com.gizmolabs.openwhispr"
  private static let fallbackUrlScheme = "openwhispr"
  private static let fallbackDisplayName = "OpenWhispr"

  private static let preferredAudioTypeIdentifiers: [String] = [
    "com.apple.m4a-audio",
    "public.mpeg-4-audio",
    "org.xiph.opus",
    "public.opus",
    "org.xiph.ogg",
    "org.xiph.ogg-audio",
    "public.ogg-audio",
    UTType.wav.identifier,
    UTType.mp3.identifier,
    "public.aac-audio",
    "com.apple.coreaudio-format",
    UTType.aiff.identifier,
    "org.xiph.flac",
  ]

  private enum ActionMode {
    case cancel
    case openingHostApp
    case complete
    case dismiss
  }

  private struct AttachmentCandidate {
    let provider: NSItemProvider
    let typeIdentifier: String
    let suggestedTitle: String?
  }

  private var hasStartedImport = false
  private var hasCompleted = false
  private var isCancelled = false
  private var actionMode: ActionMode = .cancel
  private let stagingState = OSAllocatedUnfairLock(initialState: StagingState())
  private var activeProgress: Progress?
  private var pendingCandidates: [AttachmentCandidate] = []
  private var currentCandidateIndex = 0
  private var stagedImports: [StagedAudioImport] = []
  private var lastErrorMessage: String?
  private var encounteredPinSetupFile = false
  private let statusLabel = UILabel()
  private let spinner = UIActivityIndicatorView(style: .medium)
  private let actionButton = UIButton(type: .system)

  override func viewDidLoad() {
    super.viewDidLoad()
    configureStatusCard()
  }

  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    guard !hasStartedImport else { return }
    hasStartedImport = true
    importSharedAudio()
  }

  override func viewDidDisappear(_ animated: Bool) {
    super.viewDidDisappear(animated)
    guard isBeingDismissed || isMovingFromParent || (parent?.isBeingDismissed ?? false) else {
      return
    }
    guard !hasCompleted, !isCancelled else { return }
    switch actionMode {
    case .cancel, .dismiss:
      cancelActiveImport()
      cancelExtensionRequest(
        with: NSError(domain: NSCocoaErrorDomain, code: NSUserCancelledError)
      )
    case .complete:
      completeExtensionRequest()
    case .openingHostApp:
      break
    }
  }

  private var appGroupId: String {
    (Bundle.main.object(forInfoDictionaryKey: "OpenWhisprAppGroupId") as? String)?
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .nilIfEmpty ?? Self.fallbackAppGroupId
  }

  private var urlScheme: String {
    (Bundle.main.object(forInfoDictionaryKey: "OpenWhisprURLScheme") as? String)?
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .nilIfEmpty ?? Self.fallbackUrlScheme
  }

  private var displayName: String {
    (Bundle.main.object(forInfoDictionaryKey: "CFBundleDisplayName") as? String)?
      .trimmingCharacters(in: .whitespacesAndNewlines)
      .nilIfEmpty ?? Self.fallbackDisplayName
  }

  private func configureStatusCard() {
    view.backgroundColor = UIColor.black.withAlphaComponent(0.25)

    let card = UIVisualEffectView(effect: UIBlurEffect(style: .systemMaterial))
    card.translatesAutoresizingMaskIntoConstraints = false
    card.layer.cornerRadius = 16
    card.clipsToBounds = true

    spinner.translatesAutoresizingMaskIntoConstraints = false
    spinner.startAnimating()

    statusLabel.translatesAutoresizingMaskIntoConstraints = false
    statusLabel.text = "Importing to \(displayName)…"
    statusLabel.font = UIFont.preferredFont(forTextStyle: .subheadline)
    statusLabel.adjustsFontForContentSizeCategory = true
    statusLabel.textColor = .label
    statusLabel.numberOfLines = 0
    statusLabel.textAlignment = .center

    actionButton.translatesAutoresizingMaskIntoConstraints = false
    actionButton.setTitle("Cancel", for: .normal)
    actionButton.titleLabel?.font = UIFont.preferredFont(forTextStyle: .footnote)
    actionButton.titleLabel?.adjustsFontForContentSizeCategory = true
    actionButton.addTarget(self, action: #selector(handleActionTap), for: .touchUpInside)

    let topRow = UIStackView(arrangedSubviews: [spinner, statusLabel])
    topRow.axis = .horizontal
    topRow.alignment = .center
    topRow.spacing = 12

    let stack = UIStackView(arrangedSubviews: [topRow, actionButton])
    stack.translatesAutoresizingMaskIntoConstraints = false
    stack.axis = .vertical
    stack.alignment = .center
    stack.spacing = 10

    card.contentView.addSubview(stack)
    view.addSubview(card)

    NSLayoutConstraint.activate([
      card.centerXAnchor.constraint(equalTo: view.centerXAnchor),
      card.centerYAnchor.constraint(equalTo: view.centerYAnchor),
      card.leadingAnchor.constraint(greaterThanOrEqualTo: view.leadingAnchor, constant: 24),
      card.trailingAnchor.constraint(lessThanOrEqualTo: view.trailingAnchor, constant: -24),
      stack.topAnchor.constraint(equalTo: card.contentView.topAnchor, constant: 18),
      stack.bottomAnchor.constraint(equalTo: card.contentView.bottomAnchor, constant: -14),
      stack.leadingAnchor.constraint(equalTo: card.contentView.leadingAnchor, constant: 20),
      stack.trailingAnchor.constraint(equalTo: card.contentView.trailingAnchor, constant: -20),
    ])
  }

  private func cancelActiveImport() {
    isCancelled = true
    let itemsToRemove = stagingState.withLock { state -> [StagedAudioImport] in
      state.isCancelled = true
      let items = state.staged
      state.staged = []
      return items
    }
    activeProgress?.cancel()
    activeProgress = nil
    SharedAudioStager.removeStagedImports(itemsToRemove, appGroupId: appGroupId)
    stagedImports = []
  }

  private func completeExtensionRequest() {
    guard !hasCompleted else { return }
    hasCompleted = true
    isModalInPresentation = false
    extensionContext?.completeRequest(returningItems: nil)
  }

  private func cancelExtensionRequest(with error: Error) {
    guard !hasCompleted else { return }
    hasCompleted = true
    isModalInPresentation = false
    extensionContext?.cancelRequest(withError: error)
  }

  @objc private func handleActionTap() {
    switch actionMode {
    case .complete:
      completeExtensionRequest()
    case .dismiss:
      isCancelled = true
      let message = lastErrorMessage ?? "Couldn't read the shared audio file."
      let error = NSError(
        domain: "OpenWhisprShare",
        code: 0,
        userInfo: [NSLocalizedDescriptionKey: message]
      )
      cancelExtensionRequest(with: error)
    case .cancel:
      cancelActiveImport()
      let error = NSError(domain: NSCocoaErrorDomain, code: NSUserCancelledError, userInfo: nil)
      cancelExtensionRequest(with: error)
    case .openingHostApp:
      break
    }
  }

  private func importSharedAudio() {
    pendingCandidates = collectAudioCandidates()
    currentCandidateIndex = 0
    stagedImports = []
    lastErrorMessage = nil
    encounteredPinSetupFile = false
    guard !pendingCandidates.isEmpty else {
      finishWithError("No supported audio recording was found.")
      return
    }
    isModalInPresentation = true
    processNextCandidate()
  }

  private func processNextCandidate() {
    guard !isCancelled else { return }

    if currentCandidateIndex >= pendingCandidates.count {
      if let firstImport = stagedImports.first {
        openHostApp(importId: firstImport.importId)
      } else if encounteredPinSetupFile {
        finishWithPinSetupGuide()
      } else {
        finishWithError(lastErrorMessage ?? "Couldn't read the shared audio file.")
      }
      return
    }

    let candidateIndex = currentCandidateIndex
    let candidate = pendingCandidates[candidateIndex]
    currentCandidateIndex += 1
    let groupId = appGroupId
    let typeId = candidate.typeIdentifier
    let suggestedTitle = candidate.suggestedTitle
    let sharedState = stagingState

    let onStageFinished: @Sendable (Result<StagedAudioImport, Error>) -> Void = { [weak self] result in
      if sharedState.withLock({ $0.isCancelled }) {
        if case .success(let staged) = result {
          SharedAudioStager.removeStagedImports([staged], appGroupId: groupId)
        }
        return
      }
      Task { @MainActor [weak self] in
        guard let self, !self.isCancelled, !sharedState.withLock({ $0.isCancelled }) else {
          if case .success(let staged) = result {
            SharedAudioStager.removeStagedImports([staged], appGroupId: groupId)
          }
          return
        }
        self.activeProgress = nil
        switch result {
        case .success(let staged):
          self.stagedImports.append(staged)
        case .failure(let error):
          if case ShareImportError.pinSetupFile = error {
            self.encounteredPinSetupFile = true
          } else if let message = (error as? LocalizedError)?.errorDescription {
            self.lastErrorMessage = message
          }
        }
        self.processNextCandidate()
      }
    }

    let stageURL: @Sendable (URL) -> Void = { sourceURL in
      // File representations are deleted as soon as this closure returns, so stage synchronously
      // on this background queue before hopping back to @MainActor.
      do {
        let staged = try SharedAudioStager.stageAudioFile(
          from: sourceURL,
          typeIdentifier: typeId,
          suggestedTitle: suggestedTitle,
          appGroupId: groupId,
          stagingState: sharedState
        )
        onStageFinished(.success(staged))
      } catch is CancellationError {
        onStageFinished(.failure(CancellationError()))
      } catch ShareImportError.pinSetupFile {
        onStageFinished(.failure(ShareImportError.pinSetupFile))
      } catch {
        let nsError = error as NSError
        shareLogger.error(
          "Staging shared audio failed: domain=\(nsError.domain, privacy: .public) code=\(nsError.code, privacy: .public) desc=\(nsError.localizedDescription, privacy: .private)"
        )
        onStageFinished(.failure(error))
      }
    }

    let canFallbackToFileURL =
      typeId != UTType.fileURL.identifier
      && candidate.provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier)

    activeProgress = candidate.provider.loadFileRepresentation(forTypeIdentifier: typeId) {
      [weak self] url, error in
      if let sourceURL = url, error == nil {
        stageURL(sourceURL)
        return
      }
      if let error {
        let nsError = error as NSError
        shareLogger.error(
          "loadFileRepresentation failed: domain=\(nsError.domain, privacy: .public) code=\(nsError.code, privacy: .public) desc=\(nsError.localizedDescription, privacy: .private)"
        )
      } else {
        shareLogger.error("loadFileRepresentation returned nil URL without error")
      }
      // Some custom share providers only vend a file URL via loadItem for public.file-url
      // (loadFileRepresentation for public.file-url writes a text file containing the URL string).
      if canFallbackToFileURL {
        Task { @MainActor [weak self] in
          guard let self, !self.isCancelled, !sharedState.withLock({ $0.isCancelled }),
            candidateIndex < self.pendingCandidates.count
          else {
            return
          }
          self.activeProgress = nil
          let fallbackProvider = self.pendingCandidates[candidateIndex].provider
          fallbackProvider.loadItem(
            forTypeIdentifier: UTType.fileURL.identifier,
            options: nil
          ) { item, fallbackError in
            guard fallbackError == nil,
              let sourceURL = SharedAudioStager.extractFileURL(from: item)
            else {
              onStageFinished(.failure(ShareImportError.invalidFileURL))
              return
            }
            stageURL(sourceURL)
          }
        }
        return
      }
      onStageFinished(.failure(ShareImportError.invalidFileURL))
    }
  }

  private func collectAudioCandidates() -> [AttachmentCandidate] {
    guard let items = extensionContext?.inputItems as? [NSExtensionItem] else {
      return []
    }

    let fallbackSharedTitle = items.lazy.compactMap { item in
      self.sanitizeTitle(item.attributedTitle?.string)
        ?? self.sanitizeTitle(item.attributedContentText?.string)
    }.first

    var rawCandidates: [(provider: NSItemProvider, typeIdentifier: String, itemTitle: String?, suggestedName: String?)] = []

    for item in items {
      let itemTitle =
        sanitizeTitle(item.attributedTitle?.string)
        ?? sanitizeTitle(item.attributedContentText?.string)

      for provider in item.attachments ?? [] {
        guard let matchedType = selectAudioTypeIdentifier(for: provider) else {
          continue
        }
        rawCandidates.append((
          provider: provider,
          typeIdentifier: matchedType,
          itemTitle: itemTitle,
          suggestedName: sanitizeTitle(provider.suggestedName)
        ))
      }
    }

    let isMultiAudio = rawCandidates.count > 1
    return rawCandidates.map { candidate in
      let suggestedTitle = isMultiAudio
        ? (candidate.suggestedName ?? candidate.itemTitle ?? fallbackSharedTitle)
        : (candidate.itemTitle ?? fallbackSharedTitle ?? candidate.suggestedName)
      return AttachmentCandidate(
        provider: candidate.provider,
        typeIdentifier: candidate.typeIdentifier,
        suggestedTitle: suggestedTitle
      )
    }
  }

  private func selectAudioTypeIdentifier(for provider: NSItemProvider) -> String? {
    if let preferred = Self.preferredAudioTypeIdentifiers.first(where: {
      provider.hasItemConformingToTypeIdentifier($0)
    }) {
      return preferred
    }
    // Prefer a concrete registered audio UTI (e.g., vendor/custom format) over abstract public.audio
    // so loadFileRepresentation preserves format metadata when temp filenames lack an extension.
    if let concreteRegistered = provider.registeredTypeIdentifiers.first(where: { identifier in
      guard identifier != UTType.audio.identifier, let utType = UTType(identifier) else {
        return false
      }
      return utType.conforms(to: .audio)
    }) {
      return concreteRegistered
    }
    if provider.hasItemConformingToTypeIdentifier(UTType.audio.identifier) {
      return UTType.audio.identifier
    }
    return nil
  }

  private func sanitizeTitle(_ raw: String?) -> String? {
    guard let raw else { return nil }
    let firstLine = raw
      .components(separatedBy: .newlines)
      .first?
      .trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
    guard !firstLine.isEmpty else { return nil }
    return String(firstLine.prefix(Self.maxSuggestedTitleLength))
  }

  private func openHostApp(importId: String) {
    var components = URLComponents()
    components.scheme = urlScheme
    components.host = "import-call"
    components.queryItems = [URLQueryItem(name: "id", value: importId)]

    guard let deepLinkURL = components.url else {
      finishStagedWithoutLaunch()
      return
    }

    actionMode = .openingHostApp
    actionButton.isEnabled = false

    // iOS 18+ blocks the deprecated UIApplication.openURL(_:) selector inside extensions.
    // Walk the responder chain to call UIApplication.open(_:options:completionHandler:).
    var responder: UIResponder? = self
    while let current = responder {
      if let application = current as? UIApplication {
        // Watchdog in case UIApplication.open's completion never fires in a host sheet,
        // ensuring the user isn't stuck on a disabled button.
        DispatchQueue.main.asyncAfter(deadline: .now() + 3.0) { [weak self] in
          guard let self, !self.hasCompleted, !self.isCancelled, self.actionMode == .openingHostApp else {
            return
          }
          self.finishStagedWithoutLaunch()
        }
        application.open(deepLinkURL, options: [:]) { [weak self] success in
          Task { @MainActor [weak self] in
            guard let self, !self.hasCompleted, !self.isCancelled, self.actionMode == .openingHostApp else {
              return
            }
            if success {
              self.completeExtensionRequest()
            } else {
              self.finishStagedWithoutLaunch()
            }
          }
        }
        return
      }
      responder = current.next
    }

    finishStagedWithoutLaunch()
  }

  private func finishStagedWithoutLaunch() {
    isModalInPresentation = false
    spinner.stopAnimating()
    spinner.isHidden = true
    statusLabel.text = "Saved — open \(displayName) to finish importing."
    actionMode = .complete
    actionButton.isEnabled = true
    actionButton.setTitle("Done", for: .normal)
    DispatchQueue.main.asyncAfter(deadline: .now() + 3.5) { [weak self] in
      guard let self, !self.hasCompleted, !self.isCancelled, self.actionMode == .complete else {
        return
      }
      self.completeExtensionRequest()
    }
  }

  private func finishWithPinSetupGuide() {
    isModalInPresentation = false
    spinner.stopAnimating()
    spinner.isHidden = true
    statusLabel.text =
      "To pin \(displayName), swipe the app row to More (…) → Edit, then tap + next to \(displayName) and Done."
    actionMode = .complete
    actionButton.isEnabled = true
    actionButton.setTitle("Got it", for: .normal)
  }

  private func finishWithError(_ message: String) {
    isModalInPresentation = false
    lastErrorMessage = message
    spinner.stopAnimating()
    spinner.isHidden = true
    statusLabel.text = message
    actionMode = .dismiss
    actionButton.isEnabled = true
    actionButton.setTitle("Dismiss", for: .normal)
  }
}

private extension String {
  var nilIfEmpty: String? {
    isEmpty ? nil : self
  }
}
