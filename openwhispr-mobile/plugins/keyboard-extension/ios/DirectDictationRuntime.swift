import AVFoundation
import CallKit
import os
import UIKit

/// What the keyboard's view controller asks of the direct path. The runtime in the keyboard;
/// a fake in the touch tests.
@MainActor
protocol DirectDictationControlling: AnyObject {
  var canRecordHere: Bool { get }
  var canRecordHereWithoutPreparing: Bool { get }
  var state: DirectDictationState { get }
  var isStartingOverBluetooth: Bool { get }
  var readDocumentID: (() -> UUID?)? { get set }
  /// The text before the cursor: what tells a field iOS has renamed is still the same place.
  var readContextBefore: (() -> String?)? { get set }
  /// A take waits to be inserted: finished text that was not typed, or an uploaded take not yet sent.
  var hasHeldDictation: Bool { get }
  var onHeldChange: (() -> Void)? { get set }
  func insertHeld()
  func discardHeld()
  func fieldChanged()
  var onStateChange: ((DirectDictationState) -> Void)? { get set }
  var onLevel: ((Float) -> Void)? { get set }
  var onText: ((String) -> Void)? { get set }
  /// One line per on-device model load or transcription (timings and MB, never text). The runtime
  /// also keeps them in `direct-dictations/local-model.log` in the App Group.
  var onLocalModelLog: ((String) -> Void)? { get set }
  /// One line per unexpected capture end or start timeout, for keyboard diagnostics.
  var onCaptureLog: ((String) -> Void)? { get set }
  /// The on-device model became ready or stopped being ready (loaded, released, swapped), so
  /// whether the keyboard can dictate this way may have changed. Called on the main thread,
  /// never from inside an eligibility read.
  var onLocalModelReadyChange: (() -> Void)? { get set }
  func attach(to view: UIView)
  /// Starts loading the on-device model a Local snapshot names, so the next tap can use it.
  func warmUp()
  /// Starts warming the microphone on touch-down so hardware spin-up overlaps the tap.
  func prepareCapture()
  /// Cancels an unclaimed touch-down microphone prewarm.
  func cancelPreparedCapture()
  /// A memory warning: lets go of the on-device model once no transcription needs it.
  func releaseLocalModelWhenIdle()
  func start()
  func confirm()
  func cancel()
  func keyboardWillDisappear()
  func keyboardDidAppear()
  /// The voice assistant can be asked here without the app: as `canRecordHere`, for a snapshot
  /// that lets the keyboard run the assistant.
  var canAssistHere: Bool { get }
  /// Every version the assistant has written in its session, for the review card.
  var onAssistantResult: ((DirectAssistantResult) -> Void)? { get set }
  /// An assistant failure that happened while the keyboard was hidden, surfaced on return.
  var onAssistantFailure: ((DirectFailure) -> Void)? { get set }
  /// The take or request in progress is the assistant's.
  var isAssistantTurn: Bool { get }
  var assistantNeedsSetup: Bool { get }
  var assistantNeedsSignIn: Bool { get }
  var assistantResult: DirectAssistantResult? { get }
  func selectAssistantVersion(_ index: Int, sessionId: String)
  func dismissAssistant(sessionId: String)
  /// Both return why nothing started, or nil once under way.
  func startAssistant(field: DirectAssistantField, followUpOf sessionId: String?) -> DirectFailure?
  func regenerateAssistant(sessionId: String) -> DirectFailure?
}

extension DirectDictationControlling {
  var canRecordHereWithoutPreparing: Bool { canRecordHere }
}

/// Real dependencies for `DirectDictation`, one per keyboard process. The view controller is
/// recreated by iOS within a process, so it attaches to this rather than owning the dictation.
@available(iOS 26.0, *)
@MainActor
final class DirectDictationRuntime {
  private static var _shared: DirectDictationRuntime?

