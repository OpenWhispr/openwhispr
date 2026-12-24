const { normalizeKeyName, normalizeModifiers } = require("./keys");

const ACTION_TYPES = new Set([
  "click",
  "doubleClick",
  "drag",
  "type",
  "key",
  "scroll",
  "open",
  "wait",
]);

const ANNOTATION_TYPES = new Set(["ring", "box", "arrow", "callout", "clearAnnotations"]);

const INTERACTIVE_ELEMENT_ACTIONS = new Set(["click", "doubleClick", "drag", "type"]);
const MOUSE_BUTTONS = new Set(["left", "right", "middle"]);
const KEY_PHASES = new Set(["tap", "down", "up"]);
const NORMALIZED_GRID_MAX = 1000;
const MAX_WAIT_MS = 10000;
const MAX_TEXT_LENGTH = 2000;
const MAX_LABEL_LENGTH = 160;
const MAX_ACTIVE_ANNOTATIONS = 24;

const CREDENTIAL_PROMPT_PATTERN =
  /\b(?:enter|type|input|paste|provide|confirm|verify)\b[^.!\n]{0,40}\b(?:password|passcode|passphrase|pin|cvv|ssn|seed\s+phrase|recovery\s+phrase|private\s+key|secret\s+key|api\s+key|2fa|otp|verification\s+code)\b/i;

const URL_IN_TEXT_PATTERN = /\b(?:https?:\/\/|mailto:|www\.)\S+/gi;

function isFiniteNumber(value) {
  return typeof value === "number" && Number.isFinite(value);
}

function isPositiveInteger(value) {
  return Number.isInteger(value) && value > 0;
}

function lookupElement(elements, elementId) {
  if (!elements) return undefined;
  if (typeof elements.get === "function") return elements.get(elementId);
  if (typeof elements === "object") return elements[elementId];
  return undefined;
}

function normalizeOptionalBoolean(value) {
  if (value === undefined) return undefined;
  if (typeof value === "boolean") return value;
  if (value === "true") return true;
  if (value === "false") return false;
  return null;
}

function validateElementTarget(elementId, elements, requireEnabled) {
  if (!isPositiveInteger(elementId)) {
    return "elementId must be a positive integer ID from observe (call desktop_action with action='observe' first)";
  }
  if (!elements) return null;
  const found = lookupElement(elements, elementId);
  if (!found) {
    return `UI element #${elementId} is not present in the current snapshot`;
  }
  if (requireEnabled && found.enabled === false) {
    return `UI element #${elementId} is disabled`;
  }
  return null;
}

function validateCoordinates(x, y, unit) {
  if (!isFiniteNumber(x) || !isFiniteNumber(y)) {
    return "x and y must be finite numbers";
  }
  if (unit === "normalized") {
    if (x < 0 || x > NORMALIZED_GRID_MAX || y < 0 || y > NORMALIZED_GRID_MAX) {
      return `Normalized coordinates must be within 0..${NORMALIZED_GRID_MAX}`;
    }
  } else if (x < 0 || y < 0) {
    return "Frame coordinates must be non-negative";
  }
  return null;
}

function validatePointOrElement(obj, { elements, unit, requireEnabled }) {
  if (!obj || typeof obj !== "object") {
    return { error: "Target point must be an object" };
  }
  const hasElement = obj.elementId !== undefined && obj.elementId !== null;
  const hasCoords = obj.x !== undefined || obj.y !== undefined;

  if (hasElement && hasCoords) {
    return { error: "Specify either elementId or (x, y), not both" };
  }
  if (hasElement) {
    const err = validateElementTarget(obj.elementId, elements, requireEnabled);
    if (err) return { error: err };
    return { target: { elementId: obj.elementId } };
  }
  if (hasCoords) {
    const err = validateCoordinates(obj.x, obj.y, unit);
    if (err) return { error: err };
    return { target: { x: obj.x, y: obj.y } };
  }
  return { error: "Target requires either elementId or (x, y) coordinates" };
}

function containsCredentialPrompt(text) {
  if (typeof text !== "string" || !text) return false;
  return CREDENTIAL_PROMPT_PATTERN.test(text);
}

function sanitizeOverlayText(rawText, maxLength = MAX_LABEL_LENGTH) {
  if (typeof rawText !== "string") return "";
  const withoutLinks = rawText.replace(URL_IN_TEXT_PATTERN, "").replace(/\s+/g, " ").trim();
  return withoutLinks.slice(0, maxLength);
}

