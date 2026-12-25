import { listedDefaultWorkspaceId } from "../../lib/assistantNoteScope";
import { knownDefaultWorkspaceId } from "../../lib/workspaceSelection";

/**
 * The active workspace's Private: its own row when it has one. Without one, main makes it only when
 * the workspace is known not to be the default; otherwise main's unnamed Private is used, which,
 * while main's workspace scope lags, is the bound default or the pending row. A row is never made
 * for a workspace main can't yet tell is the default (D37): the bind would later merge the
 * pending row into it.
 */
export async function activePrivateSpaceId(
  activeWorkspaceId: string | null,
  scopeSpaceIds: ReadonlySet<number>,
  privateCreationAllowed?: boolean
): Promise<number | null> {
  const api = window.electronAPI;
  if (activeWorkspaceId == null) {
    const privateId = (await api.getPrivateSpaceId?.()) ?? null;
    return privateId != null && scopeSpaceIds.has(privateId) ? privateId : null;
  }
  const spaces = (await api.getSpaces?.()) ?? [];
  const knownDefault = knownDefaultWorkspaceId(listedDefaultWorkspaceId(), spaces);
  const notTheDefault =
    privateCreationAllowed ?? (knownDefault != null && knownDefault !== activeWorkspaceId);
  const own = spaces.find(
    (space) => space.kind === "private" && space.workspace_id === activeWorkspaceId
  );
  if (own) return scopeSpaceIds.has(own.id) || notTheDefault ? own.id : null;
  const privateId =
    (await (notTheDefault
      ? api.getPrivateSpaceId?.(activeWorkspaceId)
      : api.getPrivateSpaceId?.())) ?? null;
  return privateId != null && (notTheDefault || scopeSpaceIds.has(privateId)) ? privateId : null;
}
