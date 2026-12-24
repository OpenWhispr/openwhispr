const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const Module = require("node:module");
const { needsSymlinks } = require("./harness/symlinks");

const needsPosixModes = {
  skip: process.platform === "win32" ? "Windows has no POSIX file modes" : needsSymlinks.skip,
};

const load = Module._load;
let Manager;
Module._load = function (request, parent, isMain) {
  if (request === "child_process") {
    return {
      execFileSync() {
        throw new Error("Unexpected compositor command");
      },
    };
  }
  if (request === "./debugLogger") return { log() {} };
  return load.call(this, request, parent, isMain);
};
try {
  Manager = require("../../src/helpers/hyprlandShortcut");
} finally {
  Module._load = load;
}

function fixture(fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "hyprland-config-test-"));
  const config = {
    path: path.join(dir, "hyprland.lua"),
    bindsPath: path.join(dir, "openwhispr-binds.lua"),
    format: "lua",
  };
  try {
    return fn(new Manager(), config, dir);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const singleQuoted = (p) => `'${p.replace(/\\/g, "\\\\").replace(/'/g, "\\'")}'`;

for (const [name, loader] of [
  ["pcall whitespace", (p) => `  pcall ( dofile , ${JSON.stringify(p)} ) -- managed load`],
  ["pcall without space", (p) => `pcall(dofile,${JSON.stringify(p)})`],
  ["dofile", (p) => `dofile ( ${JSON.stringify(p)} );`],
  ["pcall dofile single-quoted", (p) => `pcall ( dofile, ${singleQuoted(p)} )`],
  ["dofile without parentheses", (p) => `dofile ${singleQuoted(p)}`],
  ["multiline pcall", (p) => `pcall(\n  dofile, -- loader\n  ${JSON.stringify(p)}\n)`],
  ["multiline dofile", (p) => `dofile(\n  ${singleQuoted(p)}\n)`],
]) {
  test(`keeps an existing ${name} loader byte- and inode-identical`, () =>
    fixture((manager, config) => {
      const content = `-- user config\n${loader(config.bindsPath)}\nreturn {}\n`;
      fs.writeFileSync(config.path, content);
      const before = fs.statSync(config.path);
      assert.equal(manager._ensureSourceInMainConfig(config), true);
      assert.equal(fs.readFileSync(config.path, "utf8"), content);
      assert.equal(fs.statSync(config.path).ino, before.ino);
      assert.equal(fs.statSync(config.path).mtimeMs, before.mtimeMs);
    }));
}

for (const [name, staleLoader] of [
  ["legacy pcall(require)", (p) => `pcall(require, ${JSON.stringify(p)})`],
  ["spaced pcall(require)", (p) => `  pcall ( require , ${singleQuoted(p)} ) -- old load`],
  ["bare require", (p) => `require(${JSON.stringify(p)})`],
  ["require without parentheses", (p) => `require ${singleQuoted(p)}`],
  ["multiline pcall(require)", (p) => `pcall(\n  require, -- broken\n  ${JSON.stringify(p)}\n)`],
  [
    "moved-path pcall(dofile)",
    () => `pcall(dofile, "/old/home/.config/hypr/openwhispr-binds.lua")`,
  ],
  [
    "windows backslash pcall(require)",
    () => `pcall(require, "C:\\\\Users\\\\test\\\\.config\\\\hypr\\\\openwhispr-binds.lua")`,
  ],
]) {
  test(`migrates ${name} to pcall(dofile) while preserving user require calls`, () =>
    fixture((manager, config) => {
      const prefix =
        '-- user config\nrequire("hypr.bindings")\ndofile("/tmp/my-openwhispr-binds.lua")\n';
      fs.writeFileSync(config.path, `${prefix}${staleLoader(config.bindsPath)}\nreturn {}\n`);
      assert.equal(manager._ensureSourceInMainConfig(config), true);
      const expected = `${prefix}pcall(dofile, ${JSON.stringify(config.bindsPath)})\nreturn {}\n`;
      assert.equal(fs.readFileSync(config.path, "utf8"), expected);
    }));
}

test(
  "replaces the main config atomically through a symlink, preserving its target mode",
  needsPosixModes,
  () =>
    fixture((manager, config, dir) => {
      const target = path.join(dir, "chezmoi-source.lua");
      const original = "-- keep user settings\nreturn {}\n";
      fs.writeFileSync(target, original, { mode: 0o640 });
      const realTarget = fs.realpathSync(target);
      fs.symlinkSync(target, config.path);
      let replacements = 0;
      const rename = fs.renameSync;
      fs.renameSync = (from, to) => {
        if (to === realTarget) {
          replacements++;
          assert.equal(fs.readFileSync(target, "utf8"), original);
          assert.match(fs.readFileSync(from, "utf8"), /pcall\(dofile,/);
        }
        return rename(from, to);
      };
      try {
        assert.equal(manager._ensureSourceInMainConfig(config), true);
      } finally {
        fs.renameSync = rename;
      }
      assert.equal(replacements, 1);
      assert.equal(fs.lstatSync(config.path).isSymbolicLink(), true);
      assert.equal(fs.statSync(target).mode & 0o777, 0o640);
      assert.equal(fs.readFileSync(target, "utf8").includes(original.split("\n")[0]), true);
      assert.deepEqual(fs.readdirSync(dir).sort(), ["chezmoi-source.lua", "hyprland.lua"]);
    })
);

for (const [name, content] of [
  ["line comment", (p) => `-- dofile(${JSON.stringify(p)})\n`],
  [
    "long comment",
    (p) => `--[=[\nrequire(${JSON.stringify(p)})\ndofile(${JSON.stringify(p)})\n]=]\n`,
  ],
  [
    "long string",
    (p) => `local example = [[\nrequire(${JSON.stringify(p)})\ndofile(${JSON.stringify(p)})\n]]\n`,
  ],
  ["conditional", (p) => `if false then\ndofile(${JSON.stringify(p)})\nend\n`],
  ["function body", (p) => `local function unused()\ndofile(${JSON.stringify(p)})\nend\n`],
]) {
  test(`does not treat or strip a ${name} when adding a top-level loader`, () =>
    fixture((manager, config) => {
      const initial = content(config.bindsPath);
      fs.writeFileSync(config.path, initial);
      assert.equal(manager._ensureSourceInMainConfig(config), true);
      assert.equal(
        fs.readFileSync(config.path, "utf8"),
        `${initial}pcall(dofile, ${JSON.stringify(config.bindsPath)})\n`
      );
    }));
}

for (const [name, expression] of [
  ["table", (loader) => `false and {\n  ${loader}\n}`],
  ["parenthesized expression", (loader) => `false and (\n  ${loader}\n)`],
  ["call argument", (loader) => `false and tostring(\n  ${loader}\n)`],
]) {
  test(`adds an unconditional loader without damaging a skipped ${name}`, () =>
    fixture((manager, config) => {
      const loader = `pcall(dofile, ${JSON.stringify(config.bindsPath)})`;
      const prefix = `local optional = ${expression(loader)}\n`;
      fs.writeFileSync(config.path, `${prefix}return {}\n`);

      assert.equal(manager._ensureSourceInMainConfig(config), true);
      assert.equal(fs.readFileSync(config.path, "utf8"), `${prefix}${loader}\nreturn {}\n`);
      const before = fs.statSync(config.path);
      assert.equal(manager._ensureSourceInMainConfig(config), true);
      assert.equal(fs.statSync(config.path).ino, before.ino);
    }));
}

test("failed atomic replacement leaves the original target and symlink intact", needsSymlinks, () =>
  fixture((manager, config, dir) => {
    const target = path.join(dir, "source.lua");
    fs.writeFileSync(target, "-- unchanged\n", { mode: 0o600 });
    fs.symlinkSync(target, config.path);
    const rename = fs.renameSync;
    fs.renameSync = () => {
      throw new Error("synthetic rename failure");
    };
    try {
      assert.throws(() => manager._ensureSourceInMainConfig(config), /synthetic rename failure/);
    } finally {
      fs.renameSync = rename;
    }
    assert.equal(fs.readFileSync(target, "utf8"), "-- unchanged\n");
    assert.equal(fs.lstatSync(config.path).isSymbolicLink(), true);
    assert.deepEqual(fs.readdirSync(dir).sort(), ["hyprland.lua", "source.lua"]);
  })
);

test("does not replace a dangling config symlink", needsSymlinks, () =>
  fixture((manager, config, dir) => {
    fs.symlinkSync(path.join(dir, "missing.lua"), config.path);
    assert.equal(manager._ensureSourceInMainConfig(config), false);
    assert.equal(fs.lstatSync(config.path).isSymbolicLink(), true);
  })
);

test("does not break a hard-linked config when a load directive is missing", () =>
  fixture((manager, config, dir) => {
    fs.writeFileSync(config.path, "-- shared inode\n");
    const alias = path.join(dir, "hardlink.lua");
    fs.linkSync(config.path, alias);
    assert.throws(() => manager._ensureSourceInMainConfig(config), /hard-linked/);
    assert.equal(fs.statSync(config.path).ino, fs.statSync(alias).ino);
    assert.equal(fs.readFileSync(config.path, "utf8"), "-- shared inode\n");
  }));

test(
  "repeating persistence leaves both an existing loader and unchanged managed binds untouched",
  needsPosixModes,
  () =>
    fixture((manager, config, dir) => {
      fs.writeFileSync(config.path, `pcall(dofile,${JSON.stringify(config.bindsPath)})\n`);
      const target = path.join(dir, "managed.lua");
      fs.writeFileSync(target, "-- user bind comment\n", { mode: 0o640 });
      fs.symlinkSync(target, config.bindsPath);
      manager._persistBinds(config, {});
      const main = fs.statSync(config.path);
      const binds = fs.statSync(target);
      manager._persistBinds(config, {});
      assert.equal(fs.statSync(config.path).ino, main.ino);
      assert.equal(fs.statSync(config.path).mtimeMs, main.mtimeMs);
      assert.equal(fs.statSync(target).ino, binds.ino);
      assert.equal(fs.statSync(target).mtimeMs, binds.mtimeMs);
      assert.equal(fs.statSync(target).mode & 0o777, 0o640);
      assert.equal(fs.lstatSync(config.bindsPath).isSymbolicLink(), true);
    })
);
