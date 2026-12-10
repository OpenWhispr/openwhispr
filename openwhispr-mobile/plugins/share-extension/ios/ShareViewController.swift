import Foundation
import UIKit
import UniformTypeIdentifiers

private struct SharedCallImportManifest: Encodable, Sendable {
  let version: Int
  let importId: String
  let fileName: String
  let audioFile: String
  let fileExtension: String
  let createdAtMs: Int64
  let suggestedTitle: String?
}

private enum ShareImportError: LocalizedError, Sendable {
  case missingAppGroup
  case invalidFileURL
  case unsupportedFormat(String)
  case copyFailed

  var errorDescription: String? {
    switch self {
    case .missingAppGroup:
      return "Couldn't access OpenWhispr's shared container."
    case .invalidFileURL:
      return "Couldn't read the shared audio file."
    case .unsupportedFormat(let ext):
      if ext == "opus" || ext == "ogg" {
        return "Opus audio isn't supported yet. Export as M4A, WAV, or MP3."
      }
      return "Unsupported audio format. Share an M4A, WAV, MP3, AAC, CAF, AIFF, or FLAC file."
    case .copyFailed:
      return "Couldn't copy the audio recording into OpenWhispr."
    }
  }
}

/// Nonisolated staging helper so NSItemProvider's @Sendable background callbacks can stream-copy
/// temporary files synchronously without violating @MainActor isolation under Swift 6 / Xcode 16+.
private enum SharedAudioStager {
  static let importsFolderName = "shared-imports"
  static let manifestVersion = 1

  static let allowedAudioExtensions: Set<String> = [
    "m4a",
    "mp3",
    "wav",
    "aac",
    "caf",
    "aiff",
    "aif",
    "flac",
    "mp4",
  ]

  static func stageAudioFile(
    from sourceURL: URL,
    typeIdentifier: String,
    suggestedTitle: String?,
    appGroupId: String,
    coordinateRead: Bool
  ) throws -> String {
    guard sourceURL.isFileURL else {
      throw ShareImportError.invalidFileURL
    }

    let didAccess = sourceURL.startAccessingSecurityScopedResource()
    defer {
      if didAccess {
        sourceURL.stopAccessingSecurityScopedResource()
      }
    }

    guard let containerURL = FileManager.default.containerURL(
      forSecurityApplicationGroupIdentifier: appGroupId
    ) else {
      throw ShareImportError.missingAppGroup
    }

    let fileExtension = try resolveExtension(for: sourceURL, typeIdentifier: typeIdentifier)

    let importsDir = containerURL.appendingPathComponent(importsFolderName, isDirectory: true)
    try FileManager.default.createDirectory(at: importsDir, withIntermediateDirectories: true)
    excludeFromBackup(importsDir)

    let importId = UUID().uuidString.lowercased()
    let audioFileName = "\(importId).\(fileExtension)"
    let destinationAudioURL = importsDir.appendingPathComponent(audioFileName)

    if FileManager.default.fileExists(atPath: destinationAudioURL.path) {
      try FileManager.default.removeItem(at: destinationAudioURL)
    }

    do {
      if coordinateRead {
        var coordinationError: NSError?
        var copyError: Error?
        NSFileCoordinator().coordinate(readingItemAt: sourceURL, options: [], error: &coordinationError) {
          coordinatedURL in
          do {
            try FileManager.default.copyItem(at: coordinatedURL, to: destinationAudioURL)
          } catch {
            copyError = error
          }
        }
        if let error = coordinationError ?? copyError {
          throw error
        }
      } else {
        try FileManager.default.copyItem(at: sourceURL, to: destinationAudioURL)
      }
    } catch {
      try? FileManager.default.removeItem(at: destinationAudioURL)
      throw ShareImportError.copyFailed
    }

    excludeFromBackup(destinationAudioURL)

    let originalFileName = sourceURL.lastPathComponent.trimmingCharacters(in: .whitespacesAndNewlines)
    let manifest = SharedCallImportManifest(
      version: manifestVersion,
      importId: importId,
      fileName: originalFileName.isEmpty ? "Call Recording.\(fileExtension)" : originalFileName,
      audioFile: audioFileName,
      fileExtension: fileExtension,
      createdAtMs: Int64(Date().timeIntervalSince1970 * 1000),
      suggestedTitle: suggestedTitle
    )

    do {
      let manifestData = try JSONEncoder().encode(manifest)
      let manifestURL = importsDir.appendingPathComponent("\(importId).json")
      // Write atomically AFTER copy succeeds so the host app never reads a partial file.
      try manifestData.write(to: manifestURL, options: .atomic)
      excludeFromBackup(manifestURL)
    } catch {
      try? FileManager.default.removeItem(at: destinationAudioURL)
      throw ShareImportError.copyFailed
    }

    return importId
  }