function normalizeHexColor(color) {
  if (typeof color !== "string") return undefined;
  const trimmed = color.trim();
  if (/^#[0-9a-fA-F]{6}$/.test(trimmed)) {
    return trimmed.toLowerCase();
  }
  if (/^#[0-9a-fA-F]{8}$/.test(trimmed)) {
    const rgb = trimmed.slice(1, 7).toLowerCase();
    const alpha = Math.max(0x40, Number.parseInt(trimmed.slice(7, 9), 16));
    return `#${rgb}${alpha.toString(16).padStart(2, "0")}`;
  }
  return null;
}

function scaleCoord(value, dimension, unit) {
  if (unit !== "normalized") return Math.round(value);
  if (!isFiniteNumber(dimension) || dimension <= 0) return value;
  const clamped = Math.max(0, Math.min(NORMALIZED_GRID_MAX, value));
  return Math.min(Math.max(0, Math.round((clamped / NORMALIZED_GRID_MAX) * dimension)), dimension);
}

function projectStepToFrame(step, { width, height, unit = "frame" } = {}) {
  if (unit !== "normalized" || !isFiniteNumber(width) || !isFiniteNumber(height)) {
    return step;
  }

  switch (step.type) {
    case "click":
    case "doubleClick":
    case "scroll":
    case "callout":
      if (step.x !== undefined && step.y !== undefined) {
        return {
          ...step,
          x: scaleCoord(step.x, width, unit),
          y: scaleCoord(step.y, height, unit),
        };
      }
      return step;

    case "ring": {
      const next = { ...step };
      if (step.x !== undefined && step.y !== undefined) {
        next.x = scaleCoord(step.x, width, unit);
        next.y = scaleCoord(step.y, height, unit);
      }
      if (step.radius !== undefined) {
        next.radius = Math.max(8, scaleCoord(step.radius, Math.min(width, height), unit));
      }
      return next;
    }

    case "box":
      if (step.rect) {
        return {
          ...step,
          rect: {
            x: scaleCoord(step.rect.x, width, unit),
            y: scaleCoord(step.rect.y, height, unit),
            width: Math.max(4, scaleCoord(step.rect.width, width, unit)),
            height: Math.max(4, scaleCoord(step.rect.height, height, unit)),
          },
        };
      }
      return step;

    case "drag":
    case "arrow": {
      const projectPoint = (pt) =>
        pt.elementId !== undefined
          ? pt
          : { x: scaleCoord(pt.x, width, unit), y: scaleCoord(pt.y, height, unit) };
      return {
        ...step,
        from: projectPoint(step.from),
        to: projectPoint(step.to),
      };
    }

    default:
      return step;
  }
}

/**
 * Validates and normalizes a single JSON step object or JSON string into a DesktopStep.
 */
