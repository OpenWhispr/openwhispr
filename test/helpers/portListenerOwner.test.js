const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const { spawn } = require("node:child_process");
const { once } = require("node:events");
const { findAvailablePort, isPortAvailable } = require("../../src/utils/serverUtils");

const {
  getPortListenerOwnership,
  isLiveChild,
  parseNetstatListeners,
  waitForChildClose,
} = require("../../src/utils/portListenerOwner");

// A sidecar's port is chosen by probing and bound by the child only once it is up;
// whoever listens there meanwhile can answer in its place. Readiness waits until
// the OS names the spawned child as the port's listener.
const supported = { skip: !["linux", "darwin", "win32"].includes(process.platform) };

function listen(host = "127.0.0.1", port = 0) {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(port, host, () => resolve(server));
  });
}

const close = (server) => new Promise((resolve) => server.close(resolve));

function enoent() {
  return Object.assign(new Error("ENOENT"), { code: "ENOENT" });
}

function eacces() {
  return Object.assign(new Error("EACCES"), { code: "EACCES" });
}

test("readiness requires a child that has neither exited nor been stopped", () => {
  const child = { killed: false, exitCode: null, signalCode: null };
  assert.equal(isLiveChild(child), true);
  assert.equal(isLiveChild(null), false);
  assert.equal(isLiveChild({ ...child, exitCode: 0 }), false);
  assert.equal(isLiveChild({ ...child, signalCode: "SIGTERM" }), false);
  assert.equal(isLiveChild({ ...child, killed: true }), false);
});

test("a port the process listens on is that process's", supported, async () => {
  const server = await listen();
  try {
    assert.equal(await getPortListenerOwnership(server.address().port, process.pid), "child");
  } finally {
    await close(server);
  }
});

async function checkBusyLoopback(t, host) {
  // Adjacent ephemeral ports can be assigned to another worker's IPv6
  // listener even after we bind IPv4. Spread workers across 32-port ranges
  // below the default ephemeral range, leaving room for the candidate scan.
  const start = 16384 + (process.pid % 512) * 32;
  const busyPort = await findAvailablePort(start, start + 10);
  let busy;
  try {
    busy = await listen(host, busyPort);
  } catch (error) {
    if (["EAFNOSUPPORT", "EADDRNOTAVAIL", "ENODEV"].includes(error.code)) {
      return t.skip(`${host} is unavailable`);
    }
    throw error;
  }
  t.after(() => close(busy));
  const { port } = busy.address();
  assert.equal(await isPortAvailable(port), false);
  // Selection releases its probe socket. Another test can bind the candidate
  // before we do, so rescan from the same busy port only on that bind error.
  const maxAttempts = 3;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    const selected = await findAvailablePort(port, port + 20);
    assert.ok(selected > port);
    let server;
    try {
      server = await listen("127.0.0.1", selected);
    } catch (error) {
      if (error.code === "EADDRINUSE" && attempt < maxAttempts) continue;
      throw error;
    }
    t.after(() => close(server));
    assert.equal(await getPortListenerOwnership(selected, process.pid), "child");
    return;
  }
}

test("port selection skips an existing IPv6 loopback listener", supported, (t) =>
  checkBusyLoopback(t, "::1")
);

test("a port another process listens on is not the child's", supported, async (t) => {
  const server = await listen();
  const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 10000)"], {
    stdio: "ignore",
  });
  t.after(() => child.kill());
  try {
    assert.equal(await getPortListenerOwnership(server.address().port, child.pid), "other");
  } finally {
    await close(server);
  }
});

