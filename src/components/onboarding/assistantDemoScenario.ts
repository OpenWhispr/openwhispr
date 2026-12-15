/** Picks the assistant demo's email and spoken suggestion from the active capabilities. */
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
