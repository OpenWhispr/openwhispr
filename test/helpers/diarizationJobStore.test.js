const test = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const {
  DiarizationJobStore,
  DiarizationJobQueue,
} = require("../../src/helpers/diarizationJobStore");

test("DiarizationJobStore persists job metadata + PCM atomically and removes cleanly", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-diar-store-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));

  const srcPcm = path.join(dir, "raw-source.pcm");
  fs.writeFileSync(srcPcm, Buffer.from([1, 2, 3, 4, 5, 6]));

  const store = new DiarizationJobStore(path.join(dir, "pending"));
  const job = await store.createJob(
    {
      jobId: "diar-101",
      sessionId: "diar-101",
      noteId: 67,
      transcriptSegments: [{ id: "seg-1", text: "Hello", source: "system", timestamp: 1000 }],
    },
    srcPcm
  );

  assert.ok(fs.existsSync(job.pcmPath));
  const listed = await store.listJobs();
  assert.equal(listed.length, 1);
  assert.equal(listed[0].noteId, 67);
  assert.equal(listed[0].attempts, 0);

  const attempted = await store.markAttempt("diar-101");
  assert.equal(attempted.attempts, 1);
  assert.equal(attempted.status, "running");

  await store.removeJob("diar-101");
  assert.equal((await store.listJobs()).length, 0);
  assert.equal(fs.existsSync(job.pcmPath), false);
});

test("DiarizationJobStore prunes stale, exhausted, corrupt, and missing-PCM jobs", async (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "ow-diar-prune-"));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const pendingDir = path.join(dir, "pending");
  const store = new DiarizationJobStore(pendingDir);

  const now = 1_800_000_000_000;
  const mkPcm = (name) => {
    const p = path.join(dir, name);
    fs.writeFileSync(p, Buffer.alloc(64));
    return p;
  };

  await store.createJob({ jobId: "valid-job", noteId: 1, createdAt: now - 60_000 }, mkPcm("a.pcm"));
  await store.createJob(
    { jobId: "old-job", noteId: 2, createdAt: now - 10 * 24 * 60 * 60 * 1000 },
    mkPcm("b.pcm")
  );
  await store.createJob(
    { jobId: "exhausted-job", noteId: 3, createdAt: now - 1000, attempts: 3 },
    mkPcm("c.pcm")
  );
  await store.createJob({ jobId: "missing-pcm", noteId: 4, createdAt: now - 1000 }, mkPcm("d.pcm"));
  fs.unlinkSync(path.join(pendingDir, "missing-pcm.pcm"));
  fs.writeFileSync(path.join(pendingDir, "orphan.pcm"), Buffer.alloc(16));

  const { removed, kept } = await store.pruneStaleJobs({ now });
  assert.equal(kept.length, 1);
  assert.equal(kept[0].jobId, "valid-job");
  assert.equal(removed.length, 3);
  assert.equal(fs.existsSync(path.join(pendingDir, "orphan.pcm")), false);
});

test("DiarizationJobQueue executes jobs serially with live progress snapshots", async () => {
  const events = [];
  const order = [];
  const queue = new DiarizationJobQueue({ onProgress: (ev) => events.push(ev) });

  let releaseFirst;
  const firstGate = new Promise((r) => {
    releaseFirst = r;
  });

  const p1 = queue.enqueue(
    { jobId: "j1", sessionId: "j1", noteId: 10 },
    async ({ reportProgress }) => {
      order.push("start-1");
      reportProgress({ stage: "segmenting", percent: 25 });
      await firstGate;
      reportProgress({ stage: "clustering", percent: 100 });
      order.push("end-1");
      return "ok-1";
    }
  );

  const p2 = queue.enqueue(
    { jobId: "j2", sessionId: "j2", noteId: 11 },
    async ({ reportProgress }) => {
      order.push("start-2");
      reportProgress({ stage: "embedding", percent: 70 });
      order.push("end-2");
      return "ok-2";
    }
  );

  assert.equal(queue.getPendingSnapshots().length, 2);
  assert.equal(queue.getPendingSnapshots()[0].status, "running");
  assert.equal(queue.getPendingSnapshots()[1].status, "queued");

  releaseFirst();
  const [r1, r2] = await Promise.all([p1, p2]);
  assert.equal(r1, "ok-1");
  assert.equal(r2, "ok-2");
  assert.deepEqual(order, ["start-1", "end-1", "start-2", "end-2"]);
  assert.equal(queue.getPendingSnapshots().length, 0);
  assert.ok(events.some((e) => e.jobId === "j1" && e.stage === "segmenting" && e.percent === 25));
  assert.ok(events.some((e) => e.jobId === "j2" && e.stage === "embedding" && e.percent === 70));
});
