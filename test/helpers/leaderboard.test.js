const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../src/helpers/leaderboard.ts");

test("lifetime metrics force all time and period selection hides them", async () => {
  const { normalizeLeaderboardSelection, selectionForRange } = await load();
  assert.deepEqual(normalizeLeaderboardSelection("words_per_minute", "last_7_days"), {
    metric: "words_per_minute",
    range: "all",
  });
  assert.deepEqual(selectionForRange("current_daily_streak", "month_to_date"), {
    metric: "total_words",
    range: "month_to_date",
  });
  assert.deepEqual(normalizeLeaderboardSelection("mobile_words", "today"), {
    metric: "mobile_words",
    range: "today",
  });
});

// The picker's two tiers and the rules that move a selection between them are
// one fact, so a metric offered for a period must survive every period.
test("the metric tiers agree with the selection rules", async () => {
  const {
    ALL_TIME_METRICS,
    LEADERBOARD_RANGES,
    PERIOD_METRICS,
    normalizeLeaderboardSelection,
    selectionForRange,
  } = await load();
  assert.deepEqual(PERIOD_METRICS, ["total_words", "desktop_words", "mobile_words"]);
  assert.deepEqual(ALL_TIME_METRICS, [
    ...PERIOD_METRICS,
    "words_per_minute",
    "current_daily_streak",
  ]);
  for (const range of LEADERBOARD_RANGES.filter((value) => value !== "all")) {
    for (const metric of PERIOD_METRICS) {
      assert.deepEqual(normalizeLeaderboardSelection(metric, range), { metric, range });
      assert.deepEqual(selectionForRange(metric, range), { metric, range });
    }
    for (const metric of ALL_TIME_METRICS.filter((value) => !PERIOD_METRICS.includes(value))) {
      assert.equal(normalizeLeaderboardSelection(metric, range).range, "all");
      assert.equal(selectionForRange(metric, range).metric, "total_words");
    }
  }
  for (const metric of ALL_TIME_METRICS) {
    assert.deepEqual(selectionForRange(metric, "all"), { metric, range: "all" });
  }
});

test("the period picker lists the presets in order, ending with all time", async () => {
  const { LEADERBOARD_RANGES } = await load();
  assert.deepEqual(LEADERBOARD_RANGES, [
    "today",
    "last_7_days",
    "last_4_weeks",
    "last_6_months",
    "month_to_date",
    "quarter_to_date",
    "all",
  ]);
});

test("rank jumps and pagination clamp safely at 20 rows per page", async () => {
  const { LEADERBOARD_PAGE_SIZE, pageCount, pageForRank, shouldShowLeaderboardJumpToMe } =
    await load();
  assert.equal(LEADERBOARD_PAGE_SIZE, 20);
  assert.equal(pageCount(0), 1);
  assert.equal(pageCount(20), 1);
  assert.equal(pageCount(21), 2);
  assert.equal(pageForRank(1, 55), 0);
  assert.equal(pageForRank(20, 55), 0);
  assert.equal(pageForRank(21, 55), 1);
  assert.equal(pageForRank(10_000, 55), 2);
  assert.equal(shouldShowLeaderboardJumpToMe(9), false);
  assert.equal(shouldShowLeaderboardJumpToMe(10), true);
});

// The response carries the page size the server actually used, so a server that
// pages differently must not send jump-to-rank to the wrong page.
test("pagination follows the page size the response reports", async () => {
  const { pageCount, pageForRank } = await load();
  assert.equal(pageCount(55, 10), 6);
  assert.equal(pageForRank(21, 55, 10), 2);
  assert.equal(pageForRank(55, 55, 50), 1);
});

test("leaderboard surfaces fail closed on unknown participation before scope state", async () => {
  const { resolveLeaderboardSurface } = await load();
  const access = {
    state: "create",
    scopes: [],
    domain: null,
    colleagueCount: 0,
    invitation: null,
    joinableWorkspace: null,
  };
  const scope = {
    key: "workspace:one",
    kind: "workspace",
    id: "one",
    name: "One",
    memberCount: 1,
    state: "invite",
    role: "owner",
  };
  const surface = (overrides = {}) =>
    resolveLeaderboardSurface({
      access,
      selectedScope: null,
      participating: false,
      participationReady: true,
      participationError: null,
      ...overrides,
    });

  assert.equal(surface(), "create");
  assert.equal(surface({ access: { ...access, state: "accept_invite" } }), "accept_invite");
  assert.equal(surface({ access: { ...access, state: "request_join" } }), "request_join");
  assert.equal(
    surface({ access: { ...access, state: "accept_invite" }, selectedScope: scope }),
    "accept_invite"
  );
  assert.equal(
    surface({ access: { ...access, state: "request_join" }, selectedScope: scope }),
    "request_join"
  );
  assert.equal(
    surface({
      access: { ...access, state: "accept_invite" },
      selectedScope: { ...scope, state: "ready" },
    }),
    "join",
    "a ready domain board must not be hidden by a workspace invitation"
  );
  assert.equal(
    surface({
      access: { ...access, state: "request_join" },
      selectedScope: { ...scope, state: "ready" },
      participating: true,
    }),
    "board",
    "a pending workspace request must not hide a ready domain board"
  );
  // A solo scope is still a board. Answering "invite someone" to an account
  // that never opted in strands it: that surface carries no way to join, and
  // the Create workspace funnel lands exactly there.
  assert.equal(
    surface({ selectedScope: scope, participating: false }),
    "join",
    "a solo scope must still ask an account that never opted in to join"
  );
  assert.equal(
    surface({ selectedScope: scope, participating: true }),
    "invite",
    "once joined, a scope of one is the solo empty state"
  );
  assert.equal(
    surface({ selectedScope: { ...scope, state: "ready" }, participating: true }),
    "board"
  );
  assert.equal(
    surface({ selectedScope: scope, participationReady: false }),
    "participation_loading"
  );
  assert.equal(
    surface({ selectedScope: scope, participationReady: false, participationError: "read" }),
    "participation_error"
  );
  assert.equal(
    surface({ selectedScope: { ...scope, state: "ready" }, participationReady: false }),
    "participation_loading"
  );
  assert.equal(
    surface({
      selectedScope: { ...scope, state: "ready" },
      participationReady: false,
      participationError: "read",
    }),
    "participation_error"
  );
  assert.equal(surface({ selectedScope: { ...scope, state: "ready" } }), "join");
  assert.equal(
    surface({ selectedScope: { ...scope, state: "ready" }, participating: true }),
    "board"
  );
  assert.equal(
    surface({
      selectedScope: { ...scope, state: "ready" },
      participationReady: true,
      participationError: "read",
    }),
    "participation_error",
    "the store reports read failures after returning to its ready state"
  );
});

