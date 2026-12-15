const test = require("node:test");
const assert = require("node:assert/strict");

const {
  REPORT_INTERVAL_MS,
  createMeetingUsageMeter,
  isCloudMeteredMeeting,
} = require("../../src/helpers/meetingUsageMeter.js");

const HOUR = 3600;

function meterWithClock(t, report) {
  t.mock.timers.enable({ apis: ["setInterval"] });
  let clock = 1_700_000_000_000;
  const reports = [];
  const limitNotices = [];
  const meter = createMeetingUsageMeter({
    report:
      report ??
      (async (entry) => {
        reports.push(entry);
      }),
    onLimitReached: (meeting) => limitNotices.push(meeting),
    now: () => clock,
  });
  const advance = (ms) => {
    clock += ms;
    t.mock.timers.tick(ms);
  };
  return { meter, reports, limitNotices, advance };
}

test("a running meeting reports its total every five minutes and once more when it stops", async (t) => {
  const { meter, reports, advance } = meterWithClock(t);

  meter.start("recording-1");
  advance(REPORT_INTERVAL_MS);
  advance(REPORT_INTERVAL_MS);
  advance(90_500);
  await meter.stop("recording-1");
  advance(REPORT_INTERVAL_MS);

  assert.deepEqual(reports, [
    { sessionId: "recording-1", seconds: 300 },
    { sessionId: "recording-1", seconds: 600 },
    { sessionId: "recording-1", seconds: 690 },
  ]);
});

test("starting a recording twice keeps its first start, and stopping an unknown one sends nothing", async (t) => {
  const { meter, reports, advance } = meterWithClock(t);

  meter.start("recording-1");
  advance(60_000);
  meter.start("recording-1");
  await meter.stop("recording-2");
  await meter.stop("recording-1");

  assert.deepEqual(reports, [{ sessionId: "recording-1", seconds: 60 }]);
});

test("a report that fails never rejects the stop", async (t) => {
  const { meter, limitNotices } = meterWithClock(t, async () => {
    throw new Error("offline");
  });

  meter.start("recording-1");
  await assert.doesNotReject(meter.stop("recording-1"));
  assert.deepEqual(limitNotices, []);
});

test("the meeting that uses up the month's hours runs to its stop, and only then says so", async (t) => {
  const usedUp = { usedSeconds: 20 * HOUR + 900, limitSeconds: 20 * HOUR, resetAt: "2027-01-01" };
  const { meter, limitNotices, advance } = meterWithClock(t, async () => usedUp);

  meter.start("recording-1");
  advance(REPORT_INTERVAL_MS);
  advance(REPORT_INTERVAL_MS);
  assert.deepEqual(limitNotices, []);
  await meter.stop("recording-1");

  assert.deepEqual(limitNotices, [usedUp]);
});

test("a stop under the limit or on an unlimited plan says nothing", async (t) => {
  for (const meeting of [
    { usedSeconds: 3 * HOUR, limitSeconds: 5 * HOUR, resetAt: "2027-01-01" },
    { usedSeconds: 40 * HOUR, limitSeconds: -1, resetAt: "2027-01-01" },
  ]) {
    await t.test(`${meeting.usedSeconds}s of ${meeting.limitSeconds}s`, async (st) => {
      const { meter, limitNotices } = meterWithClock(st, async () => meeting);
      meter.start("recording-1");
      await meter.stop("recording-1");
      assert.deepEqual(limitNotices, []);
    });
  }
});

test("only Note Recording on OpenWhispr Cloud is metered", () => {
  assert.equal(isCloudMeteredMeeting({ mode: "openwhispr", provider: "openai-realtime" }), true);
  for (const options of [
    { mode: "byok", provider: "deepgram-realtime" },
    { mode: "enterprise", provider: "enterprise-realtime" },
    { provider: "local", localProvider: "whisper" },
    undefined,
  ]) {
    assert.equal(isCloudMeteredMeeting(options), false);
  }
});
