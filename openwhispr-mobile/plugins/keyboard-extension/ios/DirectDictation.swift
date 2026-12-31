import CryptoKit
import Foundation

protocol DirectCancellable {
  func cancel()
}

struct ClosureCancellable: DirectCancellable {
  let onCancel: () -> Void
  func cancel() { onCancel() }
}

/// The microphone. `WebAudioCapture` in the keyboard; a fake in tests.
protocol DirectCapture: AnyObject {
  /// Capture is running.
  var onStarted: (() -> Void)? { get set }
  /// 16 kHz Int16 PCM, and its RMS (0...1).
  var onAudio: ((Data, Float) -> Void)? { get set }
  /// Capture ended. `stop()` must emit `"stopped"` synchronously so every end of capture passes
  /// through `onEnded` for state transitions and audio-resume scheduling.
  var onEnded: ((String) -> Void)? { get set }
  /// WebKit finished closing its audio graph and stopping capture tracks. `lateStream` is true
  /// when a pending `getUserMedia` resolved only after `stop()` had already been called.
  var onAudioReleased: ((_ lateStream: Bool) -> Void)? { get set }
  /// Starts spinning up the microphone ahead of `start()` (e.g. on touch-down).
  func prewarm()
  /// Drops an unclaimed `prewarm()` when the touch cancels or lifts outside.
  func cancelPrewarm()
  func start()
  func stop()
  /// Stops capture and resets the underlying audio session/web view after a capture failure.
  func reset()
}

extension DirectCapture {
  func prewarm() {}
  func cancelPrewarm() {}
  func reset() { stop() }
}

protocol DirectTransport {
  /// Status 0 means a transport error.
  func upload(_ request: URLRequest, fromFile: URL, completion: @escaping (Int, Data) -> Void) -> DirectCancellable
  func send(_ request: URLRequest, completion: @escaping (Int, Data) -> Void) -> DirectCancellable
  func stream(_ request: URLRequest, completion: @escaping (DirectAssistantOutcome) -> Void) -> DirectCancellable
}

protocol DirectScheduler {
  func after(_ seconds: TimeInterval, _ work: @escaping () -> Void) -> DirectCancellable
}

enum DirectFailure: Equatable {
  /// "Tap to open app"
  case captureUnavailable
  /// "No speech"
  case noSpeech
  /// "Tap to open app"
  case signInAgain
  /// "Set up in app"
  case setUpInApp
  /// "Limit reached"
  case limitReached
  /// "Try again"
  case tryAgain
  /// "Start over": the assistant session a change or another version was asked of has ended.
  case sessionExpired
  /// "Reply too long": the model hit its output limit before finishing.
  case responseTruncated
}

enum DirectDictationState: Equatable {
  case idle
  case starting
  case recording
  case transcribing
  /// The voice assistant is writing: its request is in flight, with no take behind it.
  case writing
  case failed(DirectFailure)
}

struct DirectDependencies {
  var capture: DirectCapture
  var transport: DirectTransport
  var scheduler: DirectScheduler
  var store: DirectDictationStore
  var readConfigJSON: () -> String?
  /// The user's calendar for the assistant's own requests; nil while the app withholds it.
  var readAssistantContextJSON: () -> String? = { nil }
  /// The shared session's cookie, only when it belongs to this account.
  var readCookie: (_ userId: String) -> String?
  var readOpenAIKey: (_ userId: String) -> String? = { _ in nil }
  var readTone: () -> String
  /// Active custom style rule captured at take start, if any.
  var readStyleRule: () -> DirectStyleRule? = { nil }
  /// The keyboard's effective translation target and its English label; nil when Off.
  var readTranslation: () -> (code: String, label: String)?
  /// The audio route's port types (`AVAudioSession.Port` raw values), read as a take starts.
  var readRoutePortTypes: () -> [String]
  /// `DirectAudioEncoder.encodeAAC` in production; a file copy in tests.
  var encode: (_ pcmURL: URL, _ m4aURL: URL, _ gain: Float) throws -> Void
  var makeJobId: () -> String
  var makeBoundary: () -> String
  /// Parakeet in the keyboard; nil where it can't run, which leaves Local snapshots ineligible.
  var localTranscriber: DirectLocalTranscriber?
  /// Apple Intelligence cleanup in the keyboard; nil when unavailable on this runtime.
  var appleCleaner: DirectAppleCleaner? = nil
  /// The app is recording a meeting (`MeetingCaptureLease`): a new take would take the
  /// microphone from it, so none starts. A take already running is left alone.
  var isMeetingRecording: () -> Bool = { false }
  /// Another app's audio is playing (`AVAudioSession.isOtherAudioPlaying`).
  var isOtherAudioPlaying: () -> Bool = { false }
  /// A phone or VoIP call is active (`CXCallObserver`).
  var isCallActive: () -> Bool = { false }
  /// Takes a non-mixable audio session of the keyboard's own just before capture starts while
  /// other audio plays, so that session, not WebKit's, is what pauses it. iOS tells a paused
  /// app it may play again only when the session that interrupted it ends.
  var holdOtherAudio: () -> Void = {}
  /// Ends the session `holdOtherAudio` took, telling the paused app it may play again. WebKit
  /// ends its own capture session without that notice.
  var resumeOtherAudio: () -> Void = {}
  /// Cancels any already-dispatched audio-resume work before a new take starts.
  var cancelAudioResume: () -> Void = {}
  /// True when `holdOtherAudio()` still owns a paused-audio interruption that has not yet been
  /// deactivated by `resumeOtherAudio()`.
  var isHoldingOtherAudio: () -> Bool = { false }
  /// True when an audio hold or queued/in-flight audio-session resume/deactivation is active,
  /// so touch-down prewarm yields to `start()`'s serialized `cancelAudioResume()`.
  var isAudioResumeInFlight: () -> Bool = { false }
  /// Releases a held audio session without notifying other apps to resume (used when a resume
  /// expired across suspension or a phone call became active).
  var dropHeldOtherAudio: () -> Void = {}
}

/// A dictation the keyboard records and transcribes itself when the app isn't running: uploaded
/// for OpenWhispr Cloud or OpenAI BYOK users, or transcribed on the device with Parakeet for
/// Local Mode users.
/// The voice assistant runs the same way for a Cloud snapshot that carries it: the take is the
/// spoken instruction, transcribed as spoken and sent to `/api/agent/stream`, and the versions it
/// writes are kept here for the review card (`startAssistant`, `regenerateAssistant`).
/// One per keyboard process: the view controller can be recreated mid-take, so it attaches to
/// this object rather than owning it. Every call happens on the main thread.
final class DirectDictation {
  static let takeCap: TimeInterval = 300

  /// True while `.starting` is waiting on a Bluetooth audio route (AirPods / HFP), which can take
  /// ~1.5-2 s to connect before the headset mic transmits audio.
  private(set) var isStartingOverBluetooth = false
  /// When a confirm last found the start stuck, cleared once a capture starts.
  private var lastStuckConfirmAtMs: Int64?

  private(set) var state: DirectDictationState = .idle {
    didSet {
      if state != .starting { isStartingOverBluetooth = false }
      if state != oldValue { onStateChange?(state) }
    }
  }

  var readDocumentID: (() -> UUID?)?
  /// The text before the cursor. iOS gives a field a new document ID when the keyboard comes
  /// back from under Notification Centre or the app switcher; unchanged text there is what
  /// says it is still the same place.
  var readContextBefore: (() -> String?)?
  /// `hasHeldDictation` may have changed.
  var onHeldChange: (() -> Void)?
  var onStateChange: ((DirectDictationState) -> Void)?
  /// `directMeterLevel` of each chunk, for the waveform.
  var onLevel: ((Float) -> Void)?
  /// The final text, already snippet-expanded.
  var onText: ((String) -> Void)?
  /// The assistant wrote a version: every version of its session, for the review card. Called
  /// before the state goes back to idle, so the card is up when the pill is redrawn.
  var onAssistantResult: ((DirectAssistantResult) -> Void)?
  /// An assistant failure that happened while the keyboard was hidden, surfaced on return.
  var onAssistantFailure: ((DirectFailure) -> Void)?
  /// One line per unexpected capture end or start timeout, for keyboard diagnostics.
  var onCaptureLog: ((String) -> Void)?

  /// How a take is transcribed. `.cloud` is any take that is uploaded, to OpenWhispr Cloud or to
  /// OpenAI with the user's own key (`providerKey`). A Local job has no request context at all, so
  /// no code path can build a request for it.
  private enum JobEngine {
    case cloud(DirectRequestContext)
    case local(model: DirectLocalModel, languageHint: String?)
  }

  private enum EligibleEngine {
    case cloud(cookie: String)
    case openAI(key: String)
    case local(model: DirectLocalModel, languageHint: String?)
  }

  /// A take that is an instruction for the assistant: what the field held when it was asked,
  /// and the session it revises (nil starts a new one).
  private struct AssistantTake {
    let field: DirectAssistantField
    let followUpOf: String?
  }

  /// One conversation with the assistant, as the app keeps one per review card.
  private struct AssistantSession {
    let sessionId: String
    let owner: AssistantOwner
    var selectedText: String? = nil
    var selectedTextInFirstTurn = false
    var customStyle: String? = nil
    /// The calendar block the session started with. Later versions are written from the same
    /// one, for as long as the app still lets the assistant read the calendar.
    var userContext: String? = nil
    var messages: [DirectAssistantMessage]
    var versions: [String]
    var lastActivityAtMs: Int64
    var activeIndex = 0

    var result: DirectAssistantResult {
      DirectAssistantResult(sessionId: sessionId, versions: versions, activeIndex: activeIndex)
    }
  }

  private struct AssistantOwner: Equatable {
    let userId: String
    let engine: DirectDictationConfig.Engine
    let credential: SHA256.Digest

    init(_ config: DirectDictationConfig, _ cookie: String) {
      userId = config.userId
      engine = config.engine
      credential = DirectDictation.credentialDigest(cookie)
    }
  }

  /// A request to the assistant in flight. The session is only replaced when it answers.
  private struct Generation {
    let token: Int
    let deadlineMs: Int64
    let context: DirectRequestContext
    let session: AssistantSession
    let userMessage: DirectAssistantMessage
    let systemPrompt: String
    var attempt = 0
  }

  private struct Job {
    let token: Int
    let jobId: String
    let config: DirectDictationConfig
    let engine: JobEngine
    /// Tone captured when the take started ("default" | "formal" | ...).
    var tone: String = "default"
    /// Custom style rule captured when the take started, if any.
    var styleRule: DirectStyleRule? = nil
    /// Follows the field when iOS renames it while the take is transcribed.
    var documentID: UUID
    var contextBefore: String?
    var writer: PcmFileWriter?
    var meter = SpeechActivityMeter()
    var hasLiveSignal = false
    var startedAtMs: Int64 = 0
    var captureRetries = 0
    var attempt = 0
    var durationMs = 0
    /// Set for a spoken instruction: its text goes to the assistant and is never typed.
    var assistant: AssistantTake?
  }

