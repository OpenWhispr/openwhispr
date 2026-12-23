const test = require("node:test");
const assert = require("node:assert/strict");

const load = () => import("../../src/helpers/transcriptionRoute.ts");

const resolve = async (settings, extra = {}) => {
  const { resolveTranscriptionRoute } = await load();
  return resolveTranscriptionRoute({ settings, ...extra });
};

const MANAGED_OPENAI_ONLY = {
  status: "managed",
  appVersion: "1.8.2",
  policy: {
    version: 1,
    transcription: { allowedModes: ["providers"], allowedByokProviders: ["openai"] },
    llm: { allowedModes: [], allowedByokProviders: [], allowedEnterpriseProviders: [] },
    features: { agentEnabled: false, webSearchEnabled: false },
    sharing: { externalLinkSharing: "disabled" },
    dataRetention: {
      audioRetentionMaxDays: null,
      localHistoryMode: "user_choice",
      cloudBackupAllowed: false,
    },
    minAppVersion: null,
  },
};

test("self-hosted routes to the configured server and wins over stale flags", async () => {
  const route = await resolve({
    transcriptionMode: "self-hosted",
    remoteTranscriptionUrl: "http://192.168.1.5:11434/v1",
    remoteTranscriptionModel: "whisper-1",
    useLocalWhisper: true,
    cloudTranscriptionProvider: "mistral",
  });
  assert.equal(route.transport, "http-batch");
  assert.equal(route.provider, "self-hosted");
  assert.equal(route.endpoint, "http://192.168.1.5:11434/v1/audio/transcriptions");
  assert.deepEqual(route.auth, { scheme: "none", keyRef: null });
  assert.equal(route.sizeCapBytes, null);
});

test("self-hosted mode without a URL fails closed unless the provider is custom", async () => {
  for (const provider of [
    "openai",
    "groq",
    "mistral",
    "xai",
    "corti",
    "gemini",
    "tinfoil",
    "elevenlabs",
    "openrouter",
  ]) {
    const route = await resolve({
      transcriptionMode: "self-hosted",
      remoteTranscriptionUrl: "",
      cloudTranscriptionProvider: provider,
    });
    assert.equal(route.transport, "error", provider);
    assert.match(route.message, /not configured/, provider);
  }

  // byok+custom persists transcriptionMode="self-hosted" (deriveTranscriptionMode),
  // so a custom user with a cleared remote URL must still reach their endpoint.
  const customRoute = await resolve({
    transcriptionMode: "self-hosted",
    remoteTranscriptionUrl: "",
    cloudTranscriptionProvider: "custom",
    cloudTranscriptionBaseUrl: "https://stt.parasail.example.com/v1",
  });
  assert.equal(customRoute.transport, "http-batch");
  assert.equal(customRoute.provider, "custom");
  assert.equal(customRoute.endpoint, "https://stt.parasail.example.com/v1/audio/transcriptions");
});

test("self-hosted fails closed on invalid or public-http URLs", async () => {
  for (const remoteTranscriptionUrl of [
    "not a url",
    "ftp://localhost:8080",
    "http://example.com/v1",
  ]) {
    const route = await resolve({
      transcriptionMode: "self-hosted",
      remoteTranscriptionUrl,
      cloudTranscriptionProvider: "openai",
    });
    assert.equal(route.transport, "error", remoteTranscriptionUrl);
    assert.match(route.message, /invalid or unsupported/, remoteTranscriptionUrl);
  }
});

test("local mode yields a bare local route; decode details stay with the local managers", async () => {
  assert.deepEqual(await resolve({ useLocalWhisper: true, whisperModel: "small" }), {
    transport: "local",
  });
});

