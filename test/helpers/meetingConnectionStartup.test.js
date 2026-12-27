const test = require("node:test");
const assert = require("node:assert/strict");
const {
  connectMeetingWithRetry,
  isTransientMeetingConnectionError,
} = require("../../src/helpers/meetingConnectionStartup");
const { createServerTokenPoster } = require("../../src/helpers/realtimeTokenProviders");

const failure = (fields, message = "failed") => Object.assign(new Error(message), fields);
const fast = { retryDelays: [1, 1] };

test("transport failures from every meeting provider are worth a fresh connection", () => {
  for (const error of [
    failure({ networkCode: "ETIMEDOUT" }), // OpenAI, Deepgram, AssemblyAI, Corti, Sarvam timeouts
    failure({ networkCode: "ECONNRESET" }), // a 1006 close before ready
    failure({ code: "ECONNRESET" }), // a raw socket error
    failure({ code: "ENOTFOUND" }),
    failure({ code: "ECONNREFUSED" }),
    failure({ code: "TIMEOUT" }), // the enterprise transport's dial
    failure({ code: "PROVIDER_TIMEOUT" }), // ElevenLabs
    failure({ code: "PROVIDER_UNAVAILABLE" }),
    failure({ code: "PROVIDER_UNREACHABLE", cause: failure({ code: "ECONNRESET" }) }),
    failure({ code: "NETWORK_ERROR", networkCode: "UND_ERR_SOCKET" }), // a token request
    failure({ code: "NETWORK_ERROR", networkCode: "TimeoutError" }),
    failure({ code: "NETWORK_ERROR", cause: failure({ code: "ECONNRESET" }) }),
    failure({ code: "PROXY_FAILED", cause: failure({ code: "ETIMEDOUT" }) }),
    failure({ status: 503 }, "Token request failed: 503"),
    failure({}, "Unexpected server response: 502"),
    failure({}, "net::ERR_CONNECTION_RESET"),
    failure({}, "net::ERR_INTERNET_DISCONNECTED"),
    failure({}, "net::ERR_HTTP2_PROTOCOL_ERROR"),
    failure({ cause: failure({ code: "UND_ERR_CONNECT_TIMEOUT" }) }, "fetch failed"),
  ])
    assert.equal(isTransientMeetingConnectionError(error), true, error.message);
});

test("refusals and unknown failures surface at once", () => {
  for (const error of [
    failure({ code: "ETIMEDOUT", fatal: true }),
    failure({ code: "AUTH_REQUIRED" }),
    failure({ code: "DEVICE_POLICY_BLOCKED" }),
    failure({ code: "POLICY_MEETING_RECORDING_DISABLED", status: 503 }),
    failure({ code: "PROVIDER_AUTH_FAILED" }),
    failure({ code: "PROVIDER_RATE_LIMITED" }),
    failure({ code: "PROVIDER_UNREACHABLE", cause: failure({ code: "CERT_HAS_EXPIRED" }) }),
    failure({
      code: "PROVIDER_UNREACHABLE",
      cause: failure({ code: "SELF_SIGNED_CERT_IN_CHAIN" }),
    }),
    failure({
      code: "PROVIDER_UNREACHABLE",
      cause: failure({ code: "ERR_TLS_CERT_ALTNAME_INVALID" }),
    }),
    failure({ code: "PROXY_FAILED", cause: failure({ code: "CERT_UNTRUSTED" }) }),
    failure({ status: 401 }, "Token request failed: 401"),
    failure({}, "Unexpected server response: 401"),
    failure({}, "net::ERR_ABORTED"),
    failure({}, "Invalid model"),
    new DOMException("This operation was aborted", "AbortError"),
    null,
  ])
    assert.equal(isTransientMeetingConnectionError(error), false, String(error?.message));
});

test("a transient failure is retried with a fresh attempt", async () => {
  const retries = [];
  let attempts = 0;
  const result = await connectMeetingWithRetry(
    async () => {
      attempts++;
      if (attempts === 1) throw failure({ networkCode: "ETIMEDOUT" });
      return "connected";
    },
    { ...fast, signal: new AbortController().signal, onRetry: (...args) => retries.push(args) }
  );
  assert.equal(result, "connected");
  assert.equal(attempts, 2);
  assert.deepEqual(retries, [[1, "ETIMEDOUT"]]);
});

test("running out of attempts keeps what the renderer needs to word the last failure", async () => {
  let attempts = 0;
  const last = failure(
    {
      code: "NETWORK_ERROR",
      networkCode: "EAI_AGAIN",
      messageKey: "streaming.errors.cloudUnreachable.dnsBlocked",
      messageParams: { provider: "ElevenLabs" },
      status: 503,
    },
    "getaddrinfo EAI_AGAIN"
  );
  await assert.rejects(
    connectMeetingWithRetry(
      async () => {
        attempts++;
        throw last;
      },
      { ...fast, signal: new AbortController().signal }
    ),
    (error) => {
      assert.equal(error.code, "MEETING_CONNECTION_RETRIES_EXHAUSTED");
      assert.equal(error.message, "getaddrinfo EAI_AGAIN");
      assert.equal(error.messageKey, "streaming.errors.cloudUnreachable.dnsBlocked");
      assert.deepEqual(error.messageParams, { provider: "ElevenLabs" });
      assert.equal(error.networkCode, "EAI_AGAIN");
      assert.equal(error.status, 503);
      assert.equal(error.cause, last);
      return true;
    }
  );
  assert.equal(attempts, 3);
});

test("a refusal is never retried", async () => {
  let attempts = 0;
  const refused = failure({ code: "AUTH_REQUIRED" });
  await assert.rejects(
    connectMeetingWithRetry(
      async () => {
        attempts++;
        throw refused;
      },
      { ...fast, signal: new AbortController().signal }
    ),
    (error) => error === refused
  );
  assert.equal(attempts, 1);
});

