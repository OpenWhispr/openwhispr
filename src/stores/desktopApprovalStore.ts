import { create } from "zustand";
import type { DesktopPendingApproval } from "../types/desktopAgent";

export type DesktopApprovalUiState = "pending" | "confirming" | "approved" | "cancelled" | "failed";

export interface DesktopApprovalEntry extends DesktopPendingApproval {
  state: DesktopApprovalUiState;
  failureReason?: string | null;
}

interface DesktopApprovalStoreState {
  entries: Record<string, DesktopApprovalEntry>;
  activeApprovalId: string | null;
}

export const DESKTOP_APPROVAL_SETTLED_VISIBILITY_MS = 900;

const settleTimers = new Map<string, ReturnType<typeof setTimeout>>();

function clearSettleTimer(approvalId: string): void {
  const existing = settleTimers.get(approvalId);
  if (existing !== undefined) {
    clearTimeout(existing);
    settleTimers.delete(approvalId);
  }
}

function clearAllSettleTimers(): void {
  for (const timer of settleTimers.values()) {
    clearTimeout(timer);
  }
  settleTimers.clear();
}

function nextPendingApprovalId(
  entries: Record<string, DesktopApprovalEntry>,
  excludeId?: string
): string | null {
  let candidate: DesktopApprovalEntry | null = null;
  for (const entry of Object.values(entries)) {
    if (entry.approvalId === excludeId) continue;
    if (entry.state !== "pending" && entry.state !== "confirming") continue;
    if (!candidate || entry.createdAt < candidate.createdAt) {
      candidate = entry;
    }
  }
  return candidate ? candidate.approvalId : null;
}

export const useDesktopApprovalStore = create<DesktopApprovalStoreState>(() => ({
  entries: {},
  activeApprovalId: null,
}));

export function upsertDesktopApproval(approval: DesktopPendingApproval): void {
  if (!approval?.approvalId) return;
  clearSettleTimer(approval.approvalId);
  useDesktopApprovalStore.setState((prev) => {
    const activeEntry = prev.activeApprovalId ? prev.entries[prev.activeApprovalId] : null;
    const activeStillWaiting =
      activeEntry !== null &&
      activeEntry !== undefined &&
      activeEntry.approvalId !== approval.approvalId &&
      (activeEntry.state === "pending" || activeEntry.state === "confirming");
    if (!activeStillWaiting && prev.activeApprovalId) {
      clearSettleTimer(prev.activeApprovalId);
    }
    return {
      entries: {
        ...prev.entries,
        [approval.approvalId]: {
          ...approval,
          state: "pending",
          failureReason: null,
        },
      },
      activeApprovalId: activeStillWaiting ? prev.activeApprovalId : approval.approvalId,
    };
  });
}

export function dismissDesktopApproval(approvalId: string): void {
  if (!approvalId) return;
  clearSettleTimer(approvalId);
  useDesktopApprovalStore.setState((prev) => {
    if (prev.activeApprovalId !== approvalId) return prev;
    return {
      ...prev,
      activeApprovalId: nextPendingApprovalId(prev.entries, approvalId),
    };
  });
}

export function settleDesktopApproval(
  approvalId: string,
  status: "approved" | "cancelled" | "failed",
  reason?: string | null
): void {
  if (!approvalId) return;
  const normalizedReason = reason ?? null;
  const current = useDesktopApprovalStore.getState().entries[approvalId];
  if (!current) return;
  if (
    current.state === status &&
    (current.failureReason ?? null) === normalizedReason &&
    (status === "failed" || settleTimers.has(approvalId))
  ) {
    return;
  }

  clearSettleTimer(approvalId);
  useDesktopApprovalStore.setState((prev) => {
    const existing = prev.entries[approvalId];
    if (!existing) return prev;
    return {
      entries: {
        ...prev.entries,
        [approvalId]: {
          ...existing,
          state: status,
          failureReason: normalizedReason,
        },
      },
      activeApprovalId: prev.activeApprovalId ?? approvalId,
    };
  });

  if (status === "approved" || status === "cancelled") {
    const timer = setTimeout(() => {
      settleTimers.delete(approvalId);
      dismissDesktopApproval(approvalId);
    }, DESKTOP_APPROVAL_SETTLED_VISIBILITY_MS);
    (timer as { unref?: () => void }).unref?.();
    settleTimers.set(approvalId, timer);
  }
}

export function clearDesktopApprovals(): void {
  clearAllSettleTimers();
  useDesktopApprovalStore.setState({ entries: {}, activeApprovalId: null });
}

export async function confirmDesktopApproval(
  approvalId: string,
  isTrusted: boolean
): Promise<{ ok: boolean; reason?: string }> {
  if (!isTrusted) {
    return { ok: false, reason: "untrusted_gesture_rejected" };
  }
  const current = useDesktopApprovalStore.getState().entries[approvalId];
  if (!current || current.state !== "pending") {
    return { ok: false, reason: "approval_not_pending" };
  }

  useDesktopApprovalStore.setState((prev) => ({
    ...prev,
    entries: {
      ...prev.entries,
      [approvalId]: { ...current, state: "confirming", failureReason: null },
    },
  }));

  const api = window.electronAPI?.desktopAgent;
  if (!api?.confirmApproval) {
    settleDesktopApproval(approvalId, "failed", "bridge_unavailable");
    return { ok: false, reason: "bridge_unavailable" };
  }

  const res = await api.confirmApproval({ approvalId, isTrusted: true }).catch(() => ({
    ok: false,
    reason: "ipc_error",
  }));

  if (res.ok) {
    settleDesktopApproval(approvalId, "approved");
    return { ok: true };
  }

  // Transient anti-self-approval / dwell rejections leave the card pending for a real user click
  if (
    res.reason === "approval_dwell_too_short" ||
    res.reason === "synthetic_input_cooldown" ||
    res.reason === "untrusted_gesture_rejected"
  ) {
    useDesktopApprovalStore.setState((prev) => ({
      ...prev,
      entries: {
        ...prev.entries,
        [approvalId]: { ...current, state: "pending", failureReason: res.reason },
      },
    }));
    return { ok: false, reason: res.reason };
  }

  settleDesktopApproval(approvalId, "failed", res.reason || "execution_failed");
  return { ok: false, reason: res.reason };
}

export async function cancelDesktopApproval(approvalId: string): Promise<void> {
  settleDesktopApproval(approvalId, "cancelled");
  await window.electronAPI?.desktopAgent?.cancelApproval?.({ approvalId }).catch(() => null);
}