test("leaderboard request identity changes with every ranking control and the day", async () => {
  const { leaderboardRequestKey } = await load();
  const key = (...overrides) => {
    const [scope, metric, range, today, page] = [
      "workspace:one",
      "total_words",
      "today",
      "2026-11-30",
      0,
    ].map((value, index) => (index in overrides ? overrides[index] : value));
    return leaderboardRequestKey(scope, metric, range, today, page);
  };
  const current = key();
  assert.equal(current, key());
  for (const changed of [
    key("workspace:two"),
    key(undefined, "desktop_words"),
    key(undefined, undefined, "all"),
    key(undefined, undefined, undefined, "2026-12-01"),
    key(undefined, undefined, undefined, undefined, 1),
  ]) {
    assert.notEqual(changed, current);
  }
});

test("workspace defaults are readable and derived only from the company domain", async () => {
  const { domainToWorkspaceName } = await load();
  assert.equal(domainToWorkspaceName("acme.com"), "Acme");
  assert.equal(domainToWorkspaceName("north-star.example.co.uk"), "North Star");
  assert.equal(domainToWorkspaceName("WWW.EXAMPLE.COM"), "Example");
  assert.equal(domainToWorkspaceName(null), "");
});

test("scope selection prefers a usable membership and then any usable board", async () => {
  const { resolveLeaderboardScopeKey } = await load();
  const domain = {
    key: "domain:acme.com",
    kind: "domain",
    id: "acme.com",
    name: "acme.com",
    state: "ready",
  };
  const workspace = {
    key: "workspace:one",
    kind: "workspace",
    id: "one",
    name: "One",
    state: "ready",
  };
  const unavailableDomain = { ...domain, key: "domain:solo.test", state: "invite" };
  const soloWorkspace = { ...workspace, key: "workspace:solo", state: "invite" };

  assert.equal(resolveLeaderboardScopeKey([domain], null), domain.key);
  assert.equal(resolveLeaderboardScopeKey([unavailableDomain], null), null);
  assert.equal(resolveLeaderboardScopeKey([domain, workspace], null), workspace.key);
  assert.equal(resolveLeaderboardScopeKey([soloWorkspace, domain], null), domain.key);
  assert.equal(resolveLeaderboardScopeKey([workspace, domain], domain.key), domain.key);
  assert.equal(resolveLeaderboardScopeKey([domain, workspace], null, workspace.key), workspace.key);
  assert.equal(resolveLeaderboardScopeKey([workspace], "workspace:gone"), workspace.key);
});

test("the partial-participation strip appears only while a board has at most one participant", async () => {
  const { missingLeaderboardMembers, shouldShowLeaderboardEmptyStrip } = await load();
  assert.equal(missingLeaderboardMembers(5, 1), 4);
  assert.equal(missingLeaderboardMembers(2, 5), 0);
  assert.equal(shouldShowLeaderboardEmptyStrip(5, 1), true);
  assert.equal(shouldShowLeaderboardEmptyStrip(5, 0), true);
  assert.equal(shouldShowLeaderboardEmptyStrip(5, 2), false);
  assert.equal(shouldShowLeaderboardEmptyStrip(1, 1), false);
});

test("growing a company board invites into the active workspace when the user can", async () => {
  const { leaderboardInviteScope } = await load();
  const domain = { key: "domain:acme.com", kind: "domain", id: "acme.com" };
  const first = { key: "workspace:one", kind: "workspace", id: "one" };
  const active = { key: "workspace:two", kind: "workspace", id: "two" };
  const scopes = [domain, first, active];
  const canInvite = (scope) => scope.kind === "workspace";

  // A selected workspace board invites into that workspace.
  assert.equal(leaderboardInviteScope(first, scopes, "two", canInvite), first);
  // A company board prefers the active workspace, then the first one the user can invite to.
  assert.equal(leaderboardInviteScope(domain, scopes, "two", canInvite), active);
  assert.equal(leaderboardInviteScope(domain, scopes, null, canInvite), first);
  assert.equal(
    leaderboardInviteScope(domain, scopes, "two", (scope) => scope.id === "one"),
    first
  );
  assert.equal(leaderboardInviteScope(domain, [domain], "two", canInvite), undefined);
  // A workspace board the user can't invite to never falls back to another workspace.
  assert.equal(
    leaderboardInviteScope(first, scopes, "two", () => false),
    undefined
  );
  assert.equal(leaderboardInviteScope(undefined, scopes, "two", canInvite), undefined);
});
