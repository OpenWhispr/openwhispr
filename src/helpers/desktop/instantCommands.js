const {
  normalizeKeyName,
  parseKeyChord,
  primaryModifierForPlatform,
  resolveDesktopPlatform,
} = require("./keys");
const { resolveCandidateUrl } = require("./urlValidator");

const SCROLL_REPEAT_TTL_MS = 15_000;
const SCROLL_STEP_PX = 120;
const DEFAULT_SCROLL_STEPS = 2;
const MAX_SCROLL_STEPS = 20;
const PAGE_SCROLL_RATIO = 0.8;
const MAX_PAGE_COUNT = 10;

const NUMBER_WORDS = Object.freeze({
  one: 1,
  a: 1,
  an: 1,
  two: 2,
  couple: 2,
  three: 3,
  few: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
});

const KNOWN_BROWSER_TOKENS = [
  "safari",
  "chrome",
  "chromium",
  "firefox",
  "edge",
  "msedge",
  "brave",
  "arc",
  "vivaldi",
  "opera",
  "zen",
  "orion",
  "duckduckgo",
  "tor browser",
  "ladybird",
  "waterfox",
  "librewolf",
];

const GENERATIVE_TYPE_OBJECT_RE =
  /^(?:an?\s+|the\s+|my\s+|some\s+)?(?:email|mail|message|reply|response|note|summary|paragraph|draft|letter|essay|post|tweet|code|function|script|query|report|list)\b/i;

const COMPOUND_OPEN_CONNECTOR_RE =
  /\b(?:and|then|to|for|with|where|that|which|because|after|before|from|into)\b/i;

const STOP_UTTERANCES = new Set([
  "stop",
  "please stop",
  "stop now",
  "stop it",
  "cancel",
  "abort",
  "halt",
  "enough",
  "quiet",
  "be quiet",
  "arrete",
  "arretez",
  "tais toi",
  "stoppe",
  "stopp",
  "halt an",
  "aufhoren",
  "para",
  "detente",
  "basta",
  "cancela",
  "fermati",
  "annulla",
  "pare",
  "parar",
  "стоп",
  "остановись",
  "хватит",
  "止めて",
  "やめて",
  "ストップ",
  "停止",
  "停下",
  "别说了",
  "멈춰",
  "그만",
  "रुको",
  "बस",
  "बंद करो",
]);

class InstantActionError extends Error {
  constructor(code, message = code) {
    super(message);
    this.name = "InstantActionError";
    this.code = code;
  }
}

class ScrollRepeatState {
  constructor(ttlMs = SCROLL_REPEAT_TTL_MS) {
    this.ttlMs = ttlMs;
    this._entry = null;
  }

  record(deltaX, deltaY, atMs = Date.now()) {
    this._entry = { deltaX, deltaY, atMs };
  }

  read(nowMs = Date.now()) {
    if (!this._entry) return null;
    if (nowMs - this._entry.atMs > this.ttlMs) {
      this._entry = null;
      return null;
    }
    return this._entry;
  }

  clear() {
    this._entry = null;
  }
}

function normalizeSpokenUtterance(rawText) {
  if (typeof rawText !== "string") return "";
  return rawText.trim().replace(/\s+/g, " ");
}

function stripTrailingSentencePunctuation(text) {
  return text.replace(/[.!?。！？]+$/u, "").trim();
}

function isKnownBrowserApp(appName) {
  if (typeof appName !== "string" || !appName.trim()) return false;
  const low = appName.trim().toLowerCase();
  return KNOWN_BROWSER_TOKENS.some((token) => low.includes(token));
}

function isVoiceStopCommand(rawText) {
  if (typeof rawText !== "string") return false;
  const cleaned = rawText
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[!?.،,。！？\-–—]+/gu, " ")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]+/g, "")
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned) return false;
  return STOP_UTTERANCES.has(cleaned);
}

function parseStepCount(rawToken, fallback, max) {
  if (!rawToken) return fallback;
  const low = rawToken.trim().toLowerCase();
  if (/^\d+$/.test(low)) {
    const n = Number.parseInt(low, 10);
    return n > 0 ? Math.min(n, max) : null;
  }
  if (Object.hasOwn(NUMBER_WORDS, low)) {
    return Math.min(NUMBER_WORDS[low], max);
  }
  return null;
}

/**
 * Matches an unambiguous single-step voice command in < 2 ms.
 * Returns an `InstantVoiceAction` or `null` when the request should go to the AI assistant.
 */
