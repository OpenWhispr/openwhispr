const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const debugLogger = require("./debugLogger");
const { getMeetingJoinUrl } = require("./meetingJoinUrl");
const {
  PARTICIPANT_NOTICE_METHODS,
  normalizeParticipantNoticeFallbackReason,
} = require("./meetingRecordingPolicy");

const DEFAULT_PROBE_TIMEOUT_MS = 4500;
const DEFAULT_POST_TIMEOUT_MS = 8000;
const DEFAULT_LOBBY_WAIT_MS = 12000;
const DEFAULT_LOBBY_POLL_MS = 1200;
const SUPPORTED_CLIENTS = ["zoom", "teams"];

function binaryNameForPlatform(platform = process.platform) {
  if (platform === "darwin") return "macos-meeting-chat";
  if (platform === "win32") return "windows-meeting-chat.exe";
  return null;
}

function resolveMeetingChatBinaryPath(platform = process.platform) {
  const binaryName = binaryNameForPlatform(platform);
  if (!binaryName) return null;

  const candidates = [
    ...(process.resourcesPath ? [path.join(process.resourcesPath, "bin", binaryName)] : []),
    path.join(__dirname, "..", "..", "resources", "bin", binaryName),
  ];

  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // Try next candidate
    }
  }
  return null;
}

function extractZoomMeetingId(pathname) {
  const match = /^\/(?:j|w)\/(\d{6,15})/i.exec(pathname || "");
  return match ? match[1] : null;
}

function classifyMeetingJoinUrl(rawUrl) {
  if (!rawUrl || typeof rawUrl !== "string") return null;
  try {
    const parsed = new URL(rawUrl.trim());
    const host = parsed.hostname.toLowerCase();
    if (host === "zoom.us" || host.endsWith(".zoom.us")) {
      return {
        supported: true,
        client: "zoom",
        meetingId: extractZoomMeetingId(parsed.pathname),
      };
    }
    if (host === "teams.microsoft.com" || host === "teams.live.com") {
      return {
        supported: true,
        client: "teams",
        meetingId: null,
      };
    }
    if (host === "meet.google.com") {
      return { supported: false, clientHint: "google-meet" };
    }
    if (host === "webex.com" || host.endsWith(".webex.com")) {
      return { supported: false, clientHint: "webex" };
    }
    if (host === "chime.aws") {
      return { supported: false, clientHint: "chime" };
    }
    return { supported: false, clientHint: "other" };
  } catch {
    return null;
  }
}

function parseHelperJson(stdout) {
  if (!stdout || typeof stdout !== "string") return null;
  const lines = stdout
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  for (let i = lines.length - 1; i >= 0; i--) {
    try {
      const parsed = JSON.parse(lines[i]);
      if (parsed && typeof parsed === "object") return parsed;
    } catch {
      // Keep scanning backwards for a valid JSON line
    }
  }
  return null;
}

function abortableSleep(ms, signal) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve(false);
      return;
    }
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve(true);
    }, ms);
    function onAbort() {
      clearTimeout(timer);
      resolve(false);
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function runNativeHelper({ binaryPath, args, stdinText = null, timeoutMs, signal }) {
  return new Promise((resolve) => {
    if (signal?.aborted) {
      resolve({ aborted: true, parsed: null });
      return;
    }

    let settled = false;
    let stdout = "";
    let stderr = "";
    let child;
    const hasStdin = stdinText !== null && stdinText !== undefined;

    try {
      child = spawn(binaryPath, args, {
        stdio: [hasStdin ? "pipe" : "ignore", "pipe", "pipe"],
        windowsHide: true,
      });
    } catch (error) {
      resolve({ aborted: false, parsed: null, error: error.message });
      return;
    }

    // Prevent unhandled EPIPE when helper exits early (e.g., permission_denied or crash).
    child.stdin?.on("error", () => {});

    const finish = (outcome) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      signal?.removeEventListener("abort", onAbort);
      resolve(outcome);
    };

    const killChild = () => {
      try {
        child.kill("SIGTERM");
      } catch {
        // Process already exited
      }
    };

    const onAbort = () => {
      killChild();
      finish({ aborted: true, parsed: null });
    };

    const timer = setTimeout(() => {
      killChild();
      finish({ aborted: false, timedOut: true, parsed: parseHelperJson(stdout) });
    }, timeoutMs);

    signal?.addEventListener("abort", onAbort, { once: true });

    child.stdout.setEncoding("utf8");
    child.stdout.on("data", (chunk) => {
      stdout += chunk;
    });

    child.stderr.setEncoding("utf8");
    child.stderr.on("data", (chunk) => {
      stderr += chunk;
    });

    child.on("error", (error) => {
      finish({ aborted: false, parsed: null, error: error.message });
    });

    child.on("close", (code) => {
      finish({
        aborted: Boolean(signal?.aborted),
        code,
        parsed: parseHelperJson(stdout),
        stderr: stderr.trim() || undefined,
      });
    });

    if (hasStdin && child.stdin) {
      try {
        child.stdin.write(stdinText, "utf8");
        child.stdin.end();
      } catch {
        // Child may exit before consuming stdin
      }
    }
  });
}