function parseDesktopStep(input, options = {}) {
  const {
    index = 0,
    unit = "frame",
    width = null,
    height = null,
    elements = null,
    platform,
  } = options;

  let rawString = typeof input === "string" ? input.trim() : "";
  let payload = input;

  if (typeof input === "string") {
    if (!rawString) return null;
    try {
      payload = JSON.parse(rawString);
    } catch {
      return { ok: false, error: "Invalid JSON step", raw: rawString, index };
    }
  } else {
    try {
      rawString = JSON.stringify(input);
    } catch {
      rawString = String(input);
    }
  }

  if (!payload || typeof payload !== "object" || Array.isArray(payload)) {
    return { ok: false, error: "Step must be a JSON object", raw: rawString, index };
  }

  const { type } = payload;
  if (typeof type !== "string" || (!ACTION_TYPES.has(type) && !ANNOTATION_TYPES.has(type))) {
    return { ok: false, error: `Unsupported step type "${String(type)}"`, raw: rawString, index };
  }

  const fail = (error) => ({ ok: false, error, raw: rawString, index });
  const requireEnabled = INTERACTIVE_ELEMENT_ACTIONS.has(type);

  let step;

  switch (type) {
    case "click":
    case "doubleClick": {
      const targetRes = validatePointOrElement(payload, { elements, unit, requireEnabled });
      if (targetRes.error) return fail(targetRes.error);
      const button = payload.button ?? "left";
      if (!MOUSE_BUTTONS.has(button) || (type === "doubleClick" && button === "middle")) {
        return fail(`Invalid mouse button "${String(button)}"`);
      }
      let modifiers;
      if (type === "click" && payload.modifiers !== undefined) {
        modifiers = normalizeModifiers(payload.modifiers);
        if (!modifiers) return fail("Invalid click modifiers");
      }
      step = {
        type,
        ...targetRes.target,
        ...(button !== "left" ? { button } : {}),
        ...(modifiers && modifiers.length > 0 ? { modifiers } : {}),
      };
      break;
    }

    case "drag": {
      const fromRes = validatePointOrElement(payload.from, { elements, unit, requireEnabled });
      if (fromRes.error) return fail(`drag.from: ${fromRes.error}`);
      const toRes = validatePointOrElement(payload.to, {
        elements,
        unit,
        requireEnabled: false,
      });
      if (toRes.error) return fail(`drag.to: ${toRes.error}`);
      const button = payload.button ?? "left";
      if (!MOUSE_BUTTONS.has(button)) {
        return fail(`Invalid drag button "${String(button)}"`);
      }
      step = {
        type: "drag",
        from: fromRes.target,
        to: toRes.target,
        ...(button !== "left" ? { button } : {}),
      };
      break;
    }

    case "type": {
      if (typeof payload.text !== "string" || payload.text.length === 0) {
        return fail("type.text must be a non-empty string");
      }
      if (payload.text.length > MAX_TEXT_LENGTH) {
        return fail(`type.text exceeds ${MAX_TEXT_LENGTH} characters`);
      }
      if (payload.elementId !== undefined && payload.elementId !== null) {
        const err = validateElementTarget(payload.elementId, elements, true);
        if (err) return fail(err);
      }
      const normalizedSubmit = normalizeOptionalBoolean(payload.submit);
      if (normalizedSubmit === null) {
        return fail("type.submit must be a boolean");
      }
      step = {
        type: "type",
        text: payload.text,
        ...(payload.elementId !== undefined && payload.elementId !== null
          ? { elementId: payload.elementId }
          : {}),
        ...(normalizedSubmit ? { submit: true } : {}),
      };
      break;
    }

    case "key": {
      const key = normalizeKeyName(payload.key, platform);
      if (!key) return fail(`Unrecognized key "${String(payload.key)}"`);
      const modifiers =
        payload.modifiers !== undefined ? normalizeModifiers(payload.modifiers) : [];
      if (!modifiers) return fail("Invalid key modifiers");
      const phase = payload.phase ?? "tap";
      if (!KEY_PHASES.has(phase)) return fail(`Invalid key phase "${String(phase)}"`);
      step = {
        type: "key",
        key,
        ...(modifiers.length > 0 ? { modifiers } : {}),
        ...(phase !== "tap" ? { phase } : {}),
      };
      break;
    }

    case "scroll": {
      const deltaX = payload.deltaX ?? 0;
      const deltaY = payload.deltaY ?? 0;
      if (!isFiniteNumber(deltaX) || !isFiniteNumber(deltaY) || (deltaX === 0 && deltaY === 0)) {
        return fail("scroll requires non-zero finite deltaX or deltaY");
      }
      let anchor = {};
      if (payload.elementId !== undefined || payload.x !== undefined || payload.y !== undefined) {
        const targetRes = validatePointOrElement(payload, {
          elements,
          unit,
          requireEnabled: false,
        });
        if (targetRes.error) return fail(targetRes.error);
        anchor = targetRes.target;
      }
      step = {
        type: "scroll",
        deltaX: Math.round(deltaX),
        deltaY: Math.round(deltaY),
        ...anchor,
      };
      break;
    }

    case "open": {
      if (typeof payload.target !== "string" || !payload.target.trim()) {
        return fail("open.target must be a non-empty string");
      }
      step = { type: "open", target: payload.target.trim() };
      break;
    }

    case "wait": {
      if (
        !isFiniteNumber(payload.durationMs) ||
        payload.durationMs < 0 ||
        payload.durationMs > MAX_WAIT_MS
      ) {
        return fail(`wait.durationMs must be between 0 and ${MAX_WAIT_MS}`);
      }
      step = { type: "wait", durationMs: Math.round(payload.durationMs) };
      break;
    }

    case "ring": {
      const targetRes = validatePointOrElement(payload, {
        elements,
        unit,
        requireEnabled: false,
      });
      if (targetRes.error) return fail(targetRes.error);
      if (
        payload.radius !== undefined &&
        (!isFiniteNumber(payload.radius) || payload.radius <= 0)
      ) {
        return fail("ring.radius must be a positive number");
      }
      if (payload.label && containsCredentialPrompt(payload.label)) {
        return fail("Overlay annotations cannot request credentials or verification codes");
      }
      const color = normalizeHexColor(payload.color);
      if (color === null) return fail("Invalid hex color");
      const label = payload.label ? sanitizeOverlayText(payload.label) : "";
      step = {
        type: "ring",
        ...(typeof payload.id === "string" && payload.id.trim() ? { id: payload.id.trim() } : {}),
        ...targetRes.target,
        ...(payload.radius !== undefined ? { radius: payload.radius } : {}),
        ...(label ? { label } : {}),
        ...(color ? { color } : {}),
        ...(payload.persist ? { persist: true } : {}),
      };
      break;
    }

    case "box": {
      const hasElement = payload.elementId !== undefined && payload.elementId !== null;
      const hasRect = payload.rect !== undefined && payload.rect !== null;
      if (hasElement === hasRect) {
        return fail("box requires either elementId or rect");
      }
      let targetPart;
      if (hasElement) {
        const err = validateElementTarget(payload.elementId, elements, false);
        if (err) return fail(err);
        targetPart = { elementId: payload.elementId };
      } else {
        const r = payload.rect;
        if (!r || typeof r !== "object") return fail("box.rect must be an object");
        const coordErr = validateCoordinates(r.x, r.y, unit);
        if (coordErr) return fail(coordErr);
        if (
          !isFiniteNumber(r.width) ||
          !isFiniteNumber(r.height) ||
          r.width <= 0 ||
          r.height <= 0
        ) {
          return fail("box.rect width and height must be positive numbers");
        }
        targetPart = { rect: { x: r.x, y: r.y, width: r.width, height: r.height } };
      }
      if (payload.label && containsCredentialPrompt(payload.label)) {
        return fail("Overlay annotations cannot request credentials or verification codes");
      }
      const color = normalizeHexColor(payload.color);
      if (color === null) return fail("Invalid hex color");
      const label = payload.label ? sanitizeOverlayText(payload.label) : "";
      step = {
        type: "box",
        ...(typeof payload.id === "string" && payload.id.trim() ? { id: payload.id.trim() } : {}),
        ...targetPart,
        ...(label ? { label } : {}),
        ...(color ? { color } : {}),
        ...(payload.persist ? { persist: true } : {}),
      };
      break;
    }

    case "arrow": {
      const fromRes = validatePointOrElement(payload.from, {
        elements,
        unit,
        requireEnabled: false,
      });
      if (fromRes.error) return fail(`arrow.from: ${fromRes.error}`);
      const toRes = validatePointOrElement(payload.to, {
        elements,
        unit,
        requireEnabled: false,
      });
      if (toRes.error) return fail(`arrow.to: ${toRes.error}`);
      if (payload.label && containsCredentialPrompt(payload.label)) {
        return fail("Overlay annotations cannot request credentials or verification codes");
      }
      const color = normalizeHexColor(payload.color);
      if (color === null) return fail("Invalid hex color");
      const label = payload.label ? sanitizeOverlayText(payload.label) : "";
      step = {
        type: "arrow",
        ...(typeof payload.id === "string" && payload.id.trim() ? { id: payload.id.trim() } : {}),
        from: fromRes.target,
        to: toRes.target,
        ...(label ? { label } : {}),
        ...(color ? { color } : {}),
        ...(payload.persist ? { persist: true } : {}),
      };
      break;
    }

    case "callout": {
      const targetRes = validatePointOrElement(payload, {
        elements,
        unit,
        requireEnabled: false,
      });
      if (targetRes.error) return fail(targetRes.error);
      if (typeof payload.text !== "string" || !payload.text.trim()) {
        return fail("callout.text must be a non-empty string");
      }
      if (containsCredentialPrompt(payload.text)) {
        return fail("Overlay annotations cannot request credentials or verification codes");
      }
      const text = sanitizeOverlayText(payload.text, 240);
      if (!text) return fail("callout.text cannot consist solely of URLs");
      const color = normalizeHexColor(payload.color);
      if (color === null) return fail("Invalid hex color");
      step = {
        type: "callout",
        ...(typeof payload.id === "string" && payload.id.trim() ? { id: payload.id.trim() } : {}),
        ...targetRes.target,
        text,
        ...(color ? { color } : {}),
        ...(payload.persist ? { persist: true } : {}),
      };
      break;
    }

    case "clearAnnotations": {
      step = {
        type: "clearAnnotations",
        ...(typeof payload.id === "string" && payload.id.trim() ? { id: payload.id.trim() } : {}),
      };
      break;
    }

    default:
      return fail(`Unsupported step type "${type}"`);
  }

  const projected = projectStepToFrame(step, { width, height, unit });
  return { ok: true, step: projected, index };
}

