const test = require("node:test");
const assert = require("node:assert/strict");

const registry = require("../../src/models/modelRegistryData.json");
const languageRegistry = require("../../src/config/languageRegistry.json");
const table = require("../../src/models/localSetupTable.json");

const load = () => import("../../src/config/localSetup.ts");

const mac = (o) => ({
  platform: "darwin",
  arch: "arm64",
  name: "MacBook Pro",
  formFactor: "laptop",
  processorName: "Apple M5 Pro",
  appleChip: { generation: 5, tier: "Pro" },
  memoryGb: 48,
  graphicsName: null,
  gpu: null,
  parakeetSupported: true,
  systemLanguages: ["en"],
  ...o,
});
const pc = (o) => ({
  platform: "win32",
  arch: "x64",
  name: null,
  formFactor: "laptop",
  processorName: "Intel Core i5-1235U",
  appleChip: null,
  memoryGb: 16,
  graphicsName: "Intel Iris Xe",
  gpu: null,
  parakeetSupported: true,
  systemLanguages: ["en"],
  ...o,
});
const rtx = { name: "NVIDIA GeForce RTX 4060", vramMb: 8188 };
const rx9070 = { name: "AMD Radeon RX 9070", vramMb: 16384 };
const arc = { name: "Intel Arc B580 Graphics", vramMb: 12288 };

const UNMANAGED = { status: "unmanaged", policy: null, appVersion: null };
const managed = ({
  llmModes = ["openwhispr", "local"],
  agentEnabled = true,
  speechModels,
  textModels,
} = {}) => ({
  status: "managed",
  appVersion: "1.0.0",
  policy: {
    version: 1,
    transcription: {
      allowedModes: ["openwhispr", "local"],
      allowedByokProviders: [],
      ...(speechModels ? { allowedLocalModels: speechModels } : {}),
    },
    llm: {
      allowedModes: llmModes,
      allowedByokProviders: [],
      allowedEnterpriseProviders: [],
      ...(textModels ? { allowedLocalModels: textModels } : {}),
    },
    features: { agentEnabled, webSearchEnabled: true },
    sharing: { externalLinkSharing: "allowed" },
    dataRetention: {
      audioRetentionMaxDays: null,
      localHistoryMode: "user_choice",
      cloudBackupAllowed: true,
    },
    minAppVersion: null,
  },
});

async function plan(profile, extra = {}) {
  const { buildLocalSetupPlan } = await load();
  return buildLocalSetupPlan({
    profile,
    spokenLanguages: ["en-US"],
    policy: UNMANAGED,
    ...extra,
  });
}
const row = (p, id) => p.rows.find((r) => r.id === id);
const labels = (p) => p.rows.map((r) => r.label);

test("classifies the §8 machine types", async () => {
  const { classifyMachine } = await load();
  const c = classifyMachine;
  assert.equal(c(mac({})), "mac-m5-pro");
  assert.equal(c(mac({ memoryGb: 24 })), "mac-m5-pro"); // by chip, not memory band
  assert.equal(c(mac({ appleChip: { generation: 4, tier: "Pro" } })), "mac-m4-pro");
  assert.equal(c(mac({ appleChip: { generation: 2, tier: "" }, memoryGb: 64 })), "mac-m2");
  assert.equal(c(mac({ appleChip: { generation: 4, tier: "Max" } })), "mac-m4-max");
  // an Ultra takes its generation's Max row
  assert.equal(c(mac({ appleChip: { generation: 2, tier: "Ultra" } })), "mac-m2-max");
  // a chip not in the table yet takes the newest listed one of its tier
  assert.equal(c(mac({ appleChip: { generation: 6, tier: "" } })), "mac-m5");
  assert.equal(c(mac({ appleChip: { generation: 7, tier: "Max" } })), "mac-m5-max");
  assert.equal(c(mac({ appleChip: { generation: 6, tier: "Ultra" } })), "mac-m5-max");
  // a tier the table doesn't know
  assert.equal(c(mac({ appleChip: { generation: 4, tier: "Nano" } })), "mac-16-plus");
  assert.equal(c(mac({ appleChip: { generation: 1, tier: "" }, memoryGb: 8 })), "mac-under-16");
  // Intel Mac (never classified as pc-gpu even with discrete VRAM)
  assert.equal(c(mac({ arch: "x64", appleChip: null, memoryGb: 16 })), "pc-16-plus");
  assert.equal(c(mac({ arch: "x64", appleChip: null, memoryGb: 16, gpu: rx9070 })), "pc-16-plus");
  assert.equal(c(pc({ memoryGb: 8 })), "pc-under-16");
  assert.equal(c(pc({ gpu: rtx })), "pc-gpu");
  assert.equal(c(pc({ memoryGb: 32, gpu: rx9070 })), "pc-gpu");
  assert.equal(c(pc({ gpu: arc })), "pc-gpu");
  // An arch with no Vulkan graphics pack stays CPU-classified
  assert.equal(c(pc({ arch: "arm64", gpu: rx9070 })), "pc-16-plus");
  assert.equal(c(pc({ gpu: { name: "NVIDIA GeForce MX450", vramMb: 2048 } })), "pc-16-plus");
  assert.equal(c(pc({ gpu: { name: "AMD Radeon Graphics", vramMb: 512 } })), "pc-16-plus");
  const gtx = { name: "NVIDIA GeForce GTX 1650", vramMb: null };
  assert.equal(c(pc({ memoryGb: 8, gpu: gtx })), "pc-under-16");
  const linux = pc({ platform: "linux", gpu: { name: "RTX 3080", vramMb: 10240 } });
  assert.equal(c(linux), "pc-gpu");
  assert.equal(c(pc({ platform: "linux", gpu: rx9070 })), "pc-gpu");
});