test("proxied providers carry their quirks as route data", async () => {
  const tinfoil = await resolve({ cloudTranscriptionProvider: "tinfoil" });
  assert.equal(tinfoil.transport, "proxied");
  assert.equal(tinfoil.model, null, "tinfoil's attested client resolves its own model");

  const mistral = await resolve({
    cloudTranscriptionProvider: "mistral",
    cloudTranscriptionModel: "voxtral-small-latest",
  });
  assert.equal(mistral.model, "voxtral-small-latest");

  const xai = await resolve({
    cloudTranscriptionProvider: "xai",
    preferredLanguage: "mk",
  });
  assert.equal(xai.model, "grok-stt", "recorded for history; executors omit the form field");
  assert.equal(xai.language, "mk");
  const xaiUnsupported = await resolve({
    cloudTranscriptionProvider: "xai",
    preferredLanguage: "yo",
  });
  assert.equal(xaiUnsupported.language, undefined, "outside the xAI ITN allowlist");

  const corti = await resolve({ cloudTranscriptionProvider: "corti", cortiTenant: " acme " });
  assert.equal(corti.model, "corti-transcribe");
  assert.equal(corti.language, "en", "Corti needs a concrete language even on auto");
  assert.equal(corti.cortiEnvironment, "us");
  assert.equal(corti.cortiTenant, "acme");

  const gemini = await resolve({ cloudTranscriptionProvider: "gemini" });
  assert.equal(gemini.transport, "proxied");
  assert.equal(gemini.model, "gemini-transcribe-1");
  assert.equal(
    gemini.sizeCapBytes,
    14 * 1024 * 1024,
    "inline base64 audio must fit Gemini's 20 MB request cap"
  );
  const geminiExplicit35 = await resolve({
    cloudTranscriptionProvider: "gemini",
    cloudTranscriptionModel: "gemini-3.5-transcribe",
  });
  assert.equal(geminiExplicit35.model, "gemini-3.5-transcribe");
  for (const liveModel of ["gemini-transcribe-live-1", "gemini-3.5-transcribe-live"]) {
    const geminiLive = await resolve({
      cloudTranscriptionProvider: "gemini",
      cloudTranscriptionModel: liveModel,
    });
    assert.equal(
      geminiLive.model,
      "gemini-3.5-transcribe",
      `${liveModel} streams only; a batch request takes the batch model`
    );
  }

  const elevenlabs = await resolve({ cloudTranscriptionProvider: "elevenlabs" });
  assert.equal(elevenlabs.transport, "proxied");
  assert.equal(elevenlabs.provider, "elevenlabs");
  assert.equal(elevenlabs.model, "scribe_v3");
  assert.equal(elevenlabs.sizeCapBytes, 25 * 1024 * 1024);
  assert.equal("endpoint" in elevenlabs, false, "the key never reaches an OpenAI-shaped endpoint");

  const cohere = await resolve({
    cloudTranscriptionProvider: "cohere",
    cloudTranscriptionModel: "cohere-transcribe-2.0-nano",
    preferredLanguage: "de",
  });
  assert.equal(cohere.transport, "proxied");
  assert.equal(cohere.provider, "cohere");
  assert.equal(cohere.model, "cohere-transcribe-2.0-nano");
  assert.equal(cohere.language, "de");
  assert.equal(cohere.sizeCapBytes, 25 * 1024 * 1024);
  const cohereLegacy = await resolve({
    cloudTranscriptionProvider: "cohere",
    cloudTranscriptionModel: " transcribe-2.0-nano ",
    preferredLanguage: "de",
  });
  assert.equal(cohereLegacy.model, "cohere-transcribe-2.0-nano");
  const cohereLegacyFull = await resolve({
    cloudTranscriptionProvider: "cohere",
    cloudTranscriptionModel: "transcribe-2.0",
    preferredLanguage: "de",
  });
  assert.equal(cohereLegacyFull.model, "cohere-transcribe-2.0");
  const cohereRetryLegacy = await resolve(
    {
      cloudTranscriptionProvider: "cohere",
      cloudTranscriptionModel: "cohere-transcribe-2.0",
      preferredLanguage: "de",
    },
    { request: { model: "transcribe-2.0-nano" } }
  );
  assert.equal(cohereRetryLegacy.model, "cohere-transcribe-2.0-nano");
  const cohereUnsupportedLang = await resolve({
    cloudTranscriptionProvider: "cohere",
    preferredLanguage: "ru",
  });
  assert.equal(cohereUnsupportedLang.model, "cohere-transcribe-2.0");
  assert.equal(cohereUnsupportedLang.language, undefined, "outside Cohere's 14-language allowlist");

  const sarvam = await resolve({
    cloudTranscriptionProvider: "sarvam",
    cloudTranscriptionModel: "whisper-1",
  });
  assert.equal(sarvam.transport, "proxied");
  assert.equal(sarvam.model, "saaras:v4", "a model left by another provider resets");
  assert.equal(sarvam.sizeCapBytes, null, "Sarvam audio goes out in 30-second pieces");
});

test("byokFileSizeLimit matches the per-provider route caps", async () => {
  const { byokFileSizeLimit } = await load();
  assert.equal(byokFileSizeLimit("gemini"), 14 * 1024 * 1024);
  assert.equal(byokFileSizeLimit("openai"), 25 * 1024 * 1024);
});

