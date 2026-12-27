const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { createMeetingAuditLog } = require("../../src/helpers/meetingAuditLog");

// #3029: a managed device keeps a local JSON Lines record of meeting recordings
// for IT's log collector, with no titles, names or transcript content.

const FIELDS = [
  "ts",
  "event",
  "sessionId",
  "noteId",
  "trigger",
  "reason",
  "durationSec",
  "participantsNotified",
  "notificationMethod",
  "externalAttendees",
  "appVersion",
  "deviceUser",
];
const START = Date.parse("2026-11-11T09:00:00.000Z");

let userData;
test.beforeEach(() => {
  userData = fs.mkdtempSync(path.join(os.tmpdir(), "meeting-audit-"));
});
test.afterEach(() => fs.rmSync(userData, { recursive: true, force: true }));

function harness({ enabled = true, configuredPath = null, deviceUser = "jdoe" } = {}) {
  const clock = { now: START };
  const state = { enabled, configuredPath };
  const timers = [];
  const warnings = [];
  const log = createMeetingAuditLog({
    isEnabled: () => state.enabled,
    getConfiguredPath: () => state.configuredPath,
    userDataPath: userData,
    appVersion: "1.11.1",
    deviceUser,
    logger: { warn: (message, meta) => warnings.push({ message, meta }) },
    now: () => clock.now,
    setInterval: (callback) => {
      const timer = { callback };
      timers.push(timer);
      return timer;
    },
    clearInterval: () => {},
  });
  return { log, clock, state, timers, warnings };
}

const marker = () => path.join(userData, "meeting-audit-session.json");
const lines = (dir = path.join(userData, "audit")) =>
  fs
    .readdirSync(dir)
    .filter((name) => name.endsWith(".jsonl"))
    .sort()
    .flatMap((name) => fs.readFileSync(path.join(dir, name), "utf8").trim().split("\n"))
    .map((line) => JSON.parse(line));

test("a started and stopped recording writes one line each, with no content fields", async () => {
  const { log, clock } = harness();
  log.recordingStarted({ sessionId: "s1", noteId: 42, trigger: "hotkey" });
  clock.now = START + 125_400;
  log.recordingStopped({ sessionId: "s1", reason: "user" });
  await log.flush();

  const [started, stopped] = lines();
  for (const entry of [started, stopped]) assert.deepEqual(Object.keys(entry), FIELDS);
  assert.deepEqual(started, {
    ts: "2026-11-11T09:00:00.000Z",
    event: "recording.started",
    sessionId: "s1",
    noteId: 42,
    trigger: "hotkey",
    reason: null,
    durationSec: null,
    participantsNotified: null,
    notificationMethod: null,
    externalAttendees: null,
    appVersion: "1.11.1",
    deviceUser: "jdoe",
  });
  assert.equal(stopped.event, "recording.stopped");
  assert.equal(stopped.reason, "user");
  assert.equal(stopped.durationSec, 125);
  assert.equal(stopped.noteId, 42);
  assert.deepEqual(fs.readdirSync(path.join(userData, "audit")), [
    "meeting-audit-jdoe-2026-11-11.jsonl",
  ]);
  assert.equal(fs.existsSync(marker()), false);
});

test("nothing is written while the device is unmanaged", async () => {
  const { log } = harness({ enabled: false });
  log.recordingStarted({ sessionId: "s1", noteId: 1, trigger: "tray" });
  log.recordingStopped({ sessionId: "s1", reason: "user" });
  log.recordingRefused({ noteId: null, trigger: "tray", reason: "POLICY_UNRESOLVABLE" });
  await log.flush();
  assert.equal(fs.existsSync(path.join(userData, "audit")), false);
});