  #if !OPENWHISPR_KEYBOARD_EXTENSION
  static var containerURLResolver: (String) -> URL? = {
    FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: $0)
  }

  static func resetSharedForTesting() {
    _shared?.capture.reset()
    _shared = nil
  }
  #endif

  /// Process-wide runtime. If an earlier initialization occurred before the App Group container
  /// was accessible (`hasContainer == false`), re-initializes once the container becomes
  /// available so a transient startup or Full-Access race cannot permanently disable direct
  /// dictation for the lifetime of the keyboard extension process.
  static var shared: DirectDictationRuntime {
    if let existing = _shared {
      if !existing.hasContainer,
        existing.dictation.state == .idle,
        let container = Self.resolveContainerURL()
      {
        existing.capture.reset()
        let refreshed = DirectDictationRuntime(container: container)
        refreshed.copyCallbacks(from: existing)
        _shared = refreshed
        if let view = existing.attachedView {
          refreshed.attach(to: view)
        }
        if existing.isKeyboardVisible {
          // Defer keyboardDidAppear() off the getter stack so resuming a pending Cloud take
          // cannot re-enter `shared` or have its state transition overwritten by an in-progress
          // refreshRecordButton()/refreshAgentButton() caller.
          refreshed.isKeyboardVisible = true
          DispatchQueue.main.async { [weak refreshed] in
            guard let refreshed, Self._shared === refreshed, refreshed.isKeyboardVisible else { return }
            refreshed.keyboardDidAppear()
          }
        } else if existing.hasObservedDisappear {
          refreshed.keyboardWillDisappear()
        }
        return refreshed
      }
      return existing
    }
    let created = DirectDictationRuntime(container: Self.resolveContainerURL())
    _shared = created
    return created
  }

  /// Already-initialized runtime, if any. Cleanup paths use this so they never instantiate
  /// `DirectDictationRuntime` while Full Access is off or before direct dictation is needed.
  static var sharedIfLoaded: DirectDictationRuntime? { _shared }

  let dictation: DirectDictation
  private let capture = WebAudioCapture()
  private let appleCleaner = KeyboardAppleCleanupRunner()
  private let callObserver: CXCallObserver
  private let audioResumer: AudioSessionResumer
  let hasContainer: Bool
  private weak var attachedView: UIView?
  private var isKeyboardVisible = false
  private var hasObservedDisappear = false
  #if canImport(FluidAudio)
  private let parakeet: KeyboardParakeetTranscriber
  /// Every model line also goes to the App Group file, which a Release build can be read from.
  private let localModelLog: DirectLocalModelLog?
  private var localModelLogListener: ((String) -> Void)?
  #endif

  private static var appGroupId: String { "group.\(containingAppBundleIdentifier)" }

  private static func resolveContainerURL() -> URL? {
    #if !OPENWHISPR_KEYBOARD_EXTENSION
    return containerURLResolver(appGroupId)
    #else
    return FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroupId)
    #endif
  }

  private init(container: URL?) {
    let appGroupId = Self.appGroupId
    let defaults = UserDefaults(suiteName: appGroupId)
    hasContainer = container != nil
    let folder = (container ?? FileManager.default.temporaryDirectory)
      .appendingPathComponent(DirectDictationStore.folderName, isDirectory: true)
    let store = DirectDictationStore(directory: folder, now: { Int64(Date().timeIntervalSince1970 * 1000) })
    store.prune()
    #if canImport(FluidAudio)
    let parakeet = KeyboardParakeetTranscriber(appGroupContainer: container)
    self.parakeet = parakeet
    localModelLog = container.map { _ in DirectLocalModelLog(url: folder.appendingPathComponent(DirectLocalModelLog.fileName)) }
    let localTranscriber: DirectLocalTranscriber? = parakeet
    #else
    let localTranscriber: DirectLocalTranscriber? = nil
    #endif

    let callObserver = CXCallObserver()
    let audioResumer = AudioSessionResumer()
    self.callObserver = callObserver
    self.audioResumer = audioResumer

    capture.isBluetoothRoute = { DirectAudioRoute.hasBluetoothPort(Self.routePortTypes()) }
    dictation = DirectDictation(DirectDependencies(
      capture: capture,
      transport: URLSessionTransport(),
      scheduler: MainQueueScheduler(),
      store: store,
      readConfigJSON: { defaults?.string(forKey: "keyboard_direct_config") },
      readAssistantContextJSON: { defaults?.string(forKey: "keyboard_assistant_context") },
      readCookie: { userId in KeyboardCredentialStore.readCookie(accessGroup: appGroupId, userId: userId) },
      readOpenAIKey: { userId in KeyboardCredentialStore.readOpenAIKey(accessGroup: appGroupId, userId: userId) },
      readTone: { defaults?.string(forKey: "keyboard_dictation_tone") ?? "default" },
      readStyleRule: { directDictationStyleRule() },
      readTranslation: { directDictationTranslation() },
      readRoutePortTypes: { Self.routePortTypes() },
      encode: { pcm, m4a, gain in try DirectAudioEncoder.encodeAAC(pcmURL: pcm, m4aURL: m4a, gain: gain) },
      // The job id format the keyboard already uses: <ms>-<UUID>.
      makeJobId: { "\(Int64(Date().timeIntervalSince1970 * 1000))-\(UUID().uuidString)" },
      makeBoundary: { "OpenWhispr-\(UUID().uuidString)" },
      localTranscriber: localTranscriber,
      appleCleaner: appleCleaner,
      isMeetingRecording: {
        MeetingCaptureLease.isMeetingRecording(defaults: defaults, nowMs: Int64(Date().timeIntervalSince1970 * 1000))
      },
      isOtherAudioPlaying: { [capture] in
        // Touch-down prewarm already verified no other audio was playing before starting WebKit's
        // AudioContext in WebKit's GPU process, and right after stop() WebKit's GPU process is
        // still asynchronously closing that session; re-checking isOtherAudioPlaying in either
        // window can see our own session, falsely marking audio paused or tripping handoff.
        MainActor.assumeIsolated { !capture.isPrewarming && !capture.isReleasingAudio }
          && AVAudioSession.sharedInstance().isOtherAudioPlaying
      },
      isCallActive: { callObserver.calls.contains { !$0.hasEnded } },
      holdOtherAudio: { audioResumer.hold() },
      resumeOtherAudio: { audioResumer.resume() },
      cancelAudioResume: { audioResumer.invalidate() },
      isHoldingOtherAudio: { audioResumer.isHolding },
      isAudioResumeInFlight: { audioResumer.hasPendingSessionWork },
      dropHeldOtherAudio: { audioResumer.releaseWithoutNotifying() }
    ))
    #if canImport(FluidAudio)
    parakeet.log = { [weak self] line in
      self?.localModelLog?.append(line, at: Date())
      self?.localModelLogListener?(line)
    }
    #endif
  }

  /// The path is usable right now: the snapshot and the session allow it, OpenWhispr has the
  /// microphone, and `isEligible` allows direct capture (it returns false while the app records
  /// a meeting, during an active call, or while other audio plays unless pausing other audio is
  /// enabled).
  var canRecordHere: Bool { canCapture(dictation.isEligible) }

  /// Read-only eligibility for idle polling: avoids starting a Core ML load while typing.
  var canRecordHereWithoutPreparing: Bool { canCapture(dictation.isEligibleWithoutPreparing) }

  /// As `canRecordHere`, for an instruction to the voice assistant.
  var canAssistHere: Bool { canCapture(dictation.canAssist) }

  private func canCapture(_ eligible: @autoclosure () -> Bool) -> Bool {
    hasContainer && readDocumentID?() != nil && eligible() && AVAudioApplication.shared.recordPermission == .granted
  }

  /// Moves the hidden web view into this controller's view. The web view is only made for a
  /// keyboard that can dictate this way.
  func attach(to view: UIView) {
    attachedView = view
    guard hasContainer, dictation.isEligibleIgnoringTranslation(prepareLocal: false) else { return }
    capture.attach(to: view)
  }

  private func copyCallbacks(from previous: DirectDictationRuntime) {
    readDocumentID = previous.readDocumentID
    readContextBefore = previous.readContextBefore
    onHeldChange = previous.onHeldChange
    onStateChange = previous.onStateChange
    onLevel = previous.onLevel
    onText = previous.onText
    onLocalModelLog = previous.onLocalModelLog
    onCaptureLog = previous.onCaptureLog
    onLocalModelReadyChange = previous.onLocalModelReadyChange
    onAssistantResult = previous.onAssistantResult
    onAssistantFailure = previous.onAssistantFailure
  }

  private static func routePortTypes() -> [String] {
    let route = AVAudioSession.sharedInstance().currentRoute
    return (route.inputs + route.outputs).map { $0.portType.rawValue }
  }

  // As KeyboardViewController and KeyboardHandoffProvider resolve it.
  private static var containingAppBundleIdentifier: String {
    if let configured = Bundle.main.object(forInfoDictionaryKey: "OpenWhisprContainingAppBundleIdentifier") as? String,
      !configured.isEmpty
    {
      return configured
    }
    let bundleID = Bundle.main.bundleIdentifier ?? "com.gizmolabs.openwhispr.keyboard"
    let suffix = ".keyboard"
    return bundleID.hasSuffix(suffix) ? String(bundleID.dropLast(suffix.count)) : bundleID
  }
}