  private struct PendingAssistantFailure {
    let failure: DirectFailure
    let owner: AssistantOwner
    let atMs: Int64
  }

  /// How long a failure that occurred while the keyboard was hidden stays fresh on return.
  static let pendingFailureWindowMs: Int64 = 15_000
  /// Bounds a 403/426 assistant refusal so server-side plan upgrades or policy unblocks recover
  /// without waiting for a keyboard process restart.
  static let assistantRefusalWindowMs: Int64 = 10 * 60 * 1000
  /// Bounds an OpenAI refusal: credit added or a model enabled at OpenAI changes nothing here.
  static let openAIRefusalWindowMs: Int64 = 10 * 60 * 1000
  static let openAIRetryDelay: TimeInterval = 1
  static let minOpenAIRetryBudgetMs: Int64 = 1000
  /// Maximum age of a take after which a late `getUserMedia` release can no longer trigger an
  /// audio resume.
  static let lateAudioReleaseWindowMs: Int64 = 15_000
  /// Bounds a capture-unavailable refusal so a transient WebKit audio failure falls back to the
  /// app right away, then retries later on a fresh WKWebView without needing a process restart.
  static let captureRefusalWindowMs: Int64 = 5 * 60 * 1000
  /// How long a confirm, cancel or dismissal during `.starting` on a built-in/wired mic is
  /// treated as a quick accidental double-tap. Past it the web view is rebuilt in case the
  /// session is wedged, but the path stays on, since a cold WKWebView can take this long; a
  /// second stuck confirm falls back to the app, unless a capture started since the first or
  /// the first is older than `captureRefusalWindowMs`.
  static let quickStartConfirmWindowMs: Int64 = 700

  private let deps: DirectDependencies
  private var job: Job?
  private var generation: Generation?
  private var assistantSession: AssistantSession?
  private var assistantRefusal: RouteBlock?
  private var pendingAssistantFailure: PendingAssistantFailure?
  private var generationTimer: DirectCancellable?
  private var nextToken = 0
  private var startTimer: DirectCancellable?
  private var capTimer: DirectCancellable?
  /// A take started while other audio played, so capture paused it. Kept until that audio has
  /// been asked to resume: a second take right after the first finds it already paused.
  private var pausedOtherAudio = false
  private var lastTakeStartedWithOtherAudio = false
  private var lastTakeStartedAtMs: Int64?
  private var resumeAudioTimer: DirectCancellable?
  private var resumeAudioDeadlineMs: Int64?
  private var inFlight: DirectCancellable?
  private var pathRefusal: RouteBlock?
  private var keyboardVisible = true
  /// How long after a take ends it is typed by itself where the text before the cursor is
  /// unchanged, and offered on the pill anywhere else.
  static let heldWindowMs: Int64 = 60_000
  /// How long after the keyboard appears the field's text may still arrive to show that iOS
  /// renamed the field a take was spoken in.
  static let renamedFieldCheckMs: Int64 = 2_000
  /// Until then the text before the cursor may identify a renamed field. The first text read
  /// after the keyboard appears ends it: anything later is the user typing, and typing the same
  /// words in another field must never pull a take into it.
  private var renamedFieldCheckEndsAtMs: Int64 = 0

  /// Where a take was spoken, and when it stopped.
  private struct Place {
    let userId: String
    let documentID: UUID
    let contextBefore: String?
    let atMs: Int64
  }

  private struct ResultForInsertion {
    let text: String
    let place: Place
  }

  /// An uploaded take encoded when the keyboard was covered, not yet sent.
  private struct SuspendedTake {
    let place: Place
    let jobId: String
    let durationMs: Int
  }

  private var undeliveredText: ResultForInsertion? {
    didSet { reportHeldChange() }
  }

  private var suspendedTake: SuspendedTake? {
    didSet { reportHeldChange() }
  }

  private var heldReported = false
  private var heldExpiryTimer: DirectCancellable?
  private var cachedConfigJSON: String?
  private var cachedConfig: DirectDictationConfig?

  private func reportHeldChange() {
    heldExpiryTimer?.cancel()
    heldExpiryTimer = nil
    let held = hasHeldDictation
    // The pill goes back to Tap to speak when the offer ends, without waiting for a redraw.
    let now = deps.store.now()
    let offerEnds = [undeliveredText?.place.atMs, suspendedTake?.place.atMs]
      .compactMap { $0.map { $0 + Self.heldWindowMs } }
      .filter { $0 > now }
    if held, let endsAt = offerEnds.min() {
      heldExpiryTimer = deps.scheduler.after(Double(endsAt - now) / 1000) { [weak self] in self?.reportHeldChange() }
    }
    guard held != heldReported else { return }
    heldReported = held
    onHeldChange?()
  }

  init(_ dependencies: DirectDependencies) {
    deps = dependencies
    deps.capture.onStarted = { [weak self] in self?.captureStarted() }
    deps.capture.onAudio = { [weak self] data, rms in self?.captured(data, rms: rms) }
    deps.capture.onEnded = { [weak self] reason in self?.captureEnded(reason) }
    deps.capture.onAudioReleased = { [weak self] lateStream in self?.captureAudioReleased(lateStream: lateStream) }
  }

  /// A new take may start: the snapshot decodes, the path hasn't been turned off since the
  /// snapshot last changed, a session cookie (Cloud) or OpenAI key (OpenAI BYOK) exists or the
  /// snapshot's Parakeet model is ready or loadable on this device (Local), and a language picked
  /// in the keyboard is one this take can translate into, or exactly the dictation language. Reading it while idle with a
  /// Local snapshot whose model isn't ready asks the transcriber to load it in parallel. Never
  /// while the app records a meeting, during an active call, or while other audio plays unless
  /// pausing other audio is enabled; the context is read first so a warm-up still loads the model
  /// for the next take.
  var isEligible: Bool {
    guard let (config, _, _, _) = newTakeContext() else { return false }
    return !deps.isMeetingRecording() && !audioRouteBlocks(config)
  }

  /// Read-only eligibility for background polling: checks `canLoad` for Local models without
  /// triggering a Core ML model load while the user is passively typing.
  var isEligibleWithoutPreparing: Bool {
    guard let (config, _, _, _) = newTakeContext(prepareLocal: false) else { return false }
    return !deps.isMeetingRecording() && !audioRouteBlocks(config)
  }

  /// As `isEligible` without the translation check, for preparing capture: picking Off later in
  /// the same keyboard session must find the microphone ready.
  var isEligibleIgnoringTranslation: Bool { isEligibleIgnoringTranslation(prepareLocal: true) }

  func isEligibleIgnoringTranslation(prepareLocal: Bool) -> Bool {
    eligibleContext(prepareLocal: prepareLocal) != nil
  }

  /// Starts warming the microphone on touch-down so hardware spin-up overlaps the user's tap.
  func prepareCapture() {
    switch state {
    case .idle, .failed: break
    default: return
    }
    guard job == nil, generation == nil, !deps.isMeetingRecording(), readDocumentID?() != nil,
      !DirectAudioRoute.hasBluetoothPort(deps.readRoutePortTypes()),
      !pausedOtherAudio, !deps.isAudioResumeInFlight(), !deps.isOtherAudioPlaying(),
      let (config, _, _, _) = newTakeContext(), !audioRouteBlocks(config)
    else { return }
    deps.capture.prewarm()
  }

  func cancelPreparedCapture() {
    guard job == nil else { return }
    deps.capture.cancelPrewarm()
  }

  func start() {
    switch state {
    case .idle, .failed: break
    default: return
    }
    // The target is the one the gate checked: one picked mid-take applies to the next dictation.
    // Re-checked here, not only by the pill: a meeting, call, or other audio may have started
    // since it was drawn.
    guard job == nil, !deps.isMeetingRecording(), let documentID = readDocumentID?(),
      let (config, eligible, translation, styleRule) = newTakeContext(), !audioRouteBlocks(config)
    else {
      deps.capture.cancelPrewarm()
      return
    }
    let jobId = deps.makeJobId()
    let tone = deps.readTone()
    let engine: JobEngine
    let recordEngine: String
    switch eligible {
    case let .cloud(cookie):
      engine = .cloud(DirectRequestContext(
        config: config, jobId: jobId, tone: tone, cookie: cookie,
        translationTarget: translation?.code, translationLabel: translation?.label,
        styleRule: styleRule
      ))
      recordEngine = DirectDictationRecord.cloudEngine
    case let .openAI(key):
      engine = .cloud(DirectRequestContext(
        config: config, jobId: jobId, tone: tone, cookie: "",
        translationTarget: nil, translationLabel: nil, styleRule: styleRule, providerKey: key
      ))
      recordEngine = DirectDictationRecord.openAIEngine
    case let .local(model, languageHint):
      let effectiveHint =
        styleRule.map { $0.resolvedSttLanguage(fallback: languageHint) } ?? languageHint
      engine = .local(model: model, languageHint: effectiveHint)
      recordEngine = model.rawValue
    }
    beginCapture(
      jobId: jobId, config: config, engine: engine, recordEngine: recordEngine, documentID: documentID, tone: tone,
      styleRule: styleRule,
      // nil for Local and OpenAI takes: newTakeContext never gives either a target.
      translation: translation, assistant: nil
    )
  }

