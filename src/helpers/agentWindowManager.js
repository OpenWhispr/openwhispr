const { BrowserWindow, Menu, screen } = require("electron");
const debugLogger = require("./debugLogger");
const { i18nMain } = require("./i18nMain");
const DragManager = require("./dragManager");
const { isFromWindow } = require("./ipcSender");
const { slackWindowTitle } = require("./connectors/slackWindowTitle");
const { createLinuxWindowInputRegion } = require("./linuxWindowInputRegion");
const { plasmaWorkAreas } = require("./plasmaWorkAreas");
const { AGENT_WINDOW_CONFIG, WindowPositionUtil } = require("./windowConfig");
const {
  AGENT_LAYOUT_SIZES,
  CALL_WINDOW_LIFT,
  computeAgentAnchor,
  clampAgentAnchor,
  computeAgentWindowBounds,
} = require("./agentWindowPlacement");

const VOICE_STATES = new Set(["idle", "recording", "transcribing"]);
const DISPLAY_EVENTS = ["display-metrics-changed", "display-added", "display-removed"];
// How long a Linux focus request may take before the helper is asked again.
const LINUX_FOCUS_RETRY_MS = 250;

const sameBounds = (a, b) =>
  a.x === b.x && a.y === b.y && a.width === b.width && a.height === b.height;

/**
 * The assistant's own window (`?agent=true`): a pill, a composer above it, or
 * a modal. It is created hidden once the normal app is up and kept alive while
 * hidden, so it opens at once; a close starts a new chat in it.
 * The renderer owns the layout and asks for bounds and keyboard focus; main
 * owns placement, focus, and the voice state that keeps dictation off the mic.
 */
class AgentWindowManager {
  constructor(windowManager, { platform = process.platform } = {}) {
    this.windowManager = windowManager;
    this.platform = platform;
    this.window = null;
    this.ready = false;
    // The one message a renderer that is still loading gets once it is ready.
    this.pending = null;
    this.layout = "pill";
    // A standalone card's measured height.
    this.contentHeight = 0;
    this.wide = false;
    // The layouts of a voice call (its pill and the cards above it).
    this.call = false;
    // Whether the pointer is over something the window shows, and whether clicks
    // pass through the rest (a call's pill on macOS, _keepsTranscriptWindow).
    this.pointerOverContent = false;
    this.passingClicks = false;
    this.anchor = null;
    this.displayId = null;
    this.savedAnchors = new Map();
    this.dragManager = new DragManager({
      constrainBounds: (bounds) => {
        const display = this._windowDisplay();
        this.anchor = clampAgentAnchor(
          {
            centerX: bounds.x + bounds.width / 2,
            bottom: bounds.y + bounds.height + (this._sizedAsCall() ? CALL_WINDOW_LIFT : 0),
          },
          display.workArea || display.bounds,
          this._defaultAnchor(display).bottom
        );
        this.savedAnchors.set(display.id, this.anchor);
        return this._bounds(display);
      },
    });
    this.pressSlackTitle = null;
    this.slackTitle = null;
    this.pendingPushContext = null;
    this.voiceState = "idle";
    this.voiceAttempt = null;
    this.keyboardFocus = false;
    // Bumped by every hide, so a show still resolving its display can't undo it.
    this.showGeneration = 0;
    this.inputRegion = null;
    this.linuxFocusRequest = null;
    this.linuxFocusRetry = null;
    this.displayListening = false;
    this.refit = () => this._refit();
  }

  isRecording() {
    return this.voiceState === "recording";
  }

  isVoiceBusy() {
    return this.voiceState !== "idle";
  }

  // A take reads the selection itself, and a focused window takes the copy and
  // paste keys meant for the app behind it. Merely open, it is in nobody's way.
  blocksSelectionTransforms() {
    const win = this.window;
    return this.voiceState !== "idle" || Boolean(win && !win.isDestroyed() && win.isFocused());
  }

  prewarm() {
    this._ensureWindow();
  }

