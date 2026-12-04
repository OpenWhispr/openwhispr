const test = require("node:test");
const assert = require("node:assert/strict");

const {
  resolveManagedEnterpriseScope,
  validateManagedEnterpriseEnvelope,
  managedScopesForConfig,
} = require("../../src/helpers/enterpriseManagedConfig.mjs");

const scopes = {
  dictationCleanup: "model-a",
  dictationAgent: "model-a",
  noteFormatting: "model-a",
  chatIntelligence: "model-a",
  dictationTranslation: "model-a",
};

function provider(overrides = {}) {
  return {
    provider: "bedrock",
    mode: "managed_default",
    allowManualSetup: true,
    config: {
      roleArn: "arn:aws:iam::123456789012:role/OpenWhispr",
      region: "us-east-1",
      allowedModels: ["model-a"],
      scopeDefaults: scopes,
    },
    version: 1,
    updatedAt: "2026-08-10T00:00:00.000Z",
    ...overrides,
  };
}

function envelope(providers = [provider()]) {
  return {
    workspaceId: "workspace-a",
    version: 1,
    identity: {
      issuer: "https://api.example.com/enterprise-identity",
      jwksUri: "https://api.example.com/enterprise-identity/jwks.json",
      subject: "workspace:workspace-a",
      audiences: { bedrock: "sts.amazonaws.com", azure: "api://AzureADTokenExchange" },
    },
    providers,
  };
}

test("validates safe managed configuration and rejects unknown models", () => {
  assert.ok(validateManagedEnterpriseEnvelope(envelope(), "workspace-a"));
  const invalid = envelope([
    provider({
      config: {
        ...provider().config,
        scopeDefaults: { ...scopes, dictationCleanup: "not-allowed" },
      },
    }),
  ]);
  assert.equal(validateManagedEnterpriseEnvelope(invalid, "workspace-a"), null);
  assert.equal(
    validateManagedEnterpriseEnvelope(
      envelope([
        provider({
          config: {
            ...provider().config,
            scopeDefaults: { dictationCleanup: "model-a" },
          },
        }),
      ]),
      "workspace-a"
    ),
    null
  );
});

test("rejects unsafe cached cloud destinations and identity metadata", () => {
  const unsafeAzure = provider({
    provider: "azure",
    config: {
      tenantId: "11111111-1111-4111-8111-111111111111",
      clientId: "22222222-2222-4222-8222-222222222222",
      endpoint: "https://openai.azure.com.evil.example",
      apiVersion: "v1",
      allowedDeployments: ["deployment-a"],
      scopeDefaults: Object.fromEntries(
        Object.keys(scopes).map((scope) => [scope, "deployment-a"])
      ),
    },
  });
  assert.equal(validateManagedEnterpriseEnvelope(envelope([unsafeAzure]), "workspace-a"), null);
  assert.equal(
    validateManagedEnterpriseEnvelope(
      { ...envelope(), identity: { ...envelope().identity, subject: "workspace:other" } },
      "workspace-a"
    ),
    null
  );
});

test("managed default preserves an explicit legacy manual setup", () => {
  assert.equal(
    resolveManagedEnterpriseScope(envelope(), "dictationCleanup", "manual").kind,
    "manual"
  );
  assert.deepEqual(resolveManagedEnterpriseScope(envelope(), "dictationCleanup", "auto"), {
    kind: "managed",
    provider: "bedrock",
    model: "model-a",
    mode: "managed_default",
    allowManualSetup: true,
    record: provider(),
  });
});

test("required managed access overrides manual setup", () => {
  const result = resolveManagedEnterpriseScope(
    envelope([provider({ mode: "managed_required", allowManualSetup: false })]),
    "chatIntelligence",
    "manual"
  );
  assert.equal(result.kind, "managed");
  assert.equal(result.model, "model-a");
});

test("an ambiguous cached provider switch fails closed", () => {
  const azure = provider({
    provider: "azure",
    updatedAt: "2026-08-11T00:00:00.000Z",
    config: {
      tenantId: "11111111-1111-4111-8111-111111111111",
      clientId: "22222222-2222-4222-8222-222222222222",
      endpoint: "https://example.openai.azure.com",
      apiVersion: "v1",
      allowedDeployments: ["deployment-a"],
      scopeDefaults: Object.fromEntries(
        Object.keys(scopes).map((scope) => [scope, "deployment-a"])
      ),
    },
  });
  const result = resolveManagedEnterpriseScope(
    envelope([provider(), azure]),
    "dictationCleanup",
    "auto"
  );
  assert.equal(result.kind, "error");
  assert.equal(result.code, "MANAGED_CONFIG_AMBIGUOUS");
  assert.equal(result.messageKey, "common.managedConfigAmbiguous");
});

