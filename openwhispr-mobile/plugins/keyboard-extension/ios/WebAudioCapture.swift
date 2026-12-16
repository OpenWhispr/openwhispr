// Adapted from https://github.com/stephancill/ios-keyboard-dictation (WebAudioCapture.swift).
// MIT License. Copyright (c) 2026 Stephan Cilliers.
//
// Permission is hereby granted, free of charge, to any person obtaining a copy of this
// software and associated documentation files (the "Software"), to deal in the Software
// without restriction, including without limitation the rights to use, copy, modify, merge,
// publish, distribute, sublicense, and/or sell copies of the Software, and to permit persons
// to whom the Software is furnished to do so, subject to the following conditions:
//
// The above copyright notice and this permission notice shall be included in all copies or
// substantial portions of the Software.
//
// THE SOFTWARE IS PROVIDED "AS IS", WITHOUT WARRANTY OF ANY KIND, EXPRESS OR IMPLIED,
// INCLUDING BUT NOT LIMITED TO THE WARRANTIES OF MERCHANTABILITY, FITNESS FOR A PARTICULAR
// PURPOSE AND NONINFRINGEMENT. IN NO EVENT SHALL THE AUTHORS OR COPYRIGHT HOLDERS BE LIABLE
// FOR ANY CLAIM, DAMAGES OR OTHER LIABILITY, WHETHER IN AN ACTION OF CONTRACT, TORT OR
// OTHERWISE, ARISING FROM, OUT OF OR IN CONNECTION WITH THE SOFTWARE OR THE USE OR OTHER
// DEALINGS IN THE SOFTWARE.

import UIKit
import WebKit

/// Captures the microphone from inside the keyboard by running `getUserMedia` in a hidden
/// `WKWebView`: a keyboard extension is refused native recording, but WebKit records in its own
/// processes. Emits 16 kHz mono Int16 PCM chunks. Used from the main thread only.
@MainActor
final class WebAudioCapture: NSObject {
  static let sampleRate: Double = 16_000
  /// WebKit's call processing (echo cancellation, noise suppression, automatic gain) and the
  /// play-and-record web audio session. Off ("mode D"): it matches the raw audio the app records
  /// and DirectGain makes up the level. Flip to compare against mode A on a device.
  static let voiceProcessing = false

  var onStarted: (() -> Void)?
  var onAudio: ((Data, Float) -> Void)?
  var onEnded: ((String) -> Void)?
  var onAudioReleased: ((Bool) -> Void)?
  var isBluetoothRoute: (() -> Bool)?

  private weak var containerView: UIView?
  private var webView: WKWebView?
  private var isReady = false
  private var isCapturing = false
  private var hasDispatchedJSCapture = false
  private(set) var isPrewarming = false
  private(set) var isReleasingAudio = false
  private var prewarmStarted = false
  private var prewarmAudio: [(Data, Float)] = []
  private var prewarmTimer: Timer?
  private var releaseTimer: Timer?
  private var startWhenReady = false
  private var activeCaptureId = 0
  private var lastCaptureId = 0
  private var heartbeat: Timer?

  private static let prewarmTimeoutSeconds: TimeInterval = 2.0
  // Bounded to match DirectAudioRoute.resumeOtherAudioDelay (0.5 s) so a missing JS `released`
  // ack cannot mask newly resumed audio after `AudioSessionResumer.resume()` fires.
  private static let releaseTimeoutSeconds: TimeInterval = 0.5
  private static let teardownReleaseSeconds: TimeInterval = 0.5
  private static let maxPrewarmAudioChunks = 25

  /// The web view must live in the keyboard's view hierarchy for WebKit to capture. It is made
  /// on the first attach, so a keyboard that never dictates this way never loads WebKit.
  func attach(to view: UIView) {
    containerView = view
    let webView = self.webView ?? makeWebView()
    if webView.superview !== view {
      webView.removeFromSuperview()
      view.addSubview(webView)
      view.sendSubviewToBack(webView)
    }
  }

