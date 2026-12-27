import { createContext, useContext } from "react";

export interface AutoLearnCorrectionsValue {
  autoLearnCorrections: boolean;
  setAutoLearnCorrections: (enabled: boolean) => void;
}

export const AutoLearnCorrectionsContext = createContext<AutoLearnCorrectionsValue | null>(null);

export function useOptionalAutoLearnCorrections(): AutoLearnCorrectionsValue | null {
  return useContext(AutoLearnCorrectionsContext);
}

export function useAutoLearnCorrections(): AutoLearnCorrectionsValue {
  const value = useContext(AutoLearnCorrectionsContext);
  if (!value) throw new Error("useAutoLearnCorrections must be used within SettingsProvider");
  return value;
}
