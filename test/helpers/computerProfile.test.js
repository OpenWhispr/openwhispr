const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  readComputerProfile,
  cleanProcessorName,
  parseAppleChip,
  makerModelName,
  installedMemoryGb,
  clearCache,
} = require("../../src/helpers/computerProfile.js");
const { readActiveGpu } = require("../../src/utils/vulkanDetection.js");

test.beforeEach(() => clearCache());

const GIB = 2 ** 30;

// Fake execFile: answers by command name and counts invocations. A response of
// `{ error }` fails the call, the way a timeout or a missing binary does.
function makeExec(responses = {}) {
  const calls = [];
  const execFileImpl = (file, args, options, callback) => {
    calls.push({ file, args, options });
    const key = path
      .basename(file)
      .toLowerCase()
      .replace(/\.exe$/, "");
    const missing = Object.assign(new Error("ENOENT"), { code: "ENOENT" });
    const response = responses[key] || { error: missing };
    setImmediate(() => callback(response.error || null, response.stdout || ""));
  };
  return { execFileImpl, calls };
}

function fakeFs(files = {}, dirs = {}) {
  return {
    readFile: async (file) => {
      if (file in files) return files[file];
      throw Object.assign(new Error(`ENOENT ${file}`), { code: "ENOENT" });
    },
    readdir: async (dir) => {
      if (dir in dirs) return dirs[dir];
      throw Object.assign(new Error(`ENOENT ${dir}`), { code: "ENOENT" });
    },
  };
}

const KABY_LAKE = "Intel(R) Core(TM) i7-8550U CPU @ 1.80GHz";

function fakeOs({ totalmem = 16 * GIB, cpuModel = KABY_LAKE } = {}) {
  return { totalmem: () => totalmem, cpus: () => [{ model: cpuModel }] };
}

function baseDeps(overrides = {}) {
  return {
    platform: "linux",
    arch: "x64",
    execFileImpl: makeExec().execFileImpl,
    fs: fakeFs(),
    os: fakeOs(),
    getGPUInfo: async () => ({ gpuDevice: [] }),
    detectNvidiaGpu: async () => ({ hasNvidiaGpu: false }),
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
      platform: "darwin",
      arch,
      execFileImpl: exec.execFileImpl,
      os: fakeOs({ totalmem, cpuModel: hardware.chip_type || hardware.cpu_type || "" }),
      ...extra,
    }),
    calls: exec.calls,
  };
}

function windowsDeps(hardware, { totalmem = 32 * GIB, cpuModel, extra = {} } = {}) {
  const exec = makeExec({ powershell: { stdout: JSON.stringify(hardware) } });
  return {
    deps: baseDeps({
      platform: "win32",
      execFileImpl: exec.execFileImpl,
      os: fakeOs({ totalmem, cpuModel }),
      ...extra,
    }),
    calls: exec.calls,
  };
}

test("cleans processor names", () => {
  assert.equal(cleanProcessorName("12th Gen Intel(R) Core(TM) i5-1235U"), "Intel Core i5-1235U");
  assert.equal(cleanProcessorName("AMD Ryzen 7 7700 8-Core Processor"), "AMD Ryzen 7 7700");
  assert.equal(
    cleanProcessorName("Intel(R) Core(TM) i7-8550U CPU @ 1.80GHz"),
    "Intel Core i7-8550U"
  );
  assert.equal(cleanProcessorName("Apple M5 Pro"), "Apple M5 Pro");
  assert.equal(cleanProcessorName(undefined), "");
});

