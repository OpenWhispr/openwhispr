const crypto = require("crypto");
const EventEmitter = require("events");
const { describeUiElement, isActionStep, isAnnotationStep } = require("./actionSchema");
const { formatKeyChord, resolveDesktopPlatform } = require("./keys");

const DEFAULT_APPROVAL_TTL_MS = 120_000;
const MIN_APPROVAL_DWELL_MS = 400;
const SYNTHETIC_APPROVAL_COOLDOWN_MS = 400;

function summarizeDesktopStep(step, resolvedElement = null) {
  if (!step || typeof step !== "object") return "";
  const elementDesc = resolvedElement ? describeUiElement(resolvedElement) : "";
  const targetSuffix = elementDesc
    ? ` on ${elementDesc}`
    : typeof step.elementId === "number"
      ? ` on element #${step.elementId}`
      : typeof step.x === "number" && typeof step.y === "number"
        ? ` at (${Math.round(step.x)}, ${Math.round(step.y)})`
        : "";

  switch (step.type) {
    case "click":
      return `${step.button === "right" ? "Right-click" : "Click"}${targetSuffix}`;
    case "doubleClick":
      return `Double-click${targetSuffix}`;
    case "drag":
      return `Drag${targetSuffix}`;
    case "type":
      return `Type "${step.text}"${targetSuffix}${step.submit ? " and submit" : ""}`;
    case "key":
      return `Press ${formatKeyChord(step.key, step.modifiers || [])}`;
    case "scroll":
      return `Scroll (${step.deltaX}, ${step.deltaY})${targetSuffix}`;
    case "open":
      return `Open ${step.target}`;
    case "wait":
      return `Wait ${step.durationMs} ms`;
    default:
      return step.type;
  }
}

const IDENTITY_FIELDS = [
  "role",
  "subrole",
  "name",
  "placeholder",
  "description",
  "nativeId",
  "containerName",
  "layer",
];

function elementIdentity(element) {
  return Object.fromEntries(IDENTITY_FIELDS.map((key) => [key, element[key] || ""]));
}

// Numeric IDs are local to a snapshot. A duplicate label can't distinguish a reordered list.
function matchesUniqueElement(pinned, id, elements) {
  if (!pinned?.role || !elements?.get(id)) return false;
  if (!pinned.name && !pinned.placeholder && !pinned.description && !pinned.nativeId) return false;
  const matches = (el) => IDENTITY_FIELDS.every((key) => (pinned[key] || "") === (el[key] || ""));
  if (!matches(elements.get(id))) return false;
  for (const [otherId, el] of elements) {
    if (otherId !== id && matches(el)) return false;
  }
  return true;
}

function approvalTarget(active) {
  if (!active?.frontmostApp || !active.windowTitle) return null;
  const focusedElementId = active.focusedElementId ?? null;
  const elements = active.elementsById || active.byId;
  const focused = elements?.get(focusedElementId);
  if (focusedElementId && !matchesUniqueElement(focused, focusedElementId, elements)) return null;
  return {
    frontmostApp: active.frontmostApp,
    offscreenScope: active.offscreenScope,
    offscreenWindowId: active.offscreenWindowId,
    frontmostPid: active.frontmostPid ?? null,
    frontmostBundleId: active.frontmostBundleId ?? null,
    windowTitle: active.windowTitle,
    focusedElementId,
    focused: focused ? elementIdentity(focused) : null,
  };
}

function approvalTargetMatches(target, current, step) {
  if (
    !target ||
    !current ||
    target.frontmostApp !== current.frontmostApp ||
    target.offscreenScope !== current.offscreenScope ||
    target.offscreenWindowId !== current.offscreenWindowId ||
    target.frontmostPid !== (current.frontmostPid ?? null) ||
    target.frontmostBundleId !== (current.frontmostBundleId ?? null) ||
    target.windowTitle !== current.windowTitle ||
    target.focusedElementId !== (current.focusedElementId ?? null)
  )
    return false;
  if (!target.focused) return step.type !== "key" && (step.type !== "type" || !!step.elementId);
  const elements = current.byId || new Map(current.elements?.map((el) => [el.id, el]));
  return matchesUniqueElement(target.focused, target.focusedElementId, elements);
}

