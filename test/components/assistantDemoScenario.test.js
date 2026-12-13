const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");

const load = () => import("../../src/components/onboarding/assistantDemoScenario.ts");

test("the assistant demo only promises what this machine can deliver", async () => {
  const { resolveAssistantDemoScenario, resolveAssistantDemoEmailKey } = await load();

  assert.equal(
    resolveAssistantDemoScenario({ calendarConnected: true, screenContextActive: true }),
    "calendarScreen"
  );
  assert.equal(
    resolveAssistantDemoScenario({ calendarConnected: false, screenContextActive: true }),
    "screen"
  );
  assert.equal(
    resolveAssistantDemoScenario({ calendarConnected: true, screenContextActive: false }),
    "calendar"
  );
  assert.equal(
    resolveAssistantDemoScenario({ calendarConnected: false, screenContextActive: false }),
    "general"
  );

  assert.equal(resolveAssistantDemoEmailKey(true), "email");
  assert.equal(resolveAssistantDemoEmailKey(false), "followupEmail");
});

test("assistant demo locales separate calendar from non-calendar use cases with no hardcoded times", () => {
  const localesDir = path.join(__dirname, "../../src/locales");
  const hardcodedDayPattern =
    /\b(monday|tuesday|wednesday|thursday|friday|mittwoch|miércoles|mercredi|mercoledì|quarta-feira)\b|水曜|среду|周三|週三|الأربعاء/i;

  for (const lang of fs.readdirSync(localesDir).sort()) {
    const file = path.join(localesDir, lang, "translation.json");
    if (!fs.existsSync(file)) continue;
    const json = JSON.parse(fs.readFileSync(file, "utf8"));
    const demo = json.onboarding?.rehaul?.assistantDemo;
    assert.ok(demo?.email?.subject, `${lang}: calendar email subject`);
    assert.ok(demo?.followupEmail?.subject, `${lang}: non-calendar email subject`);
    assert.notEqual(
      demo.email.subject,
      demo.followupEmail.subject,
      `${lang}: calendar and non-calendar emails must be distinct use cases`
    );
    assert.ok(demo?.screenContext?.title, `${lang}: plain-English screen context title`);
    assert.ok(demo?.screenContext?.description, `${lang}: plain-English screen context body`);

    for (const [scenario, copy] of Object.entries(demo.scenarios ?? {})) {
      assert.doesNotMatch(
        copy.prompt,
        hardcodedDayPattern,
        `${lang} ${scenario} prompt must not hardcode a suggested day/time`
      );
    }
  }
});