function isActionStep(step) {
  return Boolean(step && ACTION_TYPES.has(step.type));
}

function isAnnotationStep(step) {
  return Boolean(step && ANNOTATION_TYPES.has(step.type));
}

function describeUiElement(el) {
  if (!el || typeof el !== "object") return "";
  const role = el.role || "element";
  const label = el.name || el.description || el.placeholder || "";
  return label ? `${role} "${label}"` : role;
}

function resolveStepElement(step, elements) {
  if (!step || !elements) return null;
  if (typeof step.elementId === "number") {
    return lookupElement(elements, step.elementId) || null;
  }
  if (step.type === "drag" && typeof step.from?.elementId === "number") {
    return lookupElement(elements, step.from.elementId) || null;
  }
  return null;
}

/**
 * Tracks active guide overlay annotations and enforces a bounded count on screen.
 */
class AnnotationOverlayBudget {
  constructor(maxItems = MAX_ACTIVE_ANNOTATIONS) {
    this.maxItems = maxItems;
    this.items = new Map();
    this._seq = 0;
  }

  get size() {
    return this.items.size;
  }

  apply(step) {
    if (!isAnnotationStep(step)) return { accepted: false, reason: "not_annotation" };
    if (step.type === "clearAnnotations") {
      if (step.id) {
        this.items.delete(step.id);
      } else {
        this.items.clear();
      }
      return { accepted: true };
    }

    if (!step.persist) {
      for (const [key, existing] of this.items.entries()) {
        if (!existing.persist) this.items.delete(key);
      }
    }

    const id = step.id || `ann-${(this._seq += 1)}`;
    if (!this.items.has(id) && this.items.size >= this.maxItems) {
      const oldestKey = this.items.keys().next().value;
      if (oldestKey !== undefined) this.items.delete(oldestKey);
    }
    this.items.set(id, { ...step, id });
    return { accepted: true, id };
  }
}