@available(iOS 26.0, *)
extension DirectDictationRuntime: DirectDictationControlling {
  var state: DirectDictationState { dictation.state }
  var isStartingOverBluetooth: Bool { dictation.isStartingOverBluetooth }

  var readDocumentID: (() -> UUID?)? {
    get { dictation.readDocumentID }
    set { dictation.readDocumentID = newValue }
  }

  var readContextBefore: (() -> String?)? {
    get { dictation.readContextBefore }
    set { dictation.readContextBefore = newValue }
  }

  var hasHeldDictation: Bool { dictation.hasHeldDictation }

  var onHeldChange: (() -> Void)? {
    get { dictation.onHeldChange }
    set { dictation.onHeldChange = newValue }
  }

  func insertHeld() { dictation.insertHeld() }
  func discardHeld() { dictation.discardHeld() }
  func fieldChanged() { dictation.fieldChanged() }

  var onStateChange: ((DirectDictationState) -> Void)? {
    get { dictation.onStateChange }
    set { dictation.onStateChange = newValue }
  }

  var onLevel: ((Float) -> Void)? {
    get { dictation.onLevel }
    set { dictation.onLevel = newValue }
  }

  var onText: ((String) -> Void)? {
    get { dictation.onText }
    set { dictation.onText = newValue }
  }

