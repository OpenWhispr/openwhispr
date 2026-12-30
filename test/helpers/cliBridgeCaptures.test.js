const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");
const Module = require("node:module");
const { needsSymlinks } = require("./harness/symlinks");

const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ow-captures-bridge-"));
const origLoad = Module._load;

const broadcastChannels = [];
Module._load = function (request, _parent, _isMain) {
  if (request === "electron") {
    return {
      app: { getPath: () => tmpRoot },
      BrowserWindow: {
        getAllWindows: () => [
          {
            isDestroyed: () => false,
            webContents: {
              isDestroyed: () => false,
              send: (channel) => broadcastChannels.push(channel),
            },
          },
        ],
      },
      nativeImage: {
        createFromPath: (filePath) => {
          const exists = fs.existsSync(filePath);
          return {
            isEmpty: () => !exists,
            getSize: () => ({ width: 2000, height: 1000 }),
            crop: (rect) => ({
              toPNG: () => Buffer.from(`CROPPED:${rect.x},${rect.y},${rect.width},${rect.height}`),
            }),
          };
        },
      },
    };
  }
  return origLoad.apply(this, arguments);
};

const {
  saveCaptureFiles,
  cropCaptureRegion,
  resolveContainedCapturePath,
  sweepOrphanCaptureFiles,
} = require("../../src/helpers/captureStorage");
const CliBridge = require("../../src/helpers/cliBridge");
Module._load = origLoad;

test.after(() => {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
});

test("captureStorage saves annotated and raw PNGs and clamps zoom crops", () => {
  const { imagePath, rawImagePath } = saveCaptureFiles({
    pngBuffer: Buffer.from("ANNOTATED_PNG"),
    rawPngBuffer: Buffer.from("RAW_PNG"),
    dir: path.join(tmpRoot, "captures"),
  });
  assert.equal(fs.existsSync(imagePath), true);
  assert.equal(fs.existsSync(rawImagePath), true);

  const cropped = cropCaptureRegion(
    rawImagePath,
    { x: 1800, y: 900, w: 500, h: 500 },
    { outputDir: path.join(tmpRoot, "zoom-out") }
  );
  assert.equal(cropped.x, 1800);
  assert.equal(cropped.y, 900);
  assert.equal(cropped.width, 200);
  assert.equal(cropped.height, 100);
  assert.equal(fs.readFileSync(cropped.path, "utf8"), "CROPPED:1800,900,200,100");
});

