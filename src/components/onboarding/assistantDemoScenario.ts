/**
 * Which story the assistant demo tells. With a connected calendar, the card is
 * a meeting invite so the assistant can check real availability; without one,
 * it switches to a non-scheduling project email so the demo never invents or
 * hardcodes times. Active screen context lets the assistant read the sender
 * and questions directly off the screen.
 */
export type AssistantDemoScenario = "calendarScreen" | "screen" | "calendar" | "general";

export type AssistantDemoEmailKey = "email" | "followupEmail";

export function resolveAssistantDemoEmailKey(calendarConnected: boolean): AssistantDemoEmailKey {
  return calendarConnected ? "email" : "followupEmail";
}

export function resolveAssistantDemoScenario({
  calendarConnected,
  screenContextActive,
}: {
  calendarConnected: boolean;
  screenContextActive: boolean;
}): AssistantDemoScenario {
  if (calendarConnected && screenContextActive) return "calendarScreen";
  if (screenContextActive) return "screen";
  if (calendarConnected) return "calendar";
  return "general";
}
