const EventEmitter = require("events");
const { DesktopAgentClient } = require("./desktopAgentClient");

const DEFAULT_RING_CAPACITY = 8;
const LEAK_LUMA_THRESHOLD = 24;
const MAX_LEAK_RATIO = 0.005;
const BUSY_GRID_COLS = 4;
const BUSY_GRID_ROWS = 4;
const BUSY_TILE_COUNT = BUSY_GRID_COLS * BUSY_GRID_ROWS;
const BUSY_HISTORY_WINDOW = 6;
const BUSY_CHURN_HITS = 4;
const MAX_BUSY_TILES_FOR_SUPPRESSION = 4;

/**
 * Fixed-capacity ring buffer for password-masked JPEG frames.
 */
class FrameRing {
  constructor(capacity = DEFAULT_RING_CAPACITY) {
    this.capacity = Math.max(1, capacity);
    this._frames = [];
  }

  get size() {
    return this._frames.length;
  }

  push(frame) {
    if (this._frames.length >= this.capacity) {
      this._frames.shift();
    }
    this._frames.push(frame);
    return frame;
  }

  latest() {
    return this._frames.length > 0 ? this._frames[this._frames.length - 1] : null;
  }

  getById(frameId) {
    return this._frames.find((f) => f.frameId === frameId) || null;
  }

  all() {
    return [...this._frames];
  }

  clear() {
    this._frames.length = 0;
  }
}

/**
 * Fixed-capacity store for numbered Accessibility / UI Automation element snapshots.
 */
class ElementSnapshotStore {
  constructor(capacity = DEFAULT_RING_CAPACITY) {
    this.capacity = Math.max(1, capacity);
    this._snapshots = [];
  }

  get size() {
    return this._snapshots.length;
  }

  push(snapshot) {
    const map = new Map();
    const elements = Array.isArray(snapshot.elements) ? snapshot.elements : [];
    for (const el of elements) {
      if (el && Number.isInteger(el.id) && el.id > 0) {
        map.set(el.id, el);
      }
    }
    const stored = {
      ...snapshot,
      elements,
      byId: map,
      fingerprint: computeElementsFingerprint(elements),
    };
    if (this._snapshots.length >= this.capacity) {
      this._snapshots.shift();
    }
    this._snapshots.push(stored);
    return stored;
  }

  latest() {
    return this._snapshots.length > 0 ? this._snapshots[this._snapshots.length - 1] : null;
  }

  getById(snapshotId) {
    return this._snapshots.findLast((s) => s.snapshotId === snapshotId) || null;
  }

  clear() {
    this._snapshots.length = 0;
  }
}

function computeElementsFingerprint(elements) {
  if (!Array.isArray(elements) || elements.length === 0) return "empty";
  const parts = [];
  const limit = Math.min(elements.length, 60);
  for (let i = 0; i < limit; i += 1) {
    const el = elements[i];
    parts.push(`${el.id}:${el.role || ""}:${el.name || ""}:${el.enabled !== false ? 1 : 0}`);
  }
  return `${elements.length}|${parts.join(";")}`;
}

function formatElementSummary(snapshot, { maxItems = 75 } = {}) {
  if (!snapshot || !Array.isArray(snapshot.elements) || snapshot.elements.length === 0) {
    return "";
  }
  const lines = [];
  const appHeader = [snapshot.frontmostApp, snapshot.windowTitle].filter(Boolean).join(" — ");
  if (appHeader) {
    lines.push(`Active window: ${appHeader}`);
  }

  const count = Math.min(snapshot.elements.length, maxItems);
  for (let i = 0; i < count; i += 1) {
    const el = snapshot.elements[i];
    const role = el.role || "Control";
    const label = el.name || el.placeholder || el.description || "";
    const rawValue = typeof el.value === "string" ? el.value.trim() : "";
    const valueLimit = /textarea|document/i.test(role) ? 240 : 80;
    const valueTag =
      rawValue && rawValue !== label
        ? ` value="${rawValue.replace(/\s+/g, " ").slice(0, valueLimit)}"`
        : "";
    const disabledTag = el.enabled === false ? " [disabled]" : "";
    const focusTag =
      snapshot.focusedElementId && el.id === snapshot.focusedElementId ? " [focused]" : "";
    const boundsTag = el.bounds
      ? ` @(${Math.round(el.bounds.x)},${Math.round(el.bounds.y)} ${Math.round(el.bounds.width)}x${Math.round(el.bounds.height)})`
      : "";
    const quoted = label ? ` "${label.slice(0, 80)}"` : "";
    lines.push(`#${el.id} [${role}]${quoted}${valueTag}${focusTag}${disabledTag}${boundsTag}`);
  }

  if (snapshot.elements.length > count) {
    lines.push(`... (${snapshot.elements.length - count} additional controls omitted)`);
  }
  return lines.join("\n");
}

