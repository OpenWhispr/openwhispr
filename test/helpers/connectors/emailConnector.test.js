const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../../src/helpers/connectors/emailConnector.js");

function fakes() {
  const calls = { opened: [], copied: [] };
  return {
    calls,
    deps: {
      openExternal: async (url) => calls.opened.push(url),
      writeClipboard: async (text, webContents) => calls.copied.push({ text, webContents }),
    },
  };
}

test("a draft opens the compose URL and never returns it", async () => {
  const { createEmailConnector } = await load();
  const { calls, deps } = fakes();
  const connector = createEmailConnector(deps);

  const result = await connector.runDirect(
    "draft",
    { target: "gmail", to: ["gabe@example.com"], cc: [], subject: "Lunch", body: "Tomorrow at 1?" },
    { webContents: "sender" }
  );

  assert.deepEqual(result, {
    state: "sent",
    destinationLabel: "gabe@example.com",
    bodyCopied: false,
    subjectCopied: false,
    copyFailed: false,
  });
  assert.equal(calls.opened.length, 1);
  assert.match(calls.opened[0], /^https:\/\/mail\.google\.com\//);
  assert.equal(calls.copied.length, 0);
});

test("a long body goes to the clipboard through the caller's window", async () => {
  const { createEmailConnector } = await load();
  const { calls, deps } = fakes();
  const connector = createEmailConnector(deps);
  const body = "word ".repeat(600);

  const result = await connector.runDirect(
    "draft",
    { target: "mailto", to: ["a@example.com"], subject: "Notes", body, clipboardReserved: true },
    { webContents: "sender" }
  );

  assert.equal(result.bodyCopied, true);
  assert.equal(result.subjectCopied, false);
  assert.deepEqual(calls.copied, [{ text: body, webContents: "sender" }]);
  assert.doesNotMatch(calls.opened[0], /body=/);
});

test("a subject too long for a link goes to the clipboard with the body", async () => {
  const { createEmailConnector } = await load();
  const { calls, deps } = fakes();
  const subject = "Planning ".repeat(800).trim();

  const result = await createEmailConnector(deps).runDirect(
    "draft",
    { target: "gmail", to: ["a@example.com"], subject, body: "Agenda", clipboardReserved: true },
    { webContents: "sender" }
  );

  assert.equal(result.subjectCopied, true);
  assert.equal(result.bodyCopied, true);
  assert.deepEqual(calls.copied, [{ text: `${subject}\n\nAgenda`, webContents: "sender" }]);
  assert.ok(calls.opened[0].length <= 6000);
});

test("a subject too long for a link with no body copies only the subject", async () => {
  const { createEmailConnector } = await load();
  const { calls, deps } = fakes();
  const subject = "Planning ".repeat(800).trim();

  const result = await createEmailConnector(deps).runDirect(
    "draft",
    { target: "gmail", to: ["a@example.com"], subject, clipboardReserved: true },
    {}
  );

  assert.equal(result.subjectCopied, true);
  assert.equal(result.bodyCopied, false);
  assert.deepEqual(calls.copied, [{ text: subject, webContents: null }]);
});

test("a draft that needs the clipboard opens nothing unless the turn reserved it", async () => {
  const { createEmailConnector } = await load();
  const { calls, deps } = fakes();

  const result = await createEmailConnector(deps).runDirect(
    "draft",
    { target: "mailto", to: ["a@example.com"], subject: "Notes", body: "word ".repeat(600) },
    {}
  );

  assert.equal(result.state, "failed");
  assert.equal(result.errorCode, "clipboard_unreserved");
  assert.equal(calls.opened.length, 0);
  assert.equal(calls.copied.length, 0);
});

test("a clipboard write that fails still reports the opened draft, without the text", async () => {
  const { createEmailConnector } = await load();
  const opened = [];
  const connector = createEmailConnector({
    openExternal: async (url) => opened.push(url),
    writeClipboard: async () => {
      throw new Error("clipboard locked");
    },
  });

  const result = await connector.runDirect(
    "draft",
    { target: "mailto", to: ["a@example.com"], body: "word ".repeat(600), clipboardReserved: true },
    {}
  );

  assert.equal(opened.length, 1);
  assert.deepEqual(result, {
    state: "sent",
    destinationLabel: "a@example.com",
    bodyCopied: false,
    subjectCopied: false,
    copyFailed: true,
  });
});

test("a clipboard writer that reports failure counts as a failed copy", async () => {
  const { createEmailConnector } = await load();
  const connector = createEmailConnector({
    openExternal: async () => {},
    writeClipboard: async () => ({ success: false }),
  });

  const result = await connector.runDirect(
    "draft",
    { target: "mailto", to: ["a@example.com"], body: "word ".repeat(600), clipboardReserved: true },
    {}
  );

  assert.equal(result.copyFailed, true);
  assert.equal(result.bodyCopied, false);
});

test("a recipient with a non-ASCII domain is labelled with its punycode", async () => {
  const { createEmailConnector } = await load();
  const result = await createEmailConnector(fakes().deps).runDirect(
    "draft",
    { target: "gmail", to: ["a@аррӏе.com", "b@example.com"] },
    {}
  );
  assert.equal(result.destinationLabel, "a@аррӏе.com (xn--80ak6aa92e.com), b@example.com");
});

test("too many recipients for any link opens nothing", async () => {
  const { createEmailConnector } = await load();
  const { calls, deps } = fakes();
  const to = Array.from({ length: 120 }, (_, i) => `teammate.number.${i}@example.com`);

  const result = await createEmailConnector(deps).runDirect(
    "draft",
    { target: "mailto", to, subject: "Hi" },
    {}
  );

  assert.equal(result.state, "failed");
  assert.equal(result.errorCode, "draft_too_long");
  assert.equal(calls.opened.length, 0);
  assert.equal(calls.copied.length, 0);
});

test("a name instead of an address is refused before anything opens", async () => {
  const { createEmailConnector } = await load();
  const { calls, deps } = fakes();
  const connector = createEmailConnector(deps);

  const result = await connector.runDirect(
    "draft",
    { target: "gmail", to: ["Gabe"], subject: "x", body: "y" },
    {}
  );

  assert.equal(result.state, "failed");
  assert.equal(result.errorCode, "invalid_address");
  assert.equal(calls.opened.length, 0);
});

test("a right-to-left local part opens a compose draft, which has no card to misdraw it", async () => {
  const { createEmailConnector } = await load();
  const { calls, deps } = fakes();
  const connector = createEmailConnector(deps);
  const address = "\u05E9\u05DC\u05D5\u05DD@example.com";

  const result = await connector.runDirect(
    "draft",
    { target: "gmail", to: [address], cc: [], subject: "Hi", body: "" },
    { webContents: "sender" }
  );

  assert.equal(result.state, "sent");
  assert.equal(calls.opened.length, 1);
  assert.ok(calls.opened[0].includes(`to=${encodeURIComponent(address).replaceAll("%40", "@")}&`));
});

test("an unknown target falls back to the default mail app", async () => {
  const { createEmailConnector } = await load();
  const { calls, deps } = fakes();
  await createEmailConnector(deps).runDirect(
    "draft",
    { target: "yahoo", to: ["a@example.com"] },
    {}
  );
  assert.match(calls.opened[0], /^mailto:/);
});

test("a failure to open the mail app is reported, not thrown", async () => {
  const { createEmailConnector } = await load();
  const connector = createEmailConnector({
    openExternal: async () => {
      throw new Error("no handler");
    },
    writeClipboard: async () => {},
  });
  const result = await connector.runDirect(
    "draft",
    { target: "mailto", to: ["a@example.com"] },
    {}
  );
  assert.equal(result.errorCode, "open_failed");
  // The receipt still says whose draft didn't open.
  assert.equal(result.destinationLabel, "a@example.com");
});

test("a draft that fails to open leaves the user's clipboard alone", async () => {
  const { createEmailConnector } = await load();
  const copied = [];
  const connector = createEmailConnector({
    openExternal: async () => {
      throw new Error("no handler");
    },
    writeClipboard: async (text) => copied.push(text),
  });
  const result = await connector.runDirect(
    "draft",
    {
      target: "mailto",
      to: ["a@example.com"],
      subject: "Notes",
      body: "word ".repeat(600),
      clipboardReserved: true,
    },
    {}
  );
  assert.equal(result.errorCode, "open_failed");
  assert.deepEqual(copied, []);
});

test("the email connector is always connected and has no approval actions", async () => {
  const { createEmailConnector } = await load();
  const connector = createEmailConnector(fakes().deps);
  assert.deepEqual(await connector.getStatus(), { connected: true, accountLabel: null });
  assert.deepEqual(connector.actions, { draft: { kind: "direct" } });
});
