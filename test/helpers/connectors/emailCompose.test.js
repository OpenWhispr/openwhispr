const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../../src/helpers/connectors/emailCompose.js");

const TRICKY = {
  to: ["gabe+lunch@example.com", "dana@example.org"],
  cc: ["o'neil@example.com"],
  subject: "Lunch 🍜 & plans #1 — 50% off?",
  body: "Hi Gabe,\n\nمرحبا — a+b=c & 100% sure? #yes\nSee you!",
};

test("web targets round-trip every field exactly", async () => {
  const { buildComposeRequest } = await load();
  const expected = {
    gmail: { host: "mail.google.com", subjectKey: "su" },
    outlookWork: { host: "outlook.office.com", subjectKey: "subject" },
    outlookPersonal: { host: "outlook.live.com", subjectKey: "subject" },
  };
  for (const [target, { host, subjectKey }] of Object.entries(expected)) {
    const { url, clipboardText } = buildComposeRequest({ target, ...TRICKY });
    const parsed = new URL(url);
    assert.equal(parsed.host, host, target);
    assert.equal(parsed.searchParams.get("to"), TRICKY.to.join(","), target);
    assert.equal(parsed.searchParams.get("cc"), TRICKY.cc.join(","), target);
    assert.equal(parsed.searchParams.get(subjectKey), TRICKY.subject, target);
    assert.equal(parsed.searchParams.get("body"), TRICKY.body, target);
    assert.equal(clipboardText, null, target);
  }
});

test("mailto keeps addresses readable and uses CRLF line breaks", async () => {
  const { buildComposeRequest } = await load();
  const { url } = buildComposeRequest({ target: "mailto", ...TRICKY });
  const parsed = new URL(url);
  assert.equal(parsed.protocol, "mailto:");
  assert.equal(decodeURIComponent(parsed.pathname), TRICKY.to.join(","));
  assert.equal(parsed.searchParams.get("subject"), TRICKY.subject);
  assert.equal(parsed.searchParams.get("body"), TRICKY.body.replace(/\n/g, "\r\n"));
  assert.match(url, /^mailto:gabe%2Blunch@example\.com,dana@example\.org\?/);
});

test("mailto turns every kind of line break into CRLF and keeps the subject on one line", async () => {
  const { buildComposeRequest } = await load();
  const { url } = buildComposeRequest({
    target: "mailto",
    to: ["a@example.com"],
    subject: "Hi\r\nBcc: evil@example.com",
    body: "one\rtwo\nthree\r\nfour",
  });
  const parsed = new URL(url);
  assert.equal(parsed.searchParams.get("subject"), "Hi Bcc: evil@example.com");
  assert.equal(parsed.searchParams.get("body"), "one\r\ntwo\r\nthree\r\nfour");
});

test("text the compose window would show as nothing is left out of the link and the clipboard", async () => {
  const { buildComposeRequest, COMPOSE_TARGETS } = await load();
  // "cc boss@evil.test" in tag characters, which show as nothing.
  const hidden = [..."cc boss@evil.test"]
    .map((char) => String.fromCodePoint(0xe0000 + char.codePointAt(0)))
    .join("");
  for (const target of COMPOSE_TARGETS) {
    const { url } = buildComposeRequest({
      target,
      to: ["a@example.com"],
      subject: `Lunch\u{200B}${hidden}`,
      body: `See you!${hidden}\u{2060}`,
    });
    const params = new URL(url).searchParams;
    assert.equal(params.get(target === "gmail" ? "su" : "subject"), "Lunch", target);
    assert.equal(params.get("body"), "See you!", target);
  }
  const long = buildComposeRequest({
    target: "outlookWork",
    to: ["a@example.com"],
    body: `${"x".repeat(3000)}${hidden}`,
  });
  assert.equal(long.clipboardText, "x".repeat(3000));
});

test("empty fields are left out of the URL", async () => {
  const { buildComposeRequest } = await load();
  const { url } = buildComposeRequest({ target: "outlookWork", to: ["a@example.com"] });
  assert.equal(url, "https://outlook.office.com/mail/deeplink/compose?to=a@example.com");
});