test("IPv4 and IPv6 listeners in separate processes share the port", supported, async (t) => {
  const child = spawn(
    process.execPath,
    [
      "-e",
      `
      const server = require("node:net").createServer();
      server.listen(0, "127.0.0.1", () => process.send(server.address().port));
      process.once("disconnect", () => server.close());
    `,
    ],
    { stdio: ["ignore", "ignore", "inherit", "ipc"] }
  );
  t.after(() => child.kill());
  const [port] = await once(child, "message", { signal: AbortSignal.timeout(10000) });
  assert.equal(await getPortListenerOwnership(port, child.pid), "child");
  let server;
  try {
    server = await listen("::1", port);
  } catch (error) {
    if (["EAFNOSUPPORT", "EADDRNOTAVAIL", "EADDRINUSE"].includes(error.code)) {
      return t.skip("IPv6 loopback cannot listen on this port");
    }
    throw error;
  }
  t.after(() => close(server));
  assert.equal(await getPortListenerOwnership(port, child.pid), "other");
  assert.equal(await getPortListenerOwnership(port, process.pid), "other");
});

test("a port nobody listens on has no owner", supported, async () => {
  const server = await listen();
  const { port } = server.address();
  await close(server);

  assert.equal(await getPortListenerOwnership(port, process.pid), "none");
});

const TCP_TABLE = [
  "  sl  local_address rem_address   st tx_queue rx_queue tr tm->when retrnsmt   uid  timeout inode",
  "   0: 0100007F:1FF2 00000000:0000 0A 00000000:00000000 00:00000000 00000000  1001        0 5551 1 0",
  "   1: 0100007F:1FF2 0100007F:9C40 01 00000000:00000000 00:00000000 00000000  1000        0 7777 1 0",
].join("\n");

function linuxDeps({ tcp = TCP_TABLE, tcp6 = enoent(), fds = { 3: "socket:[5551]" } } = {}) {
  const read = (value) => {
    if (value instanceof Error) throw value;
    return value;
  };
  return {
    platform: "linux",
    readFileSync: (file) => read(file === "/proc/net/tcp" ? tcp : tcp6),
    readdirSync: () => (fds instanceof Error ? read(fds) : Object.keys(fds)),
    readlinkSync: (link) => read(fds[link.split("/").pop()]),
  };
}

test("Linux: the listener's socket must be one of the child's descriptors", async () => {
  // 0x1FF2 = 8178; the established connection on the port is not a listener
  assert.equal(await getPortListenerOwnership(8178, 42, linuxDeps()), "child");
  assert.equal(
    await getPortListenerOwnership(8178, 42, linuxDeps({ fds: { 3: "socket:[7777]" } })),
    "other"
  );
  assert.equal(await getPortListenerOwnership(8179, 42, linuxDeps()), "none");
});

test("Linux: every listener on the port must be the child's", async () => {
  const tcp6 =
    "  sl  local_address                         rem_address                           st\n" +
    "   0: 00000000000000000000000001000000:1FF2 00000000000000000000000000000000:0000 0A 00000000:00000000 00:00000000 00000000  1001        0 6000 1 0";
  assert.equal(await getPortListenerOwnership(8178, 42, linuxDeps({ tcp6 })), "other");
});

test("Linux: missing or permission-denied /proc entries are unavailable; transient errors are unknown", async () => {
  const eperm = () => Object.assign(new Error("EPERM"), { code: "EPERM" });
  const eio = () => Object.assign(new Error("EIO"), { code: "EIO" });
  assert.equal(
    await getPortListenerOwnership(8178, 42, linuxDeps({ tcp: enoent() })),
    "unavailable"
  );
  assert.equal(
    await getPortListenerOwnership(8178, 42, linuxDeps({ tcp: eacces() })),
    "unavailable"
  );
  assert.equal(
    await getPortListenerOwnership(8178, 42, linuxDeps({ tcp: eperm() })),
    "unavailable"
  );
  assert.equal(await getPortListenerOwnership(8178, 42, linuxDeps({ tcp: eio() })), "unknown");
  assert.equal(
    await getPortListenerOwnership(8178, 42, linuxDeps({ tcp6: eacces() })),
    "unavailable"
  );
  assert.equal(
    await getPortListenerOwnership(8178, 42, linuxDeps({ tcp6: eperm() })),
    "unavailable"
  );
  assert.equal(await getPortListenerOwnership(8178, 42, linuxDeps({ tcp6: eio() })), "unknown");
  assert.equal(
    await getPortListenerOwnership(8178, 42, linuxDeps({ fds: eacces() })),
    "unavailable"
  );
  assert.equal(
    await getPortListenerOwnership(8178, 42, linuxDeps({ fds: eperm() })),
    "unavailable"
  );
  assert.equal(await getPortListenerOwnership(8178, 42, linuxDeps({ fds: eio() })), "unknown");
  // A child that has exited has no descriptors
  assert.equal(await getPortListenerOwnership(8178, 42, linuxDeps({ fds: enoent() })), "none");
});

