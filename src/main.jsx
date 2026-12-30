import "./models/registryBootstrap.js";
import React from "react";
import ReactDOM from "react-dom/client";
import { I18nextProvider } from "react-i18next";
import AppRouter from "./AppRouter.jsx";
import ErrorBoundary from "./components/ErrorBoundary.tsx";
import CleanupFailureToastListener from "./components/CleanupFailureToastListener.tsx";
import RetiredModelSwitchToastListener from "./components/RetiredModelSwitchToastListener.tsx";
import GpuPackMigrationToastListener from "./components/GpuPackMigrationToastListener.tsx";
import LocalDataWipeNoticeListener from "./components/LocalDataWipeNoticeListener.tsx";
import { I18nDirectionProvider } from "./components/I18nDirectionProvider.tsx";
import { ToastProvider } from "./components/ui/Toast.tsx";
import { SettingsProvider } from "./hooks/useSettings";
import { bindDocumentLanguage } from "./utils/i18nDocument";
import { isGuideOverlayWindow } from "./utils/windowContext.ts";

import i18n from "./i18n";
import { initializeUiLanguage } from "./locales/uiLanguageRuntime";
import { useSettingsStore } from "./stores/settingsStore";

import "./brandFonts";
import "./index.css";

const guideOverlayBoot = isGuideOverlayWindow();
if (guideOverlayBoot && typeof document !== "undefined") {
  document.documentElement.dataset.guideOverlayWindow = "true";
}

// Resolve the returning recorder alongside language setup so its first
// render never has to wait for a Suspense fallback to finish.
const recorder =
  !window.location.search && localStorage.getItem("onboardingCompleted") === "true"
    ? import("./App.jsx").then((module) => module.default).catch(() => undefined)
    : undefined;

bindDocumentLanguage(i18n, document.documentElement, import.meta.hot);

const syncUiLanguage = (uiLanguage) => useSettingsStore.setState({ uiLanguage });
i18n.on("languageChanged", syncUiLanguage);

void Promise.all([initializeUiLanguage(), recorder]).then(([, Recorder]) => {
  const root = ReactDOM.createRoot(document.getElementById("root"));
  root.render(
    <React.StrictMode>
      <ErrorBoundary>
        <I18nextProvider i18n={i18n}>
          <I18nDirectionProvider>
            {guideOverlayBoot ? (
              <AppRouter />
            ) : (
              <SettingsProvider>
                <ToastProvider>
                  <RetiredModelSwitchToastListener />
                  <CleanupFailureToastListener />
                  <GpuPackMigrationToastListener />
                  <LocalDataWipeNoticeListener />
                  <AppRouter Recorder={Recorder} />
                </ToastProvider>
              </SettingsProvider>
            )}
          </I18nDirectionProvider>
        </I18nextProvider>
      </ErrorBoundary>
    </React.StrictMode>
  );
});