test("language pick follows design §6.2 and call 4", async () => {
  const { pickDictationModel } = await load();
  const m = (langs, p = mac({})) => pickDictationModel(langs, p).modelId;
  assert.equal(m(["en-US"]), "openwhispr-ribbon-1");
  assert.equal(m(["en-GB", "de"]), "openwhispr-ribbon-1");
  assert.equal(m(["pt-BR"]), "openwhispr-ribbon-1");
  assert.equal(m(["hi"]), "nemotron-3.5-asr-streaming-0.6b");
  assert.equal(m(["hi", "en-US"]), "nemotron-3.5-asr-streaming-0.6b");
  assert.equal(m(["hi", "fr"]), "small");
  assert.equal(m(["es", "ja"]), "cohere-transcribe-2.0-nano");
  assert.equal(m(["zh-TW"]), "cohere-transcribe-2.0-nano");
  assert.equal(m(["en-US", "zh-CN"]), "cohere-transcribe-2.0-nano");
  assert.equal(m(["ar"]), "cohere-transcribe-2.0-nano");
  assert.equal(m(["ko", "vi"]), "cohere-transcribe-2.0-nano");
  // European languages shared with Cohere still stay on Ribbon 1
  assert.equal(m(["el", "pl"]), "openwhispr-ribbon-1");
  // Mixed Russian + Japanese: neither Ribbon 1 nor Cohere covers both, so Whisper detects
  assert.equal(m(["ru", "ja"]), "small");
  // Intel Mac has no onnxruntime-node darwin/x64 binding, so Cohere 2 Nano falls back to Whisper
  assert.equal(m(["ja"], mac({ arch: "x64", appleChip: null })), "small");
  assert.equal(m(["nb"]), "small"); // Norwegian: whisper yes, Parakeet v3 / Ribbon / Cohere no
  assert.equal(m([]), "openwhispr-ribbon-1");
  assert.equal(m(["auto"]), "openwhispr-ribbon-1");
  // a language no local model knows goes to Whisper, never the English/European model
  assert.equal(m(["xx-unsupported"]), "small");
  assert.equal(m(["yue"]), "small");
  assert.equal(m(["fil-PH"]), "small"); // Filipino is Whisper's Tagalog
  // macOS before 15.5
  assert.equal(m(["en-US"], mac({ parakeetSupported: false })), "small");
  assert.equal(pickDictationModel(["en-US"], mac({ parakeetSupported: false })).group, "olderMac");
  assert.equal(pickDictationModel(["en-GB", "de"], mac({})).group, "european");
  assert.equal(pickDictationModel(["zh-TW"], mac({})).group, "cohere");
});

test("selects a supported local model, falling back to Whisper auto-detection for cloud-only languages", async () => {
  const { pickDictationModel } = await load();
  for (const { code, whisper } of languageRegistry.languages) {
    if (code === "auto") continue;
    const base = code.split("-")[0].toLowerCase();
    const { modelId } = pickDictationModel([code], mac({}));
    const hasLocalModel =
      whisper ||
      Object.values(registry.parakeetModels).some((model) =>
        model.supportedLanguages?.includes(base)
      );
    if (!hasLocalModel) {
      assert.equal(modelId, table.models.dictation.other, code);
      continue;
    }
    const parakeet = registry.parakeetModels[modelId];
    const ok =
      (parakeet && (parakeet.supportedLanguages || []).includes(base)) ||
      (registry.whisperModels[modelId] && whisper === true);
    assert.ok(ok, `${code} → ${modelId}`);
  }
});

test("each table machine gets its table labels", async () => {
  const cases = [
    // Too slow as well, but too little memory is the reason the user can act on.
    [pc({ memoryGb: 8 }), "pc-under-16", ["fast", "slower", "unavailable"], "memory"],
    [pc({}), "pc-16-plus", ["fast", "slower", "unavailable"], "tooSlow"],
    [pc({ gpu: rtx }), "pc-gpu", ["fast", "fast", "slower"], undefined],
    [pc({ memoryGb: 32, gpu: rx9070 }), "pc-gpu", ["fast", "fast", "slower"], undefined],
    [mac({ memoryGb: 8 }), "mac-under-16", ["fast", "unavailable", "unavailable"], "memory"],
    [mac({ appleChip: null }), "mac-16-plus", ["fast", "slower", "unavailable"], "tooSlow"],
    [mac({}), "mac-m5-pro", ["fast", "fast", "slower"], undefined],
    [mac({ appleChip: { generation: 1, tier: "" } }), "mac-m1", ["fast", "slower", "unavailable"]],
    [
      mac({ appleChip: { generation: 4, tier: "Pro" } }),
      "mac-m4-pro",
      ["fast", "fast", "unavailable"],
    ],
    [mac({ appleChip: { generation: 5, tier: "" } }), "mac-m5", ["fast", "fast", "slower"]],
    [mac({ appleChip: { generation: 5, tier: "Max" } }), "mac-m5-max", ["fast", "fast", "slower"]],
  ];
  for (const [profile, machineType, expected, assistantReason] of cases) {
    const p = await plan(profile);
    assert.equal(p.machineType, machineType);
    assert.deepEqual(labels(p), expected, machineType);
    if (assistantReason) assert.equal(row(p, "assistant").reason, assistantReason, machineType);
    if (machineType !== "pc-gpu") assert.equal(p.graphicsPack, null, machineType);
  }
  assert.deepEqual((await plan(pc({ gpu: rtx }))).graphicsPack, {
    kind: "llamaVulkan",
    id: "llama-vulkan",
    bytes: table.graphicsPackBytes["win32-x64"],
  });
  assert.deepEqual((await plan(pc({ memoryGb: 32, gpu: rx9070 }))).graphicsPack, {
    kind: "llamaVulkan",
    id: "llama-vulkan",
    bytes: table.graphicsPackBytes["win32-x64"],
  });
  const linux = await plan(pc({ platform: "linux", gpu: rtx }));
  assert.equal(linux.graphicsPack.bytes, table.graphicsPackBytes["linux-x64"]);
});

test("dictation names the spoken languages no local model transcribes", async () => {
  const bodo = await plan(mac({}), { spokenLanguages: ["en-IN", "brx", "or"] });
  assert.equal(row(bodo, "dictation").modelId, table.models.dictation.other);
  assert.deepEqual(row(bodo, "dictation").line, {
    key: "languageNotLocal",
    languages: ["brx", "or"],
  });
  assert.equal(row(await plan(mac({})), "dictation").line, null);
});

