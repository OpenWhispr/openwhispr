const test = require("node:test");
const assert = require("node:assert/strict");
const {
  createMeetingParticipantNotifier,
  classifyMeetingJoinUrl,
  parseHelperJson,
  runNativeHelper,
} = require("../../src/helpers/meetingParticipantNotifier");

test("classifyMeetingJoinUrl identifies Zoom, Teams, and unsupported clients", () => {
  assert.deepEqual(classifyMeetingJoinUrl("https://us02web.zoom.us/j/12345678901?pwd=abc"), {
    supported: true,
    client: "zoom",
    meetingId: "12345678901",
  });
  assert.deepEqual(classifyMeetingJoinUrl("https://zoom.us/w/987654321"), {
    supported: true,
    client: "zoom",
    meetingId: "987654321",
  });
  assert.deepEqual(classifyMeetingJoinUrl("https://teams.microsoft.com/l/meetup-join/abc123"), {
    supported: true,
    client: "teams",
    meetingId: null,
  });
  assert.deepEqual(classifyMeetingJoinUrl("https://teams.live.com/meet/934123456"), {
    supported: true,
    client: "teams",
    meetingId: null,
  });
  assert.deepEqual(classifyMeetingJoinUrl("https://meet.google.com/abc-defg-hij"), {
    supported: false,
    clientHint: "google-meet",
  });
  assert.deepEqual(classifyMeetingJoinUrl("https://acme.webex.com/meet/jdoe"), {
    supported: false,
    clientHint: "webex",
  });
  assert.equal(classifyMeetingJoinUrl(""), null);
  assert.equal(classifyMeetingJoinUrl("not-a-url"), null);
});

test("parseHelperJson extracts the last valid JSON line from helper output", () => {
  assert.deepEqual(parseHelperJson('warning\n{"status":"posted","client":"zoom"}\n'), {
    status: "posted",
    client: "zoom",
  });
  assert.equal(parseHelperJson("not json"), null);
});

test("posts automatically to Zoom passing meeting metadata via stdin JSON, never CLI argv", async () => {
  const calls = [];
  const notifier = createMeetingParticipantNotifier({
    platform: "darwin",
    resolveBinaryPath: () => "/fake/macos-meeting-chat",
    runHelper: async (opts) => {
      calls.push(opts);
      if (opts.args.includes("--probe")) {
        return { aborted: false, parsed: { status: "probe", client: "zoom", state: "joined" } };
      }
      return { aborted: false, parsed: { status: "posted", client: "zoom" } };
    },
    logger: null,
  });

  const result = await notifier.attemptAutomaticNotice({
    event: {
      summary: "Confidential Board Sync",
      hangout_link: "https://us02web.zoom.us/j/88412345678?pwd=xyz",
    },
    noticeText: "I’m using OpenWhispr to transcribe this meeting.",
  });

  assert.deepEqual(result, {
    status: "posted",
    method: "posted-by-openwhispr",
    client: "zoom",
  });
  assert.equal(calls.length, 2);
  assert.deepEqual(calls[0].args, ["--probe", "--client", "zoom", "--stdin-json"]);
  assert.deepEqual(JSON.parse(calls[0].stdinText), {
    meetingId: "88412345678",
    title: "Confidential Board Sync",
  });
  assert.ok(!calls[1].args.join(" ").includes("Confidential"));
  assert.ok(!calls[1].args.join(" ").includes("88412345678"));
  assert.deepEqual(JSON.parse(calls[1].stdinText), {
    notice: "I’m using OpenWhispr to transcribe this meeting.",
    meetingId: "88412345678",
    title: "Confidential Board Sync",
  });
});

