const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const {
  ANNOTATION_FILE_PATTERN,
  MAX_ANNOTATION_BYTES,
  resolveAnnotateFolder,
  defaultAnnotateFolder,
  normalizeAnnotateStorageSettings,
  isPngBuffer,
  readPngDimensions,
  ensureAnnotateFolder,
  buildAnnotationFilename,
  saveAnnotationPng,
  cleanupExpiredAnnotations,
} = require("../../src/helpers/annotateStorage.js");

const PNG = Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), Buffer.from("data")]);
const USER_DATA = path.resolve(os.tmpdir(), "ow-user-data");
const FOLDER = path.resolve(os.tmpdir(), "ow-annotations");
const DAY = 86400000;

// Records fs calls; existing names make openSync throw EEXIST.
function fakeFs({ existing = [], entries = {} } = {}) {
  const calls = [];
  const taken = new Set(existing);
  return {
    calls,
    mkdirSync: (...args) => calls.push(["mkdirSync", ...args]),
    openSync: (filePath, flags, mode) => {
      calls.push(["openSync", filePath, flags, mode]);
      if (taken.has(path.basename(filePath))) {
        const error = new Error("exists");
        error.code = "EEXIST";
        throw error;
      }
      taken.add(path.basename(filePath));
      return 7;
    },
    writeSync: (fd, buffer) => calls.push(["writeSync", fd, buffer.length]),
    closeSync: (fd) => calls.push(["closeSync", fd]),
    unlinkSync: (filePath) => calls.push(["unlinkSync", path.basename(filePath)]),
    readdirSync: () => Object.keys(entries),
    lstatSync: (filePath) => {
      const entry = entries[path.basename(filePath)];
      if (!entry) throw Object.assign(new Error("gone"), { code: "ENOENT" });
      return {
        mtimeMs: entry.mtimeMs,
        isSymbolicLink: () => entry.kind === "symlink",
        isFile: () => entry.kind === "file",
      };
    },
  };
}

test("file names use local time and a hex suffix, and match the pattern", (t) => {
  const original = process.env.TZ;
  process.env.TZ = "America/Los_Angeles";
  t.after(() => {
    process.env.TZ = original;
  });

  const name = buildAnnotationFilename(new Date("2026-09-10T12:03:04Z"), "0a1b2c3d");
  assert.equal(name, "openwhispr-annotation-20260910-050304-0a1b2c3d.png");
  assert.match(name, ANNOTATION_FILE_PATTERN);
  assert.match(buildAnnotationFilename(), ANNOTATION_FILE_PATTERN);

  for (const other of [
    "openwhispr-annotation-20260910-050304-0A1B2C3D.png",
    "openwhispr-annotation-20260910-050304-0a1b2c3d.png.bak",
    "openwhispr-annotation-2026091-050304-0a1b2c3d.png",
    "my-openwhispr-annotation-20260910-050304-0a1b2c3d.png",
    "screenshot.png",
  ]) {
    assert.doesNotMatch(other, ANNOTATION_FILE_PATTERN);
  }
});

test("empty, relative and oversized folders resolve to userData/annotations", () => {
  const fallback = path.join(USER_DATA, "annotations");
  assert.equal(defaultAnnotateFolder(USER_DATA), fallback);
  assert.equal(resolveAnnotateFolder("", USER_DATA), fallback);
  assert.equal(resolveAnnotateFolder(undefined, USER_DATA), fallback);
  assert.equal(resolveAnnotateFolder("shots", USER_DATA), fallback);
  assert.equal(resolveAnnotateFolder("./shots", USER_DATA), fallback);
  assert.equal(resolveAnnotateFolder(path.resolve("/x") + "a".repeat(1100), USER_DATA), fallback);
  assert.equal(resolveAnnotateFolder(FOLDER, USER_DATA), FOLDER);
});

test("the settings sync keeps only absolute folders and snaps retention", () => {
  assert.deepEqual(normalizeAnnotateStorageSettings({ saveFolder: FOLDER, retentionDays: 30 }), {
    saveFolder: FOLDER,
    retentionDays: 30,
  });
  assert.deepEqual(normalizeAnnotateStorageSettings({ saveFolder: "rel", retentionDays: 3 }), {
    saveFolder: "",
    retentionDays: 7,
  });
  assert.deepEqual(normalizeAnnotateStorageSettings({ saveFolder: 5, retentionDays: "0" }), {
    saveFolder: "",
    retentionDays: 0,
  });
  assert.deepEqual(normalizeAnnotateStorageSettings(null), { saveFolder: "", retentionDays: 7 });
});