test("rows follow memory needs on top of the table, per platform", async () => {
  const mac8 = await plan(mac({ memoryGb: 8 }));
  assert.equal(row(mac8, "cleanup").reason, "memory");
  assert.equal(row(mac8, "assistant").reason, "memory");
  assert.deepEqual(row(mac8, "cleanup").line, {
    key: "notEnoughMemory",
    model: "OpenWhispr Text Edit 2B",
    neededGb: 16,
    haveGb: 8,
  });
  const { enabledDownloads } = await load();
  const mac8Downloads = enabledDownloads(mac8, { cleanup: true, assistant: true });
  assert.deepEqual(
    mac8Downloads.map((d) => d.rowId),
    ["dictation"]
  );

  const pc8 = await plan(pc({ memoryGb: 8 }));
  assert.equal(row(pc8, "cleanup").label, "slower");

  const gpu8 = await plan(pc({ memoryGb: 8, gpu: rtx }));
  assert.equal(gpu8.machineType, "pc-gpu");
  assert.equal(row(gpu8, "assistant").label, "unavailable");
  assert.equal(row(gpu8, "assistant").reason, "memory");
  assert.equal(row(gpu8, "assistant").line.neededGb, 16);

  const pc6 = await plan(pc({ memoryGb: 6 }));
  assert.equal(row(pc6, "cleanup").reason, "memory");
  assert.equal(row(pc6, "cleanup").line.neededGb, 8);
  assert.equal(row(pc6, "cleanup").line.haveGb, 6);

  const intelMac8 = await plan(mac({ arch: "x64", appleChip: null, memoryGb: 8 }));
  assert.equal(intelMac8.machineType, "pc-under-16");
  assert.equal(row(intelMac8, "cleanup").reason, "memory");
  assert.equal(row(intelMac8, "cleanup").line.neededGb, 16);
});

test("Whisper Small on a PC reads slower, other languages on a Mac don't", async () => {
  const nb = { spokenLanguages: ["nb"] };
  const pcNb = row(await plan(pc({}), nb), "dictation");
  assert.equal(pcNb.modelId, "small");
  assert.equal(pcNb.label, "slower");
  const pcJa = row(await plan(pc({}), { spokenLanguages: ["ja"] }), "dictation");
  assert.equal(pcJa.modelId, "cohere-transcribe-2.0-nano");
  assert.equal(pcJa.label, "fast");
  assert.equal(row(await plan(pc({})), "dictation").label, "fast");
  const macNb = row(await plan(mac({ appleChip: null }), nb), "dictation");
  assert.equal(macNb.label, "fast");
});

test("rows quote no seconds: only an organisation or memory reason gets a line", async () => {
  const machines = [
    mac({}),
    mac({ appleChip: null }),
    mac({ appleChip: { generation: 1, tier: "" } }),
    mac({ parakeetSupported: false }),
    pc({}),
    pc({ gpu: rtx }),
    pc({ memoryGb: 32, gpu: rx9070 }),
  ];
  for (const profile of machines) {
    for (const r of (await plan(profile)).rows) {
      assert.equal(r.line, null, `${profile.processorName} ${r.id}`);
    }
  }
  const slow = row(await plan(pc({})), "assistant");
  assert.equal(slow.label, "unavailable");
  assert.equal(slow.reason, "tooSlow");
});

test("cleanup starts off on processor-only PCs and on everywhere else", async () => {
  const starts = async (profile) => (await plan(profile)).startingSwitches;
  assert.deepEqual(await starts(pc({})), { cleanup: false, assistant: true });
  assert.deepEqual(await starts(pc({ memoryGb: 8 })), { cleanup: false, assistant: true });
  assert.deepEqual(await starts(pc({ gpu: rtx })), { cleanup: true, assistant: true });
  assert.deepEqual(await starts(pc({ memoryGb: 32, gpu: rx9070 })), {
    cleanup: true,
    assistant: true,
  });
  assert.deepEqual(await starts(mac({})), { cleanup: true, assistant: true });
  assert.deepEqual(await starts(mac({ appleChip: { generation: 2, tier: "" } })), {
    cleanup: true,
    assistant: true,
  });
  // Off is a start, not a block: the row is still offered.
  assert.equal(row(await plan(pc({})), "cleanup").label, "slower");

  const { fitLocalSetupToSpace } = await load();
  const p = await plan(pc({}));
  assert.deepEqual(fitLocalSetupToSpace(p, {}, space(100)).switches, {
    cleanup: false,
    assistant: true,
  });
  assert.deepEqual(fitLocalSetupToSpace(p, { cleanup: true }, space(100)).switches, {
    cleanup: true,
    assistant: true,
  });
});

test("rows carry the registry name, icon and download", async () => {
  const p = await plan(mac({}), { spokenLanguages: ["de"] });
  const dictation = row(p, "dictation");
  assert.equal(dictation.modelId, "openwhispr-ribbon-1");
  assert.equal(dictation.modelName, "Ribbon 1");
  assert.equal(dictation.providerIcon, "openwhispr");
  assert.deepEqual(dictation.download, {
    kind: "parakeet",
    id: "openwhispr-ribbon-1",
    bytes: registry.parakeetModels["openwhispr-ribbon-1"].expectedSizeBytes,
  });
  const en = row(await plan(mac({})), "dictation");
  assert.equal(en.providerIcon, "openwhispr");
  assert.equal(en.download.bytes, registry.parakeetModels["openwhispr-ribbon-1"].expectedSizeBytes);
  const whisper = row(await plan(mac({ parakeetSupported: false })), "dictation");
  assert.equal(whisper.providerIcon, "openai");
  assert.equal(whisper.download.kind, "whisper");
  assert.equal(whisper.download.bytes, registry.whisperModels.small.expectedSizeBytes);
  const cleanup = row(p, "cleanup");
  assert.equal(cleanup.providerIcon, "openwhispr-local");
  assert.deepEqual(cleanup.download, {
    kind: "llm",
    id: "openwhispr-text-edit-2b-v1-q4_k_m",
    bytes: 1274396960,
  });
  assert.deepEqual(
    p.rows.map((r) => r.id),
    ["dictation", "cleanup", "assistant"]
  );
});