function matchInstantVoiceCommand(
  rawText,
  { lastScroll = null, nowMs = Date.now(), platform, activeApp = null } = {}
) {
  const normalized = normalizeSpokenUtterance(rawText);
  if (!normalized || normalized.length > 180) return null;

  const resolvedPlatform = resolveDesktopPlatform(platform);
  const primaryMod = primaryModifierForPlatform(resolvedPlatform);

  const withoutPolitePrefix = normalized.replace(/^(?:please\s+)/i, "");
  const core = stripTrailingSentencePunctuation(withoutPolitePrefix);
  if (!core) return null;
  const lower = core.toLowerCase();

  // 1. Scroll repeat follow-ups (only active while a recent scroll exists within TTL)
  const activeScroll =
    lastScroll &&
    typeof lastScroll.atMs === "number" &&
    nowMs - lastScroll.atMs <= SCROLL_REPEAT_TTL_MS
      ? lastScroll
      : null;

  if (activeScroll) {
    if (
      lower === "again" ||
      lower === "more" ||
      lower === "keep scrolling" ||
      lower === "another page"
    ) {
      return { kind: "repeatScroll", factor: 1 };
    }
    if (lower === "a little more" || lower === "a bit more" || lower === "slightly more") {
      return { kind: "repeatScroll", factor: 0.5 };
    }
  }

  // 2. Literal typing: `type "hello"` or `type hello world`
  const typeMatch = withoutPolitePrefix.match(/^type\s+([\s\S]+)$/i);
  if (typeMatch) {
    let payload = typeMatch[1].trim();
    if (
      (payload.startsWith('"') && payload.endsWith('"') && payload.length >= 2) ||
      (payload.startsWith("'") && payload.endsWith("'") && payload.length >= 2)
    ) {
      return { kind: "type", text: payload.slice(1, -1) };
    }
    payload = stripTrailingSentencePunctuation(payload);
    if (!payload || GENERATIVE_TYPE_OBJECT_RE.test(payload)) {
      return null;
    }
    return { kind: "type", text: payload };
  }

  // 3. Open / launch app, folder, or website
  const openMatch = core.match(/^(?:open|launch)\s+(?:up\s+)?(.+)$/i);
  if (openMatch) {
    let target = openMatch[1].trim();
    if (
      (target.startsWith('"') && target.endsWith('"') && target.length >= 2) ||
      (target.startsWith("'") && target.endsWith("'") && target.length >= 2)
    ) {
      target = target.slice(1, -1).trim();
    }
    if (!target) return null;

    const candidateUrl = resolveCandidateUrl(target);
    if (candidateUrl) {
      if (/\s/.test(target)) return null;
      return { kind: "open", target: candidateUrl };
    }

    if (
      /[.!?;:,]/.test(target) ||
      COMPOUND_OPEN_CONNECTOR_RE.test(target) ||
      target.split(/\s+/).length > 6
    ) {
      return null;
    }
    target = target.replace(/^(?:the\s+)/i, "").trim();
    if (!target) return null;
    return { kind: "open", target };
  }

  // 4. Scroll & Page navigation
  if (lower === "scroll to top" || lower === "top of page" || lower === "go to top") {
    return {
      kind: "key",
      key: resolvedPlatform === "macos" ? "up" : "home",
      modifiers: [primaryMod],
    };
  }
  if (lower === "scroll to bottom" || lower === "bottom of page" || lower === "go to bottom") {
    return {
      kind: "key",
      key: resolvedPlatform === "macos" ? "down" : "end",
      modifiers: [primaryMod],
    };
  }

  const pageMatch = lower.match(
    /^(?:scroll\s+)?page\s+(down|up)(?:\s+(\w+))?$|^(next|previous)\s+page$/
  );
  if (pageMatch) {
    const dir = pageMatch[1] || (pageMatch[3] === "next" ? "down" : "up");
    const count = parseStepCount(pageMatch[2], 1, MAX_PAGE_COUNT);
    if (!count) return null;
    return { kind: "pageScroll", pages: dir === "down" ? count : -count };
  }

  const scrollMatch = lower.match(
    /^scroll\s+(down|up|left|right)(?:\s+(\w+)(?:\s+(?:lines?|notches?|steps?))?)?$/
  );
  if (scrollMatch) {
    const direction = scrollMatch[1];
    const steps = parseStepCount(scrollMatch[2], DEFAULT_SCROLL_STEPS, MAX_SCROLL_STEPS);
    if (!steps) return null;
    const pixels = steps * SCROLL_STEP_PX;
    if (direction === "down") return { kind: "scroll", deltaX: 0, deltaY: pixels };
    if (direction === "up") return { kind: "scroll", deltaX: 0, deltaY: -pixels };
    if (direction === "right") return { kind: "scroll", deltaX: pixels, deltaY: 0 };
    return { kind: "scroll", deltaX: -pixels, deltaY: 0 };
  }

  // 5. Pointer clicks at current cursor
  if (lower === "click" || lower === "click here" || lower === "left click") {
    return { kind: "click", button: "left" };
  }
  if (lower === "right click" || lower === "right-click") {
    return { kind: "click", button: "right" };
  }
  if (lower === "double click" || lower === "double-click") {
    return { kind: "click", button: "left", doubleClick: true };
  }

  // 6. Universal shortcuts
  if (lower === "undo" || lower === "undo that") {
    return { kind: "key", key: "z", modifiers: [primaryMod] };
  }
  if (lower === "redo" || lower === "redo that") {
    return resolvedPlatform === "macos"
      ? { kind: "key", key: "z", modifiers: ["meta", "shift"] }
      : { kind: "key", key: "y", modifiers: ["ctrl"] };
  }
  if (lower === "copy" || lower === "copy that") {
    return { kind: "key", key: "c", modifiers: [primaryMod] };
  }
  if (lower === "paste" || lower === "paste that") {
    return { kind: "key", key: "v", modifiers: [primaryMod] };
  }
  if (lower === "select all") {
    return { kind: "key", key: "a", modifiers: [primaryMod] };
  }
  if (lower === "zoom in") {
    return { kind: "key", key: "=", modifiers: [primaryMod] };
  }
  if (lower === "zoom out") {
    return { kind: "key", key: "-", modifiers: [primaryMod] };
  }
  if (lower === "reset zoom" || lower === "actual size") {
    return { kind: "key", key: "0", modifiers: [primaryMod] };
  }
  if (lower === "find on page" || lower === "search page") {
    return { kind: "key", key: "f", modifiers: [primaryMod] };
  }

  // 7. Browser-only navigation shortcuts
  if (isKnownBrowserApp(activeApp)) {
    if (lower === "new tab") {
      return { kind: "key", key: "t", modifiers: [primaryMod] };
    }
    if (lower === "close tab") {
      return { kind: "key", key: "w", modifiers: [primaryMod] };
    }
    if (lower === "reopen tab" || lower === "reopen closed tab") {
      return { kind: "key", key: "t", modifiers: [primaryMod, "shift"] };
    }
    if (lower === "next tab") {
      return { kind: "key", key: "tab", modifiers: ["ctrl"] };
    }
    if (lower === "previous tab" || lower === "prev tab") {
      return { kind: "key", key: "tab", modifiers: ["ctrl", "shift"] };
    }
    if (
      lower === "refresh" ||
      lower === "reload" ||
      lower === "refresh page" ||
      lower === "reload page"
    ) {
      return { kind: "key", key: "r", modifiers: [primaryMod] };
    }
    if (lower === "go back" || lower === "back") {
      return resolvedPlatform === "macos"
        ? { kind: "key", key: "[", modifiers: ["meta"] }
        : { kind: "key", key: "left", modifiers: ["alt"] };
    }
    if (lower === "go forward" || lower === "forward") {
      return resolvedPlatform === "macos"
        ? { kind: "key", key: "]", modifiers: ["meta"] }
        : { kind: "key", key: "right", modifiers: ["alt"] };
    }
    if (lower === "address bar" || lower === "focus address bar") {
      return { kind: "key", key: "l", modifiers: [primaryMod] };
    }
  }

  // 8. Explicit key / chord press (`press enter`, `press escape`, `press cmd+s`)
  const pressMatch = lower.match(/^(?:press|hit)\s+(.+)$/);
  if (pressMatch) {
    const rawKey = pressMatch[1].trim();
    if (rawKey.includes("+")) {
      const chord = parseKeyChord(rawKey, resolvedPlatform);
      return chord ? { kind: "key", key: chord.key, modifiers: chord.modifiers } : null;
    }
    const single = normalizeKeyName(rawKey, resolvedPlatform);
    return single ? { kind: "key", key: single, modifiers: [] } : null;
  }

  return null;
}