test("custom requires a configured secure endpoint (empty, sentinel, garbage all fail)", async () => {
  const { resolveTranscriptionRoute } = await load();
  for (const cloudTranscriptionBaseUrl of [
    "",
    "   ",
    "https://api.openai.com/v1", // the untouched store default
    "not a url",
    "http://public.example.com/v1",
    "ftp://192.168.1.20/v1",
  ]) {
    const route = resolveTranscriptionRoute({
      settings: { cloudTranscriptionProvider: "custom", cloudTranscriptionBaseUrl },
    });
    assert.equal(route.transport, "error", cloudTranscriptionBaseUrl);
    assert.equal(route.code, "CUSTOM_ENDPOINT_INVALID", cloudTranscriptionBaseUrl);
  }

  const localhost = await resolve({
    cloudTranscriptionProvider: "custom",
    cloudTranscriptionBaseUrl: "http://localhost:1234/v1",
    cloudTranscriptionModel: "my-model",
  });
  assert.equal(localhost.transport, "http-batch");
  assert.equal(localhost.endpoint, "http://localhost:1234/v1/audio/transcriptions");
  assert.equal(localhost.model, "my-model");
  assert.deepEqual(localhost.auth, { scheme: "bearer", keyRef: "custom" });
});

// The pre-guard fall-through returned an OpenAI http-batch route with
// keyRef "openai" for any unrecognised provider, so selecting a realtime-only
// provider and then uploading or retrying would have POSTed the user's audio to
// api.openai.com under their OpenAI key.
test("realtime-only providers fail closed instead of falling through to OpenAI", async () => {
  const { STREAMING_ONLY_PROVIDERS } = await load();
  assert.ok(STREAMING_ONLY_PROVIDERS.size > 0);

  for (const provider of STREAMING_ONLY_PROVIDERS) {
    for (const model of [undefined, "nova-3", "gpt-4o-mini-transcribe"]) {
      const route = await resolve({
        cloudTranscriptionProvider: provider,
        cloudTranscriptionModel: model,
      });
      assert.equal(route.transport, "error", `${provider} must not produce a batch route`);
      assert.equal(route.code, "STREAMING_ONLY_PROVIDER", provider);
      assert.equal(
        route.messageKey,
        "hooks.audioRecording.errorDescriptions.streamingOnlyProvider"
      );
      assert.equal(route.provider, undefined, provider);
      assert.equal(route.endpoint, undefined, provider);
      assert.equal(
        JSON.stringify(route).includes("openai.com"),
        false,
        `${provider} route leaked an OpenAI endpoint`
      );
    }
  }
});

// Dictation only reaches the batch path for these providers when streaming was
// skipped for want of a key, so the key — not the transport — is the diagnosis
// there. Retry and upload cannot know about keys and keep the transport error.
test("realtime-only providers report a missing key ahead of the transport limitation", async () => {
  const { STREAMING_ONLY_PROVIDERS } = await load();

  for (const provider of STREAMING_ONLY_PROVIDERS) {
    const missingKey = await resolve(
      { cloudTranscriptionProvider: provider },
      { hasProviderKey: false }
    );
    assert.equal(missingKey.transport, "error", provider);
    assert.equal(missingKey.code, "API_KEY_MISSING", provider);
    assert.equal(
      missingKey.messageKey,
      "hooks.audioRecording.errorDescriptions.providerKeyMissing",
      provider
    );
    assert.equal(JSON.stringify(missingKey).includes("openai.com"), false, provider);

    for (const hasProviderKey of [true, undefined]) {
      const route = await resolve({ cloudTranscriptionProvider: provider }, { hasProviderKey });
      assert.equal(route.code, "STREAMING_ONLY_PROVIDER", `${provider} key=${hasProviderKey}`);
    }
  }

  // The hint is only about realtime-only providers: batch providers diagnose
  // their own missing key at the key read, with the store+env fallback.
  const groq = await resolve({ cloudTranscriptionProvider: "groq" }, { hasProviderKey: false });
  assert.equal(groq.transport, "http-batch");
});

test("AssemblyAI's Dictation model batches through the proxy; its realtime models don't", async () => {
  const { ASSEMBLYAI_DICTATION_MODEL, isStreamingOnlySelection } = await load();

  const route = await resolve({
    cloudTranscriptionProvider: "assemblyai",
    cloudTranscriptionModel: ASSEMBLYAI_DICTATION_MODEL,
    preferredLanguage: "es",
  });
  assert.equal(route.transport, "proxied");
  assert.equal(route.provider, "assemblyai");
  assert.equal(route.model, "dictation");
  assert.equal(route.language, "es");

  const unsupported = await resolve({
    cloudTranscriptionProvider: "assemblyai",
    cloudTranscriptionModel: ASSEMBLYAI_DICTATION_MODEL,
    preferredLanguage: "yo",
  });
  assert.equal(unsupported.language, undefined, "the Dictation API rejects codes outside its 32");

  const missingKey = await resolve(
    {
      cloudTranscriptionProvider: "assemblyai",
      cloudTranscriptionModel: ASSEMBLYAI_DICTATION_MODEL,
    },
    { hasProviderKey: false }
  );
  assert.equal(missingKey.code, "API_KEY_MISSING", "a missing key is named before any request");

  assert.equal(isStreamingOnlySelection("assemblyai", ASSEMBLYAI_DICTATION_MODEL), false);
  assert.equal(isStreamingOnlySelection("assemblyai", "universal-3-6-pro"), true);
  assert.equal(isStreamingOnlySelection("assemblyai", undefined), true);
  assert.equal(isStreamingOnlySelection("deepgram", ASSEMBLYAI_DICTATION_MODEL), true);
  assert.equal(isStreamingOnlySelection("groq", "whisper-large-v3"), false);
});