test("findAvailablePort rotates past startAfter and guards out-of-range values", async () => {
  const start = 16384 + (process.pid % 512) * 32;
  const base = await findAvailablePort(start, start + 10);
  const rangeEnd = base + 3;

  // Starts after `base` instead of returning `base` again
  const next = await findAvailablePort(base, rangeEnd, { startAfter: base });
  assert.ok(next > base && next <= rangeEnd);

  // At the end of the range, wraps back to the beginning
  const wrapped = await findAvailablePort(base, rangeEnd, { startAfter: rangeEnd });
  assert.ok(wrapped >= base && wrapped <= rangeEnd);
  assert.notEqual(wrapped, rangeEnd);

  // Out-of-range startAfter values fall back safely to rangeStart
  const below = await findAvailablePort(base, rangeEnd, { startAfter: base - 100 });
  assert.ok(below >= base && below <= rangeEnd);
  const above = await findAvailablePort(base, rangeEnd, { startAfter: rangeEnd + 100 });
  assert.ok(above >= base && above <= rangeEnd);
});

test("Linux: unreadable descriptors are unknown unless every listener is accounted for", async () => {
  const check = (fds) => getPortListenerOwnership(8178, 42, linuxDeps({ fds }));
  assert.equal(await check({ 3: eacces() }), "unknown");
  assert.equal(await check({ 3: enoent() }), "other");
  assert.equal(await check({ 3: eacces(), 4: "socket:[5551]" }), "child");
});

function toolDeps(platform, result) {
  const calls = [];
  return {
    calls,
    deps: {
      platform,
      env: { SystemRoot: "C:\\Windows" },
      execFile: (file, args, options, callback) => {
        calls.push({ file, args, timeout: options.timeout });
        setImmediate(() =>
          callback(result.error || null, result.stdout || "", result.stderr || "")
        );
      },
    },
  };
}

test("macOS: every visible listener on the port must belong to the child", async () => {
  const { calls, deps } = toolDeps("darwin", { stdout: "42\n" });
  assert.equal(await getPortListenerOwnership(8178, 42, deps), "child");
  assert.equal(calls[0].file, "/usr/sbin/lsof");
  assert.deepEqual(calls[0].args, ["-nP", "-b", "-w", "-iTCP:8178", "-sTCP:LISTEN", "-t"]);
  assert.equal(await getPortListenerOwnership(8178, 43, deps), "other");
  const shared = toolDeps("darwin", { stdout: "42\n43\n" });
  assert.equal(await getPortListenerOwnership(8178, 42, shared.deps), "other");
});

test("macOS: distinguish no listener from a failed or unreadable query", async () => {
  // lsof exits 1 when nothing matched
  const none = toolDeps("darwin", { error: Object.assign(new Error("exit 1"), { code: 1 }) });
  assert.equal(await getPortListenerOwnership(8178, 42, none.deps), "none");
  const missing = toolDeps("darwin", { error: enoent() });
  assert.equal(await getPortListenerOwnership(8178, 42, missing.deps), "unavailable");
  const failed = toolDeps("darwin", { error: { code: 1 }, stderr: "access denied" });
  assert.equal(await getPortListenerOwnership(8178, 42, failed.deps), "unknown");
  const unreadable = toolDeps("darwin", { stdout: "42\nunrecognized\n" });
  assert.equal(await getPortListenerOwnership(8178, 42, unreadable.deps), "unknown");
});

