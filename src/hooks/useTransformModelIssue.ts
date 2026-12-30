import { getTransformModelIssue } from "../components/toneStyle/dictationCleanup";
import { useManagedScopeResolution } from "../stores/enterpriseIdentityStore";
import { useSettingsStore } from "../stores/settingsStore";
import { usePolicySnapshot } from "./usePolicy";

/** getTransformModelIssue, kept current as settings, policy and the managed setup change. */
export function useTransformModelIssue(enabled = true): string | null {
  usePolicySnapshot();
  useManagedScopeResolution(
    "dictationCleanup",
    useSettingsStore((state) => state.enterpriseSetupMode)
  );
  return useSettingsStore(() => (enabled ? getTransformModelIssue() : null));
}