test("a custom URL pointing at Tinfoil's host must use the attested proxy", async () => {
  const route = await resolve(
    {
      cloudTranscriptionProvider: "custom",
      cloudTranscriptionBaseUrl: "https://inference.tinfoil.sh/v1",
    },
    { providers: [{ id: "tinfoil", baseUrl: "https://inference.tinfoil.sh/v1" }] }
  );
  assert.equal(route.transport, "error");
  assert.match(route.message, /attested main-process proxy/);
});

test("Azure custom endpoints build deployment URLs from the raw base", async () => {
  const route = await resolve({
    cloudTranscriptionProvider: "custom",
    cloudTranscriptionBaseUrl: "https://myres.openai.azure.com",
    cloudTranscriptionModel: "my-deployment",
  });
  assert.equal(
    route.endpoint,
    "https://myres.openai.azure.com/openai/deployments/my-deployment/audio/transcriptions?api-version=2025-03-01-preview"
  );
  assert.deepEqual(route.auth, { scheme: "azure-api-key", keyRef: "custom" });

  // A user-pinned full path survives — normalization must not strip it.
  const pinned = await resolve({
    cloudTranscriptionProvider: "custom",
    cloudTranscriptionBaseUrl:
      "https://myres.openai.azure.com/openai/deployments/d1/audio/transcriptions?api-version=2024-06-01",
    cloudTranscriptionModel: "ignored",
  });
  assert.match(pinned.endpoint, /deployments\/d1\/audio\/transcriptions\?api-version=2024-06-01/);
});

// migrateProviderSettings files every legacy `custom + byok` user under
// transcriptionMode "self-hosted" and copies their base URL across, so Azure
// endpoints reach the resolver through this branch too.
test("Azure self-hosted endpoints build deployment URLs, like Custom ones", async () => {
  const route = await resolve({
    transcriptionMode: "self-hosted",
    remoteTranscriptionUrl: "https://myres.openai.azure.com",
    remoteTranscriptionModel: "my-deployment",
  });
  assert.equal(route.provider, "self-hosted");
  assert.equal(
    route.endpoint,
    "https://myres.openai.azure.com/openai/deployments/my-deployment/audio/transcriptions?api-version=2025-03-01-preview"
  );

  const pinned = await resolve({
    transcriptionMode: "self-hosted",
    remoteTranscriptionUrl:
      "https://myres.openai.azure.com/openai/deployments/d1/audio/transcriptions?api-version=2024-06-01",
    remoteTranscriptionModel: "ignored",
  });
  assert.match(pinned.endpoint, /deployments\/d1\/audio\/transcriptions\?api-version=2024-06-01/);

  // Non-Azure self-hosted servers keep the plain OpenAI-compatible path.
  const plain = await resolve({
    transcriptionMode: "self-hosted",
    remoteTranscriptionUrl: "https://stt.internal.example.com",
    remoteTranscriptionModel: "tiny",
  });
  assert.equal(plain.endpoint, "https://stt.internal.example.com/audio/transcriptions");
});

test("openai and groq route to fixed endpoints with provider-validated models", async () => {
  const openai = await resolve({});
  assert.equal(openai.provider, "openai");
  assert.equal(openai.endpoint, "https://api.openai.com/v1/audio/transcriptions");
  assert.equal(openai.model, "gpt-transcribe");
  assert.equal(openai.sizeCapBytes, 25 * 1024 * 1024);

  // The deprecated OpenAI ids stay selectable and must reach the API untouched;
  // only an empty or foreign selection takes the new default.
  for (const legacy of ["gpt-4o-mini-transcribe", "gpt-4o-transcribe", "whisper-1"]) {
    const route = await resolve({ cloudTranscriptionModel: legacy });
    assert.equal(route.model, legacy);
  }

  const groqStale = await resolve({
    cloudTranscriptionProvider: "groq",
    cloudTranscriptionModel: "voxtral-mini-latest", // stale from a mistral era
  });
  assert.equal(groqStale.endpoint, "https://api.groq.com/openai/v1/audio/transcriptions");
  assert.equal(groqStale.model, "whisper-large-v3-turbo", "mismatched model degrades to default");
  assert.deepEqual(groqStale.auth, { scheme: "bearer", keyRef: "groq" });
});