test("a body that would push the URL past the limit moves to the clipboard", async () => {
  const { buildComposeRequest } = await load();
  const body = "é".repeat(400);
  const { url, clipboardText, bodyCopied } = buildComposeRequest({
    target: "gmail",
    to: ["a@example.com"],
    subject: "Notes",
    body,
  });
  assert.equal(clipboardText, body);
  assert.equal(bodyCopied, true);
  assert.equal(new URL(url).searchParams.get("body"), null);
  assert.equal(new URL(url).searchParams.get("su"), "Notes");
  assert.ok(url.length <= 2000);
});

test("a body that fits stays in the URL", async () => {
  const { buildComposeRequest } = await load();
  const body = "x".repeat(1500);
  const { url, clipboardText } = buildComposeRequest({
    target: "mailto",
    to: ["a@example.com"],
    body,
  });
  assert.equal(clipboardText, null);
  assert.equal(new URL(url).searchParams.get("body"), body);
});

test("a subject too long for any link moves to the clipboard, even with no body", async () => {
  const { buildComposeRequest } = await load();
  const subject = "Quarterly planning ".repeat(120).trim();
  for (const body of ["", "See the agenda below."]) {
    const result = buildComposeRequest({
      target: "outlookWork",
      to: ["a@example.com"],
      subject,
      body,
    });
    assert.equal(result.ok, true);
    assert.equal(result.subjectCopied, true);
    assert.equal(result.clipboardText, body ? `${subject}\n\n${body}` : subject);
    assert.equal(result.bodyCopied, Boolean(body));
    assert.equal(new URL(result.url).searchParams.get("subject"), null);
    assert.ok(result.url.length <= 2000);
  }
});

test("recipients too long for any link are refused instead of opening a broken link", async () => {
  const { buildComposeRequest } = await load();
  const to = Array.from({ length: 120 }, (_, i) => `teammate.number.${i}@example.com`);
  assert.deepEqual(buildComposeRequest({ target: "mailto", to, subject: "Hi", body: "Hello" }), {
    ok: false,
    reason: "too_long",
  });
});

test("no returned link ever exceeds the limit", async () => {
  const { buildComposeRequest, COMPOSE_TARGETS, maxComposeUrlLength } = await load();
  for (const platform of ["darwin", "linux", "win32"]) {
    for (const target of COMPOSE_TARGETS) {
      const limit = maxComposeUrlLength(target, platform);
      for (const recipients of [1, 10, 40, 80]) {
        for (const subjectLength of [0, 50, 900, 2500]) {
          for (const bodyLength of [0, 300, 1900, 5000]) {
            const result = buildComposeRequest({
              target,
              to: Array.from({ length: recipients }, (_, i) => `person${i}@example.com`),
              subject: "ü".repeat(subjectLength),
              body: "é ".repeat(bodyLength),
              platform,
            });
            if (result.ok) {
              assert.ok(
                result.url.length <= limit,
                `${platform} ${target} ${recipients}/${subjectLength}/${bodyLength}: ${result.url.length}`
              );
            }
          }
        }
      }
    }
  }
});

test("Gmail on macOS and Linux keeps a longer non-ASCII body in the link", async () => {
  const { buildComposeRequest, maxComposeUrlLength } = await load();
  // ~500 Cyrillic characters encode to ~5,000 URL characters.
  const body = "Привет, это письмо. ".repeat(25);
  const request = (target, platform) =>
    buildComposeRequest({ target, to: ["a@example.com"], subject: "Notes", body, platform });

  for (const platform of ["darwin", "linux"]) {
    const { url, clipboardText } = request("gmail", platform);
    assert.equal(clipboardText, null, platform);
    assert.equal(new URL(url).searchParams.get("body"), body, platform);
    assert.ok(url.length <= maxComposeUrlLength("gmail", platform));
  }
  // Windows caps every opened URL near 2,081; the other targets are unmeasured.
  assert.equal(request("gmail", "win32").clipboardText, body);
  assert.equal(request("outlookWork", "darwin").clipboardText, body);
  assert.equal(request("mailto", "linux").clipboardText, body);
  assert.equal(maxComposeUrlLength("gmail", undefined), 2000);
});

