import {
  MOBILE_PROVIDER_IDS,
  getMobileProvidersForScope,
  resolveMobileInferenceRoute,
} from '@/android/providers/mobileProviders';

it('offers only the OpenAI-compatible providers for each scope', () => {
  expect(getMobileProvidersForScope('dictation').map((provider) => provider.id)).toEqual([
    'openai',
    'groq',
    'custom',
  ]);
  expect(getMobileProvidersForScope('upload').map((provider) => provider.id)).toEqual([
    'openai',
    'groq',
    'custom',
  ]);
  expect(getMobileProvidersForScope('cleanup').map((provider) => provider.id)).toEqual([
    'openai',
    'groq',
    'openrouter',
    'custom',
  ]);
  expect(MOBILE_PROVIDER_IDS).toEqual(['openai', 'groq', 'openrouter', 'custom']);
});

it('refuses providers outside the mobile allowlist', () => {
  expect(
    resolveMobileInferenceRoute({
      scope: 'dictation',
      selection: {
        mode: 'providers',
        providerId: 'xai',
        modelId: 'grok-stt',
        credentialRef: 'provider.xai',
      },
      policy: { status: 'unmanaged' },
    }),
  ).toEqual({ ok: false, code: 'PROVIDER_UNSUPPORTED' });
});

it('refuses the meeting scope for providers', () => {
  expect(
    resolveMobileInferenceRoute({
      scope: 'meeting',
      selection: {
        mode: 'providers',
        providerId: 'openai',
        modelId: 'gpt-4o-transcribe',
        credentialRef: 'provider.openai',
      },
      policy: { status: 'unmanaged' },
    }),
  ).toEqual({ ok: false, code: 'PROVIDER_UNSUPPORTED' });
});

it('resolves supported selections to the catalog endpoint', () => {
  const result = resolveMobileInferenceRoute({
    scope: 'upload',
    selection: {
      mode: 'providers',
      providerId: 'groq',
      modelId: 'whisper-large-v3-turbo',
      credentialRef: 'provider.groq',
    },
    policy: { status: 'unmanaged' },
  });
  expect(result).toMatchObject({
    ok: true,
    route: { providerId: 'groq', endpoint: 'https://api.groq.com/openai/v1' },
  });
  expect(
    resolveMobileInferenceRoute({
      scope: 'meeting',
      selection: { mode: 'openwhispr' },
      policy: { status: 'unmanaged' },
    }),
  ).toEqual({ ok: true, route: { mode: 'openwhispr', scope: 'meeting' } });
});

const groqDictation = {
  mode: 'providers' as const,
  providerId: 'groq',
  modelId: 'whisper-large-v3-turbo',
  credentialRef: 'provider.groq',
};
const dictationInput = {
  scope: 'dictation' as const,
  selection: groqDictation,
  policy: { status: 'unmanaged' as const },
};

it('refuses remote routes for private content and while policy is unresolved', () => {
  expect(resolveMobileInferenceRoute({ ...dictationInput, privateContent: true })).toEqual({
    ok: false,
    code: 'PRIVATE_CONTENT',
  });
  expect(resolveMobileInferenceRoute({ ...dictationInput, policy: { status: 'pending' } })).toEqual(
    { ok: false, code: 'POLICY_UNRESOLVED' },
  );
});

it('never swaps an unsupported transcription model for another', () => {
  expect(
    resolveMobileInferenceRoute({
      ...dictationInput,
      selection: { ...groqDictation, modelId: 'whisper-1' },
    }),
  ).toEqual({ ok: false, code: 'MODEL_UNSUPPORTED' });
});

it('accepts a discovered text model id without changing provider', () => {
  expect(
    resolveMobileInferenceRoute({
      scope: 'cleanup',
      selection: {
        mode: 'providers',
        providerId: 'openai',
        modelId: 'ft:gpt-4.1-mini:example',
        credentialRef: 'provider.openai',
      },
      policy: { status: 'unmanaged' },
    }),
  ).toMatchObject({
    ok: true,
    route: { providerId: 'openai', modelId: 'ft:gpt-4.1-mini:example' },
  });
});