  // The agent hotkey. The renderer decides what the press means (listen,
  // submit, switch from typing to voice); main captures what the user was
  // working in, before the window can take focus from it.
  handleHotkey() {
    const windowManager = this.windowManager;
    if (windowManager._onboardingActive || windowManager.hotkeyManager.isInListeningMode()) return;
    if (windowManager.hasActivePushSession?.()) return;
    if (windowManager.isDictationActive()) return;
    if (windowManager.annotateWindow?.isOpen?.() || windowManager.annotateWindow?.opening) {
      // Pressing the Voice Assistant hotkey while cropping in assistant-attach
      // mode while actively recording attaches the selection and submits the take.
      if (
        this.isRecording() &&
        windowManager.annotateWindow.isOpen?.() &&
        windowManager.annotateWindow.activeSession?.mode === "assistant-attach"
      ) {
        windowManager.annotateWindow.confirmAssistantAttachAndSubmit?.();
      }
      return;
    }
    const win = this._ensureWindow();
    const external = !(win.isVisible() && win.isFocused());
    let targetPidPromise;
    if (external && !this.isRecording()) {
      targetPidPromise = windowManager.textEditMonitor?.captureTargetPid?.();
      void windowManager.selectionManager?.captureTarget?.({ force: true });
      this._readSlackTitle(targetPidPromise);
    }
    void this._show(() => windowManager._resolveActiveDisplay(targetPidPromise));
    this._send("agent-window-hotkey", { external });
  }

  // Push-to-talk press: capture the active app and selection before the hold
  // threshold passes so a short tap never flashes the window or starts a turn.
  preparePushToTalk() {
    const windowManager = this.windowManager;
    if (windowManager._onboardingActive || windowManager.hotkeyManager.isInListeningMode()) {
      return false;
    }
    if (windowManager.isDictationActive()) return false;
    if (this.isVoiceBusy()) return false;
    if (windowManager.annotateWindow?.isOpen?.() || windowManager.annotateWindow?.opening) {
      return false;
    }
    const win = this._ensureWindow();
    const external = !(win.isVisible() && win.isFocused());
    let targetPidPromise;
    if (external) {
      targetPidPromise = windowManager.textEditMonitor?.captureTargetPid?.();
      void windowManager.selectionManager?.captureTarget?.({ force: true });
      this._readSlackTitle(targetPidPromise);
    }
    this.pendingPushContext = { external, targetPidPromise };
    return true;
  }

  // Hold threshold passed: show the assistant window and start recording
  // explicitly without toggling off.
  startPushToTalk() {
    const windowManager = this.windowManager;
    const prepared = this.pendingPushContext;
    this.pendingPushContext = null;
    if (windowManager._onboardingActive || windowManager.hotkeyManager.isInListeningMode()) {
      this._clearPressSlackTitle();
      return false;
    }
    if (windowManager.isDictationActive() || this.isVoiceBusy()) {
      this._clearPressSlackTitle();
      return false;
    }
    if (windowManager.annotateWindow?.isOpen?.() || windowManager.annotateWindow?.opening) {
      this._clearPressSlackTitle();
      return false;
    }
    const win = this._ensureWindow();
    const external = prepared ? prepared.external : !(win.isVisible() && win.isFocused());
    let targetPidPromise = prepared?.targetPidPromise;
    if (!prepared && external) {
      targetPidPromise = windowManager.textEditMonitor?.captureTargetPid?.();
      void windowManager.selectionManager?.captureTarget?.({ force: true });
      this._readSlackTitle(targetPidPromise);
    }
    void this._show(() => windowManager._resolveActiveDisplay(targetPidPromise));
    this._send("start-voice-agent", { external });
    return true;
  }

  // Hold released after recording began: submit the recorded turn.
  stopPushToTalk() {
    this.pendingPushContext = null;
    const windowManager = this.windowManager;
    if (windowManager.hotkeyManager.isInListeningMode()) return false;
    if (
      this.isRecording() &&
      windowManager.annotateWindow?.isOpen?.() &&
      windowManager.annotateWindow.activeSession?.mode === "assistant-attach" &&
      windowManager.annotateWindow.confirmAssistantAttachAndSubmit?.() === true
    ) {
      return true;
    }
    if (
      this.isRecording() &&
      windowManager.annotateWindow?.opening &&
      windowManager.annotateWindow.activeSession?.mode === "assistant-attach"
    ) {
      windowManager.annotateWindow.dismissAssistantAttach?.();
    }
    if (!this.window || this.window.isDestroyed()) return false;
    if (!this.ready) {
      if (this.pending?.channel === "start-voice-agent") {
        this.pending.resolve?.(false);
        this.pending = null;
        this._clearPressSlackTitle();
        this._hide();
      }
      return true;
    }
    this._send("stop-voice-agent");
    return true;
  }

