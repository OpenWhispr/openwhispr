const { withDevicePolicy } = require("./harness/devicePolicy");
const test = require("node:test");
const assert = require("node:assert/strict");
const Module = require("node:module");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const https = require("node:https");
const { once } = require("node:events");
const { execFileSync, spawnSync } = require("node:child_process");

const handlersModulePath = require.resolve("../../src/helpers/ipcHandlers");
const originalLoad = Module._load;

// Registers the real handlers against a fake `this` with the enterprise identity
// manager replaced, so scope, meeting and token-exchange wiring is observable.
const handlers = new Map();
const listeners = new Map();
const fetches = [];
let identityOptions;
let configSnapshot;
const unmanagedWorkspace = ({ accountId, expectedAuthGeneration }) => ({
  success: true,
  managed: false,
  accountId,
  authGeneration: expectedAuthGeneration,
});

const electronStub = {
  app: {
    getPath: () => "/tmp",
    getName: () => "test",
    getVersion: () => "0.0.0",
    isPackaged: false,
    on: () => {},
    requestSingleInstanceLock: () => true,
  },
  ipcMain: {
    handle: (channel, fn) => handlers.set(channel, fn),
    on: (channel, fn) => listeners.set(channel, fn),
    removeHandler: () => {},
  },
  net: {
    fetch: async (url, init) => {
      fetches.push({ url: String(url), init });
      throw new Error("offline");
    },
  },
  BrowserWindow: class BrowserWindow {
    static getAllWindows() {
      return [];
    }
    static fromWebContents() {
      return null;
    }
  },
  shell: {},
  dialog: {},
  screen: { getPrimaryDisplay: () => ({ workAreaSize: { width: 0, height: 0 } }) },
  systemPreferences: { getMediaAccessStatus: () => "granted" },
  session: {
    fromPartition: () => ({
      webRequest: { onBeforeSendHeaders: () => {} },
      fetch: (url, init) => electronStub.net.fetch(url, init),
      closeAllConnections: async () => {},
    }),
  },
  clipboard: {},
  nativeImage: {},
  globalShortcut: {},
  utilityProcess: {},
  MessageChannelMain: class {},
};

Module._load = function loadWithMocks(request, parent, isMain) {
  if (request === "electron") return electronStub;
  if (parent?.filename === handlersModulePath) {
    const real = () => originalLoad.call(this, request, parent, isMain);
    if (request === "./tokenStore")
      return {
        ...real(),
        get: () => "test-token",
        getState: () => ({ token: "test-token", generation: 1 }),
      };
    if (request === "./accountScopeBinding")
      return {
        ...real(),
        read: () => null,
        resolveActiveAccountScope: () => ({ accountId: "account-a", authGeneration: 1 }),
      };
    if (request === "./enterpriseIdentityManager")
      return {
        createEnterpriseIdentityManager: (options) => {
          identityOptions = options;
          return {
            getConfig: async (input) => ({ ...configSnapshot(input) }),
            resolveProvider: async () => ({ managed: false }),
            clear: () => {},
          };
        },
      };
    if (request === "./workspacePolicyManager")
      return {
        ...real(),
        createWorkspacePolicyManager: () => ({
          getPolicy: unmanagedWorkspace,
          heldPolicy: unmanagedWorkspace,
        }),
      };
    if (request === "./windowBroadcast") return { broadcastToWindows: () => {} };
  }
  return originalLoad.call(this, request, parent, isMain);
};

function anything() {
  return new Proxy(function () {}, {
    get: (_target, prop) => {
      if (prop === Symbol.toPrimitive || prop === "toString") return () => "";
      if (prop === "then") return undefined;
      return anything();
    },
    apply: () => anything(),
  });
}

let fakeThis;
let audioCredentials;
let stops = 0;
test.before(() => {
  delete require.cache[handlersModulePath];
  const IPCHandlers = require(handlersModulePath);
  const Ctor = IPCHandlers.default || IPCHandlers;
  const target = {};
  fakeThis = new Proxy(target, { get: (t, prop) => (prop in t ? t[prop] : anything()) });
  Ctor.prototype.setupHandlers.call(withDevicePolicy(fakeThis));
  audioCredentials = fakeThis.enterpriseAudioCredentials;
  fakeThis.effectivePolicyManager.updateWorkspace({
    success: true,
    managed: false,
    accountId: "account-a",
    authGeneration: 1,
  });
  target._stopMeetingForPolicy = () => stops++;
  target._audioFeaturePolicy = {
    update: () => {},
    run: (_event, _purpose, fn) => fn(new AbortController().signal),
    failure: () => null,
    activeFailure: () => null,
  };
});

