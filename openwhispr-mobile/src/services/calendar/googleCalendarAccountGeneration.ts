// Bumped when Google Calendar state is wiped on account switch so an in-flight
// connect, token refresh, or sync for the previous account cannot write rows,
// Keychain tokens, or store state after the wipe.
let generation = 0;

export function getGoogleCalendarGeneration(): number {
  return generation;
}

export function bumpGoogleCalendarGeneration(): number {
  generation += 1;
  return generation;
}

export function isGoogleCalendarGenerationCurrent(startedAt: number): boolean {
  return startedAt === generation;
}
