/** The local space, when the turn's scope holds it. */
export async function activePrivateSpaceId(
  scopeSpaceIds: ReadonlySet<number>
): Promise<number | null> {
  const privateId = (await window.electronAPI.getPrivateSpaceId?.()) ?? null;
  return privateId != null && scopeSpaceIds.has(privateId) ? privateId : null;
}
