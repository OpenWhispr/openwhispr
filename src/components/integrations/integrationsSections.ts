import type { ComponentType } from "react";
import { Calendar, Link2, SkillStack, Terminal } from "../icons";

export type IntegrationsSection = "connectors" | "skills" | "calendars" | "cli";

export const DEFAULT_INTEGRATIONS_SECTION: IntegrationsSection = "calendars";

export const INTEGRATIONS_SECTION_GROUPS: ReadonlyArray<{
  id: "assistant" | "meetings" | "developer";
  sections: readonly IntegrationsSection[];
}> = [
  { id: "meetings", sections: ["calendars"] },
  { id: "assistant", sections: ["connectors", "skills"] },
  { id: "developer", sections: ["cli"] },
];

export const INTEGRATIONS_SECTION_ICONS: Record<
  IntegrationsSection,
  ComponentType<{ size?: number; className?: string }>
> = {
  connectors: Link2,
  skills: SkillStack,
  calendars: Calendar,
  cli: Terminal,
};

export type SectionMeta = { kind: "count"; value: number };

export interface SectionMetaInput {
  connectors: { ready: number };
  connectedCalendars: number;
}

export function sectionMeta(
  section: IntegrationsSection,
  { connectors, connectedCalendars }: SectionMetaInput
): SectionMeta | null {
  switch (section) {
    case "connectors":
      return connectors.ready > 0 ? { kind: "count", value: connectors.ready } : null;
    case "calendars":
      return connectedCalendars > 0 ? { kind: "count", value: connectedCalendars } : null;
    case "skills":
      return null;
    case "cli":
      return null;
  }
}

export const INTEGRATIONS_SECTIONS: readonly IntegrationsSection[] =
  INTEGRATIONS_SECTION_GROUPS.flatMap((group) => group.sections);
