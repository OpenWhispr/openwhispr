const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");

const loggerPath = require.resolve("../../src/helpers/debugLogger.js");
const originalLoad = Module._load;

function withRuntime({ argv = [], env = {}, electron }, loadModule) {
  const previousArgv = process.argv;
  const previousEnvironment = {
    LOG_LEVEL: process.env.LOG_LEVEL,
    NODE_ENV: process.env.NODE_ENV,
    LOCALWHISPR_LOG_LEVEL: process.env.LOCALWHISPR_LOG_LEVEL,
  };

  process.argv = ["node", "main.js", ...argv];
  delete process.env.LOG_LEVEL;
  delete process.env.NODE_ENV;
  delete process.env.LOCALWHISPR_LOG_LEVEL;
  Object.assign(process.env, env);

  Module._load = function loadWithElectronMock(request, parent, isMain) {
    if (request === "electron") return electron;
    return originalLoad.call(this, request, parent, isMain);
  };

  try {
    return loadModule();
  } finally {
    Module._load = originalLoad;
    process.argv = previousArgv;
    delete process.env.LOG_LEVEL;
    delete process.env.NODE_ENV;
    delete process.env.LOCALWHISPR_LOG_LEVEL;
    for (const [name, value] of Object.entries(previousEnvironment)) {
      if (value !== undefined) process.env[name] = value;
    }
  }
}

function loadLogger({ isPackaged, argv, env, isReady = false, userDataPath = os.tmpdir() }) {
  delete require.cache[loggerPath];
  return withRuntime(
    {
      argv,
      env,
      electron: {
        app: {
          getAppPath: () => "/openwhispr",
          getPath: () => userDataPath,
          getVersion: () => "9.9.9-test",
          isPackaged,
          isReady: () => isReady,
        },
      },
    },
    () => require(loggerPath)
  );
}

async function captureConsole(run) {
  const calls = [];
  const originalConsole = {
    error: console.error,
    log: console.log,
    warn: console.warn,
  };

  console.error = (...args) => calls.push(["error", ...args]);
  console.log = (...args) => calls.push(["log", ...args]);
  console.warn = (...args) => calls.push(["warn", ...args]);
  try {
    await run();
  } finally {
    Object.assign(console, originalConsole);
  }
  return calls;
}

async function closeLogStream(logger) {
  if (!logger.logStream) return;
  const logStream = logger.logStream;
  logger.logStream = null;
  await new Promise((resolve, reject) => {
    logStream.once("error", reject);
    logStream.end(resolve);
  });
}

test("packaged and development builds log to the console", async (t) => {
  for (const isPackaged of [true, false]) {
    await t.test(isPackaged ? "packaged" : "development", async () => {
      const logger = loadLogger({ isPackaged });

      const calls = await captureConsole(() => logger.info("Existing console behavior"));

      assert.deepEqual(calls, [["log", "[INFO] Existing console behavior"]]);
      assert.equal(logger.getLogPath(), null, "default INFO logging remains non-persistent");
    });
  }
});

test("debug logging writes renderer entries to the file sink as well as the console", async () => {
  const userDataPath = fs.mkdtempSync(path.join(os.tmpdir(), "openwhispr-debug-logger-"));
  const logger = loadLogger({
    isPackaged: true,
    env: { LOCALWHISPR_LOG_LEVEL: "debug" },
    isReady: true,
    userDataPath,
  });

  try {
    const calls = await captureConsole(() => {
      logger.logEntry({
        level: "info",
        message: "Pipeline timing",
        scope: "performance",
        source: "renderer",
      });
    });
    const logPath = logger.getLogPath();
    await closeLogStream(logger);

    assert.deepEqual(calls.at(-1), ["log", "[INFO][performance][renderer] Pipeline timing"]);
    assert.ok(logPath);
    assert.match(
      fs.readFileSync(logPath, "utf8"),
      /\[INFO\]\[performance\]\[renderer\] Pipeline timing/
    );
  } finally {
    await closeLogStream(logger);
    fs.rmSync(userDataPath, { recursive: true, force: true });
  }
});
