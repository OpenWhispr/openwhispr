const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFile } = require("node:child_process");
const { promisify } = require("node:util");
const debugLogger = require("./debugLogger");
const { isValidPolicyShape } = require("./policyValidation");
const { registryData } = require("../models/registryData.js");
const { windowsPowerShellEnv } = require("./windowsPowerShell");

const execute = promisify(execFile);
const DEVICE_KEYS = [
  "Policy",
  "RequireSignIn",
  "AuditLogPath",
  "WipeLocalDataOnLaunch",
  "WipeLocalDataIncludesModels",
  "DisableMeetingRecording",
];
const BOOLEAN_DEVICE_KEYS = [
  "RequireSignIn",
  "WipeLocalDataIncludesModels",
  "DisableMeetingRecording",
];
const MAX_POLICY_BYTES = 1024 * 1024;
const MODES = ["openwhispr", "providers", "local", "self-hosted", "enterprise"];
const FOCUS_REFRESH_THROTTLE_MS = 30 * 1000;
const LINUX_POLICY_DIRECTORY = "/etc/openwhispr";
const MACOS_PREFERENCES_DOMAIN = "com.gizmolabs.openwhispr";
const WINDOWS_POLICIES_KEY = "HKLM\\SOFTWARE\\Policies";
const WINDOWS_POLICY_KEY = `${WINDOWS_POLICIES_KEY}\\OpenWhispr`;
const READER_TIMEOUT_MS = 5000;

