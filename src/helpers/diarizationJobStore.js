const fs = require("fs");
const fsPromises = require("fs").promises;
const path = require("path");
const debugLogger = require("./debugLogger");

const DEFAULT_MAX_AGE_MS = 7 * 24 * 60 * 60 * 1000; // 7 days
const DEFAULT_MAX_ATTEMPTS = 3;

function sanitizeJobId(jobId) {
  return String(jobId || `diar-${Date.now()}`).replace(/[^a-zA-Z0-9_-]/g, "_");
}

async function writeJsonAtomic(filePath, data) {
  const tmpPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  await fsPromises.writeFile(tmpPath, JSON.stringify(data, null, 2), { mode: 0o600 });
  await fsPromises.rename(tmpPath, filePath);
}

class DiarizationJobStore {
  constructor(baseDir) {
    this.baseDir = baseDir;
  }

  async _ensureDir() {
    await fsPromises.mkdir(this.baseDir, { recursive: true, mode: 0o700 });
  }

  _metaPath(jobId) {
    return path.join(this.baseDir, `${sanitizeJobId(jobId)}.json`);
  }

  _pcmPath(jobId) {
    return path.join(this.baseDir, `${sanitizeJobId(jobId)}.pcm`);
  }

  async createJob(jobData, sourcePcmPath) {
    await this._ensureDir();
    const jobId = sanitizeJobId(jobData.jobId || jobData.sessionId || `diar-${Date.now()}`);
    const destPcmPath = this._pcmPath(jobId);

    if (sourcePcmPath && fs.existsSync(sourcePcmPath)) {
      if (path.resolve(sourcePcmPath) !== path.resolve(destPcmPath)) {
        try {
          await fsPromises.rename(sourcePcmPath, destPcmPath);
        } catch (err) {
          if (err.code === "EXDEV") {
            await fsPromises.copyFile(sourcePcmPath, destPcmPath);
            await fsPromises.unlink(sourcePcmPath).catch(() => {});
          } else {
            throw err;
          }
        }
      }
    }

    const record = {
      ...jobData,
      jobId,
      sessionId: jobData.sessionId || jobId,
      pcmPath: destPcmPath,
      createdAt: jobData.createdAt || Date.now(),
      attempts: jobData.attempts || 0,
      status: "pending",
    };

    await writeJsonAtomic(this._metaPath(jobId), record);
    return record;
  }

  async listJobs() {
    if (!fs.existsSync(this.baseDir)) return [];
    const entries = await fsPromises.readdir(this.baseDir);
    const jobs = [];
    for (const name of entries) {
      if (!name.endsWith(".json")) continue;
      const fullPath = path.join(this.baseDir, name);
      try {
        const raw = await fsPromises.readFile(fullPath, "utf8");
        const parsed = JSON.parse(raw);
        if (parsed && parsed.jobId) jobs.push(parsed);
      } catch (err) {
        debugLogger.warn("Skipping corrupt pending diarization job file", {
          file: fullPath,
          error: err.message,
        });
      }
    }
    jobs.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    return jobs;
  }

  async markAttempt(jobId) {
    const metaPath = this._metaPath(jobId);
    if (!fs.existsSync(metaPath)) return null;
    try {
      const record = JSON.parse(await fsPromises.readFile(metaPath, "utf8"));
      record.attempts = (record.attempts || 0) + 1;
      record.status = "running";
      record.lastAttemptAt = Date.now();
      await writeJsonAtomic(metaPath, record);
      return record;
    } catch {
      return null;
    }
  }

  async removeJob(jobId) {
    const metaPath = this._metaPath(jobId);
    const pcmPath = this._pcmPath(jobId);
    await Promise.all([
      fsPromises.unlink(metaPath).catch(() => {}),
      fsPromises.unlink(pcmPath).catch(() => {}),
    ]);
  }

