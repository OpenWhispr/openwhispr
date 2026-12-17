const test = require("node:test");
const assert = require("node:assert/strict");
const { calendarOAuthAvailability } = require("../../src/helpers/calendarOAuthAvailability");

test("a calendar is available only when its OAuth client is configured", () => {
  assert.deepEqual(calendarOAuthAvailability({}), { google: false, microsoft: false });
  assert.deepEqual(
    calendarOAuthAvailability({
      GOOGLE_CALENDAR_CLIENT_ID: "id",
      GOOGLE_CALENDAR_CLIENT_SECRET: "secret",
      MICROSOFT_CALENDAR_CLIENT_ID: "ms",
    }),
    { google: true, microsoft: true }
  );
});

test("Google needs its client secret as well as its id", () => {
  assert.equal(calendarOAuthAvailability({ GOOGLE_CALENDAR_CLIENT_ID: "id" }).google, false);
  assert.equal(calendarOAuthAvailability({ GOOGLE_CALENDAR_CLIENT_SECRET: "s" }).google, false);
});
