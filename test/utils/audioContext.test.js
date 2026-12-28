const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../src/utils/audioContext.ts");

function installAudioContext(t, Ctor) {
  const original = globalThis.AudioContext;
  globalThis.AudioContext = Ctor;
  t.after(() => {
    if (original) globalThis.AudioContext = original;
    else delete globalThis.AudioContext;
  });
}

test("createCaptureAudioContext renders to the silent sink, keeping the caller's options", async (t) => {
  const created = [];
  installAudioContext(
    t,
    class {
      constructor(options) {
        this.options = options;
        created.push(this);
      }
    }
  );
  const { createCaptureAudioContext } = await load();

  createCaptureAudioContext({ sampleRate: 16000 });
  createCaptureAudioContext();
  createCaptureAudioContext({ latencyHint: "interactive" });

  // "playback" is only the default: a caller's own latency hint wins.
  assert.deepEqual(
    created.map((ctx) => ctx.options),
    [
      { sampleRate: 16000, latencyHint: "playback", sinkId: { type: "none" } },
      { latencyHint: "playback", sinkId: { type: "none" } },
      { latencyHint: "interactive", sinkId: { type: "none" } },
    ]
  );
});

test("createCaptureAudioContext detaches after creation when the constructor refuses the sink", async (t) => {
  const sinks = [];
  installAudioContext(
    t,
    class {
      constructor(options) {
        if (options?.sinkId) throw new Error("NotSupportedError");
        this.options = options;
      }
      async setSinkId(sink) {
        sinks.push(sink);
      }
    }
  );
  const { createCaptureAudioContext } = await load();

  const ctx = createCaptureAudioContext({ sampleRate: 16000 });
  const hinted = createCaptureAudioContext({ latencyHint: "interactive" });

  assert.deepEqual(ctx.options, { sampleRate: 16000, latencyHint: "playback" });
  assert.deepEqual(hinted.options, { latencyHint: "interactive" });
  assert.deepEqual(sinks, [{ type: "none" }, { type: "none" }]);
});

test("createCaptureAudioContext still returns a context when it cannot leave the default output", async (t) => {
  installAudioContext(
    t,
    class {
      constructor(options) {
        if (options?.sinkId) throw new Error("NotSupportedError");
      }
      setSinkId() {
        throw new Error("no sink selection");
      }
    }
  );
  const { createCaptureAudioContext } = await load();

  assert.ok(createCaptureAudioContext());
});

test("createCaptureAudioContext swallows a sink change the browser later refuses", async (t) => {
  let refusals = 0;
  installAudioContext(
    t,
    class {
      constructor(options) {
        if (options?.sinkId) throw new Error("NotSupportedError");
      }
      setSinkId() {
        refusals += 1;
        return Promise.reject(new Error("NotAllowedError"));
      }
    }
  );
  const { createCaptureAudioContext } = await load();

  assert.ok(createCaptureAudioContext());
  // node:test fails the file on an unhandled rejection, so let one surface.
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(refusals, 1);
});

test("suspendAudioContextWithTimeout reports whether the suspend landed in time", async () => {
  const { suspendAudioContextWithTimeout } = await load();

  assert.equal(await suspendAudioContextWithTimeout({ suspend: async () => {} }), true);
  assert.equal(
    await suspendAudioContextWithTimeout({
      suspend: async () => {
        throw new Error("closed");
      },
    }),
    false
  );
  assert.equal(
    await suspendAudioContextWithTimeout({ suspend: () => new Promise(() => {}) }, 5),
    false
  );
  // Nothing to suspend counts as suspended.
  assert.equal(await suspendAudioContextWithTimeout({}), true);
  assert.equal(await suspendAudioContextWithTimeout(null), true);
});
