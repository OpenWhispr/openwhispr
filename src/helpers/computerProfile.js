const { execFile } = require("child_process");
const fs = require("fs");
const os = require("os");
const localSetupTable = require("../models/localSetupTable.json");

// What the local-onboarding screen needs to know about this computer. Every read
// is independent and fails soft: a missing tool, a timeout or garbled output
// leaves that one field null (or its default) and never stops the others.

const SYSTEM_PROFILER_TIMEOUT_MS = 10000;
const POWERSHELL_TIMEOUT_MS = 15000;
// Chromium's full GPU info waits on the GPU process, which may never answer; the
// graphics name is only shown, so the setup screen doesn't wait for it any longer.
const GPU_INFO_TIMEOUT_MS = 3000;

// Text firmware leaves in when the maker never filled the field in
const PLACEHOLDER =
  /to be filled|system (product name|manufacturer|version|name)|default string|not (applicable|specified)|^o\.e\.m\.?$|^none$|^$/i;

const MAKER_NAMES = [
  [/^ASUS/i, "ASUS"], // "ASUSTeK COMPUTER INC." and a plain "ASUS"
  [/Hewlett[- ]Packard/i, "HP"],
  [/Micro-Star/i, "MSI"],
];

const NVIDIA_VENDOR_ID = 0x10de;
const GPU_MIN_VRAM_MB = localSetupTable.classification.gpuMinVramMb;
// nvidia-smi reports usable NVML MiB (e.g. 8188 for 8 GB) while registry/sysfs report raw MiB (8192).
const VRAM_REPORTING_TOLERANCE_MB = 256;
const SOFTWARE_RENDERER = /microsoft basic (display|render)|llvmpipe|swiftshader|softpipe/i;

// One PowerShell call for everything the Windows name, form factor, memory and graphics need.
// Win32_VideoController.AdapterRAM is a 32-bit uint that caps at ~4 GB, so each live
// adapter resolves its 64-bit HardwareInformation.qwMemorySize from the class registry key.
const WINDOWS_HARDWARE_SCRIPT = [
  "$cs = Get-CimInstance Win32_ComputerSystem",
  "$csp = Get-CimInstance Win32_ComputerSystemProduct",
  "$gpus = try {",
  "  @(Get-CimInstance Win32_VideoController -ErrorAction Stop | ForEach-Object {",
  "    if (-not $_) { return }",
  "    $vram = $null",
  "    if ($_.PNPDeviceID) {",
  "      try {",
  '        $drv = (Get-ItemProperty -LiteralPath "HKLM:\\SYSTEM\\CurrentControlSet\\Enum\\$($_.PNPDeviceID)" -Name Driver -ErrorAction Stop).Driver',
  "        if ($drv) {",
  '          $reg = Get-ItemProperty -LiteralPath "HKLM:\\SYSTEM\\CurrentControlSet\\Control\\Class\\$drv" -ErrorAction Stop',
  "          foreach ($propName in 'HardwareInformation.qwMemorySize', 'HardwareInformation.MemorySize') {",
  "            $prop = $reg.PSObject.Properties[$propName]",
  "            if (-not $prop -or $null -eq $prop.Value) { continue }",
  "            $raw = $prop.Value",
  "            $parsed = $null",
  "            if ($raw -is [byte[]]) {",
  "              if ($raw.Length -eq 8) { $parsed = [BitConverter]::ToUInt64($raw, 0) }",
  "              elseif ($raw.Length -eq 4) { $parsed = [BitConverter]::ToUInt32($raw, 0) }",
  "            } elseif ($raw -is [int] -and $raw -lt 0) {",
  "              $parsed = [BitConverter]::ToUInt32([BitConverter]::GetBytes($raw), 0)",
  "            } elseif ($raw -is [ValueType] -and $raw -gt 0) {",
  "              $parsed = [uint64]$raw",
  "            }",
  "            if ($parsed -gt 0) { $vram = $parsed; break }",
  "          }",
  "        }",
  "      } catch {}",
  "    }",
  "    if (-not ($vram -gt 0) -and $_.AdapterRAM -gt 0) { $vram = [uint64]$_.AdapterRAM }",
  "    [pscustomobject]@{ Name = $_.Name; PnpDeviceId = $_.PNPDeviceID; ErrorCode = $_.ConfigManagerErrorCode; VramBytes = $vram }",
  "  })",
  "} catch { @() }",
  "[pscustomobject]@{",
  "Manufacturer = $cs.Manufacturer;",
  "Model = $cs.Model;",
  "PCSystemType = $cs.PCSystemType;",
  "Version = $csp.Version;",
  "Batteries = @(Get-CimInstance Win32_Battery).Count;",
  "InstalledMemory = (Get-CimInstance Win32_PhysicalMemory | Measure-Object -Property Capacity -Sum).Sum;",
  "VideoControllers = $gpus",
  "} | ConvertTo-Json -Compress -Depth 4",
].join("\n");

// Memory sizes computers ship with, in GB
const INSTALLED_MEMORY_SIZES_GB = [4, 6, 8, 12, 16, 18, 20, 24, 32, 36, 48, 64, 96, 128, 192, 256];

let profilePromise = null;

function clearCache() {
  profilePromise = null;
}