/**
 * Incremental JSON-lines (NDJSON) reader for overlapped LLM streaming.
 * Emits parsed steps as soon as each newline arrives and drops trailing partial
 * JSON when `flush({ truncated: true })` indicates token-limit truncation.
 */
class NdjsonStepStream {
  constructor(options = {}) {
    this.options = options;
    this.buffer = "";
    this.stepIndex = 0;
  }

  _consumeLine(rawLine) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed.startsWith("```")) return null;
    const parsed = parseDesktopStep(trimmed, {
      ...this.options,
      index: this.stepIndex,
    });
    if (parsed) {
      this.stepIndex += 1;
    }
    return parsed;
  }

  feed(chunk) {
    if (typeof chunk !== "string" || !chunk) return [];
    this.buffer += chunk;
    const results = [];
    let newlineIdx = this.buffer.indexOf("\n");
    while (newlineIdx !== -1) {
      const line = this.buffer.slice(0, newlineIdx);
      this.buffer = this.buffer.slice(newlineIdx + 1);
      const item = this._consumeLine(line);
      if (item) results.push(item);
      newlineIdx = this.buffer.indexOf("\n");
    }
    return results;
  }

  flush({ truncated = false } = {}) {
    const trailing = this.buffer.trim();
    this.buffer = "";
    if (!trailing || truncated) {
      return [];
    }
    const item = this._consumeLine(trailing);
    return item ? [item] : [];
  }
}

function parseDesktopPlan(ndjsonText, options = {}) {
  const stream = new NdjsonStepStream(options);
  return [...stream.feed(ndjsonText), ...stream.flush({ truncated: Boolean(options.truncated) })];
}

module.exports = {
  ACTION_TYPES,
  ANNOTATION_TYPES,
  INTERACTIVE_ELEMENT_ACTIONS,
  MAX_ACTIVE_ANNOTATIONS,
  containsCredentialPrompt,
  sanitizeOverlayText,
  scaleCoord,
  projectStepToFrame,
  parseDesktopStep,
  parseDesktopPlan,
  isActionStep,
  isAnnotationStep,
  describeUiElement,
  resolveStepElement,
  AnnotationOverlayBudget,
  NdjsonStepStream,
};
