const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom, findElement } = require("../lib/interactiveDom");

const click = (element) =>
  React.act(async () => {
    element.dispatchEvent({
      type: "click",
      bubbles: true,
      cancelable: true,
      defaultPrevented: false,
      cancelBubble: false,
      preventDefault() {
        this.defaultPrevented = true;
      },
      stopPropagation() {
        this.cancelBubble = true;
      },
    });
  });

const dispatchWindowKey = (key, overrides = {}) =>
  React.act(async () => {
    const event = {
      type: "keydown",
      key,
      metaKey: false,
      ctrlKey: false,
      altKey: false,
      defaultPrevented: false,
      target: overrides.target ?? { tagName: "DIV", isContentEditable: false, closest: () => null },
      preventDefault() {
        this.defaultPrevented = true;
      },
      ...overrides,
    };
    globalThis.window.dispatchEvent(event);
  });

async function mountWrappedTest(t, { confettiResetSpy } = {}) {
  let root;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  installBrowserGlobals(t);
  const windowListeners = new Map();
  globalThis.window.addEventListener = (type, fn) => {
    if (!windowListeners.has(type)) windowListeners.set(type, new Set());
    windowListeners.get(type).add(fn);
  };
  globalThis.window.removeEventListener = (type, fn) => {
    windowListeners.get(type)?.delete(fn);
  };
  globalThis.window.dispatchEvent = (event) => {
    for (const fn of windowListeners.get(event.type) ?? []) {
      fn(event);
    }
  };
  globalThis.window.matchMedia = () => ({ matches: true });
  const container = installInteractiveDom(t);
  globalThis.document.hidden = false;
  globalThis.document.hasFocus = () => true;
  globalThis.document.querySelector = () => null;
  globalThis.document.querySelectorAll = () => [];

  // Add simple canvas mock for createWrappedShareCardPng tests
  const origCreateElement = globalThis.document.createElement.bind(globalThis.document);
  globalThis.document.createElement = (tag) => {
    if (tag === "canvas") {
      const ctx = {
        direction: "ltr",
        fillStyle: "",
        strokeStyle: "",
        lineWidth: 1,
        lineCap: "butt",
        font: "",
        textAlign: "left",
        createLinearGradient: () => ({ addColorStop() {} }),
        createRadialGradient: () => ({ addColorStop() {} }),
        fillRect() {},
        beginPath() {},
        arc() {},
        fill() {},
        stroke() {},
        moveTo() {},
        lineTo() {},
        quadraticCurveTo() {},
        closePath() {},
        save() {},
        restore() {},
        clip() {},
        measureText: (txt) => ({ width: String(txt).length * 10 }),
        fillText() {},
      };
      return {
        width: 0,
        height: 0,
        getContext: () => ctx,
        toDataURL: () => "data:image/png;base64,iVBORw0KGgoAAAANSUhEUg==",
      };
    }
    return origCreateElement(tag);
  };

  if (confettiResetSpy) {
    globalThis.__wrappedTestConfettiReset = confettiResetSpy;
  }

  const vite = await createRendererServer(t, {
    cachePrefix: "localwhispr-wrapped-test-",
    noExternal: ["react-i18next", "canvas-confetti"],
    mockModules: {
      "react-i18next": `
        const t = (key, values) => (values ? key + ":" + JSON.stringify(values) : key);
        export function useTranslation() { return { t, i18n: { language: "en" } }; }
        export const initReactI18next = { type: "3rdParty", init() {} };
      `,
      "canvas-confetti": `
        function confetti() { return Promise.resolve(); }
        confetti.reset = () => { globalThis.__wrappedTestConfettiReset?.(); };
        export default confetti;
      `,
      "/ui/dialog": `
        import React from "react";
        export function Dialog({ open, children }) { return open ? React.createElement("div", { "data-dialog": "open" }, children) : null; }
        export const DialogContent = React.forwardRef(function DialogContent({ children }, ref) {
          return React.createElement("div", { ref, role: "dialog", "data-state": "open" }, children);
        });
        export function DialogTitle({ children }) { return React.createElement("h1", null, children); }
        export function DialogDescription({ children }) { return React.createElement("p", null, children); }
      `,
    },
  });
  const slidesMod = await vite.ssrLoadModule("/components/wrapped/wrappedSlides.ts");
  const { default: WrappedBanner } = await vite.ssrLoadModule(
    "/components/wrapped/WrappedBanner.tsx"
  );
  const { default: WrappedDialog } = await vite.ssrLoadModule(
    "/components/wrapped/WrappedDialog.tsx"
  );
  root = createRoot(container);
  return { container, root, WrappedBanner, WrappedDialog, slidesMod };
}

