// Shared setup for tests that load renderer modules through Vite SSR:
// Map-backed browser globals plus a dev server with per-test module mocks.
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

// Capture real timers before tests can enable `t.mock.timers`; otherwise
// teardown's idle-close timer gets registered on a mock clock that is discarded
// when the test exits, leaving Vite's esbuild child process alive forever.
const nativeSetTimeout = globalThis.setTimeout.bind(globalThis);
const nativeClearTimeout = globalThis.clearTimeout.bind(globalThis);
const nativeSetImmediate = globalThis.setImmediate.bind(globalThis);

// t.after for teardowns that close over a test's modules. node:test keeps every
// finished test and hook reachable for the life of the file (its testResources
// map is only pruned when they are garbage-collected, which the map prevents),
// so a hook's closure would pin everything it captures; this one lets go of
// the teardown once it has run.
function addTeardown(t, teardown) {
  let pending = teardown;
  t.after(() => {
    const run = pending;
    pending = null;
    return run();
  });
}

function installBrowserGlobals(
  t,
  { initialStorage = {}, window: windowProps = {}, windowInstance = null, globals = {} } = {}
) {
  const saved = [];
  const install = (name, value) => {
    saved.push([name, Object.getOwnPropertyDescriptor(globalThis, name)]);
    Object.defineProperty(globalThis, name, { configurable: true, writable: true, value });
  };
  const values = new Map(Object.entries(initialStorage));
  const storage = {
    getItem: (key) => (values.has(key) ? values.get(key) : null),
    setItem: (key, value) => values.set(key, String(value)),
    removeItem: (key) => values.delete(key),
    clear: () => values.clear(),
    key: (index) => [...values.keys()][index] ?? null,
    get length() {
      return values.size;
    },
  };
  const browserWindow = windowInstance ?? {
    innerWidth: 1200,
    localStorage: storage,
    addEventListener() {},
    removeEventListener() {},
    setInterval() {
      return 1;
    },
    electronAPI: {},
    ...windowProps,
  };
  if (windowInstance) {
    Object.assign(browserWindow, windowProps);
    if (browserWindow.localStorage) {
      for (const [key, value] of Object.entries(initialStorage)) {
        browserWindow.localStorage.setItem(key, String(value));
      }
    }
  }
  install("window", browserWindow);
  install("localStorage", browserWindow.localStorage ?? storage);
  for (const [name, value] of Object.entries(globals)) install(name, value);
  addTeardown(t, () => {
    for (const [name, descriptor] of saved.reverse()) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
  });
  return { window: globalThis.window, storage: browserWindow.localStorage ?? storage };
}

// Minimal fake DOM for mounting hook harnesses with react-dom's createRoot:
// just enough node structure for React to attach a root — no layout, no real
// events. Call installBrowserGlobals first; this assigns onto globalThis.window.
function installHookDom(t) {
  const originalDocument = globalThis.document;
  const originalActEnvironment = globalThis.IS_REACT_ACT_ENVIRONMENT;
  const originalRequestAnimationFrame = globalThis.requestAnimationFrame;
  const originalCancelAnimationFrame = globalThis.cancelAnimationFrame;
  const noop = () => {};

  class Element {}
  class HTMLElement extends Element {}
  class HTMLIFrameElement extends HTMLElement {}

  const document = {
    nodeType: 9,
    activeElement: null,
    addEventListener: noop,
    removeEventListener: noop,
  };
  const container = {
    nodeType: 1,
    nodeName: "DIV",
    tagName: "DIV",
    namespaceURI: "http://www.w3.org/1999/xhtml",
    ownerDocument: document,
    addEventListener: noop,
    removeEventListener: noop,
    appendChild: noop,
    removeChild: noop,
    insertBefore: noop,
  };
  Object.assign(globalThis.window, {
    Element,
    HTMLElement,
    HTMLIFrameElement,
    document,
    getSelection: () => null,
  });
  document.defaultView = globalThis.window;
  document.documentElement = container;
  globalThis.document = document;
  globalThis.IS_REACT_ACT_ENVIRONMENT = true;
  globalThis.requestAnimationFrame = () => 1;
  globalThis.cancelAnimationFrame = noop;

  t.after(() => {
    if (originalDocument === undefined) delete globalThis.document;
    else globalThis.document = originalDocument;
    if (originalActEnvironment === undefined) delete globalThis.IS_REACT_ACT_ENVIRONMENT;
    else globalThis.IS_REACT_ACT_ENVIRONMENT = originalActEnvironment;
    if (originalRequestAnimationFrame === undefined) delete globalThis.requestAnimationFrame;
    else globalThis.requestAnimationFrame = originalRequestAnimationFrame;
    if (originalCancelAnimationFrame === undefined) delete globalThis.cancelAnimationFrame;
    else globalThis.cancelAnimationFrame = originalCancelAnimationFrame;
  });

  return container;
}

