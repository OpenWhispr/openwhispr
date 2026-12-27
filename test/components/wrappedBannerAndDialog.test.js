const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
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

async function mountWrappedTest(
  t,
  { confettiResetSpy, initialHasFocus = true, initialHidden = false, reducedMotion = true } = {}
) {
  let root;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
    delete globalThis.__wrappedTestConfettiReset;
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
  globalThis.window.matchMedia = () => ({ matches: reducedMotion });
  const container = installInteractiveDom(t);
  const docListeners = new Map();
  const origDocAdd = globalThis.document.addEventListener.bind(globalThis.document);
  const origDocRemove = globalThis.document.removeEventListener.bind(globalThis.document);
  globalThis.document.addEventListener = (type, fn, opts) => {
    if (!docListeners.has(type)) docListeners.set(type, new Set());
    docListeners.get(type).add(fn);
    return origDocAdd(type, fn, opts);
  };
  globalThis.document.removeEventListener = (type, fn, opts) => {
    docListeners.get(type)?.delete(fn);
    return origDocRemove(type, fn, opts);
  };
  globalThis.document.dispatchEvent = (event) => {
    for (const fn of docListeners.get(event.type) ?? []) {
      fn(event);
    }
  };
  globalThis.document.hidden = initialHidden;
  globalThis.document.hasFocus = () => initialHasFocus;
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
    cachePrefix: "openwhispr-wrapped-test-",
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
  return {
    container,
    root,
    WrappedBanner,
    WrappedDialog,
    slidesMod,
    windowListeners,
    docListeners,
  };
}

test("isWrapped2026Active gates the banner to Dec 2026 through Jan 2027", async (t) => {
  const { slidesMod } = await mountWrappedTest(t);
  assert.equal(slidesMod.isWrapped2026Active(new Date(2026, 10, 30)), false);
  assert.equal(slidesMod.isWrapped2026Active(new Date(2026, 11, 1)), true);
  assert.equal(slidesMod.isWrapped2026Active(new Date(2027, 0, 31)), true);
  assert.equal(slidesMod.isWrapped2026Active(new Date(2027, 1, 1)), false);
});

