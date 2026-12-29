const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");

const ParakeetServerManager = require("../../src/helpers/parakeetServer");
const { getFFmpegPath } = require("../../src/helpers/ffmpegUtils");

const SAMPLE_RATE = 16000;
const SEGMENT_BYTES = 30 * SAMPLE_RATE * 4; // float32, mirrors MAX_SEGMENT_SECONDS

// Minimal 16kHz mono 16-bit WAV so _ensureWav uses the buffer as-is (no FFmpeg).
function wavFromSeconds(spans) {
  const totalSamples = spans.reduce((sum, span) => sum + span.seconds * SAMPLE_RATE, 0);
  const dataSize = totalSamples * 2;
  const buf = Buffer.alloc(44 + dataSize);
  buf.write("RIFF", 0);
  buf.writeUInt32LE(36 + dataSize, 4);
  buf.write("WAVE", 8);
  buf.write("fmt ", 12);
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(1, 22);
  buf.writeUInt32LE(SAMPLE_RATE, 24);
  buf.writeUInt32LE(SAMPLE_RATE * 2, 28);
  buf.writeUInt16LE(2, 32);
  buf.writeUInt16LE(16, 34);
  buf.write("data", 36);
  buf.writeUInt32LE(dataSize, 40);
  let offset = 44;
  for (const span of spans) {
    const amplitude = span.amplitude ?? (span.silent ? 0 : 8000);
    for (let i = 0; i < span.seconds * SAMPLE_RATE; i++) {
      buf.writeInt16LE(i % 2 === 0 ? amplitude : -amplitude, offset);
      offset += 2;
    }
  }
  return buf;
}

function fakeWsServer(responses, { onCall, maxConcurrentDecodes = 1 } = {}) {
  const calls = [];
  return {
    calls,
    maxConcurrentDecodes,
    async start() {},
    async transcribe(samplesBuffer) {
      calls.push(samplesBuffer.length);
      const next = responses.shift();
      assert.ok(next, "unexpected extra transcribe call");
      onCall?.(calls.length);
      return { elapsed: 1, ...next };
    },
  };
}

function isAbortError(err) {
  assert.equal(err.name, "AbortError");
  return true;
}

function managerWith(fake) {
  const manager = new ParakeetServerManager();
  manager.isModelDownloaded = () => true;
  manager.shouldUseCoreMl = () => false;
  manager.wsServer = Object.assign(fake, {
    activeTranscriptions: new Set(),
    stopSignal: new AbortController().signal,
    reserveTranscription: () => () => {},
  });
  return manager;
}

test(
  "a failed conversion removes the incomplete recording",
  { skip: !getFFmpegPath() },
  async (t) => {
    const manager = managerWith(fakeWsServer([]));
    const input = Buffer.from("incomplete recording");
    const write = t.mock.method(fs, "writeFileSync");
    await assert.rejects(manager.transcribe(input), /ffmpeg/i);
    const staged = write.mock.calls.find((call) => call.arguments[1] === input);
    assert.ok(staged, "conversion staged the input");
    assert.equal(fs.existsSync(staged.arguments[0]), false);
  }
);

test("audio at or under the 30s cap decodes in one request", async () => {
  const fake = fakeWsServer([{ text: "hello" }]);
  const manager = managerWith(fake);

  const result = await manager.transcribe(wavFromSeconds([{ seconds: 25 }]));

  assert.equal(result.text, "hello");
  assert.deepEqual(fake.calls, [25 * SAMPLE_RATE * 4]);
});

test("retries a single-request decode when audible audio decodes to empty", async () => {
  const fake = fakeWsServer([{ text: "" }, { text: "hello" }]);
  const manager = managerWith(fake);

  const result = await manager.transcribe(wavFromSeconds([{ seconds: 10 }]));

  assert.equal(result.text, "hello");
  assert.deepEqual(fake.calls, [10 * SAMPLE_RATE * 4, 10 * SAMPLE_RATE * 4]);
});

