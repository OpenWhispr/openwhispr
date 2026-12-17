const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../src/config/agentCapabilities.ts");

const LOCATIONS = {
  account: "Settings → Profile",
  calendars: "Integrations → Calendars",
  connectors: "Integrations → Connectors",
  models: "Settings → Language Models",
};

const READY = { connected: true, configured: true, needsReconnect: false };

function input(overrides = {}) {
  return {
    supportsTools: true,
    isSignedIn: true,
    webSearch: { allowed: true, blockedByOrg: false },
    calendarConnected: true,
    connectors: {
      allowed: true,
      blockedByOrg: false,
      statuses: { slack: READY, linear: READY, github: READY },
    },
    locations: LOCATIONS,
    ...overrides,
  };
}

test("everything usable leaves nothing to name", async () => {
  const { resolveUnavailableCapabilities, describeUnavailable } = await load();
  const unavailable = resolveUnavailableCapabilities(input());
  assert.deepEqual(unavailable, []);
  assert.equal(describeUnavailable(unavailable), "");
});

test("a model too small for tools names that alone, with where to pick another", async () => {
  const { resolveUnavailableCapabilities } = await load();
  const unavailable = resolveUnavailableCapabilities(
    input({ supportsTools: false, isSignedIn: false, calendarConnected: false })
  );
  assert.deepEqual(
    unavailable.map((item) => [item.name, item.reason, item.where]),
    [
      [
        "Tools (web search, calendar, searching or changing notes, integrations)",
        "modelTooSmall",
        LOCATIONS.models,
      ],
    ]
  );
});

test("a model too small for tools never promises integrations a surface doesn't offer", async () => {
  const { resolveUnavailableCapabilities } = await load();
  const [entry] = resolveUnavailableCapabilities(
    input({ supportsTools: false, connectors: undefined })
  );
  assert.equal(entry.name, "Tools (web search, calendar, searching or changing notes)");
});

test("signed out, web search says to sign in, while connectors need no account", async () => {
  const { resolveUnavailableCapabilities } = await load();
  const unavailable = resolveUnavailableCapabilities(input({ isSignedIn: false }));
  assert.deepEqual(
    unavailable.map((item) => [item.name.split(" ")[0], item.reason]),
    [["Web", "signedOut"]]
  );
});

test("web search off by the org reads as policy, while a loading policy is temporary", async () => {
  const { resolveUnavailableCapabilities } = await load();
  const blocked = resolveUnavailableCapabilities(
    input({ webSearch: { allowed: false, blockedByOrg: true } })
  );
  const loading = resolveUnavailableCapabilities(
    input({ webSearch: { allowed: false, blockedByOrg: false } })
  );
  assert.equal(blocked[0].reason, "policyOff");
  assert.equal(loading[0].reason, "policyLoading");
});

test("connectors name the org, then a loading policy, as one line, and never a plan", async () => {
  const { resolveUnavailableCapabilities } = await load();
  const connectors = input().connectors;
  const reasonFor = (overrides, extra = {}) =>
    resolveUnavailableCapabilities(
      input({ ...extra, connectors: { ...connectors, ...overrides } })
    ).map((item) => item.reason);

  assert.deepEqual(reasonFor({ allowed: false, blockedByOrg: true }), ["policyOff"]);
  assert.deepEqual(reasonFor({ allowed: false }), ["policyLoading"]);
  assert.deepEqual(reasonFor({}, { webSearch: { allowed: true, blockedByOrg: false } }), []);
});

test("each connector that isn't connected or needs a reconnect is named on its own", async () => {
  const { resolveUnavailableCapabilities } = await load();
  const unavailable = resolveUnavailableCapabilities(
    input({
      calendarConnected: false,
      connectors: {
        ...input().connectors,
        statuses: {
          slack: { ...READY, connected: false },
          linear: { ...READY, needsReconnect: true },
          // A build without GitHub's client hides it, so it's never named.
          github: { ...READY, connected: false, configured: false },
          gmail: { ...READY, connected: false },
          salesforce: { ...READY, connected: false },
        },
      },
    })
  );
  assert.deepEqual(
    unavailable.map((item) => [item.name, item.reason, item.where]),
    [
      ["Calendar", "notConnected", LOCATIONS.calendars],
      ["Slack", "notConnected", LOCATIONS.connectors],
      ["Linear", "needsReconnect", LOCATIONS.connectors],
      ["Salesforce", "notConnected", LOCATIONS.connectors],
    ]
  );
});