/**
 * Shared main-process desktop step executor across macOS and Windows.
 * Coordinates `DesktopObserver`, `DesktopAppLauncher`, `KillswitchMonitor`,
 * human takeover interruption, and synthetic-input timestamping.
 */
class DesktopExecutor extends EventEmitter {
  constructor({
    observer,
    launcher,
    killswitch = null,
    platform,
    canStreamScreen = () => true,
    now = () => Date.now(),
  } = {}) {
    super();
    this.observer = observer;
    this.launcher = launcher;
    this.killswitch = killswitch;
    this.platform = resolveDesktopPlatform(platform);
    this.now = now;

    this.canStreamScreen = canStreamScreen;
    this._execution = new AbortController();
    this.lastSyntheticInputAt = 0;
    this.humanTakeoverActive = false;
    this._activeWaits = new Set();
    this._onDaemonUserEvent = (msg) => this._handleDaemonUserEvent(msg);
    this._onKillswitchTriggered = () => {
      this.abortActiveExecution("emergency_stop").catch(() => {});
    };

    this._bindEvents();
  }

  _bindEvents() {
    if (this.observer?.client) {
      this.observer.client.on("user_event", this._onDaemonUserEvent);
    }
    if (this.killswitch) {
      this.killswitch.on("triggered", this._onKillswitchTriggered);
    }
  }

  destroy() {
    this._cancelActiveWaits("destroyed");
    if (this.observer?.client && typeof this.observer.client.removeListener === "function") {
      this.observer.client.removeListener("user_event", this._onDaemonUserEvent);
    }
    if (this.killswitch && typeof this.killswitch.removeListener === "function") {
      this.killswitch.removeListener("triggered", this._onKillswitchTriggered);
    }
  }

  _handleDaemonUserEvent(msg) {
    if (!msg || typeof msg !== "object") return;
    if (msg.kind === "escape_down") {
      this.killswitch?.onEscape(this.now(), { source: "native_daemon" });
      return;
    }
    if (msg.kind === "human_takeover") {
      this.humanTakeoverActive = true;
      this._cancelActiveWaits("human_takeover");
      const payload = {
        detail: msg.detail || "user_input",
        at: this.now(),
      };
      this.emit("human_takeover", payload);
    }
  }

  clearHumanTakeover() {
    this.humanTakeoverActive = false;
  }

  _cancelActiveWaits(reason) {
    for (const waiter of this._activeWaits) {
      clearTimeout(waiter.timer);
      waiter.resolve({ ok: false, reason });
    }
    this._activeWaits.clear();
  }

  async abortActiveExecution(reason = "aborted") {
    this._execution.abort();
    this._execution = new AbortController();
    this._cancelActiveWaits(reason);
    if (this.observer?.client?.isRunning) {
      return this.observer.client.abortExecution(reason);
    }
    return { ok: true };
  }

  _resolvePointOrElement(pointOrStep, requireEnabled = false, pinnedElement = null) {
    if (!pointOrStep || typeof pointOrStep !== "object") {
      return { ok: true, element: null };
    }
    if (typeof pointOrStep.elementId === "number") {
      const elements = this.observer?.elements?.latest()?.byId;
      const found = elements?.get(pointOrStep.elementId);
      if (found) {
        if (
          pinnedElement &&
          !matchesUniqueElement(pinnedElement, pointOrStep.elementId, elements)
        ) {
          return {
            ok: false,
            reason: "element_identity_changed",
            elementId: pointOrStep.elementId,
          };
        }
        if (requireEnabled && found.enabled === false) {
          return {
            ok: false,
            reason: "element_disabled",
            elementId: pointOrStep.elementId,
          };
        }
        return { ok: true, element: found };
      }
      return {
        ok: false,
        reason: "element_not_found",
        elementId: pointOrStep.elementId,
      };
    }
    return { ok: true, element: null };
  }

