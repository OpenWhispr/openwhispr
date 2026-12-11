const assert = require("node:assert/strict");
const test = require("node:test");

const load = () => import("../../src/utils/onboardingDemo.ts");

test("voice-agent recordings publish to the assistant onboarding session", async () => {
  const { getOnboardingDemoKind } = await load();

  assert.equal(getOnboardingDemoKind(true), "assistant");
  assert.equal(getOnboardingDemoKind(false), "dictation");
});

test("without screen context, the demo quotes the card email and never invents availability", async () => {
  const { buildAssistantDemoRequest } = await load();
  const nonCalendar = buildAssistantDemoRequest(
    "Reply to Alex that we should share just the highlights and loop Sarah in.",
    {
      senderName: "Alex Rivera",
      subject: "Quick check on the project update",
      body: "Should we share the full draft or just the highlights?",
    },
    { calendarConnected: false, hasScreenContext: false }
  );

  assert.ok(nonCalendar.startsWith("Reply to Alex"));
  assert.match(nonCalendar, /From: Alex Rivera/);
  assert.match(nonCalendar, /Subject: Quick check on the project update/);
  assert.match(nonCalendar, /Address Alex by name/);
  assert.match(nonCalendar, /no markdown/);
  assert.match(nonCalendar, /Do not sign a name or a company/);
  assert.match(nonCalendar, /never ask the user a question back/);
  assert.doesNotMatch(nonCalendar, /get_calendar_availability|weekdays next week|suggestions/);

  const calendarOnly = buildAssistantDemoRequest(
    "Reply to Maria and share a few times next week when I am free.",
    {
      senderName: "Maria Alvarez",
      subject: "Coffee next week?",
      body: "Hi! Would you be up for a quick coffee next week?\n\nMaria",
    },
    { calendarConnected: true, hasScreenContext: false }
  );

  assert.match(calendarOnly, /From: Maria Alvarez/);
  assert.match(calendarOnly, /get_calendar_availability/);
  assert.match(calendarOnly, /weekdays next week between 9:00 and 17:00/);
  assert.match(calendarOnly, /Never invent or guess availability/);
  assert.doesNotMatch(calendarOnly, /without a calendar/);
});

test("with screen context, the demo reads the email off the screenshot instead of quoting it", async () => {
  const { buildAssistantDemoRequest } = await load();
  const request = buildAssistantDemoRequest(
    "Reply that I would love to, and share a few times next week when I am free.",
    {
      senderName: "Maria Alvarez",
      subject: "Coffee next week?",
      body: "Hi! Would you be up for a quick coffee next week?\n\nMaria",
    },
    { calendarConnected: true, hasScreenContext: true }
  );

  assert.match(request, /Read the email on screen/);
  assert.doesNotMatch(request, /From: Maria Alvarez/);
  assert.doesNotMatch(request, /Subject: Coffee next week\?/);
  assert.match(request, /get_calendar_availability/);
  assert.match(request, /Never invent or guess availability/);
});