  /// Writes the take's record, opens its audio file and starts the microphone.
  private func beginCapture(
    jobId: String, config: DirectDictationConfig, engine: JobEngine, recordEngine: String, documentID: UUID,
    tone: String, styleRule: DirectStyleRule? = nil, translation: (code: String, label: String)?,
    assistant: AssistantTake?
  ) {
    let token: Int
    do {
      // The record first, so audio on disk always has an owner, and says which engine it is
      // for, so a Local take left behind is never resumed as an upload.
      try deps.store.begin(
        jobId: jobId, userId: config.userId, documentID: documentID, tone: tone, engine: recordEngine,
        translationTarget: translation?.code, translationLabel: translation?.label,
        styleRuleId: styleRule?.id, styleRule: styleRule,
        openAIModel: config.openAIModel, openAICleanupModel: config.openAICleanup?.model,
        openAIAppleCleanup: config.isOpenAI ? (config.appleCleanup != nil) : nil
      )
      let writer = try PcmFileWriter(url: deps.store.pcmURL(jobId: jobId))
      // Clear any waiting dictation before installing `job`, so a re-entrant `onHeldChange`
      // callback cannot tear down the job we are about to start.
      if assistant == nil {
        undeliveredText = nil
        suspendedTake = nil
      }
      nextToken += 1
      token = nextToken
      job = Job(
        token: token, jobId: jobId, config: config, engine: engine, tone: tone, styleRule: styleRule,
        documentID: documentID, contextBefore: readContextBefore?(), writer: writer,
        startedAtMs: deps.store.now(), assistant: assistant
      )
    } catch {
      deps.capture.cancelPrewarm()
      deps.store.cancel(jobId: jobId)
      state = .failed(.tryAgain)
      return
    }
    let portTypes = deps.readRoutePortTypes()
    isStartingOverBluetooth = DirectAudioRoute.hasBluetoothPort(portTypes)
    state = .starting
    guard state == .starting, job?.token == token else { return }
    // Read before the microphone opens, which is what pauses it. A resume still waiting (or
    // already dispatched) would interrupt this take, so cancel it until this take ends.
    resumeAudioTimer?.cancel()
    resumeAudioTimer = nil
    resumeAudioDeadlineMs = nil
    deps.cancelAudioResume()
    let otherPlaying = deps.isOtherAudioPlaying()
    if otherPlaying {
      pausedOtherAudio = true
      // Before capture: the keyboard's session must be the one that pauses the audio.
      deps.holdOtherAudio()
      guard state == .starting, job?.token == token else {
        resumeOtherAudioSoon()
        return
      }
    } else if deps.isHoldingOtherAudio() {
      // A previous take's audio resume was cancelled before deactivation, so this take inherits
      // responsibility for resuming the paused audio once it finishes.
      pausedOtherAudio = true
    }
    let captureStartedAtMs = deps.store.now()
    job?.startedAtMs = captureStartedAtMs
    lastTakeStartedWithOtherAudio = pausedOtherAudio
    lastTakeStartedAtMs = captureStartedAtMs
    armStartTimer(for: token, retry: 0, portTypes: portTypes)
    deps.capture.start()
  }

  private func armStartTimer(for token: Int, retry: Int, portTypes: [String]) {
    startTimer?.cancel()
    let startTimeout = DirectAudioRoute.startTimeout(portTypes: portTypes)
    startTimer = deps.scheduler.after(startTimeout) { [weak self] in
      guard self?.state == .starting, self?.job?.token == token, self?.job?.captureRetries == retry else { return }
      self?.onCaptureLog?("start timeout after \(Int(startTimeout))s")
      self?.captureUnavailable()
    }
  }

  func confirm() {
    if state == .starting, let current = job {
      let stuckMs = stuckStartingMs(current)
      if let stuckMs {
        onCaptureLog?("confirm while stuck starting ms=\(stuckMs)")
        let now = deps.store.now()
        let previous = lastStuckConfirmAtMs
        lastStuckConfirmAtMs = now
        if let previous, now - previous < Self.captureRefusalWindowMs {
          lastStuckConfirmAtMs = nil
          captureUnavailable()
          return
        }
      }
      discardCaptureJob(current, resetCapture: stuckMs != nil)
      if current.assistant != nil, case let .cloud(context) = current.engine {
        rememberHiddenAssistantFailure(.noSpeech, context: context)
      }
      state = .failed(.noSpeech)
      return
    }
    finishRecording(upload: true)
  }

  /// How long a start has been waiting for capture, once that is long enough to call it stuck.
  private func stuckStartingMs(_ current: Job) -> Int64? {
    guard state == .starting, !isStartingOverBluetooth else { return nil }
    let elapsedMs = max(0, deps.store.now() - current.startedAtMs)
    return elapsedMs >= Self.quickStartConfirmWindowMs ? elapsedMs : nil
  }

  func cancel() {
    cancelInternal(resetCapture: job.flatMap(stuckStartingMs) != nil)
  }

  private func cancelInternal(resetCapture: Bool) {
    let wasCapturing = state == .starting || state == .recording
    cancelTimers()
    inFlight?.cancel()
    inFlight = nil
    let current = job
    job = nil
    generation = nil
    pendingAssistantFailure = nil
    if wasCapturing {
      if resetCapture { deps.capture.reset() } else { deps.capture.stop() }
    } else {
      deps.capture.cancelPrewarm()
    }
    if let current {
      current.writer?.close()
      deps.store.cancel(jobId: current.jobId)
    }
    state = .idle
  }

  /// Capture never outlives the keyboard. Audio already captured is kept, to send when the
  /// keyboard comes back (a Local take is transcribed at once); a request or a transcription in
  /// flight is left to finish. An instruction for the assistant is not kept: it would come back
  /// as a dictation to type.
  func keyboardWillDisappear() {
    keyboardVisible = false
    if job == nil { deps.capture.cancelPrewarm() }
    switch state {
    case .starting:
      cancelInternal(resetCapture: job.flatMap(stuckStartingMs) != nil)
    case .recording:
      if job?.assistant != nil {
        let isDead = (job?.writer?.durationMs ?? 0) == 0 || !(job?.hasLiveSignal ?? false)
        cancelInternal(resetCapture: isDead)
      } else {
        finishRecording(upload: false)
      }
    default: break
    }
  }

  func keyboardDidAppear() {
    keyboardVisible = true
    if let deadline = resumeAudioDeadlineMs, deps.store.now() > deadline {
      resumeAudioTimer?.cancel()
      resumeAudioTimer = nil
      resumeAudioDeadlineMs = nil
      pausedOtherAudio = false
      lastTakeStartedWithOtherAudio = false
      deps.dropHeldOtherAudio()
    }
    if let context = generation?.context { _ = validateInstruction(context) }
    var failedOverdueGeneration = false
    if let current = generation, deps.store.now() >= current.deadlineMs {
      if let session = assistantSession,
        !isWithinWindow(since: session.lastActivityAtMs, maxAgeMs: DirectAssistantResult.restoreWindowMs, inclusive: false)
      {
        assistantSession = nil
      }
      inFlight?.cancel()
      inFlight = nil
      failGeneration(.tryAgain)
      failedOverdueGeneration = true
    }
    if case let .cloud(context) = job?.engine { _ = validateInstruction(context) }
    if !isAssistantTurn, let session = assistantSession,
      !isWithinWindow(since: session.lastActivityAtMs, maxAgeMs: DirectAssistantResult.restoreWindowMs, inclusive: false)
    {
      assistantSession = nil
    }
    let restoredResult = (!isAssistantTurn && !failedOverdueGeneration) ? assistantResult : nil
    if let result = restoredResult { onAssistantResult?(result) }
    if !isAssistantTurn, !failedOverdueGeneration, let failure = consumePendingAssistantFailure() {
      onAssistantFailure?(failure)
    }
    renamedFieldCheckEndsAtMs = deps.store.now() + Self.renamedFieldCheckMs
    if restoredResult == nil && !failedOverdueGeneration {
      deliverWaitingTakes(onAppear: true)
    }
  }

  /// The text before the cursor changed, or the cursor moved.
  func fieldChanged() {
    guard keyboardVisible else { return }
    switch state {
    case .starting, .recording:
      // Keys still work during a take: the newest text is the place it was spoken.
      if let current = job, readDocumentID?() == current.documentID {
        job?.contextBefore = readContextBefore?()
      }
    default:
      // The field's text can arrive a moment after the keyboard appears.
      deliverWaitingTakes(onAppear: false)
    }
  }

  // MARK: - A take waiting for its place

  /// For a minute after it ends, a finished take whose text was not typed, or an uploaded take
  /// not yet sent, is offered on the pill wherever the keyboard is. After that it only reaches the
  /// field it was spoken in.
  var hasHeldDictation: Bool {
    let cutoff = deps.store.now() - Self.heldWindowMs
    if let result = undeliveredText, result.place.atMs > cutoff {
      return deliverableUserId() == result.place.userId
    }
    // A take stops at most `takeCap` after it starts, so within the offer it is still inside
    // the store's resume window; sending it needs a snapshot of the same account that uploads to
    // the same place.
    if let take = suspendedTake, take.place.atMs > cutoff,
      deliverableUserId(sending: true) == take.place.userId,
      let config = currentConfig(forCapture: false), let record = deps.store.record(jobId: take.jobId)
    {
      return config.resumes(record)
    }
    return false
  }

  /// The user asked for the waiting take here, whatever the field.
  func insertHeld() {
    // A pill drawn just before the offer ended: the keyboard redraws it.
    guard hasHeldDictation else { return }
    switch state {
    case .idle, .failed: break
    default: return
    }
    if let result = undeliveredText {
      undeliveredText = nil
      onText?(result.text)
      return
    }
    guard let take = suspendedTake else { return }
    suspendedTake = nil
    _ = resumeTake(recordedIn: take.place.documentID)
  }

  /// Not typed. A finished take stays in History. An unsent one is marked failed, so it is never
  /// sent from here and the app makes it a row to retry in History.
  func discardHeld() {
    undeliveredText = nil
    guard let take = suspendedTake else { return }
    suspendedTake = nil
    try? deps.store.fail(jobId: take.jobId, durationMs: take.durationMs)
  }

  /// Types or sends what waits for the field the keyboard is in: a take spoken in this very
  /// document, or, just after the keyboard came back, one whose field iOS renamed meanwhile. A
  /// take still being transcribed follows a renamed field, so its text is typed when it arrives.
  /// Held text is kept until it reaches its place, the user inserts or discards it, a newer take
  /// starts, or it is older than a take may be resumed.
  private func deliverWaitingTakes(onAppear: Bool) {
    guard !isAssistantTurn, assistantResult == nil else { return }
    guard let documentID = readDocumentID?() else { return }
    defer { endRenamedFieldCheckOnceTextIsRead() }
    if let result = undeliveredText {
      if deps.store.now() - result.place.atMs >= DirectDictationStore.resumeWindowMs {
        undeliveredText = nil
      } else if isPlace(result.place, documentID: documentID), deliverableUserId() == result.place.userId {
        undeliveredText = nil
        onText?(result.text)
      }
    }
    switch state {
    case .transcribing:
      if let current = job, current.documentID != documentID,
        isRenamedField(contextBefore: current.contextBefore, endedAtMs: nil) {
        job?.documentID = documentID
      }
      return
    case .idle, .failed: break
    default: return
    }
    guard job == nil else { return }
    // A take a killed keyboard left behind is looked for once per appearance: the lookup reads
    // every record.
    if onAppear, resumeTake(recordedIn: documentID) {
      if suspendedTake?.place.documentID == documentID { suspendedTake = nil }
      return
    }
    guard let take = suspendedTake else { return }
    if deps.store.now() - take.place.atMs >= DirectDictationStore.resumeWindowMs {
      suspendedTake = nil
    } else if isPlace(take.place, documentID: documentID), resumeTake(recordedIn: take.place.documentID) {
      suspendedTake = nil
    }
  }

