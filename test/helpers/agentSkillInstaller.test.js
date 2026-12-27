const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  resolveBundledSkillPath,
  extractSentinelPath,
  resetLoginShellPathCache,
  checkCliOnPath,
  getAgentSkillsStatus,
  installAgentSkill,
  removeAgentSkill,
} = require("../../src/helpers/agentSkillInstaller");

function makeTempDir(t, prefix = "ow-agent-skills-") {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  t.after(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return dir;
}

function makeBundledRoot(t) {
  const root = makeTempDir(t, "ow-bundled-");
  fs.mkdirSync(path.join(root, "openwhispr-cli"), { recursive: true });
  fs.mkdirSync(path.join(root, "openwhispr-api"), { recursive: true });
  fs.writeFileSync(path.join(root, "openwhispr-cli", "SKILL.md"), "# CLI Skill\nv1\n", "utf8");
  fs.writeFileSync(path.join(root, "openwhispr-api", "SKILL.md"), "# API Skill\nv1\n", "utf8");
  return root;
}

test("resolveBundledSkillPath finds bundled skills in repo and packaged resourcesPath", (t) => {
  const repoCli = resolveBundledSkillPath("openwhispr-cli");
  const repoApi = resolveBundledSkillPath("openwhispr-api");
  assert.ok(repoCli && repoCli.endsWith(path.join("agent-skills", "openwhispr-cli", "SKILL.md")));
  assert.ok(repoApi && repoApi.endsWith(path.join("agent-skills", "openwhispr-api", "SKILL.md")));
  assert.equal(resolveBundledSkillPath("../etc/passwd"), null);

  const resourcesPath = makeTempDir(t, "ow-res-");
  const packagedSkill = path.join(resourcesPath, "agent-skills", "openwhispr-cli", "SKILL.md");
  fs.mkdirSync(path.dirname(packagedSkill), { recursive: true });
  fs.writeFileSync(packagedSkill, "# Packaged CLI\n", "utf8");

  assert.equal(resolveBundledSkillPath("openwhispr-cli", { resourcesPath }), packagedSkill);
});

test("getAgentSkillsStatus is read-only and validates default, absolute, tilde, and relative env paths", async (t) => {
  const homeDir = makeTempDir(t);
  const bundledRoot = makeBundledRoot(t);

  // Default paths (and relative env overrides are ignored per XDG spec)
  const defaultStatus = await getAgentSkillsStatus({
    homeDir,
    bundledRoot,
    env: { PATH: "", XDG_CONFIG_HOME: "relative/xdg", PI_CODING_AGENT_DIR: "relative/pi" },
    probeLoginShell: false,
  });

  const defaultById = Object.fromEntries(defaultStatus.agents.map((a) => [a.id, a]));
  assert.equal(
    defaultById["claude-code"].statuses["openwhispr-cli"].displayPath,
    "~/.claude/skills/openwhispr-cli"
  );
  assert.equal(
    defaultById.codex.statuses["openwhispr-cli"].displayPath,
    "~/.agents/skills/openwhispr-cli"
  );
  assert.equal(
    defaultById.opencode.statuses["openwhispr-cli"].displayPath,
    "~/.config/opencode/skills/openwhispr-cli"
  );
  assert.equal(
    defaultById.pi.statuses["openwhispr-cli"].displayPath,
    "~/.pi/agent/skills/openwhispr-cli"
  );

  // Valid absolute XDG_CONFIG_HOME and tilde-prefixed PI_CODING_AGENT_DIR
  const customXdg = path.join(homeDir, "custom-xdg");
  const customStatus = await getAgentSkillsStatus({
    homeDir,
    bundledRoot,
    env: { PATH: "", XDG_CONFIG_HOME: customXdg, PI_CODING_AGENT_DIR: "~/custom-pi" },
    probeLoginShell: false,
  });
  const customById = Object.fromEntries(customStatus.agents.map((a) => [a.id, a]));
  assert.equal(
    customById.opencode.statuses["openwhispr-cli"].displayPath,
    "~/custom-xdg/opencode/skills/openwhispr-cli"
  );
  assert.equal(
    customById.pi.statuses["openwhispr-cli"].displayPath,
    "~/custom-pi/skills/openwhispr-cli"
  );

  // Inspecting status must never create directories (opt-in).
  assert.equal(fs.existsSync(path.join(homeDir, ".claude")), false);
  assert.equal(fs.existsSync(path.join(homeDir, ".agents")), false);
});

test("install, no-op reinstall, overwrite protection, CRLF normalization, openwhispr-api, and safe remove", async (t) => {
  const homeDir = makeTempDir(t);
  const bundledRoot = makeBundledRoot(t);
  const opts = { homeDir, bundledRoot, env: { PATH: "" }, probeLoginShell: false };

  // Unavailable bundled skill returns error
  const emptyBundle = makeTempDir(t, "ow-empty-bundle-");
  assert.deepEqual(
    installAgentSkill("claude-code", "openwhispr-cli", { ...opts, bundledRoot: emptyBundle }),
    {
      ok: false,
      error: "unavailable",
    }
  );

  // Fresh install of CLI skill into Claude Code
  const installed = installAgentSkill("claude-code", "openwhispr-cli", opts);
  assert.equal(installed.ok, true);
  assert.equal(installed.status.state, "installed");

  const skillFile = path.join(homeDir, ".claude", "skills", "openwhispr-cli", "SKILL.md");
  assert.equal(fs.readFileSync(skillFile, "utf8"), "# CLI Skill\nv1\n");

  // Re-installing an already identical skill is a no-op
  const pastTime = new Date(Date.now() - 60_000);
  fs.utimesSync(skillFile, pastTime, pastTime);
  const beforeMtime = fs.statSync(skillFile).mtimeMs;
  const noopResult = installAgentSkill("claude-code", "openwhispr-cli", opts);
  assert.equal(noopResult.ok, true);
  assert.equal(fs.statSync(skillFile).mtimeMs, beforeMtime);

  // Windows CRLF line endings still count as up-to-date
  fs.writeFileSync(skillFile, "# CLI Skill\r\nv1\r\n", "utf8");
  let status = await getAgentSkillsStatus(opts);
  const claude = () => status.agents.find((a) => a.id === "claude-code");
  assert.equal(claude().statuses["openwhispr-cli"].state, "installed");

  // Local modification marks skill outdated and refuses silent overwrite
  fs.writeFileSync(skillFile, "# Custom user edit\n", "utf8");
  status = await getAgentSkillsStatus(opts);
  assert.equal(claude().statuses["openwhispr-cli"].state, "outdated");

  const blocked = installAgentSkill("claude-code", "openwhispr-cli", opts);
  assert.deepEqual(blocked, {
    ok: false,
    error: "exists",
    displayPath: "~/.claude/skills/openwhispr-cli",
  });
  assert.equal(fs.readFileSync(skillFile, "utf8"), "# Custom user edit\n");

  // Explicit overwrite replaces the file
  const replaced = installAgentSkill("claude-code", "openwhispr-cli", {
    ...opts,
    overwrite: true,
  });
  assert.equal(replaced.ok, true);
  assert.equal(fs.readFileSync(skillFile, "utf8"), "# CLI Skill\nv1\n");

  // API skill end-to-end install and remove
  const apiInstalled = installAgentSkill("pi", "openwhispr-api", opts);
  assert.equal(apiInstalled.ok, true);
  const piApiFile = path.join(homeDir, ".pi", "agent", "skills", "openwhispr-api", "SKILL.md");
  assert.equal(fs.readFileSync(piApiFile, "utf8"), "# API Skill\nv1\n");
  const apiRemoved = removeAgentSkill("pi", "openwhispr-api", opts);
  assert.equal(apiRemoved.ok, true);
  assert.equal(apiRemoved.removed, true);
  assert.equal(fs.existsSync(piApiFile), false);

  // Removing a non-installed skill succeeds idempotently with removed: false
  const removeMissing = removeAgentSkill("pi", "openwhispr-api", opts);
  assert.equal(removeMissing.ok, true);
  assert.equal(removeMissing.removed, false);

  // Remove preserves sibling user files in the skill folder
  const extraFile = path.join(homeDir, ".claude", "skills", "openwhispr-cli", "notes.txt");
  fs.writeFileSync(extraFile, "keep me", "utf8");
  const removedWithExtra = removeAgentSkill("claude-code", "openwhispr-cli", opts);
  assert.equal(removedWithExtra.ok, true);
  assert.equal(fs.existsSync(skillFile), false);
  assert.equal(fs.existsSync(extraFile), true);

  // When directory is empty after removing SKILL.md, the empty skill directory is cleaned up
  fs.unlinkSync(extraFile);
  installAgentSkill("claude-code", "openwhispr-cli", opts);
  const removedClean = removeAgentSkill("claude-code", "openwhispr-cli", opts);
  assert.equal(removedClean.ok, true);
  assert.equal(fs.existsSync(path.dirname(skillFile)), false);
});

test("codex handles legacy ~/.codex/skills and removes dual installs cleanly without resurrecting", async (t) => {
  const homeDir = makeTempDir(t);
  const bundledRoot = makeBundledRoot(t);
  const opts = { homeDir, bundledRoot, env: { PATH: "" }, probeLoginShell: false };

  const legacyFile = path.join(homeDir, ".codex", "skills", "openwhispr-cli", "SKILL.md");
  fs.mkdirSync(path.dirname(legacyFile), { recursive: true });
  fs.writeFileSync(legacyFile, "# Old Codex copy\n", "utf8");

  let status = await getAgentSkillsStatus(opts);
  const codex = () => status.agents.find((a) => a.id === "codex");
  assert.equal(codex().statuses["openwhispr-cli"].state, "outdated");
  assert.equal(codex().statuses["openwhispr-cli"].displayPath, "~/.codex/skills/openwhispr-cli");

  // Updating with overwrite updates the legacy location rather than duplicating into ~/.agents
  const updated = installAgentSkill("codex", "openwhispr-cli", { ...opts, overwrite: true });
  assert.equal(updated.ok, true);
  assert.equal(fs.readFileSync(legacyFile, "utf8"), "# CLI Skill\nv1\n");
  const primaryFile = path.join(homeDir, ".agents", "skills", "openwhispr-cli", "SKILL.md");
  assert.equal(fs.existsSync(primaryFile), false);

  // Dual install: create primary copy too, then remove must clean BOTH so legacy doesn't resurrect
  fs.mkdirSync(path.dirname(primaryFile), { recursive: true });
  fs.writeFileSync(primaryFile, "# CLI Skill\nv1\n", "utf8");

  const removed = removeAgentSkill("codex", "openwhispr-cli", opts);
  assert.equal(removed.ok, true);
  assert.equal(removed.removed, true);
  assert.equal(removed.status.state, "not_installed");
  assert.equal(fs.existsSync(primaryFile), false);
  assert.equal(fs.existsSync(legacyFile), false);

  status = await getAgentSkillsStatus(opts);
  assert.equal(codex().statuses["openwhispr-cli"].state, "not_installed");
});

test("reports symlinked files/dirs and non-file SKILL.md explicitly and refuses modification", async (t) => {
  const homeDir = makeTempDir(t);
  const bundledRoot = makeBundledRoot(t);
  const opts = { homeDir, bundledRoot, env: { PATH: "" }, probeLoginShell: false };

  assert.deepEqual(installAgentSkill("unknown-agent", "openwhispr-cli", opts), {
    ok: false,
    error: "invalid",
  });
  assert.deepEqual(installAgentSkill("claude-code", "bad-skill", opts), {
    ok: false,
    error: "invalid",
  });
  assert.deepEqual(removeAgentSkill("claude-code", "../escape", opts), {
    ok: false,
    error: "invalid",
  });

  // 1. Symlinked SKILL.md file (requires file symlink privileges on Windows)
  const claudeTargetDir = path.join(homeDir, ".claude", "skills", "openwhispr-cli");
  const outsideFile = path.join(homeDir, "outside.txt");
  const { dirLinkType, needsSymlinks } = require("./harness/symlinks");
  const hasFileSymlinks = !needsSymlinks.skip;
  if (hasFileSymlinks) {
    fs.mkdirSync(claudeTargetDir, { recursive: true });
    fs.writeFileSync(outsideFile, "do not touch", "utf8");
    fs.symlinkSync(outsideFile, path.join(claudeTargetDir, "SKILL.md"));
  }

  // 2. Symlinked skill directory
  const outsideDir = path.join(homeDir, "outside-skill-dir");
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.mkdirSync(path.join(homeDir, ".agents", "skills"), { recursive: true });
  fs.symlinkSync(outsideDir, path.join(homeDir, ".agents", "skills", "openwhispr-cli"), dirLinkType);

  // 3. Non-file SKILL.md (directory)
  const dirAsSkillFile = path.join(
    homeDir,
    ".config",
    "opencode",
    "skills",
    "openwhispr-cli",
    "SKILL.md"
  );
  fs.mkdirSync(dirAsSkillFile, { recursive: true });

  const status = await getAgentSkillsStatus(opts);
  const byId = Object.fromEntries(status.agents.map((a) => [a.id, a]));
  if (hasFileSymlinks) {
    assert.equal(byId["claude-code"].statuses["openwhispr-cli"].state, "symlink");
  }
  assert.equal(byId.codex.statuses["openwhispr-cli"].state, "symlink");
  assert.equal(byId.opencode.statuses["openwhispr-cli"].state, "invalid");

  if (hasFileSymlinks) {
    assert.deepEqual(
      installAgentSkill("claude-code", "openwhispr-cli", { ...opts, overwrite: true }),
      { ok: false, error: "symlink" }
    );
    assert.deepEqual(removeAgentSkill("claude-code", "openwhispr-cli", opts), {
      ok: false,
      error: "symlink",
    });
  }
  assert.deepEqual(installAgentSkill("codex", "openwhispr-cli", { ...opts, overwrite: true }), {
    ok: false,
    error: "symlink",
  });
  assert.deepEqual(installAgentSkill("opencode", "openwhispr-cli", { ...opts, overwrite: true }), {
    ok: false,
    error: "invalidTarget",
  });
  assert.deepEqual(removeAgentSkill("opencode", "openwhispr-cli", opts), {
    ok: false,
    error: "invalidTarget",
  });
  if (hasFileSymlinks) {
    assert.equal(fs.readFileSync(outsideFile, "utf8"), "do not touch");
  }
});

test("checkCliOnPath validates POSIX executability, Windows PATHEXT, and ignores extensionless win32 shims", async (t) => {
  // A Windows temp path has a drive colon, which a POSIX PATH splits on.
  if (process.platform !== "win32") {
    // Non-executable POSIX file & directory named openwhispr must NOT match
    const badPosixDir = makeTempDir(t, "ow-bad-posix-");
    fs.writeFileSync(path.join(badPosixDir, "openwhispr"), "#!/bin/sh\n", { mode: 0o644 });
    const dirBin = makeTempDir(t, "ow-dir-bin-");
    fs.mkdirSync(path.join(dirBin, "openwhispr"));
    const badPosix = await checkCliOnPath({
      platform: "linux",
      env: { PATH: `${badPosixDir}:${dirBin}` },
      probeLoginShell: false,
    });
    assert.deepEqual(badPosix, { onPath: false, resolvedPath: null });

    // Executable POSIX file matches
    const binDir = makeTempDir(t, "ow-bin-");
    const posixBin = path.join(binDir, "openwhispr");
    fs.writeFileSync(posixBin, "#!/bin/sh\n", { mode: 0o755 });
    const posixResult = await checkCliOnPath({
      platform: "linux",
      env: { PATH: `/nonexistent:${binDir}` },
      probeLoginShell: false,
    });
    assert.deepEqual(posixResult, { onPath: true, resolvedPath: posixBin });
  }

  // Extensionless POSIX shim on Windows must NOT match
  const winShimOnlyDir = makeTempDir(t, "ow-winshim-");
  fs.writeFileSync(path.join(winShimOnlyDir, "openwhispr"), "#!/bin/sh\n", "utf8");
  const winShimOnly = await checkCliOnPath({
    platform: "win32",
    env: { Path: `"${winShimOnlyDir}"`, pathext: ".COM;.EXE;.BAT;.CMD" },
    probeLoginShell: false,
  });
  assert.deepEqual(winShimOnly, { onPath: false, resolvedPath: null });

  // Windows .cmd with mixed-case Path/pathext and quoted entry matches
  const winBinDir = makeTempDir(t, "ow-winbin-");
  const winCmd = path.join(winBinDir, "openwhispr.cmd");
  fs.writeFileSync(winCmd, "@echo off\r\n", "utf8");
  const winResult = await checkCliOnPath({
    platform: "win32",
    env: { Path: `C:\\missing;"${winBinDir}"`, pathext: ".COM;.EXE;.BAT;.CMD" },
    probeLoginShell: false,
  });
  assert.deepEqual(winResult, { onPath: true, resolvedPath: winCmd });
});

test("macOS login-shell PATH probe handles sentinels, concurrency, failed probes, and refresh", async (t) => {
  if (process.platform === "win32") return t.skip("a drive colon splits a POSIX PATH");

  resetLoginShellPathCache();
  t.after(() => resetLoginShellPathCache());

  // Sentinel parsing strips profile greeting/MOTD output
  assert.equal(
    extractSentinelPath(
      "Welcome to zsh!\n__OW_PATH_START__/opt/homebrew/bin:/usr/bin__OW_PATH_END__\n"
    ),
    "/opt/homebrew/bin:/usr/bin"
  );
  assert.equal(extractSentinelPath("no sentinel here"), null);

  const nvmBin = makeTempDir(t, "ow-nvm-bin-");
  const cliPath = path.join(nvmBin, "openwhispr");
  fs.writeFileSync(cliPath, "#!/bin/sh\n", { mode: 0o755 });

  // 1. Failed first probe must NOT poison the cache
  let calls = 0;
  const failFirst = await checkCliOnPath({
    platform: "darwin",
    env: { PATH: "", SHELL: "/bin/zsh" },
    probeLoginShell: true,
    execShell: async () => {
      calls += 1;
      throw new Error("timeout");
    },
  });
  assert.deepEqual(failFirst, { onPath: false, resolvedPath: null });
  assert.ok(calls >= 1);

  // 2. Concurrent calls deduplicate in-flight probe and both resolve with interactive ~/.zshrc PATH
  let shellInvocations = 0;
  let releaseProbe;
  const gate = new Promise((resolve) => {
    releaseProbe = resolve;
  });
  const execShell = async (_shell, args) => {
    shellInvocations += 1;
    await gate;
    if (args[0] === "-ilc") {
      return `oh-my-zsh notice\n__OW_PATH_START__${nvmBin}__OW_PATH_END__\n`;
    }
    return "__OW_PATH_START__/usr/bin__OW_PATH_END__";
  };

  const p1 = checkCliOnPath({
    platform: "darwin",
    env: { PATH: "", SHELL: "/bin/zsh" },
    probeLoginShell: true,
    execShell,
  });
  const p2 = checkCliOnPath({
    platform: "darwin",
    env: { PATH: "", SHELL: "/bin/zsh" },
    probeLoginShell: true,
    execShell,
  });
  releaseProbe();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.deepEqual(r1, { onPath: true, resolvedPath: cliPath });
  assert.deepEqual(r2, { onPath: true, resolvedPath: cliPath });
  // Only one -lc + one -ilc pair ran across both concurrent callers
  assert.equal(shellInvocations, 2);

  // 3. Explicit refresh re-probes instead of serving stale cached PATH
  const newBin = makeTempDir(t, "ow-new-bin-");
  const newCliPath = path.join(newBin, "openwhispr");
  fs.writeFileSync(newCliPath, "#!/bin/sh\n", { mode: 0o755 });
  const refreshed = await checkCliOnPath({
    platform: "darwin",
    env: { PATH: "", SHELL: "/bin/zsh" },
    probeLoginShell: true,
    refresh: true,
    execShell: async (_shell, args) =>
      args[0] === "-ilc"
        ? `__OW_PATH_START__${newBin}__OW_PATH_END__`
        : "__OW_PATH_START__/usr/bin__OW_PATH_END__",
  });
  assert.deepEqual(refreshed, { onPath: true, resolvedPath: newCliPath });
});
