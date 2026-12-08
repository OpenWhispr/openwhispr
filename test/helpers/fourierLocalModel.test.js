const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const os = require("node:os");
const path = require("node:path");
const { createHash } = require("node:crypto");
const {
  files,
  parseChecksums,
  installBundle,
  discardStaging,
  stagedBytes,
  stagingPath,
} = require("../../src/helpers/qwen3AsrBundle");
const {
  getRequiredModelFiles,
  getModelRuntime,
  getModelType,
} = require("../../src/helpers/parakeetModelInfo");
const { acceptCatalog } = require("../../model-registry/lib/schema.cjs");
const catalog = require("../../src/models/modelRegistryData.json");
const seed = require("../../model-registry/test/seed.json");
const id = "oruk-fourier-2b";
const hash = (bytes) => createHash("sha256").update(bytes).digest("hex");
const manifest = files.map((file) => hash(file) + "  " + file).join("\n") + "\n";
const { createDownloadSignal } = require("../../src/helpers/downloadUtils");

test("Fourier is offered on compatible builds as an opt-in local English model", () => {
  assert.equal(acceptCatalog(catalog, seed, "1.12.2").parakeetModels[id], undefined);
  const model = acceptCatalog(catalog, seed, "1.12.3").parakeetModels[id];
  assert.equal(model.organization.id, "oruk");
  assert.deepEqual(model.supportedLanguages, ["en"]);
  assert.ok(!model.recommended);
  assert.equal(getModelRuntime(id), "offline");
  assert.equal(getModelType(id), "qwen3-asr");
  assert.deepEqual(getRequiredModelFiles(id), files);
});

test("manifest rejects partial, duplicate and unrecognized paths", () => {
  for (const invalid of [
    manifest.replace("conv_frontend.onnx", "../outside"),
    manifest.replace("decoder.int8.onnx.data", "decoder.int8.onnx"),
    manifest.slice(manifest.indexOf("\n") + 1),
  ])
    assert.throws(() => parseChecksums(invalid));
});

async function fixture(t) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "openwhispr-fourier-"));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const target = path.join(root, id);
  const config = {
    url: catalog.parakeetModels[id].downloadUrl,
    sha256: hash(manifest),
    size: files.reduce((n, f) => n + Buffer.byteLength(f), 0),
  };
  const download = async (url, dest, options) => {
    const name = url.split("/sherpa-int8/")[1];
    const data = name === "SHA256SUMS" ? manifest : name;
    assert.equal(options.expectedSha256, hash(data));
    await fs.writeFile(dest, data);
    options.onProgress?.(Buffer.byteLength(data));
  };
  return { root, target, config, download };
}

test("publish a complete verified bundle and repair an interrupted prior install", async (t) => {
  const { root, target, config, download } = await fixture(t);
  await fs.mkdir(target);
  await fs.writeFile(path.join(target, "broken"), "old");
  const progress = [];
  await installBundle(config, target, {
    download,
    signal: createDownloadSignal().signal,
    onProgress: (n) => progress.push(n),
    beforePublish: () => {},
  });
  assert.equal(progress.at(-1), config.size);
  assert.deepEqual(await fs.readdir(root), [id]);
  for (const f of files) assert.equal(await fs.readFile(path.join(target, f), "utf8"), f);
  await assert.rejects(fs.access(path.join(target, "broken")));
});

test("corruption, cancellation and policy revocation never expose a partial candidate", async (t) => {
  for (const reason of ["integrity", "cancel", "policy"]) {
    const { root, target, config, download } = await fixture(t);
    const ctl = createDownloadSignal();
    await assert.rejects(
      installBundle(config, target, {
        signal: ctl.signal,
        onProgress: () => {},
        download: async (...args) => {
          await download(...args);
          if (args[0].endsWith("conv_frontend.onnx")) {
            if (reason === "integrity") throw new Error("digest mismatch");
            if (reason === "cancel") ctl.abort();
          }
        },
        beforePublish: () => {
          if (reason === "policy") throw new Error("blocked by local model policy");
        },
      })
    );
    await assert.rejects(fs.access(target));
    // The manager discards a cancelled download; anything else is kept to resume.
    await discardStaging(target);
    assert.deepEqual(await fs.readdir(root), []);
  }
});