test("retries once when an audible segment decodes to empty text", async () => {
  const fake = fakeWsServer([{ text: "" }, { text: "one" }, { text: "two" }, { text: "three" }]);
  const manager = managerWith(fake);

  const result = await manager.transcribe(wavFromSeconds([{ seconds: 61 }]));

  assert.equal(result.text, "one two three");
  assert.ok(!result.truncated, "a recovered retry must not flag truncation");
  assert.deepEqual(fake.calls, [SEGMENT_BYTES, SEGMENT_BYTES, SEGMENT_BYTES, SAMPLE_RATE * 4]);
});

test("a truncated empty first attempt does not taint a successful retry", async () => {
  const fake = fakeWsServer([
    { text: "", truncated: true },
    { text: "one" },
    { text: "two" },
    { text: "three" },
  ]);
  const manager = managerWith(fake);

  const result = await manager.transcribe(wavFromSeconds([{ seconds: 61 }]));

  assert.equal(result.text, "one two three");
  assert.ok(!result.truncated, "the discarded attempt's truncation must not survive recovery");
});

test("flags truncation when an audible segment stays empty after the retry", async () => {
  const fake = fakeWsServer([{ text: "" }, { text: "" }, { text: "two" }, { text: "three" }]);
  const manager = managerWith(fake);

  const result = await manager.transcribe(wavFromSeconds([{ seconds: 61 }]));

  assert.equal(result.text, "two three");
  assert.equal(result.truncated, true);
});

test("a silent segment decoding to empty is not retried or flagged", async () => {
  const fake = fakeWsServer([{ text: "alpha" }, { text: "" }, { text: "omega" }]);
  const manager = managerWith(fake);

  const result = await manager.transcribe(
    wavFromSeconds([{ seconds: 30 }, { seconds: 30, silent: true }, { seconds: 1 }])
  );

  assert.equal(result.text, "alpha omega");
  assert.ok(!result.truncated, "silence is not data loss");
  assert.equal(fake.calls.length, 3);
});

test("long audio is cut in a pause before the limit, not mid-word at it", async () => {
  const fake = fakeWsServer([{ text: "one" }, { text: "two" }]);
  const manager = managerWith(fake);

  const result = await manager.transcribe(
    wavFromSeconds([{ seconds: 28 }, { seconds: 0.5, silent: true }, { seconds: 2.5 }])
  );

  assert.equal(result.text, "one two");
  assert.deepEqual(fake.calls, [28.25 * SAMPLE_RATE * 4, 2.75 * SAMPLE_RATE * 4]);
});

test("a pause-aligned cut never adds a short extra segment", async () => {
  const fake = fakeWsServer([{ text: "one" }, { text: "two" }]);
  const manager = managerWith(fake);

  const result = await manager.transcribe(
    wavFromSeconds([{ seconds: 27 }, { seconds: 0.5, silent: true }, { seconds: 30.5 }])
  );

  assert.equal(result.text, "one two");
  assert.deepEqual(fake.calls, [SEGMENT_BYTES, 28 * SAMPLE_RATE * 4]);
});

test("a remainder under half a second past the cap stays in the one request", async () => {
  const fake = fakeWsServer([{ text: "" }, { text: "hello" }]);
  const manager = managerWith(fake);

  const result = await manager.transcribe(wavFromSeconds([{ seconds: 30.25 }]));

  assert.equal(result.text, "hello");
  assert.ok(!result.truncated, "nothing was split off to lose");
  assert.deepEqual(fake.calls, [30.25 * SAMPLE_RATE * 4, 30.25 * SAMPLE_RATE * 4]);
});

test("a pre-aborted signal rejects before any decode is issued", async () => {
  const fake = fakeWsServer([]);
  const manager = managerWith(fake);
  const controller = new AbortController();
  controller.abort();

  await assert.rejects(
    () => manager.transcribe(wavFromSeconds([{ seconds: 10 }]), { signal: controller.signal }),
    isAbortError
  );
  assert.equal(fake.calls.length, 0);
});

