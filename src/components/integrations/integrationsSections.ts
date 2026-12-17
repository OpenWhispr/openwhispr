import type { ComponentType } from "react";
import { ACCOUNTS_ENABLED } from "../../config/accounts";
import { Calendar, Key, Link2, Network, SkillStack, Terminal } from "../icons";

export type IntegrationsSection = "connectors" | "skills" | "calendars" | "api" | "mcp" | "cli";

export const DEFAULT_INTEGRATIONS_SECTION: IntegrationsSection = "calendars";

export const INTEGRATIONS_SECTION_GROUPS: ReadonlyArray<{
  id: "assistant" | "meetings" | "developer";
  sections: readonly IntegrationsSection[];
}> = [
  { id: "meetings", sections: ["calendars"] },
  { id: "assistant", sections: ["connectors", "skills"] },
  // The API and MCP server are OpenWhispr's, keyed to an OpenWhispr account; the
  // CLI also runs against this app locally.
  { id: "developer", sections: ACCOUNTS_ENABLED ? ["api", "mcp", "cli"] : ["cli"] },
];

export const INTEGRATIONS_SECTION_ICONS: Record<
  IntegrationsSection,
  ComponentType<{ size?: number; className?: string }>
> = {
  connectors: Link2,
  skills: SkillStack,
  calendars: Calendar,
  api: Key,
  mcp: Network,
  cli: Terminal,
};

export type SectionMeta =
  { kind: "count"; value: number } | { kind: "badge"; badge: "pro" | "free" };

export interface SectionMetaInput {
  isPaid: boolean;
  /** The organization restricts personal API access, so no plan would unlock it. */
  apiAccessRestricted: boolean;
  /** Connectors need no plan; only the org policy turns them off, as in the Connectors pane. */
  connectors: { blockedByOrg: boolean; ready: number };
  connectedCalendars: number;
}

/** The status shown beside a section in the nav: what's connected, or which plan it needs. */
export function sectionMeta(
  section: IntegrationsSection,
  { isPaid, apiAccessRestricted, connectors, connectedCalendars }: SectionMetaInput
): SectionMeta | null {
  switch (section) {
    case "connectors":
      // Turned off by the organization: no login can act.
      if (connectors.blockedByOrg) return null;
      return connectors.ready > 0 ? { kind: "count", value: connectors.ready } : null;
    case "calendars":
      return connectedCalendars > 0 ? { kind: "count", value: connectedCalendars } : null;
    case "skills":
      return null;
    case "api":
    case "mcp":
      return isPaid || apiAccessRestricted ? null : { kind: "badge", badge: "pro" };
    case "cli":
      // Local mode is free; saying so is the point of surfacing it to free plans.
      // Without OpenWhispr accounts there are no plans to compare it with.
      return isPaid || !ACCOUNTS_ENABLED ? null : { kind: "badge", badge: "free" };
  }
}

export const INTEGRATIONS_SECTIONS: readonly IntegrationsSection[] =
  INTEGRATIONS_SECTION_GROUPS.flatMap((group) => group.sections);