function defaultDevicePolicy() {
  return {
    version: 1,
    transcription: {
      allowedModes: [...MODES],
      allowedByokProviders: [
        ...registryData.transcriptionProviders.map((provider) => provider.id),
        "custom",
      ],
      allowedEnterpriseProviders: ["azure", "openai-compatible"],
    },
    llm: {
      allowedModes: [...MODES],
      allowedByokProviders: [
        ...registryData.cloudProviders.map((provider) => provider.id),
        "assemblyai",
        "openrouter",
        "custom",
      ],
      allowedEnterpriseProviders: ["bedrock", "azure", "vertex", "anthropic"],
    },
    features: {
      agentEnabled: true,
      webSearchEnabled: true,
      screenContextEnabled: true,
      connectorsEnabled: true,
      meetingRecordingEnabled: true,
      audioUploadEnabled: true,
    },
    sharing: { externalLinkSharing: "allowed" },
    dataRetention: {
      audioRetentionMaxDays: null,
      localHistoryMode: "user_choice",
      cloudBackupAllowed: true,
    },
    requiredLocalModels: [],
    minAppVersion: null,
    updates: { mode: "user_choice" },
  };
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

const ABSENT_SNAPSHOT = {
  status: "absent",
  managed: false,
  policy: null,
  requireSignIn: false,
  localOnly: false,
};
// A deployment a reader found and this build rejects (a wrong shape), as
// opposed to a reader that couldn't read one.
const invalidDeployment = (message) =>
  Object.assign(new Error(message), { code: "DEVICE_POLICY_INVALID" });
const INVALID_SNAPSHOT = {
  status: "invalid",
  managed: true,
  policy: null,
  requireSignIn: false,
  localOnly: false,
  code: "DEVICE_POLICY_INVALID",
};

// Additive, like the workspace policy: a value or field a later build reads is
// ignored here, while the ones this build knows keep their strict types.
function normalizeDeviceValues(input) {
  if (!isPlainObject(input)) throw new Error("Invalid device settings");
  const values = Object.fromEntries(
    DEVICE_KEYS.filter((key) => Object.hasOwn(input, key)).map((key) => [key, input[key]])
  );
  // A blank token asks for no wipe: clearing the value is how IT may retire one.
  if (typeof values.WipeLocalDataOnLaunch === "string" && !values.WipeLocalDataOnLaunch.trim()) {
    delete values.WipeLocalDataOnLaunch;
  }
  const isInertKey = (key) =>
    (key === "DisableMeetingRecording" && values[key] === false) ||
    (key === "WipeLocalDataIncludesModels" && typeof values[key] === "boolean");
  if (Object.keys(values).every(isInertKey)) {
    return values.WipeLocalDataIncludesModels === true
      ? { ...ABSENT_SNAPSHOT, wipeLocalDataIncludesModels: true }
      : ABSENT_SNAPSHOT;
  }
  for (const key of BOOLEAN_DEVICE_KEYS) {
    if (values[key] !== undefined && typeof values[key] !== "boolean")
      throw new Error("Invalid device boolean");
  }
  for (const key of ["AuditLogPath", "WipeLocalDataOnLaunch"]) {
    if (values[key] !== undefined && (typeof values[key] !== "string" || !values[key].trim()))
      throw new Error("Invalid device string");
  }
  const hasPolicy = Object.hasOwn(values, "Policy");
  let policy = defaultDevicePolicy();
  if (hasPolicy) {
    if (typeof values.Policy !== "string" || Buffer.byteLength(values.Policy) > MAX_POLICY_BYTES) {
      throw new Error("Invalid policy string");
    }
    policy = JSON.parse(values.Policy);
    if (!isValidPolicyShape(policy)) throw new Error("Unsupported or malformed policy");
    policy.updates = {
      mode: ["always_on", "it_managed"].includes(policy.updates?.mode)
        ? policy.updates.mode
        : "user_choice",
    };
  }
  if (values.DisableMeetingRecording === true) policy.features.meetingRecordingEnabled = false;
  return {
    status: "valid",
    managed: true,
    policy,
    requireSignIn: values.RequireSignIn ?? hasPolicy,
    localOnly: values.RequireSignIn === false,
    // Where the meeting audit log is written (meetingAuditLog.js).
    auditLogPath: values.AuditLogPath ?? null,
    // Offboarding wipe token and whether to delete models (localDataWipe.js).
    wipeLocalDataOnLaunch: values.WipeLocalDataOnLaunch ?? null,
    wipeLocalDataIncludesModels: values.WipeLocalDataIncludesModels ?? false,
  };
}

function deviceSnapshot(values) {
  try {
    return normalizeDeviceValues(values);
  } catch {
    // The refusals an invalid policy causes still go to IT's audit folder.
    const auditLogPath = values?.AuditLogPath;
    return typeof auditLogPath === "string" && auditLogPath.trim()
      ? { ...INVALID_SNAPSHOT, auditLogPath }
      : INVALID_SNAPSHOT;
  }
}

async function readTrustedJson(filePath, { fileSystem = fs.promises, ownerId = 0 } = {}) {
  let handle;
  try {
    handle = await fileSystem.open(
      filePath,
      fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW || 0)
    );
    const stat = await handle.stat();
    if (
      !stat.isFile() ||
      stat.uid !== ownerId ||
      (stat.mode & 0o022) !== 0 ||
      stat.size > MAX_POLICY_BYTES
    ) {
      throw new Error("Untrusted policy file");
    }
    const buffer = Buffer.alloc(MAX_POLICY_BYTES + 1);
    const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
    if (bytesRead > MAX_POLICY_BYTES) throw new Error("Policy file exceeds limit");
    return JSON.parse(buffer.subarray(0, bytesRead).toString("utf8"));
  } catch (error) {
    if (error.code === "ENOENT") return undefined;
    throw error;
  } finally {
    await handle?.close();
  }
}

async function readLinuxValues({
  directory = LINUX_POLICY_DIRECTORY,
  fileSystem = fs.promises,
  ownerId = 0,
} = {}) {
  try {
    const stat = await fileSystem.lstat(directory);
    const parent = await fileSystem.stat(path.posix.dirname(directory));
    if (
      !stat.isDirectory() ||
      stat.isSymbolicLink() ||
      stat.uid !== ownerId ||
      (stat.mode & 0o022) !== 0 ||
      parent.uid !== ownerId ||
      (parent.mode & 0o022) !== 0
    )
      throw new Error("Untrusted policy directory");
  } catch (error) {
    if (error.code === "ENOENT") return {};
    throw error;
  }
  const [policy, device] = await Promise.all([
    readTrustedJson(path.posix.join(directory, "policy.json"), { fileSystem, ownerId }),
    readTrustedJson(path.posix.join(directory, "device.json"), { fileSystem, ownerId }),
  ]);
  if (device !== undefined && !isPlainObject(device)) {
    throw invalidDeployment("Invalid Linux device settings");
  }
  return {
    ...device,
    ...(policy === undefined ? {} : { Policy: JSON.stringify(policy) }),
    // Policy belongs in policy.json. One in device.json is kept as null, which
    // normalizeDeviceValues refuses, so the deployment is invalid but keeps its AuditLogPath.
    ...(device && Object.hasOwn(device, "Policy") && { Policy: null }),
  };
}