test("skips automatic posting for Google Meet calendar invites without touching Zoom or Teams", async () => {
  let called = false;
  const notifier = createMeetingParticipantNotifier({
    platform: "darwin",
    resolveBinaryPath: () => "/fake/macos-meeting-chat",
    runHelper: async () => {
      called = true;
      return { aborted: false, parsed: { status: "posted", client: "zoom" } };
    },
    logger: null,
  });

  const result = await notifier.attemptAutomaticNotice({
    event: { hangout_link: "https://meet.google.com/abc-defg-hij" },
    noticeText: "Notice",
  });

  assert.equal(called, false);
  assert.deepEqual(result, {
    status: "fallback",
    reason: "unsupported_client",
    client: "google-meet",
  });
});

test("without a calendar link probes both Zoom and Teams and falls back on ambiguity", async () => {
  const notifier = createMeetingParticipantNotifier({
    platform: "darwin",
    resolveBinaryPath: () => "/fake/macos-meeting-chat",
    runHelper: async ({ args }) => {
      const client = args[args.indexOf("--client") + 1];
      return { aborted: false, parsed: { status: "probe", client, state: "joined" } };
    },
    logger: null,
  });

  const result = await notifier.attemptAutomaticNotice({
    event: null,
    noticeText: "Notice",
  });

  assert.deepEqual(result, {
    status: "fallback",
    reason: "ambiguous_meeting",
    client: null,
  });
});

test("dual-probe unavailable reports chat_unavailable and unknown probe states never post", async () => {
  let postCalled = false;
  const unavailableNotifier = createMeetingParticipantNotifier({
    platform: "darwin",
    resolveBinaryPath: () => "/fake/macos-meeting-chat",
    runHelper: async ({ args }) => {
      if (args.includes("--post")) postCalled = true;
      return { aborted: false, parsed: null };
    },
    logger: null,
  });
  assert.deepEqual(
    await unavailableNotifier.attemptAutomaticNotice({ event: null, noticeText: "Notice" }),
    { status: "fallback", reason: "chat_unavailable", client: null }
  );

  const unknownStateNotifier = createMeetingParticipantNotifier({
    platform: "darwin",
    resolveBinaryPath: () => "/fake/macos-meeting-chat",
    runHelper: async ({ args }) => {
      if (args.includes("--post")) postCalled = true;
      return { aborted: false, parsed: { status: "probe", client: "zoom", state: "mystery" } };
    },
    logger: null,
  });
  assert.deepEqual(
    await unknownStateNotifier.attemptAutomaticNotice({
      event: { hangout_link: "https://zoom.us/j/123456789" },
      noticeText: "Notice",
    }),
    { status: "fallback", reason: "chat_unavailable", client: "zoom" }
  );
  assert.equal(postCalled, false);
});

test("without a calendar link targets the single joined desktop client and posts", async () => {
  const calls = [];
  const notifier = createMeetingParticipantNotifier({
    platform: "win32",
    resolveBinaryPath: () => "C:\\bin\\windows-meeting-chat.exe",
    runHelper: async ({ args }) => {
      calls.push(args);
      const client = args[args.indexOf("--client") + 1];
      if (args.includes("--probe")) {
        return {
          aborted: false,
          parsed: {
            status: "probe",
            client,
            state: client === "teams" ? "joined" : "not_in_meeting",
          },
        };
      }
      return { aborted: false, parsed: { status: "posted", client } };
    },
    logger: null,
  });

  const result = await notifier.attemptAutomaticNotice({
    event: null,
    noticeText: "Notice",
  });

  assert.deepEqual(result, {
    status: "posted",
    method: "posted-by-openwhispr",
    client: "teams",
  });
  assert.equal(calls.filter((a) => a.includes("--post")).length, 1);
});

