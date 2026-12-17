const test = require("node:test");
const assert = require("node:assert/strict");

test("send_capture_to_app forwards active captureId and reports sent vs awaiting_selection", async (t) => {
  const calls = [];
  const prevWindow = globalThis.window;
  let nextResult = {
    success: true,
    delivered: true,
    targetLabel: "Claude",
    mode: "image-then-text",
  };
  globalThis.window = {
    electronAPI: {
      annotateSendToApp: async (payload) => {
        calls.push(payload);
        return nextResult;
      },
    },
  };
  t.after(() => {
    if (prevWindow === undefined) delete globalThis.window;
    else globalThis.window = prevWindow;
  });

  const { createSendCaptureToAppTool } =
    await import("../../src/services/tools/sendCaptureToAppTool.ts");
  const { isUnbackedClaim } = await import("../../src/components/chat/actionClaims.ts");

  let activeCaptureId = "cap-42";
  const tool = createSendCaptureToAppTool({
    getActiveCaptureId: () => activeCaptureId,
    getAutoSubmit: () => true,
  });

  const sent = await tool.execute({ target: "Claude", prompt: "Fix alignment" });
  assert.equal(sent.success, true);
  assert.equal(sent.data.status, "sent");
  assert.deepEqual(calls[0], {
    captureId: "cap-42",
    target: "Claude",
    prompt: "Fix alignment",
    autoSubmit: true,
  });

  // A truthful "I've sent" reply is backed once status === "sent".
  assert.equal(
    isUnbackedClaim("I've sent the screenshot to Claude.", {
      turnCalls: [
        {
          id: "c1",
          name: "send_capture_to_app",
          arguments: "{}",
          status: "completed",
          metadata: sent.data,
        },
      ],
      earlierCalls: [],
      isOffered: (name) => name === "send_capture_to_app",
      request: { text: "Send this to Claude" },
    }),
    false
  );

  // Without an attached capture, awaiting_selection is NOT treated as already sent.
  activeCaptureId = null;
  nextResult = {
    success: true,
    awaitingSelection: true,
    targetId: "claude",
    targetLabel: "Claude",
  };
  const waiting = await tool.execute({ target: "Claude", prompt: "Fix alignment" });
  assert.equal(waiting.success, true);
  assert.equal(waiting.data.status, "awaiting_selection");
  assert.equal(
    isUnbackedClaim("I've sent the screenshot to Claude.", {
      turnCalls: [
        {
          id: "c2",
          name: "send_capture_to_app",
          arguments: "{}",
          status: "completed",
          metadata: waiting.data,
        },
      ],
      earlierCalls: [],
      isOffered: (name) => name === "send_capture_to_app",
      request: { text: "Send this to Claude" },
    }),
    true
  );

  // Target not found surfaces available targets clearly.
  nextResult = {
    success: false,
    error: "target_not_found",
    availableTargets: ["Claude Code", "Cursor"],
  };
  const missing = await tool.execute({ target: "UnknownApp" });
  assert.equal(missing.success, false);
  assert.match(missing.displayText, /Claude Code, Cursor/);
});