test("only a recognized announcement method is recorded on its own start", async () => {
  const { log } = harness();
  for (const method of ["told-by-member", "arbitrary content"]) {
    log.recordingStarted({ sessionId: "s1", notificationMethod: method });
    log.recordingStopped({ sessionId: "s1", reason: "user" });
  }
  await log.flush();
  assert.deepEqual(
    lines().map(({ participantsNotified, notificationMethod }) => [
      participantsNotified,
      notificationMethod,
    ]),
    [
      [true, "told-by-member"],
      [null, null],
      [null, null],
      [null, null],
    ]
  );
});

test("a refusal records its trigger and policy code", async () => {
  const { log } = harness();
  log.recordingRefused({
    noteId: null,
    trigger: "pill",
    reason: "POLICY_MEETING_RECORDING_DISABLED",
  });
  await log.flush();
  const [refused] = lines();
  assert.equal(refused.event, "recording.refused");
  assert.equal(refused.trigger, "pill");
  assert.equal(refused.reason, "POLICY_MEETING_RECORDING_DISABLED");
  assert.equal(refused.sessionId, null);
});

// A local transcription choice the policy refuses is reported with its own code.
test("a refused local model choice keeps its policy code", async () => {
  const { log } = harness();
  const codes = ["POLICY_APP_VERSION_BLOCKED", "POLICY_LOCAL_MODE_BLOCKED", "POLICY_MODEL_BLOCKED"];
  for (const reason of codes) log.recordingRefused({ noteId: 3, trigger: "record-button", reason });
  await log.flush();
  assert.deepEqual(
    lines().map((entry) => entry.reason),
    codes
  );
});

test("a start the device or product policy blocks keeps its code", async () => {
  const { log } = harness();
  log.recordingRefused({ noteId: 4, trigger: "hotkey", reason: "DEVICE_POLICY_BLOCKED" });
  await log.flush();
  assert.equal(lines()[0].reason, "DEVICE_POLICY_BLOCKED");
});

test("a stop is written beside its start after the policy or AuditLogPath changes", async () => {
  const custom = path.join(userData, "it-collector");
  const { log, state } = harness({ configuredPath: custom });
  log.recordingStarted({ sessionId: "s1", noteId: 7, trigger: "prompt" });
  state.enabled = false;
  state.configuredPath = path.join(userData, "elsewhere");
  log.recordingStopped({ sessionId: "s1", reason: "policy" });
  await log.flush();
  assert.equal(fs.existsSync(state.configuredPath), false);
  assert.deepEqual(
    lines(custom).map((entry) => [entry.event, entry.reason]),
    [
      ["recording.started", null],
      ["recording.stopped", "policy"],
    ]
  );
});

test("an absolute AuditLogPath is used; a relative one falls back to the default and warns", async () => {
  const custom = path.join(userData, "it-collector");
  const { log, state, warnings } = harness({ configuredPath: custom });
  log.recordingRefused({ noteId: null, trigger: "tray", reason: "POLICY_UNRESOLVABLE" });
  state.configuredPath = "relative/audit";
  log.recordingRefused({ noteId: null, trigger: "tray", reason: "POLICY_UNRESOLVABLE" });
  log.recordingRefused({ noteId: null, trigger: "tray", reason: "POLICY_UNRESOLVABLE" });
  await log.flush();
  assert.equal(lines(custom).length, 1);
  assert.equal(lines().length, 2);
  assert.equal(warnings.length, 1);
});

const day = (offset) => new Date(START - offset * 86_400_000).toISOString().slice(0, 10);

