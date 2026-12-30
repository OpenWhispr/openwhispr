const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { createRoot } = require("react-dom/client");
const { createRendererServer, installHappyDom } = require("../lib/rendererTestHarness");
const en = require("../../src/locales/en/translation.json").settings.meeting.quietStop;

test("Stop after silence starts off, lists the durations and saves the pick", async (t) => {
  let root;
  t.after(async () => {
    if (root) await React.act(async () => root.unmount());
  });
  const happyWindow = await installHappyDom(t);
  const container = happyWindow.document.createElement("div");
  happyWindow.document.body.appendChild(container);
  const vite = await createRendererServer(t, {
    cachePrefix: "recording-quiet-stop-row-",
    mockModules: {
      "/TranscriptionModelPicker": `export default function TranscriptionModelPicker() { return null; }`,
      "/ui/select": `
        import React from "react";
        export const Select = ({ value, onValueChange, children }) =>
          React.createElement("select", { value, onChange: (e) => onValueChange(e.target.value) }, children);
        export const SelectTrigger = () => null;
        export const SelectValue = () => null;
        export const SelectContent = ({ children }) => React.createElement(React.Fragment, null, children);
        export const SelectItem = ({ value, children }) => React.createElement("option", { value }, children);
      `,
    },
  });
  const { RecordingQuietStopRow } = await vite.ssrLoadModule(
    "/components/settings/MeetingSettings.tsx"
  );
  const { useSettingsStore } = await vite.ssrLoadModule("/stores/settingsStore.ts");
  root = createRoot(container);
  await React.act(async () => root.render(React.createElement(RecordingQuietStopRow)));

  assert.ok(container.textContent.includes(en.title));
  const select = container.querySelector("select");
  assert.equal(select.value, "0");
  assert.deepEqual(
    [...select.querySelectorAll("option")].map((option) => option.textContent),
    [
      en.off,
      "1 minute",
      "2 minutes",
      "5 minutes",
      "10 minutes",
      "15 minutes",
      "30 minutes",
      "60 minutes",
    ]
  );

  await React.act(async () => {
    select.value = "5";
    select.dispatchEvent(new happyWindow.Event("change", { bubbles: true }));
  });
  assert.equal(useSettingsStore.getState().recordingQuietStopMinutes, 5);
  assert.equal(happyWindow.localStorage.getItem("recordingQuietStopMinutes"), "5");
});
