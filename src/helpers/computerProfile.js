const { execFile } = require("child_process");
const os = require("os");

// What the local-onboarding screen needs to know about this computer. Every read
// is independent and fails soft: a missing tool, a timeout or garbled output
// leaves that one field null (or its default) and never stops the others.

const SYSTEM_PROFILER_TIMEOUT_MS = 10000;

let profilePromise = null;

function clearCache() {
  profilePromise = null;
}

function cleanProcessorName(raw) {
  return String(raw ?? "")
    .replace(/\((R|TM)\)/gi, "")
    .replace(/\s+@\s*[\d.]+\s*GHz.*$/i, "")
    .replace(/\s+CPU\b.*$/i, "")
    .replace(/\s+/g, " ")
    .trim();
}

function parseAppleChip(raw) {
  const match = String(raw ?? "").match(/^Apple M(\d+)(?:\s+(Pro|Max|Ultra))?\b/i);
  if (!match) return null;
  const tier = match[2] ? match[2][0].toUpperCase() + match[2].slice(1).toLowerCase() : "";
  return { generation: Number(match[1]), tier };
}

function usable(value) {
  const text = String(value ?? "")
    .replace(/\s+/g, " ")
    .trim();
  return text || null;
}

function run(execFileImpl, file, args, options) {
  return new Promise((resolve) => {
    try {
      execFileImpl(file, args, options, (error, stdout) =>
        resolve({ error: error || null, stdout: stdout ? String(stdout) : "" })
      );
    } catch (error) {
      resolve({ error, stdout: "" });
    }
  });
}

async function attempt(read, fallback) {
  try {
    const value = await read();
    return value === undefined ? fallback : value;
  } catch {
    return fallback;
  }
}

function resolveDeps(deps) {
  return {
    platform: deps.platform ?? process.platform,
    arch: deps.arch ?? process.arch,
    execFileImpl: deps.execFileImpl ?? execFile,
    os: deps.os ?? os,
    // Electron loads on use so injected deps never pull it in
    getParakeetCapability:
      deps.getParakeetCapability ?? (() => require("./parakeetCapability").getParakeetCapability()),
    getPreferredSystemLanguages:
      deps.getPreferredSystemLanguages ??
      (() => require("electron").app.getPreferredSystemLanguages()),
  };
}

const NO_HARDWARE = { name: null, formFactor: "desktop", chipName: null };

async function readMacHardware(d) {
  const { error, stdout } = await run(
    d.execFileImpl,
    "/usr/sbin/system_profiler",
    ["SPHardwareDataType", "-json"],
    { timeout: SYSTEM_PROFILER_TIMEOUT_MS }
  );
  if (error) return NO_HARDWARE;
  const hardware = JSON.parse(stdout)?.SPHardwareDataType?.[0];
  const machineName = usable(hardware?.machine_name);
  return {
    name: machineName,
    formFactor: machineName && /^MacBook/i.test(machineName) ? "laptop" : "desktop",
    chipName: usable(hardware?.chip_type) || usable(hardware?.cpu_type),
  };
}

// Every preferred language, as tags ("zh-TW"): a guest who also speaks German needs
// a model that covers it, and is never asked which languages they speak.
function preferredLanguages(languages) {
  const tags = (Array.isArray(languages) ? languages : [])
    .filter((language) => typeof language === "string")
    .map((language) => language.split(".")[0].replace(/_/g, "-").trim())
    .filter(Boolean);
  return tags.length ? tags : ["en"];
}

async function buildProfile(d) {
  const [hardware, cpuModel, usableMemoryBytes, parakeetSupported, systemLanguages] =
    await Promise.all([
      attempt(() => readMacHardware(d), NO_HARDWARE),
      attempt(() => d.os.cpus()[0]?.model, ""),
      attempt(() => d.os.totalmem(), 0),
      attempt(() => d.getParakeetCapability().supported === true, false),
      attempt(async () => preferredLanguages(await d.getPreferredSystemLanguages()), ["en"]),
    ]);
  const memoryGb = Math.round(usableMemoryBytes / 2 ** 30);
  const processorName = cleanProcessorName(cpuModel) || cleanProcessorName(hardware.chipName);
  const appleChip = parseAppleChip(processorName);
  // The setup screen shows Apple silicon's graphics as built into the chip, and
  // names no separate graphics on an Intel Mac.
  return {
    platform: d.platform,
    arch: d.arch,
    name: hardware.name,
    formFactor: hardware.formFactor,
    processorName,
    appleChip,
    memoryGb,
    graphicsName: null,
    gpu: null,
    parakeetSupported,
    systemLanguages,
  };
}

function fallbackProfile(deps) {
  return {
    platform: deps.platform ?? process.platform,
    arch: deps.arch ?? process.arch,
    name: null,
    formFactor: "desktop",
    processorName: "",
    appleChip: null,
    memoryGb: 0,
    graphicsName: null,
    gpu: null,
    parakeetSupported: false,
    systemLanguages: ["en"],
  };
}

// Read once per process; the answer does not change while the app runs. A build
// that failed outright is not that answer, so the next read tries again.
function readComputerProfile(deps = {}) {
  if (!profilePromise) {
    profilePromise = Promise.resolve()
      .then(() => buildProfile(resolveDeps(deps)))
      .catch(() => {
        profilePromise = null;
        return fallbackProfile(deps);
      });
  }
  return profilePromise;
}

module.exports = {
  readComputerProfile,
  cleanProcessorName,
  parseAppleChip,
  clearCache,
};
