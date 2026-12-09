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
const LOGIN_SHELL_TIMEOUT_MS = 1500;
const ALLOWED_SHELL_BASENAMES = new Set(["zsh", "bash", "sh", "fish", "ksh", "dash"]);

let cachedLoginShellPath = null;
let loginShellProbed = false;

function isValidSkillId(skillId) {
  return typeof skillId === "string" && SKILL_ID_SET.has(skillId);
}

function isValidAgentId(agentId) {
  return typeof agentId === "string" && AGENT_ID_SET.has(agentId);
}

function normalizeLineEndings(text) {
  return text.replace(/\r\n/g, "\n");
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

function formatDisplayPath(targetDir, homeDir) {
  if (targetDir === homeDir) return "~";
  const prefix = homeDir.endsWith(path.sep) ? homeDir : `${homeDir}${path.sep}`;
  if (targetDir.startsWith(prefix)) {
    const relative = targetDir.slice(prefix.length).split(path.sep).join("/");
    return `~/${relative}`;
  }
  return targetDir;
}

function getAgentDefinition(agentId, options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const env = options.env || process.env;

  switch (agentId) {
    case "claude-code": {
      const rootDir = path.join(homeDir, ".claude");
      return {
        id: "claude-code",
        name: "Claude Code",
        detectDirs: [rootDir],
        skillsDir: path.join(rootDir, "skills"),
        legacySkillsDir: null,
      };
    }
    case "codex": {
      const codexRoot = path.join(homeDir, ".codex");
      const agentsRoot = path.join(homeDir, ".agents");
      return {
        id: "codex",
        name: "Codex",
        detectDirs: [codexRoot, agentsRoot],
        skillsDir: path.join(agentsRoot, "skills"),
        legacySkillsDir: path.join(codexRoot, "skills"),
      };
    }
    case "opencode": {
      const xdgConfigHome =
        typeof env.XDG_CONFIG_HOME === "string" ? env.XDG_CONFIG_HOME.trim() : "";
      const rootDir = xdgConfigHome
        ? path.join(xdgConfigHome, "opencode")
        : path.join(homeDir, ".config", "opencode");
      return {
        id: "opencode",
        name: "OpenCode",
        detectDirs: [rootDir],
        skillsDir: path.join(rootDir, "skills"),
        legacySkillsDir: null,
      };
    }
    case "pi": {
      const piAgentDir =
        typeof env.PI_CODING_AGENT_DIR === "string" ? env.PI_CODING_AGENT_DIR.trim() : "";
      const rootDir = piAgentDir || path.join(homeDir, ".pi", "agent");
      const detectDirs = piAgentDir ? [piAgentDir] : [path.join(homeDir, ".pi")];
      return {
        id: "pi",
        name: "Pi",
        detectDirs,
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

function directoryExists(dirPath) {
  try {
    return fs.statSync(dirPath).isDirectory();
  } catch {
    return false;
  }
}

function inspectSkillFile(skillsDir, skillId, bundledNormalized) {
  const skillDir = path.join(skillsDir, skillId);
  const skillFile = path.join(skillDir, SKILL_FILENAME);

  if (isSymlink(skillDir) || isSymlink(skillFile)) {
    return { exists: true, symlink: true, state: "outdated", skillDir, skillFile };
  }

  let stat;
  try {
    stat = fs.lstatSync(skillFile);
  } catch (error) {
    if (error?.code === "ENOENT") {
      return { exists: false, symlink: false, state: "not_installed", skillDir, skillFile };
    }
    return { exists: false, symlink: false, state: "not_installed", skillDir, skillFile };
  }

  if (!stat.isFile()) {
    return { exists: true, symlink: false, state: "outdated", skillDir, skillFile };
  }

  if (bundledNormalized === null) {
    return { exists: true, symlink: false, state: "installed", skillDir, skillFile };
  }

  try {
    const installedNormalized = normalizeLineEndings(fs.readFileSync(skillFile, "utf8"));
    const state = installedNormalized === bundledNormalized ? "installed" : "outdated";
    return { exists: true, symlink: false, state, skillDir, skillFile };
  } catch {
    return { exists: true, symlink: false, state: "outdated", skillDir, skillFile };
  }
}

function resolveActiveTarget(agent, skillId, bundledNormalized) {
  const primary = inspectSkillFile(agent.skillsDir, skillId, bundledNormalized);
  if (primary.exists || !agent.legacySkillsDir) {
    return { ...primary, legacy: false };
  }

  const legacy = inspectSkillFile(agent.legacySkillsDir, skillId, bundledNormalized);
  if (legacy.exists) {
    return { ...legacy, legacy: true };
  }

  return { ...primary, legacy: false };
}

function findExecutableInPath(pathValue, platform, env) {
  if (!pathValue || typeof pathValue !== "string") return null;

  const isWin = platform === "win32";
  const delimiter = isWin ? ";" : ":";
  const rawExtensions = isWin
    ? (env.PATHEXT || DEFAULT_WIN_PATHEXT.join(";"))
        .split(";")
        .map((ext) => ext.trim())
        .filter(Boolean)
    : [""];
  const candidateNames = isWin
    ? [
        ...new Set([
          ...rawExtensions.map((ext) => `${CLI_BINARY_NAME}${ext.toLowerCase()}`),
          ...rawExtensions.map((ext) => `${CLI_BINARY_NAME}${ext.toUpperCase()}`),
          CLI_BINARY_NAME,
        ]),
      ]
    : [CLI_BINARY_NAME];

  const entries = pathValue
    .split(delimiter)
    .map((entry) => entry.trim().replace(/^"(.*)"$/, "$1"))
    .filter(Boolean);

  for (const dir of entries) {
    for (const name of candidateNames) {
      const fullPath = path.join(dir, name);
      try {
        const stat = fs.statSync(fullPath);
        if (!stat.isFile()) continue;
        if (!isWin) {
          fs.accessSync(fullPath, fs.constants.X_OK);
        }
        return fullPath;
      } catch {
        // continue scanning
      }
    }
  }
  return null;
}

async function probeDarwinLoginShellPath(env) {
  if (loginShellProbed) return cachedLoginShellPath;
  loginShellProbed = true;

  const shellPath = env.SHELL || "/bin/zsh";
  const shellName = path.basename(shellPath);
  if (!ALLOWED_SHELL_BASENAMES.has(shellName)) return null;

  // Fish uses a space-separated PATH variable; join with ":" when probing fish.
  const command = shellName === "fish" ? 'string join ":" $PATH' : 'printf "%s" "$PATH"';
  try {
    const { stdout } = await execFileAsync(shellPath, ["-lc", command], {
      timeout: LOGIN_SHELL_TIMEOUT_MS,
      windowsHide: true,
    });
    const trimmed = stdout.trim();
    cachedLoginShellPath = trimmed || null;
  } catch {
    cachedLoginShellPath = null;
  }
  return cachedLoginShellPath;
}

async function checkCliOnPath(options = {}) {
  const platform = options.platform || process.platform;
  const env = options.env || process.env;
  const currentPath = env.PATH || env.Path || "";

  const directMatch = findExecutableInPath(currentPath, platform, env);
  if (directMatch) {
    return { onPath: true, resolvedPath: directMatch };
  }

  // Packaged macOS apps launched from Finder do not inherit user shell PATH
  // additions (nvm, volta, fnm, homebrew, npm-global).
  const shouldProbeShell =
    platform === "darwin" && options.probeLoginShell !== false && options.env === undefined;
  if (shouldProbeShell) {
    const loginPath = await probeDarwinLoginShellPath(env);
    const loginMatch = findExecutableInPath(loginPath, platform, env);
    if (loginMatch) {
      return { onPath: true, resolvedPath: loginMatch };
    }
  }

  return { onPath: false, resolvedPath: null };
}

async function getAgentSkillsStatus(options = {}) {
  const homeDir = options.homeDir || os.homedir();
  const bundledContents = {};
  const skills = {};

  for (const skillId of SKILL_IDS) {
    const raw = readBundledSkill(skillId, options);
    bundledContents[skillId] = raw === null ? null : normalizeLineEndings(raw);
    skills[skillId] = { available: raw !== null };
  }

  const agents = AGENT_IDS.map((agentId) => {
    const agent = getAgentDefinition(agentId, options);
    const detected = agent.detectDirs.some(directoryExists);
    const statuses = {};

    for (const skillId of SKILL_IDS) {
      const target = resolveActiveTarget(agent, skillId, bundledContents[skillId]);
      statuses[skillId] = {
        state: target.state,
        displayPath: formatDisplayPath(target.skillDir, homeDir),
        legacy: target.legacy,
      };
    }

    return {
      id: agent.id,
      name: agent.name,
      detected,
      statuses,
    };
  });

  const cli = await checkCliOnPath(options);
  return { cli, skills, agents };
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
    fs.renameSync(tempFile, targetFile);
  } catch (error) {
    try {
      fs.unlinkSync(tempFile);
    } catch {
      // ignore cleanup failure
    }
    throw error;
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
  const agent = getAgentDefinition(agentId, options);
  const bundledNormalized = normalizeLineEndings(bundledContent);
  const target = resolveActiveTarget(agent, skillId, bundledNormalized);

  if (target.symlink) {
    return { ok: false, error: "symlink" };
  }

  if (target.exists && target.state === "outdated" && options.overwrite !== true) {
    return {
      ok: false,
      error: "exists",
      displayPath: formatDisplayPath(target.skillDir, homeDir),
    };
  }

  try {
    writeFileAtomically(target.skillFile, bundledContent);
    return {
      ok: true,
      status: {
        state: "installed",
        displayPath: formatDisplayPath(target.skillDir, homeDir),
        legacy: target.legacy,
      },
    };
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
  const agent = getAgentDefinition(agentId, options);
  const target = resolveActiveTarget(agent, skillId, null);

  if (target.symlink) {
    return { ok: false, error: "symlink" };
  }

  if (!target.exists) {
    return {
      ok: true,
      removed: false,
      status: {
        state: "not_installed",
        displayPath: formatDisplayPath(path.join(agent.skillsDir, skillId), homeDir),
        legacy: false,
      },
    };
  }

  try {
    fs.unlinkSync(target.skillFile);
    try {
      if (fs.readdirSync(target.skillDir).length === 0) {
        fs.rmdirSync(target.skillDir);
      }
    } catch {
      // Leave the directory in place if it holds other files or cannot be removed.
    }
    return {
      ok: true,
      removed: true,
      status: {
        state: "not_installed",
        displayPath: formatDisplayPath(path.join(agent.skillsDir, skillId), homeDir),
        legacy: false,
      },
    };
  } catch (error) {
    debugLogger.warn("Failed to remove agent skill", {
      agentId,
      skillId,
      targetFile: target.skillFile,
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
  checkCliOnPath,
  getAgentSkillsStatus,
  installAgentSkill,
  removeAgentSkill,
};
