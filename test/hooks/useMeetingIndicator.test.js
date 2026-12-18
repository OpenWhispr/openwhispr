const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const {
  createRendererServer,
  installBrowserGlobals,
  installHookDom,
} = require("../lib/rendererTestHarness");

// Mounts the hook against a fake bridge whose initial-state reply the test
// releases by hand, so a change that overtakes it can be staged.
async function mountIndicator(t, initial) {
  let root = null;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });

  const listeners = { changed: new Set(), level: new Set() };
  let resolveInitial;
  const subscribe = (set) => (callback) => {
    set.add(callback);
    return () => set.delete(callback);
  };
  installBrowserGlobals(t, {
    window: {
      electronAPI: {
        getMeetingIndicatorState: () =>
          new Promise((resolve) => {
            resolveInitial = resolve;
          }),
        onMeetingIndicatorChanged: subscribe(listeners.changed),
        onMeetingIndicatorLevel: subscribe(listeners.level),
      },
    },
  });
  const container = installHookDom(t);
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-meeting-indicator-" });
  const { useMeetingIndicator } = await vite.ssrLoadModule("/hooks/useMeetingIndicator.ts");

  let result;
  function Harness() {
    result = useMeetingIndicator();
    return null;
  }
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(Harness)));

  const emit = async (kind, payload) =>
    React.act(async () => {
      for (const callback of listeners[kind]) callback(payload);
    });
  const answerInitial = async () =>
    React.act(async () => {
      resolveInitial(initial);
      await Promise.resolve();
    });
  const unmount = async () => {
    await React.act(async () => root.unmount());
    root = null;
  };
  return { emit, answerInitial, listeners, unmount, state: () => result };
}

const MEETING = { active: true, generation: 4, micMuted: false, hiddenByUser: false };

test("a pill loaded mid-meeting picks the meeting up from main", async (t) => {
  const { answerInitial, state } = await mountIndicator(t, MEETING);
  assert.equal(state().active, false);

  await answerInitial();
  assert.equal(state().active, true);
  assert.equal(state().generation, 4);
  assert.equal(state().micMuted, false);
});

test("a change that arrives first wins over the initial reply", async (t) => {
  const { emit, answerInitial, state } = await mountIndicator(t, MEETING);

  await emit("changed", { ...MEETING, active: false });
  await answerInitial();
  assert.equal(state().active, false);

  await emit("changed", { ...MEETING, generation: 5, micMuted: true });
  assert.deepEqual(
    { active: state().active, generation: state().generation, micMuted: state().micMuted },
    { active: true, generation: 5, micMuted: true }
  );
});

test("the waveform reads the latest level without re-rendering, and none after the meeting", async (t) => {
  const { emit, answerInitial, state } = await mountIndicator(t, MEETING);
  await answerInitial();
  const { getLevel } = state();
  assert.equal(getLevel(), null);

  await emit("level", 0.08);
  await emit("level", 0.02);
  assert.equal(getLevel(), 0.02);
  assert.equal(state().getLevel, getLevel);

  await emit("changed", { ...MEETING, active: false });
  assert.equal(getLevel(), null);
});

test("unmounting drops both subscriptions", async (t) => {
  const { listeners, unmount } = await mountIndicator(t, MEETING);
  assert.equal(listeners.changed.size, 1);
  assert.equal(listeners.level.size, 1);

  await unmount();
  assert.equal(listeners.changed.size, 0);
  assert.equal(listeners.level.size, 0);
});

// The pill's own auto-hide stays off while the meeting holds the pill, and
// applies again once the user has hidden it.
test("the meeting holds the pill until the user hides it", async (t) => {
  const { emit, answerInitial, state } = await mountIndicator(t, MEETING);
  assert.equal(state().holdsPill, false);

  await answerInitial();
  assert.equal(state().holdsPill, true);
  await emit("changed", { ...MEETING, hiddenByUser: true });
  assert.equal(state().holdsPill, false);
  await emit("changed", { ...MEETING, hiddenByUser: false });
  assert.equal(state().holdsPill, true);
  await emit("changed", { ...MEETING, active: false });
  assert.equal(state().holdsPill, false);
});