  private func isPlace(_ place: Place, documentID: UUID) -> Bool {
    place.documentID == documentID || isRenamedField(contextBefore: place.contextBefore, endedAtMs: place.atMs)
  }

  /// iOS renamed the field a take was spoken in to the one the keyboard is in now. Asked only in
  /// the moments after the keyboard came back, for a take that ended less than `heldWindowMs`
  /// ago, and proved only by unchanged text before the cursor: blank text proves nothing.
  private func isRenamedField(contextBefore: String?, endedAtMs: Int64?) -> Bool {
    let now = deps.store.now()
    guard now < renamedFieldCheckEndsAtMs, let before = contextBefore,
      !before.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
    else { return false }
    if let endedAtMs, now - endedAtMs >= Self.heldWindowMs { return false }
    return readContextBefore?() == before
  }

  private func endRenamedFieldCheckOnceTextIsRead() {
    guard deps.store.now() < renamedFieldCheckEndsAtMs, let text = readContextBefore?(), !text.isEmpty else { return }
    renamedFieldCheckEndsAtMs = 0
  }

  /// Sends the pending take recorded in `recordedIn` and types its text in the field the keyboard
  /// is in now. Resuming uploads, so a snapshot only resumes takes recorded for the service it
  /// sends to (`DirectDictationConfig.resumes`); the app's outbox makes the rest retryable rows.
  private func resumeTake(recordedIn: UUID) -> Bool {
    guard job == nil, let documentID = readDocumentID?(), let (config, cookie, providerKey) = uploadContext(),
      let record = deps.store.resumable(
        userId: config.userId, documentID: recordedIn, sendable: config.resumes
      )
    else { return false }
    nextToken += 1
    job = Job(
      token: nextToken,
      jobId: record.jobId,
      config: config,
      // The target and style rule the take started with, not today's.
      engine: .cloud(DirectRequestContext(
        config: config, jobId: record.jobId, tone: record.tone, cookie: cookie,
        translationTarget: record.translationTarget, translationLabel: record.translationLabel,
        styleRule: record.styleRule, providerKey: providerKey
      )),
      tone: record.tone,
      styleRule: record.styleRule,
      documentID: documentID,
      contextBefore: readContextBefore?(),
      writer: nil,
      durationMs: record.durationMs
    )
    // The keyboard was killed before the take was encoded: encode what reached the disk.
    if !FileManager.default.fileExists(atPath: deps.store.audioURL(jobId: record.jobId).path) {
      guard encodeRecovered(jobId: record.jobId) else { return true }
    }
    upload()
    return true
  }

  /// Encodes a take whose keyboard died before it could; false when nothing is left to send.
  private func encodeRecovered(jobId: String) -> Bool {
    let store = deps.store
    let pcm = store.pcmURL(jobId: jobId)
    do {
      let scan = try PcmFileScan.scan(pcm)
      guard scan.activity.durationMs > 0, !scan.activity.noSpeechLikely else {
        store.cancel(jobId: jobId)
        job = nil
        return false
      }
      job?.durationMs = scan.activity.durationMs
      try encode(jobId: jobId, durationMs: scan.activity.durationMs, gain: DirectGain.factor(peakSample: scan.peakSample))
      return true
    } catch {
      try? store.fail(jobId: jobId, durationMs: job?.durationMs ?? 0)
      job = nil
      return false
    }
  }

  // MARK: - Capture

  private func captureStarted() {
    guard state == .starting, let token = job?.token else { return }
    startTimer?.cancel()
    startTimer = nil
    lastStuckConfirmAtMs = nil
    state = .recording
    capTimer = deps.scheduler.after(Self.takeCap) { [weak self] in
      guard self?.job?.token == token else { return }
      self?.finishRecording(upload: true)
    }
  }

  private func captured(_ data: Data, rms: Float) {
    guard state == .recording, job != nil else { return }
    try? job?.writer?.append(data)
    job?.meter.add(data)
    if rms > 0 { job?.hasLiveSignal = true }
    onLevel?(directMeterLevel(rms: rms * DirectGain.displayBoost))
  }

  private func captureEnded(_ reason: String) {
    // "stopped" is the echo of our own stop().
    guard reason != "stopped" else {
      resumeOtherAudioSoon()
      return
    }
    switch state {
    case .starting:
      onCaptureLog?("ended state=\(state) ms=0 reason=\(reason)")
      if let current = job, case let .cloud(context) = current.engine, !validateInstruction(context) {
        resumeOtherAudioSoon()
        return
      }
      if let current = job, deps.isCallActive() || deps.isMeetingRecording() {
        resumeOtherAudioSoon()
        discardCaptureJob(current, resetCapture: true)
        state = .idle
        return
      }
      if let current = job, shouldRetryCaptureStart(reason: reason, job: current) {
        retryCaptureStart(current)
        return
      }
      resumeOtherAudioSoon()
      captureUnavailable()
    case .recording:
      resumeOtherAudioSoon()
      let capturedMs = job?.writer?.durationMs ?? 0
      onCaptureLog?("ended state=\(state) ms=\(capturedMs) reason=\(reason)")
      let gain = DirectGain.factor(peakSample: job?.meter.representativePeakSample() ?? 0)
      let hasSpeech = capturedMs > 0 && (job?.hasLiveSignal ?? false) && !(job?.meter.result(gain: gain).noSpeechLikely ?? true)
      // Unexpected capture death without usable speech (0 ms, < 250 ms, or dead/silent buffers)
      // is a broken capture session, not user silence: trip the fallback rather than loop on "No speech".
      // If a phone call or meeting interrupted capture before speech, yield cleanly without tripping
      // the 5-minute captureUnavailable refusal cooldown.
      if hasSpeech {
        finishRecording(upload: true)
      } else if let current = job, deps.isCallActive() || deps.isMeetingRecording() {
        discardCaptureJob(current, resetCapture: true)
        state = .idle
      } else {
        captureUnavailable()
      }
    default:
      resumeOtherAudioSoon()
    }
  }

  /// A stale or jetsam'd WKWebView frequently fails once on wake before a fresh WebContent process
  /// succeeds. Retry once on a clean web view before falling back to opening the app, skipping
  /// errors that rebuilding the web view cannot fix and never grabbing the mic from an active call
  /// or meeting recording.
  private func shouldRetryCaptureStart(reason: String, job: Job) -> Bool {
    guard job.captureRetries == 0, !deps.isCallActive(), !deps.isMeetingRecording() else { return false }
    if reason == "failed: not attached" { return false }
    if reason.contains("NotAllowedError") || reason.contains("NotFoundError")
      || reason.contains("SecurityError") || reason.contains("OverconstrainedError")
    {
      return false
    }
    return true
  }

  private func retryCaptureStart(_ current: Job) {
    let nextRetry = current.captureRetries + 1
    job?.captureRetries = nextRetry
    onCaptureLog?("retrying capture on fresh web view")
    startTimer?.cancel()
    startTimer = nil
    deps.capture.reset()
    guard state == .starting, job?.token == current.token else {
      resumeOtherAudioSoon()
      return
    }
    // Defensive against any DirectCapture whose reset() emits "stopped" while staying in .starting.
    resumeAudioTimer?.cancel()
    resumeAudioTimer = nil
    resumeAudioDeadlineMs = nil
    deps.cancelAudioResume()
    let portTypes = deps.readRoutePortTypes()
    isStartingOverBluetooth = DirectAudioRoute.hasBluetoothPort(portTypes)
    let retryStartedAtMs = deps.store.now()
    job?.startedAtMs = retryStartedAtMs
    lastTakeStartedAtMs = retryStartedAtMs
    armStartTimer(for: current.token, retry: nextRetry, portTypes: portTypes)
    deps.capture.start()
  }

  /// WebKit closes its `AudioContext` and stops tracks asynchronously after `stop()` returns.
  /// Re-arming here keeps the delay after JS cleanup finishes, and handles a Bluetooth
  /// `getUserMedia` that only resolved (pausing music) after an early cancel or start timeout.
  private func captureAudioReleased(lateStream: Bool) {
    guard state != .starting && state != .recording else { return }
    if pausedOtherAudio {
      if lateStream { lastTakeStartedWithOtherAudio = false }
      resumeOtherAudioSoon()
      return
    }
    guard lateStream, lastTakeStartedWithOtherAudio else { return }
    lastTakeStartedWithOtherAudio = false
    guard let startedAt = lastTakeStartedAtMs,
      isWithinWindow(since: startedAt, maxAgeMs: Self.lateAudioReleaseWindowMs, inclusive: true)
    else { return }
    pausedOtherAudio = true
    resumeOtherAudioSoon()
  }

  /// Every end of capture comes through `captureEnded`, our own stop included.
  private func resumeOtherAudioSoon() {
    guard pausedOtherAudio else { return }
    resumeAudioTimer?.cancel()
    let now = deps.store.now()
    let delayMs = Int64((DirectAudioRoute.resumeOtherAudioDelay * 1000).rounded())
    resumeAudioDeadlineMs = now + delayMs + DirectAudioRoute.resumeOtherAudioMaxStalenessMs
    resumeAudioTimer = deps.scheduler.after(DirectAudioRoute.resumeOtherAudioDelay) { [weak self] in
      self?.firePendingAudioResume()
    }
  }

  private func firePendingAudioResume() {
    resumeAudioTimer = nil
    let deadline = resumeAudioDeadlineMs
    resumeAudioDeadlineMs = nil
    guard pausedOtherAudio, state != .starting && state != .recording else { return }
    pausedOtherAudio = false
    if let deadline, deps.store.now() > deadline {
      lastTakeStartedWithOtherAudio = false
      deps.dropHeldOtherAudio()
      return
    }
    guard !deps.isCallActive(), !deps.isMeetingRecording() else {
      lastTakeStartedWithOtherAudio = false
      deps.dropHeldOtherAudio()
      return
    }
    deps.resumeOtherAudio()
  }

  private func discardCaptureJob(_ current: Job, resetCapture: Bool) {
    cancelTimers()
    job = nil
    if resetCapture { deps.capture.reset() } else { deps.capture.stop() }
    current.writer?.close()
    deps.store.cancel(jobId: current.jobId)
  }

  private func captureUnavailable() {
    guard (state == .starting || state == .recording), let current = job else { return }
    if case let .cloud(context) = current.engine, !validateInstruction(context) { return }
    discardCaptureJob(current, resetCapture: true)
    pathRefusal = routeBlock(config: current.config, failure: .captureUnavailable)
    state = .failed(.captureUnavailable)
  }

