const test = require("node:test");
const assert = require("node:assert/strict");
const vm = require("node:vm");
const { readSource } = require("./harness/sourceText");

const main = readSource("main.js");
const start = main.indexOf("function registerLocalWhisprProtocol() {");
assert.notEqual(start, -1);
const source = main.slice(start, main.indexOf("\n}\n", start) + 2);

function register(platform, alreadyDefault, appArgs = []) {
  const writes = [];
  const result = vm.runInNewContext(`(${source})()`, {
    OAUTH_PROTOCOL: "localwhispr",
    process: { platform, execPath: "/app/LocalWhispr" },
    app: {
      isDefaultProtocolClient(protocol) {
        assert.equal(platform, "darwin");
        assert.equal(protocol, "localwhispr");
        return alreadyDefault;
      },
      setAsDefaultProtocolClient(...args) {
        assert.ok(!alreadyDefault, "must not repeat an existing macOS registration");
        writes.push(args);
        return true;
      },
    },
    getProtocolAppArgs: () => appArgs,
  });
  return { result, writes };
}

test("macOS startup does not repeat an existing protocol registration", () => {
  assert.deepEqual(register("darwin", true), { result: true, writes: [] });
});

test("macOS still registers the sign-in protocol when it is not the default", () => {
  assert.deepEqual(register("darwin", false).writes, [["localwhispr"]]);
});

test("macOS keeps the executable and script arguments for development registration", () => {
  assert.deepEqual(register("darwin", false, ["/app/main.js"]).writes, [
    ["localwhispr", "/app/LocalWhispr", ["/app/main.js"]],
  ]);
});
