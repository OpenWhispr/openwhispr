const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const test = require("node:test");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

async function renderPreview(t, platform) {
  installBrowserGlobals(t, {
    window: { electronAPI: { getPlatform: () => platform } },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: `openwhispr-assistant-hotkey-preview-${platform}-`,
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `
        export function useTranslation() {
          return { t(key) { return key; } };
        }
      `,
      "/utils/platform": `
        export function getPlatform() { return "${platform}"; }
      `,
      "icons/apple-calendar.webp": `export default "apple-calendar.webp";`,
      "icons/apps/asana.svg": `export default "asana.svg";`,
      "icons/apps/attio.svg": `export default "attio.svg";`,
      "icons/apps/chatgpt.svg": `export default "chatgpt.svg";`,
      "icons/apps/claude.svg": `export default "claude.svg";`,
      "icons/apps/gmail.svg": `export default "gmail.svg";`,
      "icons/apps/hubspot.svg": `export default "hubspot.svg";`,
      "icons/apps/jira.svg": `export default "jira.svg";`,
      "icons/apps/linear.svg": `export default "linear.svg";`,
      "icons/apps/notion.svg": `export default "notion.svg";`,
      "icons/apps/slack.svg": `export default "slack.svg";`,
      "icons/apps/stripe.svg": `export default "stripe.svg";`,
      "icons/apps/zendesk.svg": `export default "zendesk.svg";`,
      "icons/github.svg": `export default "github.svg";`,
      "icons/google-calendar.svg": `export default "google-calendar.svg";`,
      "icons/microsoft-calendar.webp": `export default "microsoft-calendar.webp";`,
      "icons/providers/gemini.svg": `export default "gemini.svg";`,
      "icons/salesforce.svg": `export default "salesforce.svg";`,
    },
  });
  const { default: AssistantHotkeyPreview } = await vite.ssrLoadModule(
    "/components/onboarding/AssistantHotkeyPreview.tsx"
  );
  return renderToStaticMarkup(React.createElement(AssistantHotkeyPreview));
}

test("macOS assistant setup showcase renders 4 capability rows in order plus upcoming integrations strip", async (t) => {
  const markup = await renderPreview(t, "darwin");

  const sections = ["models", "screen", "context", "tools"];
  const indices = sections.map((section) =>
    markup.indexOf(`onboarding.rehaul.assistantHotkey.highlights.${section}.title`)
  );
  assert.ok(indices[0] >= 0);
  assert.deepEqual(
    indices,
    [...indices].sort((a, b) => a - b)
  );

  for (const section of sections) {
    assert.match(
      markup,
      new RegExp(`onboarding\\.rehaul\\.assistantHotkey\\.highlights\\.${section}\\.description`)
    );
  }
  assert.match(markup, /onboarding\.rehaul\.assistantHotkey\.comingSoon/);
  assert.doesNotMatch(markup, /integrations\.subtitle/);

  for (const icon of [
    "claude.svg",
    "chatgpt.svg",
    "gemini.svg",
    "gmail.svg",
    "slack.svg",
    "notion.svg",
    "google-calendar.svg",
    "microsoft-calendar.webp",
    "apple-calendar.webp",
    "linear.svg",
    "github.svg",
    "salesforce.svg",
    "hubspot.svg",
    "attio.svg",
    "stripe.svg",
    "jira.svg",
    "asana.svg",
    "zendesk.svg",
  ]) {
    assert.match(markup, new RegExp(`src="${icon.replace(".", "\\.")}"`), `missing ${icon}`);
  }
  assert.doesNotMatch(markup, /data-icon="file-text"/);
});

test("non-macOS assistant setup showcase swaps Apple Calendar for the Notes badge", async (t) => {
  const markup = await renderPreview(t, "win32");

  assert.match(markup, /src="google-calendar\.svg"/);
  assert.match(markup, /src="microsoft-calendar\.webp"/);
  assert.doesNotMatch(markup, /src="apple-calendar\.webp"/);
  assert.match(markup, /data-icon="file-text"/);
});

test("every locale defines all 4 assistant setup highlights and comingSoon label", () => {
  const localesDir = path.join(__dirname, "../../src/locales");

  for (const lang of fs.readdirSync(localesDir).sort()) {
    const file = path.join(localesDir, lang, "translation.json");
    if (!fs.existsSync(file)) continue;
    const json = JSON.parse(fs.readFileSync(file, "utf8"));
    const copy = json.onboarding?.rehaul?.assistantHotkey;
    assert.ok(copy?.description?.trim(), `${lang}: missing assistantHotkey.description`);
    assert.ok(copy?.comingSoon?.trim(), `${lang}: missing assistantHotkey.comingSoon`);
    assert.equal(copy?.integrations, undefined, `${lang}: stale integrations object left behind`);

    for (const section of ["models", "screen", "context", "tools"]) {
      assert.ok(
        copy?.highlights?.[section]?.title?.trim(),
        `${lang}: missing assistantHotkey.highlights.${section}.title`
      );
      assert.ok(
        copy?.highlights?.[section]?.description?.trim(),
        `${lang}: missing assistantHotkey.highlights.${section}.description`
      );
    }
  }
});
