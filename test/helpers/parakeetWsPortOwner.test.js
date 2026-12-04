const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");

const ParakeetWsServer = require("../../src/helpers/parakeetWsServer");

// sherpa-onnx's websocket servers listen on 0.0.0.0 with SO_REUSEADDR and take no
// address option. Windows lets another process listen on 127.0.0.1 at the same
// port beside such a listener and take its loopback connections. Linux allows the
// same sharing only between sockets of one account that both ask for SO_REUSEPORT,
// which is how these tests set it up: a second process listening beside the
// stand-in must stop the server from being used.
const linuxOnly = {
  skip: process.platform !== "linux" && "shares the port with SO_REUSEPORT (Linux)",
};
const unixOnly = {
  skip: !["linux", "darwin"].includes(process.platform) && "spawns a shell-script stand-in",
};

const STAND_IN = `
const fs = require("node:fs");
const net = require("node:net");
const { spawn } = require("node:child_process");
const portArg = process.argv.find((arg) => arg.startsWith("--port="));
const port = Number(portArg.slice("--port=".length));
fs.appendFileSync(process.env.STAND_IN_SPAWNS, process.argv.slice(2).join(" ") + "\\n");
const reusePort = process.env.STAND_IN_SHARE_PORT === "1";
const listen = () =>
  net.createServer(() => {}).listen({ port, host: "0.0.0.0", reusePort }, () => {
    process.stderr.write("Listening on: " + port + "\\n");
  });
if (reusePort) {
  // Another process, listening on the loopback address at the same port
  const other = spawn(
    process.execPath,
    [
      "-e",
      'require("node:net").createServer(() => {}).listen({ port: ' + port +
        ', host: "127.0.0.1", reusePort: true }, () => process.stdout.write("up\\\\n"))',
    ],
    { stdio: ["ignore", "pipe", "ignore"] }
  );
  other.stdout.once("data", listen);
  process.on("SIGTERM", () => {
    other.kill("SIGKILL");
    process.exit(0);
  });
} else {
  listen();
}
`;