function runRegistryTool(run, args) {
  const tool = path.win32.join(process.env.SystemRoot || "C:\\Windows", "System32", "reg.exe");
  return run(tool, [...args, "/reg:64"], { timeout: READER_TIMEOUT_MS, windowsHide: true });
}

// The Policies key every Windows install has lists the OpenWhispr key when
// one is deployed. reg.exe exits 1 for any failure, a missing key among
// them, so this asks the key that is always there: a query that fails means
// reg.exe itself can't read (an AppLocker rule, a policy against registry
// tools), never that no policy is deployed.
async function hasWindowsPolicyKey(run) {
  const { stdout } = await runRegistryTool(run, ["query", WINDOWS_POLICIES_KEY]);
  const key = WINDOWS_POLICY_KEY.replace(/^HKLM\\/, "HKEY_LOCAL_MACHINE\\").toLowerCase();
  return stdout.split(/\r?\n/).some((line) => line.trim().toLowerCase() === key);
}

const REGISTRY_STRING = /^"((?:[^"\\]|\\.)*)"$/;
const unescapeRegistryString = (value) => value.replace(/\\(.)/g, "$1");

// A device value from either reader: REG_SZ for text, a 0 or 1 REG_DWORD for
// a switch. Value names are case-insensitive in the registry. A value of
// another type is kept as null, which normalizeDeviceValues refuses, so the
// deployment is invalid but keeps its AuditLogPath.
function addRegistryValue(values, rawName, type, data) {
  const name = DEVICE_KEYS.find((key) => key.toLowerCase() === rawName.toLowerCase());
  if (!name) return;
  const boolean = BOOLEAN_DEVICE_KEYS.includes(name);
  if (boolean ? type !== "dword" || (data !== 0 && data !== 1) : type !== "string")
    values[name] = null;
  else values[name] = boolean ? data === 1 : data;
}

// A REG_EXPAND_SZ export, hex(2): UTF-16LE bytes, expanded as Windows would
// (and as PowerShell, the fallback reader, does): an unknown %name% stays.
function expandedRegistryString(hex) {
  const bytes = hex.split(",").map((pair) => parseInt(pair.trim(), 16));
  if (bytes.some(Number.isNaN)) return null;
  return Buffer.from(bytes)
    .toString("utf16le")
    .replace(/\0+$/, "")
    .replace(/%([^%]+)%/g, (whole, name) => process.env[name] ?? whole);
}

// Reads the key's own values from a .reg export, which (unlike `reg query`)
// keeps non-ASCII text intact: REG_SZ is a quoted string, REG_DWORD is dword:,
// REG_EXPAND_SZ is hex(2): bytes continued over lines ending in "\". A REG_SZ
// holding line breaks (pretty-printed JSON) runs on over several lines.
function parseRegistryExport(text) {
  const lines = text.replace(/^\uFEFF/, "").split(/\r?\n/);
  const values = {};
  for (let index = lines.findIndex((entry) => entry.startsWith("[")) + 1; index < lines.length;) {
    const line = lines[index++];
    if (line.startsWith("[")) break;
    const match = /^"((?:[^"\\]|\\.)*)"=(.*)$/.exec(line);
    if (!match) continue;
    let data = match[2];
    while (data.startsWith('"') && !REGISTRY_STRING.test(data) && index < lines.length)
      data += `\n${lines[index++]}`;
    while (data.startsWith("hex") && data.endsWith("\\") && index < lines.length)
      data = data.slice(0, -1) + lines[index++].trim();
    const dword = /^dword:([0-9a-f]{8})$/i.exec(data)?.[1];
    const quoted = REGISTRY_STRING.exec(data)?.[1];
    const string =
      quoted === undefined
        ? /^hex\(2\):/.test(data)
          ? expandedRegistryString(data.slice(7))
          : null
        : unescapeRegistryString(quoted);
    addRegistryValue(
      values,
      unescapeRegistryString(match[1]),
      dword ? "dword" : string === null ? "other" : "string",
      dword ? parseInt(dword, 16) : (string ?? data)
    );
  }
  return values;
}

