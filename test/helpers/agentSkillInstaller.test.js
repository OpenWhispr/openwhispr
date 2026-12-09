const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("fs");
const os = require("os");
const path = require("path");

const {
  resolveBundledSkillPath,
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

test("getAgentSkillsStatus does not create directories and resolves agent paths cleanly", async (t) => {
  const homeDir = makeTempDir(t);
  const bundledRoot = makeBundledRoot(t);
  const customXdg = path.join(homeDir, "custom-xdg");
  const customPi = path.join(homeDir, "custom-pi");

  const status = await getAgentSkillsStatus({
    homeDir,
    bundledRoot,
    env: { PATH: "", XDG_CONFIG_HOME: customXdg, PI_CODING_AGENT_DIR: customPi },
    probeLoginShell: false,
  });

  assert.equal(status.cli.onPath, false);
  assert.equal(status.cli.resolvedPath, null);
  assert.deepEqual(status.skills, {
    "openwhispr-cli": { available: true },
    "openwhispr-api": { available: true },
  });

  const byId = Object.fromEntries(status.agents.map((a) => [a.id, a]));
  assert.equal(byId["claude-code"].statuses["openwhispr-cli"].state, "not_installed");
  assert.equal(
    byId["claude-code"].statuses["openwhispr-cli"].displayPath,
    "~/.claude/skills/openwhispr-cli"
  );
  assert.equal(
    byId.codex.statuses["openwhispr-cli"].displayPath,
    "~/.agents/skills/openwhispr-cli"
  );
  assert.equal(
    byId.opencode.statuses["openwhispr-cli"].displayPath,
    "~/custom-xdg/opencode/skills/openwhispr-cli"
  );
  assert.equal(byId.pi.statuses["openwhispr-cli"].displayPath, "~/custom-pi/skills/openwhispr-cli");

  // Inspecting status must be read-only (opt-in).
  assert.equal(fs.existsSync(path.join(homeDir, ".claude")), false);
  assert.equal(fs.existsSync(path.join(homeDir, ".agents")), false);
});

test("install, overwrite protection, CRLF normalization, and safe remove", async (t) => {
  const homeDir = makeTempDir(t);
  const bundledRoot = makeBundledRoot(t);
  const opts = { homeDir, bundledRoot, env: { PATH: "" }, probeLoginShell: false };

  // Fresh install into Claude Code
  const installed = installAgentSkill("claude-code", "openwhispr-cli", opts);
  assert.equal(installed.ok, true);
  assert.equal(installed.status.state, "installed");

  const skillFile = path.join(homeDir, ".claude", "skills", "openwhispr-cli", "SKILL.md");
  assert.equal(fs.readFileSync(skillFile, "utf8"), "# CLI Skill\nv1\n");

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

test("codex detects legacy ~/.codex/skills installs and updates/removes in place", async (t) => {
  const homeDir = makeTempDir(t);
  const bundledRoot = makeBundledRoot(t);
  const opts = { homeDir, bundledRoot, env: { PATH: "" }, probeLoginShell: false };

  const legacyFile = path.join(homeDir, ".codex", "skills", "openwhispr-cli", "SKILL.md");
  fs.mkdirSync(path.dirname(legacyFile), { recursive: true });
  fs.writeFileSync(legacyFile, "# Old Codex copy\n", "utf8");

  const status = await getAgentSkillsStatus(opts);
  const codex = status.agents.find((a) => a.id === "codex");
  assert.equal(codex.statuses["openwhispr-cli"].state, "outdated");
  assert.equal(codex.statuses["openwhispr-cli"].legacy, true);
  assert.equal(codex.statuses["openwhispr-cli"].displayPath, "~/.codex/skills/openwhispr-cli");

  // Updating with overwrite updates the legacy location rather than duplicating into ~/.agents
  const updated = installAgentSkill("codex", "openwhispr-cli", { ...opts, overwrite: true });
  assert.equal(updated.ok, true);
  assert.equal(fs.readFileSync(legacyFile, "utf8"), "# CLI Skill\nv1\n");
  assert.equal(
    fs.existsSync(path.join(homeDir, ".agents", "skills", "openwhispr-cli", "SKILL.md")),
    false
  );

  const removed = removeAgentSkill("codex", "openwhispr-cli", opts);
  assert.equal(removed.ok, true);
  assert.equal(fs.existsSync(legacyFile), false);
});

test("refuses symlinked skill files and invalid identifiers", (t) => {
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

  const targetDir = path.join(homeDir, ".claude", "skills", "openwhispr-cli");
  const outsideFile = path.join(homeDir, "outside.txt");
  fs.mkdirSync(targetDir, { recursive: true });
  fs.writeFileSync(outsideFile, "do not touch", "utf8");
  fs.symlinkSync(outsideFile, path.join(targetDir, "SKILL.md"));

  assert.deepEqual(
    installAgentSkill("claude-code", "openwhispr-cli", { ...opts, overwrite: true }),
    {
      ok: false,
      error: "symlink",
    }
  );
  assert.deepEqual(removeAgentSkill("claude-code", "openwhispr-cli", opts), {
    ok: false,
    error: "symlink",
  });
  assert.equal(fs.readFileSync(outsideFile, "utf8"), "do not touch");
});

test("checkCliOnPath detects openwhispr on POSIX and Windows PATH", async (t) => {
  const binDir = makeTempDir(t, "ow-bin-");

  // POSIX check
  const posixBin = path.join(binDir, "openwhispr");
  fs.writeFileSync(posixBin, "#!/bin/sh\n", { mode: 0o755 });
  const posixResult = await checkCliOnPath({
    platform: "linux",
    env: { PATH: `/nonexistent:${binDir}` },
    probeLoginShell: false,
  });
  assert.deepEqual(posixResult, { onPath: true, resolvedPath: posixBin });

  // Windows .cmd check
  const winBinDir = makeTempDir(t, "ow-winbin-");
  const winCmd = path.join(winBinDir, "openwhispr.cmd");
  fs.writeFileSync(winCmd, "@echo off\r\n", "utf8");
  const winResult = await checkCliOnPath({
    platform: "win32",
    env: { PATH: `C:\\missing;${winBinDir}`, PATHEXT: ".COM;.EXE;.BAT;.CMD" },
    probeLoginShell: false,
  });
  assert.deepEqual(winResult, { onPath: true, resolvedPath: winCmd });

  // Missing
  const missing = await checkCliOnPath({
    platform: "linux",
    env: { PATH: "/nonexistent-dir-for-test" },
    probeLoginShell: false,
  });
  assert.deepEqual(missing, { onPath: false, resolvedPath: null });
});
