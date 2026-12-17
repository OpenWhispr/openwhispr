const test = require("node:test");
const assert = require("node:assert/strict");
const { readSource: read } = require("../helpers/harness/sourceText");

test("syncing analytics never adopts unattributed counters", () => {
  assert.equal(
    read("src/services/AnalyticsService.ts").includes("claimAnonymousAnalyticsEvents"),
    false,
    "the sync path must never assign one account's local counters to another"
  );
});

test("the explicit Insights prompt is the one path that claims local counters", () => {
  assert.ok(read("src/hooks/useInsightsSyncOptIn.tsx").includes("claimAnonymousAnalyticsEvents"));
});

test("the Insights view uses the shared predicate for the claim offer", () => {
  const view = read("src/components/InsightsView.tsx");
  assert.ok(view.includes("canOfferAnalyticsClaim({"));
  assert.equal(
    view.includes("!insightsSyncEnabled &&"),
    false,
    "sync left on across sign-out must not strand later unattributed counters"
  );
});

test("enabling sync with no queued rows needs no empty-data prompt", () => {
  const hook = read("src/hooks/useInsightsSyncOptIn.tsx");
  const enable = hook.slice(
    hook.indexOf("const enableInsightsSync"),
    hook.indexOf("const claiming")
  );
  assert.ok(enable.includes("if (pending === 0)"));
  assert.ok(enable.includes("prepareInsightsSync(false"));
  assert.ok(
    enable.indexOf("if (pending === 0)") <
      enable.indexOf("requestInsightsConsent({"),
    "an empty sync must finish before the data-upload prompt is requested"
  );
});

test("an account switch cancels pending Insights consent", () => {
  const hook = read("src/hooks/useInsightsSyncOptIn.tsx");
  const accountEffect = hook.slice(
    hook.indexOf("if (promptAccountIdRef.current === userId) return"),
    hook.indexOf("const owner = consentOwnerRef.current")
  );
  assert.ok(accountEffect.includes("cancelInsightsConsent(consentOwnerRef.current)"));
  assert.ok(hook.includes("promptAccountIdRef.current !== requestedAccountId"));
});

test("claiming anonymous Insights is bound to the consenting auth context", () => {
  const hook = read("src/hooks/useInsightsSyncOptIn.tsx");
  const preload = read("preload.js");
  const handlers = read("src/helpers/ipcHandlers.js");
  const database = read("src/helpers/database.js");
  assert.match(
    hook,
    /\.claimAnonymousAnalyticsEvents\(\s*expectedAccountId,\s*expectedAuthGeneration\s*\)/
  );
  assert.ok(hook.includes("getValidatedAuthGeneration() !== expectedAuthGeneration"));
  assert.ok(preload.includes('"analytics-claim-anonymous", accountId, expectedAuthGeneration'));
  assert.ok(handlers.includes("state.generation !== expectedAuthGeneration"));
  assert.ok(database.includes("accountId !== this.activeAccountId"));
});
