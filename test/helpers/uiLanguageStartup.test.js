const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

function installNavigatorLanguage(t, language) {
  const originalNavigator = Object.getOwnPropertyDescriptor(globalThis, "navigator");
  Object.defineProperty(globalThis, "navigator", {
    configurable: true,
    value: { language, languages: [language] },
  });
  t.after(() => {
    if (originalNavigator) {
      Object.defineProperty(globalThis, "navigator", originalNavigator);
    } else {
      delete globalThis.navigator;
    }
  });
}

function loadEnvironmentManager(t, userDataDirectory) {
  const originalLoad = Module._load;
  const environmentPath = require.resolve("../../src/helpers/environment");
  delete require.cache[environmentPath];

  Module._load = function loadWithElectronStub(request, parent, isMain) {
    if (request === "electron") {
      return {
        app: {
          getPath: () => userDataDirectory,
          getAppPath: () => userDataDirectory,
          isReady: () => false,
        },
        safeStorage: {
          isEncryptionAvailable: () => false,
        },
      };
    }
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    return require("../../src/helpers/environment");
  } finally {
    Module._load = originalLoad;
    t.after(() => delete require.cache[environmentPath]);
  }
}

test("first paint waits for the detected Chinese dictionary without saving a preference", async (t) => {
  installNavigatorLanguage(t, "zh-Hans-CN");
  installBrowserGlobals(t, { window: { electronAPI: { getUiLanguage: async () => "" } } });
  t.mock.method(globalThis, "fetch", async (url) => {
    assert.match(url, /\/locales\/zh-CN\/translation\.json/);
    return Response.json({ title: "简体中文" });
  });
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-ui-language-startup-" });
  const { initializeUiLanguage } = await vite.ssrLoadModule("/locales/uiLanguageRuntime.ts");
  const { default: i18n } = await vite.ssrLoadModule("/i18n.ts");

  await initializeUiLanguage();
  assert.equal(i18n.language, "zh-CN");
  assert.equal(i18n.t("title"), "简体中文");
  assert.equal(localStorage.getItem("uiLanguage"), null);
});

test("startup follows a newer commit over a stale preference read and retries a local asset once", async (t) => {
  const saved = Promise.withResolvers();
  let receiveCommit;
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        getUiLanguage: () => saved.promise,
        onSettingUpdated: (handler) => (receiveCommit = handler),
      },
    },
  });
  let attempts = 0;
  t.mock.method(globalThis, "fetch", async (url) => {
    assert.match(url, /\/locales\/ar\/translation\.json/);
    if (++attempts === 1) return new Response(null, { status: 404 });
    return Response.json({ title: "الإعدادات" });
  });
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-ui-language-commit-" });
  const { initializeUiLanguage } = await vite.ssrLoadModule("/locales/uiLanguageRuntime.ts");
  const { default: i18n } = await vite.ssrLoadModule("/i18n.ts");
  const { bindDocumentLanguage } = await vite.ssrLoadModule("/utils/i18nDocument.ts");
  const documentRoot = { lang: "", dir: "" };
  t.after(bindDocumentLanguage(i18n, documentRoot));

  const ready = initializeUiLanguage();
  receiveCommit({ key: "uiLanguage", value: "ar" });
  saved.resolve("de");
  await ready;

  assert.deepEqual(documentRoot, { lang: "ar", dir: "rtl" });
  assert.equal(i18n.t("title"), "الإعدادات");
  assert.equal(attempts, 2);
});

test("main locale fallback remains implicit and yields to an explicit preference", (t) => {
  const environmentManager = setupEnvironmentManager(t);

  const unsetLanguage = environmentManager.getUiLanguage();
  assert.equal(unsetLanguage, "");
  assert.equal(environmentManager.getUiLanguage("zh-Hant-TW"), "zh-TW");
  assert.equal(process.env.UI_LANGUAGE, undefined);

  process.env.UI_LANGUAGE = "de-DE";
  assert.equal(environmentManager.getUiLanguage("zh-Hant-TW"), "de");
});

function setupEnvironmentManager(t) {
  const userDataDirectory = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-ui-language-"));
  const originalEnvironment = { ...process.env };
  const originalResourcesPath = process.resourcesPath;
  process.resourcesPath = userDataDirectory;
  delete process.env.UI_LANGUAGE;
  t.after(() => {
    process.env = originalEnvironment;
    process.resourcesPath = originalResourcesPath;
    fs.rmSync(userDataDirectory, { recursive: true, force: true });
  });

  const EnvironmentManager = loadEnvironmentManager(t, userDataDirectory);
  return new EnvironmentManager();
}

test("queued locale saves publish only after writing their own locale", async (t) => {
  const manager = setupEnvironmentManager(t);
  const started = Promise.withResolvers();
  const release = Promise.withResolvers();
  const write = manager._writeEnvFile.bind(manager);
  t.mock.method(manager, "_writeEnvFile", async (envPath, locale) => {
    if (locale === "de") {
      started.resolve();
      await release.promise;
    }
    if (locale === "ar") throw new Error("disk write failed");
    await write(envPath, locale);
  });

  const german = manager.saveUiLanguage("de");
  await started.promise;
  const arabic = manager.saveUiLanguage("ar");
  assert.equal(manager.getUiLanguage(), "");
  release.resolve();
  assert.deepEqual(await german, { success: true, language: "de" });
  assert.equal((await arabic).success, false);
  assert.equal(manager.getUiLanguage(), "de");
  const envPath = path.join(process.resourcesPath, ".env");
  assert.match(fs.readFileSync(envPath, "utf8"), /^UI_LANGUAGE=de$/m);

  assert.deepEqual(await manager.saveUiLanguage("fr"), { success: true, language: "fr" });
  assert.equal(manager.getUiLanguage(), "fr");
  assert.match(fs.readFileSync(envPath, "utf8"), /^UI_LANGUAGE=fr$/m);
});
