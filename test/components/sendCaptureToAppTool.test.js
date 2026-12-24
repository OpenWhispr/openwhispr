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
  let autoSubmit = true;
  const tool = createSendCaptureToAppTool({
    allowsTarget: () => true,
    getActiveCaptureId: () => activeCaptureId,
    getAutoSubmit: () => autoSubmit,
  });

  const sent = await tool.execute({ target: "Claude", prompt: "Fix alignment" });
  assert.equal(sent.success, true);
  assert.equal(sent.data.status, "sent");
  assert.equal(sent.data.autoSubmitted, true);
  assert.deepEqual(calls[0], {
    captureId: "cap-42",
    target: "Claude",
    prompt: "Fix alignment",
    autoSubmit: true,
    includeScreenshot: true,
  });

  // When autoSubmit is false, report status: "pasted" so the assistant tells
  // the user the content is ready to review & press Enter instead of already sent.
  autoSubmit = false;
  const pasted = await tool.execute({ target: "Claude", prompt: "Fix alignment" });
  assert.equal(pasted.success, true);
  assert.equal(pasted.data.status, "pasted");
  assert.equal(pasted.data.autoSubmitted, false);
  assert.match(pasted.displayText, /Pasted screenshot and prompt into Claude/i);
  assert.equal(
    isUnbackedClaim("I've sent the screenshot to Claude.", {
      turnCalls: [
        {
          id: "c1b",
          name: "send_capture_to_app",
          arguments: "{}",
          status: "completed",
          metadata: pasted.data,
        },
      ],
      earlierCalls: [],
      isOffered: (name) => name === "send_capture_to_app",
      request: { text: "Send this to Claude" },
    }),
    false
  );
  autoSubmit = true;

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

  // Without an attached capture and with explicit include_screenshot: true,
  // awaiting_selection is NOT treated as already sent.
  activeCaptureId = null;
  nextResult = {
    success: true,
    awaitingSelection: true,
    targetId: "claude",
    targetLabel: "Claude",
  };
  const waiting = await tool.execute({
    target: "Claude",
    prompt: "Fix alignment",
    include_screenshot: true,
  });
  assert.equal(waiting.success, true);
  assert.equal(waiting.data.status, "awaiting_selection");
  assert.equal(calls.at(-1).includeScreenshot, true);

  // Without an attached capture and without include_screenshot, defaults to text-only (no crop overlay).
  autoSubmit = false;
  nextResult = {
    success: true,
    delivered: true,
    autoSubmitted: false,
    targetLabel: "Gemini",
    mode: "text-only",
  };
  const textOnly = await tool.execute({
    target: "Gemini",
    prompt: "Explore file access security",
  });
  assert.equal(textOnly.success, true);
  assert.equal(textOnly.data.status, "pasted");
  assert.equal(calls.at(-1).includeScreenshot, false);
  assert.equal(calls.at(-1).captureId, null);
  assert.match(textOnly.displayText, /Pasted prompt into Gemini/i);
  assert.doesNotMatch(textOnly.displayText, /screenshot/i);
  autoSubmit = true;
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

  // Text-only calls require a non-empty prompt and never invoke annotateSendToApp.
  const callsBeforeEmpty = calls.length;
  const emptyPrompt = await tool.execute({ target: "Gemini" });
  assert.equal(emptyPrompt.success, false);
  assert.equal(emptyPrompt.data.status, "empty_prompt");
  assert.equal(calls.length, callsBeforeEmpty);

  // Target not found surfaces available targets clearly.
  nextResult = {
    success: false,
    error: "target_not_found",
    availableTargets: ["Claude Code", "Cursor"],
  };
  const missing = await tool.execute({ target: "UnknownApp", prompt: "Hello" });
  assert.equal(missing.success, false);
  assert.match(missing.displayText, /Claude Code, Cursor/);

  // Clipboard fallback / opened-url / clipboard-only report status: "copied" (never "sent").
  activeCaptureId = "cap-42";
  nextResult = {
    success: true,
    delivered: false,
    fallbackCopied: true,
    targetLabel: "Claude",
    mode: "image-then-text",
  };
  const copied = await tool.execute({ target: "Claude", prompt: "Fix alignment" });
  assert.equal(copied.success, true);
  assert.equal(copied.data.status, "copied");
  assert.equal(
    isUnbackedClaim("I've sent the screenshot to Claude.", {
      turnCalls: [
        {
          id: "c3",
          name: "send_capture_to_app",
          arguments: "{}",
          status: "completed",
          metadata: copied.data,
        },
      ],
      earlierCalls: [],
      isOffered: (name) => name === "send_capture_to_app",
      request: { text: "Send this to Claude" },
    }),
    true
  );

  // Earlier send to Claude cannot back a claim about sending to Cursor.
  assert.equal(
    isUnbackedClaim("It was sent to Cursor.", {
      turnCalls: [],
      earlierCalls: [
        {
          id: "c1",
          name: "send_capture_to_app",
          arguments: "{}",
          status: "completed",
          metadata: sent.data,
        },
      ],
      isOffered: (name) => name === "send_capture_to_app",
      request: { text: "Did you send it to Cursor?" },
    }),
    true
  );

  // new_chat argument forwards newChat: true to annotateSendToApp.
  nextResult = {
    success: true,
    delivered: true,
    autoSubmitted: false,
    targetLabel: "Antigravity",
    mode: "image-then-text",
  };
  await tool.execute({ target: "Antigravity", prompt: "Fresh thread", new_chat: true });
  assert.equal(calls.at(-1).newChat, true);

  // Prior-turn stashed capture never leaks onto a later turn's text-only request when
  // hasCurrentTurnCapture() is false, unless include_screenshot: true is explicitly passed.
  let currentTurnHasCapture = false;
  const scopedTool = createSendCaptureToAppTool({
    allowsTarget: () => true,
    getActiveCaptureId: () => "cap-prev-turn",
    hasCurrentTurnCapture: () => currentTurnHasCapture,
    getAutoSubmit: () => false,
  });
  nextResult = {
    success: true,
    delivered: true,
    autoSubmitted: false,
    targetLabel: "Gemini",
    mode: "text-only",
  };
  const laterTextOnly = await scopedTool.execute({
    target: "Gemini",
    prompt: "Write an ISO date regex",
  });
  assert.equal(laterTextOnly.success, true);
  assert.equal(calls.at(-1).includeScreenshot, false);
  assert.equal(calls.at(-1).captureId, null);

  nextResult = {
    success: true,
    delivered: true,
    autoSubmitted: false,
    targetLabel: "Gemini",
    mode: "image-then-text",
  };
  await scopedTool.execute({
    target: "Gemini",
    prompt: "Send that screenshot too",
    include_screenshot: true,
  });
  assert.equal(calls.at(-1).includeScreenshot, true);
  assert.equal(calls.at(-1).captureId, "cap-prev-turn");

  const countBeforeReject = calls.length;
  const restrictedTool = createSendCaptureToAppTool({
    allowsTarget: (name) => name === "Codex",
    getActiveCaptureId: () => "cap-1",
    getAutoSubmit: () => false,
  });
  const missingTarget = await restrictedTool.execute({ target: "   ", prompt: "Hello" });
  assert.equal(missingTarget.success, false);
  assert.equal(missingTarget.data.status, "invalid_target");
  assert.equal(missingTarget.displayText, "Missing target app name.");

  const unrequestedTarget = await restrictedTool.execute({ target: "Terminal", prompt: "Hello" });
  assert.equal(unrequestedTarget.success, false);
  assert.equal(unrequestedTarget.data.status, "invalid_target");
  assert.match(unrequestedTarget.displayText, /Terminal/);
  assert.equal(calls.length, countBeforeReject);
});
