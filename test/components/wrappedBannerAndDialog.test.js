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

async function mountWrappedTest(t) {
  let root;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  installBrowserGlobals(t);
  const container = installInteractiveDom(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-wrapped-test-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `
        const t = (key, values) => (values ? key + ":" + JSON.stringify(values) : key);
        export function useTranslation() { return { t, i18n: { language: "en" } }; }
        export const initReactI18next = { type: "3rdParty", init() {} };
      `,
      "canvas-confetti": `export default function confetti() { return Promise.resolve(); }`,
      "/ui/dialog": `
        import React from "react";
        export function Dialog({ open, children }) { return open ? React.createElement("div", { "data-dialog": "open" }, children) : null; }
        export function DialogContent({ children }) { return React.createElement("div", { role: "dialog" }, children); }
        export function DialogTitle({ children }) { return React.createElement("h1", null, children); }
        export function DialogDescription({ children }) { return React.createElement("p", null, children); }
      `,
    },
  });
  const { default: WrappedBanner } = await vite.ssrLoadModule(
    "/components/wrapped/WrappedBanner.tsx"
  );
  const { default: WrappedDialog } = await vite.ssrLoadModule(
    "/components/wrapped/WrappedDialog.tsx"
  );
  root = createRoot(container);
  return { container, root, WrappedBanner, WrappedDialog };
}

test("WrappedBanner triggers open and dismiss callbacks", async (t) => {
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

test("WrappedDialog uses Tap to Reveal on question slides and cycles wild guesses", async (t) => {
  const { container, root, WrappedDialog } = await mountWrappedTest(t);

  await React.act(async () => {
    root.render(
      React.createElement(WrappedDialog, {
        open: true,
        onOpenChange: () => {},
      })
    );
  });

  // Slide 1 (Cover) shows immediately with a Start button
  assert.ok(
    findElement(container, (el) => el.textContent.includes("wrapped.slides.cover.question")),
    "cover headline renders"
  );
  const startBtn = findElement(
    container,
    (el) => el.tagName === "BUTTON" && el.textContent.includes("wrapped.actions.start")
  );
  assert.ok(startBtn, "start button renders on cover");
  await click(startBtn);

  // Slide 2 (Top Word) starts with the Question visible and Answer hidden behind Reveal
  assert.ok(
    findElement(container, (el) => el.textContent.includes("wrapped.slides.topWord.question")),
    "top word question renders first"
  );
  assert.equal(
    findElement(container, (el) =>
      el.textContent.includes("wrapped.slides.topWord.answerHeadline")
    ),
    null,
    "answer headline stays hidden before tapping reveal"
  );

  const revealBtn = findElement(
    container,
    (el) => el.tagName === "BUTTON" && el.textContent.includes("wrapped.actions.revealAnswer")
  );
  assert.ok(revealBtn, "Reveal Answer button renders");
  await click(revealBtn);

  // After reveal, punchline and wild-guess button appear
  assert.ok(
    findElement(container, (el) =>
      el.textContent.includes("wrapped.slides.topWord.answerHeadline")
    ),
    "answer headline appears after tapping reveal"
  );
  const guessBtn = findElement(
    container,
    (el) => el.tagName === "BUTTON" && el.textContent.includes("wrapped.slides.topWord.takeGuess")
  );
  assert.ok(guessBtn, "Take a wild guess button renders");
  await click(guessBtn);
  assert.ok(
    findElement(container, (el) => el.textContent.includes("wrapped.guesses.sourdough")),
    "wild guess updates displayed word"
  );
});
