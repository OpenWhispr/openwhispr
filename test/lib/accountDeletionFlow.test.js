const test = require("node:test");
const assert = require("node:assert/strict");

const {
  executeAccountDeletion,
  reloadAfterAccountDeletion,
} = require("../../src/lib/accountDeletionFlow.ts");

const authGeneration = 4;
let state;

test.beforeEach((t) => {
  const previous = global.window;
  state = { token: "departing", generation: authGeneration };
  global.window = { electronAPI: { authGetTokenState: async () => state } };
  t.after(() => {
    global.window = previous;
  });
});

function operations(overrides = {}) {
  const calls = [];
  return {
    calls,
    dependencies: {
      deleteRemoteAccount: async () => calls.push("remote"),
      deleteLocalAccountData: async () => calls.push("local-account"),
      clearWorkspaceSessionState: async () => calls.push("workspace-session"),
      signOut: async (generation) => {
        assert.equal(generation, authGeneration);
        calls.push("sign-out");
        state = { token: null, generation: generation + 1 };
        return { success: true, authGeneration: state.generation };
      },
      eraseDeviceData: async (generation) => {
        assert.equal(generation, authGeneration + 1);
        calls.push("erase-device");
        state = { token: null, generation: generation + 1 };
        return { success: true, authGeneration: state.generation };
      },
      ...overrides,
    },
  };
}

test("a rejected server deletion leaves every local and auth boundary untouched", async () => {
  const { calls, dependencies } = operations({
    deleteRemoteAccount: async () => {
      calls.push("remote");
      throw new Error("server rejected deletion");
    },
  });

  await assert.rejects(
    executeAccountDeletion({ authGeneration, eraseDeviceData: true, dependencies }),
    /server rejected deletion/
  );
  assert.deepEqual(calls, ["remote"]);
});

test("default account deletion preserves device-wide data", async () => {
  const { calls, dependencies } = operations();

  const result = await executeAccountDeletion({
    authGeneration,
    eraseDeviceData: false,
    dependencies,
  });

  assert.deepEqual(calls, ["remote", "local-account", "workspace-session", "sign-out"]);
  assert.deepEqual(result.localCleanupFailures, []);
});

test("explicit device erasure runs only after account cleanup and sign-out", async () => {
  const { calls, dependencies } = operations();

  const result = await executeAccountDeletion({
    authGeneration,
    eraseDeviceData: true,
    dependencies,
  });

  assert.deepEqual(calls, [
    "remote",
    "local-account",
    "workspace-session",
    "sign-out",
    "erase-device",
  ]);
  assert.deepEqual(result.localCleanupFailures, []);
});

test("a local account cleanup failure cannot strand the deleted remote session", async () => {
  const { calls, dependencies } = operations({
    deleteLocalAccountData: async () => {
      calls.push("local-account");
      throw new Error("database busy");
    },
  });

  const result = await executeAccountDeletion({
    authGeneration,
    eraseDeviceData: false,
    dependencies,
  });

  assert.deepEqual(calls, ["remote", "local-account", "workspace-session", "sign-out"]);
  assert.deepEqual(result.localCleanupFailures, ["local-account-data"]);
});

test("a deleted account is never presented offline, even if sign-out never runs", async () => {
  const values = new Map([["openwhispr:accountProfile", "{}"]]);
  global.window.localStorage = {
    getItem: (key) => values.get(key) ?? null,
    setItem: (key, value) => values.set(key, value),
    removeItem: (key) => values.delete(key),
  };
  const profileKeptAfterServerDelete = [];
  const { dependencies } = operations({
    // The first local step after the server deleted the account.
    deleteLocalAccountData: async () => {
      profileKeptAfterServerDelete.push(values.has("openwhispr:accountProfile"));
    },
  });

  await executeAccountDeletion({ authGeneration, eraseDeviceData: false, dependencies });

  assert.deepEqual(profileKeptAfterServerDelete, [false]);
});

const steps = [
  "deleteRemoteAccount",
  "deleteLocalAccountData",
  "clearWorkspaceSessionState",
  "signOut",
];
for (const [index, step] of steps.entries()) {
  test(`a replacement sign-in during ${step} stops all later cleanup`, async () => {
    const { calls, dependencies } = operations();
    const perform = dependencies[step];
    dependencies[step] = async (generation) => {
      const result = await perform(generation);
      state = { token: "replacement", generation: state.generation + 1 };
      return result;
    };
    const result = await executeAccountDeletion({
      authGeneration,
      eraseDeviceData: true,
      dependencies,
    });
    assert.equal(result.signedOutGeneration, undefined);
    assert.ok(result.localCleanupFailures.length);
    assert.deepEqual(
      calls,
      ["remote", "local-account", "workspace-session", "sign-out"].slice(0, index + 1)
    );
  });
}

test("the delayed reload and relaunch belong only to the final signed-out generation", async () => {
  const calls = [];
  global.window.location = { reload: () => calls.push("reload") };
  global.window.electronAPI.relaunchApp = async (generation) => calls.push(generation);
  state = { token: null, generation: 6 };
  await reloadAfterAccountDeletion(6, false);
  await reloadAfterAccountDeletion(6, true);
  state = { token: "replacement", generation: 7 };
  await reloadAfterAccountDeletion(6, false);
  await reloadAfterAccountDeletion(6, true);
  assert.deepEqual(calls, ["reload", 6]);
});

test("a partial device erase still permits relaunch after the database closes", async () => {
  const { dependencies } = operations();
  const erase = dependencies.eraseDeviceData;
  dependencies.eraseDeviceData = async (generation) => ({
    ...(await erase(generation)),
    success: false,
  });
  const result = await executeAccountDeletion({
    authGeneration,
    eraseDeviceData: true,
    dependencies,
  });
  assert.deepEqual(result.localCleanupFailures, ["device-data"]);
  assert.equal(result.signedOutGeneration, state.generation);
});
