/**
 * The recording the phone's speech engine is decoding now. Native progress events carry no job,
 * and the engine decodes one recording at a time, so a meeting's card checks this before it takes
 * "Part 3 of 8" as its own. Kept apart from LocalSpeechModel so reading it loads no model code.
 */
let current: string | null = null;

export function speechJobUri(): string | null {
  return current;
}

export function setSpeechJobUri(uri: string | null): void {
  current = uri;
}
