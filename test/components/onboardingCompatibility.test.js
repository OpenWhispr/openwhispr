const assert = require("node:assert/strict");
const test = require("node:test");
const React = require("react");
const { renderToStaticMarkup } = require("react-dom/server");
const { createRendererServer, installBrowserGlobals } = require("../lib/rendererTestHarness");

const noop = () => {};
const asyncNoop = async () => {};

async function createOnboardingRenderer(t, platform = "darwin") {
  installBrowserGlobals(t, {
    window: { electronAPI: { getPlatform: () => platform } },
  });
  return createRendererServer(t, {
    cachePrefix: "openwhispr-onboarding-compatibility-",
    noExternal: ["react-i18next"],
    mockModules: {
      "react-i18next": `
        export const initReactI18next = { type: "3rdParty", init() {} };
        export function useTranslation() {
          return { t(key) { return key; } };
        }
      `,
      "onboarding-hero-dither.webp": `export default "hero-light.webp";`,
      "onboarding-hero-dither-dark.webp": `export default "hero-dark.webp";`,
      "onboarding-bg-light.svg": `export default "background-light.svg";`,
      "onboarding-bg-dark.svg": `export default "background-dark.svg";`,
      "onboarding-permission-microphone.webp": `export default "microphone.webp";`,
      "onboarding-permission-accessibility.webp": `export default "accessibility.webp";`,
      "onboarding-permission-system-audio.webp": `export default "system-audio.webp";`,
      "/utils/platform": `
        export function getPlatform() { return "${platform}"; }
        export function getCachedPlatform() { return "${platform}"; }
      `,
      "/stores/settingsStore": `
        export function useSettingsStore() { return {}; }
        useSettingsStore.getState = () => ({});
      `,
      "/ui/ProviderIcon": `
        import React from "react";
        export function ProviderIcon() { return React.createElement("span"); }
      `,
    },
  });
}

function permissions(overrides = {}) {
  return {
    micPermissionGranted: false,
    accessibilityPermissionGranted: false,
    micPermissionError: null,
    accessibilityTroubleshooting: false,
    requestMicPermission: asyncNoop,
    requestAccessibilityPermission: asyncNoop,
    openMicPrivacySettings: asyncNoop,
    openSoundInputSettings: asyncNoop,
    setMicPermissionGranted: noop,
    setAccessibilityPermissionGranted: noop,
    ...overrides,
  };
}

// The action row carries mt-auto, so anything rendered after it rides down on
// that auto margin and lands under the buttons — below the fold on the compact
// frame. Contextual guidance has to precede it in the DOM, and so in tab order.
function assertGuidancePrecedesActions(markup, guidance) {
  assert.ok(
    markup.indexOf(guidance) < markup.indexOf("common.continue"),
    `${guidance} should render before the action row`
  );
}

const systemAudio = {
  granted: false,
  mode: "portal",
  supportsOnboardingGrant: false,
  request: async () => false,
};

const screenContext = {
  enabled: false,
  granted: false,
  needsRelaunch: false,
  request: async () => false,
};

test("Back can be shown and held inert, so the footer stays put while onboarding finishes", async (t) => {
  const vite = await createOnboardingRenderer(t);
  const { default: OnboardingShell } = await vite.ssrLoadModule(
    "/components/onboarding/OnboardingShell.tsx"
  );
  const back = (props) =>
    renderToStaticMarkup(
      React.createElement(
        OnboardingShell,
        { onBack: () => {}, ...props },
        React.createElement("div")
      )
    ).match(/<button[^>]*aria-label="common\.back"[^>]*>/)?.[0];

  assert.ok(back({}), "Back is shown");
  assert.doesNotMatch(back({}), /\sdisabled=""/);
  assert.match(back({ backDisabled: true }), /\sdisabled=""/);
});

