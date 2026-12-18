const assert = require("node:assert/strict");
const test = require("node:test");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

const permissions = {
  micPermissionGranted: true,
  accessibilityPermissionGranted: false,
  accessibilityTroubleshooting: false,
  pasteToolsInfo: { platform: "darwin" },
  requestMicPermission() {},
  requestAccessibilityPermission() {},
};
const systemAudio = { granted: false, mode: "unsupported", supportsOnboardingGrant: false };

async function renderOn(t, osVersion) {
  installBrowserGlobals(t, {
    window: {
      electronAPI: { getPlatform: () => "darwin", getSystemInfo: () => ({ osVersion }) },
    },
  });
  const server = await createRendererServer(t, {
    cachePrefix: "permissions-section-app-control-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `export function useTranslation() { return { t: (key) => key }; }`,
    },
  });
  const { default: PermissionsSection } = await server.ssrLoadModule(
    "/components/ui/PermissionsSection.tsx"
  );
  return renderToStaticMarkup(
    React.createElement(PermissionsSection, { permissions, systemAudio })
  );
}

test("macOS 27.3 points auto-paste at System & App Protection Override", async (t) => {
  assert.match(await renderOn(t, "27.3"), /settingsPage.permissions.appControlHint/);
});

test("earlier macOS keeps the Accessibility card without the new hint", async (t) => {
  assert.doesNotMatch(await renderOn(t, "26.6.2"), /appControlHint/);
});
