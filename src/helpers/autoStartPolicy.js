// SMAppService can leave an item pending approval in System Settings.
function resolveAutoStartState({ openAtLogin, status }) {
  return { enabled: !!openAtLogin, requiresApproval: status === "requires-approval" };
}

// Do not replay a cold-start OAuth callback or reopen hidden after a restart.
function getRelaunchOptions({ argv, protocol }) {
  const args = argv
    .slice(1)
    .filter((arg) => arg !== "--hidden" && !arg.startsWith(`${protocol}://`));
  return { args };
}

module.exports = { resolveAutoStartState, getRelaunchOptions };