  async executeStep(
    step,
    {
      mode = "control",
      platform = this.platform,
      scopedApp = null,
      holdGeneration = null,
      viewport = null,
      pinnedResolvedElement = null,
      pinnedResolvedFrom = null,
      pinnedResolvedTo = null,
    } = {}
  ) {
    if (!step || typeof step !== "object") {
      return { ok: false, reason: "invalid_step" };
    }

    if (this.killswitch?.stopped) {
      return { ok: false, reason: "killswitch_active" };
    }
    const startKillswitchGen = this.killswitch?.generation ?? 0;

    if (mode === "guide") {
      if (isActionStep(step)) {
        return { ok: false, reason: "guide_mode_refuses_actions" };
      }
      if (isAnnotationStep(step)) {
        return { ok: true, mode: "guide", annotation: step };
      }
      return { ok: false, reason: "unsupported_step" };
    }

    if (
      this.humanTakeoverActive &&
      (mode === "control" || mode === "assist") &&
      !isAnnotationStep(step)
    ) {
      return { ok: false, reason: "human_takeover" };
    }

    if (
      holdGeneration !== null &&
      holdGeneration !== undefined &&
      this.observer &&
      !this.observer.isGenerationCurrent(holdGeneration)
    ) {
      return { ok: false, reason: "password_hold_generation_changed" };
    }

    if (this.observer?.framesHeld && step.type !== "wait" && step.type !== "open") {
      return {
        ok: false,
        held: true,
        reason: this.observer.holdReason || "secure_input",
      };
    }

    const resolvedPlatform = resolveDesktopPlatform(platform);

    if (step.type === "open") {
      if (!this.launcher) {
        return { ok: false, reason: "launcher_unavailable" };
      }
      return this.launcher.openTarget(step.target, {
        signal: this._execution.signal,
        mode,
        platform: resolvedPlatform,
        scopedApp,
      });
    }

    if (step.type === "wait") {
      if (mode === "preview") {
        return { ok: true, preview: true, durationMs: step.durationMs };
      }
      return new Promise((resolve) => {
        const waiter = {
          timer: null,
          resolve: (res) => {
            this._activeWaits.delete(waiter);
            resolve(res);
          },
        };
        waiter.timer = setTimeout(() => {
          waiter.resolve({ ok: true, durationMs: step.durationMs });
        }, step.durationMs);
        waiter.timer.unref?.();
        this._activeWaits.add(waiter);
      });
    }

    if (isAnnotationStep(step)) {
      return { ok: true, annotation: step };
    }

    if (mode !== "preview") {
      if (!this.observer?.client?.isAvailable())
        return { ok: false, reason: "executor_unavailable" };
      if (!this.observer.client.isRunning) {
        const { signal } = this._execution;
        const started = await this.observer.start({
          scopedApp,
          ...(!this.canStreamScreen() ? { fps: 0, includeElements: false } : {}),
        });
        if (!started?.ok) return { ok: false, reason: started?.reason || "daemon_start_failed" };
        if (
          this.killswitch?.stopped ||
          (this.killswitch && this.killswitch.generation !== startKillswitchGen)
        ) {
          return { ok: false, reason: "killswitch_active" };
        }
        if (signal.aborted || this.humanTakeoverActive) {
          return { ok: false, reason: "aborted" };
        }
        if (
          this.observer.framesHeld ||
          (holdGeneration != null && !this.observer.isGenerationCurrent(holdGeneration))
        ) {
          return { ok: false, reason: "password_hold_generation_changed" };
        }
      }
    }

    const requireEnabled =
      step.type === "click" ||
      step.type === "doubleClick" ||
      step.type === "type" ||
      step.type === "drag";

    let resolvedElement = null;
    let resolvedFrom = null;
    let resolvedTo = null;

    if (step.type === "drag") {
      const fromCheck = this._resolvePointOrElement(step.from, true, pinnedResolvedFrom);
      if (!fromCheck.ok) return fromCheck;
      const toCheck = this._resolvePointOrElement(step.to, false, pinnedResolvedTo);
      if (!toCheck.ok) return toCheck;
      resolvedFrom = fromCheck.element;
      resolvedTo = toCheck.element;
    } else {
      const targetCheck = this._resolvePointOrElement(step, requireEnabled, pinnedResolvedElement);
      if (!targetCheck.ok) return targetCheck;
      resolvedElement = targetCheck.element;
    }

    if (mode === "preview") {
      return {
        ok: true,
        preview: true,
        step,
        resolvedElement,
        resolvedFrom,
        resolvedTo,
      };
    }

    const latestFrame = this.observer.frames.latest();
    const latestElements = this.observer.elements?.latest?.();
    const frameWidth = viewport?.width || latestFrame?.width || 1280;
    const frameHeight = viewport?.height || latestFrame?.height || 800;
    const displayId = viewport?.displayId ?? (viewport ? null : (latestFrame?.displayId ?? null));
    const monitorBounds =
      viewport?.monitorBounds ?? (viewport ? null : (latestFrame?.monitorBounds ?? null));

    this.lastSyntheticInputAt = this.now();
    const reply = await this.observer.client.executeStep({
      mode,
      ...(latestElements?.offscreenScope ? { offscreenSnapshotId: latestElements.snapshotId } : {}),
      step,
      frameWidth,
      frameHeight,
      ...(displayId !== null && displayId !== undefined ? { displayId } : {}),
      ...(monitorBounds ? { monitorBounds } : {}),
      scopedApp: scopedApp || null,
      resolvedElement,
      resolvedFrom,
      resolvedTo,
    });
    this.lastSyntheticInputAt = this.now();
    return reply || { ok: false, reason: "empty_daemon_reply" };
  }
}

