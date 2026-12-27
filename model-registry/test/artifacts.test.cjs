const test = require("node:test");
const assert = require("node:assert/strict");
const { changedArtifacts, verifyArtifact } = require("../lib/artifacts.cjs");
const { readCatalog } = require("../lib/catalog.cjs");

const base = readCatalog();
const sha = "a".repeat(64);
const gguf = {
  key: "localProviders/qwen/new",
  kind: "gguf",
  url: `https://huggingface.co/Qwen/Repo/resolve/${"b".repeat(40)}/model.gguf`,
  sha256: sha,
  size: 1000,
};

function fakeFetch({ tree = [], magic = "GGUF", release = null, bytes = "" }) {
  return async (url) => {
    const { hostname, pathname } = new URL(url);
    if (pathname.startsWith("/api/models/")) return Response.json(tree);
    if (hostname === "api.github.com")
      return release ? Response.json(release) : new Response("", { status: 404 });
    if (hostname === "huggingface.co") return new Response(magic);
    return new Response(bytes);
  };
}

test("only new or changed downloads are re-checked", () => {
  assert.deepEqual(changedArtifacts(base, base), []);
  const next = structuredClone(base);
  next.whisperModels.base.sha256 = sha;
  assert.deepEqual(
    changedArtifacts(next, base).map((artifact) => artifact.key),
    ["whisperModels/base"]
  );
});

test("a Hugging Face file must exist with the declared hash, size and GGUF header", async () => {
  const entry = { path: "model.gguf", size: 1000, lfs: { oid: sha, size: 1000 } };
  assert.deepEqual(await verifyArtifact(gguf, { fetch: fakeFetch({ tree: [entry] }) }), []);
  for (const [fake, message] of [
    [{ tree: [] }, /does not exist/],
    [{ tree: [{ ...entry, lfs: { oid: "0".repeat(64), size: 1000 } }] }, /sha256 is 0+/],
    [{ tree: [{ ...entry, lfs: { oid: sha, size: 7 } }] }, /size is 7/],
    [{ tree: [entry], magic: "hello" }, /is not a GGUF file/],
  ]) {
    const problems = await verifyArtifact(gguf, { fetch: fakeFetch(fake) });
    assert.match(problems.join("\n"), message);
  }
});

test("only trusted Hugging Face publishers can supply files", async () => {
  const entry = { path: "model.gguf", size: 1000, lfs: { oid: sha, size: 1000 } };
  const problems = await verifyArtifact(
    { ...gguf, url: gguf.url.replace("/Qwen/", "/someone/") },
    { fetch: fakeFetch({ tree: [entry] }) }
  );
  assert.match(problems.join("\n"), /not a trusted Hugging Face publisher/);
});

test("a Fourier byte count change triggers artifact verification", () => {
  const next = structuredClone(base);
  next.parakeetModels["oruk-fourier-2b"].expectedSizeBytes++;
  assert.deepEqual(
    changedArtifacts(next, base).map((artifact) => artifact.key),
    ["parakeetModels/oruk-fourier-2b"]
  );
});

test("the Fourier manifest, payload digests and total size must all match", async () => {
  const { files } = require("../lib/qwen3AsrManifest.cjs");
  const hash = (bytes) => require("node:crypto").createHash("sha256").update(bytes).digest("hex");
  const model = base.parakeetModels["oruk-fourier-2b"];
  const manifest = files.map((file) => hash(file) + "  " + file).join("\n");
  const size = files.reduce((total, file) => total + Buffer.byteLength(file), 0);
  const artifact = {
    key: "parakeetModels/oruk-fourier-2b",
    kind: "checksums",
    url: model.downloadUrl,
    sha256: hash(manifest),
    size,
  };
  const root = "onnx/sherpa-int8/";
  const tree = [{ path: root + "SHA256SUMS", size: Buffer.byteLength(manifest) }];
  for (const file of files) {
    const entry = { path: root + file, size: Buffer.byteLength(file) };
    if (!file.startsWith("tokenizer/")) entry.lfs = { oid: hash(file), size: entry.size };
    tree.push(entry);
  }
  const fetch = async (url) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.includes("/api/models/")) {
      assert.equal(searchParams.get("recursive"), "true");
      return Response.json(tree);
    }
    if (pathname.endsWith("/SHA256SUMS")) return new Response(manifest);
    const file = pathname.split(root)[1];
    assert.ok(file.startsWith("tokenizer/"), "large weights are verified with LFS metadata");
    return new Response(file);
  };
  assert.deepEqual(await verifyArtifact(artifact, { fetch }), []);
  assert.match(
    (await verifyArtifact({ ...artifact, size: size + 1 }, { fetch })).join("\n"),
    /size/i
  );
  tree.find((entry) => entry.lfs).lfs.oid = sha;
  assert.match((await verifyArtifact(artifact, { fetch })).join("\n"), /sha256/i);
});