test("accepts Azure resource and Foundry endpoints, rejects sovereign and path-qualified ones", () => {
  const makeAzure = (endpoint) =>
    provider({
      provider: "azure",
      config: {
        tenantId: "11111111-1111-4111-8111-111111111111",
        clientId: "22222222-2222-4222-8222-222222222222",
        endpoint,
        apiVersion: "v1",
        allowedDeployments: ["deployment-a"],
        scopeDefaults: Object.fromEntries(
          Object.keys(scopes).map((scope) => [scope, "deployment-a"])
        ),
      },
    });
  for (const endpoint of [
    "https://example.openai.azure.com",
    "https://example.services.ai.azure.com",
    "https://example.cognitiveservices.azure.com",
  ]) {
    assert.ok(validateManagedEnterpriseEnvelope(envelope([makeAzure(endpoint)]), "workspace-a"));
  }
  for (const endpoint of [
    "https://example.openai.azure.us",
    "https://services.ai.azure.com",
    "https://example.openai.azure.com/openai",
  ]) {
    assert.equal(
      validateManagedEnterpriseEnvelope(envelope([makeAzure(endpoint)]), "workspace-a"),
      null
    );
  }
});

test("accepts dated Azure versions from previously issued managed envelopes", () => {
  const azure = provider({
    provider: "azure",
    config: {
      tenantId: "11111111-1111-4111-8111-111111111111",
      clientId: "22222222-2222-4222-8222-222222222222",
      endpoint: "https://example.openai.azure.com",
      apiVersion: "2024-10-21",
      allowedDeployments: ["deployment-a"],
      scopeDefaults: Object.fromEntries(
        Object.keys(scopes).map((scope) => [scope, "deployment-a"])
      ),
    },
  });
  assert.ok(validateManagedEnterpriseEnvelope(envelope([azure]), "workspace-a"));
  azure.config.apiVersion = "latest";
  assert.equal(validateManagedEnterpriseEnvelope(envelope([azure]), "workspace-a"), null);
});

const azureBase = {
  tenantId: "11111111-1111-4111-8111-111111111111",
  clientId: "22222222-2222-4222-8222-222222222222",
  endpoint: "https://example.services.ai.azure.com",
  apiVersion: "v1",
};

function azureProvider(config, overrides = {}) {
  return provider({ provider: "azure", config: { ...azureBase, ...config }, ...overrides });
}

test("Azure sections are independent but at least one is required", () => {
  const transcription = {
    allowedDeployments: ["gpt-4o-transcribe"],
    defaultDeployment: "gpt-4o-transcribe",
  };
  assert.ok(
    validateManagedEnterpriseEnvelope(envelope([azureProvider({ transcription })]), "workspace-a")
  );
  assert.ok(
    validateManagedEnterpriseEnvelope(
      envelope([
        azureProvider({
          allowedDeployments: ["gpt-4.1"],
          scopeDefaults: Object.fromEntries(Object.keys(scopes).map((scope) => [scope, "gpt-4.1"])),
          transcription,
        }),
      ]),
      "workspace-a"
    )
  );
  // Neither section, a partial text section, and an out-of-list default all fail.
  for (const config of [
    {},
    { allowedDeployments: ["gpt-4.1"] },
    { transcription: { ...transcription, defaultDeployment: "unapproved" } },
  ]) {
    assert.equal(
      validateManagedEnterpriseEnvelope(envelope([azureProvider(config)]), "workspace-a"),
      null
    );
  }
});

test("the transcription scope resolves from the Azure transcription section only", () => {
  const transcription = {
    allowedDeployments: ["gpt-4o-transcribe"],
    defaultDeployment: "gpt-4o-transcribe",
  };
  const sttOnly = envelope([azureProvider({ transcription })]);
  const resolved = resolveManagedEnterpriseScope(sttOnly, "transcription");
  assert.equal(resolved.kind, "managed");
  assert.equal(resolved.provider, "azure");
  assert.equal(resolved.model, "gpt-4o-transcribe");
  // The LLM scopes stay manual on an STT-only record.
  assert.equal(resolveManagedEnterpriseScope(sttOnly, "dictationCleanup").kind, "manual");
  // A text-only workspace (bedrock) has no managed transcription.
  assert.equal(resolveManagedEnterpriseScope(envelope(), "transcription").kind, "manual");
  // A user opt-out is honored unless the provider is enforced.
  assert.equal(resolveManagedEnterpriseScope(sttOnly, "transcription", "manual").kind, "manual");
  const enforced = envelope([azureProvider({ transcription }, { mode: "managed_required" })]);
  assert.equal(resolveManagedEnterpriseScope(enforced, "transcription", "manual").kind, "managed");
});