/**
 * Main-process single-use approval ledger for high-risk desktop actions.
 * Rejects untrusted DOM events, sub-400ms clickjacking dwells, approvals arriving
 * within 400ms of synthetic input injection, expired tokens, and password-hold shifts.
 */
class DesktopApprovalLedger {
  constructor({
    executor,
    observer = null,
    killswitch = null,
    ttlMs = DEFAULT_APPROVAL_TTL_MS,
    minDwellMs = MIN_APPROVAL_DWELL_MS,
    syntheticCooldownMs = SYNTHETIC_APPROVAL_COOLDOWN_MS,
    onExpired = null,
    onCleared = null,
    now = () => Date.now(),
  } = {}) {
    this.executor = executor;
    this.observer = observer || executor?.observer || null;
    this.killswitch = killswitch || executor?.killswitch || null;
    this.ttlMs = ttlMs;
    this.minDwellMs = minDwellMs;
    this.syntheticCooldownMs = syntheticCooldownMs;
    this.onCleared = onCleared;
    this.onExpired = typeof onExpired === "function" ? onExpired : null;
    this.now = now;
    this._pending = new Map();
    this._waiters = new Map();
    this._resolutions = new Map();
    this._confirming = new Set();
  }

  get size() {
    return this._pending.size;
  }

  _notifyResolution(approvalId, resolution) {
    const set = this._waiters.get(approvalId);
    if (!set) {
      // A card can be resolved while the original IPC call is still returning.
      // Retain only the outcome for late subscribers, never step or screen data.
      const { status, reason, ok, preview, textInserted } = resolution;
      this._resolutions.set(approvalId, { approvalId, status, reason, ok, preview, textInserted });
      if (this._resolutions.size > 32)
        this._resolutions.delete(this._resolutions.keys().next().value);
      return;
    }
    this._waiters.delete(approvalId);
    for (const resolve of set) {
      resolve(resolution);
    }
  }

  _deleteEntry(approvalId) {
    const entry = this._pending.get(approvalId);
    if (!entry) return null;
    if (entry.expiryTimer) {
      clearTimeout(entry.expiryTimer);
      entry.expiryTimer = null;
    }
    this._pending.delete(approvalId);
    return entry;
  }

  _pruneExpired(currentNow) {
    for (const [id, entry] of this._pending.entries()) {
      if (currentNow >= entry.expiresAt) {
        this._deleteEntry(id);
        const expiredPayload = { approvalId: id, status: "failed", reason: "approval_expired" };
        this._notifyResolution(id, { ...expiredPayload, ok: false });
        this.onExpired?.(expiredPayload);
      }
    }
  }