  var onLocalModelLog: ((String) -> Void)? {
    get {
      #if canImport(FluidAudio)
      return localModelLogListener
      #else
      return nil
      #endif
    }
    set {
      #if canImport(FluidAudio)
      localModelLogListener = newValue
      #endif
    }
  }

  var onCaptureLog: ((String) -> Void)? {
    get { dictation.onCaptureLog }
    set { dictation.onCaptureLog = newValue }
  }

  var onLocalModelReadyChange: (() -> Void)? {
    get {
      #if canImport(FluidAudio)
      return parakeet.onReadyChange
      #else
      return nil
      #endif
    }
    set {
      #if canImport(FluidAudio)
      parakeet.onReadyChange = newValue
      #endif
    }
  }

  // Reading eligibility asks the transcriber to prepare a Local snapshot's model.
  func warmUp() { _ = dictation.isEligible }
  func prepareCapture() { dictation.prepareCapture() }
  func cancelPreparedCapture() { dictation.cancelPreparedCapture() }

  func releaseLocalModelWhenIdle() {
    #if canImport(FluidAudio)
    parakeet.releaseWhenIdle()
    #endif
  }

  func start() { dictation.start() }
  func confirm() { dictation.confirm() }
  func cancel() { dictation.cancel() }
  func keyboardWillDisappear() {
    isKeyboardVisible = false
    hasObservedDisappear = true
    dictation.keyboardWillDisappear()
  }