test("a denied microphone exposes the macOS settings recovery", async (t) => {
  const vite = await createOnboardingRenderer(t);
  const { default: CompactPermissionsStep } = await vite.ssrLoadModule(
    "/components/onboarding/CompactPermissionsStep.tsx"
  );

  const markup = renderToStaticMarkup(
    React.createElement(CompactPermissionsStep, {
      permissions: permissions({ micPermissionError: "Microphone blocked by the OS" }),
      systemAudio,
      onContinue: noop,
    })
  );

  assert.match(markup, /Microphone blocked by the OS/);
  assert.match(markup, />hooks.permissions.warning.soundLabel<\/button>/);
  assertGuidancePrecedesActions(markup, "Microphone blocked by the OS");
});

test("permissions offers Back ahead of Continue and gates Continue on microphone access", async (t) => {
  const vite = await createOnboardingRenderer(t, "darwin");
  const { default: CompactPermissionsStep } = await vite.ssrLoadModule(
    "/components/onboarding/CompactPermissionsStep.tsx"
  );

  const render = (micPermissionGranted, onBack) =>
    renderToStaticMarkup(
      React.createElement(CompactPermissionsStep, {
        permissions: permissions({ micPermissionGranted }),
        systemAudio,
        screenContext,
        onBack,
        onContinue: noop,
      })
    );

  const blocked = render(false, noop);
  assert.doesNotMatch(blocked, /common\.logout/);
  assert.ok(
    blocked.indexOf("common.back") < blocked.indexOf("common.continue"),
    "Back sits ahead of Continue"
  );
  // Continue is part of the step now rather than an overlay above it, so it
  // follows the permission rows in the DOM, and so in tab order.
  assert.ok(
    blocked.indexOf("onboarding.permissions.microphoneTitle") < blocked.indexOf("common.continue"),
    "Continue should render after the permission rows"
  );
  assert.match(blocked, /<button[^>]*\bdisabled=""[^>]*>common\.continue<\/button>/);

  const ready = render(true, noop);
  assert.match(ready, /<button[^>]*>common\.continue<\/button>/);
  assert.doesNotMatch(ready, /\bdisabled=""[^>]*>common\.continue/);

  // With nothing to return to (a resumed session with no history), Back is gone.
  assert.doesNotMatch(render(true, undefined), /common\.back/);
});
test("macOS onboarding offers optional Screen Context setup", async (t) => {
  const vite = await createOnboardingRenderer(t, "darwin");
  const { default: CompactPermissionsStep } = await vite.ssrLoadModule(
    "/components/onboarding/CompactPermissionsStep.tsx"
  );

  const markup = renderToStaticMarkup(
    React.createElement(CompactPermissionsStep, {
      permissions: permissions(),
      systemAudio,
      screenContext,
      onContinue: noop,
    })
  );

  assert.match(markup, /dictationAgent\.screenContext\.title/);
  assert.match(markup, /data-icon="laptop"/);
  assert.doesNotMatch(markup, /onboarding\.permissions\.recommended/);
  assert.equal(
    markup.match(/onboarding\.permissions\.optional/g)?.length,
    2,
    "System Audio and Screen Context should be labelled Optional on macOS"
  );
  assert.doesNotMatch(markup, /dictationAgent\.screenContext\.relaunchHint/);
});

test("macOS onboarding shows the Screen Context relaunch guidance when needed", async (t) => {
  const vite = await createOnboardingRenderer(t, "darwin");
  const { default: CompactPermissionsStep } = await vite.ssrLoadModule(
    "/components/onboarding/CompactPermissionsStep.tsx"
  );

  const markup = renderToStaticMarkup(
    React.createElement(CompactPermissionsStep, {
      permissions: permissions(),
      systemAudio,
      screenContext: {
        ...screenContext,
        enabled: true,
        granted: true,
        needsRelaunch: true,
      },
      onContinue: noop,
    })
  );

  assert.match(markup, /dictationAgent\.screenContext\.relaunchHint/);
  assert.match(markup, />onboarding\.rehaul\.permissions\.enabled<\/button>/);
  assertGuidancePrecedesActions(markup, "dictationAgent.screenContext.relaunchHint");
});