test("a guest's second system language counts: an English-only model can't dictate it", async () => {
  const bilingual = await plan(mac({ systemLanguages: ["en-US", "de-DE"] }), {
    spokenLanguages: [],
  });
  assert.deepEqual(bilingual.languages, ["en", "de"]);
  assert.deepEqual(bilingual.languageTags, ["en", "de"]);
  assert.equal(row(bilingual, "dictation").modelId, "openwhispr-ribbon-1");

  const regions = await plan(mac({ systemLanguages: ["en-US", "en-GB"] }), { spokenLanguages: [] });
  assert.equal(row(regions, "dictation").modelId, "openwhispr-ribbon-1");

  // A language no local model lists still counts: Whisper detects it, a narrower model can't.
  for (const systemLanguages of [
    ["en-IN", "bn-IN"],
    ["de", "ka"],
    ["hi", "te"],
  ]) {
    const p = await plan(mac({ systemLanguages }), { spokenLanguages: [] });
    assert.equal(row(p, "dictation").modelId, "small", systemLanguages.join(" + "));
  }
  assert.deepEqual(
    (await plan(mac({ systemLanguages: ["zh-TW"] }), { spokenLanguages: [] })).languageTags,
    ["zh-Hant"]
  );
});

test("languages fall back to the system language", async () => {
  const guest = await plan(mac({ systemLanguages: ["cy"] }), { spokenLanguages: [] });
  assert.deepEqual(guest.languages, ["cy"]);
  assert.equal(row(guest, "dictation").modelId, "small");
  const spoken = await plan(mac({ systemLanguages: ["cy"] }), {
    spokenLanguages: ["pt-BR", "auto"],
  });
  assert.deepEqual(spoken.languages, ["pt"]);
  assert.equal(row(spoken, "dictation").modelId, "openwhispr-ribbon-1");
});

test("the plan names Chinese by its script and every other language by its base", async () => {
  const tags = async (spokenLanguages, systemLanguage = "en") =>
    (await plan(mac({ systemLanguages: [systemLanguage] }), { spokenLanguages })).languageTags;
  assert.deepEqual(await tags(["zh-TW"]), ["zh-Hant"]);
  assert.deepEqual(await tags(["zh-CN", "en-US", "en-GB"]), ["zh-Hans", "en"]);
  assert.deepEqual(await tags(["nb", "auto"]), ["no"]);
  assert.deepEqual(await tags([], "de"), ["de"]);
  // The pick still works from base codes.
  assert.deepEqual((await plan(mac({}), { spokenLanguages: ["zh-TW"] })).languages, ["zh"]);
});

test("policy hides rows", async () => {
  const noLocalLlm = await plan(mac({}), { policy: managed({ llmModes: ["openwhispr"] }) });
  assert.deepEqual(
    noLocalLlm.rows.map((r) => r.id),
    ["dictation"]
  );
  const noAgent = await plan(mac({}), { policy: managed({ agentEnabled: false }) });
  assert.deepEqual(
    noAgent.rows.map((r) => r.id),
    ["dictation", "cleanup"]
  );
  const allowed = await plan(mac({}), { policy: managed() });
  assert.deepEqual(
    allowed.rows.map((r) => r.id),
    ["dictation", "cleanup", "assistant"]
  );
});

test("an allow-list leaves out the text rows it doesn't approve", async () => {
  const p = await plan(mac({}), { policy: managed({ textModels: [table.models.cleanup] }) });
  assert.deepEqual(
    p.rows.map((r) => r.id),
    ["dictation", "cleanup"]
  );
});

test("an allow-list that leaves out the table's dictation pick decides dictation", async () => {
  const approved = await plan(mac({}), {
    policy: managed({ speechModels: ["parakeet-tdt-0.6b-v3", "small"] }),
  });
  assert.equal(row(approved, "dictation").modelId, "parakeet-tdt-0.6b-v3");
  assert.deepEqual(row(approved, "dictation").line, { key: "requiredByOrganization" });

  // Prefers a model that covers the languages, and one this computer can run.
  const japanese = await plan(mac({}), {
    spokenLanguages: ["ja"],
    policy: managed({ speechModels: ["parakeet-unified-en-0.6b", "small"] }),
  });
  assert.equal(row(japanese, "dictation").modelId, "small");
  const olderMac = await plan(mac({ parakeetSupported: false }), {
    policy: managed({ speechModels: ["parakeet-tdt-0.6b-v3", "base"] }),
  });
  assert.equal(row(olderMac, "dictation").modelId, "base");

  const kept = await plan(mac({}), {
    policy: managed({ speechModels: [table.models.dictation.english] }),
  });
  assert.equal(row(kept, "dictation").modelId, table.models.dictation.english);
  assert.equal(row(kept, "dictation").line, null);
});

test("an allow-list with nothing this computer can run leaves dictation unavailable", async () => {
  const { enabledDownloads } = await load();
  const { isLocalModelAllowedByPolicy } = await import("../../src/stores/policyRules.ts");
  for (const [label, profile, speechModels] of [
    [
      "Parakeet only, on a Mac that can't run it",
      mac({ parakeetSupported: false }),
      ["parakeet-tdt-0.6b-v3"],
    ],
    [
      "Cohere 2 Nano only, on an Intel Mac without onnxruntime-node",
      mac({ arch: "x64", appleChip: null }),
      ["cohere-transcribe-2.0-nano"],
    ],
    ["an empty list", mac({}), []],
    ["ids this build doesn't know", mac({}), ["not-a-model"]],
  ]) {
    const policy = managed({ speechModels });
    const p = await plan(profile, { policy });
    const dictation = row(p, "dictation");
    assert.equal(dictation.label, "unavailable", label);
    assert.equal(dictation.reason, "organization", label);
    assert.deepEqual(dictation.line, { key: "organizationModelsUnrunnable" }, label);
    // Never offered for download, since the policy would refuse it.
    assert.equal(isLocalModelAllowedByPolicy(policy, "transcription", dictation.modelId), false);
    assert.ok(
      enabledDownloads(p, { cleanup: true, assistant: true }).every((r) => r.rowId !== "dictation"),
      label
    );
  }
});