  func keyboardDidAppear() {
    isKeyboardVisible = true
    dictation.keyboardDidAppear()
  }

  var onAssistantResult: ((DirectAssistantResult) -> Void)? {
    get { dictation.onAssistantResult }
    set { dictation.onAssistantResult = newValue }
  }

  var onAssistantFailure: ((DirectFailure) -> Void)? {
    get { dictation.onAssistantFailure }
    set { dictation.onAssistantFailure = newValue }
  }

  var isAssistantTurn: Bool { dictation.isAssistantTurn }

  var assistantNeedsSetup: Bool { dictation.assistantNeedsSetup }
  var assistantNeedsSignIn: Bool { dictation.assistantNeedsSignIn }
  var assistantResult: DirectAssistantResult? { dictation.assistantResult }

  func selectAssistantVersion(_ index: Int, sessionId: String) {
    dictation.selectAssistantVersion(index, sessionId: sessionId)
  }

  func dismissAssistant(sessionId: String) { dictation.dismissAssistant(sessionId: sessionId) }

  func startAssistant(field: DirectAssistantField, followUpOf sessionId: String?) -> DirectFailure? {
    dictation.startAssistant(field: field, followUpOf: sessionId)
  }

  func regenerateAssistant(sessionId: String) -> DirectFailure? {
    dictation.regenerateAssistant(sessionId: sessionId)
  }
}

/// Follows no redirect for a request that carries the user's OpenAI key, so the key never reaches
/// another address.
private final class DirectRedirectPolicy: NSObject, URLSessionTaskDelegate {
  func urlSession(
    _ session: URLSession, task: URLSessionTask, willPerformHTTPRedirection response: HTTPURLResponse,
    newRequest request: URLRequest, completionHandler: @escaping (URLRequest?) -> Void
  ) {
    let carriesAuth =
      task.originalRequest?.value(forHTTPHeaderField: "Authorization") != nil
      || task.currentRequest?.value(forHTTPHeaderField: "Authorization") != nil
      || request.value(forHTTPHeaderField: "Authorization") != nil
    completionHandler(carriesAuth ? nil : request)
  }
}

/// No cookie store or cache, so the only credential sent is the request's own Cookie or
/// Authorization header, and completions come back on the main thread, where `DirectDictation` lives.
private final class URLSessionTransport: DirectTransport {
  private let session: URLSession = {
    let configuration = URLSessionConfiguration.ephemeral
    configuration.httpCookieStorage = nil
    configuration.httpShouldSetCookies = false
    configuration.urlCache = nil
    configuration.waitsForConnectivity = false
    return URLSession(configuration: configuration, delegate: DirectRedirectPolicy(), delegateQueue: nil)
  }()

  deinit {
    session.finishTasksAndInvalidate()
  }

  func upload(_ request: URLRequest, fromFile: URL, completion: @escaping (Int, Data) -> Void) -> DirectCancellable {
    let task = session.uploadTask(with: request, fromFile: fromFile) { data, response, error in
      Self.deliver(data, response, error, completion)
    }
    task.resume()
    return TaskCancellable(task: task)
  }

  func send(_ request: URLRequest, completion: @escaping (Int, Data) -> Void) -> DirectCancellable {
    let task = session.dataTask(with: request) { data, response, error in
      Self.deliver(data, response, error, completion)
    }
    task.resume()
    return TaskCancellable(task: task)
  }

  func stream(_ request: URLRequest, completion: @escaping (DirectAssistantOutcome) -> Void) -> DirectCancellable {
    let task = Task { @MainActor in
      guard !Task.isCancelled else { return }
      let outcome = await DirectAssistantRequests.stream(request, using: session)
      if !Task.isCancelled { completion(outcome) }
    }
    return StreamCancellable(task: task)
  }

