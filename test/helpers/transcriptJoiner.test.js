const test = require("node:test");
const assert = require("node:assert/strict");

const { joinTranscriptSegments } = require("../../src/utils/transcriptJoiner");

test("joins Latin segments with a space", () => {
  assert.equal(
    joinTranscriptSegments(["The quick brown fox.", "OpenWhispr test."]),
    "The quick brown fox. OpenWhispr test."
  );
  assert.equal(joinTranscriptSegments(["one"]), "one");
  assert.equal(joinTranscriptSegments([]), "");
  assert.equal(joinTranscriptSegments(["", null, undefined, "only"]), "only");
});

test("keeps Chinese characters together when one turn arrives per character", () => {
  assert.equal(
    joinTranscriptSegments([..."現在語音識別的速度真是快到沒朋友。"]),
    "現在語音識別的速度真是快到沒朋友。"
  );
});

test("keeps Chinese and Japanese turns together while preserving Korean word spaces", () => {
  assert.equal(
    joinTranscriptSegments(["這是第一句。", "這是第二句。"]),
    "這是第一句。這是第二句。"
  );
  assert.equal(joinTranscriptSegments(["今日はいい天気", "ですね。"]), "今日はいい天気ですね。");
  assert.equal(joinTranscriptSegments(["안녕하세요", "반갑습니다."]), "안녕하세요 반갑습니다.");
});

test("keeps the space between Chinese and Latin words, acronyms, model names and numbers", () => {
  assert.equal(
    joinTranscriptSegments(["我用 Gemini 3.5 Transcribe Live", "辨識"]),
    "我用 Gemini 3.5 Transcribe Live 辨識"
  );
  assert.equal(joinTranscriptSegments(["GPT-6", "很快"]), "GPT-6 很快");
  assert.equal(joinTranscriptSegments(["開會時間是", "10:30"]), "開會時間是 10:30");
  assert.equal(joinTranscriptSegments(["10:30", "開會"]), "10:30 開會");
});

test("adds no space beside Chinese punctuation or quotes, while keeping Latin quote spacing", () => {
  assert.equal(joinTranscriptSegments(["他說", "「你好」"]), "他說「你好」");
  assert.equal(joinTranscriptSegments(["真的嗎", "？"]), "真的嗎？");
  assert.equal(joinTranscriptSegments(["第一項、", "第二項"]), "第一項、第二項");
  assert.equal(joinTranscriptSegments(["他說", "“你好”"]), "他說“你好”");
  assert.equal(joinTranscriptSegments(["等一下…", "…好的"]), "等一下……好的");
  assert.equal(joinTranscriptSegments(["He said “hi”", "你好"]), "He said “hi” 你好");
});

test("does not duplicate whitespace a segment already carries", () => {
  assert.equal(joinTranscriptSegments(["hello ", "world"]), "hello world");
  assert.equal(joinTranscriptSegments(["hello\n", "world"]), "hello\nworld");
  assert.equal(joinTranscriptSegments(["現在", "語音"]), "現在語音");
});

test("ignores non-string entries and blank segments", () => {
  assert.equal(joinTranscriptSegments([null, "hello", undefined, "", "world"]), "hello world");
  assert.equal(joinTranscriptSegments([null, undefined]), "");
});
