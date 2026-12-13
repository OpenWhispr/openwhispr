// ESM like meetingJoinUrl.js: shared with the renderer (the email_draft tool
// checks addresses) and loaded by the main-process email connector through
// require(esm).
import { RIGHT_TO_LEFT, singleLineOutgoingText, withoutHiddenCharacters } from "./outgoingText.js";

export { RIGHT_TO_LEFT };

export const COMPOSE_TARGETS = /** @type {const} */ ([
  "gmail",
  "outlookWork",
  "outlookPersonal",
  "mailto",
]);

// Windows caps every URL shell.openExternal opens at 2,081 characters, and
// the Outlook links and mailto handlers are unmeasured, so they stay at
// 2,000. Gmail on macOS and Linux takes much longer links (checked 2026-09-24:
// 6,000 characters open, even through the signed-out redirect; 12,000 is an
// HTTP 400), which matters because every non-ASCII character costs 6 to 12.
const DEFAULT_COMPOSE_URL_LENGTH = 2000;
const GMAIL_COMPOSE_URL_LENGTH = 6000;

export function maxComposeUrlLength(target, platform) {
  return target === "gmail" && (platform === "darwin" || platform === "linux")
    ? GMAIL_COMPOSE_URL_LENGTH
    : DEFAULT_COMPOSE_URL_LENGTH;
}

// Undocumented but widely used compose deep links.
const COMPOSE_BASES = {
  gmail: "https://mail.google.com/mail/?view=cm&fs=1",
  outlookWork: "https://outlook.office.com/mail/deeplink/compose",
  outlookPersonal: "https://outlook.live.com/mail/0/deeplink/compose",
};

