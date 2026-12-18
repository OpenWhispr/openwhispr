import { getSettings, useSettingsStore } from "../stores/settingsStore";
import { agentNameDictionaryChanges } from "../helpers/agentNameDictionary";
import { DEFAULT_AGENT_NAME } from "../config/constants";

const AGENT_NAME_KEY = "agentName";

export const getAgentName = (): string => getSettings().agentName;

function syncAgentNameToDictionary(newName: string, oldName?: string): void {
  const { add, remove } = agentNameDictionaryChanges(
    getSettings().customDictionary,
    newName,
    oldName
  );
  if (add.length === 0 && remove.length === 0) return;
  useSettingsStore.getState().updateCustomDictionary({ add, remove });
}

export const setAgentName = (name: string): void => {
  const oldName = getAgentName();
  const trimmed = name.trim() || DEFAULT_AGENT_NAME;
  // A rejected storage write must not publish a name that wasn't saved.
  localStorage.setItem(AGENT_NAME_KEY, trimmed);
  useSettingsStore.setState({ agentName: trimmed });
  syncAgentNameToDictionary(trimmed, oldName);
};

export const ensureAgentNameInDictionary = (): void => {
  syncAgentNameToDictionary(getAgentName());
};

/** App-lifetime synchronization, not a saved-state mirror in every consumer. */
export function subscribeAgentNameChanges(): () => void {
  if (typeof window === "undefined" || typeof localStorage === "undefined") {
    return () => {};
  }
  // The renaming window already moved the name in the dictionary; others only mirror it.
  const refresh = () => {
    try {
      const name = localStorage.getItem(AGENT_NAME_KEY)?.trim() || DEFAULT_AGENT_NAME;
      if (name !== getAgentName()) useSettingsStore.setState({ agentName: name });
    } catch {
      // Storage reads can throw in restricted contexts; keep the current in-memory name.
    }
  };
  // A null key is localStorage.clear() (Reset app data), not a rename.
  const onStorage = (event: StorageEvent) => {
    try {
      if (event.storageArea === localStorage && event.key === AGENT_NAME_KEY) refresh();
    } catch {}
  };
  window.addEventListener("storage", onStorage);
  refresh();
  return () => window.removeEventListener("storage", onStorage);
}

export const useAgentName = () => ({
  agentName: useSettingsStore((s) => s.agentName),
  setAgentName,
});
