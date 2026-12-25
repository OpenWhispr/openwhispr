const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const modulePath = require.resolve("../../src/helpers/safeTempDir");
const posixOnly = {
  skip: process.platform === "win32" && "Windows temp is already private to the user",
};
const modeOf = (dir) => fs.lstatSync(dir).mode & 0o777;

// A freshly loaded module (nothing cached) whose system temp dir has the given mode.
function withSystemTemp(t, mode) {
  const previous = process.env.TMPDIR;
  const systemTemp = fs.mkdtempSync(path.join(os.tmpdir(), "ow-safetemp-test-"));
  fs.chmodSync(systemTemp, mode);
  process.env.TMPDIR = systemTemp;
  delete require.cache[modulePath];
  t.after(() => {
    if (previous === undefined) delete process.env.TMPDIR;
    else process.env.TMPDIR = previous;
    delete require.cache[modulePath];
    fs.rmSync(systemTemp, { recursive: true, force: true });
  });
  return { systemTemp, getSafeTempDir: require(modulePath).getSafeTempDir };
}

// /tmp on Linux: every account can list it and read what lands there with the
// default mode, which is how FFmpeg and others create the audio staged here.
test(
  "a temp dir shared between users yields a directory only the owner can open",
  posixOnly,
  (t) => {
    const { systemTemp, getSafeTempDir } = withSystemTemp(t, 0o1777);

    const dir = getSafeTempDir();

    assert.equal(dir, path.join(systemTemp, `openwhispr-${process.getuid()}`));
    assert.equal(modeOf(dir), 0o700);
    assert.equal(fs.lstatSync(dir).uid, process.getuid());
    assert.equal(getSafeTempDir(), dir);
  }
);

test("a temp dir that is already per-user (macOS) is used as is", posixOnly, (t) => {
  const { systemTemp, getSafeTempDir } = withSystemTemp(t, 0o700);

  assert.equal(getSafeTempDir(), systemTemp);
  assert.deepEqual(fs.readdirSync(systemTemp), []);
});

test("a directory name someone else can write to is not trusted", posixOnly, (t) => {
  const { systemTemp, getSafeTempDir } = withSystemTemp(t, 0o1777);
  const planted = path.join(systemTemp, `openwhispr-${process.getuid()}`);
  fs.mkdirSync(planted);
  fs.chmodSync(planted, 0o777);

  const dir = getSafeTempDir();

  assert.notEqual(dir, planted);
  assert.equal(path.dirname(dir), systemTemp);
  assert.equal(modeOf(dir), 0o700);
  assert.equal(modeOf(planted), 0o777, "a directory others could fill is left alone");
  assert.equal(getSafeTempDir(), dir);
});

test("a symlink in place of the directory is not followed", posixOnly, (t) => {
  const { systemTemp, getSafeTempDir } = withSystemTemp(t, 0o1777);
  const target = fs.mkdtempSync(path.join(systemTemp, "elsewhere-"));
  const planted = path.join(systemTemp, `openwhispr-${process.getuid()}`);
  fs.symlinkSync(target, planted);

  const dir = getSafeTempDir();

  assert.notEqual(dir, planted);
  assert.notEqual(fs.realpathSync(dir), fs.realpathSync(target));
  assert.ok(fs.lstatSync(dir).isDirectory());
  assert.equal(modeOf(dir), 0o700);
});

test("our own directory that lost its 0700 is tightened and kept", posixOnly, (t) => {
  const { systemTemp, getSafeTempDir } = withSystemTemp(t, 0o1777);
  const named = path.join(systemTemp, `openwhispr-${process.getuid()}`);
  fs.mkdirSync(named);
  fs.chmodSync(named, 0o755);

  assert.equal(getSafeTempDir(), named);
  assert.equal(modeOf(named), 0o700);
});

test("getUserTempDir hands out the same private directory", posixOnly, (t) => {
  const { getSafeTempDir } = withSystemTemp(t, 0o1777);
  const { getUserTempDir } = require(modulePath);

  assert.equal(getUserTempDir(), getSafeTempDir());
  assert.equal(modeOf(getUserTempDir()), 0o700);
});