test("an attempt's own refusal outranks the abort that followed it", async () => {
  const controller = new AbortController();
  const blocked = failure({ code: "DEVICE_POLICY_BLOCKED" });
  await assert.rejects(
    connectMeetingWithRetry(
      async () => {
        controller.abort();
        throw blocked;
      },
      { ...fast, signal: controller.signal }
    ),
    (error) => error === blocked
  );
});

test("a cancelled start says why when the policy ended it", async () => {
  const controller = new AbortController();
  const policyRefusal = failure({ code: "DEVICE_POLICY_BLOCKED" });
  await assert.rejects(
    connectMeetingWithRetry(
      (signal) =>
        new Promise((_, reject) => {
          signal.addEventListener("abort", () => reject(signal.reason), { once: true });
          controller.abort();
        }),
      {
        ...fast,
        signal: controller.signal,
        explainAbort: () => {
          throw policyRefusal;
        },
      }
    ),
    (error) => error === policyRefusal
  );
});

test("a stop during the wait before a retry ends the start without another attempt", async () => {
  const controller = new AbortController();
  let attempts = 0;
  await assert.rejects(
    connectMeetingWithRetry(
      async () => {
        attempts++;
        throw failure({ networkCode: "ECONNRESET" });
      },
      {
        retryDelays: [5_000, 5_000],
        signal: controller.signal,
        onRetry: () => setImmediate(() => controller.abort()),
      }
    ),
    { name: "AbortError" }
  );
  assert.equal(attempts, 1);
});

test("retries end at the budget, cutting an attempt that runs past it", async () => {
  for (const abortShape of [
    (signal) => signal.reason,
    () => new DOMException("The operation was aborted", "AbortError"),
    () => new Error("net::ERR_ABORTED"),
    () => new Error("Realtime connection cancelled"),
  ]) {
    let attempts = 0;
    await assert.rejects(
      connectMeetingWithRetry(
        (signal) => {
          attempts++;
          if (attempts === 1) return Promise.reject(failure({ networkCode: "ETIMEDOUT" }));
          // A retry that hangs is ended by the budget, not left to its own timeout.
          return new Promise((_, reject) =>
            signal.addEventListener("abort", () => reject(abortShape(signal)), { once: true })
          );
        },
        {
          retryDelays: [1, 1],
          retryBudgetMs: 60,
          minRetryWindowMs: 20,
          signal: new AbortController().signal,
        }
      ),
      { code: "MEETING_CONNECTION_RETRIES_EXHAUSTED", networkCode: "ETIMEDOUT" }
    );
    assert.equal(attempts, 2);
  }
});

test("the first attempt keeps its own timeouts, and no retry starts without room to finish", async () => {
  let attempts = 0;
  await assert.rejects(
    connectMeetingWithRetry(
      async () => {
        attempts++;
        await new Promise((resolve) => setTimeout(resolve, 60));
        throw failure({ networkCode: "ETIMEDOUT" });
      },
      { retryDelays: [1, 1], retryBudgetMs: 50, signal: new AbortController().signal }
    ),
    { code: "MEETING_CONNECTION_RETRIES_EXHAUSTED" }
  );
  assert.equal(attempts, 1);

  const result = await connectMeetingWithRetry(
    async () => {
      await new Promise((resolve) => setTimeout(resolve, 60));
      return "slow but connected";
    },
    { retryDelays: [1, 1], retryBudgetMs: 10, signal: new AbortController().signal }
  );
  assert.equal(result, "slow but connected");
});

test("cyclic error causes never overflow transient classification", () => {
  const cyclic = failure({ code: "PROXY_FAILED" });
  cyclic.cause = cyclic;
  assert.equal(isTransientMeetingConnectionError(cyclic), false);
});

test("createServerTokenPoster rethrows aborts directly instead of wrapping them as NETWORK_ERROR", async () => {
  let logged = 0;
  const postServerToken = createServerTokenPoster({
    getApiUrl: () => "https://api.openwhispr.test",
    getAuthHeader: async () => ({ Authorization: "Bearer test" }),
    proxyFetch: (_url, { signal }) =>
      new Promise((_resolve, reject) => {
        signal.addEventListener(
          "abort",
          () => reject(new DOMException("This operation was aborted", "AbortError")),
          { once: true }
        );
      }),
    withPolicyHeaders: (headers) => headers,
    classifyAndLog: () => {
      logged++;
      return {
        code: "AbortError",
        messageKey: "streaming.errors.cloudUnreachable.timeout",
        isNetworkError: true,
      };
    },
  });

  // 1. User cancel surfaces AbortError without logging a network failure.
  const userCancel = new AbortController();
  setImmediate(() => userCancel.abort());
  await assert.rejects(
    connectMeetingWithRetry((signal) => postServerToken("/api/token", {}, { signal }), {
      ...fast,
      signal: userCancel.signal,
    }),
    { name: "AbortError" }
  );
  assert.equal(logged, 0);

  // 2. Budget expiry during token retry exhausts with attempt 1's transient error.
  let attempts = 0;
  await assert.rejects(
    connectMeetingWithRetry(
      (signal) => {
        attempts++;
        if (attempts === 1) return Promise.reject(failure({ code: "ECONNREFUSED" }, "refused"));
        return postServerToken("/api/token", {}, { signal });
      },
      {
        retryDelays: [1, 1],
        retryBudgetMs: 60,
        minRetryWindowMs: 20,
        signal: new AbortController().signal,
      }
    ),
    { code: "MEETING_CONNECTION_RETRIES_EXHAUSTED", message: "refused" }
  );
  assert.equal(logged, 0);
});