test("email address validation", async () => {
  const { isValidEmailAddress } = await load();
  for (const good of [
    "a@example.com",
    "gabe+lunch@example.co.uk",
    "o'neil@example.com",
    "josé@münchen.de",
    "a@xn--80ak6aa92e.com",
    "info@пример.рф",
    "a@παράδειγμα.gr",
    "first.last@sub-domain.example.org",
    // Scripts that spell words with combining marks after a label's first letter.
    "a@उदाहरण.भारत",
    "उपयोगकर्ता@उदाहरण.कॉम",
    "a@ตัวอย่าง.ไทย",
    "a@مِثال.com",
    "a@উদাহরণ.বাংলা",
    "a@இந்தியா.இந்தியா",
    "jo\u0308rg@mu\u0308ller.de",
    "山田@例え.jp",
    "用户@例子.广告",
    "사용자@예시.한국",
    "משתמש@דוגמה.ישראל",
    "a@ምሳሌ.et",
    "a@straße.de",
    "a@2гис.рф",
    "a@xn--p1b6ci4b4b3a.xn--h2brj9c",
  ]) {
    assert.equal(isValidEmailAddress(good), true, good);
  }
  for (const bad of [
    "Gabe",
    "gabe@",
    "@example.com",
    "a@b",
    "a b@example.com",
    "a@example.com,b@example.com",
    // Not a dot-atom local part.
    "a..b@example.com",
    ".a@example.com",
    "a.@example.com",
    "a\\@b.example.com",
    // RFC 5321 caps a local part at 64 octets.
    `${"a".repeat(65)}@example.com`,
    `${"山".repeat(22)}@example.com`,
    // Would decode as an encoded word in the To header.
    "=?utf-8?q?ceo?=@evil.test",
    "",
    null,
  ]) {
    assert.equal(isValidEmailAddress(bad), false, String(bad));
  }
  assert.equal(isValidEmailAddress(`${"a".repeat(64)}@example.com`), true);
  assert.equal(isValidEmailAddress(`${"山".repeat(21)}@example.com`), true, "63 UTF-8 bytes");
});

test("addresses that could disguise the recipient or carry URL junk are refused", async () => {
  const { isValidEmailAddress } = await load();
  for (const bad of [
    "‮moc.proc@evil.io", // right-to-left override: displays as oi.live@corp.com
    "alice@corp.com​.evil.io", // zero-width space
    "alice‍@corp.com", // zero-width joiner
    "alice\u0000@corp.com",
    "alice\u0007@corp.com",
    "a@b.com?subject=x",
    "a@b.com#frag",
    "a@b.com&",
    "a@b..com",
    "a@b.com/../x",
    "a@-corp.com",
    "alice@corp\u3164.com", // Hangul filler: a letter that renders as nothing
    "alice@corp.com\u3164",
    "alice\u034F@corp.com", // combining grapheme joiner
    "alice@corp\u2060.com", // word joiner
    "alice@c\u043Erp.com", // Cyrillic о inside a Latin label
    "alice@\u03B1pple.com", // Greek α inside a Latin label
    "alice@\u0585rp.com", // Armenian օ inside a Latin label
    "a@я\u043D\u0434екс-mail.ru",
    "alice\uD800@corp.com", // lone surrogate
    "alice@corp\u200C.com", // zero-width non-joiner
    "a\uFE0Fb@corp.com", // variation selector
    "a\u00ADb@corp.com", // soft hyphen
    "a\uFFFCb@corp.com", // object replacement character
    "a@corp\uFFFC.com",
    "a@example.123", // no domain has an all-numeric top level
    "a@0x7f.01", // the URL parser reads it as 127.0.0.1
    "a@0x7f.0x1",
    "a@127.0.0.1",
  ]) {
    assert.equal(isValidEmailAddress(bad), false, JSON.stringify(bad));
  }
});