test("the directory comes back after a temp cleaner removed it", posixOnly, (t) => {
  const { getSafeTempDir } = withSystemTemp(t, 0o1777);
  const dir = getSafeTempDir();
  fs.rmSync(dir, { recursive: true });

  assert.equal(getSafeTempDir(), dir);
  assert.equal(modeOf(dir), 0o700);
});

test("owner permissions are restored before and after caching", posixOnly, (t) => {
  const { systemTemp, getSafeTempDir } = withSystemTemp(t, 0o755);
  const dir = path.join(systemTemp, `openwhispr-${process.getuid()}`);
  fs.mkdirSync(dir, { mode: 0o500 });
  assert.equal(getSafeTempDir(), dir);
  assert.equal(modeOf(dir), 0o700);

  fs.chmodSync(dir, 0o600);
  assert.equal(getSafeTempDir(), dir);
  assert.equal(modeOf(dir), 0o700);
  assert.equal(modeOf(systemTemp), 0o755);
});

test(
  "a random fallback is checked and stays in use after named creation recovers",
  posixOnly,
  (t) => {
    const { systemTemp, getSafeTempDir } = withSystemTemp(t, 0o1777);
    const mkdir = t.mock.method(fs, "mkdirSync", () => {
      throw new Error("Unavailable");
    });
    const mkdtemp = fs.mkdtempSync;
    t.mock.method(fs, "mkdtempSync", (prefix) => {
      const dir = mkdtemp(prefix);
      fs.chmodSync(dir, 0o500);
      return dir;
    });

    const fallback = getSafeTempDir();
    assert.equal(modeOf(fallback), 0o700);
    mkdir.mock.restore();
    fs.chmodSync(fallback, 0o500);
    assert.equal(getSafeTempDir(), fallback);
    assert.equal(modeOf(fallback), 0o700);
    const { getPrivateTempDirs } = require(modulePath);
    assert.deepEqual(getPrivateTempDirs(systemTemp), [fallback]);
  }
);

test(
  "audio staging stops on directory setup failure and retries next time",
  posixOnly,
  async (t) => {
    const { systemTemp, getSafeTempDir } = withSystemTemp(t, 0o1777);
    const { getUserTempDir } = require(modulePath);
    const { convertBufferToWav } = require("../../src/helpers/ffmpegUtils");
    const unavailable = () => {
      throw Object.assign(new Error("No space"), { code: "ENOSPC" });
    };
    const mkdir = t.mock.method(fs, "mkdirSync", unavailable);
    const mkdtemp = t.mock.method(fs, "mkdtempSync", unavailable);
    assert.throws(getSafeTempDir, { code: "ENOSPC" });
    assert.throws(getUserTempDir, { code: "ENOSPC" });
    await assert.rejects(convertBufferToWav(Buffer.from("recording")), { code: "ENOSPC" });
    assert.deepEqual(fs.readdirSync(systemTemp), []);

    mkdir.mock.restore();
    mkdtemp.mock.restore();
    const recovered = getUserTempDir();
    assert.equal(recovered, path.join(systemTemp, `openwhispr-${process.getuid()}`));
    assert.equal(modeOf(recovered), 0o700);
  }
);

test("an unusable mkdtemp fallback directory is removed before throwing", posixOnly, (t) => {
  const { systemTemp, getSafeTempDir } = withSystemTemp(t, 0o1777);
  const planted = path.join(systemTemp, `openwhispr-${process.getuid()}`);
  fs.mkdirSync(planted);
  fs.chmodSync(planted, 0o777);
  const realMkdtemp = fs.mkdtempSync;
  let createdFallback = null;
  t.mock.method(fs, "mkdtempSync", (prefix) => {
    createdFallback = realMkdtemp(prefix);
    fs.chmodSync(createdFallback, 0o777);
    return createdFallback;
  });

  assert.throws(getSafeTempDir, /Could not create a private temporary directory/);
  assert.ok(createdFallback);
  assert.equal(fs.existsSync(createdFallback), false);
  assert.deepEqual(fs.readdirSync(systemTemp), [path.basename(planted)]);
});