function mapCursorToFrame(cursorX, cursorY, viewport, displays = null) {
  if (
    typeof cursorX !== "number" ||
    typeof cursorY !== "number" ||
    !Number.isFinite(cursorX) ||
    !Number.isFinite(cursorY) ||
    !viewport ||
    viewport.width <= 0 ||
    viewport.height <= 0
  ) {
    return null;
  }

  if (Array.isArray(viewport.cropRegion) && viewport.cropRegion.length === 4) {
    const [rx, ry, rw, rh] = viewport.cropRegion;
    if (rw <= 0 || rh <= 0) return null;
    if (cursorX < rx || cursorX > rx + rw || cursorY < ry || cursorY > ry + rh) {
      return null;
    }
    const fx = Math.round(((cursorX - rx) / rw) * viewport.width);
    const fy = Math.round(((cursorY - ry) / rh) * viewport.height);
    return [Math.max(0, Math.min(viewport.width, fx)), Math.max(0, Math.min(viewport.height, fy))];
  }

  if (displays && viewport.displayId !== undefined && viewport.displayId !== null) {
    const disp = displays[String(viewport.displayId)];
    if (!disp || disp.widthPt <= 0 || disp.heightPt <= 0) return null;
    const [ox, oy] = disp.origin;
    if (
      cursorX < ox ||
      cursorX > ox + disp.widthPt ||
      cursorY < oy ||
      cursorY > oy + disp.heightPt
    ) {
      return null;
    }
    const fx = Math.round(((cursorX - ox) / disp.widthPt) * viewport.width);
    const fy = Math.round(((cursorY - oy) / disp.heightPt) * viewport.height);
    return [Math.max(0, Math.min(viewport.width, fx)), Math.max(0, Math.min(viewport.height, fy))];
  }

  if (cursorX < 0 || cursorX > viewport.width || cursorY < 0 || cursorY > viewport.height) {
    return null;
  }
  return [Math.round(cursorX), Math.round(cursorY)];
}