  // Released before MIN_HOLD_DURATION_MS: discard captured context without
  // showing the overlay or firing an assistant turn.
  cancelPushToTalkPreparation() {
    this.pendingPushContext = null;
    this._clearPressSlackTitle();
    let clearedPendingStart = false;
    if (this.pending?.channel === "start-voice-agent") {
      this.pending.resolve?.(false);
      this.pending = null;
      clearedPendingStart = true;
    }
    if (clearedPendingStart && !this.ready) {
      this._hide();
    }
    if (this.window && !this.window.isDestroyed() && this.ready) {
      this.window.webContents.send("cancel-voice-agent-preparation");
    }
  }

  // Interrupted mid-hold (e.g. macOS Fn+key navigation): cancel only an active
  // or opening voice take without closing open modals or ending calls.
  cancelPushToTalk() {
    this.cancelPushToTalkPreparation();
    if (this.window && !this.window.isDestroyed() && this.ready) {
      this.window.webContents.send("cancel-voice-agent");
    }
  }

  // The tray's and the pill menu's Ask assistant: no app was pressed in, so
  // the window opens where the cursor is.
  open({ layout = "typing" } = {}) {
    const windowManager = this.windowManager;
    if (windowManager._onboardingActive || windowManager.hotkeyManager.isInListeningMode()) return;
    // The typing layout takes the keyboard, and with it a dictation's paste.
    if (
      windowManager.isDictationActive() ||
      windowManager.annotateWindow?.isOpen?.() ||
      windowManager.annotateWindow?.opening
    ) {
      return;
    }
    this._ensureWindow();
    void this._show(async () => this._cursorDisplay());
    this._send("agent-window-open", { layout });
  }

  // A conversational wake-word command, transcribed by the dictation window.
  // `isCurrent` is asked again if the command waits for the renderer to load,
  // since the account it was spoken under may have been replaced meanwhile.
  deliverCommand(command, { isCurrent } = {}) {
    if (this.windowManager._onboardingActive) return false;
    const text = typeof command?.text === "string" ? command.text.trim() : "";
    if (!text) return false;
    const attachment =
      typeof command.attachment?.image === "string" &&
      typeof command.attachment?.mediaType === "string"
        ? {
            image: command.attachment.image,
            mediaType: command.attachment.mediaType,
            ...(typeof command.attachment.screenRoute === "string"
              ? { screenRoute: command.attachment.screenRoute }
              : {}),
            ...(typeof command.attachment.captureId === "string"
              ? { captureId: command.attachment.captureId }
              : {}),
            ...(Number.isInteger(command.attachment.width) && command.attachment.width > 0
              ? { width: command.attachment.width }
              : {}),
            ...(Number.isInteger(command.attachment.height) && command.attachment.height > 0
              ? { height: command.attachment.height }
              : {}),
            ...(command.attachment.annotated === true ? { annotated: true } : {}),
            ...(command.attachment.cropMode === "full" || command.attachment.cropMode === "region"
              ? { cropMode: command.attachment.cropMode }
              : {}),
            ...(command.attachment.manual === true ? { manual: true } : {}),
          }
        : null;
    const selectedText =
      typeof command.selectedContext?.text === "string" ? command.selectedContext.text : "";
    this._ensureWindow();
    // Spoken over the app the dictation captured.
    this._readSlackTitle();
    void this._show(() => this.windowManager._resolveActiveDisplay());
    return this._send(
      "agent-window-command",
      {
        text,
        ...(typeof command.inferenceRoute === "string"
          ? { inferenceRoute: command.inferenceRoute }
          : {}),
        ...(command.workspaceId !== undefined ? { workspaceId: command.workspaceId } : {}),
        attachment,
        selectedContext: selectedText.trim() ? { text: selectedText, source: "external" } : null,
      },
      isCurrent
    );
  }

  // The window goes away without the renderer asking (onboarding took the
  // screen, Alt+F4, Cmd+W): it drops its take and turn, starts a new chat, and hides.
  dismiss() {
    // The control panel also closes on quit, after desktop IPC has been disposed.
    if (!this.window || this.windowManager.isQuitting) return;
    this._send("agent-window-dismiss");
    this._hide();
  }

