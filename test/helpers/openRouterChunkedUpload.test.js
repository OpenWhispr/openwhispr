const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");

const {
  OPENROUTER_CHUNK_SECONDS,
  transcribeOpenRouterChunks,
} = require("../../src/helpers/openRouterChunkedUpload");

// A second of the splitter's 128 kbps MP3, and the sliver ffmpeg leaves when a
// length is an exact multiple of the piece (measured: 1,772 bytes).
const ONE_SECOND_BYTES = 16_000;
const SLIVER_BYTES = 1_772;

// Stands in for ffmpeg's segmenter: writes `count` pieces where it is told.
function fakeSplit(
  count,
  { durationSeconds = count * OPENROUTER_CHUNK_SECONDS, lastPieceBytes = ONE_SECOND_BYTES } = {}
) {
  const calls = [];
  const split = async (inputPath, outputDir, options) => {
    calls.push({ inputPath, outputDir, options });
    const chunkPaths = [];
    for (let i = 0; i < count; i++) {
      const piece = path.join(outputDir, `chunk-${String(i).padStart(3, "0")}.mp3`);
      fs.writeFileSync(piece, Buffer.alloc(i === count - 1 ? lastPieceBytes : ONE_SECOND_BYTES));
      chunkPaths.push(piece);
    }
    return { chunkPaths, durationSeconds };
  };
  return { split, calls };
}

const httpError = (statusCode, message = `API error: ${statusCode}`, extra = {}) =>
  Object.assign(new Error(message), { statusCode }, extra);
const pieceName = (piece) => path.basename(piece, ".mp3");
const noWait = { retryDelayMs: () => 0 };

test("a single-piece upload preserves paragraphs and list formatting", async () => {
  const { split } = fakeSplit(1);
  const text = "First paragraph.\n\nSecond paragraph.\n- First item\n  - Nested item";
  const result = await transcribeOpenRouterChunks({
    inputPath: "in",
    split,
    transcribeChunk: async () => ({ text }),
  });

  assert.equal(result.text, text);
});

test("a partial upload preserves formatting around gaps and silent pieces", async () => {
  const { split } = fakeSplit(4);
  const result = await transcribeOpenRouterChunks({
    inputPath: "in",
    split,
    transcribeChunk: async (piece) => {
      switch (pieceName(piece)) {
        case "chunk-000":
          return { text: "First paragraph.\n\nSecond paragraph." };
        case "chunk-001":
          throw httpError(400, "Audio file could not be decoded");
        case "chunk-002":
          return { text: "" };
        default:
          return { text: "- First item\r\n  - Nested item" };
      }
    },
  });

  assert.equal(
    result.text,
    "First paragraph.\n\nSecond paragraph. [missing audio 4:00-8:00] - First item\r\n  - Nested item"
  );
  assert.equal(result.failedChunks, 1);
});

async function until(predicate) {
  for (let i = 0; i < 200 && !predicate(); i++) await new Promise((r) => setImmediate(r));
  assert.ok(predicate(), "condition never became true");
}

test("a 30-minute upload goes out as eight 4-minute pieces, one at a time, in order", async () => {
  const { split, calls } = fakeSplit(8);
  const progress = [];
  const sent = [];
  let inFlight = 0;
  let maxInFlight = 0;
  const result = await transcribeOpenRouterChunks({
    inputPath: "/uploads/meeting.m4a",
    split,
    transcribeChunk: async (piece) => {
      maxInFlight = Math.max(maxInFlight, ++inFlight);
      await new Promise((resolve) => setImmediate(resolve));
      inFlight--;
      sent.push(pieceName(piece));
      return { text: `part ${sent.length}` };
    },
    onProgress: (event) => progress.push(event),
  });

  assert.equal(OPENROUTER_CHUNK_SECONDS, 240);
  assert.equal(calls[0].inputPath, "/uploads/meeting.m4a");
  assert.equal(calls[0].options.segmentDuration, 240);
  assert.equal(calls[0].options.audioOnly, true, "a video's frames must not ride along");
  assert.equal(calls[0].options.snapToSilence, true, "pieces snap to natural silence pauses");
  assert.equal(calls[0].options.audioBitrate, "128k", "the sliver check assumes 128 kbps");
  assert.equal(maxInFlight, 1, "pieces never overlap");
  assert.deepEqual(
    sent,
    Array.from({ length: 8 }, (_, i) => `chunk-00${i}`)
  );
  assert.equal(result.text, "part 1 part 2 part 3 part 4 part 5 part 6 part 7 part 8");
  assert.equal(result.warning, undefined);
  assert.deepEqual(progress[0], { stage: "splitting", chunksTotal: 0, chunksCompleted: 0 });
  assert.deepEqual(progress.at(-1), { stage: "transcribing", chunksTotal: 8, chunksCompleted: 8 });
  assert.equal(fs.existsSync(calls[0].outputDir), false, "pieces are deleted afterwards");
});