  /// Closes and encodes the take before upload or suspension; a Local take goes to the
  /// transcriber instead.
  private func finishRecording(upload shouldUpload: Bool) {
    guard state == .recording, var current = job else { return }
    let capturedMs = current.writer?.durationMs ?? 0
    // Exclusively zero-RMS buffers mean the capture pipeline produced digital silence (never real
    // mic ADC noise): reset capture and fall back instead of looping on "No speech". Zero frames
    // can also be a confirm that beat the first chunk, so that resets but keeps the path on.
    if capturedMs == 0 || !current.hasLiveSignal {
      onCaptureLog?("dead capture on finish ms=\(capturedMs) upload=\(shouldUpload)")
      if shouldUpload, capturedMs > 0 {
        captureUnavailable()
      } else if shouldUpload {
        if case let .cloud(context) = current.engine, !validateInstruction(context) { return }
        discardCaptureJob(current, resetCapture: true)
        state = .failed(.noSpeech)
      } else {
        discardCaptureJob(current, resetCapture: true)
        state = .idle
      }
      return
    }
    cancelTimers()
    deps.capture.stop()
    current.writer?.close()
    current.durationMs = capturedMs
    let store = deps.store
    let jobId = current.jobId

    let gain = DirectGain.factor(peakSample: current.meter.representativePeakSample())
    let activity = current.meter.result(gain: gain)
    if activity.noSpeechLikely {
      store.cancel(jobId: jobId)
      job = nil
      state = shouldUpload ? .failed(.noSpeech) : .idle
      return
    }

    // Parakeet takes the take as captured: the gain is for the AAC upload. It is transcribed
    // even when the keyboard is going away, since nothing leaves the device and the keyboard
    // never resumes a Local take; the text waits for the same field (`undeliveredText`).
    if case let .local(model, languageHint) = current.engine {
      current.writer = nil
      job = current
      transcribeLocally(model: model, languageHint: languageHint)
      return
    }

    do {
      try encode(jobId: jobId, durationMs: current.durationMs, gain: gain)
    } catch {
      abandon(current)
      job = nil
      state = shouldUpload ? .failed(.tryAgain) : .idle
      return
    }

    current.writer = nil
    guard shouldUpload else {
      suspendedTake = SuspendedTake(
        place: Place(
          userId: current.config.userId, documentID: current.documentID, contextBefore: current.contextBefore,
          atMs: deps.store.now()
        ),
        jobId: jobId,
        durationMs: current.durationMs
      )
      job = nil
      state = .idle
      return
    }
    job = current
    upload()
  }

  private func encode(jobId: String, durationMs: Int, gain: Float) throws {
    let store = deps.store
    // Save the duration before replacing PCM, so recovery can use either representation.
    try store.setDuration(jobId: jobId, durationMs: durationMs)
    let pcm = store.pcmURL(jobId: jobId)
    try deps.encode(pcm, store.audioURL(jobId: jobId), gain)
    try? FileManager.default.removeItem(at: pcm)
  }

  // MARK: - On the device

  /// The PCM stays until the take completes, so a failure leaves History a take to retry.
  private func transcribeLocally(model: DirectLocalModel, languageHint: String?) {
    guard let current = job else { return }
    let store = deps.store
    let wav = store.wavURL(jobId: current.jobId)
    // The model loaded now must be the one the take started with: the language may have moved
    // the route from v2 to v3 since, and v2 must never transcribe German.
    guard let transcriber = deps.localTranscriber else {
      failJob(.tryAgain, turnOff: false)
      return
    }
    let readyNow = transcriber.readyModel == model
    let canWaitForLoad = transcriber.readyModel == nil && transcriber.canLoad(model)
    guard readyNow || canWaitForLoad else {
      failJob(.tryAgain, turnOff: false)
      return
    }
    do {
      try store.setDuration(jobId: current.jobId, durationMs: current.durationMs)
      try PcmWav.wrap(pcmURL: store.pcmURL(jobId: current.jobId), into: wav)
    } catch {
      failJob(.tryAgain, turnOff: false)
      return
    }
    state = .transcribing
    let token = current.token
    guard job?.token == token else { return }
    if readyNow {
      runLocalTranscription(
        transcriber: transcriber, wav: wav, languageHint: languageHint, token: token
      )
      return
    }
    guard transcriber.prepare(model) else {
      failJob(.tryAgain, turnOff: false)
      return
    }
    var settled = false
    var timeout: DirectCancellable?
    var waiter: DirectCancellable?
    let settle: (Bool) -> Void = { [weak self] ready in
      guard !settled else { return }
      settled = true
      timeout?.cancel()
      timeout = nil
      waiter?.cancel()
      waiter = nil
      guard let self, self.job?.token == token else { return }
      self.inFlight = nil
      guard ready, transcriber.readyModel == model else {
        self.failJob(.tryAgain, turnOff: false)
        return
      }
      self.runLocalTranscription(
        transcriber: transcriber, wav: wav, languageHint: languageHint, token: token
      )
    }
    timeout = deps.scheduler.after(12) { settle(false) }
    waiter = transcriber.waitUntilReady(model) { ready in settle(ready) }
    if settled {
      waiter?.cancel()
      waiter = nil
    } else {
      inFlight = ClosureCancellable {
        settled = true
        timeout?.cancel()
        timeout = nil
        waiter?.cancel()
        waiter = nil
      }
    }
  }

  private func runLocalTranscription(
    transcriber: DirectLocalTranscriber,
    wav: URL,
    languageHint: String?,
    token: Int
  ) {
    inFlight = transcriber.transcribe(wavURL: wav, languageHint: languageHint) { [weak self] result in
      guard let self, self.job?.token == token else { return }
      self.inFlight = nil
      switch result {
      // No words is a failed take (its PCM kept for a retry), never an empty insert.
      case let .success(text) where !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty:
        if self.job?.styleRule?.mode != "raw", let appleCleanup = self.job?.config.appleCleanup {
          self.cleanUpWithAppleIntelligence(raw: text, original: text, spec: appleCleanup, token: token)
        } else {
          // Raw Parakeet text: snippets expand and, with no target on a Local job, nothing else.
          self.translateThenFinish(text: text, original: text, cleanupApplied: nil, token: token)
        }
      case .success, .failure:
        self.failJob(.tryAgain, turnOff: false)
      }
    }
  }

  // MARK: - Requests

  private func upload() {
    // Only an uploaded take has a request context; anything else is a take that must not leave
    // the device.
    guard let current = job else { return }
    guard case let .cloud(context) = current.engine else {
      failJob(.tryAgain, turnOff: false)
      return
    }
    guard validateInstruction(context) else { return }
    guard mayStillSend(context) else {
      failJob(.tryAgain, turnOff: false)
      return
    }
    state = .transcribing
    let store = deps.store
    do {
      let request = try DirectDictationRequests.makeTranscribeRequest(
        context,
        audioURL: store.audioURL(jobId: current.jobId),
        bodyURL: store.bodyURL(jobId: current.jobId),
        boundary: deps.makeBoundary()
      )
      let token = current.token
      inFlight = deps.transport.upload(request, fromFile: store.bodyURL(jobId: current.jobId)) { [weak self] status, body in
        self?.transcribed(token: token, status: status, body: body)
      }
    } catch {
      failJob(.tryAgain, turnOff: false)
    }
  }

  private func transcribed(token: Int, status: Int, body: Data) {
    guard let current = job, current.token == token else { return }
    if case let .cloud(context) = current.engine, !validateInstruction(context) { return }
    inFlight = nil
    let outcome = DirectDictationRequests.parseTranscribe(
      status: status, body: body, isOpenAI: current.config.isOpenAI
    )
    switch outcome {
    case let .success(text, _, _) where current.assistant != nil:
      instructed(text, by: current)
    case let .success(text, original, applied):
      // Raw style rule skips cleanup completely. Otherwise, as the app, a fused request that came
      // back without cleanup gets one cleanup pass.
      if current.styleRule?.mode == "raw" {
        translateThenFinish(text: text, original: original ?? text, cleanupApplied: false, token: token)
      } else if (current.config.cleanup.enabled || current.config.openAICleanup != nil) && applied != true {
        cleanUp(raw: text, original: original ?? text, token: token)
      } else if let appleCleanup = current.config.appleCleanup, applied != true {
        cleanUpWithAppleIntelligence(
          raw: text, original: original ?? text, spec: appleCleanup, token: token
        )
      } else {
        translateThenFinish(text: text, original: original ?? text, cleanupApplied: applied, token: token)
      }
    case .noSpeech:
      deps.store.cancel(jobId: current.jobId)
      job = nil
      if current.assistant != nil, case let .cloud(context) = current.engine {
        rememberHiddenAssistantFailure(.noSpeech, context: context)
      }
      state = .failed(.noSpeech)
    case .unauthorized:
      failJob(.signInAgain, turnOff: true)
    case .policyBlocked, .providerRefused:
      failJob(.setUpInApp, turnOff: true)
    case .limitReached:
      failJob(.limitReached, turnOff: true)
    case .retryable where current.attempt == 0:
      job?.attempt = 1
      guard current.config.isOpenAI else {
        upload()
        return
      }
      inFlight = deps.scheduler.after(Self.openAIRetryDelay) { [weak self] in
        guard let self, self.job?.token == token else { return }
        self.inFlight = nil
        self.upload()
      }
    case .retryable, .rejected:
      failJob(.tryAgain, turnOff: false)
    }
  }

  private func cleanUpWithAppleIntelligence(
    raw: String, original: String, spec: DirectDictationConfig.AppleCleanup, token: Int
  ) {
    guard let current = job, current.token == token else { return }
    guard let cleaner = deps.appleCleaner, cleaner.isAvailable else {
      translateThenFinish(text: raw, original: original, cleanupApplied: false, token: token)
      return
    }
    // Match app-side transcribeAndCleanup: On-Device Apple Intelligence cleanup only applies
    // tone/custom style when the snapshot explicitly allows toneApplies.
    let effectiveTone: String
    if let rule = current.styleRule {
      effectiveTone = rule.mode == "preset" ? (rule.tone ?? "default") : "default"
    } else {
      effectiveTone = current.tone
    }
    let customStyle =
      current.config.cleanup.toneApplies ? current.styleRule?.normalizedCustomStyle : nil
    let instructions = DirectAppleCleanup.buildInstructions(
      base: spec.instructions,
      tone: effectiveTone,
      tones: spec.tones,
      customStyle: customStyle
    )
    guard !instructions.isEmpty else {
      translateThenFinish(text: raw, original: original, cleanupApplied: false, token: token)
      return
    }
    let timeout = DirectAppleCleanup.timeoutSeconds(
      estimatedTranscriptTokens: DirectAppleCleanup.estimateTokens(raw)
    )
    inFlight = cleaner.clean(
      text: raw,
      instructions: instructions,
      maxResponseTokens: DirectAppleCleanup.maxOutputTokens,
      timeoutSeconds: timeout
    ) { [weak self] result in
      guard let self, self.job?.token == token else { return }
      self.inFlight = nil
      let cleaned: String?
      switch result {
      case let .success(candidate):
        cleaned = DirectAppleCleanup.validatedOutput(
          rawText: raw, candidate: candidate, isCustomPrompt: spec.customPrompt || customStyle != nil
        )
      case .failure:
        cleaned = nil
      }
      self.translateThenFinish(
        text: cleaned ?? raw,
        original: original,
        cleanupApplied: cleaned != nil,
        token: token
      )
    }
  }