// installHookDom plus host elements, for mounting components that render real
// markup (divs, buttons, text) — e.g. a whole view that must unmount and
// remount. Still no layout and no events: React DOM only needs a node tree it
// can insert into, update and remove from. Returns the root container.
function installHostDom(t) {
  installHookDom(t);
  const document = globalThis.document;
  const HTML_NS = "http://www.w3.org/1999/xhtml";
  const createStyle = () => {
    const style = {};
    Object.defineProperties(style, {
      setProperty: { value: (name, value) => (style[name] = value) },
      removeProperty: { value: (name) => delete style[name] },
    });
    return style;
  };

  class HostNode {
    constructor(nodeType, name, namespaceURI = null) {
      this.nodeType = nodeType;
      this.nodeName = name.toUpperCase();
      this.tagName = this.nodeName;
      this.localName = name.toLowerCase();
      this.namespaceURI = namespaceURI;
      this.ownerDocument = document;
      this.childNodes = [];
      this.parentNode = null;
      this.attributes = {};
      this.style = createStyle();
      this.nodeValue = null;
    }

    get firstChild() {
      return this.childNodes[0] ?? null;
    }

    get lastChild() {
      return this.childNodes.at(-1) ?? null;
    }

    get nextSibling() {
      if (!this.parentNode) return null;
      const siblings = this.parentNode.childNodes;
      return siblings[siblings.indexOf(this) + 1] ?? null;
    }

    appendChild(child) {
      return this.insertBefore(child, null);
    }

    insertBefore(child, before) {
      child.parentNode?.removeChild(child);
      const index = before ? this.childNodes.indexOf(before) : -1;
      if (index < 0) this.childNodes.push(child);
      else this.childNodes.splice(index, 0, child);
      child.parentNode = this;
      return child;
    }

    removeChild(child) {
      const index = this.childNodes.indexOf(child);
      if (index >= 0) this.childNodes.splice(index, 1);
      child.parentNode = null;
      return child;
    }

    contains(candidate) {
      for (let current = candidate; current; current = current.parentNode) {
        if (current === this) return true;
      }
      return false;
    }

    setAttribute(name, value) {
      this.attributes[name] = String(value);
    }

    removeAttribute(name) {
      delete this.attributes[name];
    }

    getAttribute(name) {
      return this.attributes[name] ?? null;
    }

    hasAttribute(name) {
      return name in this.attributes;
    }

    addEventListener() {}
    removeEventListener() {}
    focus() {}
    blur() {}

    matches(selector) {
      return parseSelector(selector).some((chain) => matchesChain(this, chain));
    }

    querySelector(selector) {
      return this.querySelectorAll(selector)[0] ?? null;
    }

    querySelectorAll(selector) {
      const results = [];
      const visit = (node) => {
        for (const child of node.childNodes) {
          if (child.nodeType === 1) {
            if (child.matches(selector)) results.push(child);
            visit(child);
          }
        }
      };
      visit(this);
      return results;
    }

    get textContent() {
      if (this.nodeType === 3) return this.nodeValue;
      return this.childNodes.map((child) => child.textContent).join("");
    }

    set textContent(value) {
      for (const child of this.childNodes) child.parentNode = null;
      this.childNodes = [];
      if (value !== "" && value != null) this.appendChild(document.createTextNode(value));
    }
  }

  document.createElement = (tagName) => new HostNode(1, tagName, HTML_NS);
  document.createElementNS = (namespaceURI, tagName) => new HostNode(1, tagName, namespaceURI);
  document.createTextNode = (text) => {
    const node = new HostNode(3, "#text");
    node.nodeValue = String(text);
    return node;
  };
  document.body = document.createElement("body");
  const container = document.createElement("div");
  document.documentElement = container;
  document.querySelector = (selector) => document.body.querySelector(selector);
  document.querySelectorAll = (selector) => document.body.querySelectorAll(selector);
  return container;
}

