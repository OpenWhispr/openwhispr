// Reports how long an OpenWhispr Cloud meeting has been recording, so the API
// can meter meeting hours per month. Each report is the recording's total so
// far and the API keeps the highest, so a lost or repeated report is harmless.
// Time runs from start to stop: muting keeps the stream open, so it counts.

const REPORT_INTERVAL_MS = 5 * 60 * 1000;

// Note Recording's "openwhispr" mode always streams on a server-minted token
// (resolveMeetingTranscriptionOptions); BYOK, local and enterprise never do.
const isCloudMeteredMeeting = (options) => options?.mode === "openwhispr";

function createMeetingUsageMeter({ report, now = Date.now, intervalMs = REPORT_INTERVAL_MS }) {
  const meters = new Map();

  const send = (sessionId, startedAt) =>
    report({ sessionId, seconds: Math.floor((now() - startedAt) / 1000) }).catch(() => {});

  return {
    start(sessionId) {
      if (meters.has(sessionId)) return;
      const startedAt = now();
      const timer = setInterval(() => send(sessionId, startedAt), intervalMs);
      timer.unref?.();
      meters.set(sessionId, { startedAt, timer });
    },
    stop(sessionId) {
      const meter = meters.get(sessionId);
      if (!meter) return Promise.resolve();
      meters.delete(sessionId);
      clearInterval(meter.timer);
      return send(sessionId, meter.startedAt);
    },
  };
}

module.exports = { REPORT_INTERVAL_MS, createMeetingUsageMeter, isCloudMeteredMeeting };