function rectContainsSample(rect, sampleX, sampleY) {
  return (
    sampleX >= rect.x &&
    sampleX <= rect.x + rect.width &&
    sampleY >= rect.y &&
    sampleY <= rect.y + rect.height
  );
}

/**
 * Verifies that app-scoped frames contain < 0.5% non-black luma samples (`luma > 24`)
 * outside the scoped application's allowed window rectangles.
 */
class ScopedFrameLeakGuard {
  constructor({ lumaThreshold = LEAK_LUMA_THRESHOLD, maxLeakRatio = MAX_LEAK_RATIO } = {}) {
    this.lumaThreshold = lumaThreshold;
    this.maxLeakRatio = maxLeakRatio;
    this.pinnedProcess = null;
  }

  pinProcess(pid, processStartKey = null) {
    this.pinnedProcess = pid ? { pid, processStartKey } : null;
  }

  reset() {
    this.pinnedProcess = null;
  }

  verifyFrame(frameMsg) {
    if (!frameMsg?.scopedApp) {
      return { ok: true };
    }

    // Verify PID + process creation time continuity to prevent PID-reuse TOCTOU leaks
    if (frameMsg.scopedPid) {
      if (this.pinnedProcess && this.pinnedProcess.pid === frameMsg.scopedPid) {
        if (
          this.pinnedProcess.processStartKey &&
          frameMsg.scopedProcessStart &&
          this.pinnedProcess.processStartKey !== frameMsg.scopedProcessStart
        ) {
          return { ok: false, reason: "scoped_pid_reused" };
        }
      } else if (this.pinnedProcess) {
        return { ok: false, reason: "scoped_pid_changed" };
      } else {
        this.pinProcess(frameMsg.scopedPid, frameMsg.scopedProcessStart || null);
      }
    }

    const grid = frameMsg.lumaGrid;
    const allowedRects = frameMsg.allowedRects;
    if (
      !grid ||
      !Array.isArray(grid.samples) ||
      !(grid.cols > 0) ||
      !(grid.rows > 0) ||
      !Array.isArray(allowedRects)
    ) {
      return { ok: true };
    }

    const frameW = frameMsg.width || 1;
    const frameH = frameMsg.height || 1;
    const totalSamples = grid.cols * grid.rows;
    if (grid.samples.length < totalSamples || totalSamples === 0) {
      return { ok: false, reason: "malformed_luma_grid" };
    }

    let leakedSamples = 0;
    for (let row = 0; row < grid.rows; row += 1) {
      const sampleY = ((row + 0.5) / grid.rows) * frameH;
      for (let col = 0; col < grid.cols; col += 1) {
        const sampleX = ((col + 0.5) / grid.cols) * frameW;
        const insideAllowed = allowedRects.some((r) => rectContainsSample(r, sampleX, sampleY));
        if (!insideAllowed) {
          const luma = grid.samples[row * grid.cols + col];
          if (luma > this.lumaThreshold) {
            leakedSamples += 1;
          }
        }
      }
    }

    const leakRatio = leakedSamples / totalSamples;
    if (leakRatio > this.maxLeakRatio) {
      return {
        ok: false,
        reason: "scoped_frame_pixel_leak",
        leakRatio,
      };
    }

    return { ok: true, leakRatio };
  }
}

/**
 * Suppresses redundant planner wakeups when a localized screen region (1..4 tiles
 * of a 4x4 grid, e.g. a video player or animated spinner) churns repeatedly while
 * the Accessibility / UIA element fingerprint stays unchanged.
 */