  markReady(event) {
    if (!isFromWindow(event, this.window)) return;
    this.ready = true;
    const pending = this.pending;
    this.pending = null;
    if (!pending) return;
    if (!pending.isCurrent || pending.isCurrent()) {
      this.window.webContents.send(pending.channel, pending.payload);
      pending.resolve?.(true);
    } else {
      pending.resolve?.(false);
      if (pending.channel === "agent-window-command") this._hide();
    }
  }

  setLayout(event, request) {
    if (!isFromWindow(event, this.window) || !AGENT_LAYOUT_SIZES[request?.layout]) return false;
    const call = request.call === true;
    const standalone = request.layout === "standalone";
    if (standalone && !Number.isFinite(request.contentHeight)) return false;
    const focus = request.focus === true;
    if (request.layout !== this.layout || call !== this.call) {
      void this.dragManager.stopWindowDrag();
    }
    // A card that only changed height must not take the keyboard back from
    // the app the user went to.
    const refocus = request.layout !== this.layout || focus !== this.keyboardFocus;
    this.layout = request.layout;
    this.call = call;
    this.contentHeight =
      standalone ||
      (!call &&
        (request.layout === "pill" || request.layout === "typing") &&
        Number.isFinite(request.contentHeight) &&
        request.contentHeight > 0)
        ? request.contentHeight
        : 0;
    this.wide = request.layout === "pill" && request.wide === true;
    this._applyBounds();
    this._applyClickThrough();
    const annotateActive = Boolean(
      this.windowManager.annotateWindow?.isOpen?.() || this.windowManager.annotateWindow?.opening
    );
    if (refocus && !(focus && annotateActive)) this._setKeyboardFocus(focus);
    return true;
  }

  setPointerOverContent(event, over) {
    if (!isFromWindow(event, this.window)) return;
    this.pointerOverContent = over === true;
    this._applyClickThrough();
  }

  hide(event) {
    if (!isFromWindow(event, this.window)) return false;
    this._hide();
    return true;
  }

  setDragging(event, dragging) {
    if (!isFromWindow(event, this.window)) return;
    if (dragging === false) {
      void this.dragManager.stopWindowDrag();
    } else if (dragging === true && this.window.isVisible()) {
      void this.dragManager.startWindowDrag(this.window);
    }
    this._applyClickThrough();
  }

  // False refuses a recording while dictation owns the microphone.
  setVoiceState(event, state, attempt) {
    if (
      !isFromWindow(event, this.window) ||
      !VOICE_STATES.has(state) ||
      typeof attempt !== "string" ||
      !attempt
    )
      return false;
    if (
      state === "recording" &&
      (this.windowManager.isDictationActive() || this.windowManager.annotateWindow?.isRecording?.())
    ) {
      return false;
    }
    if (state === "recording" && !this.voiceAttempt) this.voiceAttempt = attempt;
    if (this.voiceAttempt !== attempt) return false;
    this._applyVoiceState(state);
    return true;
  }

  _applyVoiceState(state) {
    if (state === "idle") this.voiceAttempt = null;
    if (state === this.voiceState) return;
    const wasRecording = this.isRecording();
    this.voiceState = state;
    this.windowManager.syncUserRecording();
    this.windowManager.onAgentVoiceStateChanged?.(state);
    // The dictation window's own starts (a pill click, its menu) never pass
    // through main's hotkey guard, so it is told when the agent holds the mic.
    const main = this.windowManager.mainWindow;
    if (wasRecording !== this.isRecording() && main && !main.isDestroyed()) {
      const anyAuxRecording =
        this.isRecording() || Boolean(this.windowManager.annotateWindow?.isRecording?.());
      main.webContents.send("agent-recording-changed", anyAuxRecording);
    }
  }

  refreshLocalizedUi() {
    if (this.window && !this.window.isDestroyed()) {
      this.window.setTitle(i18nMain.t("agentWindow.title"));
    }
  }