  func prewarm() {
    guard !isCapturing, !isPrewarming else { return }
    if webView == nil, let containerView {
      attach(to: containerView)
    }
    guard webView != nil else { return }
    isPrewarming = true
    prewarmStarted = false
    prewarmAudio.removeAll()
    let timer = Timer(timeInterval: Self.prewarmTimeoutSeconds, repeats: false) { [weak self] _ in
      MainActor.assumeIsolated { self?.cancelPrewarm() }
    }
    RunLoop.main.add(timer, forMode: .common)
    prewarmTimer = timer
    guard isReady else {
      startWhenReady = true
      return
    }
    beginCapture()
  }

  func cancelPrewarm() {
    guard isPrewarming else { return }
    stop()
  }

  func start() {
    guard !isCapturing else { return }
    if isPrewarming {
      prewarmTimer?.invalidate()
      prewarmTimer = nil
      isPrewarming = false
      isCapturing = true
      if prewarmStarted {
        prewarmStarted = false
        let buffered = prewarmAudio
        prewarmAudio.removeAll()
        onStarted?()
        for (data, rms) in buffered where isCapturing {
          onAudio?(data, rms)
        }
      }
      return
    }
    if webView == nil, let containerView {
      attach(to: containerView)
    }
    guard webView != nil else {
      onEnded?("failed: not attached")
      return
    }
    isCapturing = true
    guard isReady else {
      startWhenReady = true
      return
    }
    beginCapture()
  }

  func stop() {
    guard isCapturing || isPrewarming else {
      startWhenReady = false
      return
    }
    if hasDispatchedJSCapture, let webView {
      markReleasingAudio(timeout: Self.releaseTimeoutSeconds)
      webView.evaluateJavaScript("if (window.stopCapture) stopCapture(); 0", completionHandler: nil)
    }
    finish(reason: "stopped", resetWebView: false)
  }

  /// Stops any active capture and discards the web view so a wedged WebContent audio session
  /// or stuck page load cannot poison the next attempt.
  func reset() {
    finish(reason: "stopped", resetWebView: true)
  }

  deinit {
    heartbeat?.invalidate()
    prewarmTimer?.invalidate()
    releaseTimer?.invalidate()
  }

  private func makeWebView() -> WKWebView {
    let handler = WeakMessageHandler()
    let configuration = WKWebViewConfiguration()
    configuration.allowsInlineMediaPlayback = true
    configuration.mediaTypesRequiringUserActionForPlayback = []
    configuration.websiteDataStore = .nonPersistent()
    configuration.userContentController.add(handler, name: "capture")
    let webView = WKWebView(frame: CGRect(x: 0, y: 0, width: 1, height: 1), configuration: configuration)
    handler.target = self
    webView.uiDelegate = self
    webView.navigationDelegate = self
    // In the window and (barely) visible: WebKit throttles a web view it considers hidden.
    webView.alpha = 0.01
    webView.isUserInteractionEnabled = false
    webView.accessibilityElementsHidden = true
    self.webView = webView
    loadPage(webView)
    return webView
  }

  // getUserMedia needs a secure context; the https base URL is never fetched.
  private func loadPage(_ webView: WKWebView) {
    isReady = false
    webView.loadHTMLString(Self.page, baseURL: URL(string: "https://keyboard-dictation.invalid/"))
  }

  private func beginCapture() {
    clearReleasingAudio()
    hasDispatchedJSCapture = true
    heartbeat?.invalidate()
    startWhenReady = false
    activeCaptureId += 1
    let captureId = activeCaptureId
    lastCaptureId = captureId
    let timer = Timer(timeInterval: 1, repeats: true) { [weak self] _ in
      // Scheduled on the main run loop, so this already runs on the main actor.
      MainActor.assumeIsolated {
        self?.webView?.evaluateJavaScript("captureHeartbeat(); 0", completionHandler: nil)
      }
    }
    RunLoop.main.add(timer, forMode: .common)
    heartbeat = timer
    let processing = Self.voiceProcessing ? "true" : "false"
    let bluetooth = isBluetoothRoute?() == true ? "true" : "false"
    webView?.evaluateJavaScript("startCapture({ id: \(captureId), processing: \(processing), bluetooth: \(bluetooth) }); 0") {
      [weak self] _, error in
      guard let error else { return }
      MainActor.assumeIsolated {
        guard let self, (self.isCapturing || self.isPrewarming), self.activeCaptureId == captureId else { return }
        self.finish(reason: "failed: \(error.localizedDescription)", resetWebView: true)
      }
    }
  }