test.after(() => {
  Module._load = originalLoad;
});

const event = { sender: {} };
const snapshotFor =
  (providers = []) =>
  ({ accountId, workspaceId, expectedAuthGeneration }) => ({
    success: true,
    status: "current",
    accountId,
    workspaceId,
    authGeneration: expectedAuthGeneration,
    config: { generation: 1, providers },
  });
const enforcedAudio = [
  {
    provider: "azure",
    mode: "managed_required",
    allowManualSetup: false,
    config: {
      transcription: { defaultDeployment: "speech" },
      realtime: { defaultDeployment: "speech-rt" },
    },
  },
];
// Required batch audio never claimed meetings, so it leaves a personal one alone.
const enforcedBatchOnly = [
  { ...enforcedAudio[0], config: { transcription: { defaultDeployment: "speech" } } },
];
const selectWorkspace = (workspaceId) =>
  handlers.get("get-managed-enterprise-config")(event, "account-a", workspaceId, 1);

test("a workspace switch stops only an enterprise meeting unless the new scope enforces audio", async () => {
  configSnapshot = snapshotFor();
  stops = 0;
  fakeThis._activeEnterpriseAudioMeeting = false;
  await selectWorkspace("workspace-a");
  await selectWorkspace("workspace-b");
  assert.equal(stops, 0, "a personal meeting survives workspace switches");

  fakeThis._activeEnterpriseAudioMeeting = true;
  await selectWorkspace("workspace-c");
  assert.equal(stops, 1, "an enterprise meeting from the old scope stops");

  fakeThis._activeEnterpriseAudioMeeting = false;
  configSnapshot = snapshotFor(enforcedBatchOnly);
  await selectWorkspace("workspace-e");
  assert.equal(stops, 1, "a required batch-only envelope leaves a personal meeting running");

  configSnapshot = snapshotFor(enforcedAudio);
  await selectWorkspace("workspace-d");
  assert.equal(stops, 2, "a cached enforced envelope still stops a personal meeting");
  await selectWorkspace("workspace-d");
  assert.equal(stops, 2, "re-reading the same scope does not stop again");
});

test("removing or updating Anthropic does not stop an active Azure meeting when audio settings are unchanged", async () => {
  const anthropicRecord = {
    provider: "anthropic",
    version: 1,
    mode: "managed_required",
    allowManualSetup: false,
    config: {
      allowedModels: ["claude-sonnet-4-6"],
      scopeDefaults: { dictationCleanup: "claude-sonnet-4-6" },
    },
  };
  const azureRecord = {
    ...enforcedAudio[0],
    version: 1,
    config: {
      ...enforcedAudio[0].config,
      network: { caBundleId: "ca-1" },
    },
  };
  const bundles = [
    { id: "ca-1", pem: "-----BEGIN CERTIFICATE-----\nAAA\n-----END CERTIFICATE-----" },
  ];
  const scope = { accountId: "account-a", workspaceId: "workspace-meeting", authGeneration: 1 };

  configSnapshot = () => ({
    success: true,
    status: "current",
    ...scope,
    config: {
      generation: 1,
      providers: [azureRecord, anthropicRecord],
      certificateBundles: bundles,
    },
  });
  stops = 0;
  fakeThis._activeEnterpriseAudioMeeting = false;
  await selectWorkspace("workspace-meeting");
  stops = 0;
  fakeThis._activeEnterpriseAudioMeeting = true;

  // Removing Anthropic increments workspace generation while leaving Azure, certs, and policy intact.
  identityOptions.broadcast({
    ...scope,
    config: { generation: 2, providers: [azureRecord], certificateBundles: bundles },
    code: null,
  });
  assert.equal(stops, 0, "removing Anthropic must not stop an unrelated Azure meeting");

  // Rotating a CA certificate bundle DOES stop the Azure meeting.
  identityOptions.broadcast({
    ...scope,
    config: {
      generation: 3,
      providers: [azureRecord],
      certificateBundles: [
        { id: "ca-1", pem: "-----BEGIN CERTIFICATE-----\nBBB\n-----END CERTIFICATE-----" },
      ],
    },
    code: null,
  });
  assert.equal(stops, 1, "changing certificates must retire enterprise audio and stop the meeting");

  // Changing Azure network settings DOES stop the meeting.
  fakeThis._activeEnterpriseAudioMeeting = true;
  identityOptions.broadcast({
    ...scope,
    config: {
      generation: 4,
      providers: [
        {
          ...azureRecord,
          version: 2,
          config: { ...azureRecord.config, network: { caBundleId: "ca-2" } },
        },
      ],
      certificateBundles: [
        { id: "ca-1", pem: "-----BEGIN CERTIFICATE-----\nBBB\n-----END CERTIFICATE-----" },
      ],
    },
    code: null,
  });
  assert.equal(stops, 2, "changing audio network settings must stop the meeting");
});