test("an account problem stops the upload at that piece", async () => {
  const cases = [
    [401, {}],
    [
      402,
      {
        code: "OPENROUTER_OUT_OF_CREDITS",
        messageKey: "hooks.audioRecording.errorDescriptions.openRouterOutOfCredits",
      },
    ],
    [403, {}],
    [404, {}],
  ];
  for (const [status, extra] of cases) {
    const { split } = fakeSplit(3);
    const sent = [];
    await assert.rejects(
      transcribeOpenRouterChunks({
        inputPath: "in",
        split,
        ...noWait,
        transcribeChunk: async (piece) => {
          sent.push(piece);
          if (sent.length === 2) throw httpError(status, `status ${status}`, extra);
          return { text: "ok" };
        },
      }),
      (err) => err.statusCode === status && err.code === extra.code
    );
    assert.equal(sent.length, 2, `${status}: nothing is sent after it`);
  }
});

test("a provider hiccup is retried and the piece still lands", async () => {
  const hiccups = [
    () => httpError(502),
    () => httpError(429),
    () => httpError(524),
    () => new Error("net::ERR_CONNECTION_RESET"),
  ];
  for (const hiccup of hiccups) {
    const { split } = fakeSplit(1);
    let attempts = 0;
    const result = await transcribeOpenRouterChunks({
      inputPath: "in",
      split,
      ...noWait,
      transcribeChunk: async () => {
        if (++attempts < 3) throw hiccup();
        return { text: "made it" };
      },
    });
    assert.equal(attempts, 3);
    assert.equal(result.text, "made it");
  }
});

test("no answer, or a rate limit that outlasts the retries, ends the upload early", async () => {
  const failures = [
    () => new Error("net::ERR_INTERNET_DISCONNECTED"),
    () => httpError(429, "Rate limit exceeded. Please try again later."),
  ];
  for (const failure of failures) {
    const { split } = fakeSplit(8);
    const sent = [];
    await assert.rejects(
      transcribeOpenRouterChunks({
        inputPath: "in",
        split,
        ...noWait,
        transcribeChunk: async (piece) => {
          sent.push(piece);
          throw failure();
        },
      }),
      { message: failure().message }
    );
    assert.equal(sent.length, 3, "three tries at the first piece, none at the other seven");
  }
});

// Everything before the stop was transcribed and billed; when it covers at least
// half the recording the user keeps it, with the rest marked as missing.
test("stopping near the end keeps the pieces already transcribed", async () => {
  const stops = [
    () => httpError(402, "Insufficient credits"),
    () => new Error("net::ERR_INTERNET_DISCONNECTED"),
  ];
  for (const stop of stops) {
    const { split } = fakeSplit(8);
    const sent = [];
    const result = await transcribeOpenRouterChunks({
      inputPath: "in",
      split,
      ...noWait,
      transcribeChunk: async (piece) => {
        sent.push(pieceName(piece));
        if (pieceName(piece) === "chunk-006") throw stop();
        return { text: pieceName(piece) };
      },
    });
    assert.equal(new Set(sent).size, 7, "nothing is sent after the stop");
    assert.equal(
      result.text,
      "chunk-000 chunk-001 chunk-002 chunk-003 chunk-004 chunk-005 [missing audio 24:00-32:00]"
    );
    assert.deepEqual([result.failedChunks, result.totalChunks], [2, 8]);
  }
});

test("a piece the provider rejects becomes a marked gap, not a failed upload", async () => {
  const { split } = fakeSplit(3);
  const attempts = new Map();
  const result = await transcribeOpenRouterChunks({
    inputPath: "in",
    split,
    ...noWait,
    transcribeChunk: async (piece) => {
      attempts.set(pieceName(piece), (attempts.get(pieceName(piece)) ?? 0) + 1);
      if (pieceName(piece) === "chunk-001") throw httpError(400, "Audio file could not be decoded");
      return { text: pieceName(piece) };
    },
  });
  assert.equal(result.text, "chunk-000 [missing audio 4:00-8:00] chunk-002");
  assert.deepEqual([result.failedChunks, result.totalChunks], [1, 3]);
  assert.equal(attempts.get("chunk-001"), 1, "a rejection is not retried");
});

test("when the model rejects every piece, the user sees the provider's reason", async () => {
  const { split } = fakeSplit(3);
  await assert.rejects(
    transcribeOpenRouterChunks({
      inputPath: "in",
      split,
      ...noWait,
      transcribeChunk: async () => {
        throw httpError(400, "The selected model does not support large audio inputs");
      },
    }),
    /does not support large audio inputs/
  );
});

test("silence is not lost audio, and an all-silent upload says so", async () => {
  const mixed = await transcribeOpenRouterChunks({
    inputPath: "in",
    split: fakeSplit(3).split,
    transcribeChunk: async (piece) => ({ text: pieceName(piece) === "chunk-001" ? " " : "words" }),
  });
  assert.equal(mixed.text, "words words");
  assert.equal(mixed.warning, undefined);

  await assert.rejects(
    transcribeOpenRouterChunks({
      inputPath: "in",
      split: fakeSplit(2).split,
      transcribeChunk: async () => ({ text: "" }),
    }),
    { code: "NO_SPEECH_DETECTED" }
  );

  // ElevenLabs Scribe's answer for a silent piece.
  await assert.rejects(
    transcribeOpenRouterChunks({
      inputPath: "in",
      split: fakeSplit(2).split,
      transcribeChunk: async () => ({ text: "[pause]" }),
    }),
    { code: "NO_SPEECH_DETECTED" }
  );
});

