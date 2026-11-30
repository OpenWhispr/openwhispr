import { useEffect } from "react";
import { useStore } from "zustand";
import { subscribeAuthBoundary } from "../../../lib/authRequestContext";
import type { PlansBillingRequest } from "../../../lib/settingsNav";
import type { SettingsNavigationStore } from "../../../stores/settingsNavigationStore";

/**
 * Which plan Plans & Billing shows. It only ever follows a link or the picker, never the
 * active workspace, and falls back to Personal whenever the page is entered again or the
 * account changes, so a view never outlives the visit or the account it was picked in.
 */
export function usePlansBillingRequest(
  navigation: SettingsNavigationStore
): [PlansBillingRequest, (request: PlansBillingRequest) => void] {
  const request = useStore(navigation, (state) => state.billingRequest);
  const setRequest = useStore(navigation, (state) => state.setBillingRequest);
  useEffect(() => subscribeAuthBoundary(() => setRequest({ kind: "personal" })), [setRequest]);

  return [request, setRequest];
}