test("only buffers with the PNG signature are PNGs", () => {
  assert.equal(isPngBuffer(PNG), true);
  assert.equal(isPngBuffer(PNG.subarray(0, 7)), false);
  assert.equal(isPngBuffer(Buffer.from("GIF89a-not-png")), false);
  assert.equal(isPngBuffer(new Uint8Array(PNG)), false, "callers convert to Buffer first");
  assert.equal(isPngBuffer("png"), false);
  assert.equal(isPngBuffer(null), false);
  assert.equal(MAX_ANNOTATION_BYTES, 64 * 1024 * 1024);
});

test("the IHDR's declared size is read without decoding", () => {
  const png = Buffer.alloc(33);
  PNG.copy(png, 0, 0, 8);
  png.writeUInt32BE(13, 8);
  png.write("IHDR", 12, "ascii");
  png.writeUInt32BE(2560, 16);
  png.writeUInt32BE(1440, 20);
  assert.deepEqual(readPngDimensions(png), { width: 2560, height: 1440 });
  // No IHDR first, too short, a zero edge, or not a PNG at all.
  assert.equal(readPngDimensions(PNG), null);
  assert.equal(readPngDimensions(png.subarray(0, 23)), null);
  const zero = Buffer.from(png);
  zero.writeUInt32BE(0, 20);
  assert.equal(readPngDimensions(zero), null);
  assert.equal(readPngDimensions(Buffer.from("GIF89a-not-a-png-at-all-here")), null);
});

test("the save folder is always created private to the user", () => {
  const fakeFsInstance = fakeFs();
  ensureAnnotateFolder(FOLDER, { fs: fakeFsInstance });
  assert.deepEqual(fakeFsInstance.calls, [["mkdirSync", FOLDER, { recursive: true, mode: 0o700 }]]);
});

test("save creates the folder and writes a new private file with wx and 0o600", () => {
  const fakeFsInstance = fakeFs();
  const result = saveAnnotationPng(PNG, {
    folder: FOLDER,
    fs: fakeFsInstance,
    now: () => new Date(2026, 8, 10, 5, 3, 4),
    makeSuffix: () => "deadbeef",
  });

  const expected = path.join(FOLDER, "openwhispr-annotation-20260910-050304-deadbeef.png");
  assert.deepEqual(result, { path: expected });
  assert.deepEqual(fakeFsInstance.calls, [
    ["mkdirSync", FOLDER, { recursive: true, mode: 0o700 }],
    ["openSync", expected, "wx", 0o600],
    ["writeSync", 7, PNG.length],
    ["closeSync", 7],
  ]);
});

test("a name collision tries a fresh suffix and never overwrites", () => {
  const now = () => new Date(2026, 8, 10, 5, 3, 4);
  const fakeFsInstance = fakeFs({
    existing: ["openwhispr-annotation-20260910-050304-aaaaaaaa.png"],
  });
  const suffixes = ["aaaaaaaa", "bbbbbbbb"];
  const result = saveAnnotationPng(PNG, {
    folder: FOLDER,
    fs: fakeFsInstance,
    now,
    makeSuffix: () => suffixes.shift(),
  });

  assert.equal(path.basename(result.path), "openwhispr-annotation-20260910-050304-bbbbbbbb.png");
  const opens = fakeFsInstance.calls.filter(([name]) => name === "openSync");
  assert.equal(opens.length, 2);
  assert.ok(opens.every(([, , flags, mode]) => flags === "wx" && mode === 0o600));

  const alwaysTaken = fakeFs({ existing: ["openwhispr-annotation-20260910-050304-cccccccc.png"] });
  assert.throws(
    () =>
      saveAnnotationPng(PNG, {
        folder: FOLDER,
        fs: alwaysTaken,
        now,
        makeSuffix: () => "cccccccc",
      }),
    { code: "ANNOTATION_NAME_COLLISION" }
  );
});

