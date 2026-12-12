const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { installInteractiveDom, findElement } = require("../lib/interactiveDom");

const FIELDS = {
  to: ["josh@acme.test", "dana@acme.test"],
  cc: [],
  subject: "Q3 numbers",
  body: "Line one\nLine two",
};

async function loadFields(t) {
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-email-fields-test-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `export const useTranslation = () => ({
        t: (key, values) => values ? key + JSON.stringify(values) : key,
      });`,
    },
  });
  return vite.ssrLoadModule("/components/chat/EmailApprovalFields.tsx");
}

// React's change event reads the new value from the element, then an input event.
function type(element, value) {
  element.value = value;
  element.dispatchEvent({
    type: "input",
    bubbles: true,
    defaultPrevented: false,
    cancelBubble: false,
    preventDefault() {},
    stopPropagation() {
      this.cancelBubble = true;
    },
  });
}

// No i18next instance is initialized, so labels render as their keys.
const field = (root, labelKey) =>
  findElement(
    root,
    (element) => element.getAttribute?.("aria-label") === `connectors.approval.email.${labelKey}`
  );

const VIEW = { editing: false, showCc: true, accountLabel: "you@example.test", onChange() {} };

test("outside edit mode the fields are shown, Cc only when it has addresses, and who it's from", async (t) => {
  installBrowserGlobals(t);
  const { EmailApprovalFields } = await loadFields(t);
  const render = (fields) =>
    renderToStaticMarkup(React.createElement(EmailApprovalFields, { ...VIEW, fields }));

  const markup = render(FIELDS);
  assert.match(
    markup,
    /<bdi dir="ltr">josh@acme\.test<\/bdi>, <bdi dir="ltr">dana@acme\.test<\/bdi>/
  );
  assert.match(markup, /whitespace-pre-wrap[^>]*>Q3 numbers/);
  assert.match(
    markup,
    /connectors\.approval\.email\.fromLabel<\/span><span[^>]*>you@example\.test</
  );
  assert.doesNotMatch(markup, /Line one/, "the card shows the body itself");
  assert.doesNotMatch(markup, /connectors\.approval\.email\.ccLabel/);
  assert.doesNotMatch(markup, /<input|<textarea/);
  assert.match(render({ ...FIELDS, cc: ["sam@acme.test"] }), /sam@acme\.test/);
});

test("outside edit mode a non-ASCII domain also shows its punycode form", async (t) => {
  installBrowserGlobals(t);
  const { EmailApprovalFields } = await loadFields(t);
  const markup = renderToStaticMarkup(
    React.createElement(EmailApprovalFields, {
      ...VIEW,
      fields: { ...FIELDS, to: ["a@müller.de"], cc: ["b@müller.de"] },
    })
  );
  // recipientLabel's punycode annotation, same form the approval card's
  // destinationLabel uses, so a single-script look-alike domain can't pass
  // as the real one on the card either.
  assert.match(markup, /a@müller\.de \(xn--mller-kva\.de\)/);
  assert.match(markup, /b@müller\.de \(xn--mller-kva\.de\)/);
});

test("in edit mode To and Cc show the raw address, not its punycode form", async (t) => {
  const { container } = await mountEditor(t, { ...FIELDS, to: ["a@müller.de"], cc: [] });
  assert.equal(field(container, "toLabel").defaultValue, "a@müller.de");
});

test("pending bare IDN recipients disclose punycode in To and Cc while edits stay raw", async (t) => {
  const { container, patches } = await mountEditor(t, {
    ...FIELDS,
    to: ["a@аррӏе.com"],
    cc: ["b@müller.de"],
  });
  assert.equal(field(container, "toLabel").defaultValue, "a@аррӏе.com");
  assert.equal(field(container, "ccLabel").defaultValue, "b@müller.de");
  assert.match(container.textContent, /xn--80ak6aa92e\.com/);
  assert.match(container.textContent, /xn--mller-kva\.de/);

  await React.act(async () => type(field(container, "toLabel"), "a@müller.de"));
  assert.deepEqual(patches.at(-1), { to: ["a@müller.de"] });
  assert.doesNotMatch(container.textContent, /xn--80ak6aa92e\.com/);
  assert.match(container.textContent, /xn--mller-kva\.de/);
  await React.act(async () => type(field(container, "ccLabel"), "b@example.test"));
  assert.deepEqual(patches.at(-1), { cc: ["b@example.test"] });
  await React.act(async () => type(field(container, "toLabel"), "a@example.test"));
  assert.doesNotMatch(container.textContent, /xn--/);
});