it('applies managed allowlists separately to speech and text', () => {
  const policy = {
    status: 'managed' as const,
    transcription: { allowedModes: ['providers'], allowedByokProviders: ['openai'] },
    llm: { allowedModes: ['providers'], allowedByokProviders: ['groq'] },
  };
  expect(resolveMobileInferenceRoute({ ...dictationInput, policy })).toEqual({
    ok: false,
    code: 'POLICY_BLOCKED',
  });
  expect(
    resolveMobileInferenceRoute({
      ...dictationInput,
      scope: 'cleanup',
      selection: { ...groqDictation, modelId: 'openai/gpt-oss-120b' },
      policy,
    }).ok,
  ).toBe(true);
});

// Desktop enforces a custom server either as its own "self-hosted" mode, which
// needs no provider allowlist, or as the "custom" provider under "providers".
describe.each(['dictation', 'cleanup'] as const)('managed custom server policy (%s)', (scope) => {
  const customSelection = {
    mode: 'providers' as const,
    providerId: 'custom',
    modelId: 'my-model',
    endpoint: 'http://192.168.1.10:8000/v1',
  };
  const managed = (allowedModes: string[], allowedByokProviders: string[]) => {
    const scopePolicy = { allowedModes, allowedByokProviders };
    return { status: 'managed' as const, transcription: scopePolicy, llm: scopePolicy };
  };

  it.each([
    ['self-hosted only', managed(['self-hosted'], []), true],
    ['providers with custom allowlisted', managed(['providers'], ['custom']), true],
    ['providers without custom allowlisted', managed(['providers'], ['openai']), false],
    ['custom allowlisted without either mode', managed(['local'], ['custom']), false],
  ])('an org that allows %s', (_label, policy, allowed) => {
    expect(resolveMobileInferenceRoute({ scope, selection: customSelection, policy }).ok).toBe(
      allowed,
    );
  });

  it('self-hosted mode does not open built-in providers', () => {
    expect(
      resolveMobileInferenceRoute({
        scope,
        selection: {
          mode: 'providers',
          providerId: 'openai',
          modelId: scope === 'dictation' ? 'whisper-1' : 'gpt-4.1-mini',
          credentialRef: 'provider.openai',
        },
        policy: managed(['self-hosted'], ['openai']),
      }),
    ).toEqual({ ok: false, code: 'POLICY_BLOCKED' });
  });
});

it('keeps a built-in provider on its own endpoint', () => {
  expect(
    resolveMobileInferenceRoute({
      ...dictationInput,
      selection: { ...groqDictation, endpoint: 'https://unrelated.example/v1' },
    }),
  ).toMatchObject({ ok: true, route: { endpoint: 'https://api.groq.com/openai/v1' } });
});

it('refuses public plain-HTTP custom endpoints', () => {
  expect(
    resolveMobileInferenceRoute({
      ...dictationInput,
      selection: {
        mode: 'providers',
        providerId: 'custom',
        modelId: 'my-model',
        endpoint: 'http://server.example/v1',
      },
    }),
  ).toEqual({ ok: false, code: 'ENDPOINT_INVALID' });
});

it('requires a credential and a model without changing the selection', () => {
  expect(
    resolveMobileInferenceRoute({
      ...dictationInput,
      selection: { ...groqDictation, credentialRef: undefined },
    }),
  ).toEqual({ ok: false, code: 'CREDENTIAL_REQUIRED' });
  expect(
    resolveMobileInferenceRoute({
      ...dictationInput,
      selection: { ...groqDictation, modelId: '' },
    }),
  ).toEqual({ ok: false, code: 'MODEL_REQUIRED' });
});