  private static func deliver(
    _ data: Data?, _ response: URLResponse?, _ error: Error?, _ completion: @escaping (Int, Data) -> Void
  ) {
    let status = error == nil ? ((response as? HTTPURLResponse)?.statusCode ?? 0) : 0
    let body = data ?? Data()
    DispatchQueue.main.async { completion(status, body) }
  }
}

private struct StreamCancellable: DirectCancellable {
  let task: Task<Void, Never>
  func cancel() { task.cancel() }
}

private struct TaskCancellable: DirectCancellable {
  let task: URLSessionTask
  func cancel() { task.cancel() }
}

private struct MainQueueScheduler: DirectScheduler {
  func after(_ seconds: TimeInterval, _ work: @escaping () -> Void) -> DirectCancellable {
    let item = DispatchWorkItem(block: work)
    DispatchQueue.main.asyncAfter(deadline: .now() + seconds, execute: item)
    return WorkItemCancellable(item: item)
  }
}

private struct WorkItemCancellable: DirectCancellable {
  let item: DispatchWorkItem
  func cancel() { item.cancel() }
}

/// Gets the user's audio playing again after a take paused it. WebKit's capture pauses other audio
/// and ends its session without `.notifyOthersOnDeactivation`, and iOS tells a paused app it may
/// play again only when the session that interrupted it ends with that option. So a take that
/// starts while other audio plays first activates a non-mixable session of the keyboard's own
/// (`hold`), which pauses the audio. WebKit's capture then interrupts that session; once capture
/// has let go, `resume` takes it back and ends it with the notice. A session ended while
/// interrupted sends nothing, which is why it is taken back first.
///
/// Checked on an iPhone 16 Pro (iOS 27.2) with Spotify: the song resumed within 1.5 s. Holding
/// added about 0.75 s before capture started, only for takes that start while audio plays.
/// A generation token drops queued work if a new take starts first.
private final class AudioSessionResumer: @unchecked Sendable {
  private static let logger = Logger(subsystem: "com.gizmolabs.openwhispr.keyboard", category: "Audio")

  private let lock = NSLock()
  private var generation = 0
  /// The keyboard's session paused other audio and hasn't been ended yet.
  private var holding = false
  /// Something (WebKit's capture) interrupted the keyboard's session while it was held.
  private var interruptedWhileHolding = false
  /// True while `resume()` is executing AVAudioSession work on `queue`.
  private var resumingOnQueue = false
  /// Number of `releaseWithoutNotifying()` deactivations queued or executing on `queue`.
  private var pendingDeactivations = 0
  private let queue = DispatchQueue(label: "com.gizmolabs.openwhispr.keyboard.audioResume", qos: .userInitiated)
  private var interruptionObserver: NSObjectProtocol?

  var isHolding: Bool {
    lock.lock()
    defer { lock.unlock() }
    return holding
  }

  var hasPendingSessionWork: Bool {
    lock.lock()
    defer { lock.unlock() }
    return holding || resumingOnQueue || pendingDeactivations > 0
  }

  init() {
    interruptionObserver = NotificationCenter.default.addObserver(
      forName: AVAudioSession.interruptionNotification, object: AVAudioSession.sharedInstance(), queue: nil
    ) { [weak self] note in
      guard let self,
        let raw = note.userInfo?[AVAudioSessionInterruptionTypeKey] as? UInt,
        AVAudioSession.InterruptionType(rawValue: raw) == .began
      else { return }
      self.lock.lock()
      if self.holding { self.interruptedWhileHolding = true }
      self.lock.unlock()
    }
  }

  deinit {
    if let interruptionObserver { NotificationCenter.default.removeObserver(interruptionObserver) }
  }