test("drops the built-in Radeon from an AMD processor name", () => {
  assert.equal(
    cleanProcessorName("AMD Ryzen 7 7840HS w/ Radeon 780M Graphics"),
    "AMD Ryzen 7 7840HS"
  );
  assert.equal(cleanProcessorName("AMD Ryzen 5 5500U with Radeon Graphics"), "AMD Ryzen 5 5500U");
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

test("builds a maker model name", () => {
  assert.equal(makerModelName({ maker: "Dell Inc.", model: "XPS 13 9310" }), "Dell XPS 13 9310");
  assert.equal(
    makerModelName({ maker: "LENOVO", model: "21AH00FKUS", version: "ThinkPad X1 Carbon Gen 10" }),
    "Lenovo ThinkPad X1 Carbon Gen 10"
  );
  assert.equal(
    makerModelName({ maker: "HP", model: "HP EliteBook 840 G8 Notebook PC" }),
    "HP EliteBook 840 G8"
  );
  assert.equal(
    makerModelName({ maker: "ASUSTeK COMPUTER INC.", model: "ROG Strix G15" }),
    "ASUS ROG Strix G15"
  );
  assert.equal(
    makerModelName({ maker: "Hewlett-Packard", model: "HP Pavilion Laptop PC 15" }),
    "HP Pavilion Laptop PC 15"
  );
  assert.equal(
    makerModelName({ maker: "Micro-Star International Co., Ltd.", model: "Katana GF66" }),
    "MSI Katana GF66"
  );
  assert.equal(
    makerModelName({ maker: "Microsoft Corporation", model: "Surface Laptop 4" }),
    "Microsoft Surface Laptop 4"
  );
  assert.equal(
    makerModelName({ maker: "To Be Filled By O.E.M.", model: "To Be Filled By O.E.M." }),
    null
  );
  assert.equal(
    makerModelName({ maker: "System manufacturer", model: "System Product Name" }),
    null
  );
  assert.equal(makerModelName({ maker: "Dell Inc.", model: "Default string" }), null);
  assert.equal(makerModelName({ maker: "", model: "" }), null);
  assert.equal(makerModelName({}), null);
});

test("a Lenovo with no readable version has no usable name", () => {
  assert.equal(makerModelName({ maker: "LENOVO", model: "21AH00FKUS", version: "None" }), null);
  assert.equal(makerModelName({ maker: "LENOVO", model: "21AH00FKUS" }), null);
});

test("firmware placeholders such as System Version never become a name", () => {
  const lenovo = { maker: "LENOVO", model: "21AH00FKUS" };
  assert.equal(makerModelName({ ...lenovo, version: "System Version" }), null);
  assert.equal(makerModelName({ maker: "Acer", model: "System Name" }), null);
  assert.equal(makerModelName({ maker: "Acer", model: "Not Specified" }), null);
  assert.equal(makerModelName({ maker: "O.E.M.", model: "Aspire 5" }), "Aspire 5");
});

test("a plain ASUS maker keeps its capitals", () => {
  assert.equal(makerModelName({ maker: "ASUS", model: "Vivobook 15" }), "ASUS Vivobook 15");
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
  assert.equal(calls[0].options.timeout, 10000);
});

test("a Mac mini is a desktop and an Apple chip never asks for a graphics name", async () => {
  let gpuAsked = false;
  const { deps } = macDeps(
    { machine_name: "Mac mini", chip_type: "Apple M4" },
    {
      extra: {
        getGPUInfo: async () => {
          gpuAsked = true;
          return { gpuDevice: [] };
        },
      },
    }
  );
  const profile = await readComputerProfile(deps);
  assert.equal(profile.formFactor, "desktop");
  assert.deepEqual(profile.appleChip, { generation: 4, tier: "" });
  assert.equal(profile.graphicsName, null);
  assert.equal(gpuAsked, false);
});

test("an Apple-silicon Mac with an unreadable chip still shows no separate graphics", async () => {
  const { deps } = macDeps(
    { machine_name: "MacBook Air" },
    { extra: { os: fakeOs({ cpuModel: "" }) } }
  );
  const profile = await readComputerProfile(deps);
  assert.equal(profile.appleChip, null);
  assert.equal(profile.graphicsName, null);
  assert.equal(profile.name, "MacBook Air");
});

test("an Intel Mac reads its graphics name through the active GPU", async () => {
  const { deps } = macDeps(
    { machine_name: "MacBook Pro", cpu_type: "Intel Core i7" },
    {
      arch: "x64",
      extra: {
        os: fakeOs({ totalmem: 16 * GIB, cpuModel: "Intel(R) Core(TM) i7-8750H CPU @ 2.20GHz" }),
        getGPUInfo: async () => ({
          auxAttributes: {
            glRenderer:
              "ANGLE (Intel Inc., ANGLE Metal Renderer: Intel(R) UHD Graphics 630, " +
              "Unspecified Version)",
          },
          gpuDevice: [{ vendorId: 0x8086, active: true }],
        }),
      },
    }
  );
  const profile = await readComputerProfile(deps);
  assert.equal(profile.appleChip, null);
  assert.equal(profile.processorName, "Intel Core i7-8750H");
  assert.equal(profile.graphicsName, "Intel UHD Graphics 630");
  assert.equal(profile.gpu, null);
});

test("reads a Windows laptop with an NVIDIA card", async (t) => {
  const originalModulePath = process.env.PSModulePath;
  const originalExecPolicy = process.env.PSExecutionPolicyPreference;
  process.env.PSModulePath = "C:\\Program Files\\PowerShell\\7\\Modules";
  process.env.PSExecutionPolicyPreference = "AllSigned";
  t.after(() => {
    if (originalModulePath === undefined) delete process.env.PSModulePath;
    else process.env.PSModulePath = originalModulePath;
    if (originalExecPolicy === undefined) delete process.env.PSExecutionPolicyPreference;
    else process.env.PSExecutionPolicyPreference = originalExecPolicy;
  });

  let gpuAsked = false;
  const { deps, calls } = windowsDeps(
    {
      Manufacturer: "Dell Inc.",
      Model: "XPS 15 9520",
      PCSystemType: 2,
      Version: "",
      Batteries: 1,
    },
    {
      cpuModel: "12th Gen Intel(R) Core(TM) i7-12700H",
      extra: {
        detectNvidiaGpu: async () => ({
          hasNvidiaGpu: true,
          gpuName: "NVIDIA GeForce RTX 3050 Ti Laptop GPU",
          vramMb: 8188,
          cudaSupported: true,
        }),
        getGPUInfo: async () => {
          gpuAsked = true;
          return { gpuDevice: [] };
        },
      },
    }
  );
  const profile = await readComputerProfile(deps);
  assert.equal(profile.platform, "win32");
  assert.equal(profile.name, "Dell XPS 15 9520");
  assert.equal(profile.formFactor, "laptop");
  assert.equal(profile.processorName, "Intel Core i7-12700H");
  assert.equal(profile.appleChip, null);
  assert.equal(profile.memoryGb, 32);
  assert.deepEqual(profile.gpu, { name: "NVIDIA GeForce RTX 3050 Ti Laptop GPU", vramMb: 8188 });
  assert.equal(profile.graphicsName, "NVIDIA GeForce RTX 3050 Ti Laptop GPU");
  assert.equal(gpuAsked, false);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, "powershell.exe");
  assert.equal(calls[0].options.timeout, 15000);
  assert.equal(calls[0].options.windowsHide, true);
  assert.equal(
    Object.keys(calls[0].options.env).some((key) => key.toLowerCase() === "psmodulepath"),
    false
  );
  assert.equal(
    Object.keys(calls[0].options.env).some(
      (key) => key.toLowerCase() === "psexecutionpolicypreference"
    ),
    false
  );
});

test("an NVIDIA card Windows reports only by name has no memory figure", async () => {
  const { deps } = windowsDeps(
    {
      Manufacturer: "Micro-Star International Co., Ltd.",
      Model: "MS-7D25",
      PCSystemType: 1,
      Batteries: 0,
    },
    {
      extra: {
        detectNvidiaGpu: async () => ({
          hasNvidiaGpu: true,
          gpuName: "NVIDIA GeForce RTX 4070",
          cudaSupported: true,
          detectionSource: "wmi",
        }),
      },
    }
  );
  const profile = await readComputerProfile(deps);
  assert.deepEqual(profile.gpu, { name: "NVIDIA GeForce RTX 4070", vramMb: null });
  assert.equal(profile.formFactor, "desktop");
});

test("reads a Windows desktop with an AMD Radeon RX 9070 alongside integrated graphics", async () => {
  let gpuAsked = false;
  const { deps } = windowsDeps(
    {
      Manufacturer: "Micro-Star International Co., Ltd.",
      Model: "MS-7E26",
      PCSystemType: 1,
      Batteries: 0,
      InstalledMemory: 32 * GIB,
      VideoControllers: [
        {
          Name: "AMD Radeon(TM) Graphics",
          PnpDeviceId: "PCI\\VEN_1002&DEV_164E&SUBSYS_7E261462&REV_C5\\4&1234567&0&0041",
          ErrorCode: 0,
          VramBytes: 512 * 2 ** 20,
        },
        {
          Name: "AMD Radeon RX 9070",
          PnpDeviceId: "PCI\\VEN_1002&DEV_7550&SUBSYS_2433148C&REV_C0\\6&9876543&0&00000008",
          ErrorCode: 0,
          VramBytes: 16 * GIB,
        },
      ],
    },
    {
      cpuModel: "AMD Ryzen 7 9800X3D 8-Core Processor",
      extra: {
        getGPUInfo: async () => {
          gpuAsked = true;
          return { gpuDevice: [] };
        },
      },
    }
  );
  const profile = await readComputerProfile(deps);
  assert.equal(profile.memoryGb, 32);
  assert.deepEqual(profile.gpu, { name: "AMD Radeon RX 9070", vramMb: 16384 });
  assert.equal(profile.graphicsName, "AMD Radeon RX 9070");
  assert.equal(gpuAsked, false);
});

test("reads Windows Intel Arc VRAM and fills missing NVIDIA WMI VRAM from VideoControllers", async () => {
  const { deps: arcDeps } = windowsDeps({
    Manufacturer: "ASUS",
    Model: "ROG STRIX Z790",
    PCSystemType: 1,
    Batteries: 0,
    VideoControllers: {
      Name: "Intel(R) Arc(TM) B580 Graphics",
      PnpDeviceId: "PCI\\VEN_8086&DEV_E20B&SUBSYS_12348086&REV_00\\6&1234",
      ErrorCode: 0,
      VramBytes: 12 * GIB,
    },
  });
  const arcProfile = await readComputerProfile(arcDeps);
  assert.deepEqual(arcProfile.gpu, { name: "Intel Arc B580 Graphics", vramMb: 12288 });
  assert.equal(arcProfile.graphicsName, "Intel Arc B580 Graphics");

  clearCache();
  const { deps: nvidiaWmiDeps } = windowsDeps(
    {
      Manufacturer: "Micro-Star International Co., Ltd.",
      Model: "MS-7D25",
      PCSystemType: 1,
      Batteries: 0,
      VideoControllers: [
        {
          Name: "NVIDIA GeForce RTX 4070",
          PnpDeviceId: "PCI\\VEN_10DE&DEV_2786&SUBSYS_12341462&REV_A1\\4&1234",
          ErrorCode: 0,
          VramBytes: 12 * GIB,
        },
      ],
    },
    {
      extra: {
        detectNvidiaGpu: async () => ({
          hasNvidiaGpu: true,
          gpuName: "NVIDIA GeForce RTX 4070",
          cudaSupported: true,
          detectionSource: "wmi",
        }),
      },
    }
  );
  const nvidiaProfile = await readComputerProfile(nvidiaWmiDeps);
  assert.deepEqual(nvidiaProfile.gpu, { name: "NVIDIA GeForce RTX 4070", vramMb: 12288 });
});

test("ignores disabled, basic display, and non-Vulkan virtual adapters on Windows", async () => {
  const { deps } = windowsDeps({
    Manufacturer: "HP",
    Model: "ProDesk",
    PCSystemType: 1,
    Batteries: 0,
    VideoControllers: [
      {
        Name: "Microsoft Basic Display Adapter",
        PnpDeviceId: "ROOT\\BASICDISPLAY\\0000",
        ErrorCode: 0,
        VramBytes: 16 * GIB,
      },
      {
        Name: "Microsoft Basic Display Adapter",
        PnpDeviceId: "PCI\\VEN_1002&DEV_7550&SUBSYS_2433148C&REV_C0\\6&9876",
        ErrorCode: 0,
        VramBytes: 16 * GIB,
      },
      {
        Name: "VMware SVGA 3D",
        PnpDeviceId: "PCI\\VEN_15AD&DEV_0405&SUBSYS_040515AD&REV_00\\3&1234",
        ErrorCode: 0,
        VramBytes: 8 * GIB,
      },
      {
        Name: "AMD Radeon RX 9070",
        PnpDeviceId: "PCI\\VEN_1002&DEV_7550&SUBSYS_2433148C&REV_C0\\6&9876",
        ErrorCode: 22,
        VramBytes: 16 * GIB,
      },
    ],
  });
  const profile = await readComputerProfile(deps);
  assert.equal(profile.gpu, null);
  assert.equal(profile.graphicsName, null);
});

test("keeps nvidia-smi on near-equal VRAM and prevents a Windows iGPU from overriding WMI NVIDIA", async () => {
  // nvidia-smi reports usable NVML MiB (8188) while registry/UMA reports nominal 8192 MiB.
  const { deps: smiVsRegDeps } = windowsDeps(
    {
      Manufacturer: "ASUS",
      Model: "TUF Gaming",
      PCSystemType: 1,
      Batteries: 0,
      VideoControllers: [
        {
          Name: "AMD Radeon(TM) Graphics",
          PnpDeviceId: "PCI\\VEN_1002&DEV_164E&SUBSYS_0000\\4&1234",
          ErrorCode: 0,
          VramBytes: 8 * GIB,
        },
      ],
    },
    {
      extra: {
        detectNvidiaGpu: async () => ({
          hasNvidiaGpu: true,
          gpuName: "NVIDIA GeForce RTX 4060",
          vramMb: 8188,
          cudaSupported: true,
        }),
      },
    }
  );
  const smiVsReg = await readComputerProfile(smiVsRegDeps);
  assert.deepEqual(smiVsReg.gpu, { name: "NVIDIA GeForce RTX 4060", vramMb: 8188 });

  // A genuinely larger discrete GPU still wins over a smaller NVIDIA card.
  clearCache();
  const { deps: biggerAmdDeps } = windowsDeps(
    {
      Manufacturer: "ASUS",
      Model: "TUF Gaming",
      PCSystemType: 1,
      Batteries: 0,
      VideoControllers: [
        {
          Name: "AMD Radeon RX 9070",
          PnpDeviceId: "PCI\\VEN_1002&DEV_7550&SUBSYS_0000\\4&1234",
          ErrorCode: 0,
          VramBytes: 16 * GIB,
        },
      ],
    },
    {
      extra: {
        detectNvidiaGpu: async () => ({
          hasNvidiaGpu: true,
          gpuName: "NVIDIA GeForce RTX 3050",
          vramMb: 4096,
          cudaSupported: true,
        }),
      },
    }
  );
  const biggerAmd = await readComputerProfile(biggerAmdDeps);
  assert.deepEqual(biggerAmd.gpu, { name: "AMD Radeon RX 9070", vramMb: 16384 });

  // NVIDIA WMI fallback (vramMb: null) must not be clobbered by a low-VRAM Intel/AMD iGPU.
  clearCache();
  const { deps: wmiVsIgpuDeps } = windowsDeps(
    {
      Manufacturer: "Dell Inc.",
      Model: "XPS 15",
      PCSystemType: 2,
      Batteries: 1,
      VideoControllers: [
        {
          Name: "Intel(R) UHD Graphics 770",
          PnpDeviceId: "PCI\\VEN_8086&DEV_4680&SUBSYS_0000\\3&1234",
          ErrorCode: 0,
          VramBytes: 128 * 2 ** 20,
        },
      ],
    },
    {
      extra: {
        detectNvidiaGpu: async () => ({
          hasNvidiaGpu: true,
          gpuName: "NVIDIA GeForce RTX 4070",
          cudaSupported: true,
          detectionSource: "wmi",
        }),
      },
    }
  );
  const wmiVsIgpu = await readComputerProfile(wmiVsIgpuDeps);
  assert.deepEqual(wmiVsIgpu.gpu, { name: "NVIDIA GeForce RTX 4070", vramMb: null });
  assert.equal(wmiVsIgpu.graphicsName, "NVIDIA GeForce RTX 4070");
});

test("handles Windows iGPU-only VideoControllers, null ErrorCode, blank name, and invalid VramBytes", async () => {
  const { deps: igpuDeps } = windowsDeps({
    Manufacturer: "HP",
    Model: "ProDesk",
    PCSystemType: 1,
    Batteries: 0,
    VideoControllers: [
      {
        Name: "AMD Radeon(TM) Graphics",
        PnpDeviceId: "PCI\\VEN_1002&DEV_164E&SUBSYS_0000\\4&1234",
        ErrorCode: null,
        VramBytes: 512 * 2 ** 20,
      },
    ],
  });
  const igpu = await readComputerProfile(igpuDeps);
  assert.deepEqual(igpu.gpu, { name: "AMD Radeon Graphics", vramMb: 512 });
  assert.equal(igpu.graphicsName, "AMD Radeon Graphics");

  for (const badBytes of [0, -1024, 100, "not-a-number", "", true, null]) {
    clearCache();
    const { deps } = windowsDeps({
      Manufacturer: "HP",
      Model: "ProDesk",
      PCSystemType: 1,
      Batteries: 0,
      VideoControllers: [
        {
          Name: "",
          PnpDeviceId: "PCI\\VEN_1002&DEV_7550&SUBSYS_0000\\4&1234",
          ErrorCode: 0,
          VramBytes: badBytes,
        },
      ],
    });
    const profile = await readComputerProfile(deps);
    assert.deepEqual(profile.gpu, { name: "AMD GPU", vramMb: null }, String(badBytes));
  }
});

test("a GPU read that never answers leaves the graphics unnamed instead of hanging", async () => {
  const { deps } = windowsDeps(
    { Manufacturer: "HP", Model: "HP ProDesk 400 G7", PCSystemType: 1, Batteries: 0 },
    {
      cpuModel: "AMD Ryzen 7 7700 8-Core Processor",
      extra: { getGPUInfo: () => new Promise(() => {}), gpuInfoTimeoutMs: 20 },
    }
  );
  const profile = await readComputerProfile(deps);
  assert.equal(profile.graphicsName, null);
  assert.equal(profile.name, "HP ProDesk 400 G7");
});

test("a Windows tower with integrated graphics reads the active GPU name", async () => {
  const { deps } = windowsDeps(
    {
      Manufacturer: "HP",
      Model: "HP ProDesk 400 G7 Small Form Factor PC",
      PCSystemType: 1,
      Batteries: 0,
    },
    {
      cpuModel: "AMD Ryzen 7 7700 8-Core Processor",
      extra: {
        getGPUInfo: async () => ({
          auxAttributes: {
            glRenderer: "ANGLE (AMD, AMD Radeon Graphics Direct3D11 vs_5_0, D3D11)",
          },
          gpuDevice: [{ vendorId: 0x1002, active: true }],
        }),
      },
    }
  );
  const profile = await readComputerProfile(deps);
  assert.equal(profile.processorName, "AMD Ryzen 7 7700");
  assert.equal(profile.gpu, null);
  assert.equal(profile.graphicsName, "AMD Radeon Graphics");
  assert.equal(profile.formFactor, "desktop");
});

test("a Windows machine with a battery or a mobile chassis type is a laptop", async () => {
  const swift = { Manufacturer: "Acer", Model: "Swift 3" };
  const battery = windowsDeps({ ...swift, PCSystemType: 0, Batteries: 1 });
  assert.equal((await readComputerProfile(battery.deps)).formFactor, "laptop");
  clearCache();
  const mobile = windowsDeps({ ...swift, PCSystemType: 2, Batteries: 0 });
  assert.equal((await readComputerProfile(mobile.deps)).formFactor, "laptop");
});

test("reads a Linux laptop from DMI and the battery directory", async () => {
  const deps = baseDeps({
    fs: fakeFs(
      {
        "/sys/class/dmi/id/sys_vendor": "LENOVO\n",
        "/sys/class/dmi/id/product_name": "21AH00FKUS\n",
        "/sys/class/dmi/id/product_version": "ThinkPad X1 Carbon Gen 10\n",
      },
      { "/sys/class/power_supply": ["AC", "BAT0"] }
    ),
  });
  const profile = await readComputerProfile(deps);
  assert.equal(profile.platform, "linux");
  assert.equal(profile.name, "Lenovo ThinkPad X1 Carbon Gen 10");
  assert.equal(profile.formFactor, "laptop");
});

test("a Linux desktop has no battery and placeholder DMI gives the generic name", async () => {
  const deps = baseDeps({
    fs: fakeFs(
      {
        "/sys/class/dmi/id/sys_vendor": "System manufacturer\n",
        "/sys/class/dmi/id/product_name": "System Product Name\n",
      },
      { "/sys/class/power_supply": ["AC", "ucsi-source-psy-USBC000:001"] }
    ),
  });
  const profile = await readComputerProfile(deps);
  assert.equal(profile.name, null);
  assert.equal(profile.formFactor, "desktop");
});

test("a Linux Mesa renderer drops Mesa and the codename bracket", async () => {
  const renderer =
    "ANGLE (Intel, Mesa Intel(R) UHD Graphics 620 (KBL GT2), " +
    "OpenGL 4.6 (Core Profile) Mesa 23.2.1)";
  const deps = baseDeps({
    getGPUInfo: async () => ({
      auxAttributes: { glRenderer: renderer },
      gpuDevice: [{ vendorId: 0x8086, active: true }],
    }),
  });
  assert.equal((await readComputerProfile(deps)).graphicsName, "Intel UHD Graphics 620");
});

test("reads Linux AMD discrete GPU VRAM from DRM sysfs and strips Mesa driver metadata", async () => {
  const deps = baseDeps({
    fs: fakeFs(
      {
        "/sys/class/drm/card0/device/vendor": "0x8086\n",
        "/sys/class/drm/card1/device/vendor": "0x15ad\n",
        "/sys/class/drm/card1/device/mem_info_vram_total": String(32 * GIB) + "\n",
        "/sys/class/drm/card2/device/vendor": "0x1002\n",
        "/sys/class/drm/card2/device/mem_info_vram_total": String(512 * 2 ** 20) + "\n",
        "/sys/class/drm/card10/device/vendor": "0x1002\n",
        "/sys/class/drm/card10/device/mem_info_vram_total": String(16 * GIB) + "\n",
      },
      {
        "/sys/class/drm": ["card10", "card0", "card0-DP-1", "card1", "card2", "renderD128", "version"],
      }
    ),
    getGPUInfo: async () => ({
      auxAttributes: {
        glRenderer:
          "ANGLE (AMD, AMD Radeon RX 9070 (radeonsi, navi48, LLVM 19.1.7, DRM 3.61), " +
          "OpenGL 4.6 (Core Profile) Mesa 25.0)",
      },
      gpuDevice: [{ vendorId: 0x1002, active: true }],
    }),
  });
  const profile = await readComputerProfile(deps);
  assert.deepEqual(profile.gpu, { name: "AMD Radeon RX 9070", vramMb: 16384 });
  assert.equal(profile.graphicsName, "AMD Radeon RX 9070");
});

test("Linux hybrid GPU does not label an AMD dGPU with the active Intel iGPU or software renderer", async () => {
  const drmFs = fakeFs(
    {
      "/sys/class/drm/card0/device/vendor": "0x8086\n",
      "/sys/class/drm/card1/device/vendor": "0x1002\n",
      "/sys/class/drm/card1/device/mem_info_vram_total": String(16 * GIB) + "\n",
    },
    { "/sys/class/drm": ["card0", "card1"] }
  );

  // Electron compositing on Intel iGPU while AMD dGPU is present in DRM sysfs.
  const hybrid = await readComputerProfile(
    baseDeps({
      fs: drmFs,
      getGPUInfo: async () => ({
        auxAttributes: {
          glRenderer:
            "ANGLE (Intel, Mesa Intel(R) UHD Graphics 620 (KBL GT2), OpenGL 4.6 Mesa 23.2.1)",
        },
        gpuDevice: [{ vendorId: 0x8086, active: true }],
      }),
    })
  );
  assert.deepEqual(hybrid.gpu, { name: "AMD GPU", vramMb: 16384 });
  assert.equal(hybrid.graphicsName, "AMD GPU");

  // Chromium rendering on software llvmpipe or failing getGPUInfo.
  clearCache();
  const software = await readComputerProfile(
    baseDeps({
      fs: drmFs,
      getGPUInfo: async () => ({
        auxAttributes: { glRenderer: "ANGLE (Mesa, llvmpipe (LLVM 18.1.3), OpenGL 4.5)" },
        gpuDevice: [{ vendorId: 0x1002, active: true }],
      }),
    })
  );
  assert.deepEqual(software.gpu, { name: "AMD GPU", vramMb: 16384 });
  assert.equal(software.graphicsName, "AMD GPU");

  clearCache();
  const noGpuInfo = await readComputerProfile(baseDeps({ fs: drmFs }));
  assert.deepEqual(noGpuInfo.gpu, { name: "AMD GPU", vramMb: 16384 });
  assert.equal(noGpuInfo.graphicsName, "AMD GPU");

  // Linux NVIDIA via nvidia-smi alongside an AMD 512 MB iGPU in DRM sysfs.
  clearCache();
  const linuxNvidia = await readComputerProfile(
    baseDeps({
      fs: fakeFs(
        {
          "/sys/class/drm/card0/device/vendor": "0x1002\n",
          "/sys/class/drm/card0/device/mem_info_vram_total": String(512 * 2 ** 20) + "\n",
        },
        { "/sys/class/drm": ["card0"] }
      ),
      detectNvidiaGpu: async () => ({
        hasNvidiaGpu: true,
        gpuName: "NVIDIA GeForce RTX 4080",
        vramMb: 16376,
        cudaSupported: true,
      }),
    })
  );
  assert.deepEqual(linuxNvidia.gpu, { name: "NVIDIA GeForce RTX 4080", vramMb: 16376 });
});

test("usable memory snaps back up to the installed size it came from", async () => {
  // Firmware and integrated graphics reserve part of it on Windows and Linux
  for (const [usableGib, installed] of [
    [15.7, 16],
    [15.3, 16],
    [13.9, 16],
    [7.4, 8],
    [6.9, 8],
    [11.6, 12],
    [31.2, 32],
  ]) {
    clearCache();
    const profile = await readComputerProfile(
      baseDeps({ os: fakeOs({ totalmem: usableGib * GIB }) })
    );
    assert.equal(profile.memoryGb, installed, `${usableGib} GiB usable`);
  }
});

test("memory no installed size is close to keeps its own rounding", () => {
  // A VM given 10 GB is not a 12 GB computer
  assert.equal(installedMemoryGb(10 * GIB), 10);
  assert.equal(installedMemoryGb(0), 0);
});

test("a Mac's memory is its exact size, never snapped up", async () => {
  const { deps } = macDeps(
    { machine_name: "MacBook Pro", chip_type: "Apple M3 Pro" },
    { totalmem: 18 * GIB }
  );
  assert.equal((await readComputerProfile(deps)).memoryGb, 18);
});

test("Windows reads its installed memory modules over the usable figure", async () => {
  const { deps } = windowsDeps(
    {
      Manufacturer: "LENOVO",
      Model: "82SB",
      PCSystemType: 2,
      Version: "IdeaPad 5",
      Batteries: 1,
      InstalledMemory: 16 * GIB,
    },
    { totalmem: 13.4 * GIB }
  );
  assert.equal((await readComputerProfile(deps)).memoryGb, 16);
});

test("the system languages are every preferred tag, with en as the fallback", async () => {
  const read = async (getPreferredSystemLanguages) => {
    clearCache();
    return (await readComputerProfile(baseDeps({ getPreferredSystemLanguages }))).systemLanguages;
  };
  assert.deepEqual(await read(() => ["pt-BR", "en-US"]), ["pt-BR", "en-US"]);
  assert.deepEqual(await read(() => ["zh-Hant-TW"]), ["zh-Hant-TW"]);
  assert.deepEqual(await read(() => ["de_DE"]), ["de-DE"]);
  assert.deepEqual(await read(() => ["pt_BR.UTF-8", "C"]), ["pt-BR"]);
  assert.deepEqual(await read(() => []), ["en"]);
  assert.deepEqual(await read(() => [""]), ["en"]);
  assert.deepEqual(await read(() => ["C"]), ["en"]);
  assert.deepEqual(await read(() => ["POSIX"]), ["en"]);
  assert.deepEqual(await read(() => ["C.UTF-8"]), ["en"]);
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
  const reject = async () => {
    throw new Error("boom");
  };
  const failing = {
    getGPUInfo: reject,
    detectNvidiaGpu: reject,
    getParakeetCapability: boom,
    getPreferredSystemLanguages: boom,
    os: { totalmem: boom, cpus: boom },
    fs: fakeFs(),
  };

  // system_profiler errors (the Intel Mac path also asks Electron for a GPU)
  const mac = await readComputerProfile(
    baseDeps({ ...failing, platform: "darwin", arch: "x64", execFileImpl: makeExec().execFileImpl })
  );
  // PowerShell times out
  clearCache();
  const timedOut = Object.assign(new Error("timed out"), { killed: true, signal: "SIGTERM" });
  const win = await readComputerProfile(
    baseDeps({
      ...failing,
      platform: "win32",
      execFileImpl: makeExec({ powershell: { error: timedOut } }).execFileImpl,
    })
  );
  // /sys unreadable
  clearCache();
  const linux = await readComputerProfile(baseDeps({ ...failing, platform: "linux" }));

  for (const profile of [mac, win, linux]) {
    assert.equal(profile.name, null);
    assert.equal(profile.graphicsName, null);
    assert.equal(profile.gpu, null);
    assert.equal(profile.appleChip, null);
    assert.equal(profile.formFactor, "desktop");
    assert.equal(profile.processorName, "");
    assert.equal(profile.memoryGb, 0);
    assert.equal(profile.parakeetSupported, false);
    assert.deepEqual(profile.systemLanguages, ["en"]);
  }
  assert.deepEqual(
    [mac.platform, win.platform, linux.platform, mac.arch],
    ["darwin", "win32", "linux", "x64"]
  );
});

test("garbled output from the system tools degrades the same way", async () => {
  const exec = makeExec({
    system_profiler: { stdout: "not json" },
    powershell: { stdout: "{ truncated" },
  });
  for (const platform of ["darwin", "win32"]) {
    clearCache();
    const profile = await readComputerProfile(
      baseDeps({ platform, arch: "x64", execFileImpl: exec.execFileImpl })
    );
    assert.equal(profile.name, null);
    assert.equal(profile.formFactor, "desktop");
  }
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

test("readActiveGpu gives the active device with its vendor and name", async () => {
  const gpu = await readActiveGpu({
    getGPUInfo: async () => ({
      auxAttributes: { glRenderer: "ANGLE (Intel, Intel UHD Graphics 620 Direct3D11, D3D11)" },
      gpuDevice: [
        { vendorId: 0x10de, active: false },
        { vendorId: 0x8086, active: true },
      ],
    }),
  });
  assert.deepEqual(gpu, { vendorId: 0x8086, deviceName: "Intel UHD Graphics 620 Direct3D11" });
});

test("readActiveGpu keeps a name that holds its own brackets", async () => {
  const gpu = await readActiveGpu({
    getGPUInfo: async () => ({
      auxAttributes: {
        glRenderer:
          "ANGLE (Intel, Intel(R) UHD Graphics 620 (0x00005917) Direct3D11 vs_5_0 ps_5_0, D3D11)",
      },
      gpuDevice: [{ vendorId: 0x8086, active: true }],
    }),
  });
  assert.equal(gpu.deviceName, "Intel(R) UHD Graphics 620 (0x00005917) Direct3D11 vs_5_0 ps_5_0");
});

test("readActiveGpu falls back to the vendor name and never throws", async () => {
  const vendorOnly = await readActiveGpu({
    getGPUInfo: async () => ({ gpuDevice: [{ vendorId: 0x1002 }] }),
  });
  assert.deepEqual(vendorOnly, { vendorId: 0x1002, deviceName: "AMD" });
  assert.equal(await readActiveGpu({ getGPUInfo: async () => ({ gpuDevice: [] }) }), null);
  assert.equal(await readActiveGpu({ getGPUInfo: async () => ({}) }), null);
  assert.equal(
    await readActiveGpu({
      getGPUInfo: async () => {
        throw new Error("gpu process crashed");
      },
    }),
    null
  );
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
