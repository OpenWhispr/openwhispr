const { execFile } = require("child_process");
const fs = require("fs");
const os = require("os");
const { readActiveGpu, VULKAN_VENDOR_IDS, VENDOR_NAMES } = require("../utils/vulkanDetection");
const localSetupTable = require("../models/localSetupTable.json");
const { windowsPowerShellEnv } = require("./windowsPowerShell");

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
    detectNvidiaGpu:
      deps.detectNvidiaGpu ?? (() => require("../utils/gpuDetection").detectNvidiaGpu()),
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

function parsePciVendorId(pnpDeviceId) {
  const match = String(pnpDeviceId ?? "").match(/^PCI\\VEN_([0-9a-f]{4})\b/i);
  return match ? parseInt(match[1], 16) : null;
}

function bytesToVramMb(bytes) {
  if (typeof bytes === "boolean" || bytes === null || bytes === "") return null;
  const num = Number(bytes);
  if (!Number.isFinite(num) || num <= 0) return null;
  const mb = Math.round(num / 2 ** 20);
  return mb > 0 ? mb : null;
}

function pickBestGpu(candidates) {
  let best = null;
  for (const candidate of candidates) {
    if (!candidate) continue;
    if (!best || (candidate.vramMb ?? -1) > (best.vramMb ?? -1)) best = candidate;
  }
  return best;
}

// Keep nvidia-smi on near-equal VRAM (usable vs nominal MiB) and never let a low-VRAM
// iGPU overwrite a WMI-detected NVIDIA card whose VRAM couldn't be read.
function mergeDetectedGpu(nvidia, osGpu) {
  if (!nvidia) return osGpu;
  if (!osGpu) return nvidia;
  if (nvidia.vramMb != null) {
    return osGpu.vramMb != null && osGpu.vramMb > nvidia.vramMb + VRAM_REPORTING_TOLERANCE_MB
      ? osGpu
      : nvidia;
  }
  if (osGpu.vramMb == null) return nvidia;
  return osGpu.vendorId === NVIDIA_VENDOR_ID || osGpu.vramMb >= GPU_MIN_VRAM_MB ? osGpu : nvidia;
}

function pickWindowsGpu(controllers) {
  const list = Array.isArray(controllers) ? controllers : controllers ? [controllers] : [];
  const candidates = [];
  for (const ctrl of list) {
    if (!ctrl || typeof ctrl !== "object") continue;
    if (ctrl.ErrorCode != null && Number(ctrl.ErrorCode) !== 0) continue;
    if (SOFTWARE_RENDERER.test(String(ctrl.Name ?? ""))) continue;
    const vendorId = parsePciVendorId(ctrl.PnpDeviceId);
    if (!VULKAN_VENDOR_IDS.has(vendorId)) continue;
    const name = cleanGraphicsName(ctrl.Name) || `${VENDOR_NAMES[vendorId]} GPU`;
    candidates.push({ name, vendorId, vramMb: bytesToVramMb(ctrl.VramBytes) });
  }
  return pickBestGpu(candidates);
}

// Linux DRM sysfs exposes mem_info_vram_total for amdgpu (NVIDIA uses nvidia-smi).
async function readLinuxGpu(d) {
  const entries = await attempt(() => d.fs.readdir("/sys/class/drm"), []);
  const cards = Array.from(entries)
    .map((entry) => String(entry))
    .filter((entry) => /^card\d+$/.test(entry))
    .sort((a, b) => Number(a.slice(4)) - Number(b.slice(4)));
  const candidates = await Promise.all(
    cards.map(async (card) => {
      const base = `/sys/class/drm/${card}/device`;
      const [rawVendor, rawVram] = await Promise.all([
        attempt(async () => String(await d.fs.readFile(`${base}/vendor`, "utf8")), ""),
        attempt(async () => String(await d.fs.readFile(`${base}/mem_info_vram_total`, "utf8")), ""),
      ]);
      const vendorId = parseInt(rawVendor.trim(), 16);
      if (!VULKAN_VENDOR_IDS.has(vendorId)) return null;
      const vramMb = bytesToVramMb(rawVram.trim());
      if (vramMb == null) return null;
      return { name: null, vendorId, vramMb };
    })
  );
  return pickBestGpu(candidates);
}

// os.totalmem() is the memory the OS can use: Windows and Linux leave out what the
// firmware and integrated graphics reserve, so a 16 GB laptop can report 13.9 GB.
// That is snapped back up to the size it came from; a figure no installed size is
// close to (a VM given 10 GB) keeps its own rounding.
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

