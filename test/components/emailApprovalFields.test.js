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

test("a line break in Subject becomes a space in the outgoing preview", async (t) => {
  const { container, patches } = await mountEditor(t);

  await React.act(async () =>
    type(field(container, "subjectLabel"), "Q3\r\nBcc: evil@attacker.test")
  );
  assert.deepEqual(patches.at(-1), { subject: "Q3 Bcc: evil@attacker.test" });
  assert.ok(container.textContent.includes("Q3 Bcc: evil@attacker.test"));
  assert.ok(container.textContent.includes("connectors.approval.sendsAs"));
  // The field is described by the preview, and its label is a live region.
  const subject = field(container, "subjectLabel");
  const previewId = subject.getAttribute("aria-describedby");
  assert.ok(previewId);
  const preview = findElement(container, (element) => element.getAttribute?.("id") === previewId);
  assert.ok(preview.textContent.includes("Q3 Bcc: evil@attacker.test"));
  const status = findElement(container, (element) => element.getAttribute?.("role") === "status");
  assert.equal(status.textContent, "connectors.approval.sendsAs");
});

test("characters that draw nothing are dropped without a preview, since the field looks the same", async (t) => {
  const { container, patches } = await mountEditor(t);
  const subject = field(container, "subjectLabel");
  const status = findElement(container, (element) => element.getAttribute?.("role") === "status");
  assert.ok(status, "the live region is mounted before anything is announced");

  await React.act(async () => type(subject, "Hello\u200b team\u00ad\u2060"));
  assert.deepEqual(patches.at(-1), { subject: "Hello team" });
  assert.equal(subject.value, "Hello\u200b team\u00ad\u2060");
  assert.equal(container.textContent.includes("connectors.approval.sendsAs"), false);
  assert.equal(subject.getAttribute("aria-describedby"), null);
  assert.equal(status.textContent, "");
});

test("a direction mark dropped from right-to-left text shows the preview, since order can change", async (t) => {
  const { container, patches } = await mountEditor(t);
  const subject = field(container, "subjectLabel");
  await React.act(async () => type(subject, "\u05E9\u05DC\u05D5\u05DD \u200eC++"));
  assert.deepEqual(patches.at(-1), { subject: "\u05E9\u05DC\u05D5\u05DD C++" });
  assert.ok(container.textContent.includes("connectors.approval.sendsAs"));
  assert.ok(subject.getAttribute("aria-describedby"));
});

test("Cc stays out of the way unless the email has one", async (t) => {
  const { container } = await mountEditor(t, FIELDS, { showCc: false });
  assert.ok(field(container, "toLabel"));
  assert.equal(field(container, "ccLabel"), null);
});

test("a dropped bidi override shows the preview in any script, since it reorders the field", async (t) => {
  const { container, patches } = await mountEditor(t);
  const subject = field(container, "subjectLabel");
  await React.act(async () => type(subject, "abc‮def"));
  assert.deepEqual(patches.at(-1), { subject: "abcdef" });
  assert.ok(container.textContent.includes("connectors.approval.sendsAs"));
  assert.ok(subject.getAttribute("aria-describedby"));

  await React.act(async () => type(subject, "Q3 ⁧plan⁩"));
  assert.deepEqual(patches.at(-1), { subject: "Q3 plan" });
  assert.ok(container.textContent.includes("connectors.approval.sendsAs"));
});

test("while nothing previews, the live region is the only element and takes no layout slot", async (t) => {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-email-fields-test-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `export const useTranslation = () => ({ t: (key) => key });`,
    },
  });
  const { EmailApprovalFields } = await vite.ssrLoadModule(
    "/components/chat/EmailApprovalFields.tsx"
  );
  const { IssueApprovalFields } = await vite.ssrLoadModule(
    "/components/chat/IssueApprovalFields.tsx"
  );
  const statuses = (markup) => markup.match(/<p[^>]*role="status"[^>]*>/g) ?? [];
  const editing = { editing: true, problem: null, problemsId: "p", onChange() {} };

  const email = renderToStaticMarkup(
    React.createElement(EmailApprovalFields, { ...VIEW, ...editing, fields: FIELDS })
  );
  assert.deepEqual(statuses(email), ['<p role="status" class="sr-only">']);
  assert.doesNotMatch(email, /my-1 min-w-0/);

  const issue = renderToStaticMarkup(
    React.createElement(IssueApprovalFields, {
      ...editing,
      verb: "issue",
      fields: { title: "Bug", body: "Steps" },
    })
  );
  assert.equal(statuses(issue).length, 2);
  // Between the title and the body sits only the out-of-flow live region.
  assert.match(issue, /<input[^>]*><p role="status" class="sr-only"><\/p><textarea/);

  // A comment has no title, so no title preview or second live region.
  const comment = renderToStaticMarkup(
    React.createElement(IssueApprovalFields, {
      ...editing,
      verb: "comment",
      fields: { title: "", body: "Thanks" },
    })
  );
  assert.equal(statuses(comment).length, 1);
  assert.match(comment, /^<div class="space-y-2"><textarea/);
});
