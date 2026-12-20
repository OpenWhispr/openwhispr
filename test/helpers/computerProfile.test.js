const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  readComputerProfile,
  cleanProcessorName,
  parseAppleChip,
  clearCache,
} = require("../../src/helpers/computerProfile.js");

test.beforeEach(() => clearCache());

const GIB = 2 ** 30;

// Fake execFile: answers by command name and counts invocations. A response of
// `{ error }` fails the call, the way a timeout or a missing binary does.
function makeExec(responses = {}) {
  const calls = [];
  const execFileImpl = (file, args, options, callback) => {
    calls.push({ file, args, options });
    const missing = Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    const response = responses[path.basename(file)] || { error: missing };
    setImmediate(() => callback(response.error || null, response.stdout || ""));
  };
  return { execFileImpl, calls };
}

function fakeOs({ totalmem = 16 * GIB, cpuModel = "Apple M4" } = {}) {
  return { totalmem: () => totalmem, cpus: () => [{ model: cpuModel }] };
}

function baseDeps(overrides = {}) {
  return {
    platform: "darwin",
    arch: "arm64",
    execFileImpl: makeExec().execFileImpl,
    os: fakeOs(),
    getParakeetCapability: () => ({ supported: true }),
    getPreferredSystemLanguages: () => ["en-US"],
    ...overrides,
  };
}

function macDeps(hardware, { totalmem = 16 * GIB, arch = "arm64", extra = {} } = {}) {
  const stdout = JSON.stringify({ SPHardwareDataType: [hardware] });
  const exec = makeExec({ system_profiler: { stdout } });
  return {
    deps: baseDeps({
      arch,
      execFileImpl: exec.execFileImpl,
      os: fakeOs({ totalmem, cpuModel: hardware.chip_type || hardware.cpu_type || "" }),
      ...extra,
    }),
    calls: exec.calls,
  };
}

test("cleans processor names", () => {
  assert.equal(
    cleanProcessorName("Intel(R) Core(TM) i7-8550U CPU @ 1.80GHz"),
    "Intel Core i7-8550U"
  );
  assert.equal(cleanProcessorName("Apple M5 Pro"), "Apple M5 Pro");
  assert.equal(cleanProcessorName(undefined), "");
});

test("parses Apple chip generation and tier", () => {
  assert.deepEqual(parseAppleChip("Apple M5 Pro"), { generation: 5, tier: "Pro" });
  assert.deepEqual(parseAppleChip("Apple M1"), { generation: 1, tier: "" });
  assert.deepEqual(parseAppleChip("Apple M3 Max"), { generation: 3, tier: "Max" });
  assert.deepEqual(parseAppleChip("Apple M2 Ultra"), { generation: 2, tier: "Ultra" });
  assert.equal(parseAppleChip("Intel Core i7-8550U"), null);
  assert.equal(parseAppleChip(""), null);
  assert.equal(parseAppleChip(undefined), null);
});

test("reads a Mac", async () => {
  const { deps, calls } = macDeps(
    { machine_name: "MacBook Pro", chip_type: "Apple M5 Pro" },
    { totalmem: 48 * GIB }
  );
  const profile = await readComputerProfile(deps);
  assert.equal(profile.platform, "darwin");
  assert.equal(profile.arch, "arm64");
  assert.equal(profile.name, "MacBook Pro");
  assert.equal(profile.formFactor, "laptop");
  assert.equal(profile.processorName, "Apple M5 Pro");
  assert.deepEqual(profile.appleChip, { generation: 5, tier: "Pro" });
  assert.equal(profile.memoryGb, 48);
  assert.equal(profile.graphicsName, null);
  assert.equal(profile.gpu, null);
  assert.equal(profile.parakeetSupported, true);
  assert.deepEqual(profile.systemLanguages, ["en-US"]);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, "/usr/sbin/system_profiler");
  assert.equal(calls[0].options.timeout, 10000);
});

test("a Mac mini is a desktop", async () => {
  const { deps } = macDeps({ machine_name: "Mac mini", chip_type: "Apple M4" });
  const profile = await readComputerProfile(deps);
  assert.equal(profile.formFactor, "desktop");
  assert.deepEqual(profile.appleChip, { generation: 4, tier: "" });
  assert.equal(profile.graphicsName, null);
});

test("an Apple-silicon Mac with an unreadable chip still has a name", async () => {
  const { deps } = macDeps(
    { machine_name: "MacBook Air" },
    { extra: { os: fakeOs({ cpuModel: "" }) } }
  );
  const profile = await readComputerProfile(deps);
  assert.equal(profile.appleChip, null);
  assert.equal(profile.graphicsName, null);
  assert.equal(profile.name, "MacBook Air");
});