test("waits through lobby until joined, then posts automatically", async () => {
  let probeCount = 0;
  let fakeNow = 0;
  const statuses = [];
  const notifier = createMeetingParticipantNotifier({
    platform: "darwin",
    resolveBinaryPath: () => "/fake/macos-meeting-chat",
    now: () => fakeNow,
    sleep: async (ms) => {
      fakeNow += ms;
      return true;
    },
    lobbyWaitMs: 5000,
    lobbyPollMs: 1000,
    runHelper: async ({ args }) => {
      if (args.includes("--probe")) {
        probeCount++;
        return {
          aborted: false,
          parsed: {
            status: "probe",
            client: "zoom",
            state: probeCount >= 3 ? "joined" : "lobby",
          },
        };
      }
      return { aborted: false, parsed: { status: "posted", client: "zoom" } };
    },
    logger: null,
  });

  const result = await notifier.attemptAutomaticNotice({
    event: { hangout_link: "https://zoom.us/j/123456789" },
    noticeText: "Notice",
    onStatus: (s) => statuses.push(s),
  });

  assert.deepEqual(result, {
    status: "posted",
    method: "posted-by-openwhispr",
    client: "zoom",
  });
  assert.deepEqual(statuses, [
    { phase: "waiting-lobby", client: "zoom" },
    { phase: "posting", client: "zoom" },
  ]);
});

test("returns lobby_waiting without posting when lobby timeout expires", async () => {
  let fakeNow = 0;
  let posted = false;
  const notifier = createMeetingParticipantNotifier({
    platform: "darwin",
    resolveBinaryPath: () => "/fake/macos-meeting-chat",
    now: () => fakeNow,
    sleep: async (ms) => {
      fakeNow += ms;
      return true;
    },
    lobbyWaitMs: 2500,
    lobbyPollMs: 1000,
    runHelper: async ({ args }) => {
      if (args.includes("--post")) posted = true;
      return { aborted: false, parsed: { status: "probe", client: "zoom", state: "lobby" } };
    },
    logger: null,
  });

  const result = await notifier.attemptAutomaticNotice({
    event: { hangout_link: "https://zoom.us/j/123456789" },
    noticeText: "Notice",
  });

  assert.equal(posted, false);
  assert.deepEqual(result, {
    status: "fallback",
    reason: "lobby_waiting",
    client: "zoom",
  });
});

test("preserves specific post-time fallback reasons and treats post timeout as delivery_uncertain", async () => {
  for (const reason of [
    "permission_denied",
    "chat_disabled",
    "private_chat_only",
    "draft_present",
    "delivery_uncertain",
  ]) {
    const notifier = createMeetingParticipantNotifier({
      platform: "darwin",
      resolveBinaryPath: () => "/fake/macos-meeting-chat",
      runHelper: async ({ args }) => {
        if (args.includes("--probe")) {
          return { aborted: false, parsed: { status: "probe", client: "zoom", state: "joined" } };
        }
        return { aborted: false, parsed: { status: "fallback", client: "zoom", reason } };
      },
      logger: null,
    });
    const res = await notifier.attemptAutomaticNotice({
      event: { hangout_link: "https://zoom.us/j/123456789" },
      noticeText: "Notice",
    });
    assert.deepEqual(res, { status: "fallback", reason, client: "zoom" });
  }

  const timedOutNotifier = createMeetingParticipantNotifier({
    platform: "darwin",
    resolveBinaryPath: () => "/fake/macos-meeting-chat",
    runHelper: async ({ args }) => {
      if (args.includes("--probe")) {
        return { aborted: false, parsed: { status: "probe", client: "zoom", state: "joined" } };
      }
      return { aborted: false, timedOut: true, parsed: null };
    },
    logger: null,
  });
  const timedOut = await timedOutNotifier.attemptAutomaticNotice({
    event: { hangout_link: "https://zoom.us/j/123456789" },
    noticeText: "Notice",
  });
  assert.deepEqual(timedOut, {
    status: "fallback",
    reason: "delivery_uncertain",
    client: "zoom",
  });
});

