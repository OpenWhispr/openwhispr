const debugLogger = require("./debugLogger");
const {
  isValidAgentId,
  isValidSkillId,
  getAgentSkillsStatus,
  installAgentSkill,
  removeAgentSkill,
} = require("./agentSkillInstaller");

const INVALID = { ok: false, error: "invalid" };
const UNAUTHORIZED = { ok: false, error: "unauthorized" };

function isPlainObject(value) {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function registerAgentSkillsIpc({ ipcMain, installer, isAuthorizedSender }) {
  const getStatus = installer?.getAgentSkillsStatus ?? getAgentSkillsStatus;
  const install = installer?.installAgentSkill ?? installAgentSkill;
  const remove = installer?.removeAgentSkill ?? removeAgentSkill;
  const checkSender = typeof isAuthorizedSender === "function" ? isAuthorizedSender : () => true;

  ipcMain.handle("agent-skills-status", async (event, options) => {
    if (!checkSender(event)) return null;
    if (options !== undefined && !isPlainObject(options)) return null;
    if (options?.refresh !== undefined && typeof options.refresh !== "boolean") return null;
    try {
      return await getStatus({ refresh: options?.refresh === true });
    } catch (error) {
      debugLogger.warn("Failed to inspect agent skills status", { error: error?.message });
      return null;
    }
  });

  ipcMain.handle("agent-skills-install", (event, agentId, skillId, options) => {
    if (!checkSender(event)) return UNAUTHORIZED;
    if (!isValidAgentId(agentId) || !isValidSkillId(skillId)) return INVALID;
    if (options !== undefined && !isPlainObject(options)) return INVALID;
    if (options?.overwrite !== undefined && typeof options.overwrite !== "boolean") {
      return INVALID;
    }
    try {
      return install(agentId, skillId, { overwrite: options?.overwrite === true });
    } catch (error) {
      debugLogger.warn("Unexpected error installing agent skill", {
        agentId,
        skillId,
        error: error?.message,
      });
      return { ok: false, error: "unknown" };
    }
  });

  ipcMain.handle("agent-skills-remove", (event, agentId, skillId) => {
    if (!checkSender(event)) return UNAUTHORIZED;
    if (!isValidAgentId(agentId) || !isValidSkillId(skillId)) return INVALID;
    try {
      return remove(agentId, skillId);
    } catch (error) {
      debugLogger.warn("Unexpected error removing agent skill", {
        agentId,
        skillId,
        error: error?.message,
      });
      return { ok: false, error: "unknown" };
    }
  });
}

module.exports = { registerAgentSkillsIpc };