  createPending({
    step,
    verdict,
    mode = "control",
    platform,
    scopedApp = null,
    holdGeneration = null,
    viewport = null,
    resolvedElement = null,
    resolvedFrom = null,
    resolvedTo = null,
    appName = null,
    observation = this.observer?.elements?.latest(),
  }) {
    const currentNow = this.now();
    this._pruneExpired(currentNow);

    const approvalId = crypto.randomUUID();
    const effectiveHoldGen =
      holdGeneration !== null && holdGeneration !== undefined
        ? holdGeneration
        : (this.observer?.holdGeneration ?? 0);

    const summary = summarizeDesktopStep(step, resolvedElement);
    const record = {
      target: step.type === "open" ? null : approvalTarget(observation),
      approvalId,
      step,
      verdict,
      mode,
      platform,
      scopedApp,
      holdGeneration: effectiveHoldGen,
      viewport,
      resolvedElement,
      resolvedFrom,
      resolvedTo,
      appName: appName || scopedApp || this.observer?.elements?.latest()?.frontmostApp || null,
      summary,
      createdAt: currentNow,
      expiresAt: currentNow + this.ttlMs,
      expiryTimer: null,
    };

    record.expiryTimer = setTimeout(
      () => {
        if (!this._pending.has(approvalId)) return;
        this._deleteEntry(approvalId);
        const expiredPayload = { approvalId, status: "failed", reason: "approval_expired" };
        this._notifyResolution(approvalId, { ...expiredPayload, ok: false });
        this.onExpired?.(expiredPayload);
      },
      Math.max(1, this.ttlMs)
    );
    record.expiryTimer.unref?.();

    this._pending.set(approvalId, record);

    return {
      approvalId,
      step,
      verdict,
      mode,
      appName: record.appName,
      summary,
      createdAt: record.createdAt,
      expiresAt: record.expiresAt,
    };
  }