test("the Local card's minimum is dictation alone, since the rest trims to fit", async () => {
  const { localSetupMinimumSpaceGb, enabledDownloads } = await load();
  const p = await plan(mac({}));
  const dictation = enabledDownloads(p, { cleanup: false, assistant: false })[0].items;
  const installedBytes = dictation.reduce((sum, item) => sum + item.bytes, 0);
  const gb = localSetupMinimumSpaceGb(p);
  assert.equal(gb, Math.max(1, Math.ceil(installedBytes / 1e9)));
  assert.equal(gb, 1, "about 0.5–0.6 GB on disk for English dictation, rounded up to 1 GB");
  // A PC's pack rides on a text row, so it doesn't count either.
  assert.equal(localSetupMinimumSpaceGb(await plan(pc({ gpu: rtx }))), 1);
  // No dictation to download (the organization's models can't run here): no figure, not 0 GB.
  const blocked = await plan(mac({}), { policy: managed({ speechModels: [] }) });
  assert.equal(localSetupMinimumSpaceGb(blocked), undefined);
});

test("Cloud is only recommendable where the policy allows an off-device service", async () => {
  assert.equal((await plan(mac({}))).cloudAllowed, true);
  assert.equal((await plan(mac({}), { policy: managed() })).cloudAllowed, true);
  assert.equal(
    (await plan(mac({}), { policy: managed({ llmModes: ["local"] }) })).cloudAllowed,
    false
  );
});

test("a policy that keeps AI models off the device says chat and notes run where it chose", async () => {
  // Policy clamps a local chat or notes scope to its allowed mode, Cloud here.
  assert.equal(
    (await plan(mac({}), { policy: managed({ llmModes: ["openwhispr"] }) })).organizationRunsText,
    true
  );
  assert.equal((await plan(mac({}), { policy: managed() })).organizationRunsText, false);
  assert.equal((await plan(mac({}))).organizationRunsText, false);
  // Nothing allowed at all: no AI runs anywhere, so there is nothing to point at.
  assert.equal(
    (await plan(mac({}), { policy: managed({ llmModes: [] }) })).organizationRunsText,
    false
  );
});

test("an organisation-required speech model replaces the pick", async () => {
  const p = await plan(mac({}), { requiredSpeechModelId: "parakeet-tdt-0.6b-v3" });
  const dictation = row(p, "dictation");
  assert.equal(dictation.modelId, "parakeet-tdt-0.6b-v3");
  assert.equal(dictation.modelName, "Parakeet TDT 0.6B");
  assert.equal(dictation.label, null);
  assert.deepEqual(dictation.line, { key: "requiredByOrganization" });
  assert.equal(dictation.download.kind, "parakeet");
  const unknown = row(await plan(mac({}), { requiredSpeechModelId: "not-a-model" }), "dictation");
  assert.equal(unknown.modelId, "openwhispr-ribbon-1");
  const whisper = row(await plan(pc({}), { requiredSpeechModelId: "base" }), "dictation");
  assert.equal(whisper.download.kind, "whisper");
  assert.equal(whisper.providerIcon, "openai");
});

test("unknown and partial profiles take the cautious row", async () => {
  const { classifyMachine } = await load();
  const unread = mac({ processorName: "", appleChip: null });
  assert.equal(classifyMachine(unread), "mac-16-plus");
  assert.equal(classifyMachine({ ...unread, memoryGb: 8 }), "mac-under-16");
  assert.equal(classifyMachine({ ...unread, memoryGb: 0 }), "mac-under-16");
  const intel = mac({ arch: "x64", processorName: "", appleChip: null });
  assert.equal(classifyMachine(intel), "pc-16-plus");
  assert.equal(classifyMachine(pc({ memoryGb: 0 })), "pc-under-16");
  const blank = pc({ memoryGb: 0, processorName: "", graphicsName: null });
  assert.equal(classifyMachine(blank), "pc-under-16");
  const p = await plan(pc({ memoryGb: 0 }));
  assert.equal(row(p, "cleanup").reason, "memoryUnread");
  assert.deepEqual(row(p, "cleanup").line, {
    key: "memoryUnread",
    model: row(p, "cleanup").modelName,
    neededGb: 8,
  });
  assert.equal(row(p, "assistant").reason, "tooSlow");
});

test("sizes match what Settings shows", async () => {
  const { rowSizeLabel } = await load();
  const size = async (profile, langs) =>
    rowSizeLabel(row(await plan(profile, { spokenLanguages: langs }), "dictation"), null);
  assert.equal(await size(mac({}), ["en-US"]), "509 MB");
  // Display metadata is pinned to the signed publication; reservations use archive bytes below.
  assert.equal(
    await size(mac({}), ["de"]),
    registry.parakeetModels[table.models.dictation.european].size.replace("MB", " MB")
  );
  assert.equal(await size(mac({}), ["ja"]), "482 MB");
  assert.equal(await size(mac({}), ["nb"]), "466 MB");
  assert.equal(await size(mac({}), ["hi"]), "650 MB");
  const p = await plan(pc({ gpu: rtx }));
  assert.equal(rowSizeLabel(row(p, "cleanup"), null), "1.3 GB");
  assert.equal(rowSizeLabel(row(p, "assistant"), null), "2.7 GB");
  assert.equal(rowSizeLabel(row(p, "cleanup"), p.graphicsPack), "1.2 GB");
  // The real pack hides in the rounding; a larger one shows it is folded in.
  const bigPack = { ...p.graphicsPack, bytes: 0.5 * 2 ** 30 };
  assert.equal(rowSizeLabel(row(p, "cleanup"), bigPack), "1.7 GB");
});

test("speech download reservations use the expected archive bytes", async () => {
  const picks = new Set(Object.values(table.models.dictation));
  for (const id of picks) {
    const model = registry.parakeetModels[id] || registry.whisperModels[id];
    assert.ok(model, id);
    if (!model.expectedSizeBytes) continue;
    const selected = row(await plan(mac({}), { requiredSpeechModelId: id }), "dictation");
    assert.equal(selected.download.bytes, model.expectedSizeBytes, id);
  }
});

