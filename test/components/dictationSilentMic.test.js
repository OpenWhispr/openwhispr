const test = require("node:test");
const assert = require("node:assert/strict");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");
const { mountDialogFixture } = require("../lib/dialogMountFixture");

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

test("the compact mic warning tooltip wraps while ordinary tooltips stay single-line", async (t) => {
  const { dom, container, render, vite } = await mountDialogFixture(t);
  const { PillTooltip } = await vite.ssrLoadModule("/components/dictation/PillTooltip.tsx");
  const label = "Aucun son détecté. Vérifiez votre microphone.";
  const showTooltip = async (wrap) => {
    await render(
      React.createElement(
        PillTooltip,
        { content: label, wrap },
        React.createElement("button", null, "Mic")
      )
    );
    await React.act(async () => {
      container
        .querySelector("button")
        .dispatchEvent(new dom.MouseEvent("mouseover", { bubbles: true }));
    });
    return [...container.querySelectorAll("div")].find((node) => node.textContent === label);
  };

  assert.ok((await showTooltip(true)).classList.contains("whitespace-normal"));
  assert.ok((await showTooltip(false)).classList.contains("whitespace-nowrap"));
});

test("expanded transcript displays the microphone warning with its transcript content", async (t) => {
  const { container, render, vite } = await mountDialogFixture(t);
  const { LiveTranscriptPanel } = await vite.ssrLoadModule(
    "/components/dictation/LiveTranscriptPanel.tsx"
  );
  const label = "No audio detected. Check your microphone.";
  const showPanel = (micWarning) =>
    render(
      React.createElement(LiveTranscriptPanel, {
        phase: "live",
        text: "Transcript so far",
        measurementText: "Transcript so far",
        micWarning,
        contentVisible: true,
        controlsVisible: true,
        onCollapse: () => {},
      })
    );

  await showPanel(label);
  assert.ok(container.textContent.includes(label));
  assert.ok(container.textContent.includes("Transcript so far"));
  await showPanel(undefined);
  assert.ok(!container.textContent.includes(label));
});
