const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../src/helpers/meetingJoinUrl.js");

test("prefers hangout_link when present", async () => {
  const { getMeetingJoinUrl } = await load();
  const event = {
    hangout_link: "https://meet.google.com/abc-defg-hij",
    conference_data: JSON.stringify({
      entryPoints: [{ entryPointType: "video", uri: "https://zoom.us/j/123" }],
    }),
  };
  assert.equal(getMeetingJoinUrl(event), "https://meet.google.com/abc-defg-hij");
});

test("falls back to the video entry point in conference_data", async () => {
  const { getMeetingJoinUrl } = await load();
  const event = {
    conference_data: JSON.stringify({
      entryPoints: [
        { entryPointType: "phone", uri: "tel:+15551234567" },
        { entryPointType: "video", uri: "https://zoom.us/j/123" },
      ],
    }),
  };
  assert.equal(getMeetingJoinUrl(event), "https://zoom.us/j/123");
});

test("returns null without a video entry point", async () => {
  const { getMeetingJoinUrl } = await load();
  const event = {
    conference_data: JSON.stringify({
      entryPoints: [{ entryPointType: "phone", uri: "tel:+15551234567" }],
    }),
  };
  assert.equal(getMeetingJoinUrl(event), null);
});

test("returns null for malformed conference_data", async () => {
  const { getMeetingJoinUrl } = await load();
  assert.equal(getMeetingJoinUrl({ conference_data: "not json" }), null);
});

test("returns null for missing event or links", async () => {
  const { getMeetingJoinUrl } = await load();
  assert.equal(getMeetingJoinUrl(null), null);
  assert.equal(getMeetingJoinUrl({}), null);
});

test("extractMeetingUrl matches known meeting vendors", async () => {
  const { extractMeetingUrl } = await load();
  const urls = [
    "https://zoom.us/j/123456789",
    "https://us02web.zoom.us/j/123456789?pwd=abc",
    "https://zoom.us/w/123456789",
    "https://us02web.zoom.us/w/123456789?pwd=abc",
    "https://zoom.us/my/alice",
    "https://meet.google.com/abc-defg-hij",
    "https://teams.microsoft.com/l/meetup-join/19%3ameeting_x/0",
    "https://teams.microsoft.com/meet/1234567890?p=abc",
    "https://teams.live.com/meet/9876543210",
    "https://company.webex.com/meet/jdoe",
    "https://chime.aws/1234567890",
  ];
  for (const url of urls) {
    assert.equal(extractMeetingUrl([url]), url);
  }
});

test("extractMeetingUrl finds a link inside a location string", async () => {
  const { extractMeetingUrl } = await load();
  assert.equal(
    extractMeetingUrl(["Join here: https://meet.google.com/abc-defg-hij (passcode 42)"]),
    "https://meet.google.com/abc-defg-hij"
  );
  assert.equal(
    extractMeetingUrl(["Zoom: https://zoom.us/j/123456789, dial-in below"]),
    "https://zoom.us/j/123456789"
  );
});

test("extractMeetingUrl stops at full-width punctuation", async () => {
  const { extractMeetingUrl } = await load();
  assert.equal(
    extractMeetingUrl(["会议链接：https://meet.google.com/abc-defg-hij，密码 123"]),
    "https://meet.google.com/abc-defg-hij"
  );
  assert.equal(
    extractMeetingUrl(["Zoom（https://zoom.us/j/123456789）"]),
    "https://zoom.us/j/123456789"
  );
  assert.equal(
    extractMeetingUrl(["参加：https://zoom.us/j/123456789?pwd=abc.1。"]),
    "https://zoom.us/j/123456789?pwd=abc.1"
  );
});

test("extractMeetingUrl stops at other scripts, emoji and invisible characters", async () => {
  const { extractMeetingUrl } = await load();
  const zoom = "https://zoom.us/j/123456789";
  const zeroWidthSpace = String.fromCharCode(0x200b);
  const texts = [
    `${zoom}会议`,
    `${zoom}으로 참여`,
    `${zoom}Присоединиться`,
    `${zoom}${zeroWidthSpace}次`,
    `${zoom}🎉`,
    `“${zoom}”`,
    `${zoom}…`,
  ];
  for (const text of texts) {
    assert.equal(extractMeetingUrl([text]), zoom, text);
  }
});