test("enabledDownloads folds the graphics pack into the first switched-on text row", async () => {
  const { enabledDownloads } = await load();
  const p = await plan(pc({ gpu: rtx }));
  const ids = (d) => d.map(({ rowId, items }) => [rowId, items.map((i) => i.id)]);
  const parakeet = ["dictation", ["openwhispr-ribbon-1"]];
  assert.deepEqual(ids(enabledDownloads(p, { cleanup: true, assistant: true })), [
    parakeet,
    ["cleanup", ["openwhispr-text-edit-2b-v1-q4_k_m", "llama-vulkan"]],
    ["assistant", ["qwen3.5-4b-q4_k_m"]],
  ]);
  assert.deepEqual(ids(enabledDownloads(p, { cleanup: false, assistant: true })), [
    parakeet,
    ["assistant", ["qwen3.5-4b-q4_k_m", "llama-vulkan"]],
  ]);
  assert.deepEqual(ids(enabledDownloads(p, { cleanup: false, assistant: false })), [parakeet]);

  // Unavailable rows never appear, and never carry the pack.
  const slow = await plan(pc({}));
  assert.deepEqual(ids(enabledDownloads(slow, { cleanup: true, assistant: true })), [
    parakeet,
    ["cleanup", ["openwhispr-text-edit-2b-v1-q4_k_m"]],
  ]);
});

test("the table is complete and reachable", async () => {
  const llmIds = new Set(registry.localProviders.flatMap((p) => p.models.map((m) => m.id)));
  for (const id of Object.values(table.models.dictation)) {
    assert.ok(registry.parakeetModels[id] || registry.whisperModels[id], id);
  }
  assert.ok(llmIds.has(table.models.cleanup));
  assert.ok(llmIds.has(table.models.assistant));

  const LABELS = ["fast", "slower", "unavailable"];
  const GROUPS = ["english", "european", "hindi", "cohere", "other"];
  const isRange = (r) =>
    Array.isArray(r) && r.length === 2 && typeof r[0] === "number" && r[0] >= 0;
  const checkEntry = (where, entry, rangeKey) => {
    assert.ok(LABELS.includes(entry.label), `${where} label`);
    // Dictation is the one row with no switch: it can never be unavailable.
    if (rangeKey === "seconds") assert.notEqual(entry.label, "unavailable", `${where} dictation`);
    if (entry.label === "unavailable") {
      assert.ok(["tooSlow", "memory"].includes(entry.reason), `${where} reason`);
      if (entry.reason === "memory") return;
    }
    const range = entry[rangeKey];
    assert.ok(isRange(range), `${where} ${rangeKey}`);
    // "or more" (high null) only reads as a too-slow line.
    if (range[1] === null) assert.equal(entry.label, "unavailable", `${where} open range`);
    else assert.ok(range[1] >= range[0], `${where} range order`);
  };

  for (const [key, machine] of Object.entries(table.machines)) {
    assert.ok(
      /^(pc-under-16|pc-16-plus|pc-gpu|mac-under-16|mac-16-plus|mac-m\d+(-(pro|max))?)$/.test(
        key
      ),
      `${key} is reachable`
    );
    assert.ok(typeof machine.source === "string" && /^[MP]/.test(machine.source), `${key} source`);
    for (const group of GROUPS) checkEntry(`${key} ${group}`, machine.dictation[group], "seconds");
    checkEntry(`${key} cleanup`, machine.cleanup, "addedSeconds");
    checkEntry(`${key} assistant`, machine.assistant, "firstWordsSeconds");
    // A "memory" row must hold for every computer of the type: only an under-16 type,
    // whose memory stays below the band, and only where the band is at most the need.
    for (const rowId of ["cleanup", "assistant"]) {
      if (machine[rowId].reason !== "memory") continue;
      const neededGb = table.memoryNeededGb[rowId][key.startsWith("mac") ? "mac" : "pc"];
      assert.ok(key.endsWith("-under-16"), `${key} ${rowId} memory reason needs a memory ceiling`);
      assert.ok(table.classification.memoryBandGb <= neededGb, `${key} ${rowId} memory need`);
    }
  }
  for (const key of ["pc-under-16", "pc-16-plus", "pc-gpu", "mac-under-16", "mac-16-plus"]) {
    assert.ok(table.machines[key], key);
  }
  for (const rowId of ["cleanup", "assistant"]) {
    const need = table.memoryNeededGb[rowId];
    assert.ok(need.mac > 0 && need.pc > 0, rowId);
  }
  for (const [key, bytes] of Object.entries(table.graphicsPackBytes)) {
    assert.ok(Number.isInteger(bytes) && bytes > 0, key);
  }
  assert.ok(LABELS.includes(table.olderMacDictation.label));
  assert.notEqual(table.olderMacDictation.label, "unavailable", "older Mac dictation");
  assert.deepEqual(Object.keys(table.graphicsPackBytes).sort(), ["linux-x64", "win32-x64"]);
  // The machine-type cut-offs live here too, never in code.
  assert.ok(Number.isInteger(table.classification.gpuMinVramMb), "gpuMinVramMb");
  assert.ok(table.classification.gpuMinVramMb > 0, "gpuMinVramMb");
  assert.ok(Number.isInteger(table.classification.memoryBandGb), "memoryBandGb");
  assert.ok(table.classification.memoryBandGb > 0, "memoryBandGb");
});

test("the machine-type cut-offs come from the table", async () => {
  const { classifyMachine } = await load();
  const { memoryBandGb, gpuMinVramMb } = table.classification;
  const card = (vramMb) => ({ name: "AMD Radeon RX", vramMb });
  assert.equal(classifyMachine(pc({ gpu: card(gpuMinVramMb) })), "pc-gpu");
  assert.equal(classifyMachine(pc({ gpu: card(gpuMinVramMb - 1) })), "pc-16-plus");
  assert.equal(classifyMachine(pc({ memoryGb: memoryBandGb })), "pc-16-plus");
  assert.equal(classifyMachine(pc({ memoryGb: memoryBandGb - 1 })), "pc-under-16");
});

const GB = 1e9;
const factors = { whisper: 1.2, parakeet: 2.5, llm: 1.2, llamaVulkan: 1.5 };
const space = (gb) => ({ availableBytes: gb * GB, factors });
const llmBytes = (id) =>
  registry.localProviders.flatMap((p) => p.models).find((m) => m.id === id).sizeBytes;