  private static func resolveExtension(for url: URL, typeIdentifier: String) throws -> String {
    let pathExt = url.pathExtension.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if allowedAudioExtensions.contains(pathExt) {
      return pathExt
    }
    if pathExt == "opus" || pathExt == "ogg" || pathExt == "webm" {
      throw ShareImportError.unsupportedFormat(pathExt)
    }
    if let preferred = UTType(typeIdentifier)?.preferredFilenameExtension?.lowercased(),
       allowedAudioExtensions.contains(preferred) {
      return preferred
    }
    if !pathExt.isEmpty {
      throw ShareImportError.unsupportedFormat(pathExt)
    }
    // Generic public.audio without an extension defaults to m4a (Apple Notes / Voice Memos).
    if typeIdentifier == UTType.audio.identifier || typeIdentifier == "com.apple.m4a-audio" {
      return "m4a"
    }
    throw ShareImportError.unsupportedFormat(typeIdentifier)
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
    "com.apple.quicktime-audio",
    UTType.wav.identifier,
    UTType.mp3.identifier,
    UTType.audio.identifier,
  ]

  private struct AttachmentCandidate {
    let provider: NSItemProvider
    let typeIdentifier: String
    let suggestedTitle: String?
  }

  private var hasStartedImport = false
  private var isCancelled = false
  private var activeProgress: Progress?
  private var pendingCandidates: [AttachmentCandidate] = []
  private var currentCandidateIndex = 0
  private var stagedImportIds: [String] = []
  private var lastErrorMessage: String?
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
    statusLabel.textColor = .label
    statusLabel.numberOfLines = 3
    statusLabel.textAlignment = .center

    actionButton.translatesAutoresizingMaskIntoConstraints = false
    actionButton.setTitle("Cancel", for: .normal)
    actionButton.titleLabel?.font = UIFont.preferredFont(forTextStyle: .footnote)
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

  @objc private func handleActionTap() {
    isCancelled = true
    activeProgress?.cancel()
    activeProgress = nil
    let error = NSError(domain: "OpenWhisprShare", code: NSUserCancelledError, userInfo: nil)
    extensionContext?.cancelRequest(withError: error)
  }

  private func importSharedAudio() {
    pendingCandidates = collectAudioCandidates()
    currentCandidateIndex = 0
    stagedImportIds = []
    lastErrorMessage = nil
    guard !pendingCandidates.isEmpty else {
      finishWithError("No supported audio recording was found.")
      return
    }
    processNextCandidate()
  }

