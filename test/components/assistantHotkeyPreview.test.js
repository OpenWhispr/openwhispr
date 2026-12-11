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
      "icons/apple-calendar.svg": `export default "apple-calendar.svg";`,
      "icons/apps/chatgpt.svg": `export default "chatgpt.svg";`,
      "icons/apps/claude.svg": `export default "claude.svg";`,
      "icons/apps/gmail.svg": `export default "gmail.svg";`,
      "icons/apps/notion.svg": `export default "notion.svg";`,
      "icons/apps/slack.svg": `export default "slack.svg";`,
      "icons/google-calendar.svg": `export default "google-calendar.svg";`,
      "icons/microsoft-calendar.svg": `export default "microsoft-calendar.svg";`,
      "icons/providers/gemini.svg": `export default "gemini.svg";`,
    },
  });
  const { default: AssistantHotkeyPreview } = await vite.ssrLoadModule(
    "/components/onboarding/AssistantHotkeyPreview.tsx"
  );
  return renderToStaticMarkup(React.createElement(AssistantHotkeyPreview));
}

test("macOS assistant setup showcase renders drafts, calendar/notes, deeper models, and calendar SVGs", async (t) => {
  const markup = await renderPreview(t, "darwin");

  for (const section of ["drafts", "context", "models"]) {
    assert.match(
      markup,
      new RegExp(`onboarding\\.rehaul\\.assistantHotkey\\.highlights\\.${section}\\.title`)
    );
    assert.match(
      markup,
      new RegExp(`onboarding\\.rehaul\\.assistantHotkey\\.highlights\\.${section}\\.description`)
    );
  }

  for (const icon of [
    "gmail.svg",
    "slack.svg",
    "notion.svg",
    "google-calendar.svg",
    "microsoft-calendar.svg",
    "apple-calendar.svg",
    "claude.svg",
    "chatgpt.svg",
    "gemini.svg",
  ]) {
    assert.match(markup, new RegExp(`src="${icon.replace(".", "\\.")}"`), `missing ${icon}`);
  }
  assert.doesNotMatch(markup, /data-icon="file-text"/);
});

test("non-macOS assistant setup showcase swaps Apple Calendar for the Notes badge", async (t) => {
  const markup = await renderPreview(t, "win32");

  assert.match(markup, /src="google-calendar\.svg"/);
  assert.match(markup, /src="microsoft-calendar\.svg"/);
  assert.doesNotMatch(markup, /src="apple-calendar\.svg"/);
  assert.match(markup, /data-icon="file-text"/);
});

test("every locale defines the assistant setup value-prop highlights", () => {
  const localesDir = path.join(__dirname, "../../src/locales");

  for (const lang of fs.readdirSync(localesDir).sort()) {
    const file = path.join(localesDir, lang, "translation.json");
    if (!fs.existsSync(file)) continue;
    const json = JSON.parse(fs.readFileSync(file, "utf8"));
    const copy = json.onboarding?.rehaul?.assistantHotkey;
    assert.ok(copy?.description?.trim(), `${lang}: missing assistantHotkey.description`);

    for (const section of ["drafts", "context", "models"]) {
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
