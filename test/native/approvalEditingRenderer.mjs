import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { ApprovalCard } from "../../src/components/chat/ApprovalCard";
import {
  approvalKey,
  approveAction,
  requestApproval,
  useConnectorApprovalStore,
} from "../../src/stores/connectorApprovalStore";

const fields = {
  to: ["original@example.org"],
  cc: ["friend@example.net"],
  subject: "Recap",
  body: "التاريخ 3\u200f/12\u200f/2026",
};
const key = approvalKey("message", "tool");
const preview = { verbKey: "email", fields, body: fields.body, accountLabel: "me@example.org" };
window.electronAPI = {
  async connectorCommit(id, edits) {
    window.committed = edits;
    return { state: "sent" };
  },
};
requestApproval(
  { messageId: "message", toolCallId: "tool", signal: new AbortController().signal },
  { actionId: "action", connectorId: "gmail", preview }
);
window.approve = () => approveAction(key);
window.draft = () => useConnectorApprovalStore.getState().entries[key].draft.fields;

function Card() {
  const entry = useConnectorApprovalStore((state) => state.entries[key]);
  return createElement(ApprovalCard, { entry });
}

const root = createRoot(document.querySelector("main"));
flushSync(() => root.render(createElement(Card)));
