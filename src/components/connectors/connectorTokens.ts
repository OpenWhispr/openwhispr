/**
 * Connectors that connect with a token the user pastes in, rather than a
 * browser sign-in, and where the user makes one. Copy for each lives under
 * `connectors.<id>.token.*`.
 */
export const TOKEN_CONNECTORS: Readonly<Record<string, { createUrl: string }>> = {
  // A Slack app the user creates in their workspace; its User OAuth Token.
  slack: { createUrl: "https://api.slack.com/apps" },
  // Linear → Settings → Security & access → Personal API keys.
  linear: { createUrl: "https://linear.app/settings/account/security" },
};

export function connectsWithToken(connectorId: string): boolean {
  return Object.hasOwn(TOKEN_CONNECTORS, connectorId);
}