test("an abort during the first segment stops the segment loop", async () => {
  const controller = new AbortController();
  const fake = fakeWsServer([{ text: "one" }, { text: "two" }, { text: "three" }], {
    onCall: () => controller.abort(),
  });
  const manager = managerWith(fake);

  await assert.rejects(
    () => manager.transcribe(wavFromSeconds([{ seconds: 61 }]), { signal: controller.signal }),
    isAbortError
  );
  assert.equal(fake.calls.length, 1, "no further segments may be scheduled after the abort");
});

test("an abort between an empty decode and its retry suppresses the retry", async () => {
  const controller = new AbortController();
  const fake = fakeWsServer([{ text: "" }, { text: "recovered" }], {
    onCall: () => controller.abort(),
  });
  const manager = managerWith(fake);

  await assert.rejects(
    () => manager.transcribe(wavFromSeconds([{ seconds: 10 }]), { signal: controller.signal }),
    isAbortError
  );
  assert.equal(fake.calls.length, 1, "the empty-decode retry must not run after a cancel");
});

test("transcribe without a signal is unchanged", async () => {
  const fake = fakeWsServer([{ text: "one" }, { text: "two" }, { text: "three" }]);
  const manager = managerWith(fake);

  const result = await manager.transcribe(wavFromSeconds([{ seconds: 61 }]));

  assert.equal(result.text, "one two three");
  assert.equal(fake.calls.length, 3);
});

test("segments decode side by side up to the server's limit and rejoin in order", async () => {
  const pending = [];
  const fake = {
    maxConcurrentDecodes: 2,
    async start() {},
    transcribe: () => new Promise((resolve) => pending.push(resolve)),
  };
  const manager = managerWith(fake);
  const flush = () => new Promise((resolve) => setImmediate(resolve));

  const transcription = manager.transcribe(wavFromSeconds([{ seconds: 61 }]));
  await flush();
  assert.equal(pending.length, 2, "two segments in flight, the third waits for a slot");

  pending[1]({ text: "two", elapsed: 1 });
  pending[0]({ text: "one", elapsed: 1 });
  await flush();
  assert.equal(pending.length, 3);
  pending[2]({ text: "three", elapsed: 1 });

  const result = await transcription;
  assert.equal(result.text, "one two three");
  assert.equal(result.elapsed, 3);
});

test("a failing segment stops further segments from being scheduled", async () => {
  const fake = fakeWsServer(
    [{ text: "one" }, { text: "two" }, { text: "three" }, { text: "four" }, { text: "five" }],
    { maxConcurrentDecodes: 2 }
  );
  const baseTranscribe = fake.transcribe;
  fake.transcribe = async (samplesBuffer) => {
    const isFirstCall = fake.calls.length === 0;
    const result = await baseTranscribe(samplesBuffer);
    if (isFirstCall) throw new Error("parakeet-ws transcription timed out");
    return result;
  };
  const manager = managerWith(fake);

  await assert.rejects(() => manager.transcribe(wavFromSeconds([{ seconds: 121 }])), /timed out/);
  assert.equal(fake.calls.length, 2, "only the two already in flight ran");
});

test("qwen3-asr models keep the 15s segment cap to stay within token and KV cache limits", async () => {
  const fake = fakeWsServer([{ text: "one" }, { text: "two" }, { text: "three" }]);
  const manager = managerWith(fake);

  const result = await manager.transcribe(wavFromSeconds([{ seconds: 31 }]), {
    modelName: "oruk-fourier-2b",
  });

  assert.equal(result.text, "one two three");
  assert.deepEqual(fake.calls, [15 * SAMPLE_RATE * 4, 15 * SAMPLE_RATE * 4, 1 * SAMPLE_RATE * 4]);
});

test("cohere models segment at 30s and start the server with the resolved language", async () => {
  const fake = fakeWsServer([{ text: "one" }, { text: "two" }]);
  const startArgs = [];
  fake.start = async (...args) => {
    startArgs.push(args);
  };
  const manager = managerWith(fake);

  const result = await manager.transcribe(wavFromSeconds([{ seconds: 31 }]), {
    modelName: "cohere-transcribe-03-2026",
    language: "pl",
  });

  assert.equal(result.text, "one two");
  assert.deepEqual(fake.calls, [30 * SAMPLE_RATE * 4, 1 * SAMPLE_RATE * 4]);
  assert.equal(startArgs.length, 1);
  assert.equal(startArgs[0][0], "cohere-transcribe-03-2026");
  assert.equal(startArgs[0][2], "offline");
  assert.equal(startArgs[0][3], "pl");
});