test("losing more than half the audio fails the upload", async () => {
  await assert.rejects(
    transcribeOpenRouterChunks({
      inputPath: "in",
      split: fakeSplit(3).split,
      ...noWait,
      transcribeChunk: async (piece) => {
        if (pieceName(piece) !== "chunk-000") throw httpError(502);
        return { text: "only this" };
      },
    }),
    { statusCode: 502 }
  );
});

test("a sliver ffmpeg leaves at the end is not sent", async () => {
  const { split } = fakeSplit(3, { lastPieceBytes: SLIVER_BYTES });
  const sent = [];
  const result = await transcribeOpenRouterChunks({
    inputPath: "in",
    split,
    transcribeChunk: async (piece) => {
      sent.push(pieceName(piece));
      return { text: pieceName(piece) };
    },
  });
  assert.deepEqual(sent, ["chunk-000", "chunk-001"]);
  assert.equal(result.warning, undefined);
});

// ffmpeg only estimates the length of a VBR MP3 without a header or a raw AAC
// file: a 257 s recording was reported as 79 s. The real 17 s last piece must
// still go out, and a lost one must not produce a backwards gap marker.
test("a last piece the length estimate misses is still sent", async () => {
  const sent = [];
  const result = await transcribeOpenRouterChunks({
    inputPath: "in",
    split: fakeSplit(2, { durationSeconds: 79.05 }).split,
    transcribeChunk: async (piece) => {
      sent.push(pieceName(piece));
      return { text: pieceName(piece) };
    },
  });
  assert.deepEqual(sent, ["chunk-000", "chunk-001"]);
  assert.equal(result.text, "chunk-000 chunk-001");

  const lostTail = await transcribeOpenRouterChunks({
    inputPath: "in",
    split: fakeSplit(3, { durationSeconds: 79.05 }).split,
    ...noWait,
    transcribeChunk: async (piece) => {
      if (pieceName(piece) === "chunk-002") throw httpError(400);
      return { text: pieceName(piece) };
    },
  });
  assert.equal(lostTail.text, "chunk-000 chunk-001 [missing audio 8:00-12:00]");
});

test("cancelling stops at the piece in flight and cleans up", async () => {
  const { split, calls } = fakeSplit(8);
  const controller = new AbortController();
  const sent = [];
  const job = transcribeOpenRouterChunks({
    inputPath: "in",
    split,
    signal: controller.signal,
    transcribeChunk: (piece, signal) =>
      new Promise((_resolve, reject) => {
        sent.push(piece);
        signal.addEventListener("abort", () =>
          reject(Object.assign(new Error("Aborted"), { name: "AbortError" }))
        );
      }),
  });
  await until(() => sent.length === 1);
  controller.abort();
  await assert.rejects(job, { name: "AbortError" });
  assert.equal(sent.length, 1);
  assert.equal(calls[0].options.signal, controller.signal, "a cancel also stops ffmpeg mid-split");
  assert.equal(fs.existsSync(calls[0].outputDir), false);
});

// Cancelling mid-split on Windows can leave ffmpeg holding a piece open, so the
// cleanup can fail; that must not replace the job's own result or error.
test("a failed cleanup does not replace the result", async (t) => {
  t.mock.method(fs, "rmSync", () => {
    throw Object.assign(new Error("EBUSY: resource busy or locked"), { code: "EBUSY" });
  });
  const result = await transcribeOpenRouterChunks({
    inputPath: "in",
    split: fakeSplit(1).split,
    transcribeChunk: async () => ({ text: "kept" }),
  });
  assert.equal(result.text, "kept");
});

test("WAV chunk mode forwards outputFormat and trims trailing WAV slivers below 0.5s", async () => {
  const calls = [];
  const wavSplit = async (inputPath, outputDir, options) => {
    calls.push({ inputPath, outputDir, options });
    const pieces = [path.join(outputDir, "chunk-000.wav"), path.join(outputDir, "chunk-001.wav")];
    fs.writeFileSync(pieces[0], Buffer.alloc(32_000));
    fs.writeFileSync(pieces[1], Buffer.alloc(15_999)); // < 16,000 B (0.5 s at 16 kHz mono WAV)
    return { chunkPaths: pieces, durationSeconds: 30.2 };
  };
  const sent = [];
  const result = await transcribeOpenRouterChunks({
    inputPath: "in",
    split: wavSplit,
    segmentSeconds: 30,
    outputFormat: "wav",
    transcribeChunk: async (piece) => {
      sent.push(path.basename(piece));
      return { text: "segment" };
    },
  });

  assert.equal(calls[0].options.outputFormat, "wav");
  assert.equal(calls[0].options.segmentDuration, 30);
  assert.deepEqual(sent, ["chunk-000.wav"]);
  assert.equal(result.text, "segment");
});
