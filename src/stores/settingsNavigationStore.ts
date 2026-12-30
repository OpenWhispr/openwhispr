import { createStore } from "zustand/vanilla";
import type { VocabularyView } from "../components/controlPanelNav";
import {
  LEGACY_SUB_TAB,
  SECTION_ALIASES,
  parsePlansBillingTarget,
  type PlansBillingRequest,
  type SettingsSectionType,
} from "../lib/settingsNav";

export type { SettingsSectionType };
export const SPEECH_TABS = ["dictation", "noteRecording", "upload"] as const;
export type SpeechTab = (typeof SPEECH_TABS)[number];
export const LLM_TABS = [
  "dictationCleanup",
  "dictationAgent",
  "dictationTranslation",
  "noteFormatting",
  "chatIntelligence",
] as const;
export type LlmTab = (typeof LLM_TABS)[number];
export const AGENT_LLM_TABS = new Set<LlmTab>(["dictationAgent", "chatIntelligence"]);

// Record guarantees compile-time exhaustiveness whenever SettingsSectionType grows.
const SECTION_SET: Record<SettingsSectionType, true> = {
  account: true,
  general: true,
  toneStyle: true,
  hotkeys: true,
  plansBilling: true,
  workspaceGeneral: true,
  workspacePeople: true,
  workspaceTeamspaces: true,
  workspaceDeveloper: true,
  speechToText: true,
  llms: true,
  privacyData: true,
  system: true,
  help: true,
};
const SECTIONS = new Set<string>(Object.keys(SECTION_SET));
// Legacy aliases remain requests, not saved section preferences.
const ALIASES = SECTION_ALIASES;
const ALIAS_TABS = LEGACY_SUB_TAB;
const LLM_KEY = "settings.llmsTab";
const SPEECH_KEY = "settings.speechToTextTab";
const PERSONAL_BILLING: PlansBillingRequest = { kind: "personal" };

function readTab(key: string): unknown {
  try {
    return JSON.parse(localStorage.getItem(key) ?? "null");
  } catch {
    return null;
  }
}
function persistTab(key: string, tab: string): boolean {
  try {
    const value = JSON.stringify(tab);
    if (localStorage.getItem(key) !== value) localStorage.setItem(key, value);
    return true;
  } catch (error) {
    console.error(`Error setting localStorage key "${key}":`, error);
    return false;
  }
}
function speechTab(value: unknown): SpeechTab {
  return SPEECH_TABS.includes(value as SpeechTab) ? (value as SpeechTab) : "dictation";
}
function llmTab(value: unknown, agentAllowed: boolean): LlmTab {
  return LLM_TABS.includes(value as LlmTab) &&
    (agentAllowed || !AGENT_LLM_TABS.has(value as LlmTab))
    ? (value as LlmTab)
    : "dictationCleanup";
}

interface NavigationState {
  section: SettingsSectionType | null;
  requestedSubTab: string | null;
  speechTab: SpeechTab | null;
  llmTab: LlmTab | null;
  billingRequest: PlansBillingRequest;
  setBillingRequest: (request: PlansBillingRequest) => void;
  gpuBannerDismissed: boolean;
  dismissGpuBanner: () => void;
  openSettings: (section?: string, subTab?: string) => void;
  setSettingsOpen: (open: boolean) => void;
  selectSpeechTab: (tab: string) => void;
  selectLlmTab: (tab: string) => void;
  reconcilePolicy: () => void;
  persistCurrentTab: () => void;
  // Views the control panel owns, registered by it while mounted.
  openTeamspace: ((localSpaceId: number) => void) | null;
  openIntegrations: ((section: string) => void) | null;
  openVocabulary: ((view: VocabularyView) => void) | null;
  openUpgradePrompt: (() => void) | null;
  openExploreGuide: (() => void) | null;
}