  private func finish(reason: String, resetWebView: Bool) {
    heartbeat?.invalidate()
    heartbeat = nil
    prewarmTimer?.invalidate()
    prewarmTimer = nil
    startWhenReady = false
    let wasCapturing = isCapturing
    let hadJSCapture = hasDispatchedJSCapture
    isCapturing = false
    hasDispatchedJSCapture = false
    isPrewarming = false
    prewarmStarted = false
    prewarmAudio.removeAll()
    // Invalidate any in-flight callbacks from the finished capture attempt.
    activeCaptureId += 1
    if resetWebView {
      // A wedged WebKit audio context/session survives keyboard dismissals because the extension
      // process stays alive; discard this web view so the next attempt gets a fresh WebContent
      // process and audio session.
      teardownWebView(wasCapturingJS: hadJSCapture)
    }
    guard wasCapturing else { return }
    onEnded?(reason)
  }

  private func teardownWebView(wasCapturingJS: Bool) {
    guard let webView else { return }
    let shouldHoldReleaseWindow = wasCapturingJS || isReleasingAudio
    if shouldHoldReleaseWindow {
      // The script message handler is removed below, so `released` cannot arrive; hold a short
      // bounded window while WebKit's GPU process asynchronously releases its audio session.
      markReleasingAudio(timeout: Self.teardownReleaseSeconds)
    } else {
      clearReleasingAudio()
    }
    webView.evaluateJavaScript("if (window.stopCapture) stopCapture(); 0", completionHandler: nil)
    webView.stopLoading()
    webView.configuration.userContentController.removeScriptMessageHandler(forName: "capture")
    webView.uiDelegate = nil
    webView.navigationDelegate = nil
    webView.removeFromSuperview()
    self.webView = nil
    isReady = false
  }

  fileprivate func handle(_ body: Any, from webView: WKWebView?) {
    guard webView === self.webView else { return }
    guard let message = body as? [String: Any], let type = message["type"] as? String else { return }
    if type == "ready" {
      isReady = true
      if startWhenReady && (isCapturing || isPrewarming) { beginCapture() }
      return
    }
    if type == "released" {
      guard !isCapturing, !isPrewarming,
        let id = (message["id"] as? NSNumber)?.intValue, id == lastCaptureId
      else { return }
      clearReleasingAudio()
      onAudioReleased?((message["late"] as? Bool) == true)
      return
    }
    // Drop stale callbacks from an earlier capture attempt or a torn-down page.
    guard (isCapturing || isPrewarming), let id = (message["id"] as? NSNumber)?.intValue, id == activeCaptureId else {
      return
    }
    switch type {
    case "started":
      if isPrewarming {
        prewarmStarted = true
      } else {
        onStarted?()
      }
    case "audio":
      guard let base64 = message["data"] as? String, let data = Data(base64Encoded: base64) else {
        return
      }
      let rms = (message["rms"] as? NSNumber)?.floatValue ?? 0
      if isPrewarming {
        if prewarmAudio.count >= Self.maxPrewarmAudioChunks {
          prewarmAudio.removeFirst()
        }
        prewarmAudio.append((data, rms))
      } else {
        onAudio?(data, rms)
      }
    case "interrupted", "failed":
      finish(reason: "\(type): \(message["reason"] as? String ?? "unknown")", resetWebView: true)
    default:
      break
    }
  }

  private func markReleasingAudio(timeout: TimeInterval) {
    releaseTimer?.invalidate()
    isReleasingAudio = true
    let timer = Timer(timeInterval: timeout, repeats: false) { [weak self] _ in
      MainActor.assumeIsolated { self?.clearReleasingAudio() }
    }
    RunLoop.main.add(timer, forMode: .common)
    releaseTimer = timer
  }

  private func clearReleasingAudio() {
    releaseTimer?.invalidate()
    releaseTimer = nil
    isReleasingAudio = false
  }