test("rotation keeps the user's 90 newest daily files and leaves other files alone", async () => {
  const dir = path.join(userData, "audit");
  fs.mkdirSync(dir);
  for (let offset = 1; offset <= 95; offset += 1)
    fs.writeFileSync(path.join(dir, `meeting-audit-jdoe-${day(offset)}.jsonl`), "{}\n");
  fs.writeFileSync(path.join(dir, `meeting-audit-asmith-${day(95)}.jsonl`), "{}\n");
  fs.writeFileSync(path.join(dir, "collector-state.json"), "{}");

  const { log } = harness();
  log.recordingRefused({ noteId: null, trigger: "tray", reason: "POLICY_UNRESOLVABLE" });
  await log.flush();

  const kept = fs.readdirSync(dir);
  assert.equal(kept.filter((name) => name.startsWith("meeting-audit-jdoe-")).length, 90);
  assert.ok(kept.includes(`meeting-audit-jdoe-${day(0)}.jsonl`));
  assert.ok(kept.includes(`meeting-audit-jdoe-${day(89)}.jsonl`));
  assert.ok(!kept.includes(`meeting-audit-jdoe-${day(90)}.jsonl`));
  assert.ok(kept.includes(`meeting-audit-asmith-${day(95)}.jsonl`));
  assert.ok(kept.includes("collector-state.json"));
});

// Another user of a shared folder could plant future-dated names to push this user's files out.
test("rotation ignores future-dated names, keeping the user's real files", async () => {
  const dir = path.join(userData, "audit");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, `meeting-audit-jdoe-${day(1)}.jsonl`), "{}\n");
  for (let index = 1; index <= 90; index += 1)
    fs.writeFileSync(
      path.join(dir, `meeting-audit-jdoe-9999-01-${String(index).padStart(2, "0")}.jsonl`),
      ""
    );

  const { log } = harness();
  log.recordingRefused({ noteId: null, trigger: "tray", reason: "POLICY_UNRESOLVABLE" });
  await log.flush();

  const kept = fs.readdirSync(dir);
  assert.ok(kept.includes(`meeting-audit-jdoe-${day(1)}.jsonl`));
  assert.ok(kept.includes(`meeting-audit-jdoe-${day(0)}.jsonl`));
});

// macOS has no protected_hardlinks, so another user can hard-link this user's files
// under newer names; those links must not count toward the 90 kept.
test("rotation ignores hard links, keeping the user's real files", async () => {
  const dir = path.join(userData, "audit");
  fs.mkdirSync(dir);
  const name = (offset) => path.join(dir, `meeting-audit-jdoe-${day(offset)}.jsonl`);
  for (let offset = 41; offset <= 130; offset += 1) fs.writeFileSync(name(offset), "{}\n");
  for (let offset = 1; offset <= 40; offset += 1) fs.linkSync(name(130), name(offset));

  const { log } = harness();
  log.recordingRefused({ noteId: null, trigger: "tray", reason: "POLICY_UNRESOLVABLE" });
  await log.flush();

  for (let offset = 41; offset <= 130; offset += 1)
    assert.ok(fs.existsSync(name(offset)), day(offset));
});

// A device-wide AuditLogPath is shared by every OS user on the device.
test("users sharing an AuditLogPath each write their own daily file", async () => {
  const shared = path.join(userData, "shared");
  for (const deviceUser of ["jdoe", "asmith"]) {
    const { log } = harness({ configuredPath: shared, deviceUser });
    log.recordingRefused({ noteId: null, trigger: "hotkey", reason: "POLICY_UNRESOLVABLE" });
    await log.flush();
  }
  assert.deepEqual(fs.readdirSync(shared).sort(), [
    "meeting-audit-asmith-2026-11-11.jsonl",
    "meeting-audit-jdoe-2026-11-11.jsonl",
  ]);
});

// A folder whose files can't be deleted, though today's file still takes appends.
test(
  "a rotation that can't delete a file still keeps the open-session marker",
  {
    skip:
      process.platform === "win32"
        ? "Windows has no POSIX file modes"
        : process.getuid?.() === 0 && "root ignores file modes",
  },
  async () => {
    const dir = path.join(userData, "audit");
    fs.mkdirSync(dir);
    for (let offset = 0; offset <= 91; offset += 1)
      fs.writeFileSync(path.join(dir, `meeting-audit-jdoe-${day(offset)}.jsonl`), "{}\n");
    fs.chmodSync(dir, 0o555);
    try {
      const { log, warnings } = harness();
      log.recordingStarted({ sessionId: "s1", noteId: 1, trigger: "hotkey" });
      await log.flush();
      assert.equal(JSON.parse(fs.readFileSync(marker(), "utf8")).sessionId, "s1");
      assert.equal(warnings.length, 1);
    } finally {
      fs.chmodSync(dir, 0o755);
    }
  }
);