test("a signed-in local meeting without a managed context needs no workspace lookup", async () => {
  fakeThis._enterpriseAudioBinding = null;
  fetches.length = 0;
  const result = await handlers.get("meeting-transcription-prepare")(event, {
    provider: "local",
    enterpriseIdentity: { accountId: "account-a", workspaceId: "workspace-a", authGeneration: 1 },
  });
  assert.deepEqual(result, { success: true });
  assert.deepEqual(fetches, []);
});

test("token exchanges read proxy credentials for the requesting identity, not the audio binding", async () => {
  fakeThis._enterpriseAudioBinding = null;
  const reads = [];
  fakeThis.enterpriseAudioCredentials = {
    read: async (...args) => {
      reads.push(args);
      throw Object.assign(new Error("credential read stopped"), { code: "TEST_STOP" });
    },
  };
  await assert.rejects(
    identityOptions.enterpriseFetch(
      "https://login.microsoftonline.com/tenant/oauth2/v2.0/token",
      { method: "POST" },
      { proxy: { mode: "fixed", url: "http://proxy.test:8080", credentialSlot: "proxy" } },
      [],
      { accountId: "account-b", workspaceId: "workspace-b" }
    ),
    { code: "TEST_STOP" }
  );
  assert.deepEqual(reads, [["account-b", "workspace-b", "proxy"]]);
});

test("token exchanges whose network Electron can express stay on Electron's stack", async () => {
  fetches.length = 0;
  await assert.rejects(
    identityOptions.enterpriseFetch(
      "https://login.microsoftonline.com/tenant/oauth2/v2.0/token",
      { method: "POST" },
      { sessionMaxMs: 600000 },
      [],
      { accountId: "account-a", workspaceId: "workspace-a" }
    ),
    /offline/
  );
  assert.deepEqual(
    fetches.map(({ url }) => url),
    ["https://login.microsoftonline.com/tenant/oauth2/v2.0/token"]
  );
});

