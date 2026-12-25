const test = require("node:test");
const assert = require("node:assert/strict");
const http = require("node:http");

const WhisperServerManager = require("../../src/helpers/whisperServer");
const WhisperManager = require("../../src/helpers/whisper");
const { INFERENCE_DECODER_FIELDS, WHISPER_MAX_PROMPT_BYTES, capWhisperPrompt } =
  WhisperServerManager;

function startCapturingServer() {
  let captured = null;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (chunk) => chunks.push(chunk));
    req.on("end", () => {
      captured = Buffer.concat(chunks).toString("latin1");
      res.writeHead(200, { "Content-Type": "application/json" });
      res.end(JSON.stringify({ text: "ok" }));
    });
  });
  return new Promise((resolve) => {
    server.listen(0, "127.0.0.1", () =>
      resolve({ server, port: server.address().port, getBody: () => captured })
    );
  });
}

function createManager(port) {
  const manager = new WhisperServerManager();
  manager.ready = true;
  manager.hostname = "127.0.0.1";
  manager.port = port;
  manager.canConvert = true;
  manager.process = {};
  manager.modelPath = "/tmp/model.bin";
  manager._convertToWav = async (buffer) => buffer;
  return manager;
}

function fieldValue(body, name) {
  const match = body.match(
    new RegExp(`Content-Disposition: form-data; name="${name}"\\r\\n\\r\\n([^\\r]*)\\r\\n`)
  );
  return match ? match[1] : null;
}

test("pins the measured anti-hallucination thresholds from #1458", () => {
  assert.deepEqual(INFERENCE_DECODER_FIELDS, {
    entropy_thold: "2.8",
    logprob_thold: "-1.25",
  });
});

test("sends the decoder threshold fields alongside the existing inference fields", async (t) => {
  const { server, port, getBody } = await startCapturingServer();
  t.after(() => server.close());

  const manager = createManager(port);
  const result = await manager.transcribe(Buffer.from("audio"), {
    language: "auto",
    initialPrompt: "OpenWhispr",
  });
  assert.equal(result.text, "ok");

  const body = getBody();
  for (const [name, value] of Object.entries(INFERENCE_DECODER_FIELDS)) {
    assert.equal(fieldValue(body, name), value, `expected ${name}=${value} in the request body`);
  }
  assert.equal(fieldValue(body, "language"), "auto");
  assert.equal(fieldValue(body, "prompt"), "OpenWhispr");
  assert.equal(fieldValue(body, "response_format"), "json");

  // Field order: file, language, decoder thresholds, prompt, response_format, closing boundary.
  const positions = ['name="file"', 'name="language"']
    .concat(Object.keys(INFERENCE_DECODER_FIELDS).map((name) => `name="${name}"`))
    .concat(['name="prompt"', 'name="response_format"'])
    .map((marker) => body.indexOf(marker));
  assert.ok(
    positions.every((pos, i) => pos >= 0 && (i === 0 || pos > positions[i - 1])),
    `expected ordered form fields, got positions ${positions.join(", ")}`
  );

  const boundary = body.slice(0, body.indexOf("\r\n"));
  assert.ok(body.endsWith(`${boundary}--\r\n`), "expected the closing boundary to end the body");
});

test("sends the decoder threshold fields even without an initial prompt", async (t) => {
  const { server, port, getBody } = await startCapturingServer();
  t.after(() => server.close());

  const manager = createManager(port);
  await manager.transcribe(Buffer.from("audio"), { language: "en" });

  const body = getBody();
  for (const [name, value] of Object.entries(INFERENCE_DECODER_FIELDS)) {
    assert.equal(fieldValue(body, name), value, `expected ${name}=${value} in the request body`);
  }
  assert.equal(fieldValue(body, "language"), "en");
  assert.equal(fieldValue(body, "prompt"), null);
  assert.equal(fieldValue(body, "response_format"), "json");
});

test("skipDecoderThresholds omits the raised fields so the server keeps its defaults", async (t) => {
  const { server, port, getBody } = await startCapturingServer();
  t.after(() => server.close());

  const manager = createManager(port);
  const result = await manager.transcribe(Buffer.from("audio"), {
    language: "en",
    skipDecoderThresholds: true,
  });
  assert.equal(result.text, "ok");

  const body = getBody();
  for (const name of Object.keys(INFERENCE_DECODER_FIELDS)) {
    assert.equal(fieldValue(body, name), null, `expected ${name} to be omitted`);
  }
  assert.equal(fieldValue(body, "language"), "en");
  assert.equal(fieldValue(body, "response_format"), "json");
});

test("transcribeLocalWhisper plumbs skipDecoderThresholds to the server request (meeting chunks)", async () => {
  const manager = new WhisperManager();
  const captured = [];
  manager.serverManager.isAvailable = () => true;
  manager.serverManager.start = async () => {};
  manager.serverManager.transcribe = async (_buffer, options) => {
    captured.push(options);
    return { text: "ok" };
  };
  manager.getModelPath = () => __filename;

  await manager.transcribeLocalWhisper(Buffer.from("audio"), {
    model: "base",
    skipDecoderThresholds: true,
    disableContextCarryover: true,
  });
  assert.equal(captured[0].skipDecoderThresholds, true);
  assert.equal(captured[0].disableContextCarryover, true);

  // Every caller that does not opt out (dictation, note uploads) keeps the raised fields.
  await manager.transcribeLocalWhisper(Buffer.from("audio"), { model: "base" });
  assert.equal(captured[1].skipDecoderThresholds, false);
  assert.equal(captured[1].disableContextCarryover, false);
});