test("CliBridge exposes /v1/captures list, get, zoom, and delete routes", async (t) => {
  const { imagePath, rawImagePath } = saveCaptureFiles({
    pngBuffer: Buffer.from("ANNOTATED_2"),
    rawPngBuffer: Buffer.from("RAW_2"),
    dir: path.join(tmpRoot, "captures"),
  });

  const rows = new Map([
    [
      1,
      {
        id: 1,
        created_at: "2026-12-10 08:00:00",
        image_path: imagePath,
        raw_image_path: rawImagePath,
        width: 2000,
        height: 1000,
        annotations: [
          { tool: "circle", color: "#FF3B30", bounds: { x: 0.1, y: 0.1, width: 0.2, height: 0.2 } },
        ],
        transcript: "Fix the header button",
        source_app_name: "Google Chrome",
        source_bundle_id: "com.google.Chrome",
        source_url_host: "localhost",
        target_agent: "cursor",
      },
    ],
  ]);

  const fakeDb = {
    getCaptures: ({ host }) =>
      [...rows.values()].filter((r) => !host || r.source_url_host === host),
    getCapture: (id) => rows.get(id) || null,
    deleteCapture: (id) => {
      const capture = rows.get(id) || null;
      if (!capture) return { success: false, capture: null };
      rows.delete(id);
      return { success: true, capture };
    },
  };

  const policyOf = (snapshot) => ({ getCurrent: () => snapshot });
  const allowed = { managed: false, status: "unmanaged", policy: null };
  const bridge = new CliBridge({
    databaseManager: fakeDb,
    effectivePolicyManager: policyOf(allowed),
  });
  const dispatch = async (method, pathname, { query = new URLSearchParams(), body = {} } = {}) => {
    const route = bridge._matchRoute(method, pathname);
    assert.ok(route, `Expected route for ${method} ${pathname}`);
    return await route.handler({ params: route.params, query, body });
  };

  const listed = await dispatch("GET", "/v1/captures/list", {
    query: new URLSearchParams("host=localhost"),
  });
  assert.equal(listed.data.length, 1);
  assert.equal(listed.data[0].id, 1);

  const single = await dispatch("GET", "/v1/captures/1");
  assert.equal(single.data.transcript, "Fix the header button");

  const zoomed = await dispatch("POST", "/v1/captures/1/zoom", {
    body: { x: 100, y: 200, w: 300, h: 150, raw: true },
  });
  t.after(() => fs.rmSync(zoomed.data.path, { force: true }));
  assert.equal(zoomed.data.capture_id, 1);
  assert.equal(zoomed.data.raw, true);
  assert.equal(zoomed.data.width, 300);
  assert.equal(zoomed.data.height, 150);
  assert.equal(fs.existsSync(zoomed.data.path), true);

  // Rejects symlinks inside the captures directory and sibling-prefix escapes.
  const capturesDir = path.join(tmpRoot, "captures");
  const outsideFile = path.join(tmpRoot, "outside.png");
  fs.writeFileSync(outsideFile, "SECRET");
  if (!needsSymlinks.skip) {
    const symlinkInside = path.join(capturesDir, "evil-link.png");
    fs.symlinkSync(outsideFile, symlinkInside);
    assert.equal(resolveContainedCapturePath(symlinkInside, capturesDir), null);
  }
  assert.equal(
    resolveContainedCapturePath(path.join(capturesDir, "..", "outside.png"), capturesDir),
    null
  );

  // Orphan capture cleanup removes unreferenced old capture-*.png while preserving referenced ones.
  const orphanFile = path.join(capturesDir, "capture-20250101-000000-aaaaaa.png");
  fs.writeFileSync(orphanFile, "ORPHAN");
  const oldDate = new Date(Date.now() - 10 * 60 * 1000);
  fs.utimesSync(orphanFile, oldDate, oldDate);
  const swept = sweepOrphanCaptureFiles([imagePath, rawImagePath], {
    dir: capturesDir,
    minAgeMs: 5 * 60 * 1000,
  });
  assert.equal(swept, 1);
  assert.equal(fs.existsSync(orphanFile), false);
  assert.equal(fs.existsSync(imagePath), true);

  // Rejects negative coords and coerced non-numbers (null, "", true).
  await assert.rejects(
    () => dispatch("POST", "/v1/captures/1/zoom", { body: { x: 0, y: 0, w: -5, h: 10 } }),
    (err) => err.code === "VALIDATION"
  );
  await assert.rejects(
    () => dispatch("POST", "/v1/captures/1/zoom", { body: { x: null, y: "", w: 10, h: 10 } }),
    (err) => err.code === "VALIDATION"
  );

  // Rejects files outside the captures directory (path traversal / symlink containment).
  assert.throws(
    () => cropCaptureRegion(outsideFile, { x: 0, y: 0, w: 10, h: 10 }),
    (err) => err.code === "NOT_FOUND"
  );

  for (const id of ["abc", "1.5", "0"]) {
    await assert.rejects(
      () => dispatch("GET", `/v1/captures/${id}`),
      (err) => err.code === "NOT_FOUND" && err.message === "Invalid capture id"
    );
  }

  // Reads answer DEVICE_POLICY_BLOCKED (HTTP 403) when policy turns screen
  // context off or holds no verdict; delete stays available.
  const refusing = {
    blocked: policyOf({
      managed: true,
      status: "managed",
      policy: { features: { screenContextEnabled: false } },
    }),
    loading: policyOf({ managed: false, status: "loading", policy: null }),
    error: policyOf({ managed: false, status: "error", code: "POLICY_UNRESOLVABLE" }),
    "no snapshot": policyOf(null),
    "no manager": undefined,
  };
  const reads = [
    ["GET", "/v1/captures/list"],
    ["GET", "/v1/captures/1"],
    ["POST", "/v1/captures/1/zoom"],
  ];
  for (const [label, effectivePolicyManager] of Object.entries(refusing)) {
    const refusingBridge = new CliBridge({ databaseManager: fakeDb, effectivePolicyManager });
    for (const [method, pathname] of reads) {
      const route = refusingBridge._matchRoute(method, pathname);
      assert.throws(
        () =>
          route.handler({
            params: route.params,
            query: new URLSearchParams(),
            body: { x: 0, y: 0, w: 10, h: 10 },
          }),
        (err) => err.code === "DEVICE_POLICY_BLOCKED",
        `${label}: ${method} ${pathname}`
      );
    }
  }
  assert.equal(rows.size, 1);

  const blockedBridge = new CliBridge({
    databaseManager: fakeDb,
    effectivePolicyManager: refusing.blocked,
  });
  broadcastChannels.length = 0;
  const deleteRoute = blockedBridge._matchRoute("DELETE", "/v1/captures/1");
  await deleteRoute.handler({ params: deleteRoute.params, query: new URLSearchParams(), body: {} });
  await new Promise((r) => setImmediate(r));
  assert.equal(rows.size, 0);
  assert.equal(fs.existsSync(imagePath), false);
  assert.equal(fs.existsSync(rawImagePath), false);
  assert.deepEqual(broadcastChannels, ["saved-captures-changed"]);
});