test("isWrapped2026Active gates the banner to Dec 2026 through Jan 2027", async (t) => {
  const { slidesMod } = await mountWrappedTest(t);
  assert.equal(slidesMod.isWrapped2026Active(new Date(2026, 10, 30)), false);
  assert.equal(slidesMod.isWrapped2026Active(new Date(2026, 11, 1)), true);
  assert.equal(slidesMod.isWrapped2026Active(new Date(2027, 0, 31)), true);
  assert.equal(slidesMod.isWrapped2026Active(new Date(2027, 1, 1)), false);
});

test("WrappedBanner triggers open and dismiss callbacks and pauses on window blur", async (t) => {
  const { container, root, WrappedBanner } = await mountWrappedTest(t);
  let opened = 0;
  let dismissed = 0;

  await React.act(async () => {
    root.render(
      React.createElement(WrappedBanner, {
        onOpen: () => {
          opened += 1;
        },
        onDismiss: () => {
          dismissed += 1;
        },
      })
    );
  });

  const bannerRoot = container.firstElementChild;
  assert.doesNotMatch(bannerRoot.getAttribute("class") || "", /wrapped-anim-in/);

  await React.act(async () => {
    globalThis.window.dispatchEvent({ type: "blur" });
  });
  assert.match(bannerRoot.getAttribute("class") || "", /wrapped-paused/);

  await React.act(async () => {
    globalThis.window.dispatchEvent({ type: "focus" });
  });
  assert.doesNotMatch(bannerRoot.getAttribute("class") || "", /wrapped-paused/);

  const cta = findElement(
    container,
    (el) => el.tagName === "BUTTON" && el.textContent.includes("wrapped.banner.cta")
  );
  assert.ok(cta, "banner CTA renders");
  await click(cta);
  assert.equal(opened, 1);

  const closeBtn = findElement(
    container,
    (el) => el.tagName === "BUTTON" && el.getAttribute("aria-label") === "common.close"
  );
  assert.ok(closeBtn, "dismiss button renders");
  await click(closeBtn);
  assert.equal(dismissed, 1);
});