  _ensureWindow() {
    if (this.window) return this.window;
    const win = new BrowserWindow({
      ...AGENT_WINDOW_CONFIG,
      ...AGENT_LAYOUT_SIZES.pill,
      title: i18nMain.t("agentWindow.title"),
      // A macOS panel stays focusable from creation: making it focusable later
      // needs show(), which activates the app and can slide to another Space.
      focusable: this.platform === "darwin",
    });
    this.window = win;
    this.ready = false;
    win.setContentProtection(true);
    this.windowManager.registerExternalLinkHandlers(win, false);
    win.webContents.on("did-finish-load", () => {
      if (this.window === win) this.refreshLocalizedUi();
    });
    win.webContents.on("context-menu", (_event, params) => {
      if (params?.selectionText?.trim()) {
        Menu.buildFromTemplate([{ role: "copy", label: i18nMain.t("common.copy") }]).popup({
          window: win,
        });
      }
    });
    win.on("close", (event) => {
      if (this.windowManager.isQuitting) return;
      event.preventDefault();
      this.dismiss();
    });
    win.on("closed", () => {
      if (this.window === win) this._forget();
    });
    // A reload (development, or the error screen's Reload) is a new renderer:
    // it starts hidden with no take, and says when it is ready again. Only a
    // committed main-frame navigation counts: an in-page one (a footnote link)
    // keeps the renderer, and so does one will-navigate blocks (a dropped file).
    win.webContents.on("did-navigate", () => {
      if (this.window !== win) return;
      if (this.ready) {
        this._applyVoiceState("idle");
        this._hide();
      }
      this.ready = false;
    });
    win.webContents.on("render-process-gone", (_event, details) => {
      if (this.window !== win || details?.reason === "clean-exit") return;
      debugLogger.warn(
        "Agent window renderer gone; the next press recreates it",
        { reason: details?.reason, exitCode: details?.exitCode },
        "window"
      );
      this._forget();
      if (!win.isDestroyed()) win.destroy();
    });
    if (this.platform === "linux") {
      win.on("focus", () => {
        if (this.window === win) clearTimeout(this.linuxFocusRetry);
      });
      // A click never focuses an override-redirect window; while the user is
      // typing, a click back into the composer has to take focus again.
      win.webContents.on("input-event", (_event, input) => {
        if (
          input.type === "mouseDown" &&
          this.keyboardFocus &&
          !win.isFocused() &&
          !this.linuxFocusRequest
        ) {
          this._focusLinux();
        }
      });
    }
    if (!this.displayListening) {
      this.displayListening = true;
      for (const event of DISPLAY_EVENTS) screen.on(event, this.refit);
    }
    this.windowManager.loadWindowContent(win, false, { agent: "true" }).catch((error) => {
      debugLogger.warn("Failed to load the agent window", { error: error.message }, "window");
      if (this.window !== win) return;
      this._forget();
      if (!win.isDestroyed()) win.destroy();
    });
    return win;
  }

  // The window is gone (crash, failed load): nothing it held may block dictation.
  _forget() {
    this.pressSlackTitle = null;
    this.slackTitle = null;
    this.pendingPushContext = null;
    void this.dragManager.stopWindowDrag();
    this.pointerOverContent = false;
    this.passingClicks = false;
    this.window = null;
    this.ready = false;
    this.pending?.resolve?.(false);
    this.pending = null;
    this.layout = "pill";
    this.wide = false;
    this.call = false;
    this.contentHeight = 0;
    this.keyboardFocus = false;
    this.inputRegion?.stop();
    this.inputRegion = null;
    this.linuxFocusRequest = null;
    clearTimeout(this.linuxFocusRetry);
    this._applyVoiceState("idle");
    this.windowManager.annotateWindow?.dismissAssistantAttach?.();
    this.windowManager.annotateWindow?.clearAttachedCapture?.();
  }

  _send(channel, payload, isCurrent) {
    if (!this.window) return false;
    if (this.ready) {
      this.window.webContents.send(channel, payload);
      return true;
    }
    this.pending?.resolve?.(false);
    return new Promise((resolve) => {
      this.pending = { channel, payload, isCurrent, resolve };
    });
  }

  async _show(resolveDisplay) {
    const win = this.window;
    if (win.isVisible()) {
      win.moveTop?.();
      return;
    }
    // A KDE panel edit raises no display event, so Plasma is asked again on
    // every show, as for the dictation pill; a change re-anchors the window.
    void plasmaWorkAreas.refresh();
    const generation = this.showGeneration;
    const display = await resolveDisplay();
    if (this.window !== win || win.isDestroyed() || generation !== this.showGeneration) return;
    this._place(display);
    WindowPositionUtil.setupAlwaysOnTop(win);
    win.showInactive();
    if (this.platform === "win32") this._restoreWin32Clicks();
    win.moveTop?.();
  }

