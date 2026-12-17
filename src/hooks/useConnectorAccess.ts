export interface ConnectorAccess {
  blockedByOrg: boolean;
  connectorsAllowed: boolean;
}

export function useConnectorAccess(): ConnectorAccess {
  return { blockedByOrg: false, connectorsAllowed: true };
}