test("openrouter routes to its own base and keeps vendor-prefixed model ids", async () => {
  const route = await resolve({
    cloudTranscriptionProvider: "openrouter",
    cloudTranscriptionModel: "openai/gpt-transcribe",
  });
  assert.equal(route.transport, "http-batch");
  assert.equal(route.provider, "openrouter");
  assert.equal(route.endpoint, "https://openrouter.ai/api/v1/audio/transcriptions");
  assert.equal(route.model, "openai/gpt-transcribe");
  assert.deepEqual(route.auth, { scheme: "bearer", keyRef: "openrouter" });
  assert.equal(route.sizeCapBytes, 25 * 1024 * 1024);

  // The registry list is a shortlist, not a whitelist: OpenRouter's catalog
  // moves faster than our releases, so any vendor-prefixed id must survive.
  const unlisted = await resolve({
    cloudTranscriptionProvider: "openrouter",
    cloudTranscriptionModel: "qwen/qwen3-asr-flash-2026-02-10",
  });
  assert.equal(unlisted.model, "qwen/qwen3-asr-flash-2026-02-10");

  // A bare id is another provider's leftover — OpenRouter would 400 on it.
  const stale = await resolve({
    cloudTranscriptionProvider: "openrouter",
    cloudTranscriptionModel: "whisper-large-v3-turbo",
  });
  assert.equal(stale.model, "mistralai/voxtral-mini-transcribe-3-0");
});

test("a Custom endpoint pointed at OpenRouter stays on the custom key slot", async () => {
  // Users configured OpenRouter by hand long before it had a tab. Adding the
  // provider must not move their key slot out from under them.
  const route = await resolve({
    cloudTranscriptionProvider: "custom",
    cloudTranscriptionBaseUrl: "https://openrouter.ai/api/v1",
    cloudTranscriptionModel: "openai/gpt-transcribe",
  });
  assert.equal(route.provider, "custom");
  assert.equal(route.endpoint, "https://openrouter.ai/api/v1/audio/transcriptions");
  assert.deepEqual(route.auth, { scheme: "bearer", keyRef: "custom" });
});

test("a 402 from OpenRouter reads as out of credits, whichever tab sent it", async () => {
  const { batchTranscriptionHttpError } = await load();
  const outOfCredits = {
    code: "OPENROUTER_OUT_OF_CREDITS",
    messageKey: "hooks.audioRecording.errorDescriptions.openRouterOutOfCredits",
  };
  // The OpenRouter tab and a Custom endpoint typed by hand post to the same host.
  assert.deepEqual(
    batchTranscriptionHttpError(402, "https://openrouter.ai/api/v1/audio/transcriptions"),
    outOfCredits
  );
  assert.equal(batchTranscriptionHttpError(401, "https://openrouter.ai/api/v1"), null);
  assert.equal(
    batchTranscriptionHttpError(402, "https://api.openai.com/v1/audio/transcriptions"),
    null,
    "another provider's 402 is not OpenRouter's credit balance"
  );
});

test("OpenRouter is recognised by its host, not by a lookalike", async () => {
  const { isOpenRouterEndpoint } = await load();
  assert.equal(isOpenRouterEndpoint("https://openrouter.ai/api/v1/audio/transcriptions"), true);
  assert.equal(isOpenRouterEndpoint("https://openrouter.ai.example.com/v1"), false);
  assert.equal(isOpenRouterEndpoint("https://api.openai.com/v1/audio/transcriptions"), false);
  assert.equal(isOpenRouterEndpoint(""), false);
});

test("OpenRouter uploads go out in pieces, from its tab or a Custom endpoint", async () => {
  const { uploadsInChunks } = await load();
  const tab = await resolve({
    cloudTranscriptionProvider: "openrouter",
    cloudTranscriptionModel: "google/chirp-3",
  });
  const custom = await resolve({
    cloudTranscriptionProvider: "custom",
    cloudTranscriptionBaseUrl: "https://openrouter.ai/api/v1",
  });
  assert.equal(uploadsInChunks(tab), true, "OpenRouter tab");
  assert.equal(uploadsInChunks(custom), true, "Custom endpoint on OpenRouter");
  for (const settings of [
    { cloudTranscriptionProvider: "openai" },
    { cloudTranscriptionProvider: "groq" },
    {
      cloudTranscriptionProvider: "custom",
      cloudTranscriptionBaseUrl: "https://gateway.example.com/v1",
    },
    { transcriptionMode: "self-hosted", remoteTranscriptionUrl: "https://openrouter.ai/api/v1" },
    { cloudTranscriptionProvider: "deepgram" },
  ]) {
    assert.equal(uploadsInChunks(await resolve(settings)), false, JSON.stringify(settings));
  }
});