test("WrappedBanner triggers open and dismiss callbacks with zero idle animations or CSS blur filters", async (t) => {
  const { container, root, WrappedBanner, windowListeners, docListeners } =
    await mountWrappedTest(t);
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
  assert.match(bannerRoot.getAttribute("class") || "", /\bwrapped-banner\b/);

  // Static banner should not attach window focus/blur or visibilitychange listeners
  assert.equal(windowListeners.get("blur")?.size ?? 0, 0);
  assert.equal(windowListeners.get("focus")?.size ?? 0, 0);
  assert.equal(docListeners.get("visibilitychange")?.size ?? 0, 0);

  // Banner must not run perpetual idle animations or CSS blur/backdrop-blur filters on Home
  const allClasses = [];
  const collectClasses = (node) => {
    if (!node) return;
    if (typeof node.getAttribute === "function") {
      const cls = node.getAttribute("class");
      if (cls) allClasses.push(cls);
    }
    for (const child of node.childNodes ?? []) {
      collectClasses(child);
    }
  };
  collectClasses(bannerRoot);
  const classTokens = new Set(allClasses.join(" ").split(/\s+/).filter(Boolean));
  for (const token of classTokens) {
    assert.doesNotMatch(token, /^(?:backdrop-)?blur(?:-|$)/, `unexpected blur utility: ${token}`);
    assert.doesNotMatch(token, /^animate-/, `unexpected Tailwind idle animation: ${token}`);
    assert.notEqual(token, "wrapped-btn-sheen");
    assert.doesNotMatch(token, /^wrapped-(?:orb-|anim-)/, `unexpected wrapped loop: ${token}`);
  }
  assert.equal(classTokens.has("wrapped-btn-sheen-hover"), true);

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
  assert.equal(savedArgs[0].filename, "openwhispr-wrapped-2026.png");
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

test("WrappedDialog pauses animations when unfocused, hidden, or blurred, avoids CSS blur filters, and cleans up listeners", async (t) => {
  let resetCalls = 0;
  const { container, root, WrappedDialog, windowListeners, docListeners } = await mountWrappedTest(
    t,
    {
      initialHasFocus: false,
      initialHidden: false,
      confettiResetSpy: () => {
        resetCalls += 1;
      },
    }
  );

  // Mounting unfocused must start paused even when document.hidden is false
  await React.act(async () => {
    root.render(
      React.createElement(WrappedDialog, {
        open: true,
        onOpenChange: () => {},
      })
    );
  });

  const getStageRoot = () =>
    findElement(container, (el) => el.getAttribute("data-wrapped-stage") !== null);

  let stageRoot = getStageRoot();
  assert.ok(stageRoot, "WrappedDialog stage renders");
  assert.match(
    stageRoot.getAttribute("class") || "",
    /wrapped-paused/,
    "must start paused when mounted unfocused"
  );

  // Focusing activates animations
  await React.act(async () => {
    globalThis.document.hasFocus = () => true;
    globalThis.window.dispatchEvent({ type: "focus" });
  });
  assert.doesNotMatch(stageRoot.getAttribute("class") || "", /wrapped-paused/);

  // Blurring pauses animations and resets confetti
  const resetsBeforeBlur = resetCalls;
  await React.act(async () => {
    globalThis.document.hasFocus = () => false;
    globalThis.window.dispatchEvent({ type: "blur" });
  });
  assert.match(stageRoot.getAttribute("class") || "", /wrapped-paused/);
  assert.ok(resetCalls > resetsBeforeBlur, "blur resets active confetti");

  // Re-focusing resumes
  await React.act(async () => {
    globalThis.document.hasFocus = () => true;
    globalThis.window.dispatchEvent({ type: "focus" });
  });
  assert.doesNotMatch(stageRoot.getAttribute("class") || "", /wrapped-paused/);

  // visibilitychange hidden=true pauses; hidden=false while unfocused stays paused
  await React.act(async () => {
    globalThis.document.hidden = true;
    globalThis.document.dispatchEvent({ type: "visibilitychange" });
  });
  assert.match(stageRoot.getAttribute("class") || "", /wrapped-paused/);

  await React.act(async () => {
    globalThis.document.hidden = false;
    globalThis.document.hasFocus = () => false;
    globalThis.document.dispatchEvent({ type: "visibilitychange" });
  });
  assert.match(stageRoot.getAttribute("class") || "", /wrapped-paused/);

  await React.act(async () => {
    globalThis.document.hasFocus = () => true;
    globalThis.document.dispatchEvent({ type: "visibilitychange" });
  });
  assert.doesNotMatch(stageRoot.getAttribute("class") || "", /wrapped-paused/);

  // Closing removes listeners and reopening stays immediately active
  await React.act(async () => {
    root.render(
      React.createElement(WrappedDialog, {
        open: false,
        onOpenChange: () => {},
      })
    );
  });
  assert.equal(windowListeners.get("blur")?.size ?? 0, 0);
  assert.equal(windowListeners.get("focus")?.size ?? 0, 0);
  assert.equal(docListeners.get("visibilitychange")?.size ?? 0, 0);

  await React.act(async () => {
    root.render(
      React.createElement(WrappedDialog, {
        open: true,
        onOpenChange: () => {},
      })
    );
  });
  stageRoot = getStageRoot();
  assert.doesNotMatch(stageRoot.getAttribute("class") || "", /wrapped-paused/);

  // Animated orbs stay kinetic during the Wrapped story, with zero CSS blur or backdrop-blur
  const orbEl = findElement(container, (el) =>
    (el.getAttribute("class") || "").includes("wrapped-orb-a")
  );
  assert.ok(orbEl, "WrappedDialog retains animated orbs during the story");

  const assertNoBlurUtilitiesInDialog = () => {
    const blurred = findElement(container, (el) => {
      const tokens = (el.getAttribute("class") || "").split(/\s+/);
      return tokens.some((token) => /^(?:backdrop-)?blur(?:-|$)/.test(token));
    });
    assert.equal(blurred, null, "WrappedDialog must not use CSS blur or backdrop-blur utilities");
  };

  // Cover slide (slide 1)
  assertNoBlurUtilitiesInDialog();

  // Aura slide (slide 4)
  const slide4Btn = findElement(
    container,
    (el) =>
      el.tagName === "BUTTON" &&
      el.getAttribute("aria-label") === 'wrapped.actions.goToSlide:{"number":4}'
  );
  await click(slide4Btn);
  const reveal4 = findElement(
    container,
    (el) => el.tagName === "BUTTON" && el.textContent.includes("wrapped.actions.revealAnswer")
  );
  await click(reveal4);
  assertNoBlurUtilitiesInDialog();

  // CSS invariants: .wrapped-paused covers pseudo-elements, sheen anchors left: 0 (RTL-safe), orbs omit border-radius
  const cssPath = path.resolve(__dirname, "../../src/styles/wrapped.css");
  const css = fs.readFileSync(cssPath, "utf8");
  const pausedBlock = css.match(/([^{}]*\.wrapped-paused[^{}]*)\{([^}]*)\}/);
  assert.ok(pausedBlock, ".wrapped-paused rule exists");
  assert.match(pausedBlock[1], /\.wrapped-paused::before/);
  assert.match(pausedBlock[1], /\.wrapped-paused::after/);
  assert.match(pausedBlock[1], /\.wrapped-paused\s+\*::before/);
  assert.match(pausedBlock[1], /\.wrapped-paused\s+\*::after/);
  assert.match(pausedBlock[2], /animation-play-state:\s*paused\s*!important/);

  const sheenBlock = css.match(
    /\.wrapped-btn-sheen::after,\s*\.wrapped-btn-sheen-hover::after\s*\{([^}]*)\}/
  );
  assert.ok(sheenBlock, "sheen pseudo-element rule exists");
  assert.match(sheenBlock[1], /left:\s*0/);
  assert.doesNotMatch(sheenBlock[1], /\binset:\s*0/);

  const orbABlock = css.match(/\.wrapped-orb-a\s*\{([^}]*)\}/);
  const orbBBlock = css.match(/\.wrapped-orb-b\s*\{([^}]*)\}/);
  assert.ok(orbABlock && orbBBlock, "orb rules exist");
  assert.doesNotMatch(orbABlock[1], /border-radius/);
  assert.doesNotMatch(orbBBlock[1], /border-radius/);
});