// mac-m5-pro English: Ribbon 1 508.5 MB ×2.5, Text Edit 2B ×1.2, Qwen 4B ×1.2 ≈ 6.25 GB in all.
const DICTATION_NEED = registry.parakeetModels["openwhispr-ribbon-1"].expectedSizeBytes * 2.5;
const CLEANUP_NEED = llmBytes("openwhispr-text-edit-2b-v1-q4_k_m") * 1.2;
const ASSISTANT_NEED = llmBytes("qwen3.5-4b-q4_k_m") * 1.2;

test("managed Fourier setup can install the bundle with three GB free", async () => {
  const { fitLocalSetupToSpace } = await load();
  const id = "oruk-fourier-2b";
  const selected = await plan(mac({}), {
    policy: managed({ speechModels: [id] }),
    requiredSpeechModelId: id,
  });
  const fit = fitLocalSetupToSpace(selected, { cleanup: false, assistant: false }, space(3));
  assert.equal(fit.state, "fits");
  assert.equal(fit.requiredBytes, registry.parakeetModels[id].expectedSizeBytes * 1.01);
});

test("required bytes apply each download's reserve factor", async () => {
  const { localSetupRequiredBytes, enabledDownloads } = await load();
  const p = await plan(mac({}));
  const items = enabledDownloads(p, { cleanup: true, assistant: true }).flatMap((r) => r.items);
  const total = DICTATION_NEED + CLEANUP_NEED + ASSISTANT_NEED;
  assert.ok(Math.abs(localSetupRequiredBytes(items, factors) - total) < 1);
  assert.ok(Math.abs(total / GB - 6.25) < 0.01);

  const gpuPlan = await plan(pc({ gpu: rtx }));
  const gpuItems = enabledDownloads(gpuPlan, { cleanup: true, assistant: false }).flatMap(
    (r) => r.items
  );
  const gpuNeed = DICTATION_NEED + CLEANUP_NEED + table.graphicsPackBytes["win32-x64"] * 1.5;
  assert.ok(Math.abs(localSetupRequiredBytes(gpuItems, factors) - gpuNeed) < 1);
  assert.equal(localSetupRequiredBytes([], factors), 0);
});

test("enough space changes nothing", async () => {
  const { fitLocalSetupToSpace } = await load();
  const p = await plan(mac({}));
  const fit = fitLocalSetupToSpace(p, {}, space(100));
  assert.deepEqual(fit.switches, { cleanup: true, assistant: true });
  assert.deepEqual(fit.autoOff, []);
  assert.equal(fit.state, "fits");
  assert.ok(Math.abs(fit.requiredBytes - (DICTATION_NEED + CLEANUP_NEED + ASSISTANT_NEED)) < 1);

  const infinite = fitLocalSetupToSpace(p, {}, { availableBytes: Infinity, factors });
  assert.equal(infinite.state, "fits");
  const userOff = fitLocalSetupToSpace(p, { cleanup: false }, space(100));
  assert.deepEqual(userOff.switches, { cleanup: false, assistant: true });
  assert.equal(userOff.state, "fits");
});

test("short space turns the assistant off first, then cleanup", async () => {
  const { fitLocalSetupToSpace } = await load();
  const p = await plan(mac({}));

  const four = fitLocalSetupToSpace(p, {}, space(4));
  assert.deepEqual(four.autoOff, ["assistant"]);
  assert.deepEqual(four.switches, { cleanup: true, assistant: false });
  assert.equal(four.state, "trimmed");
  assert.ok(Math.abs(four.requiredBytes - (DICTATION_NEED + CLEANUP_NEED)) < 1);

  const two = fitLocalSetupToSpace(p, {}, space(2));
  assert.deepEqual(two.autoOff, ["assistant", "cleanup"]);
  assert.deepEqual(two.switches, { cleanup: false, assistant: false });
  assert.equal(two.state, "trimmed");
  assert.ok(Math.abs(two.requiredBytes - DICTATION_NEED) < 1);

  // A row the computer can't run is never "turned off to fit".
  const m1 = await plan(mac({ appleChip: { generation: 1, tier: "" } }));
  assert.equal(row(m1, "assistant").label, "unavailable");
  const m1Two = fitLocalSetupToSpace(m1, {}, space(2));
  assert.deepEqual(m1Two.autoOff, ["cleanup"]);
  assert.equal(m1Two.state, "trimmed");
  // Nor is one that started off: a processor-only PC's cleanup.
  const pcTwo = fitLocalSetupToSpace(await plan(pc({})), {}, space(2));
  assert.deepEqual(pcTwo.autoOff, []);
  assert.equal(pcTwo.state, "fits");

  // A row the user switched off stays off and is not reported as trimmed.
  const userOff = fitLocalSetupToSpace(p, { cleanup: false }, space(4));
  assert.deepEqual(userOff.switches, { cleanup: false, assistant: false });
  assert.deepEqual(userOff.autoOff, ["assistant"]);
});

test("dictation alone not fitting is noSpace", async () => {
  const { fitLocalSetupToSpace } = await load();
  const p = await plan(mac({}));
  const fit = fitLocalSetupToSpace(p, {}, space(1.2));
  assert.equal(fit.state, "noSpace");
  assert.ok(Math.abs(fit.requiredBytes - DICTATION_NEED) < 1, "the foot line quotes dictation");
  assert.deepEqual(fit.switches, { cleanup: false, assistant: false });
  assert.deepEqual(fit.autoOff, ["assistant", "cleanup"]);
});

test("switching an auto-off row back on overflows", async () => {
  const { fitLocalSetupToSpace } = await load();
  const p = await plan(mac({}));
  assert.deepEqual(fitLocalSetupToSpace(p, {}, space(4)).autoOff, ["assistant"]);

  // The user's own switch is kept: the button stops working instead of re-trimming.
  const back = fitLocalSetupToSpace(p, { assistant: true }, space(4));
  assert.equal(back.state, "overflow");
  // Turning cleanup off would still not fit, so it is left on rather than trimmed for nothing.
  assert.deepEqual(back.switches, { cleanup: true, assistant: true });
  assert.deepEqual(back.autoOff, []);
  assert.ok(Math.abs(back.requiredBytes - (DICTATION_NEED + CLEANUP_NEED + ASSISTANT_NEED)) < 1);

  const both = fitLocalSetupToSpace(p, { cleanup: true, assistant: true }, space(4));
  assert.equal(both.state, "overflow");
  assert.deepEqual(both.switches, { cleanup: true, assistant: true });
  assert.deepEqual(both.autoOff, []);
  assert.ok(Math.abs(both.requiredBytes - (DICTATION_NEED + CLEANUP_NEED + ASSISTANT_NEED)) < 1);
});