class BusyRegionGate {
  constructor() {
    this._history = [];
    this._lastElementFingerprint = null;
  }

  evaluate(changedTiles, elementFingerprint = "empty") {
    const validTiles = Array.isArray(changedTiles)
      ? changedTiles.filter((idx) => Number.isInteger(idx) && idx >= 0 && idx < BUSY_TILE_COUNT)
      : [];

    const elementsChanged =
      this._lastElementFingerprint !== null && elementFingerprint !== this._lastElementFingerprint;
    this._lastElementFingerprint = elementFingerprint;

    this._history.push(new Set(validTiles));
    if (this._history.length > BUSY_HISTORY_WINDOW) {
      this._history.shift();
    }

    if (elementsChanged || validTiles.length === 0 || this._history.length < BUSY_CHURN_HITS) {
      return { suppressed: false, busyTiles: [] };
    }

    const hitCounts = new Array(BUSY_TILE_COUNT).fill(0);
    for (const tileSet of this._history) {
      for (const idx of tileSet) {
        hitCounts[idx] += 1;
      }
    }

    const busyTiles = [];
    for (let idx = 0; idx < BUSY_TILE_COUNT; idx += 1) {
      if (hitCounts[idx] >= BUSY_CHURN_HITS) {
        busyTiles.push(idx);
      }
    }

    const allCurrentAreBusy =
      busyTiles.length >= 1 &&
      busyTiles.length <= MAX_BUSY_TILES_FOR_SUPPRESSION &&
      validTiles.length <= MAX_BUSY_TILES_FOR_SUPPRESSION &&
      validTiles.every((idx) => busyTiles.includes(idx));

    return {
      suppressed: allCurrentAreBusy,
      busyTiles,
    };
  }

  reset() {
    this._history = [];
    this._lastElementFingerprint = null;
  }
}

/**
 * Coordinates continuous & on-demand password-masked screen capture and Accessibility / UIA
 * element snapshots across macOS and Windows via `DesktopAgentClient`.
 */
class DesktopObserver extends EventEmitter {
  constructor({
    client = null,
    platform,
    frameCapacity = DEFAULT_RING_CAPACITY,
    elementCapacity = DEFAULT_RING_CAPACITY,
    now = () => Date.now(),
  } = {}) {
    super();
    this.client = client || new DesktopAgentClient({ platform, now });
    this.frames = new FrameRing(frameCapacity);
    this.elements = new ElementSnapshotStore(elementCapacity);
    this.leakGuard = new ScopedFrameLeakGuard();
    this.busyGate = new BusyRegionGate();
    this.now = now;

    this._scopeRevision = 0;
    this.holdGeneration = 0;
    this.framesHeld = false;
    this.holdReason = null;
    this._config = {
      fps: 2,
      maxEdge: 1280,
      scopedApp: null,
      includeElements: true,
    };

    this._bindClientEvents();
  }

  _bindClientEvents() {
    this._clientListeners = [
      ["elements", (msg) => this._ingestElements(msg)],
      ["frame", (msg) => this._ingestFrame(msg)],
      ["frames_held", (msg) => this._ingestHold(msg)],
      ["user_event", (msg) => this.emit("user_event", msg)],
      ["daemon_error", (msg) => this.emit("error_event", msg)],
      [
        "exit",
        () => {
          // Frame and element IDs restart at one in each native process.
          this._invalidateScope();
          this.emit("helper_exit");
        },
      ],
    ];
    for (const [ev, fn] of this._clientListeners) {
      this.client.on(ev, fn);
    }
  }

  destroy() {
    if (Array.isArray(this._clientListeners)) {
      for (const [ev, fn] of this._clientListeners) {
        this.client.removeListener?.(ev, fn);
      }
      this._clientListeners = [];
    }
    this.removeAllListeners();
  }