it.each(['agent', 'noteChat'] as const)(
  'blocks %s when the organization turns the assistant off',
  (scope) => {
    const allowAll = { allowedModes: ['providers'], allowedByokProviders: ['openai'] };
    expect(
      resolveMobileInferenceRoute({
        scope,
        selection: {
          mode: 'providers',
          providerId: 'openai',
          modelId: 'gpt-4.1-mini',
          credentialRef: 'provider.openai',
        },
        policy: { status: 'managed', transcription: allowAll, llm: allowAll, agentEnabled: false },
      }),
    ).toEqual({ ok: false, code: 'POLICY_BLOCKED' });
  },
);

it('adds a provider the platform registers to transcription only, and routes to it', () => {
  jest.isolateModules(() => {
    const providers =
      require('@/android/providers/mobileProviders') as typeof import('@/android/providers/mobileProviders');
    expect(providers.isMobileProviderId('deepgram')).toBe(false);
    providers.registerTranscriptionProvider({
      id: 'deepgram',
      name: 'Deepgram',
      endpoint: 'https://api.deepgram.com/v1',
      models: [{ id: 'nova-3', name: 'Nova-3' }],
      transcribe: async () => ({ text: '', duration: 0 }),
    });
    expect(providers.isMobileProviderId('deepgram')).toBe(true);
    expect(providers.providerDisplayName('deepgram')).toBe('Deepgram');
    expect(providers.getMobileProvidersForScope('upload').map((p) => p.id)).toContain('deepgram');
    expect(providers.getMobileProvidersForScope('cleanup').map((p) => p.id)).not.toContain(
      'deepgram',
    );
    expect(providers.getMobileProvidersForScope('meeting')).toEqual([]);
    expect(
      providers.resolveMobileInferenceRoute({
        scope: 'dictation',
        selection: {
          mode: 'providers',
          providerId: 'deepgram',
          modelId: 'nova-3',
          credentialRef: 'provider.deepgram',
        },
        policy: { status: 'unmanaged' },
      } as never),
    ).toMatchObject({ ok: true, route: { providerId: 'deepgram', modelId: 'nova-3' } });
  });
});

it('offers streaming transcription models on dictation and hides them from uploads', () => {
  jest.isolateModules(() => {
    const providers =
      require('@/android/providers/mobileProviders') as typeof import('@/android/providers/mobileProviders');
    providers.registerTranscriptionProvider({
      id: 'elevenlabs',
      name: 'ElevenLabs',
      endpoint: 'https://api.elevenlabs.io/v1',
      models: [
        { id: 'scribe_v3', name: 'Scribe v3' },
        { id: 'scribe_v3_live', name: 'Scribe v3 Live', streaming: true },
        { id: 'scribe_v2', name: 'Scribe v2' },
      ],
      transcribe: async () => ({ text: '', duration: 0 }),
    });
    expect(
      providers
        .getMobileProvidersForScope('dictation')
        .find((p) => p.id === 'elevenlabs')
        ?.models.map((m) => m.id),
    ).toEqual(['scribe_v3', 'scribe_v3_live', 'scribe_v2']);
    expect(
      providers
        .getMobileProvidersForScope('upload')
        .find((p) => p.id === 'elevenlabs')
        ?.models.map((m) => m.id),
    ).toEqual(['scribe_v3', 'scribe_v2']);

    const liveSelection = {
      mode: 'providers' as const,
      providerId: 'elevenlabs',
      modelId: 'scribe_v3_live',
      credentialRef: 'provider.elevenlabs',
    };
    expect(
      providers.resolveMobileInferenceRoute({
        scope: 'dictation',
        selection: liveSelection,
        policy: { status: 'unmanaged' },
      }),
    ).toMatchObject({ ok: true, route: { providerId: 'elevenlabs', modelId: 'scribe_v3_live' } });
    expect(
      providers.resolveMobileInferenceRoute({
        scope: 'upload',
        selection: liveSelection,
        policy: { status: 'unmanaged' },
      }),
    ).toEqual({ ok: false, code: 'MODEL_UNSUPPORTED' });
  });
});
