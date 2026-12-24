const assert = require("node:assert/strict");
const test = require("node:test");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { mountSettingsPageOwner } = require("../lib/settingsPageOwnerHarness");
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

async function renderOn(t, osVersion, overrides = {}) {
  installBrowserGlobals(t, {
    window: {
      electronAPI: { getPlatform: () => "darwin", getSystemInfo: () => ({ osVersion }) },
    },
  });
  const server = await createRendererServer(t, {
    cachePrefix: "permissions-section-app-control-",
  });
  const { default: i18n } = await server.ssrLoadModule("/i18n.ts");
  await i18n.changeLanguage("en");
  const { default: PermissionsSection } = await server.ssrLoadModule(
    "/components/ui/PermissionsSection.tsx"
  );
  return renderToStaticMarkup(
    React.createElement(PermissionsSection, {
      permissions: { ...permissions, ...overrides },
      systemAudio,
    })
  );
}

test("post-migration troubleshooting follows the macOS permission picker", async (t) => {
  const troubleshooting = { accessibilityTroubleshooting: true };
  const current = await renderOn(t, "27.3", troubleshooting);
  assert.match(current, /Auto-paste/);
  assert.match(
    current,
    /Click Grant Access first.*System &amp; App Protection Override.*Recently Requested/
  );
  assert.match(current, /With auto-paste on.*⌘V/);
  assert.doesNotMatch(current, /Accessibility/);

  const legacy = await renderOn(t, "27.2.1", troubleshooting);
  assert.match(legacy, /Accessibility/);
  assert.match(legacy, /Applications folder/);
  assert.doesNotMatch(legacy, /System &amp; App Protection Override/);
});

test("post-migration hides the grant action and instructions once granted", async (t) => {
  const granted = await renderOn(t, "27.3", { accessibilityPermissionGranted: true });
  assert.match(granted, /Auto-paste/);
  assert.doesNotMatch(granted, /Recently Requested|Grant Access/);
});

async function mountPrivacy(t, osVersion) {
  let granted = false;
  const openSettings = t.mock.fn(async () => ({ success: true }));
  const { dom, container, render, SettingsPage, navigation } = await mountSettingsPageOwner(t, {
    section: "privacyData",
    permissionsApi: {
      getPlatform: () => "darwin",
      getSystemInfo: () => ({ osVersion }),
      checkMicrophoneAccess: async () => ({ granted: true }),
      checkAccessibilityPermission: async () => granted,
      openAccessibilitySettings: openSettings,
    },
  });
  await render(React.createElement(SettingsPage, { navigation }));
  const click = (label) =>
    React.act(async () => {
      const button = [...container.querySelectorAll("button")].find((b) => b.textContent === label);
      assert.ok(button, label);
      button.click();
    });
  const returnFromSettings = (value) =>
    React.act(async () => {
      granted = value;
      dom.dispatchEvent(new dom.Event("focus"));
    });
  return { container, openSettings, click, returnFromSettings };
}

test("Settings requests, manages and rechecks app control after a grant or revocation", async (t) => {
  const { container, openSettings, click, returnFromSettings } = await mountPrivacy(t, "27.3");
  assert.match(container.textContent, /appControlHint/);
  assert.doesNotMatch(container.textContent, /resetAccessibility|accessibilityTitle/);
  assert.equal(openSettings.mock.callCount(), 0);
  await click("settingsPage.permissions.grantAccess");
  assert.equal(openSettings.mock.callCount(), 1);
  await returnFromSettings(true);
  assert.doesNotMatch(container.textContent, /appControlHint|permissions.grantAccess/);
  assert.match(container.textContent, /appControlReview/);
  await click("onboarding.permissions.openSystemSettings");
  assert.equal(openSettings.mock.callCount(), 2);
  await returnFromSettings(false);
  assert.match(container.textContent, /appControlHint/);
  assert.match(container.textContent, /permissions.grantAccess/);
});

test("Settings keeps the Accessibility card and troubleshooting on older macOS", async (t) => {
  const { container } = await mountPrivacy(t, "27.2.1");
  assert.match(container.textContent, /accessibilityTitle/);
  assert.match(container.textContent, /resetAccessibility.label/);
  assert.doesNotMatch(container.textContent, /appControl/);
});