test("a connector whose status hasn't loaded isn't reported as disconnected", async () => {
  const { resolveUnavailableCapabilities } = await load();
  const unavailable = resolveUnavailableCapabilities(
    input({ connectors: { ...input().connectors, statuses: {} } })
  );
  assert.deepEqual(unavailable, []);
});

test("a surface without connectors never names them", async () => {
  const { resolveUnavailableCapabilities } = await load();
  const unavailable = resolveUnavailableCapabilities(
    input({ isSignedIn: false, connectors: undefined })
  );
  assert.deepEqual(
    unavailable.map((item) => item.name),
    ["Web search"]
  );
});

test("every connector entry is one that sends for the user, and nothing else is", async () => {
  const { resolveUnavailableCapabilities } = await load();
  const blocked = resolveUnavailableCapabilities(
    input({
      isSignedIn: false,
      connectors: { ...input().connectors, allowed: false, blockedByOrg: true },
    })
  );
  assert.deepEqual(
    blocked.map((item) => [item.name, item.delivers === true]),
    [
      ["Web search", false],
      ["Integrations (Email, Slack, Linear, GitHub, Salesforce)", true],
    ]
  );
  const notConnected = resolveUnavailableCapabilities(
    input({
      connectors: {
        ...input().connectors,
        statuses: { ...input().connectors.statuses, slack: { ...READY, connected: false } },
      },
    })
  );
  assert.deepEqual(
    notConnected.map((item) => [item.name, item.delivers]),
    [["Slack", true]]
  );
});

test("the description tells the model to explain how to enable each one", async () => {
  const { describeUnavailable } = await load();
  const text = describeUnavailable([
    { name: "Web search", reason: "signedOut", where: LOCATIONS.account },
    { name: "Calendar", reason: "notConnected", where: LOCATIONS.calendars },
  ]);
  assert.match(text, /tell them how to enable it instead of attempting it/);
  assert.match(
    text,
    /^- Web search: needs the user to sign in to OpenWhispr in Settings → Profile\.$/m
  );
  assert.match(
    text,
    /^- Calendar: not connected; the user can connect it in Integrations → Calendars\.$/m
  );
  assert.doesNotMatch(text, /still write it in full/);
});