test("local Whisper auto-detects cloud-only preferences and keeps its own language hints", async () => {
  const manager = new WhisperManager();
  manager.getModelPath = () => __filename;
  manager.serverManager.isAvailable = () => true;
  manager.serverManager.start = async () => {};
  const languages = [];
  manager.serverManager.transcribe = async (_audio, { language }) => {
    languages.push(language);
    return { text: "ok" };
  };
  for (const language of ["brx", "or", "bn", "mt", "haw"]) {
    await manager.transcribeLocalWhisper(Buffer.from("audio"), { language });
  }
  assert.deepEqual(languages, [null, null, "bn", "mt", "haw"]);
});

test("sends max_context=0 per request only on long recordings (>120s) or explicit opt-in (#2336)", async (t) => {
  const { server, port, getBody } = await startCapturingServer();
  t.after(() => server.close());

  const manager = createManager(port);
  const cutoffBytes = 44 + WhisperServerManager.LONG_AUDIO_CONTEXT_CUTOFF_SECONDS * 32000;

  // At or below 120s, omit max_context so dictionary and Chinese prompts remain active.
  await manager.transcribe(Buffer.alloc(cutoffBytes), {
    language: "zh",
    initialPrompt: "以下是普通话的句子。 OpenWhispr",
  });
  let body = getBody();
  assert.equal(fieldValue(body, "max_context"), null);
  assert.equal(
    Buffer.from(fieldValue(body, "prompt"), "latin1").toString("utf8"),
    "以下是普通话的句子。 OpenWhispr"
  );

  // Above 120s, disable decode-window text carryover so repeated sentences cannot loop.
  await manager.transcribe(Buffer.alloc(cutoffBytes + 32000), { language: "ru" });
  body = getBody();
  assert.equal(fieldValue(body, "max_context"), "0");

  // Explicit opt-in disables context carryover regardless of buffer size.
  await manager.transcribe(Buffer.from("short"), {
    language: "en",
    disableContextCarryover: true,
  });
  body = getBody();
  assert.equal(fieldValue(body, "max_context"), "0");
});

test("capWhisperPrompt caps oversized prompts by UTF-8 bytes on clean term/whitespace boundaries", () => {
  assert.equal(WHISPER_MAX_PROMPT_BYTES, 900);
  assert.equal(capWhisperPrompt("OpenWhispr"), "OpenWhispr");
  assert.equal(capWhisperPrompt("   "), "");
  assert.equal(capWhisperPrompt(null), "");

  // Comma-separated terms: never cut mid-word.
  const germanTerms = Array.from(
    { length: 120 },
    (_, i) => `ÜberweisungStraßeÄpfel${String(i).padStart(3, "0")}`
  );
  const fullGerman = germanTerms.join(", ");
  assert.ok(Buffer.byteLength(fullGerman, "utf8") > 2000);
  const cappedGerman = capWhisperPrompt(fullGerman);
  assert.ok(Buffer.byteLength(cappedGerman, "utf8") <= WHISPER_MAX_PROMPT_BYTES);
  assert.ok(fullGerman.startsWith(cappedGerman));
  assert.equal(fullGerman[cappedGerman.length], ",", "must cut cleanly between terms");
  assert.equal(Buffer.from(cappedGerman, "utf8").toString("utf8"), cappedGerman);

  // Prose without commas: cuts on whitespace instead of mid-word.
  const prose = Array.from({ length: 200 }, (_, i) => `Wort${String(i).padStart(3, "0")}`).join(
    " "
  );
  const cappedProse = capWhisperPrompt(prose);
  assert.ok(Buffer.byteLength(cappedProse, "utf8") <= WHISPER_MAX_PROMPT_BYTES);
  assert.ok(prose.startsWith(cappedProse));
  assert.equal(prose[cappedProse.length], " ", "must cut cleanly on whitespace");

  // Multi-byte single token (no commas/spaces): cuts on code-point boundary without invalid UTF-8.
  const emoji = "😀".repeat(300);
  const cappedEmoji = capWhisperPrompt(emoji);
  assert.equal(Buffer.byteLength(cappedEmoji, "utf8"), 900);
  assert.equal(cappedEmoji, "😀".repeat(225));
});

test("whisper-server defensively caps oversized initialPrompt in multipart requests", async (t) => {
  const { server, port, getBody } = await startCapturingServer();
  t.after(() => server.close());

  const manager = createManager(port);
  const germanTerms = Array.from(
    { length: 150 },
    (_, i) => `GeschäftsführerÜbersicht${String(i).padStart(3, "0")}`
  );
  const hugePrompt = germanTerms.join(", ");
  assert.ok(Buffer.byteLength(hugePrompt, "utf8") > 3000);

  await manager.transcribe(Buffer.from("audio"), {
    language: "de",
    initialPrompt: hugePrompt,
  });

  const sentPrompt = Buffer.from(fieldValue(getBody(), "prompt"), "latin1").toString("utf8");
  assert.ok(sentPrompt.length > 0);
  assert.ok(
    Buffer.byteLength(sentPrompt, "utf8") <= WHISPER_MAX_PROMPT_BYTES,
    `sent prompt must stay <= ${WHISPER_MAX_PROMPT_BYTES} UTF-8 bytes`
  );
  assert.ok(hugePrompt.startsWith(sentPrompt));
  assert.equal(hugePrompt[sentPrompt.length], ",", "defensive cap must cut on a term boundary");
});
