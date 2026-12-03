const test = require("node:test");
const assert = require("node:assert/strict");
const net = require("node:net");
const { spawn } = require("node:child_process");

const {
  getPortListenerOwnership,
  parseNetstatListeners,
} = require("../../src/utils/portListenerOwner");

// A sidecar's port is chosen by probing and bound by the child only once it is up;
// whoever listens there meanwhile can answer in its place. Readiness waits until
// the OS names the spawned child as the port's listener.
const linuxOnly = { skip: process.platform !== "linux" && "reads the Linux socket tables" };

function listen(host = "127.0.0.1") {
  return new Promise((resolve, reject) => {
    const server = net.createServer();
    server.once("error", reject);
    server.listen(0, host, () => resolve(server));
  });
}

const close = (server) => new Promise((resolve) => server.close(resolve));

function enoent() {
  return Object.assign(new Error("ENOENT"), { code: "ENOENT" });
}

function eacces() {
  return Object.assign(new Error("EACCES"), { code: "EACCES" });
}

test("a port the process listens on is that process's", linuxOnly, async () => {
  const server = await listen();
  try {
    assert.equal(await getPortListenerOwnership(server.address().port, process.pid), "child");
  } finally {
    await close(server);
  }
});

test("a port another process listens on is not the child's", linuxOnly, async (t) => {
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

test("a port nobody listens on has no owner", linuxOnly, async () => {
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
    readlinkSync: (link) => fds[link.split("/").pop()],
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

test("Linux: tables that can't be read fail closed", async () => {
  assert.equal(await getPortListenerOwnership(8178, 42, linuxDeps({ tcp: eacces() })), "unknown");
  assert.equal(await getPortListenerOwnership(8178, 42, linuxDeps({ tcp6: eacces() })), "unknown");
  assert.equal(await getPortListenerOwnership(8178, 42, linuxDeps({ fds: eacces() })), "unknown");
  // A child that has exited has no descriptors
  assert.equal(await getPortListenerOwnership(8178, 42, linuxDeps({ fds: enoent() })), "none");
});

function toolDeps(platform, result) {
  const calls = [];
  return {
    calls,
    deps: {
      platform,
      env: { SystemRoot: "C:\\Windows" },
      execFile: (file, args, options, callback) => {
        calls.push({ file, args });
        setImmediate(() => callback(result.error || null, result.stdout || "", ""));
      },
    },
  };
}

test("macOS: lsof is asked about the child's own listener on the port", async () => {
  const { calls, deps } = toolDeps("darwin", { stdout: "p42\nf5\nn127.0.0.1:8178\n" });
  assert.equal(await getPortListenerOwnership(8178, 42, deps), "child");
  assert.equal(calls[0].file, "/usr/sbin/lsof");
  assert.deepEqual(calls[0].args, ["-nP", "-a", "-p", "42", "-iTCP:8178", "-sTCP:LISTEN", "-Fn"]);
});

test("macOS: no listener of the child's, or no lsof, is not the child's", async () => {
  // lsof exits 1 when nothing matched
  const none = toolDeps("darwin", { error: Object.assign(new Error("exit 1"), { code: 1 }) });
  assert.equal(await getPortListenerOwnership(8178, 42, none.deps), "none");
  const missing = toolDeps("darwin", { error: enoent() });
  assert.equal(await getPortListenerOwnership(8178, 42, missing.deps), "unknown");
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
    "unknown"
  );
});

test("no child or no way to ask is never the child's", async () => {
  assert.equal(await getPortListenerOwnership(8178, undefined), "unknown");
  assert.equal(await getPortListenerOwnership(8178, 42, { platform: "freebsd" }), "unknown");
});