// Minimal selector support for HostNode audit lookups: tag/#id/.class/[attr] with descendant and comma alternatives.
const SELECTOR_TOKEN =
  /^(\*|[a-zA-Z][\w-]*)?(?:#([\w-]+))?(?:\.([\w-]+))?(?:\[([\w-]+)(?:([*$^]?=)([^\]]*))?\])?$/;

function parseSelector(selector) {
  return selector
    .split(",")
    .map((part) => part.trim().split(/\s+/).filter(Boolean))
    .filter((chain) => chain.length > 0);
}

function matchesSimple(node, simple) {
  const token = SELECTOR_TOKEN.exec(simple);
  if (!token) return false;
  const [, tag, id, className, attr, operator, rawValue] = token;
  if (tag && tag !== "*" && node.localName !== tag.toLowerCase()) return false;
  if (id && node.getAttribute("id") !== id) return false;
  if (className && !(node.getAttribute("class") ?? "").split(/\s+/).includes(className))
    return false;
  if (attr === undefined) return true;
  const value = node.getAttribute(attr);
  if (operator === undefined) return value !== null;
  const expected = rawValue.replace(/^"(.*)"$/, "$1");
  if (value === null) return false;
  return operator === "^=" ? value.startsWith(expected) : value === expected;
}

function matchesChain(node, chain) {
  if (!matchesSimple(node, chain[chain.length - 1])) return false;
  let ancestor = node.parentNode;
  for (let index = chain.length - 2; index >= 0; index--) {
    while (ancestor && ancestor.nodeType === 1 && !matchesSimple(ancestor, chain[index]))
      ancestor = ancestor.parentNode;
    if (!ancestor || ancestor.nodeType !== 1) return false;
    ancestor = ancestor.parentNode;
  }
  return true;
}

// Per-process pool of Vite SSR servers keyed by structural config (resolveAlias,
// noExternal, and the sorted mock suffix keys). Reusing a server keeps compiled
// SSR transformResult caches warm across tests while resetting evaluated module
// state so every test still executes fresh module instances.
const pooledServers = new Map();
let idleCloseTimer = null;

function cancelIdleClose() {
  if (idleCloseTimer !== null) {
    nativeClearTimeout(idleCloseTimer);
    idleCloseTimer = null;
  }
}

function hasActiveServers() {
  for (const list of pooledServers.values()) {
    if (list.some((entry) => entry.inUse)) return true;
  }
  return false;
}

function scheduleIdleClose() {
  cancelIdleClose();
  if (pooledServers.size === 0 || hasActiveServers()) return;
  idleCloseTimer = nativeSetTimeout(() => {
    idleCloseTimer = null;
    if (!hasActiveServers()) {
      void closeAllPooledServers();
    }
  }, 250);
}

async function closeAllPooledServers() {
  cancelIdleClose();
  const entries = [];
  for (const list of pooledServers.values()) entries.push(...list);
  pooledServers.clear();
  await Promise.all(
    entries.map(async (entry) => {
      try {
        await entry.vite.close();
      } catch {
        // ignore shutdown errors on process exit
      } finally {
        for (const environment of Object.values(entry.vite.environments ?? {})) {
          for (const value of Object.values(environment.moduleGraph ?? {})) {
            if (value instanceof Map || value instanceof Set) value.clear();
          }
        }
        fs.rmSync(entry.cacheDir, { recursive: true, force: true });
      }
    })
  );
}

function resetEvaluatedModules(vite) {
  const ssrEnv = vite.environments?.ssr;
  if (ssrEnv?.moduleGraph?.idToModuleMap) {
    for (const mod of ssrEnv.moduleGraph.idToModuleMap.values()) {
      mod.ssrModule = null;
      mod.ssrError = null;
    }
  }
  vite._ssrCompatModuleRunner?.evaluatedModules?.clear();
}

function invalidateChangedMocks(entry, nextMocks) {
  const ssrGraph = entry.vite.environments?.ssr?.moduleGraph;
  if (!ssrGraph) return;
  for (const [suffix, source] of Object.entries(nextMocks)) {
    if (entry.activeMocks[suffix] === source) continue;
    const mockId = `\0mock:${suffix}`;
    const mod = ssrGraph.getModuleById(mockId);
    if (mod) ssrGraph.invalidateModule(mod);
  }
}

// mockModules maps an import-path suffix (e.g. "/utils/logger") to the ESM
// source served in its place.
async function createRendererServer(
  t,
  {
    cachePrefix = "openwhispr-renderer-test-",
    mockModules = {},
    noExternal = false,
    resolveAlias = { "@": path.resolve(__dirname, "../../src") },
  } = {}
) {
  const suffixes = Object.keys(mockModules).sort();
  // Vite snapshots `VITE_*` env vars into `import.meta.env` at server creation
  // and bakes them into SSR transforms, so distinct `VITE_*` values need their
  // own pool bucket.
  const viteEnv = Object.keys(process.env)
    .filter((key) => key.startsWith("VITE_"))
    .sort()
    .map((key) => [key, process.env[key]]);
  const poolKey = JSON.stringify({
    suffixes,
    noExternal,
    resolveAlias,
    viteEnv,
  });

  let pool = pooledServers.get(poolKey);
  if (!pool) {
    pool = [];
    pooledServers.set(poolKey, pool);
  }

  let entry = pool.find((candidate) => !candidate.inUse);
  cancelIdleClose();

  if (entry) {
    entry.inUse = true;
    invalidateChangedMocks(entry, mockModules);
    entry.activeMocks = { ...mockModules };
    resetEvaluatedModules(entry.vite);
  } else {
    const { createServer } = await import("vite");
    const cacheDir = fs.mkdtempSync(path.join(os.tmpdir(), cachePrefix));
    const state = {
      inUse: true,
      cacheDir,
      activeMocks: { ...mockModules },
      vite: null,
    };
    const vite = await createServer({
      root: path.resolve(__dirname, "../../src"),
      cacheDir,
      configFile: false,
      resolve: { alias: resolveAlias },
      appType: "custom",
      logLevel: "silent",
      optimizeDeps: { noDiscovery: true },
      ssr: noExternal ? { noExternal } : undefined,
      plugins: [
        {
          name: "renderer-test-module-mocks",
          enforce: "pre",
          resolveId(source) {
            const suffix = suffixes.find((candidate) => source.endsWith(candidate));
            if (suffix) return `\0mock:${suffix}`;
            return null;
          },
          load(id) {
            if (!id.startsWith("\0mock:")) return null;
            return state.activeMocks[id.slice("\0mock:".length)];
          },
        },
      ],
      server: { middlewareMode: true, watch: null, hmr: false },
    });
    state.vite = vite;
    entry = state;
    pool.push(entry);
  }

  const leased = entry;
  addTeardown(t, async () => {
    await new Promise((resolve) => nativeSetImmediate(resolve));
    resetEvaluatedModules(leased.vite);
    leased.inUse = false;
    scheduleIdleClose();
  });

  // Expose a lightweight facade whose invalidateAll() clears evaluated module
  // state while preserving compiled SSR transforms (source files never change
  // mid-test), avoiding redundant TS/JSX re-transpilation on reload loops.
  return {
    ssrLoadModule: (...args) => leased.vite.ssrLoadModule(...args),
    moduleGraph: {
      invalidateAll: () => resetEvaluatedModules(leased.vite),
    },
  };
}

// Minimal Web Audio + capture stubs so the mic pipeline can run under Node.
function installMicCaptureGlobals(t) {
  const track = {
    readyState: "live",
    label: "Fake Mic",
    stop() {},
    getSettings: () => ({}),
  };
  const stream = {
    getTracks: () => [track],
    getAudioTracks: () => [track],
    getVideoTracks: () => [],
  };
  const mediaDevices = {
    getUserMedia: async () => stream,
    enumerateDevices: async () => [],
    addEventListener() {},
    removeEventListener() {},
  };
  const node = () => ({
    connect() {},
    disconnect() {},
    gain: { value: 0 },
    fftSize: 0,
    smoothingTimeConstant: 0,
  });
  const audioContexts = [];
  class FakeAudioContext {
    constructor(options) {
      this.options = options;
      this.state = "running";
      this.audioWorklet = { addModule: async () => {} };
      this.destination = {};
      audioContexts.push(this);
    }
    createMediaStreamSource() {
      return node();
    }
    createGain() {
      return node();
    }
    createAnalyser() {
      return node();
    }
    async resume() {}
    async close() {}
  }
  class FakeAudioWorkletNode {
    constructor() {
      this.port = { onmessage: null, postMessage() {} };
    }
    connect() {}
    disconnect() {}
  }

  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    value: { mediaDevices, userAgent: "Linux" },
    configurable: true,
    writable: true,
  });
  globalThis.AudioContext = FakeAudioContext;
  globalThis.AudioWorkletNode = FakeAudioWorkletNode;
  t.after(() => {
    if (originalNavigator) Object.defineProperty(globalThis, "navigator", originalNavigator);
    else delete globalThis.navigator;
    delete globalThis.AudioContext;
    delete globalThis.AudioWorkletNode;
  });
  return { audioContexts };
}