async function mountEditor(t, initial = FIELDS, { showCc = true } = {}) {
  let root = null;
  // Registered before installBrowserGlobals's cleanup, which removes window.
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  installBrowserGlobals(t);
  const container = installInteractiveDom(t);
  const { EmailApprovalFields } = await loadFields(t);
  const patches = [];
  function Harness() {
    const [fields, setFields] = React.useState(initial);
    return React.createElement(EmailApprovalFields, {
      fields,
      editing: true,
      showCc,
      accountLabel: "you@example.test",
      onChange: (patch) => {
        patches.push(patch);
        setFields((current) => ({ ...current, ...patch }));
      },
    });
  }
  const { createRoot } = require("react-dom/client");
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(Harness)));
  return { container, patches };
}

test("typing in To reports the parsed list and keeps the comma the user just typed", async (t) => {
  const { container, patches } = await mountEditor(t);
  const to = field(container, "toLabel");
  assert.equal(to.defaultValue, "josh@acme.test, dana@acme.test");

  await React.act(async () => type(to, "josh@acme.test,"));
  assert.deepEqual(patches.at(-1), { to: ["josh@acme.test"] });
  assert.equal(field(container, "toLabel").value, "josh@acme.test,");

  // A pasted "Name <address>" reaches the draft as the address Send uses,
  // while the input keeps what the user pasted.
  await React.act(async () => type(field(container, "ccLabel"), "sam@acme.test, Sam <s@x.test>"));
  assert.deepEqual(patches.at(-1), { cc: ["sam@acme.test", "s@x.test"] });
  assert.equal(field(container, "ccLabel").value, "sam@acme.test, Sam <s@x.test>");
});

test("RTL recipients stay in separate bidi paragraphs in both editable address lists", async (t) => {
  const idn = "aviv@דוגמה.ישראל";
  const number = "123@example.com";
  const { container, patches } = await mountEditor(t, {
    ...FIELDS,
    to: [idn, number],
  });
  const to = field(container, "toLabel");
  assert.equal(to.tagName, "TEXTAREA");
  assert.equal(to.getAttribute("dir"), "ltr");
  assert.equal(to.defaultValue, `${idn}\n${number}`);
  const resolved = findElement(
    container,
    (element) => element.tagName === "BDI" && element.textContent === number
  );
  assert.equal(resolved.getAttribute("dir"), "ltr");

  const cc = field(container, "ccLabel");
  cc.value = "";
  cc.selectionStart = cc.selectionEnd = 0;
  cc.ownerDocument.execCommand = (command, _, text) => {
    assert.equal(command, "insertText");
    type(cc, text);
    return true;
  };
  const paste = {
    type: "beforeinput",
    inputType: "insertFromPaste",
    cancelable: true,
    data: `${idn}،${number};`,
    preventDefault() {
      this.defaultPrevented = true;
    },
  };
  await React.act(async () => cc.dispatchEvent(paste));
  assert.equal(paste.defaultPrevented, true);
  assert.equal(cc.value, `${idn}\n${number}\n`);
  assert.deepEqual(patches.at(-1), { cc: [idn, number] });

  await React.act(async () => type(cc, cc.value + "Smith, Dana <dana@example.com>"));
  assert.deepEqual(patches.at(-1), { cc: [idn, number, "dana@example.com"] });
});

test("a line break in Subject becomes a space in what Send sends", async (t) => {
  const { container, patches } = await mountEditor(t);

  await React.act(async () =>
    type(field(container, "subjectLabel"), "Q3\r\nBcc: evil@attacker.test")
  );
  assert.deepEqual(patches.at(-1), { subject: "Q3 Bcc: evil@attacker.test" });
});

test("typed characters that draw nothing are dropped from what Send sends, and the field keeps its text", async (t) => {
  const { container, patches } = await mountEditor(t);
  const subject = field(container, "subjectLabel");

  await React.act(async () => type(subject, "Hello\u200b team\u00ad\u2060"));
  assert.deepEqual(patches.at(-1), { subject: "Hello team" });
  assert.equal(subject.value, "Hello\u200b team\u00ad\u2060");
});