test("cohere models fall back to English when the app language has no match", async () => {
  const fake = fakeWsServer([{ text: "hello" }]);
  const startArgs = [];
  fake.start = async (...args) => {
    startArgs.push(args);
  };
  const manager = managerWith(fake);

  await manager.transcribe(wavFromSeconds([{ seconds: 5 }]), {
    modelName: "cohere-transcribe-03-2026",
    language: "auto",
  });

  assert.equal(startArgs[0][3], "en");
});

test("transducer models start the server without a language", async () => {
  const fake = fakeWsServer([{ text: "hello" }]);
  const startArgs = [];
  fake.start = async (...args) => {
    startArgs.push(args);
  };
  const manager = managerWith(fake);

  await manager.transcribe(wavFromSeconds([{ seconds: 5 }]), { language: "pl" });

  assert.equal(startArgs[0][3], null);
});

function recordingStart(fake) {
  const startArgs = [];
  fake.start = async (...args) => {
    startArgs.push(args);
  };
  return startArgs;
}

test("Orukeet starts with the dictionary as hotwords", async () => {
  const fake = fakeWsServer([{ text: "hello" }]);
  const startArgs = recordingStart(fake);
  const manager = managerWith(fake);
  manager.setDictionaryProvider(() => ["Schellhas van Kisfeld", "smile :)"]);

  await manager.transcribe(wavFromSeconds([{ seconds: 5 }]), { modelName: "orukeet-v0.1.0" });

  assert.deepEqual(startArgs[0][4], { score: 2, words: ["Schellhas van Kisfeld", "smile"] });
});

test("an empty dictionary starts Orukeet without hotwords", async () => {
  const fake = fakeWsServer([{ text: "hello" }]);
  const startArgs = recordingStart(fake);
  const manager = managerWith(fake);
  manager.setDictionaryProvider(() => []);

  await manager.transcribe(wavFromSeconds([{ seconds: 5 }]), { modelName: "orukeet-v0.1.0" });

  assert.equal(startArgs[0][4], null);
});

test("models without a measured hotword score never read the dictionary", async () => {
  for (const modelName of ["parakeet-unified-en-0.6b", "cohere-transcribe-03-2026"]) {
    const fake = fakeWsServer([{ text: "hello" }]);
    const startArgs = recordingStart(fake);
    const manager = managerWith(fake);
    let reads = 0;
    manager.setDictionaryProvider(() => {
      reads++;
      return ["Schellhas"];
    });

    await manager.transcribe(wavFromSeconds([{ seconds: 5 }]), { modelName, language: "de" });

    assert.equal(startArgs[0][4], null, modelName);
    assert.equal(reads, 0, modelName);
  }
});

test("startServer passes the dictionary too, so a pre-warmed Orukeet is already biased", async () => {
  const fake = fakeWsServer([]);
  fake.isAvailable = () => true;
  const startArgs = recordingStart(fake);
  const manager = managerWith(fake);
  manager.setDictionaryProvider(() => ["Schellhas"]);

  const result = await manager.startServer("orukeet-v0.1.0");

  assert.equal(result.success, true);
  assert.deepEqual(startArgs[0][4], { score: 2, words: ["Schellhas"] });
});

test("a dictionary change restarts a running Orukeet server once, after edits settle", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fake = fakeWsServer([]);
  const startArgs = recordingStart(fake);
  Object.assign(fake, {
    ready: true,
    modelName: "orukeet-v0.1.0",
    modelDir: "/models/orukeet-v0.1.0",
    modelRuntime: "offline",
    language: null,
  });
  const manager = managerWith(fake);
  let words = ["Schellhas"];
  manager.setDictionaryProvider(() => words);

  manager.refreshHotwordsSoon();
  words = ["Schellhas", "Kisfeld"];
  manager.refreshHotwordsSoon();
  assert.equal(startArgs.length, 0);

  t.mock.timers.tick(5000);
  await new Promise(setImmediate);

  assert.equal(startArgs.length, 1);
  assert.deepEqual(startArgs[0], [
    "orukeet-v0.1.0",
    "/models/orukeet-v0.1.0",
    "offline",
    null,
    { score: 2, words: ["Schellhas", "Kisfeld"] },
  ]);
});

