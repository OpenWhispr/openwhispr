export interface ShimmerTranscriptParts {
  settled: string;
  active: string;
}

/**
 * Keep the newest phrase visually active without making the completed body
 * flicker. A short trailing phrase closely tracks the final wrapped line at
 * the panel's responsive width while remaining deterministic for testing.
 */
export function splitTranscriptForShimmer(
  text: string,
  activeWordCount = 6,
  settledLength?: number | null
): ShimmerTranscriptParts {
  // When live local cleanup knows the exact boundary between polished prose
  // and still-speaking raw words, preserve trailing newlines (e.g. an active
  // "new paragraph" break) and shimmer only the unpolished tail so cleaned
  // sentences lock cleanly into primary ink without flickering.
  if (typeof settledLength === "number" && Number.isFinite(settledLength) && settledLength >= 0) {
    const trimmed = text.replace(/^[ \t\r\n]+|[ \t]+$/gu, "");
    if (!trimmed) return { settled: "", active: "" };
    const splitAt = Math.min(trimmed.length, Math.floor(settledLength));
    return {
      settled: trimmed.slice(0, splitAt),
      active: trimmed.slice(splitAt),
    };
  }

  const normalized = text.trim();
  if (!normalized) return { settled: "", active: "" };

  const wordLimit = Math.max(0, Math.floor(activeWordCount));
  if (wordLimit === 0) return { settled: normalized, active: "" };

  // Walk only the trailing phrase instead of splitting and rebuilding the
  // entire transcript on every realtime delta. Long sessions therefore keep
  // the same bounded presentation cost as short ones.
  let activeStart = normalized.length;
  let wordsFound = 0;
  while (activeStart > 0 && wordsFound < wordLimit) {
    while (activeStart > 0 && /\s/.test(normalized[activeStart - 1])) activeStart--;
    while (activeStart > 0 && !/\s/.test(normalized[activeStart - 1])) activeStart--;
    wordsFound++;
  }

  if (activeStart === 0) {
    return { settled: "", active: normalized };
  }

  return {
    settled: `${normalized.slice(0, activeStart).trimEnd()} `,
    active: normalized.slice(activeStart).trimStart(),
  };
}