test("pasted text is cleaned as it is pasted, so the field shows what Send sends", async (t) => {
  const { container, patches } = await mountEditor(t);
  const subject = field(container, "subjectLabel");
  // Like Chromium: insertText replaces the selection.
  subject.ownerDocument.execCommand = (command, _, text) => {
    assert.equal(command, "insertText");
    const { value, selectionStart, selectionEnd } = subject;
    type(subject, value.slice(0, selectionStart) + text + value.slice(selectionEnd));
    return true;
  };
  const paste = (text) => ({
    type: "paste",
    bubbles: true,
    cancelBubble: false,
    clipboardData: { getData: (format) => (format === "text/plain" ? text : "") },
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this.cancelBubble = true;
    },
  });

  subject.selectionStart = 0;
  subject.selectionEnd = subject.value.length;
  const hidden = paste("abc\u202edef\r\nBcc: x");
  await React.act(async () => subject.dispatchEvent(hidden));
  assert.equal(hidden.defaultPrevented, true);
  assert.equal(subject.value, "abcdef Bcc: x");
  assert.deepEqual(patches.at(-1), { subject: "abcdef Bcc: x" });

  // A mark is judged beside the text it lands next to: a Hebrew date keeps its
  // right-to-left mark, though the pasted piece alone would lose it.
  await React.act(async () => type(subject, "\u05EA\u05D0\u05E8\u05D9\u05DA 12"));
  subject.selectionStart = subject.selectionEnd = subject.value.length;
  const date = paste("\u200f/05\u200b");
  await React.act(async () => subject.dispatchEvent(date));
  assert.equal(date.defaultPrevented, true);
  assert.equal(subject.value, "\u05EA\u05D0\u05E8\u05D9\u05DA 12\u200f/05");

  // Clean text keeps the browser's own paste.
  subject.selectionStart = 0;
  subject.selectionEnd = subject.value.length;
  const clean = paste("Q3 plan");
  await React.act(async () => subject.dispatchEvent(clean));
  assert.equal(clean.defaultPrevented, undefined);
});

test("Cc stays out of the way unless the email has one", async (t) => {
  const { container } = await mountEditor(t, FIELDS, { showCc: false });
  assert.ok(field(container, "toLabel"));
  assert.equal(field(container, "ccLabel"), null);
});