// A policy against registry tools makes reg.exe refuse to run, while
// PowerShell can still read the key. PowerShell takes a second to start, so
// it reads only when reg.exe can't. It writes UTF-8 to a file because its
// console output uses the OEM code page. Returns the key's device values by
// name (null where unset), or null when no key is deployed.
async function readRegistryWithPowerShell(run) {
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "openwhispr-policy-"));
  const file = path.join(directory, "policy.json");
  const quote = (text) => `'${text.replaceAll("'", "''")}'`;
  const key = quote(WINDOWS_POLICY_KEY.replace(/^HKLM\\/, "HKLM:\\"));
  const script = [
    "$ErrorActionPreference = 'Stop'",
    // One statement: PowerShell rejects a ";" between try and catch.
    `try { $json = Get-ItemProperty -LiteralPath ${key} | Select-Object -Property ${DEVICE_KEYS.join(",")} | ConvertTo-Json -Compress }` +
      " catch [System.Management.Automation.ItemNotFoundException] { $json = 'null' }",
    `Set-Content -LiteralPath ${quote(file)} -Value $json -Encoding UTF8`,
  ].join("; ");
  const powershell = path.win32.join(
    process.env.SystemRoot || "C:\\Windows",
    "System32",
    "WindowsPowerShell",
    "v1.0",
    "powershell.exe"
  );
  try {
    await run(powershell, ["-NoProfile", "-NonInteractive", "-Command", script], {
      timeout: READER_TIMEOUT_MS * 2,
      windowsHide: true,
      env: windowsPowerShellEnv(),
    });
    return JSON.parse((await fs.promises.readFile(file, "utf8")).replace(/^\uFEFF/, ""));
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
}

