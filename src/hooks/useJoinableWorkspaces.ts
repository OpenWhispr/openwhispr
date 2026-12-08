import { useCallback, useEffect, useMemo, useState } from "react";
import { WorkspacesService } from "../services/WorkspacesService";
import type { JoinableWorkspace } from "../types/electron";

const DISMISSED_KEY = "workspaces.joinPromptDismissed";

/**
 * Workspace ids this account has already said "not now" to, so the prompt
 * doesn't reappear on every launch. Keyed by user so switching accounts starts
 * clean, and stored per-workspace so a *new* invitation still prompts.
 */
function readDismissed(userId: string): Set<string> {
  try {
    const raw = localStorage.getItem(`${DISMISSED_KEY}.${userId}`);
    return new Set(raw ? (JSON.parse(raw) as string[]) : []);
  } catch {
    return new Set();
  }
}

function writeDismissed(userId: string, ids: Set<string>): void {
  localStorage.setItem(`${DISMISSED_KEY}.${userId}`, JSON.stringify([...ids]));
}

export interface UseJoinableWorkspacesOptions {
  /** Suppress automatic pop-up for domain matches when the user is already in a team workspace. */
  suppressDomainAutoPrompt?: boolean;
  /** Keep pending until workspace membership is known so auto-prompt decisions don't flash. */
  workspacesReady?: boolean;
  /** Workspaces the user already belongs to: a request approved since the list loaded drops out. */
  memberWorkspaceIds?: readonly string[];
}

const NO_IDS: readonly string[] = [];

export function useJoinableWorkspaces(
  userId: string | null,
  enabled: boolean,
  options: UseJoinableWorkspacesOptions = {}
) {
  const {
    suppressDomainAutoPrompt = false,
    workspacesReady = true,
    memberWorkspaceIds = NO_IDS,
  } = options;
  // Each list is tagged with the account it was read for, so another account's
  // entries never show while that account's own check is still answering.
  const [fetched, setFetched] = useState<{ userId: string; entries: JoinableWorkspace[] } | null>(
    null
  );
  const [dismissed, setDismissed] = useState<{ userId: string; ids: Set<string> } | null>(null);
  // Session-only close (e.g. after joining one invitation): hides the auto-prompt
  // without persisting untouched invitations as dismissed or clearing their badge.
  const [promptClosedForUserId, setPromptClosedForUserId] = useState<string | null>(null);
  // The account whose check has answered. Compared during render, so the check reads as pending
  // from the very render that enables it (no frame in which another prompt can open first).
  const [checkedUserId, setCheckedUserId] = useState<string | null>(null);
  const [reloadKey, setReloadKey] = useState(0);

  useEffect(() => {
    if (!enabled || !userId) {
      setFetched(null);
      setDismissed(null);
      setCheckedUserId(null);
      setPromptClosedForUserId(null);
      return;
    }
    let cancelled = false;
    let authUnvalidated = false;
    setDismissed({ userId, ids: readDismissed(userId) });
    // A failure here must stay silent: this is a proactive nudge, not
    // something the user asked for.
    WorkspacesService.listJoinable()
      .then((entries) => {
        if (!cancelled) setFetched({ userId, entries });
      })
      .catch((error: unknown) => {
        if (
          error &&
          typeof error === "object" &&
          "code" in error &&
          (error as { code?: unknown }).code === "AUTH_CONTEXT_UNVALIDATED"
        ) {
          authUnvalidated = true;
        }
      })
      .finally(() => {
        if (!cancelled && !authUnvalidated) setCheckedUserId(userId);
      });
    return () => {
      cancelled = true;
    };
  }, [enabled, userId, reloadKey]);

  const allJoinable = useMemo(() => {
    if (!enabled || !fetched || fetched.userId !== userId) return [];
    if (memberWorkspaceIds.length === 0) return fetched.entries;
    const memberIds = new Set(memberWorkspaceIds);
    return fetched.entries.filter((entry) => !memberIds.has(entry.workspace_id));
  }, [enabled, fetched, memberWorkspaceIds, userId]);

  const dismissedIds = useMemo(
    () => (dismissed && dismissed.userId === userId ? dismissed.ids : new Set<string>()),
    [dismissed, userId]
  );

  const promptJoinable = useMemo(() => {
    if (!workspacesReady || promptClosedForUserId === userId) return [];
    return allJoinable.filter((entry) => {
      if (dismissedIds.has(entry.workspace_id)) return false;
      if (suppressDomainAutoPrompt && entry.source === "domain") return false;
      return true;
    });
  }, [
    allJoinable,
    dismissedIds,
    promptClosedForUserId,
    suppressDomainAutoPrompt,
    userId,
    workspacesReady,
  ]);

  const dismiss = useCallback(() => {
    if (!userId) return;
    const nextDismissed = readDismissed(userId);
    for (const entry of promptJoinable) nextDismissed.add(entry.workspace_id);
    writeDismissed(userId, nextDismissed);
    setDismissed({ userId, ids: nextDismissed });
  }, [promptJoinable, userId]);

  const closePrompt = useCallback(() => {
    if (userId) setPromptClosedForUserId(userId);
  }, [userId]);

  const updateEntries = useCallback(
    (update: (entries: JoinableWorkspace[]) => JoinableWorkspace[]) => {
      setFetched((current) => current && { ...current, entries: update(current.entries) });
    },
    []
  );

  const markRequested = useCallback(
    (workspaceId: string) => {
      updateEntries((entries) =>
        entries.map((entry) =>
          entry.workspace_id === workspaceId ? { ...entry, request_state: "pending" } : entry
        )
      );
    },
    [updateEntries]
  );

  const removeEntry = useCallback(
    (workspaceId: string) => {
      updateEntries((entries) => entries.filter((entry) => entry.workspace_id !== workspaceId));
    },
    [updateEntries]
  );

  /** Reads the list again, keeping the current one on screen until the answer arrives. */
  const reload = useCallback(() => setReloadKey((key) => key + 1), []);

  // A workspace whose request is already pending is context, not a prompt —
  // re-opening the dialog just to show "Requested" would be nagging.
  const hasActionable = promptJoinable.some((entry) => entry.request_state === "none");
  // Entries the user turned down with "Not now" stay browsable but stop counting.
  const actionableCount = useMemo(
    () =>
      allJoinable.filter(
        (entry) => entry.request_state === "none" && !dismissedIds.has(entry.workspace_id)
      ).length,
    [allJoinable, dismissedIds]
  );

  return {
    joinable: hasActionable ? promptJoinable : [],
    allJoinable,
    actionableCount,
    pending: enabled && userId !== null && (checkedUserId !== userId || !workspacesReady),
    dismiss,
    closePrompt,
    markRequested,
    removeEntry,
    reload,
  };
}