test("the Cohere ONNX manifest, packed asset digests and total size must all match", async () => {
  const { bundleFiles } = require("../lib/cohereOnnxManifest.cjs");
  const hash = (bytes) => require("node:crypto").createHash("sha256").update(bytes).digest("hex");
  const model = base.parakeetModels["cohere-transcribe-2.0-nano"];
  const filesMap = {};
  const tree = [];
  let totalPacked = 0;

  for (const name of bundleFiles) {
    const packed = name.endsWith(".onnx.data");
    const asset = packed ? `${name}.bsgz` : name;
    const assetPayload = `asset:${asset}`;
    const restoredPayload = `restored:${name}`;
    const assetBytes = Buffer.byteLength(assetPayload);
    const assetSha = hash(assetPayload);
    filesMap[name] = {
      asset,
      encoding: packed ? "byte-shuffle-gzip-v1" : "raw",
      bytes: Buffer.byteLength(restoredPayload),
      sha256: hash(restoredPayload),
      asset_bytes: assetBytes,
      asset_sha256: assetSha,
    };
    totalPacked += assetBytes;
    tree.push({ path: asset, size: assetBytes, lfs: { oid: assetSha, size: assetBytes } });
  }

  const manifestText = JSON.stringify({
    schema_version: 1,
    architecture: "encoder-cached-decoder",
    storage_block_bytes: 1048576,
    eos_token_id: 3,
    max_length: 512,
    prompts: { auto: { clean: [13764, 7, 4, 5, 222, 21] } },
    files: filesMap,
  });
  tree.push({ path: "manifest.json", size: Buffer.byteLength(manifestText) });

  const artifact = {
    key: "parakeetModels/cohere-transcribe-2.0-nano",
    kind: "cohere-onnx-manifest",
    url: model.downloadUrl,
    sha256: hash(manifestText),
    size: totalPacked,
  };
  const fetch = async (url) => {
    const { pathname, searchParams } = new URL(url);
    if (pathname.includes("/api/models/")) {
      assert.equal(searchParams.get("recursive"), "true");
      return Response.json(tree);
    }
    if (pathname.endsWith("/manifest.json")) return new Response(manifestText);
    throw new Error(`unexpected fetch: ${url}`);
  };

  assert.deepEqual(await verifyArtifact(artifact, { fetch }), []);
  assert.match(
    (await verifyArtifact({ ...artifact, size: totalPacked + 1 }, { fetch })).join("\n"),
    /size/i
  );
  tree[0].lfs.oid = sha;
  assert.match((await verifyArtifact(artifact, { fetch })).join("\n"), /sha256/i);

  // Wrapped config.json manifests (Cohere Transcribe 2 2B) validate identically.
  const configText = JSON.stringify({
    model_type: "cohere_asr_v2",
    onnx_bundle: JSON.parse(manifestText),
  });
  const configTree = [
    ...tree
      .slice(0, -1)
      .map((entry, idx) =>
        idx === 0
          ? { ...entry, lfs: { ...entry.lfs, oid: filesMap[bundleFiles[0]].asset_sha256 } }
          : entry
      ),
    { path: "config.json", size: Buffer.byteLength(configText) },
  ];
  const model2b = base.parakeetModels["cohere-transcribe-2.0"];
  const configArtifact = {
    key: "parakeetModels/cohere-transcribe-2.0",
    kind: "cohere-onnx-manifest",
    url: model2b.downloadUrl,
    sha256: hash(configText),
    size: totalPacked,
  };
  const fetchConfig = async (url) => {
    const { pathname } = new URL(url);
    if (pathname.includes("/api/models/")) return Response.json(configTree);
    if (pathname.endsWith("/config.json")) return new Response(configText);
    throw new Error(`unexpected fetch: ${url}`);
  };
  assert.deepEqual(await verifyArtifact(configArtifact, { fetch: fetchConfig }), []);
});

test("GitHub release assets are checked by digest, or downloaded and hashed", async () => {
  const archive = {
    key: "parakeetModels/new",
    kind: "archive",
    url: "https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/model.tar.bz2",
    size: 5,
  };
  const bytes = "hello";
  const digest = require("node:crypto").createHash("sha256").update(bytes).digest("hex");
  const asset = { name: "model.tar.bz2", size: 5 };
  const withDigest = fakeFetch({ release: { assets: [{ ...asset, digest: `sha256:${digest}` }] } });
  assert.deepEqual(await verifyArtifact({ ...archive, sha256: digest }, { fetch: withDigest }), []);
  const downloaded = fakeFetch({ release: { assets: [{ ...asset, digest: null }] }, bytes });
  assert.deepEqual(await verifyArtifact({ ...archive, sha256: digest }, { fetch: downloaded }), []);
  assert.match(
    (await verifyArtifact({ ...archive, sha256: sha }, { fetch: downloaded })).join("\n"),
    /sha256 is/
  );
  assert.match(
    (await verifyArtifact(archive, { fetch: fakeFetch({ release: { assets: [] } }) })).join("\n"),
    /is not attached/
  );
});