test("an unwritable path never throws into the recording and warns once", async () => {
  const blocked = path.join(userData, "not-a-folder");
  fs.writeFileSync(blocked, "");
  const { log, warnings } = harness({ configuredPath: blocked });
  assert.doesNotThrow(() => {
    log.recordingStarted({ sessionId: "s1", noteId: 1, trigger: "hotkey" });
    log.recordingStopped({ sessionId: "s1", reason: "user" });
    log.recordingRefused({ noteId: null, trigger: "hotkey", reason: "POLICY_UNRESOLVABLE" });
  });
  await log.flush();
  assert.equal(warnings.length, 1);
});

// The lifecycle calls the log after capture has started and before it stops, and
// before-quit calls it after preventDefault, so a throw would orphan capture or
// hang the quit.
test("a dependency that throws never reaches the recording or the quit, and warns once", async () => {
  const { log, state, clock, warnings } = harness();
  let clockFails = false;
  Object.defineProperty(clock, "now", {
    get() {
      if (clockFails) throw new Error("clock failed");
      return START;
    },
  });

  state.configuredPath = { not: "a path" };
  assert.doesNotThrow(() => log.recordingStarted({ sessionId: "s1", noteId: 1, trigger: "tray" }));
  assert.doesNotThrow(() =>
    log.recordingRefused({ noteId: 1, trigger: "tray", reason: "POLICY_UNRESOLVABLE" })
  );
  state.configuredPath = null;

  log.recordingStarted({ sessionId: "s2", noteId: 2, trigger: "tray" });
  clockFails = true;
  assert.doesNotThrow(() => log.recordingStopped({ sessionId: "s2", reason: "user" }));
  clockFails = false;

  log.recordingStarted({ sessionId: "s3", noteId: 3, trigger: "tray" });
  clockFails = true;
  let quit;
  assert.doesNotThrow(() => {
    quit = log.closeOpenSession();
  });
  await quit;
  assert.deepEqual(
    warnings.map((warning) => warning.message),
    ["Meeting audit log failed"]
  );
});

test("a recording the app never stopped is closed on the next launch at its last checkpoint", async () => {
  const first = harness();
  first.log.recordingStarted({ sessionId: "s1", noteId: 9, trigger: "calendar-join" });
  first.clock.now = START + 90_000;
  first.timers[0].callback();
  await first.log.flush();

  const relaunch = harness();
  relaunch.clock.now = START + 3_600_000;
  relaunch.log.recoverInterrupted();
  await relaunch.log.flush();

  const [, stopped] = lines();
  assert.equal(stopped.event, "recording.stopped");
  assert.equal(stopped.sessionId, "s1");
  assert.equal(stopped.noteId, 9);
  assert.equal(stopped.reason, "interrupted");
  assert.equal(stopped.durationSec, 90);
  assert.equal(stopped.ts, "2026-11-11T09:01:30.000Z");
  assert.equal(fs.existsSync(marker()), false);

  relaunch.log.recoverInterrupted();
  await relaunch.log.flush();
  assert.equal(lines().length, 2);
});