test("an Intel Mac names its processor and no separate graphics", async () => {
  const { deps } = macDeps(
    { machine_name: "MacBook Pro", cpu_type: "Intel Core i7" },
    {
      arch: "x64",
      extra: {
        os: fakeOs({ totalmem: 16 * GIB, cpuModel: "Intel(R) Core(TM) i7-8750H CPU @ 2.20GHz" }),
      },
    }
  );
  const profile = await readComputerProfile(deps);
  assert.equal(profile.appleChip, null);
  assert.equal(profile.processorName, "Intel Core i7-8750H");
  assert.equal(profile.graphicsName, null);
  assert.equal(profile.gpu, null);
});

test("a Mac's memory is its exact size, never snapped up", async () => {
  const { deps } = macDeps(
    { machine_name: "MacBook Pro", chip_type: "Apple M3 Pro" },
    { totalmem: 18 * GIB }
  );
  assert.equal((await readComputerProfile(deps)).memoryGb, 18);
});

test("the system languages are every preferred tag, with en as the fallback", async () => {
  const read = async (getPreferredSystemLanguages) => {
    clearCache();
    return (await readComputerProfile(baseDeps({ getPreferredSystemLanguages }))).systemLanguages;
  };
  assert.deepEqual(await read(() => ["pt-BR", "en-US"]), ["pt-BR", "en-US"]);
  assert.deepEqual(await read(() => ["zh-Hant-TW"]), ["zh-Hant-TW"]);
  assert.deepEqual(await read(() => ["de_DE"]), ["de-DE"]);
  assert.deepEqual(await read(() => []), ["en"]);
  assert.deepEqual(await read(() => [""]), ["en"]);
});

test("an unsupported macOS reports parakeetSupported false", async () => {
  const { deps } = macDeps(
    { machine_name: "MacBook Air", chip_type: "Apple M1" },
    { extra: { getParakeetCapability: () => ({ supported: false, code: "UNSUPPORTED_OS" }) } }
  );
  assert.equal((await readComputerProfile(deps)).parakeetSupported, false);
});

test("failed reads degrade to nulls", async () => {
  const boom = () => {
    throw new Error("boom");
  };
  const profile = await readComputerProfile(
    baseDeps({
      arch: "x64",
      getParakeetCapability: boom,
      getPreferredSystemLanguages: boom,
      os: { totalmem: boom, cpus: boom },
    })
  );
  assert.equal(profile.name, null);
  assert.equal(profile.graphicsName, null);
  assert.equal(profile.gpu, null);
  assert.equal(profile.appleChip, null);
  assert.equal(profile.formFactor, "desktop");
  assert.equal(profile.processorName, "");
  assert.equal(profile.memoryGb, 0);
  assert.equal(profile.parakeetSupported, false);
  assert.deepEqual(profile.systemLanguages, ["en"]);
  assert.deepEqual([profile.platform, profile.arch], ["darwin", "x64"]);
});

test("garbled output from system_profiler degrades the same way", async () => {
  const exec = makeExec({ system_profiler: { stdout: "not json" } });
  const profile = await readComputerProfile(baseDeps({ execFileImpl: exec.execFileImpl }));
  assert.equal(profile.name, null);
  assert.equal(profile.formFactor, "desktop");
});

test("reads once per process", async () => {
  const { deps, calls } = macDeps({ machine_name: "MacBook Pro", chip_type: "Apple M5 Pro" });
  const first = await readComputerProfile(deps);
  const second = await readComputerProfile(deps);
  assert.equal(calls.length, 1);
  assert.equal(first, second);
  clearCache();
  await readComputerProfile(deps);
  assert.equal(calls.length, 2);
});

test("a whole-read failure is not kept for the process", async () => {
  let reads = 0;
  const deps = baseDeps();
  // A getter that throws breaks the whole build, not one field
  Object.defineProperty(deps, "os", {
    get() {
      reads++;
      if (reads === 1) throw new Error("boom");
      return fakeOs();
    },
  });
  const failed = await readComputerProfile(deps);
  assert.equal(failed.memoryGb, 0);
  const retried = await readComputerProfile(deps);
  assert.equal(retried.memoryGb, 16);
});

test("two reads started together share one read", async () => {
  const { deps, calls } = macDeps({ machine_name: "MacBook Pro", chip_type: "Apple M5 Pro" });
  const [a, b] = await Promise.all([readComputerProfile(deps), readComputerProfile(deps)]);
  assert.equal(a, b);
  assert.equal(calls.length, 1);
});

test("the bridge, the handler and the renderer all use one channel", () => {
  const root = path.join(__dirname, "../..");
  const read = (file) => fs.readFileSync(path.join(root, file), "utf8");
  assert.match(
    read("preload.js"),
    /getComputerProfile: \(\) =>\s*ipcRenderer\.invoke\("get-computer-profile"\)/
  );
  assert.match(read("src/helpers/ipcHandlers.js"), /ipcMain\.handle\("get-computer-profile"/);
  assert.match(
    read("src/types/electron.ts"),
    /getComputerProfile: \(\) => Promise<ComputerProfile>/
  );
});
