import { useSettingsStore } from "../stores/settingsStore";
import { subscribeAuthBoundary } from "../lib/authRequestContext";

export type CalendarProvider = "google" | "microsoft" | "apple";

/** cancelled: the user backed out on the consent screen. denied: macOS refused Calendar access. */
export type CalendarConnectResult =
  "connected" | "cancelled" | "denied" | "failed" | "microsoft_identity_conflict";

// access_denied means the user cancelled on the consent screen.
function oauthFailure(error?: string): CalendarConnectResult {
  if (error === "microsoft_identity_conflict") return error;
  return error?.includes("access_denied") || error === "oauth_cancelled" ? "cancelled" : "failed";
}

/** Runs a provider's sign-in or permission flow and records the account in settings. */
export async function connectCalendar(
  provider: CalendarProvider,
  signal?: AbortSignal,
  options?: { loginHint?: string }
): Promise<CalendarConnectResult> {
  const controller = new AbortController();
  const currentSignal = signal ? AbortSignal.any([signal, controller.signal]) : controller.signal;
  const unsubscribe = subscribeAuthBoundary(() => controller.abort());
  const requestId = crypto.randomUUID();
  const cancel = () => void window.electronAPI?.calendarCancelConnect?.(requestId);
  if (currentSignal.aborted) {
    unsubscribe();
    return "cancelled";
  }
  currentSignal.addEventListener("abort", cancel, { once: true });
  // A connect that finished is recorded even if it was cancelled meanwhile:
  // main saved the account by then.
  try {
    const store = useSettingsStore.getState();
    if (provider === "google") {
      const result = await window.electronAPI?.gcalStartOAuth?.(requestId);
      if (!result?.success || !result.email)
        return currentSignal.aborted ? "cancelled" : oauthFailure(result?.error);
      store.setGcalAccounts([
        ...useSettingsStore.getState().gcalAccounts.filter((a) => a.email !== result.email),
        { email: result.email },
      ]);
      return "connected";
    }
    if (provider === "microsoft") {
      const mcalOptions = options?.loginHint ? { loginHint: options.loginHint } : undefined;
      const result = mcalOptions
        ? await window.electronAPI?.mcalStartOAuth?.(requestId, mcalOptions)
        : await window.electronAPI?.mcalStartOAuth?.(requestId);
      if (!result?.success || !result.email)
        return currentSignal.aborted ? "cancelled" : oauthFailure(result?.error);
      const current = useSettingsStore.getState().mcalAccounts;
      const updated = {
        email: result.email,
        tenantId: result.tenantId,
        ...(result.needsReconnect ? { needsReconnect: true } : {}),
      };
      store.setMcalAccounts(
        current.some((a) => a.email === result.email)
          ? current.map((a) => (a.email === result.email ? updated : a))
          : [...current, updated]
      );
      return "connected";
    }
    const result = await window.electronAPI?.acalConnect?.(requestId);
    if (result?.success) {
      store.setAppleCalendarConnected(true);
      return "connected";
    }
    if (currentSignal.aborted || result?.reason === "cancelled") return "cancelled";
    // Only a real permission denial is one; a missing helper or a failed snapshot is not.
    return result?.reason === "denied" ? "denied" : "failed";
  } finally {
    unsubscribe();
    currentSignal.removeEventListener("abort", cancel);
  }
}