test("a dictionary change leaves a stopped server or an unbiased model alone", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  for (const running of [
    { ready: false, modelName: null },
    { ready: true, modelName: "parakeet-unified-en-0.6b", modelRuntime: "offline" },
  ]) {
    const fake = fakeWsServer([]);
    const startArgs = recordingStart(fake);
    Object.assign(fake, running);
    const manager = managerWith(fake);
    manager.setDictionaryProvider(() => ["Schellhas"]);

    manager.refreshHotwordsSoon();
    t.mock.timers.tick(5000);
    await new Promise(setImmediate);

    assert.equal(startArgs.length, 0, JSON.stringify(running));
  }
});

test("a dictionary change waits for a busy server instead of giving up", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const fake = fakeWsServer([]);
  const startArgs = recordingStart(fake);
  Object.assign(fake, {
    ready: true,
    modelName: "orukeet-v0.1.0",
    modelDir: "/models/orukeet-v0.1.0",
    modelRuntime: "offline",
    language: null,
  });
  const manager = managerWith(fake);
  manager.setDictionaryProvider(() => ["Schellhas"]);
  const releaseTranscription = () => {};
  fake.activeTranscriptions.add(releaseTranscription);

  manager.refreshHotwordsSoon();
  t.mock.timers.tick(5000);
  await new Promise(setImmediate);
  assert.equal(startArgs.length, 0);

  fake.activeTranscriptions.delete(releaseTranscription);
  t.mock.timers.tick(5000);
  await new Promise(setImmediate);
  assert.equal(startArgs.length, 1);
  assert.deepEqual(startArgs[0][4], { score: 2, words: ["Schellhas"] });
});

test("stopping during audio conversion cancels the pending transcription before startup", async () => {
  const manager = new ParakeetServerManager();
  manager.isModelDownloaded = () => true;
  let finishConversion;
  manager._ensureWav = () => new Promise((resolve) => (finishConversion = resolve));
  let starts = 0;
  manager.wsServer.start = async () => starts++;

  const transcription = manager.transcribe(Buffer.alloc(4));
  const cancelled = assert.rejects(transcription, isAbortError);
  await manager.stopServer();
  finishConversion(wavFromSeconds([{ seconds: 1 }]));

  await cancelled;
  assert.equal(starts, 0);
});

test("multi-segment transcription reports per-segment progress once per logical segment", async () => {
  const fake = fakeWsServer([{ text: "" }, { text: "one" }, { text: "two" }, { text: "three" }]);
  const manager = managerWith(fake);
  const progress = [];

  const result = await manager.transcribe(wavFromSeconds([{ seconds: 61 }]), {
    onProgress: (p) => progress.push(p),
  });

  assert.equal(result.text, "one two three");
  assert.deepEqual(progress, [
    { chunksCompleted: 0, chunksTotal: 3 },
    { chunksCompleted: 1, chunksTotal: 3 },
    { chunksCompleted: 2, chunksTotal: 3 },
    { chunksCompleted: 3, chunksTotal: 3 },
  ]);
});

test("transcribe forwards its abort signal into _ensureWav", async () => {
  const fake = fakeWsServer([{ text: "ok" }]);
  const manager = managerWith(fake);
  const controller = new AbortController();
  let seenSignal = null;
  manager._ensureWav = async (_buf, opts) => {
    seenSignal = opts?.signal;
    return wavFromSeconds([{ seconds: 2 }]);
  };

  await manager.transcribe(Buffer.from("mp3-bytes"), { signal: controller.signal });
  assert.ok(seenSignal);
  assert.equal(seenSignal.aborted, false);
  controller.abort();
  assert.equal(seenSignal.aborted, true);
});