// Combining marks may follow a label's first character: Devanagari, Thai and
// Arabic with harakat spell words with them.
const EMAIL_ADDRESS_PATTERN =
  /^[^\s@<>()[\],;:"]+@(?:[\p{L}\p{N}](?:[\p{L}\p{N}\p{M}-]*[\p{L}\p{N}\p{M}])?\.)+[\p{L}\p{N}-][\p{L}\p{N}\p{M}-]+$/u;

// The To field is the user's only look at the recipient, so nothing may hide
// or fake part of it: control, format, surrogate and default-ignorable
// characters are refused anywhere (a right-to-left override can make evil.io
// read as corp.com; a Hangul filler shows as nothing), and a domain label may
// not mix Latin, Cyrillic, Greek and Armenian, which share look-alike letters
// (cоrp with a Cyrillic о). A label written in one script (münchen, пример) is
// allowed; recipientLabel shows its punycode so a whole-script look-alike
// (аррӏе) stands out.
const IPV4_HOST = /^\d{1,3}(\.\d{1,3}){3}$/;
const HIDDEN_CHARACTER = /[\p{Cc}\p{Cf}\p{Cs}\p{Default_Ignorable_Code_Point}\u{FFFC}]/u;
const COMBINING_MARK = /\p{M}/u;
// Right-to-left letters need no control character to reorder what's next to
// them (RIGHT_TO_LEFT, shared with outgoingText.js).
const LOOKALIKE_SCRIPTS = [
  /\p{Script=Latin}/u,
  /\p{Script=Cyrillic}/u,
  /\p{Script=Greek}/u,
  /\p{Script=Armenian}/u,
];

function mixesLookalikeScripts(label) {
  return LOOKALIKE_SCRIPTS.filter((script) => script.test(label)).length > 1;
}

// Whether text is right-to-left throughout: with its right-to-left characters
// taken out, only ASCII digits and punctuation are left, which have no
// direction of their own, so it's laid out as one run.
function isRightToLeftThroughout(text) {
  return !/[A-Za-z]|[^\x21-\x7E]/.test(text.split(RIGHT_TO_LEFT).join(""));
}

// The ASCII (punycode) form a mail server routes to, or null when the domain
// has no valid one. The URL API applies the same IDNA mapping in main and in
// the renderer. Exported for gmailMime.js, which writes this form into the
// From/To/Cc headers.
export function asciiDomain(domain) {
  try {
    return new URL(`http://${domain}`).hostname;
  } catch {
    return null;
  }
}

// A contact lookup resolves a person, not an outgoing To/Cc header. Keep
// those people discoverable even if an email card cannot show their address.
export function isContactEmailAddress(value) {
  if (
    typeof value !== "string" ||
    value.length > 254 ||
    !EMAIL_ADDRESS_PATTERN.test(value) ||
    HIDDEN_CHARACTER.test(value)
  ) {
    return false;
  }
  const [local, domain] = value.split("@");
  // An unquoted local part is a dot-atom: dots only between characters, and
  // no backslash (which only a quoted local part may use). Mail servers
  // refuse anything else.
  if (/^\.|\.$|\.\.|\\/.test(local)) return false;
  // RFC 5321 caps a local part at 64 octets. "=?" in one would be decoded as
  // an encoded word in the To header, showing the recipient something else.
  if (new TextEncoder().encode(local).length > 64 || local.includes("=?")) return false;
  if (domain.split(".").some(mixesLookalikeScripts)) return false;
  const ascii = asciiDomain(domain);
  // The URL parser reads a numeric domain (0x7f.01) as an IPv4 address, so
  // the card would show one domain and the message go to another.
  return ascii !== null && !IPV4_HOST.test(ascii);
}

export function isValidEmailAddress(value) {
  if (!isContactEmailAddress(value)) return false;
  const local = value.slice(0, value.indexOf("@"));
  // A right-to-left character in the local part draws the "@" and what
  // follows it into its run: josh\u05F3@1acme.com is shown as
  // josh1@\u05F3acme.com, and a dir="auto" row reads
  // \u05F3acme.com\u05F3@billing.team from the right, as
  // billing.team@\u05F3acme.com\u05F3. So a local part may have one only in
  // an address that is right-to-left throughout. Even then, a digit or
  // punctuation mark at either end sits at the edge of a left-to-right row,
  // where it reads as part of the other end: 1\u05D3\u05E0\u05D9@x.\u05D9\u05DC
  // and \u05D3\u05E0\u05D9@x.\u05D9\u05DC1 look the same. So such an address
  // starts and ends with a right-to-left letter.
  if (!RIGHT_TO_LEFT.test(local)) return true;
  const characters = [...value];
  // Trailing combining marks (Arabic harakat, Hebrew niqqud) attach to the
  // base letter before them rather than adding an edge glyph of their own.
  let lastBase = characters.length - 1;
  while (lastBase > 0 && COMBINING_MARK.test(characters[lastBase])) lastBase--;
  return (
    isRightToLeftThroughout(value) &&
    isRightToLeftLetter(characters[0]) &&
    isRightToLeftLetter(characters[lastBase])
  );
}

function isRightToLeftLetter(character) {
  return RIGHT_TO_LEFT.test(character) && /\p{L}/u.test(character);
}

// How a recipient is shown to the user and the model: a non-ASCII domain also
// gets the ASCII form it routes to.
export function recipientLabel(address) {
  const domain = address.slice(address.lastIndexOf("@") + 1);
  const ascii = /[^\x00-\x7F]/.test(domain) ? asciiDomain(domain) : null;
  return ascii ? `${address} (${ascii})` : address;
}

// Gmail's limits for one email, checked by the card before Send and by main
// again at Send.
export const MAX_EMAIL_RECIPIENTS = 50;
export const MAX_EMAIL_SUBJECT_LENGTH = 250;
// A body this size, base64-encoded twice (MIME, then Gmail's raw) with the
// largest headers the other limits allow, stays under the 1 MB raw message
// cap, so the card can tell before Send what main will refuse.
export const MAX_EMAIL_BODY_BYTES = 512 * 1024;

// The body's size as sent: UTF-8, with every line break as CRLF.
export function emailBodyBytes(body) {
  return new TextEncoder().encode(body.replace(/\r\n|\r|\n/g, "\r\n")).length;
}

// Gmail sends each address once. The first spelling wins, with To
// taking precedence over Cc. Keep the receipt and MIME header in sync.
export function distinctRecipients(to, cc) {
  const seen = new Set();
  const keep = (address) => {
    const key = address.toLowerCase();
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  };
  return { to: to.filter(keep), cc: cc.filter(keep) };
}

// What an email card's header and receipt name: the first recipient, and
// how many more. Never the subject or body.
export function recipientsLabel(to, cc = []) {
  const recipients = distinctRecipients(to, cc);
  const all = [...recipients.to, ...recipients.cc];
  if (all.length === 0) return "";
  return all.length > 1 ? `${recipientLabel(all[0])} +${all.length - 1}` : recipientLabel(all[0]);
}

// Models often write "Josh Lee <josh@example.com>"; only the address inside
// the brackets is kept, so the name can't disguise it.
const DISPLAY_NAME_FORM = /^[^<>]*<([^<>]*)>$/;

// NFC, so a decomposed ü (u + combining diaeresis) is the same address as ü.
export function bareEmailAddress(value) {
  const trimmed = value.trim();
  return (trimmed.match(DISPLAY_NAME_FORM)?.[1].trim() ?? trimmed).normalize("NFC");
}

function encodeAddresses(addresses) {
  return addresses.map((address) => encodeURIComponent(address).replace(/%40/g, "@")).join(",");
}

function joinQuery(pairs) {
  return pairs
    .filter(([, value]) => value !== "")
    .map(([key, value]) => `${key}=${value}`)
    .join("&");
}

function buildUrl(target, { to, cc, subject, body }) {
  const toList = encodeAddresses(to);
  const ccList = cc.length > 0 ? encodeAddresses(cc) : "";

  const encodedSubject = encodeURIComponent(subject);
  if (target === "mailto") {
    // RFC 6068: line breaks in a mailto body are CRLF.
    const encodedBody = body ? encodeURIComponent(body.replace(/\r\n|\r|\n/g, "\r\n")) : "";
    const query = joinQuery([
      ["cc", ccList],
      ["subject", encodedSubject],
      ["body", encodedBody],
    ]);
    return `mailto:${toList}${query ? `?${query}` : ""}`;
  }

  const encodedBody = body ? encodeURIComponent(body) : "";
  if (target === "gmail") {
    const query = joinQuery([
      ["to", toList],
      ["cc", ccList],
      ["su", encodedSubject],
      ["body", encodedBody],
    ]);
    return `${COMPOSE_BASES.gmail}&${query}`;
  }

  const query = joinQuery([
    ["to", toList],
    ["cc", ccList],
    ["subject", encodedSubject],
    ["body", encodedBody],
  ]);
  return `${COMPOSE_BASES[target]}?${query}`;
}

// Every returned URL fits the limit. What doesn't fit moves to the clipboard,
// body first, then subject; recipients that alone don't fit are refused.
export function buildComposeRequest({ target, to, cc = [], subject = "", body = "", platform }) {
  if (!COMPOSE_TARGETS.includes(target)) throw new Error(`Unknown compose target: ${target}`);
  // A lone surrogate (half an emoji from a model) would make encodeURIComponent
  // throw. What the compose window would show as nothing (tag characters,
  // zero-width spaces) is dropped here, where main and the renderer's preview
  // both build the request, so they agree on whether it fits the link.
  subject = singleLineOutgoingText(subject.toWellFormed());
  body = withoutHiddenCharacters(body.toWellFormed());
  const maxLength = maxComposeUrlLength(target, platform);
  const fits = (url) => url.length <= maxLength;

  const full = buildUrl(target, { to, cc, subject, body });
  if (fits(full)) {
    return { ok: true, url: full, clipboardText: null, subjectCopied: false, bodyCopied: false };
  }

  if (body) {
    const withoutBody = buildUrl(target, { to, cc, subject, body: "" });
    if (fits(withoutBody)) {
      return {
        ok: true,
        url: withoutBody,
        clipboardText: body,
        subjectCopied: false,
        bodyCopied: true,
      };
    }
  }

  const recipientsOnly = buildUrl(target, { to, cc, subject: "", body: "" });
  if (!fits(recipientsOnly)) return { ok: false, reason: "too_long" };
  const clipboardText = [subject, body].filter(Boolean).join("\n\n");
  return {
    ok: true,
    url: recipientsOnly,
    clipboardText: clipboardText || null,
    subjectCopied: Boolean(subject),
    bodyCopied: Boolean(body),
  };
}
