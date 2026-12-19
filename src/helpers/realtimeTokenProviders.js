// Realtime STT token acquisition, one entry per provider. This is the explicit
// allowlist fetchRealtimeToken enforces: an unknown provider throws (fail-closed,
// #1480), and the callers that rely on it — meeting prepare/start and dictation
// streaming — resolve their provider ids in meetingTranscriptionRouting.js and
// dictationStreamingRouting.js respectively. Dependencies are injected so the
// table is unit-testable without Electron.

const { readPolicyResponseError } = require("./policyResponseError");
const {
  DEFAULT_OPENAI_REALTIME_MODEL,
  getHostedTranscriptionLanguageHint,
} = require("../utils/languageSupport.ts");

const dual = (streams, factory) =>
  streams === 2 ? Promise.all([factory(), factory()]) : factory();
const duplicate = (streams, value) => (streams === 2 ? [value, value] : value);

// The server gates managed tokens by purpose, so a default would let a meeting
// mint as dictation. Every managed mint must say which one it is.
const AUDIO_PURPOSES = new Set(["dictation", "meeting"]);
function requirePurpose({ purpose }) {
  if (AUDIO_PURPOSES.has(purpose)) return purpose;
  throw Object.assign(new Error("Realtime token request has no audio purpose"), {
    code: "AUDIO_PURPOSE_REQUIRED",
  });
}

// The API meters OpenWhispr Cloud meeting time per recording, so a managed
// meeting mint names its recording; renewals and reconnects send the same id.
function managedMintBody(options, fields = {}) {
  const purpose = requirePurpose(options);
  return {
    ...fields,
    purpose,
    ...(purpose === "meeting" && options.sessionId ? { meetingSessionId: options.sessionId } : {}),
  };
}