test("dragged text is cleaned in place, blur reconciles raw edits, and empty pastes avoid insertText", async (t) => {
  const { container, patches } = await mountEditor(t);
  const subject = field(container, "subjectLabel");
  const commands = [];
  const selections = [];
  subject.setSelectionRange = (start, end, direction) => {
    subject.selectionStart = start;
    subject.selectionEnd = end;
    subject.selectionDirection = direction ?? "none";
    selections.push([start, end, direction]);
  };
  let commandResult = true;
  subject.ownerDocument.execCommand = (command, _, text) => {
    commands.push([command, text]);
    if (!commandResult) return false;
    const { value, selectionStart, selectionEnd } = subject;
    const inserted = command === "delete" ? "" : text;
    type(subject, value.slice(0, selectionStart) + inserted + value.slice(selectionEnd));
    subject.selectionStart = subject.selectionEnd = selectionStart + inserted.length;
    return true;
  };

  // Drag-and-drop via beforeinput(insertFromDrop) cleans hidden characters
  // from both event.data and event.dataTransfer.
  subject.selectionStart = 0;
  subject.selectionEnd = subject.value.length;
  const dropData = {
    type: "beforeinput",
    inputType: "insertFromDrop",
    cancelable: true,
    data: "Plan\u200B\r\nnow",
    preventDefault() {
      this.defaultPrevented = true;
    },
  };
  await React.act(async () => subject.dispatchEvent(dropData));
  assert.equal(dropData.defaultPrevented, true);
  assert.equal(subject.value, "Plan now");
  assert.deepEqual(patches.at(-1), { subject: "Plan now" });

  subject.selectionStart = subject.selectionEnd = subject.value.length;
  const dropTransfer = {
    type: "beforeinput",
    inputType: "insertFromDrop",
    cancelable: true,
    data: null,
    dataTransfer: { getData: (format) => (format === "text/plain" ? "!\u2060" : "") },
    preventDefault() {
      this.defaultPrevented = true;
    },
  };
  await React.act(async () => subject.dispatchEvent(dropTransfer));
  assert.equal(dropTransfer.defaultPrevented, true);
  assert.equal(subject.value, "Plan now!");

  const cleanDrop = {
    type: "beforeinput",
    inputType: "insertFromDrop",
    cancelable: true,
    data: " ok",
    preventDefault() {
      this.defaultPrevented = true;
    },
  };
  await React.act(async () => subject.dispatchEvent(cleanDrop));
  assert.equal(cleanDrop.defaultPrevented, undefined);

  // Empty-after-cleaning paste on a collapsed selection prevents default
  // without calling execCommand.
  commands.length = 0;
  subject.selectionStart = subject.selectionEnd = subject.value.length;
  const collapsedEmpty = {
    type: "paste",
    bubbles: true,
    cancelBubble: false,
    clipboardData: { getData: (format) => (format === "text/plain" ? "\u200B" : "") },
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this.cancelBubble = true;
    },
  };
  await React.act(async () => subject.dispatchEvent(collapsedEmpty));
  assert.equal(collapsedEmpty.defaultPrevented, true);
  assert.deepEqual(commands, []);

  // On a non-collapsed selection, empty-after-cleaning paste uses delete.
  subject.selectionStart = 4;
  subject.selectionEnd = subject.value.length;
  const rangedEmpty = {
    type: "paste",
    bubbles: true,
    cancelBubble: false,
    clipboardData: { getData: (format) => (format === "text/plain" ? "\u200B" : "") },
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this.cancelBubble = true;
    },
  };
  await React.act(async () => subject.dispatchEvent(rangedEmpty));
  assert.equal(rangedEmpty.defaultPrevented, true);
  assert.deepEqual(commands, [["delete", undefined]]);
  assert.equal(subject.value, "Plan");

  // Failed execCommand restores selectionStart, selectionEnd and direction.
  commandResult = false;
  selections.length = 0;
  subject.selectionStart = 1;
  subject.selectionEnd = 3;
  subject.selectionDirection = "backward";
  const failedPaste = {
    type: "paste",
    bubbles: true,
    cancelBubble: false,
    clipboardData: { getData: (format) => (format === "text/plain" ? "x\u200B" : "") },
    preventDefault() {
      this.defaultPrevented = true;
    },
    stopPropagation() {
      this.cancelBubble = true;
    },
  };
  await React.act(async () => subject.dispatchEvent(failedPaste));
  assert.equal(failedPaste.defaultPrevented, undefined);
  assert.deepEqual(selections.at(-1), [1, 3, "backward"]);

  // Blur clears any raw local edit buffer so the field shows what Send sends.
  await React.act(async () => type(subject, "Hello\u200B team"));
  assert.equal(subject.value, "Hello\u200B team");
  await React.act(async () =>
    subject.dispatchEvent({
      type: "focusout",
      bubbles: true,
      cancelBubble: false,
      preventDefault() {},
      stopPropagation() {
        this.cancelBubble = true;
      },
    })
  );
  assert.equal(subject.value, "Hello team");
});

test("blocked mixed-direction or invalid addresses are never listed under Sends to", async (t) => {
  const { container } = await mountEditor(t, { ...FIELDS, to: ["josh@acme.test"], cc: [] });
  const to = field(container, "toLabel");
  const sendsToParagraph = () =>
    findElement(
      container,
      (element) =>
        element.tagName === "P" && element.textContent.includes("connectors.approval.email.sendsTo")
    );

  // Only a mixed-direction address: no "Sends to" row at all.
  await React.act(async () => type(to, "\u05D3\u05E0\u05D9@example.com"));
  assert.equal(sendsToParagraph(), null);

  // Only an invalid address inside angle brackets: no "Sends to" row.
  await React.act(async () => type(to, "Josh <not-an-email>"));
  assert.equal(sendsToParagraph(), null);

  // Mixed with a valid address: "Sends to" lists only the sendable one.
  await React.act(async () => type(to, "josh@acme.test, \u05D3\u05E0\u05D9@example.com"));
  const resolved = sendsToParagraph();
  assert.ok(resolved);
  assert.match(resolved.textContent, /josh@acme\.test/);
  assert.doesNotMatch(resolved.textContent, /\u05D3\u05E0\u05D9@example\.com/);
});
