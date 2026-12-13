const { execFile } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { promisify } = require("util");
const debugLogger = require("./debugLogger");

const execFileAsync = promisify(execFile);

const SKILL_FILENAME = "SKILL.md";
const SKILL_IDS = ["openwhispr-cli", "openwhispr-api"];
const SKILL_ID_SET = new Set(SKILL_IDS);
const AGENT_IDS = ["claude-code", "codex", "opencode", "pi"];
const AGENT_ID_SET = new Set(AGENT_IDS);

const CLI_BINARY_NAME = "openwhispr";
const DEFAULT_WIN_PATHEXT = [".CMD", ".EXE", ".BAT", ".COM"];
const LOGIN_SHELL_TIMEOUT_MS = 3000;
const ALLOWED_SHELL_BASENAMES = new Set(["zsh", "bash", "sh", "fish", "ksh", "dash"]);
const PATH_SENTINEL_START = "__OW_PATH_START__";
const PATH_SENTINEL_END = "__OW_PATH_END__";
const WIN_RENAME_RETRY_DELAYS_MS = [50, 100, 150, 200];
const WIN_BUSY_CODES = new Set(["EPERM", "EACCES", "EBUSY"]);

let cachedLoginShellPath = null;
let inFlightLoginShellProbe = null;

function isValidSkillId(skillId) {
  return typeof skillId === "string" && SKILL_ID_SET.has(skillId);
}

function isValidAgentId(agentId) {
  return typeof agentId === "string" && AGENT_ID_SET.has(agentId);
}

function normalizeLineEndings(text) {
  return text.replace(/\r\n/g, "\n");
}

function getEnvCaseInsensitive(env, targetKey) {
  if (!env || typeof env !== "object") return "";
  if (typeof env[targetKey] === "string") return env[targetKey];
  const lowerTarget = targetKey.toLowerCase();
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() === lowerTarget && typeof value === "string") {
      return value;
    }
  }
  return "";
}

function expandLeadingTilde(value, homeDir) {
  if (value === "~") return homeDir;
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(homeDir, value.slice(2));
  }
  return value;
}

function mapFsError(error) {
  if (error?.code === "ENOSPC") return "noSpace";
  if (["EACCES", "EPERM", "EROFS"].includes(error?.code)) return "permission";
  return "unknown";
}

function resolveBundledSkillPath(skillId, options = {}) {
  if (!isValidSkillId(skillId)) return null;

  const candidates = [];
  if (options.bundledRoot) {
    candidates.push(path.join(options.bundledRoot, skillId, SKILL_FILENAME));
  } else {
    const resourcesPath =
      options.resourcesPath !== undefined ? options.resourcesPath : process.resourcesPath;
    if (resourcesPath) {
      candidates.push(path.join(resourcesPath, "agent-skills", skillId, SKILL_FILENAME));
    }
    candidates.push(path.join(__dirname, "..", "..", "agent-skills", skillId, SKILL_FILENAME));
  }

  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // try next candidate
    }
  }
  return null;
}

function readBundledSkill(skillId, options = {}) {
  const filePath = resolveBundledSkillPath(skillId, options);
  if (!filePath) return null;
  try {
    return fs.readFileSync(filePath, "utf8");
  } catch (error) {
    debugLogger.warn("Failed to read bundled agent skill", {
      skillId,
      filePath,
      error: error?.message,
    });
    return null;
  }
}

function formatDisplayPath(targetDir, homeDir, platform = process.platform) {
  const isWin = platform === "win32";
  const normalizedTarget = isWin ? targetDir.toLowerCase() : targetDir;
  const normalizedHome = isWin ? homeDir.toLowerCase() : homeDir;

  if (normalizedTarget === normalizedHome) return "~";
  const prefix = normalizedHome.endsWith(path.sep)
    ? normalizedHome
    : `${normalizedHome}${path.sep}`;
  if (normalizedTarget.startsWith(prefix)) {
    const relative = targetDir.slice(prefix.length).split(path.sep).join("/");
    return `~/${relative}`;
  }
  return targetDir;
}