test("extractMeetingUrl keeps non-ASCII text that is part of the link", async () => {
  const { extractMeetingUrl } = await load();
  const urls = [
    "https://acme.webex.com/meet/josé.garcia",
    "https://zoom.us/my/名前",
    "https://zoom.us/j/123?uname=张三&pwd=abc",
    "https://zoom.us/j/123?uname=O’Connor&pwd=abc",
    "https://zoom.us/j/123?uname=O’Connor%20(Sales)&pwd=abc",
    "https://zoom.us/j/123?uname=Alex山田&pwd=abc",
    "https://zoom.us/j/123?uname=山田・太郎&pwd=abc",
    "https://teams.microsoft.com/meet/123?p=Ünï",
    "https://ｚｏｏｍ．ｕｓ/j/123456789",
    "https://zoom。us/j/123456789",
  ];
  for (const url of urls) {
    assert.equal(extractMeetingUrl([`会议：${url}，密码 123`]), url);
  }
});

test("extractMeetingUrl ends a passcode at text glued on after it", async () => {
  const { extractMeetingUrl } = await load();
  const zoom = "https://zoom.us/j/123456789?pwd=abc";
  const texts = [`${zoom}会议`, `${zoom}研发R&D`, `‘${zoom}’&nbsp;下次`, `${zoom}。下一步&from=x`];
  for (const text of texts) {
    assert.equal(extractMeetingUrl([text]), zoom, text);
  }
});

test("extractMeetingUrl skips links with full-width letters or digits", async () => {
  const { extractMeetingUrl } = await load();
  assert.equal(extractMeetingUrl(["https://zoom.us/j/１２３４５６７８９"]), null);
  assert.equal(extractMeetingUrl(["https://zoom.us/j/123４５６"]), null);
  assert.equal(extractMeetingUrl(["https://meet.google.com/abc－defg－hij"]), null);
  assert.equal(
    extractMeetingUrl(["https://zoom.us/j/１２３", "https://meet.google.com/abc-defg-hij"]),
    "https://meet.google.com/abc-defg-hij"
  );
  // The URL parser maps a full-width host to ASCII, and a query value can't stop
  // the meeting from opening, so those links are kept.
  for (const url of [
    "https://ｚｏｏｍ.us/j/123456789",
    "https://zoom.us/j/123?pwd=abc&uname=ＴＡＲＯ",
    "https://zoom.us/j/123?pwd=abc&uname=山田－太郎",
  ]) {
    assert.equal(extractMeetingUrl([url]), url);
  }
});

test("extractMeetingUrl moves on when a text is too long for the regex", async () => {
  const { extractMeetingUrl } = await load();
  const huge = "https://example.com/" + "会".repeat(4_500_000);
  assert.equal(extractMeetingUrl([huge, "https://zoom.us/j/123"]), "https://zoom.us/j/123");
});

test("extractMeetingUrl ignores a meeting link nested in another link", async () => {
  const { extractMeetingUrl } = await load();
  const texts = [
    "https://attacker.example/路径?next=https://zoom.us/my/alice",
    "https://attacker.example/a路径?next=https://zoom.us/my/alice",
    "https://attacker.example/x，?next=https://zoom.us/my/alice",
    "https://例え.jp/?next=https://zoom.us/my/alice",
  ];
  for (const text of texts) {
    assert.equal(extractMeetingUrl([text]), null, text);
  }
  assert.equal(
    extractMeetingUrl([
      "Agenda: https://docs.example.com/会议?ref=https://zoom.us/j/111 Join: https://zoom.us/j/222",
    ]),
    "https://zoom.us/j/222"
  );
  assert.equal(
    extractMeetingUrl(["议程：https://docs.example.com/x，会议：https://zoom.us/j/222"]),
    "https://zoom.us/j/222"
  );
  assert.equal(
    extractMeetingUrl(["<a href='https://docs.example.com/'>Zoom=https://zoom.us/j/222</a>"]),
    "https://zoom.us/j/222"
  );
});