test("managedScopesForConfig lists the scopes each active record carries, split by enforcement", () => {
  const transcription = {
    allowedDeployments: ["gpt-4o-transcribe"],
    defaultDeployment: "gpt-4o-transcribe",
  };
  const llmRequired = envelope([provider({ mode: "managed_required", allowManualSetup: false })]);
  assert.deepEqual(managedScopesForConfig(llmRequired), {
    managed: Object.keys(scopes),
    enforced: Object.keys(scopes),
    managedAudioOperations: [],
    enforcedAudioOperations: [],
  });
  const sttDefault = envelope([azureProvider({ transcription })]);
  assert.deepEqual(managedScopesForConfig(sttDefault), {
    managed: ["transcription"],
    enforced: [],
    managedAudioOperations: ["batch"],
    enforcedAudioOperations: [],
  });
  const sttLocked = envelope([azureProvider({ transcription }, { allowManualSetup: false })]);
  assert.deepEqual(managedScopesForConfig(sttLocked), {
    managed: ["transcription"],
    enforced: ["transcription"],
    managedAudioOperations: ["batch"],
    enforcedAudioOperations: ["batch"],
  });
  const none = {
    managed: [],
    enforced: [],
    managedAudioOperations: [],
    enforcedAudioOperations: [],
  };
  assert.deepEqual(managedScopesForConfig(null), none);
  assert.deepEqual(managedScopesForConfig(envelope([provider({ mode: "disabled" })])), none);
  // Realtime is enforced only by a required record that configures it.
  const realtime = { defaultDeployment: "company-realtime" };
  const meetingsOptional = envelope([
    azureProvider({ transcription }, { allowManualSetup: false }),
    provider({ provider: "openai-compatible", config: { realtime } }),
  ]);
  assert.deepEqual(managedScopesForConfig(meetingsOptional), {
    managed: ["transcription"],
    enforced: ["transcription"],
    managedAudioOperations: ["batch", "realtime"],
    enforcedAudioOperations: ["batch"],
  });
  const realtimeRequired = envelope([
    provider({ provider: "openai-compatible", mode: "managed_required", config: { realtime } }),
  ]);
  assert.deepEqual(managedScopesForConfig(realtimeRequired).enforcedAudioOperations, [
    "batch",
    "realtime",
  ]);
});

test("a required batch-only audio record leaves realtime on the user's route but keeps batch enforced", () => {
  const transcription = {
    allowedDeployments: ["gpt-4o-transcribe"],
    defaultDeployment: "gpt-4o-transcribe",
  };
  const batch = { defaultDeployment: "company-batch" };
  const realtime = { defaultDeployment: "company-realtime" };
  for (const overrides of [{ mode: "managed_required" }, { allowManualSetup: false }]) {
    for (const record of [
      azureProvider({ transcription }, overrides),
      provider({ provider: "openai-compatible", config: { batch }, ...overrides }),
    ]) {
      for (const setupMode of ["auto", "managed", "manual"]) {
        assert.deepEqual(
          resolveManagedEnterpriseScope(envelope([record]), "transcription", setupMode, "realtime"),
          { kind: "manual" }
        );
        const uploads = resolveManagedEnterpriseScope(
          envelope([record]),
          "transcription",
          setupMode,
          "batch"
        );
        assert.equal(uploads.kind, "managed");
      }
    }
    // A required record that configures realtime still owns it.
    const both = provider({
      provider: "openai-compatible",
      config: { batch, realtime },
      ...overrides,
    });
    const meeting = resolveManagedEnterpriseScope(
      envelope([both]),
      "transcription",
      "manual",
      "realtime"
    );
    assert.equal(meeting.kind, "managed");
    assert.equal(meeting.model, "company-realtime");
    // Batch for a realtime-only required record keeps failing closed, now translatable.
    const realtimeOnly = provider({
      provider: "openai-compatible",
      config: { realtime },
      ...overrides,
    });
    assert.deepEqual(
      resolveManagedEnterpriseScope(envelope([realtimeOnly]), "transcription", "auto", "batch"),
      {
        kind: "error",
        code: "MANAGED_OPERATION_UNAVAILABLE",
        message: "Your organization has not configured this enterprise audio operation.",
        messageKey: "enterprise.audio.operationUnavailable",
      }
    );
    // A present realtime section without a usable model fails closed.
    const unusable = provider({
      provider: "openai-compatible",
      config: { batch, realtime: { defaultDeployment: " " } },
      ...overrides,
    });
    assert.equal(
      resolveManagedEnterpriseScope(envelope([unusable]), "transcription", "auto", "realtime").code,
      "MANAGED_OPERATION_UNAVAILABLE"
    );
  }
});