const REALTIME_TOKEN_PROVIDERS = {
  "assemblyai-realtime": async (
    { environmentManager, proxyFetch, postServerToken },
    options,
    streams,
    signal
  ) => {
    if (options.mode === "byok") {
      const apiKey = environmentManager.getAssemblyAIKey();
      if (!apiKey) {
        throw new Error("No AssemblyAI API key configured. Add your key in Settings.");
      }
      return dual(streams, async () => {
        const response = await proxyFetch(
          "https://streaming.assemblyai.com/v3/token?expires_in_seconds=60",
          { headers: { Authorization: apiKey }, ...(signal ? { signal } : {}) }
        );
        if (!response.ok) {
          const err = await response.json().catch(() => ({}));
          throw Object.assign(
            new Error(err.error || `AssemblyAI token request failed: ${response.status}`),
            { status: response.status }
          );
        }
        const data = await response.json();
        if (!data.token) throw new Error("No AssemblyAI token received");
        return data.token;
      });
    }
    return dual(streams, async () => {
      const data = await postServerToken("/api/streaming-token", managedMintBody(options), {
        signal,
      });
      if (!data.token) throw new Error("No AssemblyAI token received");
      return data.token;
    });
  },

  "deepgram-realtime": async (
    { environmentManager, postServerToken },
    options,
    streams,
    signal
  ) => {
    if (options.mode === "byok") {
      const apiKey = environmentManager.getDeepgramKey();
      if (!apiKey) {
        throw new Error("No Deepgram API key configured. Add your key in Settings.");
      }
      return duplicate(streams, apiKey);
    }
    return dual(streams, async () => {
      const data = await postServerToken(
        "/api/deepgram-streaming-token",
        managedMintBody(options),
        {
          signal,
        }
      );
      if (!data.token) throw new Error("No Deepgram token received");
      return data.token;
    });
  },

  "gemini-realtime": async ({ environmentManager, postServerToken }, options, streams, signal) => {
    if (options.mode === "byok") {
      const apiKey = environmentManager.getGeminiKey();
      if (!apiKey) {
        throw new Error("No Gemini API key configured. Add your key in Settings.");
      }
      // The raw key opens the Live socket directly (BidiGenerateContent?key=)
      // and is not consumed by a handshake, so both streams can share it.
      return duplicate(streams, apiKey);
    }

    if (options.purpose === "meeting") {
      const fields = {
        gatewayVersion: options.gatewayVersion ?? 1,
        streams: streams || 1,
        ...(options.channel ? { channel: options.channel } : {}),
        ...(options.language && options.language !== "auto" ? { language: options.language } : {}),
      };
      const buildMeetingSession = (data, streamToken) => {
        const gatewayUrl = data.gatewayUrl || data.websocketUrl;
        if (!gatewayUrl) return streamToken;
        return {
          token: streamToken,
          gatewayUrl,
          websocketUrl: gatewayUrl,
          ...(typeof data.model === "string" ? { model: data.model } : {}),
          ...(typeof data.targetLanguage === "string"
            ? { targetLanguage: data.targetLanguage }
            : {}),
          ...(typeof data.omitLanguage === "boolean" ? { omitLanguage: data.omitLanguage } : {}),
        };
      };

      const data = await postServerToken(
        "/api/gemini-live-token",
        managedMintBody(options, fields),
        { signal }
      );
      if (streams === 2) {
        if (Array.isArray(data.clientSecrets) && data.clientSecrets.length >= 2) {
          return [
            buildMeetingSession(data, data.clientSecrets[0]),
            buildMeetingSession(data, data.clientSecrets[1]),
          ];
        }
        const firstToken = data.token || data.clientSecret;
        if (!firstToken) throw new Error("No Gemini token received");
        const secondData = await postServerToken(
          "/api/gemini-live-token",
          managedMintBody(options, {
            ...fields,
            streams: 1,
            ...(!options.channel ? { channel: "system" } : {}),
          }),
          { signal }
        );
        const secondToken = secondData.token || secondData.clientSecret;
        if (!secondToken) throw new Error("No Gemini token received");
        return [
          buildMeetingSession(data, firstToken),
          buildMeetingSession(secondData, secondToken),
        ];
      }
      const singleToken = data.clientSecrets?.[0] || data.token || data.clientSecret;
      if (!singleToken) throw new Error("No Gemini token received");
      return buildMeetingSession(data, singleToken);
    }

    // Managed dictation tokens are minted with uses:1, so N sockets need N mints.
    return dual(streams, async () => {
      const fields = {
        ...(options.gatewayVersion === 1 ? { gatewayVersion: 1 } : {}),
        ...(options.gatewayVersion === 1 && options.language && options.language !== "auto"
          ? { language: options.language }
          : {}),
        ...(options.gatewayVersion === 1 && options.cleanupOptions
          ? { cleanup: true, cleanupOptions: options.cleanupOptions }
          : {}),
      };
      const data = await postServerToken(
        "/api/gemini-live-token",
        managedMintBody(options, fields),
        { signal }
      );
      if (!data.token) throw new Error("No Gemini token received");
      const gatewayUrl = data.websocketUrl || data.gatewayUrl;
      if (options.gatewayVersion === 1 && gatewayUrl) {
        return {
          token: data.token,
          websocketUrl: gatewayUrl,
          ...(typeof data.model === "string" ? { model: data.model } : {}),
          ...(typeof data.routedBackend === "string" ? { routedBackend: data.routedBackend } : {}),
          ...(typeof data.supportsLivePartials === "boolean"
            ? { supportsLivePartials: data.supportsLivePartials }
            : {}),
          cleanup: data.cleanup === true,
          cleanupModel: data.cleanupModel,
        };
      }
      return data.token;
    });
  },

  "corti-realtime": async ({ mintCortiToken }, options, streams, signal) => {
    // One token covers both meeting streams; it's only used at the WSS handshake.
    const { token } = await mintCortiToken(options, signal);
    return duplicate(streams, token);
  },

  // Zoom Scribe has no handshake token: the saved key opens the Live socket.
  "zoom-realtime": async ({ environmentManager }, options, streams) => {
    const apiKey = environmentManager.getZoomScribeKey();
    if (!apiKey) {
      throw new Error("No Zoom Scribe API key configured. Add your key in Settings.");
    }
    return duplicate(streams, apiKey);
  },

  // OpenWhispr Cloud has no ElevenLabs session to mint, so the saved key is the
  // credential for BYOK dictation and meeting transcription. The server-side socket sends it as a header.
  "elevenlabs-realtime": async ({ environmentManager }, options, streams) => {
    const allowed =
      options.purpose === "meeting" || (options.purpose === "dictation" && options.mode === "byok");
    if (!allowed) {
      throw new Error(
        "ElevenLabs realtime credentials are only available for BYOK dictation or meeting transcription."
      );
    }
    const apiKey = environmentManager.getElevenlabsKey();
    if (!apiKey) {
      throw new Error("No ElevenLabs API key configured. Add your key in Settings.");
    }
    return duplicate(streams, apiKey);
  },

  "tinfoil-realtime": async ({ environmentManager }, options, streams) => {
    const apiKey = environmentManager.getTinfoilKey();
    if (!apiKey) {
      const err = new Error("No Tinfoil API key configured. Add your key in Settings.");
      err.code = "NO_API";
      throw err;
    }
    return duplicate(streams, apiKey);
  },

  "sarvam-realtime": async ({ environmentManager }, options, streams) => {
    if (options.mode !== "byok") throw new Error("Sarvam AI requires a personal API key");
    const apiKey = environmentManager.getSarvamKey();
    if (!apiKey) {
      throw Object.assign(new Error("No Sarvam AI API key configured. Add your key in Settings."), {
        code: "NO_API",
      });
    }
    return duplicate(streams, apiKey);
  },

  "custom-realtime": async ({ environmentManager }, _options, streams) => {
    // The user's own endpoint, so the raw custom key is the WS credential — no
    // minting, mirroring the batch custom route's keyRef "custom". Keyless
    // endpoints are allowed on the batch path; the WS handshake still needs a
    // Bearer value, so a placeholder goes out that permissive servers ignore.
    const apiKey = environmentManager.getCustomTranscriptionKey();
    return duplicate(streams, apiKey || "none");
  },

  "openai-realtime": async ({ environmentManager, postServerToken }, options, streams, signal) => {
    if (options.mode === "byok") {
      const apiKey = environmentManager.getOpenAIKey();
      if (!apiKey) throw new Error("No OpenAI API key configured. Add your key in Settings.");
      return duplicate(streams, apiKey);
    }
    const data = await postServerToken(
      "/api/openai-realtime-token",
      managedMintBody(options, {
        model: options.model,
        language: getHostedTranscriptionLanguageHint(
          options.model || DEFAULT_OPENAI_REALTIME_MODEL,
          options.language
        ),
        streams: streams || 1,
        ...(options.channel ? { channel: options.channel } : {}),
        ...(options.purpose === "meeting" ? { includeLogprobs: true } : {}),
        ...(Array.isArray(options.keyterms) && options.keyterms.length > 0
          ? { keyterms: options.keyterms.slice(0, 100) }
          : {}),
      }),
      { signal }
    );
    if (streams === 2) {
      if (!data.clientSecrets || data.clientSecrets.length < 2) {
        throw new Error("Expected two client secrets for dual-stream");
      }
      return data.clientSecrets;
    }
    if (!data.clientSecret) throw new Error("No client secret received");
    return data.clientSecret;
  },
};

