const test = require("node:test");
const assert = require("node:assert/strict");

// Requires Node's native TypeScript type-stripping (Node >= 22.6 with
// --experimental-strip-types, on by default in Node 23.6+/24). CI runs Node 24.

const load = () => import("../../src/utils/personalEmailDomains.ts");

test("strips surrounding whitespace before taking the domain", async () => {
  const { emailDomain, isPersonalEmailDomain } = await load();
  assert.equal(emailDomain("  user@Gmail.com  "), "gmail.com");
  assert.equal(isPersonalEmailDomain(emailDomain("  user@Gmail.com  ")), true);
});

test("reads the mailbox inside display-name angle brackets", async () => {
  const { emailDomain, isPersonalEmailDomain } = await load();
  assert.equal(emailDomain("Jane <jane@acme.com>"), "acme.com");
  assert.equal(isPersonalEmailDomain(emailDomain("Jane <jane@acme.com>")), false);
});

test("does not throw on non-string input", async () => {
  const { emailDomain, isPersonalEmailDomain } = await load();
  assert.equal(emailDomain(null), "");
  assert.equal(isPersonalEmailDomain(null), false);
});

test("Apple's Hide My Email domains are personal, as on the API", async () => {
  const { workEmailDomain } = await load();
  assert.equal(workEmailDomain("x1y2@privaterelay.appleid.com"), null);
  assert.equal(workEmailDomain("ada@private.icloud.com"), null);
  assert.equal(workEmailDomain("Ada <ada@Acme.com>"), "acme.com");
  assert.equal(workEmailDomain(undefined), null);
});

test("discovery needs a verified work address that isn't a privacy relay", async () => {
  const { discoveryEmailDomain } = await load();
  assert.equal(discoveryEmailDomain("ada@acme.com", true), "acme.com");
  assert.equal(discoveryEmailDomain("ada@acme.com", false), null);
  assert.equal(discoveryEmailDomain("ada@acme.com", undefined), null);
  assert.equal(discoveryEmailDomain("ada@gmail.com", true), null);
  assert.equal(discoveryEmailDomain("alias@mozmail.com", true), null);
  assert.equal(discoveryEmailDomain("alias@ada.mozmail.com", true), null);
  assert.equal(discoveryEmailDomain("alias@addy.io", true), null);
  // A company whose name merely ends like a relay is still a company.
  assert.equal(discoveryEmailDomain("ada@notmozmail.com", true), "notmozmail.com");
});