function createMeetingParticipantNotifier({
  platform = process.platform,
  resolveBinaryPath = () => resolveMeetingChatBinaryPath(platform),
  runHelper = runNativeHelper,
  sleep = abortableSleep,
  now = Date.now,
  probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  postTimeoutMs = DEFAULT_POST_TIMEOUT_MS,
  lobbyWaitMs = DEFAULT_LOBBY_WAIT_MS,
  lobbyPollMs = DEFAULT_LOBBY_POLL_MS,
  logger = debugLogger,
} = {}) {
  function buildStdinPayload({ notice, meetingId, title } = {}) {
    const payload = {};
    if (typeof notice === "string" && notice) payload.notice = notice;
    if (typeof meetingId === "string" && meetingId) payload.meetingId = meetingId;
    if (typeof title === "string" && title.trim()) payload.title = title.trim().slice(0, 160);
    return Object.keys(payload).length > 0 ? `${JSON.stringify(payload)}\n` : null;
  }

  function logFallback(client, reason, detail) {
    logger?.info?.(
      "Automatic participant notice fell back to manual confirmation",
      {
        client,
        reason,
        ...(typeof detail === "string" && detail ? { detail } : {}),
      },
      "meeting"
    );
  }

  async function probeClient(binaryPath, client, hint, signal) {
    // Pass private meeting metadata via stdin JSON rather than process argv.
    const stdinText = buildStdinPayload(hint);
    const args = ["--probe", "--client", client, ...(stdinText ? ["--stdin-json"] : [])];
    const res = await runHelper({
      binaryPath,
      args,
      stdinText,
      timeoutMs: probeTimeoutMs,
      signal,
    });
    if (res.aborted || signal?.aborted) return { client, state: "cancelled" };
    const state = typeof res.parsed?.state === "string" ? res.parsed.state : "unavailable";
    return { client, state };
  }

  async function waitForLobbyAdmission(binaryPath, client, hint, signal, onStatus) {
    onStatus?.({ phase: "waiting-lobby", client });
    const deadline = now() + lobbyWaitMs;
    while (now() < deadline) {
      const slept = await sleep(lobbyPollMs, signal);
      if (!slept || signal?.aborted) return { status: "cancelled" };
      const probe = await probeClient(binaryPath, client, hint, signal);
      if (probe.state === "cancelled") return { status: "cancelled" };
      if (probe.state === "joined") return { status: "joined" };
      if (probe.state === "ambiguous") {
        logFallback(client, "ambiguous_meeting");
        return { status: "fallback", reason: "ambiguous_meeting", client };
      }
      if (probe.state === "permission_denied") {
        logFallback(client, "permission_denied");
        return { status: "fallback", reason: "permission_denied", client };
      }
      if (probe.state === "not_in_meeting") {
        logFallback(client, "no_active_meeting");
        return { status: "fallback", reason: "no_active_meeting", client };
      }
    }
    logFallback(client, "lobby_waiting");
    return { status: "fallback", reason: "lobby_waiting", client };
  }

  async function attemptAutomaticNotice({
    event = null,
    noticeText,
    signal,
    onStatus,
    beforePost,
  } = {}) {
    if (signal?.aborted) return { status: "cancelled" };

    const trimmedNotice = typeof noticeText === "string" ? noticeText.trim() : "";
    if (!trimmedNotice) {
      return { status: "fallback", reason: "chat_unavailable", client: null };
    }

    const joinUrl = event ? getMeetingJoinUrl(event) : null;
    const urlInfo = classifyMeetingJoinUrl(joinUrl);
    if (urlInfo && !urlInfo.supported) {
      logger?.info?.(
        "Automatic participant notice skipped for unsupported meeting client",
        { clientHint: urlInfo.clientHint },
        "meeting"
      );
      return {
        status: "fallback",
        reason: "unsupported_client",
        client: urlInfo.clientHint,
      };
    }

    const binaryPath = resolveBinaryPath();
    if (!binaryPath) {
      logFallback(urlInfo?.client ?? null, "unsupported_platform");
      return {
        status: "fallback",
        reason: "unsupported_platform",
        client: urlInfo?.client ?? null,
      };
    }

    const hint = {
      meetingId: urlInfo?.meetingId ?? null,
      title: typeof event?.summary === "string" ? event.summary : null,
    };

    let targetClient = urlInfo?.client ?? null;
    let initialState = null;

    if (targetClient) {
      const probe = await probeClient(binaryPath, targetClient, hint, signal);
      if (probe.state === "cancelled" || signal?.aborted) return { status: "cancelled" };
      initialState = probe.state;
    } else {
      const probes = await Promise.all(
        SUPPORTED_CLIENTS.map((client) => probeClient(binaryPath, client, hint, signal))
      );
      if (signal?.aborted || probes.some((p) => p.state === "cancelled")) {
        return { status: "cancelled" };
      }
      if (probes.some((p) => p.state === "permission_denied")) {
        logFallback(null, "permission_denied");
        return { status: "fallback", reason: "permission_denied", client: null };
      }
      if (probes.some((p) => p.state === "ambiguous")) {
        logFallback(null, "ambiguous_meeting");
        return { status: "fallback", reason: "ambiguous_meeting", client: null };
      }
      const joined = probes.filter((p) => p.state === "joined");
      if (joined.length > 1) {
        logFallback(null, "ambiguous_meeting");
        return { status: "fallback", reason: "ambiguous_meeting", client: null };
      }
      if (joined.length === 1) {
        targetClient = joined[0].client;
        initialState = "joined";
      } else {
        const lobbies = probes.filter((p) => p.state === "lobby");
        if (lobbies.length > 1) {
          logFallback(null, "ambiguous_meeting");
          return { status: "fallback", reason: "ambiguous_meeting", client: null };
        }
        if (lobbies.length === 1) {
          targetClient = lobbies[0].client;
          initialState = "lobby";
        } else if (probes.every((p) => p.state === "unavailable")) {
          logFallback(null, "chat_unavailable", "probe_unavailable");
          return { status: "fallback", reason: "chat_unavailable", client: null };
        } else {
          logFallback(null, "no_active_meeting");
          return { status: "fallback", reason: "no_active_meeting", client: null };
        }
      }
    }

    if (initialState === "permission_denied") {
      logFallback(targetClient, "permission_denied");
      return { status: "fallback", reason: "permission_denied", client: targetClient };
    }
    if (initialState === "ambiguous") {
      logFallback(targetClient, "ambiguous_meeting");
      return { status: "fallback", reason: "ambiguous_meeting", client: targetClient };
    }
    if (initialState === "not_in_meeting") {
      logFallback(targetClient, "no_active_meeting");
      return { status: "fallback", reason: "no_active_meeting", client: targetClient };
    }
    if (initialState === "lobby") {
      const waited = await waitForLobbyAdmission(binaryPath, targetClient, hint, signal, onStatus);
      if (waited.status !== "joined") return waited;
      initialState = "joined";
    }
    if (initialState !== "joined") {
      logFallback(targetClient, "chat_unavailable", "unexpected_probe_state");
      return { status: "fallback", reason: "chat_unavailable", client: targetClient };
    }

    if (signal?.aborted) return { status: "cancelled" };

    if (beforePost) {
      const check = await beforePost();
      if (!check?.ok) {
        return check?.notRequired ? { status: "not_required" } : { status: "cancelled" };
      }
    }

    onStatus?.({ phase: "posting", client: targetClient });

    const postResult = await runHelper({
      binaryPath,
      args: [
        "--post",
        "--client",
        targetClient,
        "--stdin-json",
        "--timeout-ms",
        String(Math.min(postTimeoutMs, 5000)),
      ],
      stdinText: buildStdinPayload({ notice: trimmedNotice, ...hint }),
      timeoutMs: postTimeoutMs,
      signal,
    });

    if (postResult.aborted || signal?.aborted) {
      return { status: "cancelled" };
    }

    if (postResult.parsed?.status === "posted") {
      logger?.info?.(
        "Automatic participant notice confirmed in meeting chat",
        { client: targetClient },
        "meeting"
      );
      return {
        status: "posted",
        method: PARTICIPANT_NOTICE_METHODS.AUTOMATIC,
        client: targetClient,
      };
    }

    const reason = normalizeParticipantNoticeFallbackReason(
      postResult.parsed?.reason || (postResult.timedOut ? "delivery_uncertain" : "chat_unavailable")
    );
    logFallback(targetClient, reason, postResult.parsed?.detail);
    return {
      status: "fallback",
      reason,
      client: targetClient,
    };
  }

  return {
    attemptAutomaticNotice,
  };
}

module.exports = {
  createMeetingParticipantNotifier,
  classifyMeetingJoinUrl,
  resolveMeetingChatBinaryPath,
  parseHelperJson,
  runNativeHelper,
};
