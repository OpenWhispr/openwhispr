const test = require("node:test");
const assert = require("node:assert/strict");

const TextEditMonitor = require("../../src/helpers/textEditMonitor");

const darwinOnly = { skip: process.platform !== "darwin" };
const STUB_READ_TIMEOUT_MS = 10_000;

// Stands in for the native helper: a Node process that prints the given output.
function monitorPrinting(output, exitCode = 0, options = {}) {
  const monitor = new TextEditMonitor(options);
  monitor.resolveBinary = () => ({
    command: process.execPath,
    // "--" keeps the helper's own flags ("--app-context <pid>") away from Node.
    args: [
      "-e",
      `process.stdout.write(${JSON.stringify(output)}); process.exit(${exitCode});`,
      "--",
    ],
  });
  return monitor;
}

test(
  "--app-context output becomes the app's name, bundle id, title and host",
  darwinOnly,
  async () => {
    const title = "Re: launch plan\nInbox - Gmail";
    const monitor = monitorPrinting(
      [
        "APP_NAME:Google Chrome",
        "BUNDLE_ID:com.google.Chrome",
        `WINDOW_TITLE_B64:${Buffer.from(title).toString("base64")}`,
        "URL_HOST:mail.google.com",
        "UNRELATED:ignored",
        "",
      ].join("\n")
    );

    assert.deepEqual(await monitor.getAppContext(4242), {
      appName: "Google Chrome",
      bundleId: "com.google.Chrome",
      windowTitle: title,
      urlHost: "mail.google.com",
    });
  }
);

test("a failed --app-context run keeps what it printed before failing", darwinOnly, async () => {
  assert.deepEqual(await monitorPrinting("APP_NAME:Slack\n", 1).getAppContext(4242), {
    appName: "Slack",
  });
  assert.equal(await monitorPrinting("NO_ELEMENT\n", 1).getAppContext(4242), null);
  assert.equal(await new TextEditMonitor().getAppContext(null), null);
});

test("--url-host output becomes the page's host, or null when it names none", async () => {
  const hostFrom = (output, exitCode = 0) =>
    monitorPrinting(output, exitCode, { platform: "win32" }).getWindowUrlHost(
      "00001A2B",
      STUB_READ_TIMEOUT_MS
    );

  assert.equal(await hostFrom("URL_HOST:mail.google.com\r\n"), "mail.google.com");
  assert.equal(await hostFrom("URL_HOST:WWW.GITHUB.COM\n"), "github.com");
  assert.equal(await hostFrom("", 1), null);
  for (const address of ["chrome", "C", "about", "how to cook rice"]) {
    assert.equal(await hostFrom(`URL_HOST:${address}\n`), null, address);
  }
  assert.equal(await hostFrom(""), null);
});

test("getWindowUrlHost guards platform, missing ids, missing binaries and passes --url-host", async () => {
  let spawned = 0;
  const nonWin = new TextEditMonitor({ platform: "darwin" });
  nonWin.resolveBinary = () => {
    spawned++;
    return { command: process.execPath, args: [] };
  };
  assert.equal(await nonWin.getWindowUrlHost("00001A2B", STUB_READ_TIMEOUT_MS), null);

  const win = new TextEditMonitor({ platform: "win32" });
  win.resolveBinary = () => {
    spawned++;
    return null;
  };
  assert.equal(await win.getWindowUrlHost(null, STUB_READ_TIMEOUT_MS), null);
  assert.equal(await win.getWindowUrlHost(undefined, STUB_READ_TIMEOUT_MS), null);
  assert.equal(await win.getWindowUrlHost("", STUB_READ_TIMEOUT_MS), null);
  assert.equal(spawned, 0, "falsy ids and non-win32 never resolve or spawn a helper");

  assert.equal(await win.getWindowUrlHost("00001A2B", STUB_READ_TIMEOUT_MS), null);
  assert.equal(spawned, 1);

  const argEcho = new TextEditMonitor({ platform: "win32" });
  argEcho.resolveBinary = () => ({
    command: process.execPath,
    args: [
      "-e",
      'const a = process.argv.slice(1); process.stdout.write(a[0] === "--url-host" && a[1] === "00001A2B" ? "URL_HOST:example.com\\n" : "");',
      "--",
    ],
  });
  assert.equal(await argEcho.getWindowUrlHost("00001A2B", STUB_READ_TIMEOUT_MS), "example.com");

  const missingBin = new TextEditMonitor({ platform: "win32" });
  missingBin.resolveBinary = () => ({ command: "/nonexistent/windows-text-monitor.exe", args: [] });
  assert.equal(await missingBin.getWindowUrlHost("00001A2B", STUB_READ_TIMEOUT_MS), null);
});

test("getWindowUrlHost fails fast on a stale pre-flag binary and skips subsequent spawns", async () => {
  let spawns = 0;
  const stale = new TextEditMonitor({ platform: "win32" });
  stale.resolveBinary = () => {
    spawns++;
    return {
      command: process.execPath,
      // Mimics an older windows-text-monitor.exe that enters 30s monitor mode
      // once stdin closes instead of exiting after printing INITIAL_VALUE.
      args: [
        "-e",
        'process.stdin.resume(); process.stdin.on("end", () => { process.stdout.write("INITIAL_VALUE:github.com\\n"); setInterval(() => {}, 1000); });',
        "--",
      ],
    };
  };

  const startedAt = Date.now();
  assert.equal(await stale.getWindowUrlHost("00001A2B", 5000), null);
  assert.ok(Date.now() - startedAt < 2500, "should settle on the first line instead of timing out");
  assert.equal(await stale.getWindowUrlHost("00001A2B", 5000), null);
  assert.equal(spawns, 1, "stale binary should not be re-spawned once detected");
});

test("getWindowUrlHost returns null when the helper exceeds its timeout", async () => {
  const slow = new TextEditMonitor({ platform: "win32" });
  slow.resolveBinary = () => ({
    command: process.execPath,
    args: ["-e", "setInterval(() => {}, 1000);", "--"],
  });
  assert.equal(await slow.getWindowUrlHost("00001A2B", 80), null);
});
