// Realtime STT token acquisition, one entry per provider. This is the explicit
// allowlist fetchRealtimeToken enforces: an unknown provider throws (fail-closed,
// #1480), and the callers that rely on it — meeting prepare/start and dictation
// streaming — resolve their provider ids in meetingTranscriptionRouting.js and
// dictationStreamingRouting.js respectively. Dependencies are injected so the
// table is unit-testable without Electron.


const dual = (streams, factory) =>
  streams === 2 ? Promise.all([factory(), factory()]) : factory();
const duplicate = (streams, value) => (streams === 2 ? [value, value] : value);


const REALTIME_TOKEN_PROVIDERS = {
  "assemblyai-realtime": async (
    { environmentManager, proxyFetch },
    options,
    streams,
    signal
  ) => {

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
  },

  "deepgram-realtime": async (
    { environmentManager },
    options,
    streams,
    signal
  ) => {

      const apiKey = environmentManager.getDeepgramKey();
      if (!apiKey) {
        throw new Error("No Deepgram API key configured. Add your key in Settings.");
      }
      return duplicate(streams, apiKey);
  },

  "gemini-realtime": async ({ environmentManager }, options, streams, signal) => {

      const apiKey = environmentManager.getGeminiKey();
      if (!apiKey) {
        throw new Error("No Gemini API key configured. Add your key in Settings.");
      }
      // The raw key opens the Live socket directly (BidiGenerateContent?key=)
      // and is not consumed by a handshake, so both streams can share it.
      return duplicate(streams, apiKey);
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

  "openai-realtime": async ({ environmentManager }, options, streams, signal) => {

      const apiKey = environmentManager.getOpenAIKey();
      if (!apiKey) throw new Error("No OpenAI API key configured. Add your key in Settings.");
      return duplicate(streams, apiKey);
  },
};

async function fetchRealtimeTokenForProvider(provider, deps, options, { streams, signal } = {}) {
  const acquire = REALTIME_TOKEN_PROVIDERS[provider];
  if (!acquire) {
    throw new Error(`Unsupported realtime token provider: ${provider}`);
  }
  return acquire(deps, options, streams, signal);
}
module.exports = {
  REALTIME_TOKEN_PROVIDERS,

  fetchRealtimeTokenForProvider,

};
