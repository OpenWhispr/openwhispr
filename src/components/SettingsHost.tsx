import React, { Suspense, useEffect, useMemo, useState, type ReactNode } from "react";
import { useStore } from "zustand";
import {
  createSettingsNavigationStore,
  type SettingsNavigationStore,
} from "../stores/settingsNavigationStore";
import { usePolicyStore } from "../stores/policyStore";
import { isAgentAllowed } from "../stores/policyRules";
import { DialogDismissalsContext } from "./ui/useDismissGuard";
import { getCachedPlatform } from "../utils/platform";
import { UPGRADE_PROMPT_TARGET } from "../helpers/settingsTargets.js";

const SettingsModal = React.lazy(() => import("./SettingsModal"));
const platform = getCachedPlatform();
// open-settings-section names an Integrations section as "integrations.<section>".
const INTEGRATIONS_TARGET_PREFIX = "integrations.";

export function SettingsHost({
  children,
  initialSection,
}: {
  children: (navigation: SettingsNavigationStore) => ReactNode;
  initialSection?: string;
}) {
  const [dialogDismissals] = useState(() => new Set<() => void>());
  // React retains the instance; all navigation values/actions live in Zustand.
  const [navigation] = useState(() =>
    createSettingsNavigationStore(
      initialSection,
      () => isAgentAllowed(usePolicyStore.getState()),
      () => {
        for (const dismiss of [...dialogDismissals]) dismiss();
      }
    )
  );
  const showSettings = useStore(navigation, (state) => state.section !== null);
  const openSettings = useStore(navigation, (state) => state.openSettings);
  const setSettingsOpen = useStore(navigation, (state) => state.setSettingsOpen);

  useEffect(() => {
    const reconcile = navigation.getState().reconcilePolicy;
    const unsubscribe = usePolicyStore.subscribe(reconcile);
    reconcile();
    // Initial preferences were read during pure construction. Writes belong
    // after commit; subsequent navigation actions persist their own changes.
    navigation.getState().persistCurrentTab();
    return unsubscribe;
  }, [navigation]);

  // The store/action identity is stable. Host-only open/close updates must not
  // reconstruct ControlPanel/history, even though no Context distributes it.
  const content = useMemo(() => children(navigation), [children, navigation]);

  useEffect(() => {
    const handleKeyDown = (event: KeyboardEvent) => {
      const mod = platform === "darwin" ? event.metaKey : event.ctrlKey;
      if (mod && event.key === ",") {
        event.preventDefault();
        openSettings();
      }
    };
    window.addEventListener("keydown", handleKeyDown);
    return () => window.removeEventListener("keydown", handleKeyDown);
  }, [openSettings]);

  useEffect(() => {
    const hostId = crypto.randomUUID();
    let disposed = false;
    let documentId: number | null = null;
    let lastRequestId: number | null = null;
    const dispose = window.electronAPI?.onShowSettings?.((request) => {
      if (
        disposed ||
        request?.hostId !== hostId ||
        !Number.isSafeInteger(request.requestId) ||
        request.requestId === lastRequestId
      )
        return;
      if (request.section !== undefined && typeof request.section !== "string") return;
      lastRequestId = request.requestId;
      if (request.section === UPGRADE_PROMPT_TARGET) {
        // The limit dialog is the control panel's, shown over the view, not in Settings.
        const { openUpgradePrompt, setSettingsOpen } = navigation.getState();
        openUpgradePrompt?.();
        setSettingsOpen(false);
      } else if (
        // Dictionary, Snippets, and Rewrites are standalone sidebar views;
        // "toneStyle" stays in Settings (and also has its own sidebar nav item).
        request.section === "dictionary" ||
        request.section === "snippets" ||
        request.section === "transforms"
      ) {
        const { openVocabulary, setSettingsOpen } = navigation.getState();
        openVocabulary?.(request.section);
        setSettingsOpen(false);
      } else if (request.section?.startsWith(INTEGRATIONS_TARGET_PREFIX)) {
        // Integrations is a view, not a Settings section.
        const { openIntegrations, setSettingsOpen } = navigation.getState();
        openIntegrations?.(request.section.slice(INTEGRATIONS_TARGET_PREFIX.length));
        setSettingsOpen(false);
      } else {
        openSettings(request.section);
      }
      window.electronAPI?.acknowledgeSettingsOpen?.(hostId, request.requestId);
    });
    // This host exists only after AppRouter's auth/policy/onboarding gates and
    // the normal panel's Suspense commit. Subscribe before announcing readiness.
    void window.electronAPI
      ?.getSettingsDocumentId?.()
      .then((id) => {
        if (disposed || id === null || !Number.isSafeInteger(id)) return;
        documentId = id;
        window.electronAPI?.setSettingsHostReady?.(hostId, true, id);
      })
      .catch(() => {});
    return () => {
      disposed = true;
      if (documentId !== null)
        window.electronAPI?.setSettingsHostReady?.(hostId, false, documentId);
      dispose?.();
    };
  }, [navigation, openSettings]);

  return (
    <>
      {content}
      {showSettings && (
        <Suspense fallback={null}>
          <DialogDismissalsContext.Provider value={dialogDismissals}>
            <SettingsModal navigation={navigation} onOpenChange={setSettingsOpen} />
          </DialogDismissalsContext.Provider>
        </Suspense>
      )}
    </>
  );
}