test("a gateway batch upload limit outside the API's bounds rejects the envelope", () => {
  const gateway = (maxUploadBytes) =>
    provider({
      provider: "openai-compatible",
      config: {
        batch: {
          allowedDeployments: ["company-batch"],
          defaultDeployment: "company-batch",
          endpoint: "https://gateway.example.com/v1/audio/transcriptions",
          authentication: { type: "bearer", credentialSlot: "http" },
          ...(maxUploadBytes === undefined ? {} : { maxUploadBytes }),
        },
      },
    });
  for (const valid of [undefined, 1024 * 1024, 25 * 1024 * 1024, 100 * 1024 * 1024]) {
    assert.ok(validateManagedEnterpriseEnvelope(envelope([gateway(valid)]), "workspace-a"), valid);
  }
  for (const invalid of [NaN, "26214400", 1024 * 1024 - 1, 100 * 1024 * 1024 + 1, 2.5e6 + 0.5]) {
    assert.equal(
      validateManagedEnterpriseEnvelope(envelope([gateway(invalid)]), "workspace-a"),
      null,
      String(invalid)
    );
  }
});

test("managed Anthropic accepts only member metadata and owns all five text scopes", () => {
  const config = { allowedModels: ["model-a", "model-b"], scopeDefaults: scopes };
  const record = provider({
    provider: "anthropic",
    mode: "managed_required",
    allowManualSetup: false,
    config,
  });
  const checked = validateManagedEnterpriseEnvelope(
    { ...envelope([record]), generation: 7 },
    "workspace-a"
  );
  // The relay checks the record's own version, so the envelope needs no generation.
  assert.equal(validateManagedEnterpriseEnvelope(envelope([record]), "workspace-a")?.generation, 1);
  assert.ok(checked);
  for (const scope of Object.keys(scopes)) {
    const selected = resolveManagedEnterpriseScope(checked, scope, "manual");
    assert.equal(selected.provider, "anthropic");
    assert.equal(selected.model, scopes[scope]);
  }
  assert.equal(resolveManagedEnterpriseScope(checked, "transcription").kind, "manual");
  for (const invalid of [
    { ...record, allowManualSetup: true },
    { ...record, config: { ...config, endpoint: "https://custom.example" } },
    { ...record, config: { ...config, serviceAccountId: "binding" } },
    { ...record, assertion: "private" },
    { ...record, config: { ...config, allowedModels: ["model-b"] } },
  ])
    assert.equal(
      validateManagedEnterpriseEnvelope({ ...envelope([invalid]), generation: 7 }, "workspace-a"),
      null
    );
});

test("a managed Bedrock region follows the same partition rule as the request check", () => {
  const { bedrockRegion } = require("../../src/helpers/cloudRegions.js");
  const accepts = (region) => {
    try {
      return bedrockRegion(region) === region;
    } catch {
      return false;
    }
  };
  for (const region of [
    "us-east-1",
    "ap-southeast-3",
    "il-central-1",
    "us-gov-west-1",
    "us-gov-east-1",
    "us-west-12",
    "us-iso-east-1",
    "us-isob-east-1",
    "eusc-de-east-1",
    "cn-north-1",
    "cn-northwest-1",
  ]) {
    const roleArn = region.startsWith("us-gov-")
      ? "arn:aws-us-gov:iam::123456789012:role/OpenWhispr"
      : "arn:aws:iam::123456789012:role/OpenWhispr";
    const managed = validateManagedEnterpriseEnvelope(
      envelope([provider({ config: { ...provider().config, roleArn, region } })]),
      "workspace-a"
    );
    assert.equal(Boolean(managed), accepts(region), region);
  }
});
