const EXPLICIT_UI_OVERRIDE_RE =
  /\b(?:click|double[- ]click|drag|hover|highlight|point\s+to|show\s+me\s+where|on\s+(?:my\s+)?screen|in\s+this\s+window|on\s+this\s+page)\b/i;

const CONNECTOR_ROUTE_PATTERNS = [
  {
    connectorId: "notes",
    alwaysAvailable: true,
    pattern:
      /\b(?:search|find|read|summarize|update|create|save)\s+(?:my\s+|an?\s+)?(?:openwhispr\s+)?notes?\b/i,
    reason:
      "OpenWhispr Notes tools handle note search and editing directly without GUI automation.",
  },
  {
    connectorId: "calendar",
    pattern:
      /\b(?:check|list|find|what(?:'s|\s+is)\s+on|upcoming)\s+(?:my\s+)?(?:calendar|schedule|meetings?|events?)\b/i,
    reason: "Connected calendar tools query schedule data directly without switching windows.",
  },
  {
    connectorId: "gmail",
    pattern: /\b(?:search|find|draft|send|reply\s+to)\s+(?:an?\s+|my\s+)?(?:gmail|emails?)\b/i,
    reason: "Connected Gmail integration handles email lookup and drafts via structured API.",
  },
  {
    connectorId: "slack",
    pattern: /\b(?:send|post|draft|search)\s+(?:a\s+)?slack\s+(?:message|dm|channel)\b/i,
    reason: "Connected Slack integration posts and searches messages directly.",
  },
  {
    connectorId: "linear",
    pattern:
      /\b(?:create|file|search|update|list)\s+(?:a\s+|my\s+)?linear\s+(?:issues?|tickets?)\b/i,
    reason: "Connected Linear integration manages issues directly via API.",
  },
  {
    connectorId: "github",
    pattern:
      /\b(?:create|open|list|search)\s+(?:a\s+|my\s+)?github\s+(?:issues?|pull\s+requests?|prs?)\b/i,
    reason: "Connected GitHub integration queries and creates issues/PRs directly via API.",
  },
  {
    connectorId: "salesforce",
    pattern: /\b(?:search|lookup|update|log)\s+(?:in\s+)?salesforce\b/i,
    reason: "Connected Salesforce integration reads and updates CRM records directly.",
  },
];

export function detectConnectorFirstRoute(
  goal,
  { connectedIds = [], calendarConnected = false, mode = "control" } = {}
) {
  if (typeof goal !== "string" || !goal.trim()) {
    return { preferConnector: false, connectorId: null, reason: "" };
  }
  if (mode === "guide" || EXPLICIT_UI_OVERRIDE_RE.test(goal)) {
    return { preferConnector: false, connectorId: null, reason: "" };
  }

  const readySet = new Set(
    Array.isArray(connectedIds) ? connectedIds.map((id) => String(id).toLowerCase()) : []
  );
  if (calendarConnected) {
    readySet.add("calendar");
  }

  for (const rule of CONNECTOR_ROUTE_PATTERNS) {
    if (!rule.alwaysAvailable && !readySet.has(rule.connectorId)) {
      continue;
    }
    if (rule.pattern.test(goal)) {
      return {
        preferConnector: true,
        connectorId: rule.connectorId,
        reason: rule.reason,
      };
    }
  }

  return { preferConnector: false, connectorId: null, reason: "" };
}