test("WrappedDialog traverses all slides, guards keyboard input, and exports Share Card via IPC", async (t) => {
  let resetCalls = 0;
  const { container, root, WrappedDialog } = await mountWrappedTest(t, {
    confettiResetSpy: () => {
      resetCalls += 1;
    },
  });

  const copiedUrls = [];
  const savedArgs = [];
  let saveResult = { success: true, canceled: false };
  globalThis.window.electronAPI = {
    copyLeaderboardImage: async (dataUrl) => {
      copiedUrls.push(dataUrl);
      return { success: true };
    },
    saveLeaderboardImage: async (dataUrl, filename) => {
      savedArgs.push({ dataUrl, filename });
      return saveResult;
    },
  };

  await React.act(async () => {
    root.render(
      React.createElement(WrappedDialog, {
        open: true,
        onOpenChange: () => {},
      })
    );
  });

  // Slide 1 (Cover)
  assert.ok(
    findElement(container, (el) => el.textContent.includes("wrapped.slides.cover.question")),
    "cover headline renders"
  );
  const startBtn = findElement(
    container,
    (el) => el.tagName === "BUTTON" && el.textContent.includes("wrapped.actions.start")
  );
  await click(startBtn);

  // Slide 2 (Top Word): Space on a focused button does NOT hijack reveal
  assert.equal(
    findElement(container, (el) =>
      el.textContent.includes("wrapped.slides.topWord.answerHeadline")
    ) === null,
    true
  );
  await dispatchWindowKey(" ", {
    target: {
      tagName: "BUTTON",
      isContentEditable: false,
      closest: (sel) => (sel.includes("button") ? {} : null),
    },
  });
  assert.equal(
    findElement(container, (el) =>
      el.textContent.includes("wrapped.slides.topWord.answerHeadline")
    ) === null,
    true,
    "Space on focused button must not trigger drumroll reveal"
  );

  // Space on non-interactive target reveals Top Word
  await dispatchWindowKey(" ");
  assert.ok(
    findElement(container, (el) => el.textContent.includes("wrapped.slides.topWord.answerHeadline"))
  );

  const guessBtn = findElement(
    container,
    (el) => el.tagName === "BUTTON" && el.textContent.includes("wrapped.slides.topWord.takeGuess")
  );
  await click(guessBtn);
  assert.ok(findElement(container, (el) => el.textContent.includes("wrapped.guesses.sourdough")));

  // Jump to Slide 5 (Meeting Topic): decrypt increments counter without remounting button
  const slide5Btn = findElement(
    container,
    (el) =>
      el.tagName === "BUTTON" &&
      el.getAttribute("aria-label") === 'wrapped.actions.goToSlide:{"number":5}'
  );
  await click(slide5Btn);
  const reveal5 = findElement(
    container,
    (el) => el.tagName === "BUTTON" && el.textContent.includes("wrapped.actions.revealAnswer")
  );
  await click(reveal5);

  const decryptBtn = findElement(
    container,
    (el) =>
      el.tagName === "BUTTON" && el.textContent.includes("wrapped.slides.meetingTopic.decryptCta")
  );
  assert.ok(decryptBtn, "decrypt button renders");
  await click(decryptBtn);
  assert.ok(
    findElement(container, (el) =>
      el.textContent.includes('wrapped.slides.meetingTopic.accessDenied:{"count":1}')
    )
  );
  const decryptBtnAfter = findElement(
    container,
    (el) =>
      el.tagName === "BUTTON" && el.textContent.includes("wrapped.slides.meetingTopic.decryptCta")
  );
  assert.equal(decryptBtnAfter === decryptBtn, true, "decrypt button must not remount on click");

  // Jump to Slide 7 (Plot Twist): no architecturePill, shows bigStat
  const slide7Btn = findElement(
    container,
    (el) =>
      el.tagName === "BUTTON" &&
      el.getAttribute("aria-label") === 'wrapped.actions.goToSlide:{"number":7}'
  );
  await click(slide7Btn);
  const reveal7 = findElement(
    container,
    (el) => el.tagName === "BUTTON" && el.textContent.includes("wrapped.actions.revealAnswer")
  );
  await click(reveal7);
  assert.equal(
    findElement(container, (el) => el.textContent.includes("architecturePill")) === null,
    true,
    "architecturePill was removed"
  );
  assert.ok(
    findElement(container, (el) => el.textContent.includes("wrapped.slides.plotTwist.bigStat"))
  );

  // Jump to Slide 8 (Summary) and test Copy + Save + Canceled Save
  const slide8Btn = findElement(
    container,
    (el) =>
      el.tagName === "BUTTON" &&
      el.getAttribute("aria-label") === 'wrapped.actions.goToSlide:{"number":8}'
  );
  await click(slide8Btn);

  const copyBtn = findElement(
    container,
    (el) => el.tagName === "BUTTON" && el.textContent.includes("wrapped.actions.copyImage")
  );
  await click(copyBtn);
  assert.equal(copiedUrls.length, 1);
  assert.ok(findElement(container, (el) => el.textContent.includes("wrapped.shareStatus.copied")));

  saveResult = { success: true, canceled: true };
  const saveBtn = findElement(
    container,
    (el) => el.tagName === "BUTTON" && el.textContent.includes("wrapped.actions.savePng")
  );
  await click(saveBtn);
  assert.equal(savedArgs.length, 1);
  assert.equal(savedArgs[0].filename, "localwhispr-wrapped-2026.png");
  assert.equal(
    findElement(container, (el) => el.textContent.includes("wrapped.shareStatus.saved")) === null,
    true,
    "canceled save must not show saved status"
  );

  saveResult = { success: true, canceled: false };
  await click(saveBtn);
  assert.ok(findElement(container, (el) => el.textContent.includes("wrapped.shareStatus.saved")));

  // Back button must NOT trigger phantom reveal burst overlay
  const backBtn = findElement(
    container,
    (el) => el.tagName === "BUTTON" && el.getAttribute("aria-label") === "wrapped.actions.previous"
  );
  await click(backBtn);
  assert.equal(
    findElement(container, (el) =>
      (el.getAttribute("class") || "").includes("wrapped-shockwave")
    ) === null,
    true,
    "navigating back must not trigger shockwave burst"
  );

  // Closing dialog resets confetti
  await React.act(async () => {
    root.render(
      React.createElement(WrappedDialog, {
        open: false,
        onOpenChange: () => {},
      })
    );
  });
  assert.ok(resetCalls >= 1, "confetti.reset called on close");
});

test("WrappedDialog mirrors arrow key navigation in RTL mode and ignores editable inputs", async (t) => {
  const { container, root, WrappedDialog } = await mountWrappedTest(t);
  globalThis.document.documentElement.dir = "rtl";
  t.after(() => {
    if (globalThis.document?.documentElement) {
      globalThis.document.documentElement.dir = "ltr";
    }
  });

  await React.act(async () => {
    root.render(
      React.createElement(WrappedDialog, {
        open: true,
        onOpenChange: () => {},
      })
    );
  });

  // In RTL, ArrowLeft advances from cover to Top Word
  await dispatchWindowKey("ArrowLeft");
  assert.ok(
    findElement(container, (el) => el.textContent.includes("wrapped.slides.topWord.question")),
    "ArrowLeft advances in RTL"
  );

  // Keypress inside an INPUT is ignored
  await dispatchWindowKey("ArrowRight", {
    target: { tagName: "INPUT", isContentEditable: false, closest: () => null },
  });
  assert.ok(
    findElement(container, (el) => el.textContent.includes("wrapped.slides.topWord.question")),
    "Input keydown must not navigate slides"
  );

  // In RTL, ArrowRight goes back to cover
  await dispatchWindowKey("ArrowRight");
  assert.ok(
    findElement(container, (el) => el.textContent.includes("wrapped.slides.cover.question")),
    "ArrowRight goes back in RTL"
  );
});