// A power cut can leave the marker empty: it must not cost later recordings theirs.
// A marker that doesn't parse, or parses without what a stop line needs, can't be
// closed; keeping it would leave every later recording without crash recovery.
test("a marker that can't be closed is dropped, so the next recording's crash still closes", async () => {
  // Each lacks one thing a stop line needs; its checkpoint is recent, so only
  // that check can drop it. The relative folder can't be created if unchecked.
  const dir = path.join(userData, "audit");
  const complete = { sessionId: "s0", dir, startedAt: START, lastSeenAt: START };
  const lacking = [
    { ...complete, sessionId: undefined },
    { ...complete, dir: undefined },
    { ...complete, dir: "relative\0audit" },
    { ...complete, startedAt: undefined },
    { ...complete, lastSeenAt: undefined },
  ].map((fields) => JSON.stringify(fields));
  for (const text of ["", "{}", ...lacking]) {
    fs.rmSync(path.join(userData, "audit"), { recursive: true, force: true });
    fs.writeFileSync(marker(), text);
    const first = harness();
    first.log.recoverInterrupted();
    first.log.recordingStarted({ sessionId: "s2", noteId: 4, trigger: "tray" });
    await first.log.flush();
    assert.equal(first.warnings.length, 1, JSON.stringify(text));

    const relaunch = harness();
    relaunch.log.recoverInterrupted();
    await relaunch.log.flush();

    assert.deepEqual(
      lines().map((line) => [line.sessionId, line.event, line.reason]),
      [
        ["s2", "recording.started", null],
        ["s2", "recording.stopped", "interrupted"],
      ],
      JSON.stringify(text)
    );
    assert.equal(fs.existsSync(marker()), false);
  }
});

test("a stop whose line can't be written is recovered with its own reason and time", async () => {
  const first = harness();
  first.log.recordingStarted({ sessionId: "s1", noteId: 3, trigger: "hotkey" });
  await first.log.flush();
  const dir = path.join(userData, "audit");
  const [file] = fs.readdirSync(dir).filter((name) => name.endsWith(".jsonl"));
  fs.chmodSync(path.join(dir, file), 0o444);
  first.clock.now = START + 40_000;
  first.log.recordingStopped({ sessionId: "s1", reason: "user" });
  await first.log.flush();
  fs.chmodSync(path.join(dir, file), 0o644);
  assert.equal(lines().length, 1);

  const relaunch = harness();
  relaunch.log.recoverInterrupted();
  await relaunch.log.flush();
  const [, stopped] = lines();
  assert.equal(stopped.reason, "user");
  assert.equal(stopped.durationSec, 40);
  assert.equal(stopped.ts, "2026-11-11T09:00:40.000Z");
  assert.equal(fs.existsSync(marker()), false);
});

test("a stop whose line can't be written is written before the next recording starts", async () => {
  const { log, clock } = harness();
  log.recordingStarted({ sessionId: "s1", noteId: 3, trigger: "hotkey" });
  await log.flush();
  const dir = path.join(userData, "audit");
  const [file] = fs.readdirSync(dir).filter((name) => name.endsWith(".jsonl"));
  fs.chmodSync(path.join(dir, file), 0o444);
  clock.now = START + 40_000;
  log.recordingStopped({ sessionId: "s1", reason: "user" });
  await log.flush();
  fs.chmodSync(path.join(dir, file), 0o644);
  assert.equal(lines().length, 1);
  clock.now = START + 60_000;
  log.recordingStarted({ sessionId: "s2", noteId: 4, trigger: "hotkey" });
  await log.flush();
  assert.deepEqual(
    lines().map(({ event, sessionId, reason, ts }) => [event, sessionId, reason, ts]),
    [
      ["recording.started", "s1", null, "2026-11-11T09:00:00.000Z"],
      ["recording.stopped", "s1", "user", "2026-11-11T09:00:40.000Z"],
      ["recording.started", "s2", null, "2026-11-11T09:01:00.000Z"],
    ]
  );
});

// One attempt: a stop that can't be written still drops the marker, so it never
// holds up later recordings; the start line shows the recording didn't end cleanly.
test("an interrupted stop the launch can't write is dropped, with a warning", async () => {
  const blocked = path.join(userData, "audit");
  fs.writeFileSync(blocked, "");
  fs.writeFileSync(
    marker(),
    JSON.stringify({ sessionId: "s0", dir: blocked, startedAt: START, lastSeenAt: START })
  );
  const relaunch = harness();
  relaunch.log.recoverInterrupted();
  await relaunch.log.flush();
  assert.equal(relaunch.warnings.length, 1);
  assert.equal(fs.existsSync(marker()), false);
});