  _ingestElements(msg, offscreenScope = null) {
    if (!msg || !Array.isArray(msg.elements) || (msg.scopedApp || null) !== this._config.scopedApp)
      return null;
    const stored = this.elements.push({
      ...(offscreenScope ? { offscreenScope, offscreenWindowId: msg.offscreenWindowId } : {}),
      snapshotId: msg.snapshotId || `e-${this.now()}`,
      capturedAt: typeof msg.capturedAt === "number" ? msg.capturedAt : this.now(),
      frontmostPid: msg.frontmostPid || null,
      frontmostApp: msg.frontmostApp || null,
      frontmostBundleId: msg.frontmostBundleId || null,
      windowTitle: msg.windowTitle || null,
      focusedElementId: msg.focusedElementId || null,
      elements: msg.elements,
    });
    this.emit("elements", stored);
    return stored;
  }

  _ingestHold(msg) {
    this.holdGeneration += 1;
    // AX can recover without a new JPEG. Never reuse a frame from before a hold.
    this.frames.clear();
    this.elements.clear();
    this.framesHeld = true;
    this.holdReason = msg?.reason || "secure_input";
    const payload = {
      holdGeneration: this.holdGeneration,
      reason: this.holdReason,
      at: this.now(),
    };
    this.emit("frames_held", payload);
    return payload;
  }

  _ingestFrame(msg) {
    if (!msg || typeof msg.jpegBase64 !== "string" || !msg.jpegBase64) {
      return null;
    }

    // The old configuration can still have frames in flight when a scope changes.
    if ((msg.scopedApp || null) !== this._config.scopedApp) return null;
    if (msg.maskingAvailable === false || msg.axPermissionGranted === false) {
      this._ingestHold({ reason: "password_check_unavailable" });
      return null;
    }
    const leakCheck = this.leakGuard.verifyFrame(msg);
    if (!leakCheck.ok) {
      this._ingestHold({ reason: leakCheck.reason });
      this.emit("privacy_leak_blocked", leakCheck);
      return null;
    }

    if (Array.isArray(msg.elements)) {
      this._ingestElements({
        scopedApp: msg.scopedApp,
        snapshotId: msg.elementSnapshotId,
        capturedAt: msg.capturedAt,
        frontmostPid: msg.frontmostPid,
        frontmostApp: msg.frontmostApp,
        frontmostBundleId: msg.frontmostBundleId,
        windowTitle: msg.windowTitle,
        focusedElementId: msg.focusedElementId,
        elements: msg.elements,
      });
    }

    if (this.framesHeld) {
      this.framesHeld = false;
      this.holdReason = null;
    }

    const latestElements = msg.elementSnapshotId
      ? this.elements.getById(msg.elementSnapshotId)
      : Array.isArray(msg.elements)
        ? this.elements.latest()
        : null;
    const busyEval = this.busyGate.evaluate(
      msg.changedTiles,
      latestElements?.fingerprint || "empty"
    );

    const storedFrame = this.frames.push({
      frameId: msg.frameId || `f-${this.now()}`,
      capturedAt: typeof msg.capturedAt === "number" ? msg.capturedAt : this.now(),
      width: msg.width || 1280,
      height: msg.height || 800,
      displayId: msg.displayId ?? null,
      monitorBounds: msg.monitorBounds || null,
      scaleFactor: msg.scaleFactor || 1,
      cropRegion: msg.cropRegion || null,
      jpegBase64: msg.jpegBase64,
      maskingAvailable: msg.maskingAvailable === true,
      maskedRects: Array.isArray(msg.maskedRects) ? msg.maskedRects : [],
      scopedApp: msg.scopedApp || null,
      scopedPid: msg.scopedPid || null,
      elementSnapshotId: msg.elementSnapshotId || latestElements?.snapshotId || null,
      holdGeneration: this.holdGeneration,
      changedTiles: Array.isArray(msg.changedTiles) ? msg.changedTiles : [],
      lumaGrid:
        msg.lumaGrid && Array.isArray(msg.lumaGrid.samples)
          ? {
              cols: msg.lumaGrid.cols || 16,
              rows: msg.lumaGrid.rows || 10,
              samples: msg.lumaGrid.samples,
            }
          : null,
      suppressedBusyChurn: busyEval.suppressed,
      busyTiles: busyEval.busyTiles,
    });

    this.emit("frame", storedFrame);
    return storedFrame;
  }