test("a connector that can't send still gets the text written, with a pitch at the end", async () => {
  const { describeUnavailable } = await load();
  const text = describeUnavailable([
    { name: "Web search", reason: "signedOut", where: LOCATIONS.account },
    { name: "Slack", reason: "notConnected", where: LOCATIONS.connectors, delivers: true },
    { name: "Integrations", reason: "policyOff", delivers: true },
  ]);
  const [general, delivering] = text.split("\n\n");
  assert.match(general, /^- Web search: needs the user to sign in/m);
  assert.doesNotMatch(general, /Slack|Integrations/);
  assert.match(
    delivering,
    /still write it in full in your reply, then end with one short sentence/
  );
  assert.match(delivering, /leave that sentence out when only their admin can turn it on/);
  assert.doesNotMatch(delivering, /instead of attempting it/);
  assert.match(
    delivering,
    /^- Slack: not connected; the user can connect it in Integrations → Connectors\.$/m
  );
  assert.match(delivering, /^- Integrations: turned off by the user's organization/m);
});

test("the closing line offers connecting only when the user can connect", async () => {
  const { describeUnavailable } = await load();
  const notConnected = describeUnavailable([
    { name: "Slack", reason: "notConnected", where: LOCATIONS.connectors, delivers: true },
  ]);
  assert.match(notConnected, /"Connect Slack and I can post this for you\."/);

  const loading = describeUnavailable([
    { name: "Integrations", reason: "policyLoading", delivers: true },
  ]);
  assert.doesNotMatch(loading, /Connect Slack and I can post this/);
});

test("an expired paid connector keeps the reconnect closing line", async () => {
  const { resolveUnavailableCapabilities, describeUnavailable } = await load();
  const text = describeUnavailable(
    resolveUnavailableCapabilities(
      input({
        connectors: {
          ...input().connectors,
          statuses: { slack: { ...READY, needsReconnect: true } },
        },
      })
    )
  );

  assert.match(text, /still write it in full in your reply/);
  assert.match(text, /"Connect Slack and I can post this for you\."/);
  assert.ok(
    text.includes(
      `- Slack: the connection has expired; the user can reconnect it in ${LOCATIONS.connectors}.`
    )
  );
  assert.doesNotMatch(text, /never on connecting it|paid OpenWhispr plan/);
});

test("signed out, a missing Slack login still says to connect it, never to sign in", async () => {
  const { resolveUnavailableCapabilities, describeUnavailable } = await load();
  const text = describeUnavailable(
    resolveUnavailableCapabilities(
      input({
        isSignedIn: false,
        webSearch: { allowed: true, blockedByOrg: false },
        connectors: {
          ...input().connectors,
          statuses: { ...input().connectors.statuses, slack: { ...READY, connected: false } },
        },
      })
    )
  );

  assert.match(text, /"Connect Slack and I can post this for you\."/);
  assert.doesNotMatch(text, /Integrations \(Email/);
  assert.doesNotMatch(text, /sign in to OpenWhispr.*Integrations|paid OpenWhispr plan/);
});

test("a loading connector policy asks the user to retry instead of connecting", async () => {
  const { resolveUnavailableCapabilities, describeUnavailable } = await load();
  const text = describeUnavailable(
    resolveUnavailableCapabilities(input({ connectors: { ...input().connectors, allowed: false } }))
  );

  assert.match(text, /still write it in full in your reply/);
  assert.match(text, /on what sending it needs, as its line below says, never on connecting it/);
  assert.match(
    text,
    /^- Integrations .*: not available right now; the user can try again in a moment\.$/m
  );
  assert.doesNotMatch(text, /free plan|paid OpenWhispr plan/);
  assert.doesNotMatch(text, /Connect Slack and I can post this/);
});

test("an organization-blocked connector omits the closing pitch, signed in or not", async () => {
  const { resolveUnavailableCapabilities, describeUnavailable } = await load();
  for (const isSignedIn of [false, true]) {
    const text = describeUnavailable(
      resolveUnavailableCapabilities(
        input({
          isSignedIn,
          connectors: { ...input().connectors, allowed: false, blockedByOrg: true },
        })
      )
    );

    assert.match(text, /still write it in full in your reply/);
    assert.match(text, /leave that sentence out when only their admin can turn it on/);
    assert.match(
      text,
      /^- Integrations .*: turned off by the user's organization; only their admin can turn it back on\.$/m
    );
    assert.doesNotMatch(text, /Connect Slack and I can post this/);
  }
});

test("a model too small for tools may still use the prompt's notes and write text", async () => {
  const { describeUnavailable } = await load();
  const text = describeUnavailable([
    { name: "Tools (web search)", reason: "modelTooSmall", where: LOCATIONS.models },
  ]);
  assert.match(text, /can still use anything already in this prompt, such as note text/);
  assert.match(text, /write any text the user asks for/);
});

test("models without tools point to the existing documentation site", async () => {
  const { describeUnavailable } = await load();
  const text = describeUnavailable([
    { name: "Tools", reason: "modelTooSmall", where: LOCATIONS.models },
  ]);
  assert.match(text, /https:\/\/docs\.openwhispr\.com/);
  assert.doesNotMatch(text, /Support → OpenWhispr Help/);
});

test("Salesforce can offer main's connection card when its configured login is missing", async () => {
  const { resolveUnavailableCapabilities, CONNECTION_TARGET_NAMES } = await load();
  const unavailable = resolveUnavailableCapabilities(
    input({
      connectionTargets: ["salesforce"],
      connectors: {
        ...input().connectors,
        statuses: { salesforce: { ...READY, connected: false } },
      },
    })
  );
  assert.equal(CONNECTION_TARGET_NAMES.salesforce, "Salesforce");
  assert.deepEqual(
    unavailable.map(({ name, connectTarget }) => ({ name, connectTarget })),
    [{ name: "Salesforce", connectTarget: "salesforce" }]
  );
});