async function readWindowsHardware(d) {
  const { error, stdout } = await run(
    d.execFileImpl,
    "powershell.exe",
    ["-NoProfile", "-NonInteractive", "-Command", WINDOWS_HARDWARE_SCRIPT],
    { timeout: POWERSHELL_TIMEOUT_MS, windowsHide: true, env: windowsPowerShellEnv() }
  );
  if (error) return NO_HARDWARE;
  const hardware = JSON.parse(stdout);
  // PCSystemType 2 is "Mobile". A desktop with a UPS plugged in can also list a battery,
  // but a laptop wrongly told it is a desktop is the likelier miss.
  const isLaptop = hardware.PCSystemType === 2 || Number(hardware.Batteries) > 0;
  return {
    name: makerModelName({
      maker: hardware.Manufacturer,
      model: hardware.Model,
      version: hardware.Version,
    }),
    formFactor: isLaptop ? "laptop" : "desktop",
    chipName: null,
    installedMemoryBytes:
      Number(hardware.InstalledMemory) > 0 ? Number(hardware.InstalledMemory) : null,
    gpu: pickWindowsGpu(hardware.VideoControllers),
  };
}

async function readLinuxHardware(d) {
  const readDmi = (field) =>
    attempt(async () => String(await d.fs.readFile(`/sys/class/dmi/id/${field}`, "utf8")), "");
  const [maker, model, version, supplies, gpu] = await Promise.all([
    readDmi("sys_vendor"),
    readDmi("product_name"),
    readDmi("product_version"),
    attempt(() => d.fs.readdir("/sys/class/power_supply"), []),
    readLinuxGpu(d),
  ]);
  return {
    name: makerModelName({ maker, model, version }),
    formFactor: Array.from(supplies).some((entry) => /^BAT/i.test(String(entry)))
      ? "laptop"
      : "desktop",
    chipName: null,
    installedMemoryBytes: null,
    gpu,
  };
}

function readHardware(d) {
  if (d.platform === "darwin") return readMacHardware(d);
  if (d.platform === "win32") return readWindowsHardware(d);
  if (d.platform === "linux") return readLinuxHardware(d);
  return NO_HARDWARE;
}

async function readNvidia(d) {
  if (d.platform === "darwin") return null;
  const info = await d.detectNvidiaGpu();
  if (!info?.hasNvidiaGpu) return null;
  return { name: info.gpuName || "NVIDIA GPU", vramMb: info.vramMb ?? null };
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
  const [hardware, cpuModel, nvidia, usableMemoryBytes, parakeetSupported, systemLanguages] =
    await Promise.all([
      attempt(() => readHardware(d), NO_HARDWARE),
      attempt(() => d.os.cpus()[0]?.model, ""),
      attempt(() => readNvidia(d), null),
      attempt(() => d.os.totalmem(), 0),
      attempt(() => d.getParakeetCapability().supported === true, false),
      attempt(async () => preferredLanguages(await d.getPreferredSystemLanguages()), ["en"]),
    ]);
  // A Mac reports its exact size, and Windows its installed modules when CIM answers
  const memoryGb =
    d.platform === "darwin"
      ? Math.round(usableMemoryBytes / 2 ** 30)
      : hardware.installedMemoryBytes
        ? Math.round(hardware.installedMemoryBytes / 2 ** 30)
        : installedMemoryGb(usableMemoryBytes);

  const processorName = cleanProcessorName(cpuModel) || cleanProcessorName(hardware.chipName);
  const appleChip = parseAppleChip(processorName);
  // Apple silicon has no separate graphics to name; an unreadable chip on arm64 is still one
  const onAppleChip = Boolean(appleChip) || (d.platform === "darwin" && d.arch === "arm64");

  const bestGpu = onAppleChip ? null : mergeDetectedGpu(nvidia, hardware.gpu);

  let activeGpu = null;
  if (!onAppleChip && !bestGpu?.name) {
    activeGpu = await attempt(
      () => withinTime(readActiveGpu({ getGPUInfo: d.getGPUInfo }), d.gpuInfoTimeoutMs, null),
      null
    );
  }
  const activeName =
    activeGpu && !SOFTWARE_RENDERER.test(String(activeGpu.deviceName ?? ""))
      ? cleanGraphicsName(activeGpu.deviceName)
      : null;
  const gpuName = bestGpu
    ? bestGpu.name ||
      (activeName && activeGpu?.vendorId === bestGpu.vendorId
        ? activeName
        : `${VENDOR_NAMES[bestGpu.vendorId]} GPU`)
    : null;
  const graphicsName = onAppleChip ? null : (gpuName ?? cleanGraphicsName(activeGpu?.deviceName));
  const gpu = bestGpu ? { name: gpuName, vramMb: bestGpu.vramMb ?? null } : null;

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
