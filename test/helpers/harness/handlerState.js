const AgentStreamRequestRegistry = require("../../../src/helpers/agentStreamRequestRegistry");
const { createUploadCancelRegistry } = require("../../../src/helpers/uploadCancelRegistry");

function withHandlerState(context) {
  if (!Object.hasOwn(context, "_uploadCancelRegistry"))
    context._uploadCancelRegistry = createUploadCancelRegistry();
  for (const key of ["_enterpriseReasoningRequests", "_calendarAuthorizationRequests"]) {
    if (!Object.hasOwn(context, key)) context[key] = new AgentStreamRequestRegistry();
  }
  return context;
}

module.exports = { withHandlerState };