test("values outside the known sets are written as null", async () => {
  const { log } = harness();
  log.recordingStarted({ sessionId: "s1", noteId: "42", trigger: "Board meeting notes" });
  log.recordingStopped({ sessionId: "s1", reason: "the CEO asked" });
  log.recordingRefused({ noteId: 1.5, trigger: "somewhere", reason: "free text" });
  await log.flush();
  for (const entry of lines()) {
    assert.equal(entry.noteId, null);
    assert.equal(entry.trigger, null);
    assert.equal(entry.reason, null);
  }
});

test("a quit closes a live recording as app-quit, and does nothing otherwise", async () => {
  const { log, clock } = harness();
  await log.closeOpenSession();
  log.recordingStarted({ sessionId: "s1", noteId: 5, trigger: "tray" });
  clock.now = START + 60_000;
  await log.closeOpenSession();
  log.recordingStopped({ sessionId: "s1", reason: "window-lost" });
  await log.flush();
  assert.deepEqual(
    lines().map((entry) => [entry.event, entry.reason, entry.durationSec]),
    [
      ["recording.started", null, null],
      ["recording.stopped", "app-quit", 60],
    ]
  );
  assert.equal(fs.existsSync(marker()), false);
});

// Every user of a shared AuditLogPath can create files in it, so another user could
// plant this user's daily file as a link to a file of theirs.
test("a daily file planted as a symlink or hard link is refused, and its line goes to the default folder", async () => {
  const shared = path.join(userData, "shared");
  fs.mkdirSync(shared);
  const target = path.join(userData, "shell-profile");
  fs.writeFileSync(target, "original\n");
  const daily = path.join(shared, "meeting-audit-jdoe-2026-11-11.jsonl");
  // Windows has no O_NOFOLLOW, so there the folder's ACLs keep symlinks out.
  const plants = process.platform === "win32" ? [fs.linkSync] : [fs.symlinkSync, fs.linkSync];
  for (const plant of plants) {
    fs.rmSync(daily, { force: true });
    plant(target, daily);
    const { log, warnings } = harness({ configuredPath: shared });
    log.recordingRefused({ noteId: null, trigger: "hotkey", reason: "POLICY_UNRESOLVABLE" });
    await log.flush();
    assert.equal(fs.readFileSync(target, "utf8"), "original\n", plant.name);
    assert.equal(warnings.length, 1, plant.name);
  }
  assert.equal(lines().length, plants.length);
});

// A FIFO planted as the daily file would otherwise hold the open, and every
// write queued behind it, until someone read it.
test(
  "a daily file planted as a FIFO is refused at once, and later writes still land",
  { skip: process.platform === "win32" && "Windows has no FIFOs in the file system" },
  async () => {
    const shared = path.join(userData, "shared");
    fs.mkdirSync(shared);
    const daily = path.join(shared, "meeting-audit-jdoe-2026-11-11.jsonl");
    require("node:child_process").execFileSync("mkfifo", [daily]);
    const { log, warnings, clock } = harness({ configuredPath: shared });
    log.recordingRefused({ noteId: null, trigger: "hotkey", reason: "POLICY_UNRESOLVABLE" });
    await log.flush();
    assert.equal(warnings.length, 1);
    clock.now += 24 * 60 * 60 * 1000;
    log.recordingRefused({ noteId: null, trigger: "hotkey", reason: "POLICY_UNRESOLVABLE" });
    await log.flush();
    assert.equal(fs.readdirSync(shared).length, 2);
  }
);