  isAvailable() {
    return this.client.isAvailable();
  }

  isGenerationCurrent(generation) {
    return !this.framesHeld && generation === this.holdGeneration;
  }

  _invalidateScope() {
    this._scopeRevision += 1;
    this.holdGeneration += 1;
    this.frames.clear();
    this.elements.clear();
    this.busyGate.reset();
    this.leakGuard.reset();
  }

  _updateConfig(options) {
    const nextConfig = { ...this._config, ...options };
    if (nextConfig.scopedApp !== this._config.scopedApp) this._invalidateScope();
    this._config = nextConfig;
    return nextConfig;
  }

  async start(options = {}) {
    return this.client.start(this._updateConfig(options));
  }

  async configure(options = {}) {
    return this.client.configure(this._updateConfig(options));
  }

  async stop() {
    this._invalidateScope();
    this.framesHeld = false;
    this.holdReason = null;
    this._config = { ...this._config, scopedApp: null, fps: 0 };
    return this.client.stop();
  }

  /**
   * Returns the latest password-masked frame + UI element snapshot if fresh within `maxAgeMs`,
   * otherwise requests an immediate snapshot from the native daemon.
   */
  async getObservation({ maxAgeMs = 1500, forceFresh = false, scopedApp, mode } = {}) {
    // A running Mac helper can still collect Accessibility elements if only
    // its continuous screen capture failed to start.
    const canUseAccessibility = (reply) =>
      this.client.platform === "macos" &&
      this.client.isRunning &&
      reply.reason === "screen_recording_permission_required" &&
      !reply.held;
    if (scopedApp !== undefined && scopedApp !== this._config.scopedApp) {
      const configuring = this.configure({ scopedApp });
      const revision = this._scopeRevision;
      const configured = await configuring;
      if (!configured.ok && !canUseAccessibility(configured)) return configured;
      if (revision !== this._scopeRevision) return { ok: false, reason: "scope_changed" };
    }

    const revision = this._scopeRevision;
    const generation = this.holdGeneration;
    const stale = () => revision !== this._scopeRevision || generation !== this.holdGeneration;
    const changed = { ok: false, reason: "observation_invalidated" };

    const currentNow = this.now();
    if (!forceFresh && !this.framesHeld) {
      const cachedFrame = this.frames.latest();
      if (cachedFrame && currentNow - cachedFrame.capturedAt <= maxAgeMs) {
        const snap = cachedFrame.elementSnapshotId
          ? this.elements.getById(cachedFrame.elementSnapshotId)
          : null;
        return this._formatObservationResult(cachedFrame, snap);
      }
    }

    if (!this.client.isAvailable()) {
      return { ok: false, reason: "daemon_unavailable" };
    }

    if (!this.client.isRunning) {
      const started = await this.start(scopedApp !== undefined ? { scopedApp } : {});
      if (!started.ok && !canUseAccessibility(started)) return started;
      if (stale()) return changed;
    }

    const snapReply = await this.client.snapshot({
      maxEdge: this._config.maxEdge,
      scopedApp: this._config.scopedApp,
      includeElements: this._config.includeElements,
    });

    if (stale()) return changed;
    if (!snapReply?.ok) {
      if (snapReply?.held) {
        this._ingestHold({ reason: snapReply.reason || "secure_input" });
        return {
          ok: false,
          held: true,
          reason: this.holdReason,
          holdGeneration: this.holdGeneration,
        };
      }
      const screenRecordingRequired = snapReply?.reason === "screen_recording_permission_required";
      const noVisibleWindow =
        snapReply?.reason === "scoped_app_no_visible_windows" &&
        this.client.platform === "macos" &&
        scopedApp;
      const backgroundScope =
        this.client.platform === "macos" &&
        mode === "background" &&
        this._config.includeElements &&
        scopedApp;
      const recoverHidden = noVisibleWindow && backgroundScope;
      // A failed refresh must invalidate stale screenshots even when recovery is disallowed.
      if (noVisibleWindow || screenRecordingRequired) {
        this.frames.clear();
        this.elements.clear();
      }
      if (
        (screenRecordingRequired || recoverHidden) &&
        typeof this.client.collectElements === "function"
      ) {
        if (
          this.framesHeld &&
          !["secure_input", "scoped_app_not_running"].includes(this.holdReason)
        ) {
          return {
            ok: false,
            held: true,
            reason: this.holdReason,
            holdGeneration: this.holdGeneration,
          };
        }
        const options = recoverHidden
          ? { offscreenScope: scopedApp }
          : backgroundScope
            ? { backgroundScope }
            : {};
        const elReply = await this.client.collectElements(options).catch(() => null);
        if (stale()) return changed;
        if (elReply?.held) {
          this._ingestHold({ reason: elReply.reason || "secure_input" });
          return {
            ok: false,
            held: true,
            reason: this.holdReason,
            holdGeneration: this.holdGeneration,
          };
        }
        if (
          elReply?.reason === "scoped_app_ambiguous" ||
          elReply?.reason === "scoped_app_no_visible_windows"
        ) {
          return { ok: false, reason: elReply.reason };
        }
        if (elReply?.ok && Array.isArray(elReply.elements)) {
          const offscreen = recoverHidden || elReply.offscreenScope != null;
          if (offscreen) {
            // Require the native helper's explicit AX-only execution guarantee.
            if (
              !backgroundScope ||
              this.frames.latest() ||
              !Number.isSafeInteger(elReply.offscreenWindowId) ||
              elReply.offscreenWindowId < 1 ||
              !elReply.snapshotId ||
              elReply.offscreenScope !== scopedApp ||
              elReply.scopedApp !== scopedApp ||
              elReply.axPermissionGranted !== true ||
              !Number.isInteger(elReply.scopedPid) ||
              elReply.scopedPid <= 0 ||
              elReply.scopedPid !== elReply.frontmostPid ||
              !elReply.scopedProcessStart
            ) {
              return changed;
            }
            const check = this.leakGuard.verifyFrame(elReply);
            if (!check.ok) {
              this._ingestHold(check);
              return { ok: false, held: true, reason: check.reason };
            }
          }
          const elements = this._ingestElements(elReply, offscreen ? scopedApp : null);
          if (!elements || stale()) return changed;
          this.framesHeld = false;
          this.holdReason = null;
          return {
            ...this._formatObservationResult(null, elements),
            ok: true,
            screenRecordingRequired,
          };
        }
      }
      return { ok: false, reason: snapReply?.reason || "snapshot_failed" };
    }

    // A fresh confirmation requires the native reply's own frame. An older
    // cached frame cannot attest to the focused window after the user clicks.
    const frame = this._ingestFrame(snapReply.frame);
    if (!frame && this.framesHeld) {
      return {
        ok: false,
        held: true,
        reason: this.holdReason,
        holdGeneration: this.holdGeneration,
      };
    }

    const elSnap = frame?.elementSnapshotId ? this.elements.getById(frame.elementSnapshotId) : null;
    return this._formatObservationResult(frame, elSnap);
  }

  _formatObservationResult(frame, elementSnapshot) {
    return {
      ...(elementSnapshot?.offscreenScope
        ? {
            offscreenScope: elementSnapshot.offscreenScope,
            offscreenWindowId: elementSnapshot.offscreenWindowId,
          }
        : {}),
      ok: Boolean(frame),
      held: this.framesHeld,
      holdReason: this.holdReason,
      holdGeneration: this.holdGeneration,
      frame: frame || null,
      elements: elementSnapshot?.elements || [],
      elementSummary: elementSnapshot ? formatElementSummary(elementSnapshot) : "",
      frontmostPid: elementSnapshot?.frontmostPid ?? null,
      frontmostApp: elementSnapshot?.frontmostApp || null,
      frontmostBundleId: elementSnapshot?.frontmostBundleId || null,
      windowTitle: elementSnapshot?.windowTitle || null,
      focusedElementId: elementSnapshot?.focusedElementId || null,
    };
  }
}

module.exports = {
  FrameRing,
  ElementSnapshotStore,
  ScopedFrameLeakGuard,
  BusyRegionGate,
  formatElementSummary,
  computeElementsFingerprint,
  DesktopObserver,
};