  /// `retryDeadlineMs` is set on the one retry an OpenAI cleanup gets, within the first request's
  /// time; OpenWhispr Cloud retries on the server.
  private func cleanUp(raw: String, original: String, token: Int, retryDeadlineMs: Int64? = nil) {
    let nowMs = deps.store.now()
    let maxTimeoutMs = Int64(DirectDictationRequests.reasonTimeout * 1000)
    let deadlineMs = retryDeadlineMs ?? nowMs + maxTimeoutMs
    let remainingMs = min(maxTimeoutMs, deadlineMs - nowMs)
    // iOS can suspend the keyboard while the retry waits, until too little time is left for a
    // network round-trip; clamp to `maxTimeoutMs` so a backward clock jump cannot extend the budget.
    guard remainingMs >= Self.minOpenAIRetryBudgetMs, let current = job, case let .cloud(context) = current.engine,
      mayStillSend(context), var request = try? DirectDictationRequests.makeReasonRequest(context, rawText: raw)
    else {
      translateThenFinish(text: raw, original: original, cleanupApplied: false, token: token)
      return
    }
    request.timeoutInterval = Double(remainingMs) / 1000
    inFlight = deps.transport.send(request) { [weak self] status, body in
      guard let self, self.job?.token == token else { return }
      self.inFlight = nil
      let isOpenAI = context.config.isOpenAI
      let cleaned = DirectDictationRequests.parseReason(status: status, body: body, isOpenAI: isOpenAI)
      let retryAtMs = self.deps.store.now() + Int64(Self.openAIRetryDelay * 1000)
      if cleaned == nil, isOpenAI, retryDeadlineMs == nil,
        deadlineMs - retryAtMs >= Self.minOpenAIRetryBudgetMs,
        DirectDictationRequests.isOpenAIRetryable(status: status, body: body)
      {
        self.inFlight = self.deps.scheduler.after(Self.openAIRetryDelay) { [weak self] in
          guard let self, self.job?.token == token else { return }
          self.inFlight = nil
          self.cleanUp(raw: raw, original: original, token: token, retryDeadlineMs: deadlineMs)
        }
        return
      }
      self.translateThenFinish(text: cleaned ?? raw, original: original, cleanupApplied: cleaned != nil, token: token)
    }
  }

  /// Snippets expand first, since their triggers are in the spoken language (as the app's
  /// pipeline). Anything but a translation types the expanded text untranslated; the record says
  /// so unless the reply came back unchanged, which the app and desktop read as already translated.
  private func translateThenFinish(text: String, original: String, cleanupApplied: Bool?, token: Int) {
    guard let current = job, current.token == token else { return }
    let expanded = SnippetExpander.expand(text, snippets: current.config.snippets)
    // Only a Cloud job has a request context, and with it a target: a Local job never translates,
    // whatever its snapshot says. No target, or one that is the dictation language itself:
    // nothing to translate.
    guard case let .cloud(context) = current.engine, let target = context.translationTarget,
      !DirectDictationRequests.isSameLanguage(context.effectiveCleanupLanguage ?? context.effectiveLanguage, target)
    else {
      finish(text: expanded, original: original, cleanupApplied: cleanupApplied, translatedTo: nil,
             translationFailed: false)
      return
    }
    // A resumed take whose snapshot can no longer translate still had a target to honour.
    guard let request = try? DirectDictationRequests.makeTranslateRequest(context, text: expanded) else {
      finish(text: expanded, original: original, cleanupApplied: cleanupApplied, translatedTo: nil,
             translationFailed: true)
      return
    }
    inFlight = deps.transport.send(request) { [weak self] status, body in
      guard let self, self.job?.token == token else { return }
      self.inFlight = nil
      let outcome = DirectDictationRequests.parseTranslation(status: status, body: body, input: expanded)
      if case let .translated(translated) = outcome {
        self.finish(text: translated, original: original, cleanupApplied: cleanupApplied, translatedTo: target,
                    translationFailed: false)
      } else {
        self.finish(text: expanded, original: original, cleanupApplied: cleanupApplied, translatedTo: nil,
                    translationFailed: outcome == .failed)
      }
    }
  }

  /// `text` is final: snippet-expanded, and translated when `translatedTo` is set.
  private func finish(
    text: String, original: String, cleanupApplied: Bool?, translatedTo: String?, translationFailed: Bool
  ) {
    guard let current = job else { return }
    try? deps.store.complete(
      jobId: current.jobId, text: text, originalText: original, cleanupApplied: cleanupApplied,
      translatedTo: translatedTo, translationFailed: translationFailed, durationMs: current.durationMs
    )
    let place = Place(
      userId: current.config.userId, documentID: current.documentID, contextBefore: current.contextBefore,
      atMs: deps.store.now()
    )
    let deliverNow = keyboardVisible
      && readDocumentID?().map { isPlace(place, documentID: $0) } == true
      && deliverableUserId() == place.userId
    job = nil
    if !deliverNow {
      // Set before returning to .idle so onStateChange(.idle) sees `hasHeldDictation` immediately
      // and doesn't flash "Tap to speak" or re-warm a model while hidden.
      undeliveredText = ResultForInsertion(text: text, place: place)
    }
    state = .idle
    if deliverNow {
      onText?(text)
    }
  }

  /// Keeps the `.m4a` (or the `.pcm` of a take never encoded, as every Local take), so the app
  /// can offer a retry from History.
  private func failJob(_ failure: DirectFailure, turnOff: Bool) {
    guard let current = job else { return }
    abandon(current)
    job = nil
    if case let .cloud(context) = current.engine {
      if turnOff { pathRefusal = routeBlock(config: context.config, credential: context.providerKey ?? context.cookie, failure: failure) }
      if current.assistant != nil { rememberHiddenAssistantFailure(failure, context: context) }
    }
    state = .failed(failure)
  }

  /// A failed dictation is kept for a retry in History; a failed instruction is not a dictation,
  /// so nothing of it stays.
  private func abandon(_ current: Job) {
    if current.assistant != nil {
      deps.store.cancel(jobId: current.jobId)
    } else {
      try? deps.store.fail(jobId: current.jobId, durationMs: current.durationMs)
    }
  }

  // MARK: - Assistant

  /// The assistant can be asked here: a Cloud snapshot that carries it, a session cookie, no
  /// meeting or call holding the microphone, and no unpaused other audio. Translation doesn't
  /// matter: nothing spoken is typed.
  var canAssist: Bool {
    guard !deps.isMeetingRecording(), let (config, _, _) = assistContext() else { return false }
    return !audioRouteBlocks(config)
  }

  /// The take being recorded or transcribed is an instruction, or the assistant is writing.
  var isAssistantTurn: Bool { job?.assistant != nil || generation != nil }

  /// A refusal of Cloud AI does not imply a refusal of Cloud transcription.
  var assistantNeedsSetup: Bool {
    guard let assistantRefusal else { return false }
    if isBlocked(assistantRefusal, json: deps.readConfigJSON(), maxAgeMs: Self.assistantRefusalWindowMs) {
      return true
    }
    self.assistantRefusal = nil
    return false
  }

  /// True after a 401 refused the direct path until the snapshot or credential changes.
  var assistantNeedsSignIn: Bool { isPathRefused(forCapture: false) && pathRefusal?.failure == .signInAgain }

  /// Keep the card in the keyboard process until dismissed or inserted, including while a
  /// revision is in flight. A controller's copy is never authoritative.
  var assistantResult: DirectAssistantResult? {
    guard let session = assistantSession else { return nil }
    guard isCurrent(session.owner) else {
      assistantSession = nil
      return nil
    }
    return session.result
  }

  func selectAssistantVersion(_ index: Int, sessionId: String) {
    guard let result = assistantResult, result.sessionId == sessionId, result.versions.indices.contains(index)
    else { return }
    assistantSession?.activeIndex = index
  }

  func dismissAssistant(sessionId: String) {
    if assistantSession?.sessionId == sessionId { assistantSession = nil }
    pendingAssistantFailure = nil
  }

  private func isPathRefused(forCapture: Bool) -> Bool {
    guard let pathRefusal else { return false }
    if pathRefusal.failure == .captureUnavailable {
      guard forCapture else { return false }
      if isBlocked(pathRefusal, json: deps.readConfigJSON(), maxAgeMs: Self.captureRefusalWindowMs) {
        return true
      }
      self.pathRefusal = nil
      return false
    }
    let maxAgeMs = pathRefusal.isOpenAI ? Self.openAIRefusalWindowMs : nil
    if isBlocked(pathRefusal, json: deps.readConfigJSON(), maxAgeMs: maxAgeMs) { return true }
    self.pathRefusal = nil
    return false
  }

  private func isCurrent(_ owner: AssistantOwner) -> Bool {
    guard let config = decodedConfig(from: deps.readConfigJSON()), config.assistant != nil,
      let cookie = deps.readCookie(config.userId)
    else { return false }
    return owner == AssistantOwner(config, cookie)
  }

  /// The app can revoke the route or replace the shared credential between any two callbacks.
  private func validateInstruction(_ context: DirectRequestContext) -> Bool {
    guard context.isAssistantInstruction else { return true }
    guard isCurrent(AssistantOwner(context.config, context.cookie)) else {
      assistantSession = nil
      cancel()
      return false
    }
    return true
  }

  /// Whether an OpenAI take may still be sent: the app may have removed or replaced the key, signed
  /// the account out, or stopped the route (an organization's policy) since the take started. The
  /// rest of the snapshot is the take's own, so a new dictionary word or snippet changes nothing.
  /// OpenWhispr's server decides for a Cloud take.
  private func mayStillSend(_ context: DirectRequestContext) -> Bool {
    guard context.config.isOpenAI else { return true }
    guard let config = decodedConfig(from: deps.readConfigJSON()), config.isOpenAI,
      config.userId == context.config.userId
    else { return false }
    return deps.readOpenAIKey(config.userId) == context.providerKey
  }