test(
  "changing the active workspace cancels managed Anthropic and rejects a stale tool turn",
  { timeout: 5000 },
  async (t) => {
    const { EventEmitter } = require("node:events");
    configSnapshot = snapshotFor();
    const previousDatabase = fakeThis.databaseManager;
    const previousPolicy = fakeThis.effectivePolicyManager;
    const previousRefresh = fakeThis.refreshEffectivePolicy;
    t.after(() => {
      fakeThis.databaseManager = previousDatabase;
      fakeThis.effectivePolicyManager = previousPolicy;
      fakeThis.refreshEffectivePolicy = previousRefresh;
    });
    fakeThis.databaseManager = {
      activeAccountId: "account-a",
      activeWorkspaceId: "workspace-a",
      setActiveWorkspaceScope({ activeWorkspaceId }) {
        this.activeWorkspaceId = activeWorkspaceId;
      },
    };
    const snapshot = unmanagedWorkspace({ accountId: "account-a", expectedAuthGeneration: 1 });
    fakeThis.effectivePolicyManager = { getCurrent: () => snapshot };
    fakeThis.refreshEffectivePolicy = async () => snapshot;
    await selectWorkspace("workspace-a");
    const entered = Promise.withResolvers();
    const dispatch = t.mock.fn(async (_body, signal) => {
      entered.resolve(signal);
      await new Promise((_resolve, reject) =>
        signal.addEventListener("abort", () => reject(signal.reason), { once: true })
      );
    });
    t.mock.method(fakeThis.enterpriseIdentityManager, "resolveProvider", async () => ({
      managed: true,
      provider: "anthropic",
      model: "organization",
      generation: 1,
      version: 1,
      config: { allowedModels: ["organization"] },
      anthropicRelay: {
        baseURL: "https://api.example.test/relay",
        signal: new AbortController().signal,
        send: dispatch,
      },
    }));
    const sender = Object.assign(new EventEmitter(), {
      id: 50,
      isDestroyed: () => false,
      send() {},
    });
    const config = {
      provider: "anthropic",
      inferenceScope: "dictationAgent",
      managedContext: {
        provider: "anthropic",
        accountId: "account-a",
        workspaceId: "workspace-a",
        authGeneration: 1,
        generation: 1,
        providerVersion: 1,
        inferenceScope: "dictationAgent",
        setupMode: "managed",
      },
    };
    const run = (overrides) =>
      handlers.get("process-enterprise-reasoning")({ sender }, "Synthetic", "organization", null, {
        ...config,
        ...overrides,
      });
    assert.equal((await run({ managedContext: undefined })).success, false);
    assert.equal(dispatch.mock.callCount(), 0);
    // The workspace becomes Enterprise while the app runs: its personal-scope
    // binding is retired, and managed requests still dispatch afterwards.
    const scope = { accountId: "account-a", workspaceId: "workspace-a", authGeneration: 1 };
    identityOptions.broadcast({ ...scope, config: null, code: "ENTERPRISE_REQUIRED" });
    identityOptions.broadcast({ ...scope, config: { generation: 1, providers: [] }, code: null });
    const pending = run({ requestId: "recording" });
    const signal = await entered.promise;
    const enteredNote = Promise.withResolvers();
    dispatch.mock.mockImplementationOnce(async (_body, noteSignal) => {
      enteredNote.resolve(noteSignal);
      await new Promise((_resolve, reject) =>
        noteSignal.addEventListener("abort", () => reject(noteSignal.reason), { once: true })
      );
    });
    const note = run({ requestId: "note" });
    const noteSignal = await enteredNote.promise;
    listeners.get("enterprise-reasoning-cancel")({ sender: { id: 51 } }, "note");
    assert.equal(noteSignal.aborted, false);
    listeners.get("enterprise-reasoning-cancel")({ sender }, "note");
    assert.equal(noteSignal.aborted, true);
    assert.equal(signal.aborted, false, "cancelling a note leaves other requests running");
    assert.equal((await note).success, false);

    await t.test("managed chat renews its idle deadline as chunks arrive", async (t) => {
      t.mock.timers.enable({ apis: ["setTimeout"] });
      const open = Promise.withResolvers();
      const textReceived = Promise.withResolvers();
      dispatch.mock.mockImplementationOnce(async (_body, streamSignal) => {
        let frames;
        const response = new ReadableStream({
          start(controller) {
            frames = controller;
            streamSignal.addEventListener("abort", () => controller.error(streamSignal.reason));
          },
        });
        const write = (event) =>
          frames.enqueue(
            new TextEncoder().encode(`event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
          );
        open.resolve({ write, streamSignal });
        return new Response(response, { headers: { "content-type": "text/event-stream" } });
      });
      t.mock.method(sender, "send", (_channel, { part }) => {
        if (part?.type === "text-delta") textReceived.resolve();
      });
      const streaming = handlers.get("enterprise-stream-start")(
        { sender },
        {
          streamId: "long-chat",
          provider: "anthropic",
          modelId: "organization",
          config,
          options: { prompt: [{ role: "user", content: [{ type: "text", text: "Synthetic" }] }] },
        }
      );
      const { write, streamSignal } = await open.promise;
      t.mock.timers.tick(45_000);
      write({ type: "content_block_start", index: 0, content_block: { type: "text", text: "" } });
      write({
        type: "content_block_delta",
        index: 0,
        delta: { type: "text_delta", text: "Progress" },
      });
      await textReceived.promise;
      t.mock.timers.tick(59_999);
      assert.equal(streamSignal.aborted, false, "a progressing stream survives the first minute");
      t.mock.timers.tick(1);
      assert.equal(streamSignal.aborted, true);
      assert.equal((await streaming).success, false);
    });

    await t.test("single replies turn thinking off as the catalog says", async (t) => {
      const bodies = [];
      t.mock.method(fakeThis.enterpriseIdentityManager, "resolveProvider", async () => ({
        managed: true,
        provider: "anthropic",
        model: "claude-haiku-5-5",
        generation: 1,
        version: 1,
        config: {
          allowedModels: [
            "claude-haiku-5-5",
            "claude-sonnet-5-5",
            "claude-haiku-4-5",
            "claude-haiku-5-5-20261015",
          ],
        },
        anthropicRelay: {
          baseURL: "https://api.example.test/relay",
          signal: new AbortController().signal,
          send: async (body) => {
            bodies.push(body);
            return Response.json({
              id: "msg_1",
              type: "message",
              role: "assistant",
              model: body.model,
              content: [{ type: "text", text: "<thinking>Plan.</thinking>\nCleaned." }],
              stop_reason: "end_turn",
              stop_sequence: null,
              usage: { input_tokens: 1, output_tokens: 1 },
            });
          },
        },
      }));
      const cleanup = {
        ...config,
        inferenceScope: "dictationCleanup",
        managedContext: { ...config.managedContext, inferenceScope: "dictationCleanup" },
      };
      for (const [model, disableThinking, thinking] of [
        ["claude-haiku-5-5", true, { type: "disabled" }],
        ["claude-sonnet-5-5", true, { type: "between_tools" }],
        ["claude-haiku-4-5", true, undefined],
        ["claude-haiku-5-5", false, undefined],
        // An administrator may approve a pinned revision of a catalog model.
        ["claude-haiku-5-5-20261015", true, { type: "disabled" }],
      ]) {
        const result = await handlers.get("process-enterprise-reasoning")(
          { sender },
          "Synthetic",
          model,
          null,
          { ...cleanup, disableThinking }
        );
        assert.deepEqual(bodies.at(-1).thinking, thinking, model);
        // A leaked thinking block is removed only where thinking was turned off.
        assert.equal(result.text, thinking ? "Cleaned." : "<thinking>Plan.</thinking>\nCleaned.");
      }
    });

    await t.test(
      "mid-stream Anthropic drop returns mapped error, not DEVICE_POLICY_BLOCKED",
      async (t) => {
        t.mock.method(fakeThis.enterpriseIdentityManager, "resolveProvider", async () => ({
          managed: true,
          provider: "anthropic",
          model: "claude-haiku-4-5",
          generation: 1,
          version: 1,
          config: { allowedModels: ["claude-haiku-4-5"] },
          anthropicRelay: {
            baseURL: "https://api.example.test/relay",
            signal: new AbortController().signal,
            send: async () =>
              new Response(
                `event: message_start\ndata: ${JSON.stringify({
                  type: "message_start",
                  message: {
                    id: "msg_drop",
                    type: "message",
                    role: "assistant",
                    model: "claude-haiku-4-5",
                    content: [],
                    stop_reason: null,
                    stop_sequence: null,
                    usage: { input_tokens: 1, output_tokens: 0 },
                  },
                })}\n\n`,
                { status: 200, headers: { "Content-Type": "text/event-stream" } }
              ),
          },
        }));
        const dropped = await handlers.get("enterprise-stream-start")(
          { sender },
          {
            streamId: "dropped-stream",
            provider: "anthropic",
            modelId: "claude-haiku-4-5",
            config,
            options: { prompt: [] },
          }
        );
        assert.equal(dropped.success, false);
        assert.notEqual(dropped.code, "DEVICE_POLICY_BLOCKED");
        assert.equal(dropped.messageKey, "common.managedConfigUnavailable");
      }
    );

    const heldPolicy = Promise.withResolvers();
    let loading = true;
    fakeThis.effectivePolicyManager.getCurrent = () =>
      loading ? { ...snapshot, status: "loading" } : snapshot;
    fakeThis.refreshEffectivePolicy = () => heldPolicy.promise;
    const heldNote = run({ requestId: "held-note" });
    listeners.get("enterprise-reasoning-cancel")({ sender }, "held-note");
    loading = false;
    heldPolicy.resolve(snapshot);
    assert.equal((await heldNote).success, false);
    assert.equal(signal.aborted, false);
    assert.equal(
      dispatch.mock.callCount(),
      3,
      "the cancelled note never dispatches after admission"
    );

    const heldStreamPolicy = Promise.withResolvers();
    loading = true;
    fakeThis.refreshEffectivePolicy = () => heldStreamPolicy.promise;
    const heldStream = handlers.get("enterprise-stream-start")(
      { sender },
      {
        streamId: "held-stream",
        provider: "anthropic",
        modelId: "organization",
        config,
        options: { prompt: [] },
      }
    );
    await handlers.get("enterprise-stream-cancel")({ sender }, "held-stream");
    loading = false;
    heldStreamPolicy.resolve(snapshot);
    assert.equal((await heldStream).success, false);
    assert.equal(
      dispatch.mock.callCount(),
      3,
      "a stream cancelled while policy is loading must not dispatch a relay call"
    );

    handlers.get("set-active-workspace-scope")(
      { sender },
      {
        activeWorkspaceId: "workspace-b",
        defaultWorkspaceId: "workspace-a",
        accountId: "account-a",
      }
    );
    assert.ok(signal.aborted);
    assert.equal((await pending).success, false);
    const followup = await handlers.get("enterprise-stream-start")(
      { sender },
      {
        streamId: "followup",
        provider: "anthropic",
        modelId: "organization",
        config,
        options: { prompt: [] },
      }
    );
    assert.equal(followup.success, false);
    assert.equal(dispatch.mock.callCount(), 3);
  }
);

test("enterprise stream cancellation belongs to the renderer that started it", async () => {
  const first = new AbortController(),
    second = new AbortController();
  fakeThis.enterpriseStreamAborts.set("51:same-id", first);
  fakeThis.enterpriseStreamAborts.set("52:same-id", second);
  try {
    await handlers.get("enterprise-stream-cancel")({ sender: { id: 52 } }, "same-id");
    assert.equal(first.signal.aborted, false);
    assert.equal(second.signal.aborted, true);
  } finally {
    fakeThis.enterpriseStreamAborts.delete("51:same-id");
    fakeThis.enterpriseStreamAborts.delete("52:same-id");
  }
});

test(
  "managed dictation uploads follow native transcription policy",
  {
    skip: spawnSync("openssl", ["version"], { stdio: "ignore" }).status !== 0,
    timeout: 15_000,
  },
  async (t) => {
    const { normalizeDeviceValues } = require("../../src/helpers/managedDevicePolicy");
    const Ctor = require(handlersModulePath);
    const directory = fs.mkdtempSync(path.join(os.tmpdir(), "managed-upload-tls-"));
    t.after(() => fs.rmSync(directory, { recursive: true, force: true }));
    const key = path.join(directory, "key.pem");
    const certificate = path.join(directory, "certificate.pem");
    execFileSync(
      "openssl",
      [
        "req",
        "-x509",
        "-newkey",
        "rsa:2048",
        "-nodes",
        "-days",
        "1",
        "-subj",
        "/CN=localhost",
        "-addext",
        "subjectAltName=IP:127.0.0.1",
        "-keyout",
        key,
        "-out",
        certificate,
      ],
      { stdio: "ignore" }
    );
    const cert = fs.readFileSync(certificate, "utf8");
    for (const name of [
      "_stopRemoteProductWork",
      "_retireDisallowedProductWork",
      "_startRemoteProductWork",
    ])
      fakeThis[name] = Ctor.prototype[name].bind(fakeThis);
    fakeThis._remoteCalendarsReady = false;
    fakeThis.enterpriseAudioCredentials = audioCredentials;
    audioCredentials.read = async () => "synthetic-test-key";
    const transportRequest = fakeThis.enterpriseAudioTransport.request;
    for (const change of ["local-only", "provider-removed", "allowed", "llm-only"]) {
      await t.test(change, async (t) => {
        let received = 0;
        let incoming, requestSignal, closedBeforeEnd;
        let { promise: started, resolve: firstData } = Promise.withResolvers();
        const { promise: closed, resolve: requestClosed } = Promise.withResolvers();
        const server = https.createServer({ key: fs.readFileSync(key), cert }, (req, res) => {
          incoming = req;
          req.on("data", (chunk) => {
            received += chunk.length;
            if (firstData) {
              req.pause();
              firstData();
              firstData = null;
            }
          });
          req.on("end", () => res.end(JSON.stringify({ text: "synthetic transcript" })));
          req.on("close", () => {
            closedBeforeEnd = !req.complete;
            requestClosed();
          });
          req.on("error", () => {});
        });
        t.after(() => {
          server.closeAllConnections();
          return new Promise((resolve) => server.close(resolve));
        });
        server.listen(0, "127.0.0.1");
        await once(server, "listening");
        let device = normalizeDeviceValues({ RequireSignIn: true });
        fakeThis.managedDevicePolicy.getSnapshot = () => device;
        fakeThis.effectivePolicyManager.getCurrent();
        fakeThis._enterpriseAudioScopeRevision = 0;
        fakeThis._enterpriseAudioBinding = {
          accountId: "account-a",
          workspaceId: "workspace-a",
          authGeneration: 1,
          generation: 1,
        };
        fakeThis.enterpriseIdentityManager.resolveProvider = async () => ({
          managed: true,
          provider: "openai-compatible",
          generation: 1,
          version: 1,
          identity: { accountId: "account-a", workspaceId: "workspace-a" },
          certificateBundles: [{ id: "test-ca", pem: cert }],
          config: {
            generation: 1,
            batch: {
              endpoint: `https://127.0.0.1:${server.address().port}/transcribe`,
              defaultDeployment: "speech",
              maxUploadBytes: 32 * 1024 * 1024,
              authentication: { type: "bearer", credentialSlot: "synthetic-key" },
            },
            network: { caBundleId: "test-ca", proxy: { mode: "direct" }, httpTimeoutMs: 10_000 },
          },
        });
        fakeThis.enterpriseAudioTransport.request = (url, init) => {
          requestSignal = init.signal;
          return transportRequest(url, init);
        };
        const audioBuffer = Buffer.alloc(16 * 1024 * 1024, 97);
        const pending = handlers.get("managed-transcribe")(event, {
          audioBuffer,
          fileName: "audio.wav",
          mimeType: "audio/wav",
          managed: {
            provider: "openai-compatible",
            context: {
              accountId: "account-a",
              workspaceId: "workspace-a",
              authGeneration: 1,
              generation: 1,
              provider: "openai-compatible",
              providerVersion: 1,
              inferenceScope: "transcription",
            },
          },
        });
        await started;
        const bytesBefore = received;
        if (change === "local-only") device = normalizeDeviceValues({ RequireSignIn: false });
        if (change === "provider-removed")
          device.policy.transcription.allowedEnterpriseProviders = [];
        if (change === "llm-only") device.policy.llm.allowedEnterpriseProviders = [];
        fakeThis.effectivePolicyManager.getCurrent();
        await new Promise((resolve) => setTimeout(resolve, 50));
        incoming.resume();
        const [result] = await Promise.all([pending, closed]);
        t.diagnostic(
          JSON.stringify({
            change,
            bytesBefore,
            received,
            aborted: requestSignal.aborted,
            closedBeforeEnd,
            result,
          })
        );
        const revoked = ["local-only", "provider-removed"].includes(change);
        assert.equal(requestSignal.aborted, revoked);
        assert.equal(closedBeforeEnd, revoked);
        if (revoked) {
          assert.ok(received < audioBuffer.length, "connection closes before the full upload");
          assert.equal(result.code, "DEVICE_POLICY_BLOCKED");
          assert.equal(result.text, undefined);
        } else {
          assert.ok(received > audioBuffer.length, "the complete multipart upload arrives");
          assert.deepEqual(result, { text: "synthetic transcript" });
        }
      });
    }
  }
);