async function fetchRealtimeTokenForProvider(provider, deps, options, { streams, signal } = {}) {
  const acquire = REALTIME_TOKEN_PROVIDERS[provider];
  if (!acquire) {
    throw new Error(`Unsupported realtime token provider: ${provider}`);
  }
  return acquire(deps, options, streams, signal);
}

// Managed tokens are minted by the OpenWhispr API. The API answers a stale session
// with a code-less 401 ("Invalid session"), so refusals are tagged with the codes
// the renderer offers sign-in for: AUTH_REQUIRED (no credential) and AUTH_EXPIRED.
function createServerTokenPoster({
  getApiUrl,
  getAuthHeader,
  proxyFetch,
  withPolicyHeaders,
  classifyAndLog,
}) {
  return async (path, body = {}, { signal } = {}) => {
    const apiUrl = getApiUrl();
    if (!apiUrl) {
      const err = new Error("OpenWhispr API URL not configured");
      err.code = "NO_API";
      throw err;
    }
    const authHeader = await getAuthHeader();
    if (!Object.keys(authHeader).length) {
      throw Object.assign(new Error("Not authenticated"), { code: "AUTH_REQUIRED" });
    }
    const url = `${apiUrl}${path}`;
    let response;
    try {
      response = await proxyFetch(url, {
        method: "POST",
        headers: withPolicyHeaders({ "Content-Type": "application/json", ...authHeader }),
        body: JSON.stringify(body),
        ...(signal ? { signal } : {}),
      });
    } catch (err) {
      if (signal?.aborted) throw err;
      const classified = classifyAndLog(err, url);
      if (classified.isNetworkError) {
        throw Object.assign(new Error(err.message || "Network request failed"), {
          code: "NETWORK_ERROR",
          networkCode: classified.code,
          messageKey: classified.messageKey,
        });
      }
      throw err;
    }
    if (!response.ok) {
      const error = await readPolicyResponseError(
        response,
        `Token request failed: ${response.status}`
      );
      if (response.status === 401 && !error.code) error.code = "AUTH_EXPIRED";
      throw error;
    }
    return response.json();
  };
}

const isSignInRefusal = (error) =>
  error?.code === "AUTH_EXPIRED" || error?.code === "AUTH_REQUIRED";

module.exports = {
  REALTIME_TOKEN_PROVIDERS,
  createServerTokenPoster,
  fetchRealtimeTokenForProvider,
  isSignInRefusal,
};