function getAgentDefinition(agentId, options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const env = options.env || process.env;

  switch (agentId) {
    case "claude-code":
      return {
        id: "claude-code",
        name: "Claude Code",
        skillsDir: path.join(homeDir, ".claude", "skills"),
        legacySkillsDir: null,
      };
    case "codex": {
      const codexHomeRaw = getEnvCaseInsensitive(env, "CODEX_HOME").trim();
      const codexHomeExpanded = codexHomeRaw ? expandLeadingTilde(codexHomeRaw, homeDir) : "";
      const codexRoot =
        codexHomeExpanded && path.isAbsolute(codexHomeExpanded)
          ? codexHomeExpanded
          : path.join(homeDir, ".codex");
      return {
        id: "codex",
        name: "Codex",
        skillsDir: path.join(homeDir, ".agents", "skills"),
        legacySkillsDir: path.join(codexRoot, "skills"),
      };
    }
    case "opencode": {
      const xdgConfigHome = getEnvCaseInsensitive(env, "XDG_CONFIG_HOME").trim();
      // XDG Base Directory Specification requires ignoring non-absolute paths.
      const rootDir =
        xdgConfigHome && path.isAbsolute(xdgConfigHome)
          ? path.join(xdgConfigHome, "opencode")
          : path.join(homeDir, ".config", "opencode");
      return {
        id: "opencode",
        name: "OpenCode",
        skillsDir: path.join(rootDir, "skills"),
        legacySkillsDir: null,
      };
    }
    case "pi": {
      const piAgentRaw = getEnvCaseInsensitive(env, "PI_CODING_AGENT_DIR").trim();
      const piAgentExpanded = piAgentRaw ? expandLeadingTilde(piAgentRaw, homeDir) : "";
      const rootDir =
        piAgentExpanded && path.isAbsolute(piAgentExpanded)
          ? piAgentExpanded
          : path.join(homeDir, ".pi", "agent");
      return {
        id: "pi",
        name: "Pi",
        skillsDir: path.join(rootDir, "skills"),
        legacySkillsDir: null,
      };
    }
    default:
      return null;
  }
}

function isSymlink(targetPath) {
  try {
    return fs.lstatSync(targetPath).isSymbolicLink();
  } catch {
    return false;
  }
}

function inspectSkillFile(skillsDir, skillId, bundledNormalized) {
  const skillDir = path.join(skillsDir, skillId);
  const skillFile = path.join(skillDir, SKILL_FILENAME);

  if (isSymlink(skillDir) || isSymlink(skillFile)) {
    return { exists: true, state: "symlink", skillDir, skillFile };
  }

  let stat;
  try {
    stat = fs.lstatSync(skillFile);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { exists: false, state: "not_installed", skillDir, skillFile };
    }
    return { exists: true, state: "invalid", skillDir, skillFile };
  }

  if (!stat.isFile()) {
    return { exists: true, state: "invalid", skillDir, skillFile };
  }

  if (bundledNormalized === null) {
    return { exists: true, state: "installed", skillDir, skillFile };
  }

  try {
    const installedNormalized = normalizeLineEndings(fs.readFileSync(skillFile, "utf8"));
    const state = installedNormalized === bundledNormalized ? "installed" : "outdated";
    return { exists: true, state, skillDir, skillFile };
  } catch {
    return { exists: true, state: "outdated", skillDir, skillFile };
  }
}

function resolveActiveTarget(agent, skillId, bundledNormalized) {
  const primary = inspectSkillFile(agent.skillsDir, skillId, bundledNormalized);
  if (primary.exists || !agent.legacySkillsDir) {
    return primary;
  }

  const legacy = inspectSkillFile(agent.legacySkillsDir, skillId, bundledNormalized);
  if (legacy.exists) {
    return legacy;
  }

  return primary;
}

function buildCandidateNames(platform, env) {
  if (platform !== "win32") return [CLI_BINARY_NAME];

  const pathExtRaw = getEnvCaseInsensitive(env, "PATHEXT");
  const rawExtensions = (pathExtRaw || DEFAULT_WIN_PATHEXT.join(";"))
    .split(";")
    .map((ext) => ext.trim())
    .filter(Boolean);

  // On real Windows NTFS is case-insensitive, so one case per extension avoids redundant stats.
  if (process.platform === "win32") {
    return [...new Set(rawExtensions.map((ext) => `${CLI_BINARY_NAME}${ext.toLowerCase()}`))];
  }

  return [
    ...new Set([
      ...rawExtensions.map((ext) => `${CLI_BINARY_NAME}${ext.toLowerCase()}`),
      ...rawExtensions.map((ext) => `${CLI_BINARY_NAME}${ext.toUpperCase()}`),
    ]),
  ];
}

async function findExecutableInPath(pathValue, platform, env) {
  if (!pathValue || typeof pathValue !== "string") return null;

  const isWin = platform === "win32";
  const delimiter = isWin ? ";" : ":";
  const candidateNames = buildCandidateNames(platform, env);

  const entries = pathValue
    .split(delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);

  for (const dir of entries) {
    for (const name of candidateNames) {
      const fullPath = path.join(dir, name);
      try {
        const stat = await fs.promises.stat(fullPath);
        if (!stat.isFile()) continue;
        if (!isWin) {
          await fs.promises.access(fullPath, fs.constants.X_OK);
        }
        return fullPath;
      } catch {
        // continue scanning
      }
    }
  }
  return null;
}