test("items already on disk cost nothing and their rows are never trimmed", async () => {
  const { fitLocalSetupToSpace } = await load();
  const p = await plan(mac({}));
  const has =
    (...ids) =>
    (item) =>
      ids.includes(item.id);
  const dictationAndCleanup = has(row(p, "dictation").modelId, row(p, "cleanup").modelId);

  // Back after two downloads: the assistant alone now fits where all three would not.
  const room = (ASSISTANT_NEED + 0.1 * GB) / GB;
  assert.equal(fitLocalSetupToSpace(p, {}, space(room)).state, "trimmed", "without the inventory");
  const fits = fitLocalSetupToSpace(p, {}, space(room), dictationAndCleanup);
  assert.equal(fits.state, "fits");
  assert.deepEqual(fits.switches, { cleanup: true, assistant: true });
  assert.ok(Math.abs(fits.requiredBytes - ASSISTANT_NEED) < 1);

  // Hardly any space: the downloaded cleanup row stays on, only the assistant goes.
  const tight = fitLocalSetupToSpace(p, {}, space(0.1), dictationAndCleanup);
  assert.equal(tight.state, "trimmed");
  assert.deepEqual(tight.switches, { cleanup: true, assistant: false });
  assert.deepEqual(tight.autoOff, ["assistant"]);
  assert.equal(tight.requiredBytes, 0);

  // Dictation on disk is never "noSpace".
  const noRoom = fitLocalSetupToSpace(p, {}, space(0), has(row(p, "dictation").modelId));
  assert.notEqual(noRoom.state, "noSpace");
  assert.deepEqual(noRoom.autoOff, ["assistant", "cleanup"]);

  // On a GPU PC a cleanup model on disk still needs its pack, so it can still be trimmed.
  const gpuPlan = await plan(pc({ gpu: rtx }));
  const modelOnly = has(row(gpuPlan, "dictation").modelId, row(gpuPlan, "cleanup").modelId);
  const gpuTight = fitLocalSetupToSpace(gpuPlan, {}, space(0.01), modelOnly);
  assert.deepEqual(gpuTight.autoOff, ["assistant", "cleanup"]);
  const withPack = has(
    row(gpuPlan, "dictation").modelId,
    row(gpuPlan, "cleanup").modelId,
    "llama-vulkan"
  );
  assert.deepEqual(fitLocalSetupToSpace(gpuPlan, {}, space(0.01), withPack).autoOff, ["assistant"]);
});

async function updateCatalog(t, update) {
  const store = await import("../../src/models/registryData.js");
  const before = store.getRegistrySnapshot();
  const data = structuredClone(before.data);
  update(data);
  store.replaceRegistryData({ data, manifestVersion: store.getRegistryVersion() + 1 });
  t.after(() =>
    store.replaceRegistryData({ ...before, manifestVersion: store.getRegistryVersion() + 1 })
  );
}

test("local setup uses catalog updates for model metadata and download sizes", async (t) => {
  await plan(mac({}));
  await updateCatalog(t, (data) => {
    Object.assign(data.parakeetModels[table.models.dictation.english], {
      name: "Updated speech model",
      expectedSizeBytes: 123456789,
    });
    const model = data.localProviders
      .flatMap((provider) => provider.models)
      .find((entry) => entry.id === table.models.assistant);
    Object.assign(model, { name: "Updated assistant", sizeBytes: 987654321, size: "942MB" });
  });
  const updated = await plan(mac({}));
  assert.equal(row(updated, "dictation").modelName, "Updated speech model");
  assert.equal(row(updated, "dictation").download.bytes, 123456789);
  assert.equal(row(updated, "assistant").modelName, "Updated assistant");
  assert.equal(row(updated, "assistant").download.bytes, 987654321);
});

test("local setup accepts an organization-required model published after launch", async (t) => {
  await plan(mac({}));
  await updateCatalog(t, (data) => {
    data.parakeetModels["published-required-model"] = {
      ...data.parakeetModels[table.models.dictation.english],
      name: "Published required model",
    };
  });
  const updated = await plan(mac({}), {
    policy: managed({ speechModels: ["published-required-model"] }),
    requiredSpeechModelId: "published-required-model",
  });
  assert.equal(row(updated, "dictation").modelId, "published-required-model");
  assert.deepEqual(row(updated, "dictation").line, { key: "requiredByOrganization" });
});

test("local setup never queues retired benchmark picks for a new download", async (t) => {
  await plan(mac({}));
  await updateCatalog(t, (data) => {
    data.parakeetModels[table.models.dictation.english].retired = true;
    data.localProviders
      .flatMap((provider) => provider.models)
      .find((model) => model.id === table.models.assistant).retired = true;
  });
  const updated = await plan(mac({}));
  const { enabledDownloads } = await load();
  const downloads = enabledDownloads(updated, { cleanup: true, assistant: true })
    .flatMap((entry) => entry.items)
    .map((item) => item.id);
  assert.equal(row(updated, "dictation").label, "unavailable");
  assert.equal(row(updated, "assistant").label, "unavailable");
  assert.equal(downloads.includes(table.models.dictation.english), false);
  assert.equal(downloads.includes(table.models.assistant), false);
});

test("catalog retirement never overrides an organization block", async (t) => {
  await updateCatalog(t, (data) => {
    data.parakeetModels[table.models.dictation.english].retired = true;
  });
  const blocked = await plan(mac({}), { policy: managed({ speechModels: [] }) });
  assert.equal(row(blocked, "dictation").label, "unavailable");
  assert.equal(row(blocked, "dictation").reason, "organization");
});