// A real DOM (happy-dom) on the globals React DOM and the components read,
// for tests that click, type and press keys. Restored after the test.
async function installHappyDom(t) {
  const { Window } = await import("happy-dom");
  const happyWindow = new Window();
  const fromWindow = [
    "document",
    "Node",
    "Element",
    "HTMLElement",
    "Event",
    "KeyboardEvent",
    "ResizeObserver",
    "requestAnimationFrame",
    "cancelAnimationFrame",
  ];
  const names = ["window", ...fromWindow, "localStorage", "IS_REACT_ACT_ENVIRONMENT"];
  const originals = names.map((name) => [name, Object.getOwnPropertyDescriptor(globalThis, name)]);
  const define = (name, value) =>
    Object.defineProperty(globalThis, name, { value, configurable: true, writable: true });
  define("window", happyWindow);
  for (const name of fromWindow) {
    const value = happyWindow[name];
    define(
      name,
      typeof value === "function" && name.endsWith("AnimationFrame")
        ? value.bind(happyWindow)
        : value
    );
  }
  define("localStorage", happyWindow.localStorage);
  define("IS_REACT_ACT_ENVIRONMENT", true);
  addTeardown(t, async () => {
    for (const [name, descriptor] of originals) {
      if (descriptor) Object.defineProperty(globalThis, name, descriptor);
      else delete globalThis[name];
    }
    await happyWindow.happyDOM.close();
  });
  return happyWindow;
}

// The real useAuth loads the auth client, whose session work outlives a test's
// browser globals; hooks that only read the user get a signed-out stand-in.
const SIGNED_OUT_AUTH_MOCK = {
  "/hooks/useAuth": `export const useAuth = () => ({ isLoaded: true, isSignedIn: false, user: null });`,
};

// The chat adds the app's context (the time, matching library notes) to the
// end of the user's message; this is what the user wrote.
function userTextOf(content) {
  return content.split("\n\nContext from the app for this message")[0];
}

module.exports = {
  SIGNED_OUT_AUTH_MOCK,
  addTeardown,
  createRendererServer,
  installBrowserGlobals,
  installHappyDom,
  installHookDom,
  installHostDom,
  installMicCaptureGlobals,
  userTextOf,
};
