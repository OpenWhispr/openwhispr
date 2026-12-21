const OpenAIRealtimeStreaming = require("./openaiRealtimeStreaming");
const AssemblyAiStreaming = require("./assemblyAiStreaming");
const DeepgramStreaming = require("./deepgramStreaming");
const { GeminiLiveStreaming } = require("./geminiLiveStreaming");
const CortiStreaming = require("./cortiStreaming");
const ElevenLabsStreaming = require("./elevenLabsStreaming");
const { TinfoilRealtimeStreaming } = require("./tinfoilRealtimeStreaming");
const { ZoomScribeStreaming } = require("./zoomScribeStreaming");
const { SarvamMeetingStreaming } = require("./sarvamRealtimeStreaming");
const { SAVED_KEY_PROVIDERS } = require("./productPolicy");

const STREAMING_CLIENT_BY_PROVIDER = {
  "openai-realtime": OpenAIRealtimeStreaming,
  "enterprise-realtime": OpenAIRealtimeStreaming,
  "assemblyai-realtime": AssemblyAiStreaming,
  "deepgram-realtime": DeepgramStreaming,
  "gemini-realtime": GeminiLiveStreaming,
  "corti-realtime": CortiStreaming,
  "elevenlabs-realtime": ElevenLabsStreaming,
  "tinfoil-realtime": TinfoilRealtimeStreaming,
  "zoom-realtime": ZoomScribeStreaming,
  "fonadalabs-realtime": require("./fonadaMeeting"),
  "sarvam-realtime": SarvamMeetingStreaming,
};

// Derived from the registry so an allowed provider can never lack a client
// class and silently fall through to the OpenAI default.
const ALLOWED_MEETING_PROVIDERS = new Set([
  "local",
  "self-hosted",
  ...Object.keys(STREAMING_CLIENT_BY_PROVIDER),
]);

const getMeetingStreamingClient = (provider) => {
  const StreamingClient = STREAMING_CLIENT_BY_PROVIDER[provider];
  if (!StreamingClient) throw new Error(`Unsupported meeting streaming provider: ${provider}`);
  return StreamingClient;
};

// A connection that authenticates with a saved key also records the count of key
// saves it opened under, so a start never reuses one opened before a save.
const getMeetingConnectionKey = (options = {}, credentialGeneration = null) =>
  JSON.stringify({
    provider: options.provider,
    model: options.model,
    baseUrl: options.baseUrl,
    language: options.language,
    mode: options.mode,
    sarvamMode: options.sarvamMode,
    environment: options.environment,
    tenant: options.tenant,
    keyterms: options.keyterms,
    managedContext: options.managedContext,
    enterpriseConnection: options.enterpriseConnection,
    credentialGeneration:
      options.mode === "enterprise" ||
      options.mode === "byok" ||
      SAVED_KEY_PROVIDERS.has(options.provider)
        ? credentialGeneration
        : null,
  });

// Every meeting stream's audio goes through here. A session's timestamps count from
// its first sample (Deepgram's `start`, Zoom's `audio_start_ms`), so the first chunk
// that reaches a fresh session sets its start to that chunk's capture time. That
// holds for replayed reconnect audio too: the replay's oldest chunk becomes the
// new session's origin. Returns the client's sendAudio result, which replay checks.
const sendMeetingStreamingAudio = (streaming, buffer, capturedAt = null) => {
  const firstSampleAt = streaming.audioBytesSent === 0 ? capturedAt : null;
  const sent = streaming.sendAudio(buffer, capturedAt);
  if (
    sent &&
    streaming.isConnected &&
    firstSampleAt !== null &&
    streaming.sessionStartedAt != null
  ) {
    streaming.sessionStartedAt = firstSampleAt;
  }
  return sent;
};

module.exports = {
  STREAMING_CLIENT_BY_PROVIDER,
  sendMeetingStreamingAudio,
  ALLOWED_MEETING_PROVIDERS,
  getMeetingStreamingClient,
  getMeetingConnectionKey,
};