test("save refuses non-PNG data, oversize images and relative folders before touching disk", () => {
  const fakeFsInstance = fakeFs();
  assert.throws(
    () => saveAnnotationPng(Buffer.from("nope"), { folder: FOLDER, fs: fakeFsInstance }),
    {
      code: "ANNOTATION_NOT_PNG",
    }
  );
  const huge = Buffer.alloc(MAX_ANNOTATION_BYTES + 1);
  PNG.copy(huge, 0, 0, 8);
  assert.throws(() => saveAnnotationPng(huge, { folder: FOLDER, fs: fakeFsInstance }), {
    code: "ANNOTATION_TOO_LARGE",
  });
  assert.throws(() => saveAnnotationPng(PNG, { folder: "relative", fs: fakeFsInstance }), {
    code: "ANNOTATION_BAD_FOLDER",
  });
  assert.deepEqual(fakeFsInstance.calls, []);
});

test("a failed write removes the partial file and rethrows", () => {
  const fakeFsInstance = fakeFs();
  fakeFsInstance.writeSync = () => {
    throw Object.assign(new Error("disk full"), { code: "ENOSPC" });
  };
  assert.throws(
    () =>
      saveAnnotationPng(PNG, { folder: FOLDER, fs: fakeFsInstance, makeSuffix: () => "abcdef12" }),
    { code: "ENOSPC" }
  );
  const names = fakeFsInstance.calls.map(([name]) => name);
  assert.deepEqual(names, ["mkdirSync", "openSync", "closeSync", "unlinkSync"]);
});

test("save round-trips on the real file system", (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-annotate-storage-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const folder = path.join(dir, "nested", "shots");

  const { path: saved } = saveAnnotationPng(PNG, { folder });
  assert.equal(path.dirname(saved), folder);
  assert.match(path.basename(saved), ANNOTATION_FILE_PATTERN);
  assert.deepEqual(fs.readFileSync(saved), PNG);
  if (process.platform !== "win32") {
    assert.equal(fs.statSync(saved).mode & 0o777, 0o600);
  }
});

test("cleanup deletes only expired files with our exact name and skips symlinks", () => {
  const now = 1_800_000_000_000;
  const old = now - 8 * DAY;
  const fresh = now - 1 * DAY;
  const entries = {
    "openwhispr-annotation-20260101-000000-00000001.png": { kind: "file", mtimeMs: old },
    "openwhispr-annotation-20260101-000000-00000002.png": { kind: "file", mtimeMs: fresh },
    "openwhispr-annotation-20260101-000000-00000003.png": { kind: "symlink", mtimeMs: old },
    "openwhispr-annotation-20260101-000000-00000004.png": { kind: "dir", mtimeMs: old },
    "holiday.png": { kind: "file", mtimeMs: old },
    "openwhispr-annotation-notes.txt": { kind: "file", mtimeMs: old },
  };
  const fakeFsInstance = fakeFs({ entries });

  const result = cleanupExpiredAnnotations({
    folder: FOLDER,
    retentionDays: 7,
    fs: fakeFsInstance,
    now: () => now,
  });

  assert.deepEqual(result, { deleted: 1, kept: 1, failed: 0 });
  assert.deepEqual(
    fakeFsInstance.calls.filter(([name]) => name === "unlinkSync"),
    [["unlinkSync", "openwhispr-annotation-20260101-000000-00000001.png"]]
  );
});

test("0 days keeps everything, and a missing folder is not an error", () => {
  const entries = {
    "openwhispr-annotation-20200101-000000-00000001.png": { kind: "file", mtimeMs: 0 },
  };
  const keepAll = fakeFs({ entries });
  assert.deepEqual(cleanupExpiredAnnotations({ folder: FOLDER, retentionDays: 0, fs: keepAll }), {
    deleted: 0,
    kept: 0,
    failed: 0,
  });
  assert.deepEqual(keepAll.calls, []);

  const missing = fakeFs();
  missing.readdirSync = () => {
    throw Object.assign(new Error("missing"), { code: "ENOENT" });
  };
  assert.deepEqual(cleanupExpiredAnnotations({ folder: FOLDER, retentionDays: 7, fs: missing }), {
    deleted: 0,
    kept: 0,
    failed: 0,
  });

  // An unknown retention value snaps to 7 days rather than deleting early.
  const now = 1_800_000_000_000;
  const snapped = fakeFs({
    entries: {
      "openwhispr-annotation-20260101-000000-00000009.png": {
        kind: "file",
        mtimeMs: now - 2 * DAY,
      },
    },
  });
  assert.deepEqual(
    cleanupExpiredAnnotations({ folder: FOLDER, retentionDays: 1.5, fs: snapped, now: () => now }),
    { deleted: 0, kept: 1, failed: 0 }
  );
});