function extractSentinelPath(stdout) {
  if (typeof stdout !== "string") return null;
  const startIndex = stdout.indexOf(PATH_SENTINEL_START);
  if (startIndex === -1) return null;
  const valueStart = startIndex + PATH_SENTINEL_START.length;
  const endIndex = stdout.indexOf(PATH_SENTINEL_END, valueStart);
  if (endIndex === -1) return null;
  const extracted = stdout.slice(valueStart, endIndex).trim();
  return extracted || null;
}

async function runLoginShellProbe(shellPath, shellName, interactive, execShell) {
  const command =
    shellName === "fish"
      ? `printf "${PATH_SENTINEL_START}%s${PATH_SENTINEL_END}" (string join ":" $PATH)`
      : `printf "${PATH_SENTINEL_START}%s${PATH_SENTINEL_END}" "$PATH"`;
  const flag = interactive ? "-ilc" : "-lc";
  const runner =
    execShell ||
    ((file, args, opts) => execFileAsync(file, args, opts).then((result) => result.stdout));
  try {
    const stdout = await runner(shellPath, [flag, command], {
      timeout: LOGIN_SHELL_TIMEOUT_MS,
      windowsHide: true,
      env: { ...process.env, DISABLE_AUTO_UPDATE: "true" },
    });
    return extractSentinelPath(stdout);
  } catch {
    return null;
  }
}

async function probeDarwinLoginShellPath(env, options = {}) {
  const forceRefresh = options.refresh === true;
  if (!forceRefresh && cachedLoginShellPath !== null) {
    return cachedLoginShellPath;
  }

  if (inFlightLoginShellProbe) {
    return inFlightLoginShellProbe;
  }

  const shellPath = getEnvCaseInsensitive(env, "SHELL") || "/bin/zsh";
  const shellName = path.basename(shellPath);
  if (!ALLOWED_SHELL_BASENAMES.has(shellName)) return null;

  const probePromise = (async () => {
    const loginPath = await runLoginShellProbe(shellPath, shellName, false, options.execShell);
    // zsh/bash skip ~/.zshrc and ~/.bashrc in non-interactive login shells; merge both when available.
    const interactivePath =
      shellName === "zsh" || shellName === "bash"
        ? await runLoginShellProbe(shellPath, shellName, true, options.execShell)
        : null;

    const merged = [interactivePath, loginPath].filter(Boolean).join(":") || null;
    if (merged !== null) {
      cachedLoginShellPath = merged;
    }
    return merged;
  })();

  inFlightLoginShellProbe = probePromise;
  try {
    return await probePromise;
  } finally {
    if (inFlightLoginShellProbe === probePromise) {
      inFlightLoginShellProbe = null;
    }
  }
}

function resetLoginShellPathCache() {
  cachedLoginShellPath = null;
  inFlightLoginShellProbe = null;
}

async function checkCliOnPath(options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const currentPath = getEnvCaseInsensitive(env, "PATH");

  const directMatch = await findExecutableInPath(currentPath, platform, env);
  if (directMatch) {
    return { onPath: true, resolvedPath: directMatch };
  }

  // Packaged macOS apps launched from Finder do not inherit user shell PATH
  // additions (nvm, volta, fnm, homebrew, npm-global).
  const shouldProbeShell =
    platform === "darwin" &&
    options.probeLoginShell !== false &&
    (options.env === undefined || options.probeLoginShell === true);
  if (shouldProbeShell) {
    const loginPath = await probeDarwinLoginShellPath(env, options);
    const loginMatch = await findExecutableInPath(loginPath, platform, env);
    if (loginMatch) {
      return { onPath: true, resolvedPath: loginMatch };
    }
  }

  return { onPath: false, resolvedPath: null };
}

async function getAgentSkillsStatus(options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const platform = options.platform || process.platform;
  const bundledContents = {};
  const skills = {};

  for (const skillId of SKILL_IDS) {
    const raw = readBundledSkill(skillId, options);
    bundledContents[skillId] = raw === null ? null : normalizeLineEndings(raw);
    skills[skillId] = { available: raw !== null };
  }

  const agents = AGENT_IDS.map((agentId) => {
    const agent = getAgentDefinition(agentId, options);
    const statuses = {};

    for (const skillId of SKILL_IDS) {
      const target = resolveActiveTarget(agent, skillId, bundledContents[skillId]);
      statuses[skillId] = {
        state: target.state,
        displayPath: formatDisplayPath(target.skillDir, homeDir, platform),
      };
    }

    return {
      id: agent.id,
      name: agent.name,
      statuses,
    };
  });

  const cli = await checkCliOnPath(options);
  return { cli, skills, agents };
}