const NETSTAT = [
  "",
  "Aktive Verbindungen",
  "",
  "  Proto  Lokale Adresse         Remoteadresse          Status           PID",
  "  TCP    127.0.0.1:8178         0.0.0.0:0              ABHÖREN          42",
  "  TCP    127.0.0.1:8178         127.0.0.1:50000        HERGESTELLT      42",
  "  TCP    127.0.0.1:50000        127.0.0.1:8178         HERGESTELLT      9000",
  "  TCP    [::]:135               [::]:0                 ABHÖREN          1004",
  "  UDP    0.0.0.0:8178           *:*                                     77",
  "",
].join("\r\n");

test("Windows: netstat's listeners are told by their foreign port, in any language", async () => {
  assert.deepEqual(parseNetstatListeners(NETSTAT, 8178), [42]);
  const { calls, deps } = toolDeps("win32", { stdout: NETSTAT });
  assert.equal(await getPortListenerOwnership(8178, 42, deps), "child");
  assert.equal(calls[0].file, "C:\\Windows\\System32\\NETSTAT.EXE");
  assert.equal(await getPortListenerOwnership(8178, 43, deps), "other");
  assert.equal(await getPortListenerOwnership(8179, 42, deps), "none");
});

test("Windows: a second listener on the port, or no netstat, is not the child's", async () => {
  const twoListeners = `${NETSTAT}  TCP    [::1]:8178             [::]:0                 ABHÖREN          9000\r\n`;
  assert.equal(
    await getPortListenerOwnership(8178, 42, toolDeps("win32", { stdout: twoListeners }).deps),
    "other"
  );
  assert.equal(
    await getPortListenerOwnership(8178, 42, toolDeps("win32", { error: enoent() }).deps),
    "unavailable"
  );
});

// A tool that can't be run won't run on the next poll either: callers fail at
// once rather than wait out their startup deadline. A slow or briefly failing
// one may answer next time.
test("a lookup tool that can't be run is unavailable; a slow or failing one is unknown", async () => {
  const launchError = (code) => Object.assign(new Error(`spawn ${code}`), { code });
  for (const platform of ["darwin", "win32"]) {
    for (const code of ["ENOENT", "EACCES", "EPERM", "UNKNOWN"]) {
      const { deps } = toolDeps(platform, { error: launchError(code) });
      assert.equal(await getPortListenerOwnership(8178, 42, deps), "unavailable", code);
    }
    // spawn() throws, rather than calls back, for some launch errors
    const throwing = {
      ...toolDeps(platform, {}).deps,
      execFile: () => {
        throw launchError("UNKNOWN");
      },
    };
    assert.equal(await getPortListenerOwnership(8178, 42, throwing), "unavailable");
    const timedOut = Object.assign(new Error("timed out"), {
      killed: true,
      code: null,
      signal: "SIGTERM",
    });
    assert.equal(
      await getPortListenerOwnership(8178, 42, toolDeps(platform, { error: timedOut }).deps),
      "unknown"
    );
    assert.equal(
      await getPortListenerOwnership(
        8178,
        42,
        toolDeps(platform, { error: launchError("EAGAIN") }).deps
      ),
      "unknown"
    );
  }
});

test("no child or no way to ask is never the child's", async () => {
  assert.equal(await getPortListenerOwnership(8178, undefined), "unknown");
  assert.equal(await getPortListenerOwnership(8178, 42, { platform: "freebsd" }), "unknown");
});

test("the OS tool waits 5 s", async () => {
  const { calls, deps } = toolDeps("darwin", { stdout: "42\n" });
  await getPortListenerOwnership(8178, 42, deps);
  assert.equal(calls[0].timeout, 5000);
});

test("waitForChildClose resolves at close, or after its timeout", async () => {
  const { EventEmitter } = require("node:events");
  const child = new EventEmitter();
  const closing = waitForChildClose(child, 10000);
  child.emit("close", 1, null);
  await closing;
  assert.equal(child.listenerCount("close"), 0);

  const started = Date.now();
  await waitForChildClose(new EventEmitter(), 30);
  assert.ok(Date.now() - started >= 25);
  await waitForChildClose(null, 10000);
});