function cleanProcessorName(raw) {
  return String(raw ?? "")
    .replace(/^\d+(st|nd|rd|th) Gen\s+/i, "")
    .replace(/\((R|TM)\)/gi, "")
    .replace(/\s+@\s*[\d.]+\s*GHz.*$/i, "")
    .replace(/\s+CPU\b.*$/i, "")
    .replace(/\s+(with|w\/)\s*Radeon.*$/i, "")
    .replace(/\s+\d+-Core Processor$/i, "")
    .replace(/\s+Processor$/i, "")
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
  return PLACEHOLDER.test(text) ? null : text;
}

function cleanMaker(raw) {
  const text = usable(raw);
  if (!text) return null;
  for (const [pattern, name] of MAKER_NAMES) if (pattern.test(text)) return name;
  const stripped = text
    .replace(/,?\s*\b(Co\.,?\s*Ltd\.?|Inc\.?|Corporation|Corp\.?|Ltd\.?)(?=\s|,|$)/gi, "")
    .replace(/[\s,]+$/, "")
    .trim();
  if (!stripped) return null;
  // "LENOVO" and "DELL" are the makers shouting; "HP" and "MSI" are the brand
  if (stripped === stripped.toUpperCase() && stripped.length > 3) {
    return stripped.replace(/\b(\w)(\w*)/g, (_, first, rest) => first + rest.toLowerCase());
  }
  return stripped;
}

// "Dell Inc." + "XPS 13 9310" -> "Dell XPS 13 9310". null when the firmware left
// its placeholder text in, so the screen falls back to the generic name.
function makerModelName({ maker, model, version } = {}) {
  const cleanedMaker = cleanMaker(maker);
  // Lenovo's `model` is a machine-type code ("21AH00FKUS"); the readable name is `version`
  const rawModel = cleanedMaker === "Lenovo" ? usable(version) : usable(model);
  if (!rawModel) return null;
  const cleanedModel = rawModel.replace(/\s+(Notebook|Laptop) PC$/i, "").trim();
  if (!cleanedModel) return null;
  if (!cleanedMaker) return cleanedModel;
  if (cleanedModel.toLowerCase().startsWith(cleanedMaker.toLowerCase())) return cleanedModel;
  return `${cleanedMaker} ${cleanedModel}`;
}

// Chromium's renderer string leaves marks and API detail in; keep the product name.
function cleanGraphicsName(raw) {
  const text = String(raw ?? "")
    .replace(/^ANGLE Metal Renderer:\s*/i, "")
    .replace(/\((R|TM)\)/gi, "")
    .replace(/\s*\(0x[0-9a-f]+\)/gi, "")
    .replace(/\s+(Direct3D\d*|Vulkan|OpenGL)\b.*$/i, "")
    .replace(/\s*\((radeonsi|radv|aco|anv|iris|crocus|zink|nouveau|nvk|llvmpipe)\b[^()]*\)/gi, "")
    .replace(/\s+/g, " ")
    .trim();
  // Linux: "Mesa Intel UHD Graphics 620 (KBL GT2)"; the bracket is the driver's codename
  const mesa = text.match(/^Mesa\s+(.+?)(\s*\([^()]*\))?$/i);
  return (mesa ? mesa[1] : text) || null;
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

function withinTime(promise, ms, fallback) {
  let timer;
  const expiry = new Promise((resolve) => {
    timer = setTimeout(() => resolve(fallback), ms);
  });
  return Promise.race([promise, expiry]).finally(() => clearTimeout(timer));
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
    fs: deps.fs ?? fs.promises,
    os: deps.os ?? os,
    // Electron and the GPU helpers load on use so injected deps never pull them in
    getGPUInfo: deps.getGPUInfo ?? ((type) => require("electron").app.getGPUInfo(type)),
    gpuInfoTimeoutMs: deps.gpuInfoTimeoutMs ?? GPU_INFO_TIMEOUT_MS,
    getParakeetCapability:
      deps.getParakeetCapability ?? (() => require("./parakeetCapability").getParakeetCapability()),
    getPreferredSystemLanguages:
      deps.getPreferredSystemLanguages ??
      (() => require("electron").app.getPreferredSystemLanguages()),
  };
}

const NO_HARDWARE = {
  name: null,
  formFactor: "desktop",
  chipName: null,
  installedMemoryBytes: null,
  gpu: null,
};

function installedMemoryGb(bytes) {
  const gb = bytes / 2 ** 30;
  const installed = INSTALLED_MEMORY_SIZES_GB.find((size) => size >= gb - 0.05);
  return installed !== undefined && installed - gb <= installed * 0.15 ? installed : Math.round(gb);
}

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
    installedMemoryBytes: null,
    gpu: null,
  };
}

// Every preferred language, as tags ("zh-TW"): a guest who also speaks German needs
// a model that covers it, and is never asked which languages they speak.
function preferredLanguages(languages) {
  const tags = (Array.isArray(languages) ? languages : [])
    .filter((language) => typeof language === "string")
    .map((language) => language.split(".")[0].replace(/_/g, "-").trim())
    // Linux with no locale set reports C or POSIX, which names no language
    .filter((tag) => tag && !/^(c|posix)$/i.test(tag));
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
  // Apple silicon has no separate graphics to name; an unreadable chip on arm64 is still one
  const onAppleChip = Boolean(appleChip) || (d.platform === "darwin" && d.arch === "arm64");
  const graphicsName = null,
    gpu = null;
  return {
    platform: d.platform,
    arch: d.arch,
    name: hardware.name,
    formFactor: hardware.formFactor,
    processorName,
    appleChip,
    memoryGb,
    graphicsName,
    gpu,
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
  makerModelName,
  installedMemoryGb,
  clearCache,
};
