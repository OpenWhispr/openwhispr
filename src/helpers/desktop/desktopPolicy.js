const { isScreenContextBlocked } = require("../workspacePolicyManager");

/**
 * Main-process policy gate for desktop UI control (instant commands, Background, and Control modes).
 * Guests and unmanaged users retain access; managed deployments fail closed when
 * unresolved, errored, or when `agentEnabled`, `screenContextEnabled`, or
 * `desktopControlEnabled` is disabled.
 */
function desktopControlPolicyState(snapshot) {
  if (!snapshot || snapshot.status === "error" || snapshot.code === "POLICY_UNRESOLVABLE") {
    return "unavailable";
  }
  if (snapshot.success !== true || typeof snapshot.managed !== "boolean") {
    return "unavailable";
  }
  if (!snapshot.managed) return "allowed";

  const features = snapshot.policy?.features;
  if (!features || typeof features !== "object") return "unavailable";
  if (
    features.agentEnabled === false ||
    isScreenContextBlocked(snapshot) ||
    features.desktopControlEnabled === false
  ) {
    return "blocked";
  }
  return "allowed";
}

function desktopPolicyRefusal(snapshot) {
  const state = desktopControlPolicyState(snapshot);
  if (state === "allowed") return null;
  return state === "blocked" ? "policy_blocked" : "policy_unavailable";
}

module.exports = {
  desktopControlPolicyState,
  desktopPolicyRefusal,
};