  async pruneStaleJobs({
    maxAgeMs = DEFAULT_MAX_AGE_MS,
    maxAttempts = DEFAULT_MAX_ATTEMPTS,
    now = Date.now(),
  } = {}) {
    if (!fs.existsSync(this.baseDir)) return { removed: [], kept: [] };
    const entries = await fsPromises.readdir(this.baseDir);
    const validPcmNames = new Set();
    const removed = [];
    const kept = [];

    for (const name of entries) {
      const fullPath = path.join(this.baseDir, name);
      if (name.endsWith(".tmp")) {
        await fsPromises.unlink(fullPath).catch(() => {});
        continue;
      }
      if (!name.endsWith(".json")) continue;

      let job = null;
      try {
        job = JSON.parse(await fsPromises.readFile(fullPath, "utf8"));
      } catch {
        await fsPromises.unlink(fullPath).catch(() => {});
        removed.push(name);
        continue;
      }

      const ageMs = now - (job.createdAt || 0);
      const pcmExists = Boolean(job.pcmPath && fs.existsSync(job.pcmPath));
      const tooOld = ageMs > maxAgeMs;
      const exhausted = (job.attempts || 0) >= maxAttempts;

      if (!pcmExists || tooOld || exhausted) {
        await this.removeJob(job.jobId || name.replace(/\.json$/, ""));
        removed.push(job.jobId || name);
      } else {
        validPcmNames.add(path.basename(job.pcmPath));
        kept.push(job);
      }
    }

    // Remove orphan .pcm files that no longer have a valid .json descriptor.
    for (const name of entries) {
      if (name.endsWith(".pcm") && !validPcmNames.has(name)) {
        await fsPromises.unlink(path.join(this.baseDir, name)).catch(() => {});
      }
    }

    kept.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
    return { removed, kept };
  }
}

class DiarizationJobQueue {
  constructor({ onProgress = null } = {}) {
    this._onProgress = onProgress;
    this._queue = [];
    this._active = null;
    this._snapshots = new Map();
    this._processing = false;
  }

  enqueue(job, runner) {
    const jobId = job.jobId || job.sessionId;
    if (this._snapshots.has(jobId)) {
      return this._snapshots.get(jobId).promise;
    }

    let resolvePromise;
    let rejectPromise;
    const promise = new Promise((res, rej) => {
      resolvePromise = res;
      rejectPromise = rej;
    });

    const snapshot = {
      jobId,
      sessionId: job.sessionId || jobId,
      noteId: job.noteId ?? null,
      status: "queued",
      stage: "queued",
      percent: 0,
      createdAt: job.createdAt || Date.now(),
      attempts: job.attempts || 0,
      resumed: Boolean(job.resumed),
      promise,
    };
    this._snapshots.set(jobId, snapshot);
    this._queue.push({ job, runner, snapshot, resolvePromise, rejectPromise });
    void this._drain();
    return promise;
  }

  updateProgress(jobId, { stage, percent }) {
    const snapshot = this._snapshots.get(jobId);
    if (!snapshot) return;
    if (stage != null) snapshot.stage = stage;
    if (typeof percent === "number" && Number.isFinite(percent)) {
      snapshot.percent = Math.max(0, Math.min(100, Math.round(percent)));
    }
    this._onProgress?.({
      jobId: snapshot.jobId,
      sessionId: snapshot.sessionId,
      noteId: snapshot.noteId,
      stage: snapshot.stage,
      percent: snapshot.percent,
      resumed: snapshot.resumed,
    });
  }

  getPendingSnapshots() {
    const out = [];
    for (const s of this._snapshots.values()) {
      out.push({
        jobId: s.jobId,
        sessionId: s.sessionId,
        noteId: s.noteId,
        status: s.status,
        stage: s.stage,
        percent: s.percent,
        createdAt: s.createdAt,
        attempts: s.attempts,
        resumed: s.resumed,
      });
    }
    return out;
  }

  async _drain() {
    if (this._processing) return;
    this._processing = true;
    try {
      while (this._queue.length > 0) {
        const entry = this._queue.shift();
        this._active = entry;
        entry.snapshot.status = "running";
        try {
          const result = await entry.runner({
            reportProgress: ({ stage, percent }) =>
              this.updateProgress(entry.snapshot.jobId, { stage, percent }),
          });
          entry.resolvePromise(result);
        } catch (err) {
          entry.rejectPromise(err);
        } finally {
          this._snapshots.delete(entry.snapshot.jobId);
          this._active = null;
        }
      }
    } finally {
      this._processing = false;
    }
  }
}

module.exports = {
  DEFAULT_MAX_AGE_MS,
  DEFAULT_MAX_ATTEMPTS,
  DiarizationJobStore,
  DiarizationJobQueue,
};