/**
 * Converts a matched `InstantVoiceAction` into structured `DesktopActionStep[]`.
 */
function buildInstantSteps(
  action,
  { width = 1280, height = 800, cursor = null, lastScroll = null } = {}
) {
  if (!action || typeof action !== "object") {
    throw new InstantActionError("invalid_action", "Instant action is missing");
  }

  const anchorX = Array.isArray(cursor) ? Math.round(cursor[0]) : Math.round(width / 2);
  const anchorY = Array.isArray(cursor) ? Math.round(cursor[1]) : Math.round(height / 2);

  switch (action.kind) {
    case "open":
      return [{ type: "open", target: action.target }];

    case "type":
      return [{ type: "type", text: action.text }];

    case "key":
      return [
        {
          type: "key",
          key: action.key,
          ...(action.modifiers?.length ? { modifiers: action.modifiers } : {}),
        },
      ];

    case "scroll":
      return [
        {
          type: "scroll",
          x: anchorX,
          y: anchorY,
          deltaX: Math.round(action.deltaX),
          deltaY: Math.round(action.deltaY),
        },
      ];

    case "pageScroll": {
      const pageDelta = Math.max(120, Math.round(height * PAGE_SCROLL_RATIO)) * action.pages;
      return [
        {
          type: "scroll",
          x: anchorX,
          y: anchorY,
          deltaX: 0,
          deltaY: pageDelta,
        },
      ];
    }

    case "repeatScroll": {
      if (!lastScroll) {
        throw new InstantActionError("no_recent_scroll", "No recent scroll action to repeat");
      }
      const dx = Math.round(lastScroll.deltaX * action.factor);
      const dy = Math.round(lastScroll.deltaY * action.factor);
      return [
        {
          type: "scroll",
          x: anchorX,
          y: anchorY,
          deltaX: dx === 0 && lastScroll.deltaX !== 0 ? Math.sign(lastScroll.deltaX) * 60 : dx,
          deltaY: dy === 0 && lastScroll.deltaY !== 0 ? Math.sign(lastScroll.deltaY) * 60 : dy,
        },
      ];
    }

    case "click": {
      if (!Array.isArray(cursor) || cursor.length !== 2) {
        throw new InstantActionError(
          "cursor_required",
          "Click command requires a current cursor position inside the active viewport"
        );
      }
      if (action.doubleClick) {
        return [
          {
            type: "doubleClick",
            x: Math.round(cursor[0]),
            y: Math.round(cursor[1]),
            ...(action.button !== "left" ? { button: action.button } : {}),
          },
        ];
      }
      return [
        {
          type: "click",
          x: Math.round(cursor[0]),
          y: Math.round(cursor[1]),
          ...(action.button !== "left" ? { button: action.button } : {}),
        },
      ];
    }

    default:
      throw new InstantActionError(
        "unsupported_action",
        `Unsupported instant action "${action.kind}"`
      );
  }
}

module.exports = {
  SCROLL_REPEAT_TTL_MS,
  SCROLL_STEP_PX,
  DEFAULT_SCROLL_STEPS,
  MAX_SCROLL_STEPS,
  PAGE_SCROLL_RATIO,
  MAX_PAGE_COUNT,
  InstantActionError,
  ScrollRepeatState,
  normalizeSpokenUtterance,
  isKnownBrowserApp,
  isVoiceStopCommand,
  matchInstantVoiceCommand,
  mapCursorToFrame,
  buildInstantSteps,
};