  // hide() also hides Chromium's child input window, and showInactive() does
  // not bring it back, so this unfocusable window eats every button press
  // until something resizes it (see windowManager's
  // _restoreWin32MainWindowClicks). A take that stays in the pill, such as a
  // selection edit, never resizes it, which left its × dead: nudge the width
  // and put it back. The requested bounds, not getBounds(), so fractional DPI
  // rounding never grows the window.
  _restoreWin32Clicks() {
    const bounds = this._bounds(this._windowDisplay());
    this.window.setBounds({ ...bounds, width: bounds.width + 1 });
    this.window.setBounds(bounds);
  }

  // The title of the Slack window the latest press was over (or a wake word
  // spoken over), read after the target is captured. Only a request the
  // window starts afterwards takes it (requestStarted), so a press that just
  // answers a card or shows a running reply never moves that reply's post.
  _readSlackTitle(targetPidPromise) {
    this.pressSlackTitle = (async () => {
      await targetPidPromise;
      return slackWindowTitle(await this.windowManager.selectionManager?.getTargetAppContext?.());
    })().catch(() => null);
  }

  // The window started a new request: a Slack post that names no destination
  // goes to the conversation the latest press was over, until the next
  // request or a hide.
  requestStarted(event) {
    if (!isFromWindow(event, this.window)) return;
    this.slackTitle = this.pressSlackTitle;
  }

  // Only this window's own requests are spoken over that Slack window; a read
  // still running is waited for.
  async slackWindowTitle(event) {
    if (!isFromWindow(event, this.window)) return null;
    return this.slackTitle;
  }

  _clearPressSlackTitle() {
    this.pressSlackTitle = null;
  }

  _hide() {
    this.pressSlackTitle = null;
    this.slackTitle = null;
    this.pendingPushContext = null;
    const win = this.window;
    if (!win) return;
    void this.dragManager.stopWindowDrag();
    this.showGeneration += 1;
    // Hidden before the keyboard is released: hiding hands focus back by
    // itself, and a release first could raise another window (the dictation
    // pill on Windows) or flash a remap on Linux.
    if (win.isVisible()) win.hide();
    this._setKeyboardFocus(false);
    this.windowManager.annotateWindow?.dismissAssistantAttach?.();
    // Shrunk while hidden, so the next show never paints a stale modal frame.
    this.layout = "pill";
    this.contentHeight = 0;
    this.wide = false;
    this.call = false;
    this.pointerOverContent = false;
    if (this.anchor) this._applyBounds();
    this._applyClickThrough();
  }

  _place(display) {
    this.displayId = display.id;
    const workArea = display.workArea || display.bounds;
    const saved = this.savedAnchors.get(display.id);
    const defaultAnchor = this._defaultAnchor(display);
    this.anchor = saved ? clampAgentAnchor(saved, workArea, defaultAnchor.bottom) : defaultAnchor;
    this._applyBounds();
  }

  _defaultAnchor(display) {
    return computeAgentAnchor({
      workArea: display.workArea || display.bounds,
      dictationBounds: this._centerDockedDictationBounds(display),
      // Windows sends every click in the dictation window to it; elsewhere its
      // transparent area lets clicks through.
      wholeDictationWindowTakesClicks: this.platform === "win32",
    });
  }

  // The dictation pill shares the bottom center only when docked there; the
  // agent pill then sits above it.
  _centerDockedDictationBounds(display) {
    const windowManager = this.windowManager;
    const main = windowManager.mainWindow;
    if (
      windowManager._panelStartPosition !== "center" ||
      !main ||
      main.isDestroyed() ||
      !main.isVisible()
    ) {
      return null;
    }
    const bounds = main.getBounds();
    return screen.getDisplayMatching(bounds).id === display.id ? bounds : null;
  }

  // Displays as the dictation pill sees them: on KDE, each monitor's own work
  // area (plasmaWorkAreas.js).
  _cursorDisplay() {
    return plasmaWorkAreas.resolve(screen.getDisplayNearestPoint(screen.getCursorScreenPoint()));
  }

  // The window's display, or the cursor's when that one is gone.
  _windowDisplay() {
    const display = screen.getAllDisplays().find((candidate) => candidate.id === this.displayId);
    return display ? plasmaWorkAreas.resolve(display) : this._cursorDisplay();
  }

  _applyBounds() {
    const win = this.window;
    if (!win || !this.anchor) return;
    const display = this._windowDisplay();
    const bounds = this._bounds(display);
    if (!sameBounds(win.getBounds(), bounds)) win.setBounds(bounds);
  }