test("macOS onboarding omits Screen Context when the flow does not offer it", async (t) => {
  const vite = await createOnboardingRenderer(t, "darwin");
  const { default: CompactPermissionsStep } = await vite.ssrLoadModule(
    "/components/onboarding/CompactPermissionsStep.tsx"
  );

  const markup = renderToStaticMarkup(
    React.createElement(CompactPermissionsStep, {
      permissions: permissions(),
      systemAudio,
      onContinue: noop,
    })
  );

  assert.doesNotMatch(markup, /dictationAgent\.screenContext\.title/);
});

test("provider setup stages mark dictation complete before Assistant", async (t) => {
  const vite = await createOnboardingRenderer(t);
  const { SetupStageStepper } = await vite.ssrLoadModule(
    "/components/onboarding/ProviderSetupStep.tsx"
  );

  const markup = renderToStaticMarkup(
    React.createElement(SetupStageStepper, { stepId: "byok-assistant" })
  );

  assert.match(markup, /data-icon="circle-check"/);
  assert.doesNotMatch(markup, /data-icon="audio-lines"/);
});

test("the Local card quotes the space its setup needs and offers no warning", async (t) => {
  installBrowserGlobals(t, {
    window: { electronAPI: { getPlatform: () => "darwin" } },
  });
  const vite = await createRendererServer(t, {
    cachePrefix: "openwhispr-onboarding-setup-choice-",
    noExternal: ["react-i18next"],
    resolveAlias: { "@": require("node:path").resolve(__dirname, "../../src") },
    mockModules: {
      "react-i18next": `
        export function useTranslation() {
          return { t(key, values) { return values ? key + JSON.stringify(values) : key; } };
        }
        export const initReactI18next = { type: "3rdParty", init() {} };
      `,
    },
  });
  const { default: SetupChoiceStep } = await vite.ssrLoadModule(
    "/components/onboarding/SetupChoiceStep.tsx"
  );
  const render = (props) =>
    renderToStaticMarkup(React.createElement(SetupChoiceStep, { onSelect: noop, ...props }));

  const markup = render({ localSpaceGb: 7, spokenLanguages: ["ar"] });
  assert.match(markup, /setupChoice\.local\.tradeoffs\.space\{&quot;minimumSpace&quot;:7\}/);
  assert.match(
    markup,
    /setupChoice\.local\.tradeoffs\.accuracyLanguage\{&quot;language&quot;:&quot;Arabic&quot;\}/
  );
  assert.match(markup, /setupChoice\.local\.tradeoffs\.assistant/);
  assert.match(markup, /setupChoice\.local\.features\.flagshipModels/);
  assert.doesNotMatch(markup, /warnings\.|features\.models/);
  // Bilingual English + non-English still highlights the non-English accuracy delta.
  assert.match(
    render({ spokenLanguages: ["en-US", "ar"] }),
    /setupChoice\.local\.tradeoffs\.accuracyLanguage\{&quot;language&quot;:&quot;Arabic&quot;\}/
  );
  // Multiple non-English languages, English-only, and unset/auto each resolve cleanly.
  assert.match(
    render({ spokenLanguages: ["ar", "fr"] }),
    /setupChoice\.local\.tradeoffs\.accuracyMultilingual/
  );
  assert.match(
    render({ spokenLanguages: ["en-US"] }),
    /setupChoice\.local\.tradeoffs\.accuracyEnglish/
  );
  assert.match(render({ spokenLanguages: [] }), /setupChoice\.local\.tradeoffs\.accuracyUnset/);
  assert.match(
    render({ spokenLanguages: ["auto"] }),
    /setupChoice\.local\.tradeoffs\.accuracyUnset/
  );
  // Until the plan and the space read land, the card keeps its 1 GB floor.
  assert.match(render({}), /\{&quot;minimumSpace&quot;:1\}/);
});