// Exports only a key that is there: an export that then fails (its file
// can't be written) is a reader failure, and keep-last-valid applies.
async function readWindowsValues(run = execute) {
  let deployed;
  try {
    deployed = await hasWindowsPolicyKey(run);
  } catch {
    const entries = await readRegistryWithPowerShell(run);
    const values = {};
    for (const [name, data] of Object.entries(entries ?? {})) {
      if (data === null) continue;
      const type = typeof data === "string" ? "string" : Number.isInteger(data) ? "dword" : "other";
      addRegistryValue(values, name, type, data);
    }
    return values;
  }
  if (!deployed) return {};
  const directory = await fs.promises.mkdtemp(path.join(os.tmpdir(), "openwhispr-policy-"));
  const file = path.join(directory, "policy.reg");
  try {
    await runRegistryTool(run, ["export", WINDOWS_POLICY_KEY, file, "/y"]);
    return parseRegistryExport(await fs.promises.readFile(file, "utf16le"));
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
}

// Whether an administrator deployed something, read without parsing it: a
// reader that fails only means an invalid policy when one is there. With
// reg.exe blocked there's no such check on Windows: the read was PowerShell's,
// and running it again would only double a slow failure.
async function hasPolicyEvidence({
  platform = process.platform,
  run = execute,
  fileSystem = fs.promises,
} = {}) {
  if (platform === "win32") return hasWindowsPolicyKey(run);
  const preferences = `${MACOS_PREFERENCES_DOMAIN}.plist`;
  const files =
    platform === "linux"
      ? ["policy.json", "device.json"].map((name) => path.posix.join(LINUX_POLICY_DIRECTORY, name))
      : platform === "darwin"
        ? [
            path.posix.join("/Library/Managed Preferences", preferences),
            path.posix.join("/Library/Managed Preferences", os.userInfo().username, preferences),
          ]
        : [];
  const found = await Promise.all(
    files.map((file) =>
      fileSystem.lstat(file).then(
        () => true,
        (error) => platform === "linux" && ["EACCES", "EPERM"].includes(error.code)
      )
    )
  );
  return found.includes(true);
}

async function readDeviceValues({ platform = process.platform, run = execute, linux = {} } = {}) {
  if (platform === "linux") return readLinuxValues(linux);
  if (platform === "win32") return readWindowsValues(run);
  if (platform !== "darwin") return {};
  const binary = require("./binaryResolver").resolveBundledBinary("macos-managed-policy", "policy");
  if (!binary) throw new Error("Managed policy reader unavailable");
  const { stdout } = await run(binary, [], {
    encoding: "utf8",
    timeout: READER_TIMEOUT_MS,
    maxBuffer: MAX_POLICY_BYTES * 2 + 4096,
  });
  return JSON.parse(stdout);
}

function createManagedDevicePolicy({
  read = readDeviceValues,
  hasPolicy = hasPolicyEvidence,
  logger = debugLogger,
  refreshMs = 60_000,
  platform = process.platform,
} = {}) {
  let snapshot = { status: "loading", managed: false, policy: null, revision: 0 };
  let sequence = 0;
  let reading = null;
  let lastFocusRefresh = 0;
  let timer;
  let refreshTimer;
  const watchers = new Map();
  function watchPolicyDirectory() {
    if (platform !== "linux" && platform !== "darwin") return;
    const parent = platform === "linux" ? "/etc" : "/Library";
    const name = platform === "linux" ? "openwhispr" : "Managed Preferences";
    for (const directory of [parent, path.posix.join(parent, name)]) {
      if (watchers.has(directory)) continue;
      try {
        const watcher = fs.watch(
          directory,
          { persistent: false, recursive: platform === "darwin" && directory !== parent },
          (_event, filename) => {
            if (directory === parent && filename !== name) return;
            clearTimeout(refreshTimer);
            refreshTimer = setTimeout(() => {
              watchPolicyDirectory();
              // A read already under way may have missed this change.
              void Promise.resolve(reading).finally(refresh);
            }, 100);
            refreshTimer.unref?.();
          }
        );
        watcher.on("error", () => {
          watcher.close();
          watchers.delete(directory);
        });
        watchers.set(directory, watcher);
      } catch {
        /* Polling also detects a policy directory created after startup. */
      }
    }
  }
  const listeners = new Set();
  // A reader that fails proves nothing on its own: the policy last read stays
  // in force, and without one only evidence of a deployment means invalid.
  // A deployment this build rejects is invalid at once, as at the next
  // launch. A Linux JSON file that doesn't parse stays a read failure: it may
  // still be being written. Null keeps the snapshot as it is.
  async function readNext() {
    let values;
    try {
      values = await read();
    } catch (error) {
      if (error.code === "DEVICE_POLICY_INVALID") return INVALID_SNAPSHOT;
      if (snapshot.status === "valid") {
        logger.warn("Device policy could not be re-read; keeping the last one", {
          error: error.message,
        });
        return null;
      }
      const deployed = await hasPolicy().catch(() => null);
      if (deployed) return INVALID_SNAPSHOT;
      logger.warn(
        deployed === false
          ? "Device policy could not be read, and none is deployed"
          : "Device policy could not be read, nor whether one is deployed; none is enforced",
        { error: error.message }
      );
      return ABSENT_SNAPSHOT;
    }
    return deviceSnapshot(values);
  }
  function refresh() {
    reading ??= (async () => {
      const request = ++sequence;
      const next = await readNext();
      if (request !== sequence || !next) return snapshot;
      const previous = { ...snapshot };
      delete previous.revision;
      if (JSON.stringify(previous) !== JSON.stringify(next)) {
        snapshot = { ...next, revision: snapshot.revision + 1 };
        for (const listener of listeners) listener(snapshot);
      }
      return snapshot;
    })().finally(() => {
      reading = null;
    });
    return reading;
  }
  return {
    getSnapshot: () => snapshot,
    refresh,
    refreshOnFocus() {
      const now = Date.now();
      if (now - lastFocusRefresh < FOCUS_REFRESH_THROTTLE_MS) return;
      lastFocusRefresh = now;
      void refresh();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    start() {
      watchPolicyDirectory();
      if (!timer) {
        timer = setInterval(() => {
          watchPolicyDirectory();
          void refresh();
        }, refreshMs);
        timer.unref?.();
      }
      return refresh();
    },
    stop() {
      sequence += 1;
      clearInterval(timer);
      clearTimeout(refreshTimer);
      for (const watcher of watchers.values()) watcher.close();
      watchers.clear();
      timer = null;
      listeners.clear();
    },
  };
}

module.exports = {
  createManagedDevicePolicy,
  defaultDevicePolicy,
  deviceSnapshot,
  hasPolicyEvidence,
  normalizeDeviceValues,
  readDeviceValues,
  readLinuxValues,
  readWindowsValues,
};