test("CoreML backend decodes multi-minute audio in one pass up to 300s and segments longer uploads with stitched timings", async () => {
  const coreMlCalls = [];
  const manager = new ParakeetServerManager();
  manager.isModelDownloaded = () => true;
  manager.shouldUseCoreMl = () => true;
  manager.coreMlServer = {
    maxConcurrentDecodes: 1,
    activeTranscriptions: new Set(),
    stopSignal: new AbortController().signal,
    reserveTranscription: () => () => {},
    async start() {},
    async transcribe(samplesBuffer) {
      coreMlCalls.push(samplesBuffer.length);
      if (coreMlCalls.length === 1 && samplesBuffer.length === 60 * SAMPLE_RATE * 4) {
        return {
          text: "First point. Second point.",
          elapsed: 50,
          tokenTimings: [
            { token: " First", startTime: 0.2, endTime: 0.6 },
            { token: " point.", startTime: 0.6, endTime: 1.0 },
            { token: " Second", startTime: 30.0, endTime: 30.5 },
            { token: " point.", startTime: 30.5, endTime: 31.0 },
          ],
        };
      }
      const isFirstLong = coreMlCalls.length === 2;
      return {
        text: isFirstLong ? "First five minutes." : "Final minute.",
        elapsed: 100,
        tokenTimings: isFirstLong
          ? [
              { token: " First", startTime: 1.0, endTime: 1.4 },
              { token: " five", startTime: 1.4, endTime: 1.8 },
              { token: " minutes.", startTime: 1.8, endTime: 298.0 },
            ]
          : [
              { token: " Final", startTime: 0.5, endTime: 0.9 },
              { token: " minute.", startTime: 0.9, endTime: 55.0 },
            ],
      };
    },
  };

  const oneMinute = await manager.transcribe(wavFromSeconds([{ seconds: 60 }]), {
    modelName: "openwhispr-ribbon-1",
  });
  assert.equal(oneMinute.text, "First point. Second point.");
  assert.deepEqual(coreMlCalls, [60 * SAMPLE_RATE * 4]);
  assert.equal(oneMinute.sentenceTimings.length, 2);

  const progress = [];
  const sixMinutes = await manager.transcribe(wavFromSeconds([{ seconds: 360 }]), {
    modelName: "openwhispr-ribbon-1",
    onProgress: (p) => progress.push(p),
  });
  assert.equal(sixMinutes.text, "First five minutes. Final minute.");
  assert.deepEqual(coreMlCalls.slice(1), [300 * SAMPLE_RATE * 4, 60 * SAMPLE_RATE * 4]);
  assert.deepEqual(progress, [
    { chunksCompleted: 0, chunksTotal: 2 },
    { chunksCompleted: 1, chunksTotal: 2 },
    { chunksCompleted: 2, chunksTotal: 2 },
  ]);
  assert.equal(sixMinutes.sentenceTimings.length, 2);
  assert.equal(sixMinutes.sentenceTimings[0].startOffsetMs, 1000);
  assert.equal(sixMinutes.sentenceTimings[1].startOffsetMs, 300500);
});

test("quiet speech (-64 dBFS) is transcribed while quiet noise decoding to empty is not retried", async () => {
  // amplitude 20 / 32768 ~= 0.00061 RMS (-64.3 dBFS): above 0.0001 skip floor, below 0.001 retry floor
  const quietSpeechFake = fakeWsServer([{ text: "quietly spoken sentence" }]);
  const speechManager = managerWith(quietSpeechFake);
  const speechResult = await speechManager.transcribe(
    wavFromSeconds([{ seconds: 4, amplitude: 20 }])
  );
  assert.equal(speechResult.text, "quietly spoken sentence");
  assert.equal(quietSpeechFake.calls.length, 1);

  const quietNoiseFake = fakeWsServer([{ text: "" }]);
  const noiseManager = managerWith(quietNoiseFake);
  const noiseResult = await noiseManager.transcribe(
    wavFromSeconds([{ seconds: 4, amplitude: 20 }])
  );
  assert.equal(noiseResult.text, "");
  assert.equal(quietNoiseFake.calls.length, 1, "quiet room noise must not trigger a retry");

  // amplitude 2 / 32768 ~= 0.000061 RMS (< 0.0001): skipped without calling the sidecar
  const deadSilenceFake = fakeWsServer([]);
  const silenceManager = managerWith(deadSilenceFake);
  const silenceResult = await silenceManager.transcribe(
    wavFromSeconds([{ seconds: 4, amplitude: 2 }])
  );
  assert.deepEqual(silenceResult, { text: "", elapsed: 0 });
  assert.equal(deadSilenceFake.calls.length, 0);
});

