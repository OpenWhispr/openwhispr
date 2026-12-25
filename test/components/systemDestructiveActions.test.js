const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { mountSettingsPageOwner } = require("../lib/settingsPageOwnerHarness");

const prefix = "settingsPage.developer.removeModels.";

function buttonIn(node, text) {
  const button = [...node.querySelectorAll("button")].find(
    (entry) => entry.textContent.trim() === text
  );
  assert.ok(button, `Missing button ${text}: ${node.textContent}`);
  return button;
}

function seedSelections(store) {
  store.setState({
    cleanupMode: "local",
    cleanupModel: "surviving-local",
    dictationAgentMode: "local",
    dictationAgentModel: "deleted-local",
    noteFormattingMode: "local",
    noteFormattingModel: "not-downloaded",
    chatAgentMode: "providers",
    chatAgentModel: "remote-model",
  });
}

function selections(store) {
  const { cleanupModel, dictationAgentModel, noteFormattingModel, chatAgentModel } =
    store.getState();
  return { cleanupModel, dictationAgentModel, noteFormattingModel, chatAgentModel };
}

test("SettingsPage System protects recording models, reconciles partial wipes, and clears selections on full wipe", async (t) => {
  const { dom, container, render, store, navigation, SettingsPage } =
    await mountSettingsPageOwner(t);
  const api = dom.electronAPI;
  const deleteCalls = [];
  api.modelDeleteAll = async (options) => {
    deleteCalls.push(options);
    return { success: false, code: "MEETING_MODEL_IN_USE" };
  };
  api.modelGetAll = async () => [
    { id: "surviving-local", isDownloaded: true },
    { id: "not-downloaded", isDownloaded: false },
  ];
  seedSelections(store);
  await render(React.createElement(SettingsPage, { navigation }));

  const confirmRemoval = async () => {
    await React.act(async () => buttonIn(container, "settingsPage.developer.clearCache").click());
    const dialog = dom.document.querySelector('[role="dialog"][data-state="open"]');
    await React.act(async () => buttonIn(dialog, prefix + "confirmText").click());
  };

  // Active recording protects all selections and shows the recording-in-progress error.
  await confirmRemoval();
  assert.deepEqual(deleteCalls.at(-1), { includeSpeech: true });
  assert.deepEqual(selections(store), {
    cleanupModel: "surviving-local",
    dictationAgentModel: "deleted-local",
    noteFormattingModel: "not-downloaded",
    chatAgentModel: "remote-model",
  });
  const recordingAlert = dom.document.querySelector('[role="dialog"][data-state="open"]');
  assert.ok(recordingAlert.textContent.includes("transcription.deleteModel.recordingInProgress"));
  await React.act(async () => buttonIn(recordingAlert, "OK").click());

  // Partial failure reconciles remaining local models without clearing survivors.
  api.modelDeleteAll = async (options) => {
    deleteCalls.push(options);
    return { success: false };
  };
  await confirmRemoval();
  assert.deepEqual(selections(store), {
    cleanupModel: "surviving-local",
    dictationAgentModel: "",
    noteFormattingModel: "",
    chatAgentModel: "remote-model",
  });
  const failure = dom.document.querySelector('[role="dialog"][data-state="open"]');
  assert.ok(failure.textContent.includes(prefix + "failedTitle"));
  assert.equal(dom.document.body.textContent.includes(prefix + "successTitle"), false);
  await React.act(async () => buttonIn(failure, "OK").click());

  // Complete success clears all local selections.
  seedSelections(store);
  api.modelDeleteAll = async (options) => {
    deleteCalls.push(options);
    return { success: true };
  };
  await confirmRemoval();
  assert.deepEqual(selections(store), {
    cleanupModel: "",
    dictationAgentModel: "",
    noteFormattingModel: "",
    chatAgentModel: "remote-model",
  });
  const success = dom.document.querySelector('[role="dialog"][data-state="open"]');
  assert.ok(success.textContent.includes(prefix + "successTitle"));
});

test("named Settings requests dismiss the previous confirmation and preserve the open Settings window", async (t) => {
  const { dom, render, vite, observed } = await mountSettingsPageOwner(t, {
    extraMocks: { "/WorkspaceSwitcher": "export default () => null;" },
  });
  observed.authGeneration = 1;
  let hostId;
  let showSettings;
  dom.electronAPI.getSettingsDocumentId = async () => 1;
  dom.electronAPI.setSettingsHostReady = (id) => {
    hostId = id;
  };
  dom.electronAPI.onShowSettings = (listener) => {
    showSettings = listener;
    return () => {};
  };
  const { SettingsHost } = await vite.ssrLoadModule("/components/SettingsHost.tsx");
  await render(
    React.createElement(SettingsHost, null, (navigation) =>
      React.createElement(
        "button",
        { onClick: () => navigation.getState().openSettings("system") },
        "Settings"
      )
    )
  );

  const invoker = buttonIn(dom.document.body, "Settings");
  const settle = () => React.act(async () => new Promise((resolve) => setTimeout(resolve, 20)));
  await React.act(async () => {
    invoker.focus();
    invoker.click();
  });
  for (let attempt = 0; attempt < 50 && !dom.document.querySelector('[role="dialog"]'); attempt++)
    await settle();
  const settings = dom.document.querySelector('[role="dialog"]');
  const dialogs = () => [...dom.document.querySelectorAll('[role="dialog"][data-state="open"]')];
  let requestId = 0;
  const request = async (section) => {
    await React.act(async () => showSettings({ hostId, requestId: ++requestId, section }));
    await settle();
  };
  const confirmRemoval = async () => {
    const clear = buttonIn(settings, "settingsPage.developer.clearCache");
    await React.act(async () => {
      clear.focus();
      clear.click();
    });
    assert.equal(buttonIn(dialogs().at(-1), prefix + "confirmText").disabled, false);
  };
  await confirmRemoval();
  await request(undefined);
  assert.equal(dialogs().length, 2, "unnamed open keeps the current confirmation");
  for (const section of ["system", "hotkeys"]) {
    await request(section);
    assert.equal(dialogs().length, 1, "named open retires the previous confirmation");
    assert.equal(dialogs()[0], settings);
    assert.equal(settings.querySelector('[aria-current="page"]').dataset.sectionId, section);
    assert.ok(settings.contains(dom.document.activeElement), "focus remains in Settings");
    if (section === "system") await confirmRemoval();
  }
  await request("account");
  const deleteAccount = buttonIn(settings, "settingsPage.account.deleteAccount.button");
  await React.act(async () => {
    deleteAccount.focus();
    deleteAccount.click();
  });
  const deleteConfirmation = dialogs().at(-1);
  assert.equal(
    buttonIn(deleteConfirmation, "settingsPage.account.deleteAccount.confirmText").disabled,
    false
  );
  await request("system");
  assert.equal(dialogs().length, 1);
  assert.equal(settings.querySelector('[aria-current="page"]').dataset.sectionId, "system");
  await React.act(async () => buttonIn(settings, "common.close").click());
  await settle();
  assert.equal(
    dom.document.activeElement,
    invoker,
    "closing Settings returns focus to the original invoker"
  );
});