// The owner check needs a file another user owns; stubbing process.getuid makes
// this user's own files read as someone else's.
test(
  "a daily file another user owns is refused, leaving it untouched",
  { skip: !process.getuid && "Windows has no file owner uid" },
  async () => {
    const dir = path.join(userData, "audit");
    fs.mkdirSync(dir);
    const daily = path.join(dir, "meeting-audit-jdoe-2026-11-11.jsonl");
    fs.writeFileSync(daily, "planted\n");
    const realGetuid = process.getuid;
    process.getuid = () => realGetuid() + 1;
    try {
      const { log, warnings } = harness();
      log.recordingRefused({ noteId: null, trigger: "hotkey", reason: "POLICY_UNRESOLVABLE" });
      await log.flush();
      assert.equal(fs.readFileSync(daily, "utf8"), "planted\n");
      assert.equal(warnings.length, 1);
    } finally {
      process.getuid = realGetuid;
    }
  }
);

test(
  "rotation counts only files this user owns",
  { skip: !process.getuid && "Windows has no file owner uid" },
  async () => {
    const dir = path.join(userData, "audit");
    fs.mkdirSync(dir);
    const name = (offset) => path.join(dir, `meeting-audit-jdoe-${day(offset)}.jsonl`);
    for (let offset = 1; offset <= 95; offset += 1) fs.writeFileSync(name(offset), "{}\n");
    const realGetuid = process.getuid;
    // The append checks today's new file first; every file rotation then looks at
    // reads as another user's.
    let appendChecked = false;
    process.getuid = () => {
      if (appendChecked) return realGetuid() + 1;
      appendChecked = true;
      return realGetuid();
    };
    try {
      const { log, warnings } = harness();
      log.recordingRefused({ noteId: null, trigger: "hotkey", reason: "POLICY_UNRESOLVABLE" });
      await log.flush();
      assert.equal(warnings.length, 0);
    } finally {
      process.getuid = realGetuid;
    }
    for (let offset = 1; offset <= 95; offset += 1)
      assert.ok(fs.existsSync(name(offset)), day(offset));
  }
);

test("a session id that isn't id-shaped is logged as null", async () => {
  const { log } = harness();
  const long = "x".repeat(65);
  log.recordingStarted({ sessionId: long, noteId: 1, trigger: "hotkey" });
  log.recordingStopped({ sessionId: long, reason: "user" });
  log.recordingStarted({ sessionId: "6f1c-ok_id", noteId: 2, trigger: "hotkey" });
  await log.flush();
  assert.deepEqual(
    lines().map((line) => line.sessionId),
    [null, null, "6f1c-ok_id"]
  );
});

test("recording.started records posted-by-openwhispr and told-by-member, rejecting unknown methods", async () => {
  const { log } = harness();
  log.recordingStarted({
    sessionId: "auto-1",
    noteId: 1,
    trigger: "record-button",
    notificationMethod: "posted-by-openwhispr",
  });
  log.recordingStarted({
    sessionId: "manual-1",
    noteId: 2,
    trigger: "record-button",
    notificationMethod: "told-by-member",
  });
  log.recordingStarted({
    sessionId: "invalid-1",
    noteId: 3,
    trigger: "record-button",
    notificationMethod: "spoofed-method",
  });
  await log.flush();
  const starts = lines().filter((line) => line.event === "recording.started");
  assert.deepEqual(
    starts.map((line) => line.notificationMethod),
    ["posted-by-openwhispr", "told-by-member", null]
  );
  assert.deepEqual(
    starts.map((line) => line.participantsNotified),
    [true, true, null]
  );
});

test("localDataWiped records trigger and incomplete reason", async () => {
  const { log } = harness();
  log.localDataWiped({ trigger: "device-policy", incomplete: false });
  log.localDataWiped({ trigger: "workspace-removal", incomplete: true });
  log.localDataWiped({ trigger: "unknown-trigger", incomplete: false });
  await log.flush();

  const wipes = lines().filter((line) => line.event === "local-data.wiped");
  assert.deepEqual(
    wipes.map(({ trigger, reason }) => ({ trigger, reason })),
    [
      { trigger: "device-policy", reason: null },
      { trigger: "workspace-removal", reason: "incomplete" },
      { trigger: null, reason: null },
    ]
  );
});