function renameOverwritingWithRetry(from, to) {
  for (const delay of WIN_RENAME_RETRY_DELAYS_MS) {
    try {
      fs.renameSync(from, to);
      return;
    } catch (error) {
      if (process.platform !== "win32" || !WIN_BUSY_CODES.has(error?.code)) throw error;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delay);
    }
  }
  fs.renameSync(from, to);
}

function writeFileAtomically(targetFile, content) {
  const dir = path.dirname(targetFile);
  fs.mkdirSync(dir, { recursive: true });

  const tempFile = path.join(
    dir,
    `.${SKILL_FILENAME}.${crypto.randomBytes(6).toString("hex")}.tmp`
  );
  try {
    fs.writeFileSync(tempFile, content, "utf8");
    renameOverwritingWithRetry(tempFile, targetFile);
  } catch (error) {
    try {
      fs.unlinkSync(tempFile);
    } catch {
      // ignore cleanup failure
    }
    throw error;
  }
}

function unlinkSkillTarget(target) {
  fs.unlinkSync(target.skillFile);
  try {
    if (fs.readdirSync(target.skillDir).length === 0) {
      fs.rmdirSync(target.skillDir);
    }
  } catch {
    // Leave the directory in place if it holds other files or cannot be removed.
  }
}

function installAgentSkill(agentId, skillId, options = {}) {
  if (!isValidAgentId(agentId) || !isValidSkillId(skillId)) {
    return { ok: false, error: "invalid" };
  }

  const bundledContent = readBundledSkill(skillId, options);
  if (bundledContent === null) {
    return { ok: false, error: "unavailable" };
  }

  const homeDir = options.homeDir || os.homedir();
  const platform = options.platform || process.platform;
  const agent = getAgentDefinition(agentId, options);
  const bundledNormalized = normalizeLineEndings(bundledContent);
  const target = resolveActiveTarget(agent, skillId, bundledNormalized);

  if (target.state === "symlink") {
    return { ok: false, error: "symlink" };
  }

  if (target.state === "invalid") {
    return { ok: false, error: "invalidTarget" };
  }

  const displayPath = formatDisplayPath(target.skillDir, homeDir, platform);

  if (target.exists && target.state === "installed") {
    return { ok: true, status: { state: "installed", displayPath } };
  }

  if (target.exists && target.state === "outdated" && options.overwrite !== true) {
    return { ok: false, error: "exists", displayPath };
  }

  try {
    writeFileAtomically(target.skillFile, bundledContent);
    return { ok: true, status: { state: "installed", displayPath } };
  } catch (error) {
    debugLogger.warn("Failed to install agent skill", {
      agentId,
      skillId,
      targetFile: target.skillFile,
      error: error?.message,
    });
    return { ok: false, error: mapFsError(error) };
  }
}

function removeAgentSkill(agentId, skillId, options = {}) {
  if (!isValidAgentId(agentId) || !isValidSkillId(skillId)) {
    return { ok: false, error: "invalid" };
  }

  const homeDir = options.homeDir || os.homedir();
  const platform = options.platform || process.platform;
  const agent = getAgentDefinition(agentId, options);
  const candidates = [inspectSkillFile(agent.skillsDir, skillId, null)];
  if (agent.legacySkillsDir) {
    candidates.push(inspectSkillFile(agent.legacySkillsDir, skillId, null));
  }

  const existing = candidates.filter((entry) => entry.exists);
  if (existing.length === 0) {
    return {
      ok: true,
      removed: false,
      status: {
        state: "not_installed",
        displayPath: formatDisplayPath(path.join(agent.skillsDir, skillId), homeDir, platform),
      },
    };
  }

  if (existing.some((entry) => entry.state === "symlink")) {
    return { ok: false, error: "symlink" };
  }

  if (existing.some((entry) => entry.state === "invalid")) {
    return { ok: false, error: "invalidTarget" };
  }

  try {
    for (const entry of existing) {
      unlinkSkillTarget(entry);
    }
    const postTarget = resolveActiveTarget(agent, skillId, null);
    return {
      ok: true,
      removed: true,
      status: {
        state: postTarget.state,
        displayPath: formatDisplayPath(postTarget.skillDir, homeDir, platform),
      },
    };
  } catch (error) {
    debugLogger.warn("Failed to remove agent skill", {
      agentId,
      skillId,
      error: error?.message,
    });
    return { ok: false, error: mapFsError(error) };
  }
}

module.exports = {
  AGENT_IDS,
  SKILL_IDS,
  isValidAgentId,
  isValidSkillId,
  resolveBundledSkillPath,
  extractSentinelPath,
  resetLoginShellPathCache,
  checkCliOnPath,
  getAgentSkillsStatus,
  installAgentSkill,
  removeAgentSkill,
};
