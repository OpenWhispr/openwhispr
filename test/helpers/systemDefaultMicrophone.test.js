const test = require("node:test");
const assert = require("node:assert/strict");
const { deferred } = require("./harness/deferred");

const helper = require("../../src/helpers/systemDefaultMicrophone");

test("parses a WirePlumber default source", () => {
  assert.deepEqual(
    helper.parseWpctlResult(`
      node.name = "alsa_input.pci-0000_00_1f.3.analog-stereo"
      node.description = "Built-in Audio Analog Stereo"
    `),
    {
      name: "Built-in Audio Analog Stereo",
      nativeId: "alsa_input.pci-0000_00_1f.3.analog-stereo",
    }
  );
});

test("parses a PulseAudio default source", () => {
  const sources = JSON.stringify([
    { name: "usb", description: "USB Microphone" },
    { name: "internal", description: "Internal Microphone" },
  ]);
  assert.deepEqual(helper.parsePactlSources(sources, "internal"), {
    name: "Internal Microphone",
    nativeId: "internal",
  });
});

function wpctlResolver({ now = () => 100, respond } = {}) {
  let calls = 0;
  const resolve = helper.createSystemDefaultMicrophoneResolver({
    platform: "linux",
    now,
    run: (command) => {
      calls += 1;
      if (command !== "wpctl") throw new Error("unexpected command");
      return respond ? respond() : 'node.description = "Desk Microphone"';
    },
  });
  return { resolve, calls: () => calls };
}

test("resolver keeps a successful lookup until asked to refresh", async () => {
  const { resolve, calls } = wpctlResolver();

  assert.equal((await resolve()).name, "Desk Microphone");
  assert.equal((await resolve()).name, "Desk Microphone");
  assert.equal(calls(), 1);

  await resolve({ refresh: true });
  assert.equal(calls(), 2);
});

test("resolver retries a failed lookup only after the back-off", async () => {
  let clock = 0;
  let calls = 0;
  const resolve = helper.createSystemDefaultMicrophoneResolver({
    platform: "linux",
    now: () => clock,
    run: async () => {
      calls += 1;
      throw new Error("no audio server");
    },
  });

  assert.equal((await resolve()).source, "unavailable");
  clock = 1000;
  await resolve();
  assert.equal(calls, 2, "wpctl then pactl, no retry inside the back-off");
  clock = 31000;
  await resolve();
  assert.equal(calls, 4);
});

test("concurrent lookups share one process", async () => {
  let release;
  const { resolve, calls } = wpctlResolver({
    respond: () =>
      new Promise((done) => {
        release = () => done('node.description = "Desk Microphone"');
      }),
  });

  const first = resolve();
  const second = resolve({ refresh: true });
  release();

  assert.equal((await first).name, "Desk Microphone");
  assert.equal((await second).name, "Desk Microphone");
  assert.equal(calls(), 1);
});

const settle = () => new Promise((done) => setImmediate(done));
// A regression here waits forever on a lookup that never ends: fail, don't hang.
const TIMEOUT = { timeout: 5000 };

test("wait: false gets no answer during the first lookup, then the result", TIMEOUT, async () => {
  const lookup = deferred();
  const { resolve, calls } = wpctlResolver({ respond: () => lookup.promise });

  assert.equal((await resolve({ wait: false })).source, "unavailable");
  assert.equal(calls(), 1, "the lookup started in the background");

  lookup.resolve('node.description = "Desk Microphone"');
  await settle();

  assert.equal((await resolve({ wait: false })).name, "Desk Microphone");
  assert.equal(calls(), 1, "the cached result needs no new process");
});

test("wait: false doesn't sit behind the retry of a failed lookup", TIMEOUT, async () => {
  let clock = 0;
  let calls = 0;
  const retry = deferred();
  const resolve = helper.createSystemDefaultMicrophoneResolver({
    platform: "win32",
    now: () => clock,
    run: () => {
      calls += 1;
      return calls === 1 ? Promise.reject(new Error("Add-Type is not allowed")) : retry.promise;
    },
  });

  assert.equal((await resolve()).source, "unavailable");

  clock = 1000;
  assert.equal((await resolve({ wait: false })).source, "unavailable");
  assert.equal(calls, 1, "no new process inside the back-off");

  clock = 31000;
  assert.equal((await resolve({ wait: false })).source, "unavailable");
  assert.equal(calls, 2, "the retry runs without holding the caller");

  retry.resolve('{"name":"Desk Microphone","id":"1"}');
  await settle();
  assert.equal((await resolve({ wait: false })).name, "Desk Microphone");
});

test("wait: false never gets the old answer while a refresh runs", TIMEOUT, async () => {
  const refresh = deferred();
  const { resolve, calls } = wpctlResolver({
    respond: () => (calls() === 1 ? 'node.description = "Old Microphone"' : refresh.promise),
  });

  assert.equal((await resolve()).name, "Old Microphone");
  const refreshing = resolve({ refresh: true });

  assert.equal((await resolve({ wait: false })).source, "unavailable");

  refresh.resolve('node.description = "New Microphone"');
  assert.equal((await refreshing).name, "New Microphone");
  assert.equal((await resolve({ wait: false })).name, "New Microphone");
});

test("win32 lookup runs Windows PowerShell without inherited PSModulePath or execution policy", async (t) => {
  const originalModulePath = process.env.PSModulePath;
  const originalExecPolicy = process.env.PSExecutionPolicyPreference;
  process.env.PSModulePath = "C:\\Program Files\\PowerShell\\7\\Modules";
  process.env.PSExecutionPolicyPreference = "AllSigned";
  t.after(() => {
    if (originalModulePath === undefined) delete process.env.PSModulePath;
    else process.env.PSModulePath = originalModulePath;
    if (originalExecPolicy === undefined) delete process.env.PSExecutionPolicyPreference;
    else process.env.PSExecutionPolicyPreference = originalExecPolicy;
  });

  let captured;
  const resolve = helper.createSystemDefaultMicrophoneResolver({
    platform: "win32",
    run: async (command, args, options) => {
      captured = { command, args, options };
      return '{"name":"Desk Microphone","id":"mic-1"}';
    },
  });

  assert.deepEqual(await resolve(), {
    name: "Desk Microphone",
    nativeId: "mic-1",
    platform: "win32",
    source: "system",
  });
  assert.match(captured.command, /powershell\.exe$/i);
  assert.equal(
    Object.keys(captured.options.env).some((key) => key.toLowerCase() === "psmodulepath"),
    false
  );
  assert.equal(
    Object.keys(captured.options.env).some(
      (key) => key.toLowerCase() === "psexecutionpolicypreference"
    ),
    false
  );
});

test("darwin resolver expires cached default input after TTL so System Settings switches are picked up", async () => {
  let clock = 0;
  let calls = 0;
  let currentName = "MacBook Pro Microphone";
  const resolve = helper.createSystemDefaultMicrophoneResolver({
    platform: "darwin",
    now: () => clock,
    resolveBinary: () => "/fake/macos-mic-listener",
    run: async () => {
      calls += 1;
      return JSON.stringify({ name: currentName, id: `id-${calls}` });
    },
  });

  assert.equal((await resolve()).name, "MacBook Pro Microphone");
  clock = 2000;
  currentName = "Shure MV7";
  assert.equal((await resolve()).name, "MacBook Pro Microphone");
  assert.equal(calls, 1, "stays cached inside TTL");

  clock = 5000;
  assert.equal((await resolve()).name, "Shure MV7");
  assert.equal(calls, 2, "refreshes after TTL expires");
});