test("managed policy is a fail-closed floor", async () => {
  const blocked = await resolve(
    { transcriptionMode: "providers", cloudTranscriptionProvider: "groq" },
    { policy: MANAGED_OPENAI_ONLY }
  );
  assert.equal(blocked.transport, "error");
  assert.equal(blocked.code, "POLICY_RESTRICTED");

  const allowed = await resolve(
    { transcriptionMode: "providers", cloudTranscriptionProvider: "openai" },
    { policy: MANAGED_OPENAI_ONLY }
  );
  assert.equal(allowed.transport, "http-batch");

  // Managed orgs see the policy message for a broken custom endpoint, never
  // the config hint (pins the Phase 1 precedence).
  const managedCustom = await resolve(
    {
      transcriptionMode: "providers",
      cloudTranscriptionProvider: "custom",
      cloudTranscriptionBaseUrl: "",
    },
    {
      policy: {
        ...MANAGED_OPENAI_ONLY,
        policy: {
          ...MANAGED_OPENAI_ONLY.policy,
          transcription: { allowedModes: ["providers"], allowedByokProviders: ["custom"] },
        },
      },
    }
  );
  assert.equal(managedCustom.code, "POLICY_RESTRICTED");
});

test("request overrides win: explicit model and effective language", async () => {
  const route = await resolve(
    { cloudTranscriptionProvider: "groq", preferredLanguage: "de-DE" },
    { request: { model: "whisper-large-v3", effectiveLanguage: "ja" } }
  );
  assert.equal(route.model, "whisper-large-v3");
  assert.equal(route.language, "ja");
});

test("hosted Whisper drops unsupported picker languages and preserves valid language hints", async () => {
  for (const [provider, model] of [
    ["openai", "whisper-1"],
    ["groq", "whisper-large-v3-turbo"],
    ["openrouter", "openai/whisper-1"],
  ]) {
    for (const [preferredLanguage, expected] of [
      ["brx", undefined],
      ["or", undefined],
      ["hi-IN", "hi"],
      ["haw", "haw"],
    ]) {
      const route = await resolve({
        cloudTranscriptionProvider: provider,
        cloudTranscriptionModel: model,
        preferredLanguage,
      });
      assert.equal(route.model, model);
      assert.equal(route.language, expected, `${provider} / ${preferredLanguage}`);
    }
  }
  const sarvam = await resolve({ cloudTranscriptionProvider: "sarvam", preferredLanguage: "brx" });
  assert.equal(sarvam.language, "brx");
});

test("GPT-4o transcription omits hints without a two-letter base code", async () => {
  for (const cloudTranscriptionModel of [
    "gpt-4o-transcribe",
    "gpt-4o-mini-transcribe",
    "gpt-4o-mini-transcribe-2025-12-15",
  ]) {
    for (const [preferredLanguage, expected] of [
      ["brx", undefined],
      ["hi-IN", "hi"],
    ]) {
      const route = await resolve({
        cloudTranscriptionProvider: "openai",
        cloudTranscriptionModel,
        preferredLanguage,
      });
      assert.equal(route.language, expected, cloudTranscriptionModel);
    }
  }
  const current = await resolve({
    cloudTranscriptionProvider: "openai",
    cloudTranscriptionModel: "gpt-transcribe",
    preferredLanguage: "yue",
  });
  assert.equal(current.language, "yue");
});

test("every other provider leaves out a language only Sarvam transcribes", async () => {
  for (const provider of ["mistral", "elevenlabs", "gemini", "tinfoil", "xai", "groq", "sarvam"]) {
    const route = await resolve({ cloudTranscriptionProvider: provider, preferredLanguage: "or" });
    assert.equal(route.language, provider === "sarvam" ? "or" : undefined, provider);
    const hindi = await resolve({ cloudTranscriptionProvider: provider, preferredLanguage: "hi" });
    if (provider !== "xai") assert.equal(hindi.language, "hi", provider);
  }
  // Corti needs a language, so it keeps its English default.
  const corti = await resolve({ cloudTranscriptionProvider: "corti", preferredLanguage: "or" });
  assert.equal(corti.language, "en");
});

test("gpt-transcribe and OpenWhispr Cloud leave out languages only Sarvam transcribes", async () => {
  const { getCloudTranscriptionLanguageHint } = await import("../../src/utils/languageSupport.ts");
  for (const [preferredLanguage, expected] of [
    ["brx", undefined],
    ["or", undefined],
    ["hi-IN", "hi-IN"],
    ["yue", "yue"],
  ]) {
    const route = await resolve({
      cloudTranscriptionProvider: "openai",
      cloudTranscriptionModel: "gpt-transcribe",
      preferredLanguage,
    });
    assert.equal(route.language, expected && expected.split("-")[0], preferredLanguage);
    assert.equal(
      getCloudTranscriptionLanguageHint(preferredLanguage),
      expected && expected.split("-")[0],
      `cloud / ${preferredLanguage}`
    );
  }
  assert.equal(getCloudTranscriptionLanguageHint("auto"), undefined);
});

