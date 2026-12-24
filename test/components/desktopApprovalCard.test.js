const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRendererServer, installHappyDom } = require("../lib/rendererTestHarness");

function buildSampleApproval(overrides = {}) {
  const now = Date.now();
  return {
    approvalId: "apr-1",
    step: { type: "click", elementId: 1 },
    verdict: {
      decision: "confirm",
      category: "destructive",
      reason: "Destructive action\u200B in Terminal",
      riskScore: 0.85,
      fastInputBypass: false,
      accessibilityOnly: false,
    },
    mode: "control",
    appName: "Terminal",
    summary: 'Click on AXButton "Delete\u202E Repository"',
    createdAt: now - 500,
    expiresAt: now + 18_000,
    ...overrides,
  };
}

test("DesktopApprovalCard reveals hidden chars, blocks untrusted clicks, shows transient dwell & accessibility hints, handles Escape, and advances queue", async (t) => {
  let root = null;
  let storeMod = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    storeMod?.clearDesktopApprovals();
  });
  const happyWindow = await installHappyDom(t);
  const { act } = React;
  const { createRoot } = require("react-dom/client");

  let confirmCalls = [];
  let cancelCalls = [];
  let reportEscapeCalls = 0;
  let openAccessibilityCalls = 0;
  let nextConfirmReply = { ok: false, reason: "approval_dwell_too_short" };

  happyWindow.electronAPI = {
    openAccessibilitySettings: async () => {
      openAccessibilityCalls += 1;
      return { success: true };
    },
    desktopAgent: {
      confirmApproval: async (req) => {
        confirmCalls.push(req);
        return nextConfirmReply;
      },
      cancelApproval: async (req) => {
        cancelCalls.push(req);
        return { ok: true, cancelled: true };
      },
      reportEscape: async () => {
        reportEscapeCalls += 1;
        return { triggered: false, stopped: false };
      },
    },
  };

  const vite = await createRendererServer(t);
  await vite.ssrLoadModule("/i18n.ts");
  storeMod = await vite.ssrLoadModule("/stores/desktopApprovalStore.ts");
  const cardMod = await vite.ssrLoadModule("/components/chat/DesktopApprovalCard.tsx");
  const voiceLinesMod = await vite.ssrLoadModule("/services/voice/voiceLines.ts");

  assert.match(voiceLinesMod.onScreenLine("en", { awaitsApprove: true }), /click Approve/);
  assert.match(voiceLinesMod.onScreenLine("es", { awaitsApprove: true }), /Aprobar/);

  const host = happyWindow.document.createElement("div");
  happyWindow.document.body.appendChild(host);
  root = createRoot(host);

  function Harness() {
    const entry = storeMod.useDesktopApprovalStore((s) =>
      s.activeApprovalId ? (s.entries[s.activeApprovalId] ?? null) : null
    );
    return entry
      ? React.createElement(cardMod.DesktopApprovalCard, { entry, frameless: true })
      : null;
  }

  await act(async () => {
    storeMod.upsertDesktopApproval(buildSampleApproval());
    storeMod.upsertDesktopApproval(
      buildSampleApproval({
        approvalId: "apr-2",
        summary: 'Click on AXButton "Second Action"',
        createdAt: Date.now() - 450,
      })
    );
    root.render(React.createElement(Harness));
  });

  // First approval remains active while pending; hidden characters are revealed; countdown (<30s) shows
  const cardEl = host.querySelector("[data-desktop-approval-card='apr-1']");
  assert.ok(cardEl);
  assert.match(host.textContent, /\\u\{200B\}|U\+200B/i);
  assert.match(host.textContent, /\\u\{202E\}|U\+202E/i);
  assert.match(host.textContent, /Expires in \d+s/);

  // 1. Untrusted synthetic DOM click (isTrusted === false in happy-dom by default) is ignored
  const approveBtn = Array.from(host.querySelectorAll("button")).find((b) =>
    b.textContent.includes("Approve")
  );
  assert.ok(approveBtn);
  await act(async () => {
    approveBtn.dispatchEvent(new happyWindow.MouseEvent("click", { bubbles: true }));
  });
  assert.equal(confirmCalls.length, 0);

  // 2. Trusted physical click triggers confirmApproval; transient dwell rejection keeps card pending with hint
  const dispatchTrustedClick = (el) => {
    const ev = new happyWindow.MouseEvent("click", { bubbles: true });
    Object.defineProperty(ev, "isTrusted", { value: true });
    el.dispatchEvent(ev);
  };
  await act(async () => {
    dispatchTrustedClick(approveBtn);
  });
  assert.equal(confirmCalls.length, 1);
  assert.equal(storeMod.useDesktopApprovalStore.getState().entries["apr-1"].state, "pending");
  assert.match(host.textContent, /Wait a moment, then click Approve again/);

  // 3. Terminal accessibility_permission_required failure stays visible with Open Accessibility Settings + Dismiss
  nextConfirmReply = { ok: false, reason: "accessibility_permission_required" };
  await act(async () => {
    dispatchTrustedClick(approveBtn);
  });
  assert.equal(storeMod.useDesktopApprovalStore.getState().entries["apr-1"].state, "failed");
  assert.equal(storeMod.useDesktopApprovalStore.getState().activeApprovalId, "apr-1");
  assert.match(host.textContent, /Accessibility permission is required/);

  const openAccBtn = Array.from(host.querySelectorAll("button")).find((b) =>
    b.textContent.includes("Open Accessibility Settings")
  );
  assert.ok(openAccBtn);
  await act(async () => {
    dispatchTrustedClick(openAccBtn);
  });
  assert.equal(openAccessibilityCalls, 1);

  // 4. Dismissing failed approval-1 advances queue to queued approval-2
  const dismissBtn = Array.from(host.querySelectorAll("button")).find((b) =>
    b.textContent.includes("Dismiss")
  );
  assert.ok(dismissBtn);
  await act(async () => {
    dispatchTrustedClick(dismissBtn);
  });
  assert.equal(storeMod.useDesktopApprovalStore.getState().activeApprovalId, "apr-2");
  assert.ok(host.querySelector("[data-desktop-approval-card='apr-2']"));

  // 5. Escape on pending approval-2 calls reportEscape AND cancels approval-2 (remaining visible briefly as cancelled)
  const card2El = host.querySelector("[data-desktop-approval-card='apr-2']");
  await act(async () => {
    card2El.dispatchEvent(
      new happyWindow.KeyboardEvent("keydown", { key: "Escape", bubbles: true })
    );
  });
  assert.equal(reportEscapeCalls, 1);
  assert.equal(cancelCalls.length, 1);
  assert.equal(cancelCalls[0].approvalId, "apr-2");
  assert.equal(storeMod.useDesktopApprovalStore.getState().entries["apr-2"].state, "cancelled");
  assert.match(host.textContent, /Action cancelled/);
});
