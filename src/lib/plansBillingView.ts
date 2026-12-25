import type { PlansBillingRequest } from "./settingsNav";
import type { Workspace } from "../types/electron";

export type PlansBillingView =
  | { kind: "personal" }
  | { kind: "workspace"; workspace: Workspace }
  | { kind: "workspaceLoading"; workspaceId: string }
  | { kind: "workspaceUnavailable"; workspaceId: string };

export interface WorkspaceListState {
  loaded: boolean;
  error: boolean;
  workspaces: Workspace[];
}

export function resolveBillingView(
  request: PlansBillingRequest,
  list: WorkspaceListState
): PlansBillingView {
  if (request.kind === "personal") return { kind: "personal" };
  // A cached list counts even when the latest refresh failed.
  const workspace = list.workspaces.find((candidate) => candidate.id === request.workspaceId);
  if (workspace) return { kind: "workspace", workspace };
  if (!list.loaded) return { kind: "workspaceLoading", workspaceId: request.workspaceId };
  if (list.error) return { kind: "workspaceUnavailable", workspaceId: request.workspaceId };
  return { kind: "personal" };
}

/** Personal once a successful list shows the workspace is gone; otherwise the request unchanged. */
export function settleBillingRequest(
  request: PlansBillingRequest,
  list: WorkspaceListState
): PlansBillingRequest {
  // Returns the same object when nothing changes so effects can compare by reference.
  return resolveBillingView(request, list).kind === "personal" && request.kind === "workspace"
    ? { kind: "personal" }
    : request;
}

/**
 * One plan per workspace: Plan & Billing shows the active workspace (Settings' workspace), once
 * the list says the API sends `billing_model`. `null` keeps the Personal view and its picker, for
 * an older API or when no workspace is listed.
 */
export function workspacePlanView(
  loaded: boolean,
  workspace: Workspace | null
): Exclude<PlansBillingView, { kind: "personal" }> | null {
  if (!loaded) return { kind: "workspaceLoading", workspaceId: workspace?.id ?? "" };
  return workspace?.billing_model ? { kind: "workspace", workspace } : null;
}