// Written with escapes: an editor would reorder these lines as the card does.
test("a right-to-left local part needs an address that is right-to-left throughout", async () => {
  const { isValidEmailAddress } = await load();
  for (const good of [
    "\u05DE\u05E9\u05EA\u05DE\u05E9@\u05D3\u05D5\u05D2\u05DE\u05D4.\u05D9\u05E9\u05E8\u05D0\u05DC",
    "\u05D3\u05E0\u05D9.\u05DB\u05D4\u05DF+1@\u05D3\u05D5\u05D2\u05DE\u05D4.\u05E7\u05D5\u05DD",
    "\u0645\u0650\u062B\u0627\u0644_\u0661@\u0628\u0631\u064A\u062F.\u0645\u062B\u0627\u0644.\u0645\u0635\u0631",
    // Trailing combining marks (Arabic harakat, Hebrew niqqud) attach to the final RTL letter.
    "\u0645\u0650\u062B\u0627\u0644@\u0628\u0631\u064A\u062F.\u0645\u0650\u0635\u0652\u0631\u0650",
    "\u05D3\u05BC\u05B8\u05E0\u05B4\u05D9@\u05D3\u05BC\u05D5\u05BC\u05D2\u05B0\u05DE\u05B8\u05D4.\u05D9\u05B4\u05E9\u05C2\u05B0\u05E8\u05B8\u05D0\u05B5\u05DC\u05B4",
    // Digits and punctuation inside, between right-to-left letters.
    "\u05D3\u05E0\u05D9-12.\u05DB\u05D4\u05DF@\u05D3\u05D5\u05D2\u05DE\u05D4-2.\u05D9\u05E9\u05E8\u05D0\u05DC",
    // A left-to-right local part stays valid on a right-to-left label.
    "josh.1@\u05D3\u05D5\u05D2\u05DE\u05D4.com",
  ]) {
    assert.equal(isValidEmailAddress(good), true, JSON.stringify(good));
  }
  for (const bad of [
    // The run that starts before the "@" takes the number after it: shown as
    // josh1@\u05F3acme.com while the message goes to 1acme.com.
    "josh\u05F3@1acme.com", // Hebrew geresh
    "josh\u0640@1acme.com", // Arabic tatweel
    "hr\u0627@365inkedin.com", // Arabic alef
    "josh\uFE76@1acme.com", // Arabic fatha, isolated form
    "josh\u{10800}@1acme.com", // Cypriot syllable
    "jo\u05F31.2@3acme.com",
    "\u05F3@1acme.com",
    "josh\u05F3@1a\u05B0cme.com", // a Hebrew point in the domain doesn't make it right-to-left
    "josh\u05F3@1acme.\u05E7\u05D5\u05DD",
    // dir="auto" reads these from the right: billing.team@\u05F3acme.com\u05F3
    "\u05F3acme.com\u05F3@billing.team",
    "\u05F3acme.com\u05F3@\u05D0.billing.team",
    // The two right-to-left words swap sides of the "@": shown as
    // \u05D0\u05D1@\u05D2\u05D3.com.
    "\u05D2\u05D3@\u05D0\u05D1.com",
    "\u05E9\u05DC\u05D5\u05DD@example.com",
    "\u05E9\u05DC\u05D5\u05DD@xn--4dbrk0ce.xn--9dbq2a",
    // A digit or punctuation mark at either end of a right-to-left address
    // sits at the edge of a left-to-right row and reads as part of the other
    // end: these two look the same, and so would the genuine address with a
    // stray 1.
    "1\u05D3\u05E0\u05D9@\u05D3\u05D5\u05D2\u05DE\u05D4.\u05D9\u05E9\u05E8\u05D0\u05DC",
    "\u05D3\u05E0\u05D9@\u05D3\u05D5\u05D2\u05DE\u05D4.\u05D9\u05E9\u05E8\u05D0\u05DC1",
    "\u05D3\u05E0\u05D9@\u05D3\u05D5\u05D2\u05DE\u05D4.\u05D9\u05E9\u05E8\u05D0\u05DC1\u05B0",
    "12-\u05D3\u05E0\u05D9@\u05D3\u05D5\u05D2\u05DE\u05D4.\u05D9\u05E9\u05E8\u05D0\u05DC",
    "!\u05D3\u05E0\u05D9@\u05D3\u05D5\u05D2\u05DE\u05D4.\u05D9\u05E9\u05E8\u05D0\u05DC",
    "\u05D3\u05E0\u05D9_@\u05D3\u05D5\u05D2\u05DE\u05D4.\u05D9\u05E9\u05E8\u05D0\u05DC1",
    // An ornate parenthesis is in the Arabic block but isn't a letter.
    "\uFD3E\u05D3\u05E0\u05D9@\u05D3\u05D5\u05D2\u05DE\u05D4.\u05D9\u05E9\u05E8\u05D0\u05DC",
    "\u0661\u0645\u062B\u0627\u0644@\u0628\u0631\u064A\u062F.\u0645\u0635\u0631", // an Arabic digit first
  ]) {
    assert.equal(isValidEmailAddress(bad), false, JSON.stringify(bad));
  }
});

