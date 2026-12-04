// Run with: npx electron test/native/approvalEditing.cjs
// A synthetic DOM cannot reproduce Chromium's editing history or caret movement.
const { app, BrowserWindow, clipboard } = require("electron");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { buildRawMessage } = require("../../src/helpers/connectors/gmailMime");
const { decodeMessage, header } = require("../helpers/connectors/gmailFixtures");

const temp = fs.mkdtempSync(path.join(os.tmpdir(), "approval-editing-"));
app.setPath("userData", temp);
app.on("quit", () => fs.rmSync(temp, { recursive: true, force: true }));

async function check() {
  const { build } = await import("vite");
  await build({
    configFile: false,
    logLevel: "error",
    publicDir: false,
    define: { "process.env.NODE_ENV": '"production"' },
    build: {
      outDir: temp,
      emptyOutDir: false,
      lib: {
        entry: path.join(__dirname, "approvalEditingRenderer.mjs"),
        name: "card",
        formats: ["iife"],
        fileName: () => "card.js",
      },
    },
  });
  const page = path.join(temp, "index.html");
  fs.writeFileSync(page, '<meta charset="utf-8"><main></main><script src="./card.js"></script>');
  const win = new BrowserWindow({ show: false, webPreferences: { backgroundThrottling: false } });
  const contents = win.webContents;
  contents.session.webRequest.onBeforeRequest(({ url }, done) =>
    done({ cancel: !url.startsWith("file:") && !url.startsWith("data:") })
  );
  await win.loadFile(page);
  const run = (code) => contents.executeJavaScript(code);
  const focus = (selector) =>
    run(
      `window.field = document.querySelector(${JSON.stringify(selector)}); field.focus(); field.select()`
    );
  const draft = () => run("window.draft()");
  // Run the native commands synchronously in the renderer so each history
  // event has been handled before reading the draft.
  const undo = () => run("document.execCommand('undo')");
  const redo = () => run("document.execCommand('redo')");

  // Each first RTL insertion reformats an existing comma-separated list.
  // Walking back through both replacements must restore the earlier caret.
  const original = "original@example.org, lee@example.net";
  const append = ", مريم <maryam@example.com>";
  await focus("textarea");
  await contents.insertText(original);
  await contents.insertText(append);
  await run("field.select()");
  await contents.insertText("bob@example.org, lea@example.net");
  await contents.insertText(append);
  await undo();
  await undo();
  await undo();
  assert.equal(await run("field.value"), original);
  assert.deepEqual(await run("[field.selectionStart, field.selectionEnd]"), [
    original.length,
    original.length,
  ]);
  await redo();
  assert.equal((await draft()).to.length, 3);
  await undo();
  await contents.insertText(", sam@example.org");
  await run("window.approve()");
  assert.deepEqual(await run("window.committed.to"), [
    "original@example.org",
    "lee@example.net",
    "sam@example.org",
  ]);
  await win.loadFile(page);

  await focus("textarea");
  await run("field.setSelectionRange(field.value.length,field.value.length)");
  await contents.insertText(", مريم <maryam@example.com>");
  assert.deepEqual((await draft()).to, ["original@example.org", "maryam@example.com"]);
  await undo();
  assert.deepEqual((await draft()).to, ["original@example.org"]);
  await redo();
  assert.deepEqual((await draft()).to, ["original@example.org", "maryam@example.com"]);
  await undo();

  await focus('textarea[aria-label="connectors.approval.email.ccLabel"]');
  await contents.insertText("aviv@דוגמה.ישראל; 123@example.com;");
  assert.match(await run("field.value"), /ישראל\n/);
  await undo();
  assert.deepEqual((await draft()).cc, ["friend@example.net"]);
  await redo();
  assert.deepEqual((await draft()).cc, ["aviv@דוגמה.ישראל", "123@example.com"]);
  await undo();

  await focus("[data-approval-field=subject]");
  // A paste is cleaned as it lands, so the field shows what Send sends.
  clipboard.writeText("Co\u00adoperation\u2028meeting");
  contents.paste();
  await run(
    "new Promise((resolve) => (function wait() { field.value === 'Recap' ? setTimeout(wait, 10) : resolve(); })())"
  );
  assert.equal((await draft()).subject, "Cooperation meeting");
  assert.equal(await run("field.value"), "Cooperation meeting");
  await undo();
  assert.equal((await draft()).subject, "Recap");
  await redo();
  assert.equal((await draft()).subject, "Cooperation meeting");

  await focus("[data-approval-field=body]");
  const day = await run("field.value.indexOf('3')");
  await run(`field.setSelectionRange(${day},${day + 1}); document.execCommand('delete')`);
  assert.equal(await run("field.selectionStart"), day);
  await contents.insertText("4");
  assert.equal((await draft()).body, "التاريخ 4\u200f/12\u200f/2026");

  await run("window.approve()");
  const committed = await run("window.committed");
  const message = decodeMessage(buildRawMessage({ from: "me@example.org", ...committed }).raw);
  assert.equal(header(message, "To"), "To: original@example.org");
  assert.equal(header(message, "Cc"), "Cc: friend@example.net");
  assert.equal(header(message, "Subject"), "Subject: Cooperation meeting");
  assert.equal(message.body, "التاريخ 4\u200f/12\u200f/2026");
}

app
  .whenReady()
  .then(check)
  .then(
    () => {
      console.log("Approval edit history, caret and Gmail payload passed");
      app.quit();
    },
    (error) => {
      console.error(error);
      app.exit(1);
    }
  );
