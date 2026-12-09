const {
  isValidAgentId,
  isValidSkillId,
  getAgentSkillsStatus,
  installAgentSkill,
  removeAgentSkill,
} = require("./agentSkillInstaller");

const INVALID = { ok: false, error: "invalid" };

function registerAgentSkillsIpc({ ipcMain, installer }) {
  const getStatus = installer?.getAgentSkillsStatus ?? getAgentSkillsStatus;
  const install = installer?.installAgentSkill ?? installAgentSkill;
  const remove = installer?.removeAgentSkill ?? removeAgentSkill;

  ipcMain.handle("agent-skills-status", () => getStatus());

  ipcMain.handle("agent-skills-install", (_event, agentId, skillId, options) => {
    if (!isValidAgentId(agentId) || !isValidSkillId(skillId)) return INVALID;
    if (options !== undefined && (typeof options !== "object" || options === null)) {
      return INVALID;
    }
    if (options?.overwrite !== undefined && typeof options.overwrite !== "boolean") {
      return INVALID;
    }
    return install(agentId, skillId, { overwrite: options?.overwrite === true });
  });

  ipcMain.handle("agent-skills-remove", (_event, agentId, skillId) => {
    if (!isValidAgentId(agentId) || !isValidSkillId(skillId)) return INVALID;
    return remove(agentId, skillId);
  });
}

module.exports = { registerAgentSkillsIpc };
