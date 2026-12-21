const { isCanonicalAppVersion } = require("./appVersion");

const POLICY_CAPABILITY_VERSION = "1";
// Features this build can actually run. The server gates Hosted STT on these
// wire capability tokens, not on the version alone, so an older build that
// passes the version gate is never handed a route it would silently reroute.
// Without participant-notice-v1, a required notice turns meeting recording off.
const CLIENT_CAPABILITIES =
  "orukeet,orukeet-pipeline-v2,orukeet-language-routing,enterprise-audio-v1,private-workspace-placement,managed-anthropic,gemini-gateway-v1,participant-notice-v1,meeting-gemini-v1";
const WORKSPACE_REMOVAL_CAPABILITY = "workspace-removal-v1";
const WORKSPACE_ID_HEADER = "x-openwhispr-workspace-id";

// The workspace the user is working in: the API checks that workspace's plan.
// Without one it resolves the plan account-wide, as it always has.
function withWorkspaceHeader(headers, workspaceId) {
  return typeof workspaceId === "string" && workspaceId
    ? { ...headers, [WORKSPACE_ID_HEADER]: workspaceId }
    : headers;
}

function withPolicyRequestHeaders(headers, appVersion, workspaceId = null, extraCapabilities = []) {
  if (!isCanonicalAppVersion(appVersion)) {
    throw new Error("Policy requests require a canonical app version");
  }
  const capabilities =
    extraCapabilities.length > 0
      ? [CLIENT_CAPABILITIES, ...extraCapabilities].join(",")
      : CLIENT_CAPABILITIES;
  return withWorkspaceHeader(
    {
      ...headers,
      "x-openwhispr-policy-version": POLICY_CAPABILITY_VERSION,
      "x-openwhispr-version": appVersion,
      "x-openwhispr-capabilities": capabilities,
    },
    workspaceId
  );
}

module.exports = {
  CLIENT_CAPABILITIES,
  POLICY_CAPABILITY_VERSION,
  WORKSPACE_ID_HEADER,
  WORKSPACE_REMOVAL_CAPABILITY,
  withPolicyRequestHeaders,
  withWorkspaceHeader,
};