test("a download cut short resumes with the files it already verified", async (t) => {
  const { root, target, config, download } = await fixture(t);
  const fetched = [];
  const failing = async (url, dest, options) => {
    fetched.push(url.split("/sherpa-int8/")[1]);
    if (url.endsWith("decoder.int8.onnx")) throw new Error("socket hang up");
    return download(url, dest, options);
  };
  const run = (dl) =>
    installBundle(config, target, {
      download: dl,
      signal: createDownloadSignal().signal,
      onProgress: () => {},
      beforePublish: () => {},
    });
  await assert.rejects(run(failing), /socket hang up/);
  const staged = await stagedBytes(target);
  assert.ok(staged > 0);
  assert.deepEqual(await fs.readdir(root), [path.basename(stagingPath(target))]);

  fetched.length = 0;
  await run(async (url, dest, options) => {
    fetched.push(url.split("/sherpa-int8/")[1]);
    return download(url, dest, options);
  });
  const before = files.indexOf("decoder.int8.onnx");
  assert.deepEqual(fetched, files.slice(before), "verified files and the manifest are reused");
  assert.deepEqual(await fs.readdir(root), [id]);
});

test("a publish the OS refuses keeps the verified bundle for the next attempt", async (t) => {
  const { root, target, config, download } = await fixture(t);
  const fsSync = require("node:fs");
  const rename = fsSync.renameSync;
  // Windows tries a refused rename again (renameWithRetry), so the OS keeps
  // refusing until the first attempt has failed.
  let refusing = true;
  t.mock.method(fsSync, "renameSync", (from, to) => {
    if (refusing) throw Object.assign(new Error("operation not permitted"), { code: "EPERM" });
    return rename(from, to);
  });
  const fetched = [];
  const run = () =>
    installBundle(config, target, {
      download: async (url, dest, options) => {
        fetched.push(url);
        return download(url, dest, options);
      },
      signal: createDownloadSignal().signal,
      onProgress: () => {},
      beforePublish: () => {},
    });
  await assert.rejects(run(), { code: "EPERM" });
  await assert.rejects(fs.access(target));
  assert.equal(fetched.length, files.length + 1);

  fetched.length = 0;
  refusing = false;
  await run();
  assert.deepEqual(fetched, [], "nothing is downloaded again");
  assert.deepEqual(await fs.readdir(root), [id]);
  for (const f of files) assert.equal(await fs.readFile(path.join(target, f), "utf8"), f);
});

test("a bundle staged from another manifest is discarded, not resumed", async (t) => {
  const { target, config, download } = await fixture(t);
  const staging = stagingPath(target);
  await fs.mkdir(path.join(staging, "tokenizer"), { recursive: true });
  await fs.writeFile(path.join(staging, "SHA256SUMS"), "old manifest");
  await fs.writeFile(path.join(staging, "encoder.int8.onnx.tmp"), "old partial bytes");
  await installBundle(config, target, {
    download,
    signal: createDownloadSignal().signal,
    onProgress: () => {},
    beforePublish: () => {},
  });
  await assert.rejects(fs.access(path.join(target, "encoder.int8.onnx.tmp")));
  assert.equal(
    await fs.readFile(path.join(target, "encoder.int8.onnx"), "utf8"),
    "encoder.int8.onnx"
  );
});

test("only the Qwen decoder's leading control prefix is stripped before paste", () => {
  const { parseOfflineMessage } = require("../../src/helpers/parakeetWsResult");
  const raw = "language English<asr_text>It's quite a routine.";
  for (const msg of [raw, JSON.stringify({ text: raw }), "<asr_text> It's quite a routine."])
    assert.equal(parseOfflineMessage(msg, "qwen3-asr"), "It's quite a routine.");
  for (const prefix of ["**language English", "$LANG Ukrainian", "$LANGUAGE English"])
    assert.equal(parseOfflineMessage(prefix + "<asr_text>Hello.", "qwen3-asr"), "Hello.");
  assert.equal(parseOfflineMessage("<message", "qwen3-asr"), "");
  for (const prefixed of ["<asr_text><message", "**language English<asr_text><message"])
    assert.equal(parseOfflineMessage(prefixed, "qwen3-asr"), "");
  assert.equal(parseOfflineMessage("Say <message", "qwen3-asr"), "Say <message");
  assert.equal(parseOfflineMessage(raw, "transducer"), raw);
  for (const text of ["The language English is widely spoken.", "Print <asr_text> here."])
    assert.equal(parseOfflineMessage(text, "qwen3-asr"), text);
});