  private func processNextCandidate() {
    guard !isCancelled else { return }

    if currentCandidateIndex >= pendingCandidates.count {
      if let firstImportId = stagedImportIds.first {
        openHostApp(importId: firstImportId)
      } else {
        finishWithError(lastErrorMessage ?? "Couldn't read the shared audio file.")
      }
      return
    }

    let candidate = pendingCandidates[currentCandidateIndex]
    currentCandidateIndex += 1
    let groupId = appGroupId
    let typeId = candidate.typeIdentifier
    let suggestedTitle = candidate.suggestedTitle

    let onStageFinished: @Sendable (Result<String, Error>) -> Void = { [weak self] result in
      Task { @MainActor [weak self] in
        guard let self, !self.isCancelled else { return }
        self.activeProgress = nil
        switch result {
        case .success(let importId):
          self.stagedImportIds.append(importId)
        case .failure(let error):
          if let message = (error as? LocalizedError)?.errorDescription {
            self.lastErrorMessage = message
          }
        }
        self.processNextCandidate()
      }
    }

    if typeId == UTType.fileURL.identifier {
      activeProgress = candidate.provider.loadObject(ofClass: URL.self) { url, error in
        guard let sourceURL = url, error == nil else {
          onStageFinished(.failure(ShareImportError.invalidFileURL))
          return
        }
        do {
          let importId = try SharedAudioStager.stageAudioFile(
            from: sourceURL,
            typeIdentifier: typeId,
            suggestedTitle: suggestedTitle,
            appGroupId: groupId,
            coordinateRead: true
          )
          onStageFinished(.success(importId))
        } catch {
          onStageFinished(.failure(error))
        }
      }
      return
    }

    activeProgress = candidate.provider.loadFileRepresentation(forTypeIdentifier: typeId) { url, error in
      guard let sourceURL = url, error == nil else {
        onStageFinished(.failure(ShareImportError.invalidFileURL))
        return
      }
      // File representations are deleted as soon as this closure returns, so stage synchronously
      // on this background queue before hopping back to @MainActor.
      do {
        let importId = try SharedAudioStager.stageAudioFile(
          from: sourceURL,
          typeIdentifier: typeId,
          suggestedTitle: suggestedTitle,
          appGroupId: groupId,
          coordinateRead: false
        )
        onStageFinished(.success(importId))
      } catch {
        onStageFinished(.failure(error))
      }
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

    var audioCandidates: [AttachmentCandidate] = []
    var fileURLCandidates: [AttachmentCandidate] = []

    for item in items {
      let itemTitle =
        sanitizeTitle(item.attributedTitle?.string)
        ?? sanitizeTitle(item.attributedContentText?.string)
        ?? fallbackSharedTitle

      for provider in item.attachments ?? [] {
        if let matchedType = Self.preferredAudioTypeIdentifiers.first(where: {
          provider.hasItemConformingToTypeIdentifier($0)
        }) {
          audioCandidates.append(
            AttachmentCandidate(
              provider: provider,
              typeIdentifier: matchedType,
              suggestedTitle: itemTitle
            )
          )
        } else if provider.hasItemConformingToTypeIdentifier(UTType.fileURL.identifier) {
          fileURLCandidates.append(
            AttachmentCandidate(
              provider: provider,
              typeIdentifier: UTType.fileURL.identifier,
              suggestedTitle: itemTitle
            )
          )
        }
      }
    }

    return audioCandidates.isEmpty ? fileURLCandidates : audioCandidates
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

    // iOS 18+ blocks the deprecated UIApplication.openURL(_:) selector inside extensions.
    // Walk the responder chain to call UIApplication.open(_:options:completionHandler:).
    var responder: UIResponder? = self
    while let current = responder {
      if let application = current as? UIApplication {
        application.open(deepLinkURL, options: [:]) { [weak self] success in
          Task { @MainActor [weak self] in
            guard let self else { return }
            if success {
              self.extensionContext?.completeRequest(returningItems: nil)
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
    spinner.stopAnimating()
    spinner.isHidden = true
    statusLabel.text = "Saved — open \(displayName) to finish importing."
    actionButton.setTitle("Done", for: .normal)
    DispatchQueue.main.asyncAfter(deadline: .now() + 2.2) { [weak self] in
      guard let self, !self.isCancelled else { return }
      self.extensionContext?.completeRequest(returningItems: nil)
    }
  }

  private func finishWithError(_ message: String) {
    spinner.stopAnimating()
    spinner.isHidden = true
    statusLabel.text = message
    actionButton.setTitle("Dismiss", for: .normal)
    DispatchQueue.main.asyncAfter(deadline: .now() + 2.5) { [weak self] in
      guard let self, !self.isCancelled else { return }
      let error = NSError(
        domain: "OpenWhisprShare",
        code: 0,
        userInfo: [NSLocalizedDescriptionKey: message]
      )
      self.extensionContext?.cancelRequest(withError: error)
    }
  }
}

private extension String {
  var nilIfEmpty: String? {
    isEmpty ? nil : self
  }
}