  private static let page = """
    <!doctype html><html><body><script>
    const targetRate = \(Int(sampleRate));
    const post = message => window.webkit?.messageHandlers?.capture?.postMessage(message);
    const encode = samples => {
      const bytes = new Uint8Array(samples.buffer, 0, samples.length * 2);
      let binary = '';
      for (let i = 0; i < bytes.length; i += 0x8000) binary += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
      return btoa(binary);
    };
    let lastHeartbeat = performance.now();
    window.captureHeartbeat = () => { lastHeartbeat = performance.now(); };
    let stopCapture = () => {};
    window.stopCapture = () => stopCapture();
    window.startCapture = async (options = {}) => {
      stopCapture();
      const id = options.id ?? 0;
      const processing = options.processing === true;
      const bluetooth = options.bluetooth === true;
      let stopping = false, pendingGetUserMedia = false, released = false;
      let started = false, lastLiveAudio = 0, lastAudioCallback = 0, graphStartedAt = 0, mutedSince = 0;
      let stream, track, context, source, processor, sink, watchdog;
      const mutedLimitMs = 1500;
      const stallLimitMs = 1500;
      // Built-in/wired raw ADC always produces thermal floor noise; Bluetooth HFP/DTX headsets
      // and voiceProcessing can legitimately emit digital zeros during natural speech pauses.
      const zeroAudioLimitMs = (bluetooth || processing) ? 8000 : 1500;
      // A mute has its own limit, so the time it lasted doesn't count against the zero-audio one.
      const trackMute = (muted, now) => {
        if (muted) {
          if (mutedSince === 0) mutedSince = now;
        } else if (mutedSince !== 0) {
          lastLiveAudio += now - mutedSince;
          mutedSince = 0;
        }
      };
      const audioSession = navigator.audioSession;
      const previousType = audioSession?.type ?? 'auto';
      const emitReleased = late => {
        if (released) return;
        released = true;
        post({ type: 'released', id, late });
      };
      const restoreAudioSession = () => {
        if (processing) { try { if (audioSession) audioSession.type = previousType; } catch (_) {} }
      };
      const cleanup = () => {
        if (stopping) return;
        stopping = true;
        clearInterval(watchdog);
        if (track) track.onended = null;
        if (context) context.onstatechange = null;
        if (processor) { processor.onaudioprocess = null; try { processor.disconnect(); } catch (_) {} }
        try { source?.disconnect(); } catch (_) {}
        try { sink?.disconnect(); } catch (_) {}
        stream?.getTracks().forEach(t => t.stop());
        if (pendingGetUserMedia) return;
        restoreAudioSession();
        const closing = context ? context.close().catch(() => {}) : Promise.resolve();
        closing.then(() => emitReleased(false));
      };
      const interrupted = reason => {
        if (stopping) return;
        cleanup();
        post({ type: started ? 'interrupted' : 'failed', id, reason });
      };
      stopCapture = cleanup;
      try {
        if (processing) { try { if (audioSession) audioSession.type = 'play-and-record'; } catch (_) {} }
        pendingGetUserMedia = true;
        stream = await navigator.mediaDevices.getUserMedia({
          audio: { channelCount: 1, echoCancellation: processing, noiseSuppression: processing, autoGainControl: processing },
        });
        pendingGetUserMedia = false;
        if (stopping) {
          stream.getTracks().forEach(t => t.stop());
          restoreAudioSession();
          emitReleased(true);
          return;
        }
        track = stream.getAudioTracks()[0];
        if (!track || track.readyState !== 'live') {
          interrupted('track-not-live');
          return;
        }
        track.onended = () => interrupted('track-ended');
        // Created only now: an AudioContext can take audio focus or change the Bluetooth route.
        context = new AudioContext({ latencyHint: 'interactive' });
        await context.resume();
        if (stopping) return;
        if (track.readyState !== 'live') {
          interrupted('track-ended-during-resume');
          return;
        }
        if (context.state !== 'running') {
          interrupted('context-' + context.state);
          return;
        }
        processor = context.createScriptProcessor(1024, 1, 1);
        sink = context.createGain();
        sink.gain.value = 0;
        processor.connect(sink);
        sink.connect(context.destination);
        source = context.createMediaStreamSource(stream);
        source.connect(processor);
        context.onstatechange = () => { if (context.state !== 'running') interrupted('context-' + context.state); };
        const graphNow = performance.now();
        lastHeartbeat = graphNow;
        lastAudioCallback = graphNow;
        graphStartedAt = graphNow;
        // A dead-man's switch: stops the mic if the keyboard stops calling in, fails fast on a
        // wedged/muted built-in session before started, and catches mid-take mutes or stalls.
        watchdog = setInterval(() => {
          const now = performance.now();
          trackMute(track.muted, now);
          if (now - lastHeartbeat > 3000) {
            interrupted('native-heartbeat-expired');
          } else if (started) {
            if (track.muted && (now - mutedSince >= mutedLimitMs || now - lastAudioCallback > stallLimitMs)) {
              interrupted('track-muted');
            } else if (now - lastAudioCallback > stallLimitMs) {
              interrupted('audio-stalled');
            } else if (!track.muted && now - lastLiveAudio > zeroAudioLimitMs) {
              interrupted('zero-audio');
            }
          } else if (!bluetooth && now - graphStartedAt > mutedLimitMs) {
            interrupted(track.muted ? 'track-muted' : 'zero-audio');
          }
        }, 250);
        const step = context.sampleRate / targetRate;
        let position = 0, sum = 0, count = 0;
        processor.onaudioprocess = event => {
          if (stopping) return;
          const now = performance.now();
          lastAudioCallback = now;
          const input = event.inputBuffer.getChannelData(0);
          const muted = Boolean(track.muted);
          trackMute(muted, now);
          let rawEnergy = 0;
          if (!muted) {
            for (let i = 0; i < input.length; i++) rawEnergy += input[i] * input[i];
          }
          const isLive = !muted && rawEnergy > 0;
          // Report started only once unmuted, non-zero mic audio flows: a wedged WebKit session
          // or muted track outputs all-zero buffers while context.state === 'running', which
          // would otherwise cancel startTimer and loop on "No speech" without resetting WebKit.
          if (!started) {
            if (!isLive) return;
            started = true;
            lastLiveAudio = now;
            post({ type: 'started', id, sampleRate: context.sampleRate });
          } else if (isLive) {
            lastLiveAudio = now;
          }
          const output = new Int16Array(Math.ceil(input.length / step) + 1);
          let written = 0;
          for (let i = 0; i < input.length; i++) {
            const sample = muted ? 0 : input[i];
            sum += sample; count += 1; position += 1;
            if (position >= step) {
              position -= step;
              output[written++] = Math.max(-1, Math.min(1, sum / count)) * 32767;
              sum = 0; count = 0;
            }
          }
          if (written > 0) {
            post({
              type: 'audio',
              id,
              data: encode(output.subarray(0, written)),
              rms: isLive ? Math.sqrt(rawEnergy / input.length) : 0,
            });
          }
        };
      } catch (error) {
        const wasPending = pendingGetUserMedia;
        pendingGetUserMedia = false;
        if (stopping) {
          if (wasPending) {
            restoreAudioSession();
            emitReleased(false);
          }
          return;
        }
        cleanup();
        post({ type: 'failed', id, reason: (error?.name ?? 'Error') + ': ' + (error?.message ?? String(error)) });
      }
    };
    post({ type: 'ready' });
    </script></body></html>
    """
}

extension WebAudioCapture: @preconcurrency DirectCapture {}

extension WebAudioCapture: WKUIDelegate, WKNavigationDelegate {
  // The app's own microphone permission still applies; this only skips WebKit's per-origin prompt.
  func webView(
    _ webView: WKWebView,
    requestMediaCapturePermissionFor origin: WKSecurityOrigin,
    initiatedByFrame frame: WKFrameInfo,
    type: WKMediaCaptureType,
    decisionHandler: @escaping (WKPermissionDecision) -> Void
  ) {
    decisionHandler(webView === self.webView && type == .microphone ? .grant : .deny)
  }

  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
    guard webView === self.webView else { return }
    finish(reason: "failed: web content process terminated", resetWebView: true)
  }
}

/// Breaks the retain cycle between `WKUserContentController` and its handler.
private final class WeakMessageHandler: NSObject, WKScriptMessageHandler {
  weak var target: WebAudioCapture?

  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
    MainActor.assumeIsolated { target?.handle(message.body, from: message.webView) }
  }
}