  /// Records an instruction for the assistant: a new request about `field`, or with `followUpOf`
  /// a change to that session's latest version. Returns why nothing started, or nil once the
  /// take is under way (a failure after that arrives as a state).
  @discardableResult
  func startAssistant(field: DirectAssistantField, followUpOf sessionId: String?) -> DirectFailure? {
    switch state {
    case .idle, .failed: break
    default: return .tryAgain
    }
    if assistantNeedsSignIn { return .signInAgain }
    guard job == nil, generation == nil, !deps.isMeetingRecording(), let documentID = readDocumentID?(),
      let (config, cookie, _) = assistContext(), !audioRouteBlocks(config)
    else { return .tryAgain }
    if let sessionId {
      guard liveSession(sessionId, owner: AssistantOwner(config, cookie)) != nil else { return .sessionExpired }
    } else {
      assistantSession = nil
    }
    pendingAssistantFailure = nil
    let jobId = deps.makeJobId()
    let tone = deps.readTone()
    let styleRule = deps.readStyleRule()
    let context = DirectRequestContext(
      config: config, jobId: jobId, tone: tone, cookie: cookie, translationTarget: nil, translationLabel: nil,
      isAssistantInstruction: true, styleRule: styleRule
    )
    beginCapture(
      jobId: jobId, config: config, engine: .cloud(context), recordEngine: DirectDictationRecord.assistantEngine,
      documentID: documentID, tone: tone, styleRule: styleRule, translation: nil,
      assistant: AssistantTake(field: field, followUpOf: sessionId)
    )
    if case let .failed(failure) = state { return failure }
    return nil
  }

  /// Asks for another version of the session's request, with no recording. Returns why nothing
  /// was asked, or nil once the request is in flight.
  @discardableResult
  func regenerateAssistant(sessionId: String) -> DirectFailure? {
    switch state {
    case .idle, .failed: break
    default: return .tryAgain
    }
    if assistantNeedsSignIn { return .signInAgain }
    guard job == nil, generation == nil, let (config, cookie, assistant) = assistContext(forCapture: false) else { return .tryAgain }
    guard let session = withoutWithdrawnContext(liveSession(sessionId, owner: AssistantOwner(config, cookie)))
    else { return .sessionExpired }
    pendingAssistantFailure = nil
    deps.capture.cancelPrewarm()
    let context = DirectRequestContext(
      config: config, jobId: deps.makeJobId(), tone: "default", cookie: cookie, translationTarget: nil,
      translationLabel: nil, isAssistantInstruction: true
    )
    // As the app: another version keeps any custom style and rewrite target while dropping built-in tone and cursor context.
    let userMessage = DirectAssistantMessage.user(DirectAssistantRequests.regenerateInstruction)
    generate(
      session: session, userMessage: userMessage,
      systemPrompt: DirectAssistantRequests.systemPrompt(
        assistant, tone: nil, customStyle: session.customStyle,
        field: DirectAssistantField(selectedText: session.selectedText), userContext: session.userContext,
        selectedTextInUserMessage: keepsSelectedTextInWindow(session)
      ),
      context: context
    )
    if case let .failed(failure) = state { return failure }
    return nil
  }

  private func assistContext(forCapture: Bool = true) -> (DirectDictationConfig, String, DirectDictationConfig.Assistant)? {
    guard !assistantNeedsSetup, let (config, cookie) = cloudContext(forCapture: forCapture, requireAssistant: true),
      let assistant = config.assistant
    else { return nil }
    // The snapshot bakes the global output language into `assistant.promptPrefix`; hand off to the
    // app when a style rule explicitly overrides language so the composer prompt matches it.
    if forCapture, deps.readStyleRule()?.normalizedLanguageOverride != nil {
      return nil
    }
    return (config, cookie, assistant)
  }

  private func cloudContext(forCapture: Bool, requireAssistant: Bool = false) -> (DirectDictationConfig, String)? {
    guard let config = currentConfig(forCapture: forCapture),
      case .cloud = config.engine,
      !requireAssistant || config.assistant != nil,
      let cookie = deps.readCookie(config.userId), !cookie.isEmpty
    else { return nil }
    return (config, cookie)
  }

  /// What an unsent take is uploaded with: the session, or the user's own OpenAI key.
  private func uploadContext() -> (config: DirectDictationConfig, cookie: String, providerKey: String?)? {
    if let (config, cookie) = cloudContext(forCapture: false) { return (config, cookie, nil) }
    guard let config = currentConfig(forCapture: false), config.isOpenAI,
      let key = deps.readOpenAIKey(config.userId)
    else { return nil }
    return (config, "", key)
  }

  /// The session, while it belongs to this account and was last used within the app's 15 minutes.
  private func liveSession(_ sessionId: String, owner: AssistantOwner) -> AssistantSession? {
    guard let session = assistantSession, session.sessionId == sessionId, session.owner == owner,
      isWithinWindow(since: session.lastActivityAtMs, maxAgeMs: DirectAssistantRequests.sessionTTLMs, inclusive: true)
    else { return nil }
    return session
  }

  /// The session without its calendar block once the app has withdrawn the calendar, and for
  /// good: forgotten at once, as the app does, so a request that fails doesn't bring it back.
  private func withoutWithdrawnContext(_ session: AssistantSession?) -> AssistantSession? {
    guard session?.userContext != nil, deps.readAssistantContextJSON() == nil else { return session }
    assistantSession?.userContext = nil
    return assistantSession
  }