const MANAGED_STT = {
  kind: "managed",
  provider: "azure",
  deployment: "gpt-4o-transcribe",
  context: {
    accountId: "account-a",
    workspaceId: "workspace-a",
    authGeneration: 1,
    setupMode: "auto",
    inferenceScope: "transcription",
    provider: "azure",
    generation: 3,
    providerVersion: 2,
  },
};

test("a managed resolution outranks every personal setting", async () => {
  const route = await resolve(
    {
      transcriptionMode: "self-hosted",
      remoteTranscriptionUrl: "http://192.168.1.5:11434/v1",
      useLocalWhisper: true,
      cloudTranscriptionProvider: "custom",
      cloudTranscriptionBaseUrl: "https://example.test/v1",
      preferredLanguage: "de-DE",
    },
    { managed: MANAGED_STT }
  );
  assert.equal(route.transport, "managed");
  assert.equal(route.provider, "azure");
  assert.equal(route.deployment, "gpt-4o-transcribe");
  assert.equal(route.context, MANAGED_STT.context);
  assert.equal(route.language, "de");
  // Routes never carry secrets — the context is identity metadata only.
  assert.equal("auth" in route, false);
});

test("a managed resolution bypasses the personal-selection policy floor", async () => {
  const enterpriseOnly = structuredClone(MANAGED_OPENAI_ONLY);
  enterpriseOnly.policy.transcription.allowedModes = ["enterprise"];
  enterpriseOnly.policy.transcription.allowedByokProviders = [];
  enterpriseOnly.policy.transcription.allowedEnterpriseProviders = ["azure"];
  const route = await resolve(
    { cloudTranscriptionProvider: "openai" },
    { policy: enterpriseOnly, managed: MANAGED_STT }
  );
  assert.equal(route.transport, "managed");
  // Without the managed resolution the same settings fail closed.
  const blocked = await resolve(
    { cloudTranscriptionProvider: "openai" },
    { policy: enterpriseOnly }
  );
  assert.equal(blocked.transport, "error");
  assert.equal(blocked.code, "POLICY_RESTRICTED");
});

test("a managed resolution error becomes an error route", async () => {
  const route = await resolve(
    { cloudTranscriptionProvider: "openai" },
    {
      managed: {
        kind: "error",
        message: "Managed access unavailable",
        code: "MANAGED_CONFIG_UNAVAILABLE",
      },
    }
  );
  assert.equal(route.transport, "error");
  assert.equal(route.code, "MANAGED_CONFIG_UNAVAILABLE");
});

test("an enterprise transcription mode without a managed resolution fails closed", async () => {
  const route = await resolve({
    transcriptionMode: "enterprise",
    cloudTranscriptionProvider: "openai",
  });
  assert.equal(route.transport, "error");
  assert.equal(route.code, "MANAGED_CONFIG_UNAVAILABLE");
});

test("an enterprise transcription mode WITH a managed resolution takes the managed transport, not the fail-closed guard", async () => {
  const route = await resolve(
    { transcriptionMode: "enterprise", cloudTranscriptionProvider: "openai" },
    { managed: MANAGED_STT }
  );
  assert.equal(route.transport, "managed");
  assert.equal(route.provider, "azure");
  assert.equal(route.deployment, "gpt-4o-transcribe");
});

test("Orukeet fallback preserves the custom Bearer key", async () => {
  const route = await resolve({
    transcriptionMode: "self-hosted",
    remoteTranscriptionUrl: "https://orukeet.gizmovoice.ai/v1",
    remoteTranscriptionModel: "orukeet-v0.1.0",
    cloudTranscriptionProvider: "custom",
  });
  assert.equal(route.endpoint, "https://orukeet.gizmovoice.ai/v1/audio/transcriptions");
  assert.deepEqual(route.auth, { scheme: "bearer", keyRef: "custom" });
});

test("Zoom Scribe routes to the proxied batch transport, never to the OpenAI endpoint", async () => {
  const { resolveTranscriptionRoute, STREAMING_ONLY_PROVIDERS } = await load();
  assert.equal(STREAMING_ONLY_PROVIDERS.has("zoom"), false);
  const route = resolveTranscriptionRoute({
    settings: {
      transcriptionMode: "providers",
      cloudTranscriptionProvider: "zoom",
      cloudTranscriptionModel: "zoom-scribe-en-pro",
      preferredLanguage: "en-US",
    },
    hasProviderKey: false,
  });
  assert.equal(route.transport, "proxied");
  assert.equal(route.provider, "zoom");
  assert.equal(route.model, "zoom-scribe-en-pro");
  assert.equal(route.language, "en");
  assert.equal(route.sizeCapBytes, 50 * 1024 * 1024);
  assert.equal(route.endpoint, undefined);
});