test("WrappedDialog and WrappedSlideHero coalesce mouse parallax and share-card tilt via requestAnimationFrame", async (t) => {
  const { container, root, WrappedDialog } = await mountWrappedTest(t, {
    initialHasFocus: true,
    reducedMotion: false,
  });

  const queuedFrames = new Map();
  let nextFrameId = 1;
  const origRaf = globalThis.requestAnimationFrame;
  const origCaf = globalThis.cancelAnimationFrame;
  globalThis.requestAnimationFrame = (cb) => {
    const id = nextFrameId++;
    queuedFrames.set(id, cb);
    return id;
  };
  globalThis.cancelAnimationFrame = (id) => {
    queuedFrames.delete(id);
  };
  t.after(() => {
    globalThis.requestAnimationFrame = origRaf;
    globalThis.cancelAnimationFrame = origCaf;
  });

  const flushFrames = () => {
    const callbacks = Array.from(queuedFrames.values());
    queuedFrames.clear();
    for (const cb of callbacks) cb(0);
  };

  await React.act(async () => {
    root.render(
      React.createElement(WrappedDialog, {
        open: true,
        onOpenChange: () => {},
      })
    );
  });

  const stageRoot = findElement(container, (el) => el.getAttribute("data-wrapped-stage") !== null);
  const stageBg = findElement(container, (el) =>
    (el.getAttribute("class") || "").includes("wrapped-stage-bg")
  );
  stageRoot.getBoundingClientRect = () => ({ left: 0, top: 0, width: 200, height: 200 });

  // Multiple mousemove events before a frame coalesce into one scheduled rAF
  await React.act(async () => {
    stageRoot.dispatchEvent({ type: "mousemove", bubbles: true, clientX: 120, clientY: 140 });
    stageRoot.dispatchEvent({ type: "mousemove", bubbles: true, clientX: 200, clientY: 0 });
  });
  assert.equal(queuedFrames.size, 1, "multiple mousemove events coalesce to one rAF");
  flushFrames();
  assert.equal(stageBg.style.transform, "translate3d(7px, -7px, 0)");

  // mouseleave resets transform cleanly
  await React.act(async () => {
    stageRoot.dispatchEvent({ type: "mouseout", bubbles: true, relatedTarget: null });
  });

  // Jump to Summary slide (slide 8) and test share card tilt + leaf glare updates
  const slide8Btn = findElement(
    container,
    (el) =>
      el.tagName === "BUTTON" &&
      el.getAttribute("aria-label") === 'wrapped.actions.goToSlide:{"number":8}'
  );
  await click(slide8Btn);

  const shareCard = findElement(container, (el) =>
    (el.getAttribute("class") || "").includes("wrapped-card-tilt")
  );
  const glare = findElement(container, (el) =>
    (el.getAttribute("class") || "").includes("wrapped-card-glare")
  );
  assert.ok(shareCard && glare, "summary share card and glare render");
  shareCard.getBoundingClientRect = () => ({ left: 0, top: 0, width: 100, height: 100 });
  const glareProps = new Map();
  glare.style.setProperty = (k, v) => glareProps.set(k, v);

  await React.act(async () => {
    shareCard.dispatchEvent({ type: "mousemove", bubbles: true, clientX: 25, clientY: 25 });
    shareCard.dispatchEvent({ type: "mousemove", bubbles: true, clientX: 50, clientY: 50 });
    shareCard.dispatchEvent({ type: "mousemove", bubbles: true, clientX: 100, clientY: 0 });
  });
  assert.equal(
    queuedFrames.size,
    2,
    "three mousemove events coalesce to one rAF for shareCard and one for stageRoot"
  );
  flushFrames();
  assert.equal(shareCard.style.transform, "perspective(850px) rotateX(7deg) rotateY(8deg)");
  assert.equal(glareProps.get("--wrapped-gx"), "100%");
  assert.equal(glareProps.get("--wrapped-gy"), "0%");
});
