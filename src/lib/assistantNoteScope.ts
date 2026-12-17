import logger from "../utils/logger";

/**
 * The spaces whose notes one assistant turn may read: search, its context and every note tool.
 * That is the local space; if it can't be read, nothing.
 */
export async function resolveAssistantScopeSpaceIds(): Promise<number[]> {
  try {
    const privateSpaceId = (await window.electronAPI?.getPrivateSpaceId?.()) ?? null;
    return privateSpaceId != null ? [privateSpaceId] : [];
  } catch (error) {
    logger.warn(
      "Failed to resolve the assistant's note scope",
      { error: (error as Error).message },
      "notes"
    );
    return [];
  }
}