test("CoreML WAV fast-path sends <=300s PCM16 WAV directly without JS float conversion and skips non-CoreML cacheOnly calls", async () => {
  const wavCalls = [];
  const floatCalls = [];
  const manager = new ParakeetServerManager();
  manager.isModelDownloaded = () => true;
  manager.shouldUseCoreMl = () => false;

  const skipped = await manager.transcribe(wavFromSeconds([{ seconds: 18 }]), {
    modelName: "openwhispr-ribbon-1",
    cacheOnly: true,
    session: "sess-x",
  });
  assert.deepEqual(skipped, { text: "", elapsed: 0, skipped: true });

  manager.shouldUseCoreMl = () => true;
  manager.coreMlServer = {
    maxConcurrentDecodes: 1,
    activeTranscriptions: new Set(),
    stopSignal: new AbortController().signal,
    reserveTranscription: () => () => {},
    async start() {},
    async transcribeWav(buf, opts) {
      wavCalls.push({ bytes: buf.length, opts });
      return {
        text: opts.cacheOnly ? "" : "Direct WAV decode.",
        elapsed: 14,
        tokenTimings: [{ token: " Direct", startTime: 0.1, endTime: 0.9 }],
      };
    },
    async transcribe(samplesBuf) {
      floatCalls.push(samplesBuf.length);
      return { text: "Long segment.", elapsed: 40 };
    },
  };

  const wav20s = wavFromSeconds([{ seconds: 20 }]);
  const unifiedSkipped = await manager.transcribe(wav20s, {
    modelName: "parakeet-unified-en-0.6b",
    cacheOnly: true,
    session: "sess-unified",
  });
  assert.deepEqual(unifiedSkipped, { text: "", elapsed: 0, skipped: true });
  assert.equal(wavCalls.length, 0);

  const tdt110mCache = await manager.transcribe(wav20s, {
    modelName: "parakeet-tdt-110m-en",
    cacheOnly: true,
    session: "sess-110m",
  });
  assert.deepEqual(tdt110mCache, {
    text: "",
    elapsed: 14,
    tokenTimings: [{ token: " Direct", startTime: 0.1, endTime: 0.9 }],
  });
  assert.equal(wavCalls.length, 1);
  assert.equal(wavCalls[0].opts.cacheOnly, true);
  assert.equal(wavCalls[0].opts.session, "sess-110m");

  const fastResult = await manager.transcribe(wav20s, {
    modelName: "openwhispr-ribbon-1",
    language: "en",
    includeTimings: false,
    session: "sess-1",
    closeSession: true,
  });
  assert.equal(fastResult.text, "Direct WAV decode.");
  assert.equal("sentenceTimings" in fastResult, false);
  assert.equal(wavCalls.length, 2);
  assert.equal(wavCalls[1].bytes, wav20s.length);
  assert.equal(wavCalls[1].opts.includeTimings, false);
  assert.equal(wavCalls[1].opts.session, "sess-1");
  assert.equal(wavCalls[1].opts.closeSession, true);
  assert.equal(floatCalls.length, 0);

  const wav360s = wavFromSeconds([{ seconds: 360 }]);
  const longResult = await manager.transcribe(wav360s, { modelName: "openwhispr-ribbon-1" });
  assert.equal(longResult.text, "Long segment. Long segment.");
  assert.deepEqual(floatCalls, [300 * SAMPLE_RATE * 4, 60 * SAMPLE_RATE * 4]);
});