test("extractMeetingUrl strips brackets and Markdown around a link", async () => {
  const { extractMeetingUrl } = await load();
  const zoom = "https://zoom.us/j/123456789";
  const texts = [
    `会议：${zoom}(密码:123)`,
    `[${zoom}]`,
    `{${zoom}}`,
    `**${zoom}**`,
    "`" + zoom + "`",
    `${zoom}|会议`,
  ];
  for (const text of texts) {
    assert.equal(extractMeetingUrl([text]), zoom, text);
  }
  const teamsLinks = [
    "https://teams.microsoft.com/l/meetup-join/19%3ameeting_x%40thread.v2/0?context={%22Tid%22:%22abc%22}",
    "https://teams.microsoft.com/l/meetup-join/19%3ameeting_x%40thread.v2/0?context=%7b%22Tid%22%3a%22abc%22}",
  ];
  for (const teams of teamsLinks) {
    assert.equal(extractMeetingUrl([`Join: ${teams}`]), teams);
  }
  const named = "https://zoom.us/j/123456789?uname=Sam%28Ops%29&pwd=abc";
  assert.equal(extractMeetingUrl([`Zoom (${named})`]), named);
});

test("extractMeetingUrl rejects meeting paths on untrusted hosts", async () => {
  const { extractMeetingUrl } = await load();
  const urls = [
    "https://attacker.example/teams.microsoft.com/meet/123?p=abc",
    "https://attacker.example/zoom.us/w/123?tk=secret",
    "https://attacker.example/meet.google.com/abc-defg-hij",
    "https://attacker.example/teams.live.com/meet/9876543210",
    "https://attacker.example/company.webex.com/meet/jdoe",
    "https://attacker.example/chime.aws/1234567890",
    "https://attacker.example/?next=https://zoom.us/my/alice",
    "https://zoom.us@attacker.example/w/123",
    "https://zoom.us.attacker.example/w/123",
  ];

  for (const url of urls) {
    assert.equal(extractMeetingUrl([url]), null);
  }
});

test("extractMeetingUrl skips untrusted URLs before a valid meeting URL", async () => {
  const { extractMeetingUrl } = await load();

  assert.equal(
    extractMeetingUrl([
      "Agenda: https://attacker.example/zoom.us/w/123 Join: https://zoom.us/w/456",
    ]),
    "https://zoom.us/w/456"
  );
});

test("extractMeetingUrl rejects unsupported paths on trusted hosts", async () => {
  const { extractMeetingUrl } = await load();
  const urls = [
    "https://zoom.us/profile/alice",
    "https://meet.google.com/",
    "https://teams.microsoft.com/chat/123",
    "https://teams.live.com/chat/123",
    "https://company.webex.com/",
    "https://chime.aws/",
  ];

  for (const url of urls) {
    assert.equal(extractMeetingUrl([url]), null);
  }
});

test("extractMeetingUrl returns the first matching candidate", async () => {
  const { extractMeetingUrl } = await load();
  assert.equal(
    extractMeetingUrl([
      null,
      "Conference Room 4B",
      "https://zoom.us/j/111",
      "https://meet.google.com/zzz",
    ]),
    "https://zoom.us/j/111"
  );
});

test("extractMeetingUrl returns null when nothing matches", async () => {
  const { extractMeetingUrl } = await load();
  assert.equal(extractMeetingUrl([]), null);
  assert.equal(extractMeetingUrl(null), null);
  assert.equal(extractMeetingUrl(undefined), null);
  assert.equal(extractMeetingUrl("not an array"), null);
  assert.equal(extractMeetingUrl([null, undefined, ""]), null);
  assert.equal(extractMeetingUrl(["Conference Room 4B", "https://example.com/agenda"]), null);
});

test("getMeetingJoinUrl trims hangout_link and skips whitespace-only links", async () => {
  const { getMeetingJoinUrl } = await load();

  const eventWithSpace = {
    hangout_link: "  https://meet.google.com/abc-defg-hij  ",
  };
  assert.equal(getMeetingJoinUrl(eventWithSpace), "https://meet.google.com/abc-defg-hij");

  const eventWithWhitespaceOnly = {
    hangout_link: "   ",
    conference_data: JSON.stringify({
      entryPoints: [{ entryPointType: "video", uri: " https://zoom.us/j/123 " }],
    }),
  };
  assert.equal(getMeetingJoinUrl(eventWithWhitespaceOnly), "https://zoom.us/j/123");
});