  waitForResolution(approvalId, { timeoutMs = this.ttlMs + 1000, signal = null } = {}) {
    if (typeof approvalId !== "string" || !approvalId) {
      return Promise.resolve({
        approvalId: "",
        status: "failed",
        ok: false,
        reason: "invalid_approval_id",
      });
    }
    const currentNow = this.now();
    this._pruneExpired(currentNow);
    if (this._resolutions.has(approvalId)) {
      const outcome = this._resolutions.get(approvalId);
      this._resolutions.delete(approvalId);
      return Promise.resolve(outcome);
    }
    if (!this._pending.has(approvalId) && !this._confirming.has(approvalId)) {
      return Promise.resolve({
        approvalId,
        status: "failed",
        ok: false,
        reason: "approval_not_found",
      });
    }
    if (signal?.aborted) {
      return Promise.resolve({
        approvalId,
        status: "cancelled",
        ok: false,
        reason: "aborted",
      });
    }

    return new Promise((resolve) => {
      let settled = false;
      let timer = null;
      const onAbort = () =>
        finish({ approvalId, status: "cancelled", ok: false, reason: "aborted" });
      const waiter = (res) => finish(res);

      const finish = (res) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        if (signal) signal.removeEventListener("abort", onAbort);
        const set = this._waiters.get(approvalId);
        if (set) {
          set.delete(waiter);
          if (set.size === 0) this._waiters.delete(approvalId);
        }
        resolve(res);
      };

      let set = this._waiters.get(approvalId);
      if (!set) {
        set = new Set();
        this._waiters.set(approvalId, set);
      }
      set.add(waiter);

      if (typeof timeoutMs === "number" && timeoutMs > 0) {
        timer = setTimeout(
          () =>
            finish({ approvalId, status: "failed", ok: false, reason: "approval_wait_timeout" }),
          timeoutMs
        );
        timer.unref?.();
      }
      if (signal) {
        signal.addEventListener("abort", onAbort, { once: true });
      }
    });
  }

  async confirm(approvalId, gesture = {}) {
    if (typeof approvalId !== "string" || !approvalId) {
      return { ok: false, reason: "invalid_approval_id" };
    }

    const currentNow = this.now();
    const record = this._pending.get(approvalId);
    if (!record) {
      return { ok: false, reason: "approval_not_found" };
    }

    if (currentNow >= record.expiresAt) {
      this._deleteEntry(approvalId);
      this._notifyResolution(approvalId, {
        approvalId,
        status: "failed",
        ok: false,
        reason: "approval_expired",
      });
      return { ok: false, reason: "approval_expired" };
    }

    if (gesture?.isTrusted !== true) {
      return { ok: false, reason: "untrusted_gesture_rejected" };
    }

    if (currentNow - record.createdAt < this.minDwellMs) {
      return { ok: false, reason: "approval_dwell_too_short" };
    }

    const lastSynthetic = this.executor?.lastSyntheticInputAt || 0;
    if (lastSynthetic > 0 && currentNow - lastSynthetic < this.syntheticCooldownMs) {
      return { ok: false, reason: "synthetic_input_cooldown" };
    }

    if (this.killswitch?.stopped) {
      this._deleteEntry(approvalId);
      this._notifyResolution(approvalId, {
        approvalId,
        status: "failed",
        ok: false,
        reason: "killswitch_active",
      });
      return { ok: false, reason: "killswitch_active" };
    }

    if (this.observer && !this.observer.isGenerationCurrent(record.holdGeneration)) {
      this._deleteEntry(approvalId);
      this._notifyResolution(approvalId, {
        approvalId,
        status: "failed",
        ok: false,
        reason: "password_hold_generation_changed",
      });
      return { ok: false, reason: "password_hold_generation_changed" };
    }

    // Consume before the asynchronous refresh. Stop, cancellation and mode changes
    // can revoke this confirmation while the helper is answering.
    this._deleteEntry(approvalId);
    this._confirming.add(approvalId);
    this.executor?.clearHumanTakeover?.();
    if (record.step.type !== "open" && record.mode !== "preview") {
      const fresh =
        record.target && this.executor.canStreamScreen?.() !== false
          ? await this.observer
              .getObservation?.({
                forceFresh: true,
                scopedApp: record.scopedApp,
                mode: record.target.offscreenScope ? record.mode : undefined,
              })
              .catch(() => null)
          : null;
      if (!this._confirming.has(approvalId)) return { ok: false, reason: "aborted" };
      if (
        !fresh?.ok ||
        fresh.held ||
        this.executor.canStreamScreen?.() === false ||
        this.now() >= record.expiresAt ||
        !approvalTargetMatches(record.target, fresh, record.step) ||
        !approvalTargetMatches(record.target, this.observer.elements.latest(), record.step)
      ) {
        this._confirming.delete(approvalId);
        const reason =
          this.now() >= record.expiresAt ? "approval_expired" : "active_window_changed";
        this._notifyResolution(approvalId, { approvalId, status: "failed", ok: false, reason });
        return { ok: false, reason };
      }
    }

    const execResult = await this.executor
      .executeStep(record.step, {
        mode: record.mode,
        platform: record.platform,
        scopedApp: record.scopedApp,
        holdGeneration: record.holdGeneration,
        viewport: record.viewport,
        pinnedResolvedElement: record.resolvedElement,
        pinnedResolvedFrom: record.resolvedFrom,
        pinnedResolvedTo: record.resolvedTo,
      })
      .catch(() => ({ ok: false, reason: "execution_failed" }));

    if (!this._confirming.delete(approvalId)) return { ok: false, reason: "aborted" };
    const preview = record.mode === "preview" || Boolean(execResult.preview);
    this._notifyResolution(approvalId, {
      approvalId,
      status: execResult.ok ? "approved" : "failed",
      ok: Boolean(execResult.ok),
      reason: execResult.reason || null,
      preview,
      textInserted: execResult.textInserted,
      result: execResult,
    });

    return {
      ...execResult,
      ...(preview ? { preview } : {}),
      approvalId,
      approved: true,
    };
  }

  cancel(approvalId) {
    const existed = Boolean(this._deleteEntry(approvalId)) || this._confirming.delete(approvalId);
    if (existed) {
      this._notifyResolution(approvalId, {
        approvalId,
        status: "cancelled",
        ok: false,
        reason: "approval_cancelled",
      });
    }
    return { ok: true, cancelled: existed, approvalId };
  }

  clearAll(reason = "cleared") {
    this._resolutions.clear();
    for (const id of [...this._pending.keys(), ...this._confirming]) {
      this._confirming.delete(id);
      this._deleteEntry(id);
      this.onCleared?.({ approvalId: id, status: "cancelled", reason });
      this._notifyResolution(id, {
        approvalId: id,
        status: "cancelled",
        ok: false,
        reason,
      });
    }
  }
}

module.exports = {
  MIN_APPROVAL_DWELL_MS,
  SYNTHETIC_APPROVAL_COOLDOWN_MS,
  summarizeDesktopStep,
  elementIdentity,
  matchesUniqueElement,
  DesktopExecutor,
  DesktopApprovalLedger,
};