test("returns cancelled immediately when AbortSignal aborts during lobby wait", async () => {
  const controller = new AbortController();
  const notifier = createMeetingParticipantNotifier({
    platform: "darwin",
    resolveBinaryPath: () => "/fake/macos-meeting-chat",
    sleep: async (_ms, signal) => {
      controller.abort();
      return !signal?.aborted;
    },
    runHelper: async () => ({
      aborted: false,
      parsed: { status: "probe", client: "teams", state: "lobby" },
    }),
    logger: null,
  });

  const res = await notifier.attemptAutomaticNotice({
    event: { hangout_link: "https://teams.microsoft.com/l/meetup-join/abc" },
    noticeText: "Notice",
    signal: controller.signal,
  });

  assert.deepEqual(res, { status: "cancelled" });
});

test("re-checks beforePost after lobby admission and skips --post when policy changes", async () => {
  for (const [checkResult, expected] of [
    [{ ok: false }, { status: "cancelled" }],
    [{ ok: false, notRequired: true }, { status: "not_required" }],
  ]) {
    let probes = 0;
    let postCalls = 0;
    const notifier = createMeetingParticipantNotifier({
      platform: "darwin",
      resolveBinaryPath: () => "/fake/macos-meeting-chat",
      sleep: async () => true,
      runHelper: async ({ args }) => {
        if (args.includes("--probe")) {
          probes += 1;
          return {
            aborted: false,
            parsed: { status: "probe", client: "zoom", state: probes === 1 ? "lobby" : "joined" },
          };
        }
        postCalls += 1;
        return { aborted: false, parsed: { status: "posted", client: "zoom" } };
      },
      logger: null,
    });

    const res = await notifier.attemptAutomaticNotice({
      event: { hangout_link: "https://zoom.us/j/123456789" },
      noticeText: "Notice",
      beforePost: async () => checkResult,
    });
    assert.deepEqual(res, expected);
    assert.equal(postCalls, 0);
  }
});

test("returns unsupported_platform when native helper binary is unavailable", async () => {
  const notifier = createMeetingParticipantNotifier({
    platform: "linux",
    resolveBinaryPath: () => null,
    logger: null,
  });

  const res = await notifier.attemptAutomaticNotice({
    event: null,
    noticeText: "Notice",
  });
  assert.deepEqual(res, {
    status: "fallback",
    reason: "unsupported_platform",
    client: null,
  });
});

test("runNativeHelper handles early-exiting child (EPIPE), spawn error, timeout, and AbortSignal", async () => {
  // Early-exiting child that closes before reading large stdin payload must not crash with EPIPE.
  const epipeRes = await runNativeHelper({
    binaryPath: process.execPath,
    args: ["-e", 'console.log(JSON.stringify({status:"fallback",reason:"permission_denied"}))'],
    stdinText: "x".repeat(128 * 1024),
    timeoutMs: 3000,
  });
  assert.equal(epipeRes.aborted, false);
  assert.deepEqual(epipeRes.parsed, { status: "fallback", reason: "permission_denied" });

  // Spawn ENOENT resolves cleanly without throwing.
  const enoentRes = await runNativeHelper({
    binaryPath: "/nonexistent/openwhispr-meeting-chat-binary",
    args: ["--probe"],
    timeoutMs: 2000,
  });
  assert.equal(enoentRes.parsed, null);
  assert.ok(enoentRes.error);

  // Timeout terminates slow helper cleanly.
  const timeoutRes = await runNativeHelper({
    binaryPath: process.execPath,
    args: ["-e", "setTimeout(() => {}, 10000)"],
    timeoutMs: 80,
  });
  assert.equal(timeoutRes.timedOut, true);

  // AbortSignal terminates live helper cleanly.
  const controller = new AbortController();
  const pending = runNativeHelper({
    binaryPath: process.execPath,
    args: ["-e", "setTimeout(() => {}, 10000)"],
    timeoutMs: 5000,
    signal: controller.signal,
  });
  setTimeout(() => controller.abort(), 30);
  const abortedRes = await pending;
  assert.equal(abortedRes.aborted, true);
});