function setUp(t, { sharePort = false } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "parakeet-port-owner-"));
  const script = path.join(dir, "stand-in.js");
  fs.writeFileSync(script, STAND_IN);
  const spawnLog = path.join(dir, "spawns.log");
  fs.writeFileSync(spawnLog, "");
  const binary = path.join(dir, "sherpa-onnx-ws");
  fs.writeFileSync(
    binary,
    `#!/bin/sh\nSTAND_IN_SPAWNS="${spawnLog}" STAND_IN_SHARE_PORT=${sharePort ? 1 : 0} exec "${process.execPath}" "${script}" "$@"\n`,
    { mode: 0o755 }
  );
  const modelDir = path.join(dir, "orukeet-v0.1.0");
  fs.mkdirSync(modelDir);
  fs.writeFileSync(path.join(modelDir, "bpe.vocab"), "▁s\t-1.0\n");

  const server = new ParakeetWsServer();
  server.getWsBinaryPath = () => binary;
  // The stand-in speaks no websocket
  server._warmUp = async () => {};
  t.after(async () => {
    await server.stop();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const spawns = () => fs.readFileSync(spawnLog, "utf8").split("\n").filter(Boolean);
  return { server, modelDir, spawns };
}

test("a server alone on its port is ready", unixOnly, async (t) => {
  const { server, modelDir } = setUp(t);

  await server.start("orukeet-v0.1.0", modelDir, "offline");

  assert.equal(server.ready, true);
});

test("a server sharing its port with another process is not used", linuxOnly, async (t) => {
  const { server, modelDir, spawns } = setUp(t, { sharePort: true });

  await assert.rejects(
    server.start("orukeet-v0.1.0", modelDir, "offline", null, { score: 2, words: ["Kisfeld"] }),
    { portShared: true }
  );
  assert.equal(server.ready, false);
  assert.equal(server.process, null);
  // Not retried without the dictionary, which has nothing to do with the port
  assert.equal(spawns().length, 1);
});

test(
  "a port whose listener the OS still can't name at the deadline is trusted",
  unixOnly,
  async (t) => {
    const { server, modelDir, spawns } = setUp(t);
    // Each lookup that can't answer takes half the startup window, so the start
    // trusts the ready line at its deadline after asking again
    const realNow = Date.now;
    let offset = 0;
    t.mock.method(Date, "now", () => realNow() + offset);
    let checks = 0;
    server._checkPortOwner = async () => {
      checks++;
      offset += 30000;
      return "unknown";
    };

    await server.start("orukeet-v0.1.0", modelDir, "offline");
    assert.equal(server.ready, true);
    assert.equal(spawns().length, 1);
    assert.equal(checks, 2);
  }
);

test("a port-owner lookup that fails once does not fail the start", unixOnly, async (t) => {
  const { server, modelDir, spawns } = setUp(t);
  const checkPortOwner = server._checkPortOwner.bind(server);
  let checks = 0;
  server._checkPortOwner = () => (++checks === 1 ? Promise.resolve("unknown") : checkPortOwner());

  await server.start("orukeet-v0.1.0", modelDir, "offline");

  assert.equal(server.ready, true);
  assert.equal(checks, 2);
  assert.equal(spawns().length, 1);
});

test(
  "a port-owner lookup tool that can't run trusts the ready line at once",
  unixOnly,
  async (t) => {
    const { server, modelDir, spawns } = setUp(t);
    let checks = 0;
    server._checkPortOwner = async () => {
      checks++;
      return "unavailable";
    };

    await server.start("orukeet-v0.1.0", modelDir, "offline");
    assert.equal(checks, 1);
    assert.equal(server.ready, true);
    assert.equal(spawns().length, 1);
  }
);

test(
  "the next parakeet-ws port scan starts past a port another process shared",
  unixOnly,
  async (t) => {
    const { server, modelDir } = setUp(t);
    server._checkPortOwner = async () => "other";

    await assert.rejects(server.start("orukeet-v0.1.0", modelDir, "offline"), { portShared: true });
    const takenPort = server.takenPort;
    assert.ok(Number.isInteger(takenPort));

    server._checkPortOwner = async () => "child";
    await server.start("orukeet-v0.1.0", modelDir, "offline");
    assert.equal(server.ready, true);
    assert.notEqual(server.port, takenPort);
  }
);

test(
  "a parakeet-ws port-owner lookup that stays unknown fails open after the cap",
  unixOnly,
  async (t) => {
    const { server, modelDir, spawns } = setUp(t);
    let checks = 0;
    server._checkPortOwner = async () => {
      checks++;
      return "unknown";
    };
    const startedAt = Date.now();

    await server.start("orukeet-v0.1.0", modelDir, "offline");
    assert.ok(Date.now() - startedAt < 10000);
    assert.equal(checks, 3);
    assert.equal(server.ready, true);
    assert.equal(spawns().length, 1);
  }
);

test(
  "parakeet-ws retries briefly on owner === none, and persistent none skips hotwords fallback",
  unixOnly,
  async (t) => {
    // 1) Transient socket-table lag ("none" once, then "child") succeeds
    {
      const { server, modelDir, spawns } = setUp(t);
      const answers = ["none", "child"];
      let checks = 0;
      server._checkPortOwner = async () => {
        checks++;
        return answers.shift() ?? "child";
      };

      await server.start("orukeet-v0.1.0", modelDir, "offline");
      assert.equal(server.ready, true);
      assert.equal(checks, 2);
      assert.equal(spawns().length, 1);
    }

    // 2) Persistent "none" after grace retries fails with portUnowned and skips hotwords fallback
    {
      const { server, modelDir, spawns } = setUp(t);
      let checks = 0;
      server._checkPortOwner = async () => {
        checks++;
        return "none";
      };

      await assert.rejects(
        server.start("orukeet-v0.1.0", modelDir, "offline", null, {
          score: 2,
          words: ["Kisfeld"],
        }),
        { portUnowned: true }
      );
      assert.equal(checks, 3);
      assert.equal(server.ready, false);
      assert.equal(server.process, null);
      assert.equal(spawns().length, 1);
    }
  }
);
