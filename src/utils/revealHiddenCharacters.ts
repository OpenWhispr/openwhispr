// Format and control characters render as nothing, or reorder the text around them (bidi
// overrides and isolates), so text a card shows for approval could hide part of itself. Each
// one is shown by its code point instead; tabs, line breaks and the joiners emoji and some
// scripts need stay as they are.
const HIDDEN_CHARACTERS = /(?![\t\n\u200C\u200D])[\p{Cc}\p{Cf}\u2028\u2029]/gu;

/** The text with every invisible or reordering character shown as `⟨U+XXXX⟩`. */
export function revealHiddenCharacters(text: string): string {
  return text.replace(/\r\n/g, "\n").replace(HIDDEN_CHARACTERS, (character) => {
    const code = character.codePointAt(0)!.toString(16).toUpperCase().padStart(4, "0");
    return `⟨U+${code}⟩`;
  });
}