// A private instance belongs to one host. Construction reads but never writes
// preferences, so a StrictMode initializer may safely allocate it twice.
export function createSettingsNavigationStore(
  initialSection?: string,
  readAgentAllowed: () => boolean = () => true,
  onNamedNavigation?: () => void
) {
  const resolve = (request: string): SettingsSectionType =>
    ALIASES[request] ?? (SECTIONS.has(request) ? (request as SettingsSectionType) : "account");
  const initial: Pick<
    NavigationState,
    "section" | "requestedSubTab" | "speechTab" | "llmTab" | "billingRequest"
  > = {
    section: null,
    requestedSubTab: null,
    speechTab: null,
    llmTab: null,
    billingRequest: PERSONAL_BILLING,
  };
  const prepare = (
    current: typeof initial,
    request: string,
    explicitSubTab?: string
  ): typeof initial => {
    const billingTarget = parsePlansBillingTarget(request);
    const section = billingTarget ? "plansBilling" : resolve(request);
    const requestedSub = explicitSubTab ?? ALIAS_TABS[request] ?? null;
    const nextSpeechTab =
      section === "speechToText"
        ? speechTab(requestedSub ?? current.speechTab ?? readTab(SPEECH_KEY))
        : current.speechTab;
    const nextLlmTab =
      section === "llms"
        ? llmTab(requestedSub ?? current.llmTab ?? readTab(LLM_KEY), readAgentAllowed())
        : current.llmTab;
    return {
      section,
      requestedSubTab:
        section === "speechToText" && requestedSub
          ? nextSpeechTab
          : section === "llms" && requestedSub
            ? nextLlmTab
            : requestedSub,
      billingRequest: billingTarget ?? PERSONAL_BILLING,
      speechTab: nextSpeechTab,
      llmTab: nextLlmTab,
    };
  };
  const state = initialSection ? prepare(initial, initialSection) : initial;
  return createStore<NavigationState>()((set, get) => ({
    ...state,
    setBillingRequest: (billingRequest) => set({ billingRequest }),
    openTeamspace: null,
    openIntegrations: null,
    openVocabulary: null,
    openUpgradePrompt: null,
    openExploreGuide: null,
    gpuBannerDismissed: (() => {
      try {
        return localStorage.getItem("gpuBannerDismissedUnified") === "true";
      } catch {
        return false;
      }
    })(),
    dismissGpuBanner: () => {
      set({ gpuBannerDismissed: true });
      try {
        localStorage.setItem("gpuBannerDismissedUnified", "true");
      } catch (error) {
        console.error('Error setting localStorage key "gpuBannerDismissedUnified":', error);
      }
    },
    openSettings: (request, subTab) => {
      const current = get();
      if (!request && current.section !== null) return;
      if (request) onNamedNavigation?.();
      set(prepare(current, request || "account", subTab));
      get().persistCurrentTab();
    },
    setSettingsOpen: (open) => {
      if (open) get().openSettings();
      else set(initial);
    },
    selectSpeechTab: (requested) => {
      if (get().section === null) return;
      const next = speechTab(requested);
      if (persistTab(SPEECH_KEY, next)) set({ speechTab: next });
    },
    selectLlmTab: (requested) => {
      if (get().section === null) return;
      const next = llmTab(requested, readAgentAllowed());
      if (persistTab(LLM_KEY, next)) set({ llmTab: next });
    },
    reconcilePolicy: () => {
      const current = get().llmTab;
      if (current && !readAgentAllowed() && AGENT_LLM_TABS.has(current)) {
        set({
          llmTab: "dictationCleanup",
          requestedSubTab:
            get().requestedSubTab && AGENT_LLM_TABS.has(get().requestedSubTab as LlmTab)
              ? "dictationCleanup"
              : get().requestedSubTab,
        });
        persistTab(LLM_KEY, "dictationCleanup");
      }
    },
    persistCurrentTab: () => {
      const current = get();
      if (current.section === "speechToText" && current.speechTab)
        persistTab(SPEECH_KEY, current.speechTab);
      if (current.section === "llms" && current.llmTab) persistTab(LLM_KEY, current.llmTab);
    },
  }));
}
export type SettingsNavigationStore = ReturnType<typeof createSettingsNavigationStore>;