test("a display-name form keeps only the address inside the brackets", async () => {
  const { bareEmailAddress } = await load();
  assert.equal(bareEmailAddress("Josh Lee <josh@example.com>"), "josh@example.com");
  assert.equal(bareEmailAddress(' "Lee, Josh" < josh@example.com > '), "josh@example.com");
  assert.equal(bareEmailAddress("  josh@example.com "), "josh@example.com");
  // Anything else is left for the validator to refuse.
  assert.equal(
    bareEmailAddress("Josh <josh@example.com> <evil@example.com>"),
    "Josh <josh@example.com> <evil@example.com>"
  );
  assert.equal(bareEmailAddress("Josh"), "Josh");
  // A decomposed umlaut becomes the same address as the composed one.
  assert.equal(bareEmailAddress("jo\u0308rg@mu\u0308ller.de"), "jörg@müller.de");
});

test("a recipient with a non-ASCII domain is labelled with the ASCII form it routes to", async () => {
  const { recipientLabel } = await load();
  assert.equal(recipientLabel("josh@example.com"), "josh@example.com");
  assert.equal(recipientLabel("jörg@example.com"), "jörg@example.com");
  // A whole-script look-alike of apple.com.
  assert.equal(recipientLabel("a@аррӏе.com"), "a@аррӏе.com (xn--80ak6aa92e.com)");
  assert.equal(recipientLabel("a@müller.de"), "a@müller.de (xn--mller-kva.de)");
  assert.equal(recipientLabel("a@ｅｘａｍｐｌｅ.com"), "a@ｅｘａｍｐｌｅ.com (example.com)");
  assert.equal(recipientLabel("a@उदाहरण.भारत"), "a@उदाहरण.भारत (xn--p1b6ci4b4b3a.xn--h2brj9c)");
});

test("half an emoji in the subject or body can't break the link", async () => {
  const { buildComposeRequest } = await load();
  for (const target of ["gmail", "mailto"]) {
    const { url } = buildComposeRequest({
      target,
      to: ["a@example.com"],
      subject: "Hi \uD83D",
      body: "\uDC00 done",
      platform: "darwin",
    });
    const params = new URL(url).searchParams;
    assert.equal(params.get(target === "gmail" ? "su" : "subject"), "Hi \uFFFD");
    assert.equal(params.get("body").replace(/\r/g, ""), "\uFFFD done");
  }
  // An overflowing body keeps the replacement on the clipboard too.
  const { clipboardText } = buildComposeRequest({
    target: "mailto",
    to: ["a@example.com"],
    body: `${"word ".repeat(600)}\uD83D`,
    platform: "win32",
  });
  assert.ok(clipboardText.endsWith("\uFFFD"));
});

test("an unknown target is rejected", async () => {
  const { buildComposeRequest } = await load();
  assert.throws(
    () => buildComposeRequest({ target: "yahoo", to: ["a@example.com"] }),
    /Unknown compose target/
  );
});

test("every compose target uses one subject line, including clipboard overflow", async () => {
  const { COMPOSE_TARGETS, buildComposeRequest } = await load();
  for (const target of COMPOSE_TARGETS) {
    const draft = { target, to: ["dana@example.com"], subject: "Q3\u2028numbers\r\n\u2029today" };
    const short = buildComposeRequest(draft);
    assert.equal(
      new URL(short.url).searchParams.get(target === "gmail" ? "su" : "subject"),
      "Q3 numbers today"
    );
    const tail = "x".repeat(7000);
    const long = buildComposeRequest({ ...draft, subject: draft.subject + tail, body: "A\u2028B" });
    assert.equal(long.clipboardText, "Q3 numbers today" + tail + "\n\nA\nB");
  }
});