  /// The instruction was transcribed. Its audio and record go now: it is not a dictation, so it
  /// never reaches History, whatever the assistant answers.
  private func instructed(_ text: String, by current: Job) {
    deps.store.cancel(jobId: current.jobId)
    job = nil
    guard let take = current.assistant, case let .cloud(context) = current.engine,
      let assistant = current.config.assistant
    else {
      state = .failed(.tryAgain)
      return
    }
    let instruction = text.trimmingCharacters(in: .whitespacesAndNewlines)
    guard !instruction.isEmpty else {
      rememberHiddenAssistantFailure(.noSpeech, context: context)
      state = .failed(.noSpeech)
      return
    }
    let assistantTone: String?
    if let rule = context.styleRule {
      assistantTone = rule.mode == "preset" ? rule.tone : nil
    } else {
      assistantTone = context.tone == "default" ? nil : context.tone
    }
    let assistantCustomStyle = context.styleRule?.normalizedCustomStyle
    let owner = AssistantOwner(context.config, context.cookie)
    if let sessionId = take.followUpOf {
      guard var session = withoutWithdrawnContext(liveSession(sessionId, owner: owner)) else {
        rememberHiddenAssistantFailure(.sessionExpired, context: context)
        state = .failed(.sessionExpired)
        return
      }
      session.customStyle = assistantCustomStyle
      // As the app: a change keeps the tone/style and any rewrite target while dropping cursor context.
      let userMessage = DirectAssistantMessage.user(DirectAssistantRequests.followUpInstruction(instruction))
      generate(
        session: session, userMessage: userMessage,
        systemPrompt: DirectAssistantRequests.systemPrompt(
          assistant, tone: assistantTone, customStyle: assistantCustomStyle,
          field: DirectAssistantField(selectedText: session.selectedText), userContext: session.userContext,
          selectedTextInUserMessage: keepsSelectedTextInWindow(session)
        ),
        context: context
      )
      return
    }
    let trimmedSelection = (take.field.selectedText ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
    let hasSelection = !trimmedSelection.isEmpty
    let session = AssistantSession(
      sessionId: deps.makeJobId(), owner: owner, selectedText: hasSelection ? trimmedSelection : nil,
      selectedTextInFirstTurn: hasSelection,
      customStyle: assistantCustomStyle,
      userContext: DirectAssistantRequests.userContext(
        DirectAssistantContext.decode(deps.readAssistantContextJSON()), userId: context.config.userId,
        instruction: instruction, field: take.field, nowMs: deps.store.now()
      ),
      messages: [], versions: [],
      lastActivityAtMs: deps.store.now()
    )
    let userMessage: DirectAssistantMessage = hasSelection
      ? .user(DirectAssistantRequests.rewriteUserMessage(instruction, selectedText: trimmedSelection))
      : .user(instruction)
    generate(
      session: session, userMessage: userMessage,
      systemPrompt: DirectAssistantRequests.systemPrompt(
        assistant, tone: assistantTone, customStyle: assistantCustomStyle, field: take.field,
        userContext: session.userContext, selectedTextInUserMessage: hasSelection
      ),
      context: context
    )
  }

  private func keepsSelectedTextInWindow(_ session: AssistantSession) -> Bool {
    guard session.selectedTextInFirstTurn,
      let selected = session.selectedText,
      !selected.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty,
      let first = session.messages.first,
      first.role == "user"
    else { return false }
    return session.messages.count + 1 <= DirectAssistantRequests.maxWindowTurns
  }

  private func generate(
    session: AssistantSession, userMessage: DirectAssistantMessage, systemPrompt: String,
    context: DirectRequestContext
  ) {
    nextToken += 1
    generation = Generation(
      token: nextToken, deadlineMs: deps.store.now() + Int64(DirectAssistantRequests.streamTimeout * 1000),
      context: context, session: session, userMessage: userMessage, systemPrompt: systemPrompt
    )
    // URLRequest's idle timeout restarts on each byte. Bound the whole turn, including its retry.
    let token = nextToken
    generationTimer = deps.scheduler.after(DirectAssistantRequests.streamTimeout) { [weak self] in
      guard let self, let current = self.generation, current.token == token,
        self.validateInstruction(current.context)
      else { return }
      self.inFlight?.cancel()
      self.inFlight = nil
      self.failGeneration(.tryAgain)
    }
    state = .writing
    sendGeneration()
  }

  private func sendGeneration() {
    guard let current = generation, validateInstruction(current.context) else { return }
    let messages = DirectAssistantRequests.window(current.session.messages + [current.userMessage])
    guard let request = try? DirectAssistantRequests.makeStreamRequest(
      current.context, messages: messages, systemPrompt: current.systemPrompt, sessionId: current.session.sessionId
    ) else {
      failGeneration(.tryAgain)
      return
    }
    let token = current.token
    let attempt = current.attempt
    inFlight = deps.transport.stream(request) { [weak self] outcome in
      self?.generated(token: token, attempt: attempt, outcome: outcome)
    }
  }

  private func generated(token: Int, attempt: Int, outcome: DirectAssistantOutcome) {
    guard let current = generation, current.token == token, current.attempt == attempt,
      validateInstruction(current.context)
    else { return }
    inFlight = nil
    // On resume the network callback can beat the overdue timer to the main queue.
    guard deps.store.now() < current.deadlineMs else {
      failGeneration(.tryAgain)
      return
    }
    switch outcome {
    case let .text(text):
      cancelTimers()
      var session = current.session
      session.messages += [current.userMessage, .assistant(text)]
      session.versions = Array((session.versions + [text]).suffix(DirectAssistantRequests.maxVersions))
      session.activeIndex = session.versions.count - 1
      session.lastActivityAtMs = deps.store.now()
      assistantSession = session
      generation = nil
      pendingAssistantFailure = nil
      if keyboardVisible { onAssistantResult?(session.result) }
      state = .idle
    // As the app: one more try after a dropped connection or a stream cut short.
    case .retryable where current.attempt == 0:
      generation?.attempt = 1
      sendGeneration()
    case .unauthorized:
      pathRefusal = routeBlock(config: current.context.config, credential: current.context.cookie, failure: .signInAgain)
      failGeneration(.signInAgain)
    case .policyBlocked:
      assistantRefusal = routeBlock(config: current.context.config, credential: current.context.cookie)
      failGeneration(.setUpInApp)
    case .limitReached:
      failGeneration(.limitReached)
    case .truncated:
      failGeneration(.responseTruncated)
    case .retryable, .rejected:
      failGeneration(.tryAgain)
    }
  }

  /// The session keeps its versions: the card they are on stays usable.
  private func failGeneration(_ failure: DirectFailure) {
    if let context = generation?.context {
      rememberHiddenAssistantFailure(failure, context: context)
    }
    cancelTimers()
    generation = nil
    state = .failed(failure)
  }

  private func rememberHiddenAssistantFailure(_ failure: DirectFailure, context: DirectRequestContext) {
    guard !keyboardVisible else { return }
    pendingAssistantFailure = PendingAssistantFailure(
      failure: failure, owner: AssistantOwner(context.config, context.cookie), atMs: deps.store.now()
    )
  }

  private func consumePendingAssistantFailure() -> DirectFailure? {
    guard let pending = pendingAssistantFailure else { return nil }
    pendingAssistantFailure = nil
    guard isCurrent(pending.owner),
      isWithinWindow(since: pending.atMs, maxAgeMs: Self.pendingFailureWindowMs, inclusive: false)
    else { return nil }
    return pending.failure
  }

  private func isWithinWindow(since timestampMs: Int64, maxAgeMs: Int64, inclusive: Bool) -> Bool {
    let (ageMs, overflowed) = deps.store.now().subtractingReportingOverflow(timestampMs)
    guard !overflowed, ageMs >= 0 else { return false }
    return inclusive ? ageMs <= maxAgeMs : ageMs < maxAgeMs
  }

  // MARK: - Eligibility

  private func audioRouteBlocks(_ config: DirectDictationConfig) -> Bool {
    DirectAudioRoute.blocksDirectCapture(
      otherAudioPlaying: deps.isOtherAudioPlaying(),
      pausesOtherAudio: config.pausesOtherAudio,
      callActive: deps.isCallActive()
    )
  }

  private func decodedConfig(from json: String?) -> DirectDictationConfig? {
    if json == cachedConfigJSON { return cachedConfig }
    cachedConfigJSON = json
    cachedConfig = DirectDictationConfig.decode(json)
    return cachedConfig
  }

  private func currentConfig(forCapture: Bool = true) -> DirectDictationConfig? {
    guard !isPathRefused(forCapture: forCapture) else { return nil }
    return decodedConfig(from: deps.readConfigJSON())
  }

  private func eligibleContext(
    forCapture: Bool = true,
    prepareLocal: Bool = true
  ) -> (DirectDictationConfig, EligibleEngine)? {
    guard let config = currentConfig(forCapture: forCapture) else {
      // Keep a loaded Local model across a transient capture cooldown; only drop it when
      // the snapshot itself no longer names a Local model or a non-capture refusal applies.
      if currentConfig(forCapture: false) == nil {
        releaseUnneededLocalModel()
      }
      return nil
    }
    if let appleCleanup = config.appleCleanup, appleCleanup.required {
      guard deps.appleCleaner?.isAvailable == true else {
        releaseUnneededLocalModel()
        return nil
      }
    }
    switch config.engine {
    case .cloud:
      releaseUnneededLocalModel()
      guard let cookie = deps.readCookie(config.userId), !cookie.isEmpty else { return nil }
      return (config, .cloud(cookie: cookie))
    case .openAI:
      releaseUnneededLocalModel()
      guard let key = deps.readOpenAIKey(config.userId) else { return nil }
      return (config, .openAI(key: key))
    case let .local(model, languageHint):
      guard let transcriber = deps.localTranscriber else { return nil }
      if transcriber.readyModel != model {
        // Never mutate or swap the transcriber while a take is active (job != nil): doing so
        // mid-recording would unload the active take's model or fail its cold-start waiters.
        // Passive background polling also avoids starting a Core ML load while typing.
        if job == nil, prepareLocal {
          // Single preflight: starts loading on the Neural Engine in parallel while capture
          // begins immediately, or logs the refusal and returns false to hand off.
          guard transcriber.prepare(model) else { return nil }
        } else {
          guard transcriber.canLoad(model) else { return nil }
        }
      }
      return (config, .local(model: model, languageHint: languageHint))
    }
  }

  /// A model no Local snapshot names (Cloud, Whisper, the setting off, the model deleted) only
  /// takes the keyboard's memory: it goes once no take needs it. A Local snapshot naming another
  /// model swaps it in `prepare`.
  private func releaseUnneededLocalModel() {
    guard job == nil else { return }
    deps.localTranscriber?.release()
  }

  /// The account a finished take may still be typed for, or with `sending`, an uploaded take sent
  /// for. Unlike eligibility, a Local result doesn't need the model loaded any more, nor an OpenAI
  /// one its key: only the account has to be the same.
  private func deliverableUserId(sending: Bool = false) -> String? {
    guard let config = currentConfig(forCapture: false) else { return nil }
    switch config.engine {
    case .cloud:
      guard let cookie = deps.readCookie(config.userId), !cookie.isEmpty else { return nil }
      return config.userId
    case .openAI:
      return sending && deps.readOpenAIKey(config.userId) == nil ? nil : config.userId
    case .local:
      // Sending is an upload, which a Local snapshot never makes.
      return sending ? nil : config.userId
    }
  }

  /// Stands down while a language is picked that this take can't translate into, so the
  /// keyboard's other route records and the app translates: a Cloud snapshot whose AI route isn't
  /// OpenWhispr Cloud, an OpenAI snapshot, and every Local take, which never sends anything (even
  /// when a stale or hand-edited snapshot says `translation.enabled`). A target that is exactly the dictation
  /// language wouldn't be translated there either, so it keeps app-closed dictation. Returns the
  /// target it checked, so the take records only a target that passed this gate (only a Cloud
  /// take has one). Recovery and delivery don't come through here: a take already started keeps its own target.
  private func newTakeContext(prepareLocal: Bool = true) -> (
    config: DirectDictationConfig,
    engine: EligibleEngine,
    translation: (code: String, label: String)?,
    styleRule: DirectStyleRule?
  )? {
    guard let (config, eligible) = eligibleContext(prepareLocal: prepareLocal) else { return nil }
    let styleRule = deps.readStyleRule()
    let isLocal: Bool
    if case .local = eligible { isLocal = true } else { isLocal = false }
    // The OpenAI cleanup prompt has the global language baked in and carries no custom style; the
    // app builds the prompt for either.
    if config.openAICleanup != nil, styleRule?.mode != "raw",
      styleRule?.mode == "custom" || styleRule?.normalizedLanguageOverride != nil
    {
      return nil
    }
    let effectiveSourceLanguage =
      styleRule.map { $0.resolvedCleanupLanguage(fallback: config.language) } ?? config.language
    // Local Parakeet/Ribbon models only cover specific languages; hand off to the app when a
    // rule overrides to an unsupported language or "auto".
    if case let .local(model, _) = eligible,
      let override = styleRule?.normalizedLanguageOverride,
      !model.supportsLanguageOverride(override)
    {
      return nil
    }
    // Apple Intelligence cleanup instructions have the global language baked in; hand off if a
    // non-raw style rule overrides the language so the app builds matching instructions.
    if config.appleCleanup != nil,
      styleRule?.mode != "raw",
      styleRule?.normalizedLanguageOverride != nil
    {
      return nil
    }
    // Custom style cleanup on Cloud needs the default cleanup template in the snapshot.
    if !isLocal, styleRule?.mode == "custom", config.cleanup.enabled, config.cleanup.toneApplies,
      config.cleanup.customStyleTemplate == nil
    {
      return nil
    }
    // `readTranslation()` already resolves rule overrides ("off" or language target) and
    // translation applicability cleanly via KeyboardOptionsMenu.effectiveTranslation.
    guard let translation = deps.readTranslation() else { return (config, eligible, nil, styleRule) }
    if DirectDictationRequests.isSameLanguage(effectiveSourceLanguage, translation.code) {
      return (config, eligible, isLocal || config.isOpenAI ? nil : translation, styleRule)
    }
    guard !isLocal, !config.isOpenAI, config.translation.enabled else { return nil }
    return (config, eligible, translation, styleRule)
  }

  /// Reauthentication can replace the cookie without changing the snapshot. Keep only its
  /// digest so a refused request cannot disable a fresh sign-in or retain its old credential.
  private struct RouteBlock {
    let snapshot: String
    let userId: String
    let credential: SHA256.Digest?
    let failure: DirectFailure?
    let recordedAtMs: Int64
    let isOpenAI: Bool
  }

  private static func credentialDigest(_ credential: String) -> SHA256.Digest {
    SHA256.hash(data: Data(credential.utf8))
  }

  private func routeBlock(
    config: DirectDictationConfig, credential: String? = nil, failure: DirectFailure? = nil
  ) -> RouteBlock? {
    guard let json = deps.readConfigJSON(), decodedConfig(from: json) == config else { return nil }
    return RouteBlock(
      snapshot: json, userId: config.userId, credential: credential.map(Self.credentialDigest),
      failure: failure, recordedAtMs: deps.store.now(), isOpenAI: config.isOpenAI
    )
  }

  private func isBlocked(_ block: RouteBlock, json: String?, maxAgeMs: Int64? = nil) -> Bool {
    guard json == block.snapshot else { return false }
    if let maxAgeMs, !isWithinWindow(since: block.recordedAtMs, maxAgeMs: maxAgeMs, inclusive: false) {
      return false
    }
    guard let credential = block.credential else { return true }
    guard let current = block.isOpenAI ? deps.readOpenAIKey(block.userId) : deps.readCookie(block.userId)
    else { return false }
    return Self.credentialDigest(current) == credential
  }

  private func cancelTimers() {
    generationTimer?.cancel()
    generationTimer = nil
    startTimer?.cancel()
    startTimer = nil
    capTimer?.cancel()
    capTimer = nil
  }
}