  _bounds(display) {
    return computeAgentWindowBounds({
      anchor: this.anchor,
      layout: this._keepsTranscriptWindow() ? "modal" : this.layout,
      workArea: display.workArea || display.bounds,
      contentHeight: this.contentHeight,
      wide: this.wide,
      call: this._sizedAsCall(),
    });
  }

  // On macOS a call's pill keeps the transcript's window: a transparent window can't
  // resize and draw its new size in the same frame, so Expand and Minimize would blink
  // the pill. The renderer places the pill where the transcript's sits, and clicks pass
  // through the rest (_applyClickThrough): macOS doesn't let them through on its own.
  _keepsTranscriptWindow() {
    return this.platform === "darwin" && this.call && this.layout === "pill";
  }

  // Clicks reach the app behind everywhere but what the window shows, while a call's
  // pill keeps the transcript's window (the renderer reports the pointer).
  _applyClickThrough() {
    const win = this.window;
    if (!win || win.isDestroyed()) return;
    const passing =
      this._keepsTranscriptWindow() && !this.pointerOverContent && !this.dragManager.isDragActive();
    if (passing === this.passingClicks) return;
    this.passingClicks = passing;
    if (passing) win.setIgnoreMouseEvents(true, { forward: true });
    else win.setIgnoreMouseEvents(false);
  }

  // A call layout with a window of its own, lifted so its pill sits where the transcript's does.
  _sizedAsCall() {
    return this.call && !this._keepsTranscriptWindow();
  }

  // Displays changed: re-anchor on the window's display.
  _refit() {
    if (!this.window || this.anchor === null) return;
    this._place(this._windowDisplay());
  }

  // Keyboard mode asks for focus; voice mode hands it back to the app the user
  // was in. macOS never focuses: focus() activates the app (and can slide to
  // another Space), while a click makes the non-activating panel key.
  _setKeyboardFocus(requested, { force = false } = {}) {
    const win = this.window;
    if (!win || this.platform === "darwin") {
      this.keyboardFocus = requested;
      return;
    }
    if (requested) {
      this.keyboardFocus = true;
      // Created unfocusable so it never steals focus; it must be focusable to
      // take keys at all (on Linux it stays override-redirect, so the helper
      // still has to move X focus to it).
      win.setFocusable(true);
      if (this.platform === "win32") {
        win.focus();
      } else {
        clearTimeout(this.linuxFocusRetry);
        if (win.isFocused()) return;
        this._focusLinux();
        // Chromium can miss the focus of a window that has only just become
        // focusable (a card resizing the window in the same moment): once more.
        this.linuxFocusRetry = setTimeout(() => {
          if (this.keyboardFocus && this.window === win && win.isVisible() && !win.isFocused()) {
            this._focusLinux();
          }
        }, LINUX_FOCUS_RETRY_MS);
      }
      return;
    }
    if (!this.keyboardFocus && !force) return;
    this.keyboardFocus = false;
    clearTimeout(this.linuxFocusRetry);
    if (this.platform === "win32") {
      // focus() activated OpenWhispr; blur hands the foreground back. A window
      // that no longer has it (hidden, or the user clicked away) must not
      // blur: that can move the foreground while a press is copying a selection.
      if (win.isFocused()) win.blur();
      win.setFocusable(false);
      return;
    }
    win.setFocusable(false);
    // GNOME hands focus back to the previous app only when the focused
    // override-redirect window unmaps; wait out a focus request still landing.
    const returnFocus = () => {
      if (this.keyboardFocus || this.window !== win || !win.isVisible()) return;
      win.hide();
      win.showInactive();
    };
    if (this.linuxFocusRequest) void this.linuxFocusRequest.then(returnFocus);
    else returnFocus();
  }

  // An override-redirect X11 window takes focus only through the helper.
  _focusLinux() {
    const win = this.window;
    if (this.inputRegion?.window !== win) {
      this.inputRegion?.stop();
      this.inputRegion = { window: win, ...createLinuxWindowInputRegion(win) };
    }
    const request = this.inputRegion.focus().catch(() => {});
    this.linuxFocusRequest = request;
    void request.then(() => {
      if (this.linuxFocusRequest === request) this.linuxFocusRequest = null;
    });
  }
}

module.exports = { AgentWindowManager };
