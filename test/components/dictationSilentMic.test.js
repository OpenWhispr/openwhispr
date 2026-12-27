const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

test("silent input is announced only while the dictation pill is recording", async (t) => {
  installBrowserGlobals(t);
  const vite = await createRendererServer(t, { cachePrefix: "openwhispr-dictation-silent-mic-" });
  const { VoicePill } = await vite.ssrLoadModule("/components/dictation/VoicePill.tsx");
  const label = "No audio detected. Check your microphone.";
  const render = (state) =>
    renderToStaticMarkup(
      React.createElement(VoicePill, {
        variant: "floating",
        state,
        getAudioLevel: () => 0,
        silentMicWarning: true,
        silentMicWarningLabel: label,
      })
    );

  assert.match(render("recording"), /data-silent-mic-warning="true"/);
  assert.ok(render("recording").includes(label));
  assert.ok(!render("unavailable").includes(label));
  assert.ok(!render("idle").includes(label));
});
