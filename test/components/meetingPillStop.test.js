const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installHappyDom } = require("../lib/rendererTestHarness");

// i18n is not initialized, so labels render as their keys.
async function mountStop(t, props) {
  // Registered before the DOM so the root unmounts while `window` still exists.
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  const dom = await installHappyDom(t);
  const stops = [];
  let resolveStop;
  dom.window.electronAPI = {
    meetingIndicatorStop: (generation) => {
      stops.push(generation);
      return new Promise((resolve) => {
        resolveStop = resolve;
      });
    },
  };
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-meeting-pill-stop-" });
  const { MeetingPillStop } = await vite.ssrLoadModule("/components/dictation/MeetingPillStop.tsx");
  const host = dom.document.createElement("div");
  dom.document.body.append(host);
  root = createRoot(host);
  await React.act(async () => root.render(React.createElement(MeetingPillStop, props)));
  const button = () => dom.document.querySelector('button[aria-label="notes.editor.stop"]');
  return { button, stops, finish: (value) => React.act(async () => resolveStop(value)) };
}

test("the pill's stop ends the meeting it was shown for, once", async (t) => {
  const { button, stops, finish } = await mountStop(t, { generation: 7 });

  assert.ok(button());
  assert.equal(button().getAttribute("title"), "notes.editor.stop");
  await React.act(async () => button().click());
  await React.act(async () => button().click());
  assert.deepEqual(stops, [7]);
  assert.equal(button().disabled, true);

  // A stop main refused (the meeting already moved on) can be tried again.
  await finish(false);
  assert.equal(button().disabled, false);
});

test("the pill's stop sits in the dictation cancel's slot beside the pill", async (t) => {
  const { button } = await mountStop(t, { generation: 1 });
  const slot = button().parentElement;

  assert.match(slot.getAttribute("style"), /width: 36px/);
  assert.match(button().getAttribute("style"), /width: 28px; height: 28px/);
});