  func invalidate() {
    lock.lock()
    generation += 1
    let inFlight = resumingOnQueue || pendingDeactivations > 0
    lock.unlock()
    if inFlight {
      // Wait when `resume()` is mid-flight or a `releaseWithoutNotifying()` deactivation is
      // queued/running on `queue`, so it finishes before the new take inspects `isHolding` /
      // `isOtherAudioPlaying` or starts WebKit capture.
      queue.sync {}
    }
  }

  /// Called on the main thread just before capture starts, so it completes first. Serialized on
  /// `queue` after bumping `generation` so it never races an in-flight `resume()`.
  func hold() {
    lock.lock()
    generation += 1
    lock.unlock()
    queue.sync {
      self.lock.lock()
      self.holding = true
      self.interruptedWhileHolding = false
      self.lock.unlock()
      let session = AVAudioSession.sharedInstance()
      do {
        // Not mixable: it has to interrupt the other audio for iOS to notify it when it ends.
        try session.setCategory(.playback)
        try session.setActive(true)
      } catch {
        self.lock.lock()
        self.holding = false
        self.interruptedWhileHolding = false
        self.lock.unlock()
        self.logError("Failed to activate audio session before capture: \(error.localizedDescription)")
      }
    }
  }

  /// Drops a held session without telling other apps to play again (used when a resume expired
  /// across suspension or a phone call started before the resume fired).
  func releaseWithoutNotifying() {
    lock.lock()
    generation += 1
    let wasHolding = holding
    if wasHolding {
      holding = false
      interruptedWhileHolding = false
      pendingDeactivations += 1
    }
    lock.unlock()
    guard wasHolding else { return }
    queue.async { [weak self] in
      guard let self else { return }
      defer {
        self.lock.lock()
        self.pendingDeactivations -= 1
        self.lock.unlock()
      }
      try? AVAudioSession.sharedInstance().setActive(false)
    }
  }

  func resume() {
    let token = currentGeneration()
    queue.async { [weak self] in
      guard let self else { return }
      self.lock.lock()
      guard self.generation == token, self.holding else {
        self.lock.unlock()
        return
      }
      self.resumingOnQueue = true
      let wasInterrupted = self.interruptedWhileHolding
      self.lock.unlock()
      defer {
        self.lock.lock()
        self.resumingOnQueue = false
        self.lock.unlock()
      }
      let session = AVAudioSession.sharedInstance()
      if wasInterrupted {
        // The user (or iOS) already restarted the audio: taking the session back would pause it
        // again, and an interrupted session ends with nothing to undo.
        if session.isOtherAudioPlaying {
          self.lock.lock()
          guard self.generation == token else {
            self.lock.unlock()
            return
          }
          self.holding = false
          self.interruptedWhileHolding = false
          self.lock.unlock()
          try? session.setActive(false)
          return
        }
        guard self.currentGeneration() == token else { return }
        do {
          try session.setActive(true)
          self.lock.lock()
          self.interruptedWhileHolding = false
          self.lock.unlock()
        } catch {
          self.logError("Failed to take the audio session back after capture: \(error.localizedDescription)")
        }
      }
      self.lock.lock()
      guard self.generation == token else {
        // A new take invalidated this resume; leave `holding` intact so the new take adopts it
        // via `isHolding` and resumes the audio when it finishes.
        self.lock.unlock()
        return
      }
      self.holding = false
      self.interruptedWhileHolding = false
      self.lock.unlock()
      do {
        try session.setActive(false, options: .notifyOthersOnDeactivation)
      } catch {
        self.logError("Failed to deactivate audio session with notifyOthersOnDeactivation: \(error.localizedDescription)")
        try? session.setActive(false)
      }
    }
  }

  private func currentGeneration() -> Int {
    lock.lock()
    defer { lock.unlock() }
    return generation
  }

  private func logError(_ message: String) {
    Self.logger.error("\(message, privacy: .public)")
    #if DEBUG
    NSLog("[OpenWhisprKeyboard] %@", message)
    #endif
  }
}
