// Minimal browser/Electron globals so real renderer modules (prompts, tools,
// actionClaims, caretResponse, ModelRegistry) load under `node --import tsx`
// without duplicating any prompt or schema definitions.

let savedDescriptors = null;

function createMemoryStorage() {
  const storage = new Map();
  return {
    getItem: (key) => (storage.has(String(key)) ? storage.get(String(key)) : null),
    setItem: (key, value) => {
      storage.set(String(key), String(value));
    },
    removeItem: (key) => {
      storage.delete(String(key));
    },
    clear: () => {
      storage.clear();
    },
    key: (index) => Array.from(storage.keys())[index] ?? null,
    get length() {
      return storage.size;
    },
  };
}

function hasUsableLocalStorage() {
  try {
    return (
      typeof globalThis.localStorage === "object" &&
      globalThis.localStorage !== null &&
      typeof globalThis.localStorage.getItem === "function" &&
      typeof globalThis.localStorage.setItem === "function"
    );
  } catch {
    // Node 24+ defines a getter on globalThis.localStorage that throws without --localstorage-file.
    return false;
  }
}

export function installEvalGlobals({ platform = process.platform } = {}) {
  if (!savedDescriptors) {
    savedDescriptors = {
      window: Object.getOwnPropertyDescriptor(globalThis, "window"),
      localStorage: Object.getOwnPropertyDescriptor(globalThis, "localStorage"),
    };
  }

  const storage = hasUsableLocalStorage() ? globalThis.localStorage : createMemoryStorage();
  Object.defineProperty(globalThis, "localStorage", {
    value: storage,
    writable: true,
    configurable: true,
    enumerable: true,
  });

  const existingWindow =
    typeof globalThis.window === "object" && globalThis.window !== null ? globalThis.window : null;
  const electronAPI = {
    ...(existingWindow?.electronAPI ?? {}),
    getPlatform: existingWindow?.electronAPI?.getPlatform ?? (() => platform),
  };

  const win = existingWindow ?? {};
  win.electronAPI = electronAPI;
  win.localStorage = storage;
  win.addEventListener ??= () => {};
  win.removeEventListener ??= () => {};
  win.dispatchEvent ??= () => true;

  Object.defineProperty(globalThis, "window", {
    value: win,
    writable: true,
    configurable: true,
    enumerable: true,
  });
}

export function uninstallEvalGlobals() {
  if (!savedDescriptors) return;
  for (const key of ["window", "localStorage"]) {
    const desc = savedDescriptors[key];
    if (desc) {
      Object.defineProperty(globalThis, key, desc);
    } else {
      delete globalThis[key];
    }
  }
  savedDescriptors = null;
}

// Automatically install globals when imported directly by the CLI runner;
// tests can call uninstallEvalGlobals() in teardown for strict isolation.
installEvalGlobals();