test("Zoom Scribe with a stale model id falls back to the multilingual default", async () => {
  const { resolveTranscriptionRoute, resolveByokModel } = await load();
  assert.equal(resolveByokModel("zoom", "gpt-transcribe"), "zoom-scribe-multilingual");
  assert.equal(resolveByokModel("zoom", "zoom-scribe-en"), "zoom-scribe-en");
  const route = resolveTranscriptionRoute({
    settings: { cloudTranscriptionProvider: "zoom", cloudTranscriptionModel: "whisper-1" },
  });
  assert.equal(route.transport, "proxied");
  assert.equal(route.model, "zoom-scribe-multilingual");
});

test("the Zoom input limit lets over-cap recordings reach the m4a transcode path", async () => {
  const { byokFileSizeLimit } = await load();
  assert.equal(byokFileSizeLimit("zoom"), 500 * 1024 * 1024);
  assert.ok(byokFileSizeLimit("zoom") > 60 * 1024 * 1024);
});

test("scheme-less custom and self-hosted transcription URLs resolve over https while plain http public hosts fail closed", async () => {
  const azureRoute = await resolve({
    cloudTranscriptionProvider: "custom",
    cloudTranscriptionBaseUrl: "my-resource.cognitiveservices.azure.com/openai/v1",
    cloudTranscriptionModel: "gpt-4o-transcribe",
  });
  assert.equal(azureRoute.transport, "http-batch");
  assert.equal(
    azureRoute.endpoint,
    "https://my-resource.cognitiveservices.azure.com/openai/deployments/gpt-4o-transcribe/audio/transcriptions?api-version=2025-03-01-preview"
  );
  assert.deepEqual(azureRoute.auth, { scheme: "azure-api-key", keyRef: "custom" });

  const customOpenAiRoute = await resolve({
    cloudTranscriptionProvider: "custom",
    cloudTranscriptionBaseUrl: "stt.example.com/v1",
    cloudTranscriptionModel: "whisper-1",
  });
  assert.equal(customOpenAiRoute.transport, "http-batch");
  assert.equal(customOpenAiRoute.endpoint, "https://stt.example.com/v1/audio/transcriptions");
  assert.deepEqual(customOpenAiRoute.auth, { scheme: "bearer", keyRef: "custom" });

  const selfHostedRoute = await resolve({
    transcriptionMode: "self-hosted",
    remoteTranscriptionUrl: "stt.company.internal/v1",
    remoteTranscriptionModel: "whisper-large-v3",
  });
  assert.equal(selfHostedRoute.transport, "http-batch");
  assert.equal(selfHostedRoute.endpoint, "https://stt.company.internal/v1/audio/transcriptions");

  const insecureAzure = await resolve({
    cloudTranscriptionProvider: "custom",
    cloudTranscriptionBaseUrl: "http://my-resource.openai.azure.com",
    cloudTranscriptionModel: "whisper-1",
  });
  assert.equal(insecureAzure.transport, "error");
});

test("scaleway routes to its project's base and sends the model without its catalog prefix", async () => {
  const route = await resolve({
    cloudTranscriptionProvider: "scaleway",
    cloudTranscriptionModel: "scaleway-whisper-large-v3",
  });
  assert.equal(route.transport, "http-batch");
  assert.equal(route.provider, "scaleway");
  assert.equal(route.endpoint, "https://api.scaleway.ai/v1/audio/transcriptions");
  assert.equal(route.model, "whisper-large-v3", "the catalog prefix never reaches Scaleway");
  assert.deepEqual(route.auth, { scheme: "bearer", keyRef: "scaleway" });
  assert.equal(route.sizeCapBytes, 25 * 1024 * 1024);

  const project = await resolve({
    cloudTranscriptionProvider: "scaleway",
    cloudTranscriptionModel: "scaleway-whisper-large-v3",
    scalewayProjectId: " 0f8a3c1e-2b4d-4e6f-8a1b-3c5d7e9f1a2b ",
  });
  assert.equal(
    project.endpoint,
    "https://api.scaleway.ai/0f8a3c1e-2b4d-4e6f-8a1b-3c5d7e9f1a2b/v1/audio/transcriptions"
  );

  // A model not found in Scaleway's list returns the default.
  const stale = await resolve({
    cloudTranscriptionProvider: "scaleway",
    cloudTranscriptionModel: "whisper-large-v3-turbo",
  });
  assert.equal(stale.model, "whisper-large-v3");
  // A model Scaleway adds before this catalog lists it keeps its own ID.
  const unlisted = await resolve({
    cloudTranscriptionProvider: "scaleway",
    cloudTranscriptionModel: "scaleway-voxtral-small-24b",
  });
  assert.equal(unlisted.model, "voxtral-small-24b");
});
