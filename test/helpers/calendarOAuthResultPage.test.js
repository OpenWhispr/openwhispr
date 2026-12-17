const test = require("node:test");
const assert = require("node:assert/strict");

const { calendarResultPage } = require("../../src/helpers/calendarOAuthResultPage");

test("a calendar sign-in ends on a page the loopback server serves, worded per provider", () => {
  const t = (key) => `t:${key}`;
  const connected = calendarResultPage("googleCalendar", { t })({ ok: true });
  const failed = calendarResultPage("microsoftCalendar", { t })({ ok: false });

  assert.match(connected, /data-ok="true"/);
  assert.match(connected, /t:integrations\.googleCalendar\.browser\.connectedTitle/);
  assert.match(connected, /t:integrations\.googleCalendar\.browser\.connectedBody/);
  assert.match(failed, /data-ok="false"/);
  assert.match(failed, /t:integrations\.microsoftCalendar\.browser\.failedTitle/);
  assert.match(failed, /t:integrations\.microsoftCalendar\.browser\.failedBody/);
  assert.doesNotMatch(connected + failed, /openwhispr\.com/);
});

test("the page reads the app's own copy when no translator is passed", () => {
  const page = calendarResultPage("googleCalendar")({ ok: true });
  assert.match(page, /Google Calendar is connected/);
});
