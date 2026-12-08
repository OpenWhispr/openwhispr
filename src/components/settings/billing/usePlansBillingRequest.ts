import { useEffect } from "react";
import { useStore } from "zustand";
import { subscribeAuthBoundary } from "../../../lib/authRequestContext";
import type { PlansBillingRequest } from "../../../lib/settingsNav";
import type { SettingsNavigationStore } from "../../../stores/settingsNavigationStore";

const PERSONAL_BILLING: PlansBillingRequest = { kind: "personal" };

/**
 * Which plan Plans & Billing shows. It only ever follows a link or the picker, never the
 * active workspace. Switching back to Plans & Billing resets to Personal, and so does
 * account changes, so a view never outlives the visit or the account it was picked in.
 */
export function usePlansBillingRequest(
  navigation: SettingsNavigationStore
): [PlansBillingRequest, (request: PlansBillingRequest) => void] {
  const request = useStore(navigation, (state) => state.billingRequest);
  const setRequest = useStore(navigation, (state) => state.setBillingRequest);
  useEffect(() => subscribeAuthBoundary(() => setRequest(PERSONAL_BILLING)), [setRequest]);

  return [request, setRequest];
}
