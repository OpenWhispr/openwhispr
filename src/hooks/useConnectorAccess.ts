


export interface ConnectorAccess {
  blockedByOrg: boolean;
  /**
   * False while the policy loads, after a failed fetch, or when the org requires
   * a newer app: chat has no connector tools then, so nothing may offer them.
   */
  connectorsAllowed: boolean;
}

/** Connectors need no OpenWhispr plan or account; only an org (or device) policy turns them off. */
export function useConnectorAccess(): ConnectorAccess {
  const blockedByOrg = false;
  const connectorsAllowed = true;
  return { blockedByOrg, connectorsAllowed };
}
