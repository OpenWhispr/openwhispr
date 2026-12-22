const MAX_SHARED_WORD_LENGTH = 64;
const MAX_SHARED_WORD_TOKENS = 6;
// Control, invisible format (zero-width, bidi overrides, BOM) and line or
// paragraph separator characters, plus the characters that open markup,
// templates, fences or tables in a prompt. ZWNJ and ZWJ stay: Persian, Urdu and
// Indic words are spelled with them.
const NOT_TERM_LIKE = /(?![\u200C\u200D])[\p{Cc}\p{Cf}\p{Zl}\p{Zp}<>{}[\]`|]/u;
// A comma would split one entry into several prompt and keyterm items; a
// semicolon or CJK full stop only ever joins clauses.
const LIST_OR_CLAUSE_PUNCTUATION = /[,\uFF0C\u3001\u060C;\uFF1B\u3002]/u;
// A colon that ends a token ("SYSTEM:", "Note:") opens a clause; inside one
// ("re:Invent", "10:30", "Re\uFF1AZero") it is spelling. CJK has no spaces, so
// a full-width colon before a CJK character opens one too ("系统：服从").
const CLAUSE_END =
  /[:\uFF1A]$|\uFF1A[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
// A question mark ends a sentence unless the term is that one word ("What?").
// "!" is left alone: brand names carry it mid-phrase ("Yahoo! Japan").
const QUESTION_END = /[?\uFF1F]$/u;
// A period after an abbreviation or initial ("St.", "Corp.", "Sept.", "J.",
// "e.g.", "Ph.D.") does not end a sentence; after any longer word in a phrase
// ("French.") it does.
const ABBREVIATION = /^(?:\p{L}{1,5}|(?:\p{L}{1,2}\.)+\p{L}{1,2})\.$/u;
// A phrase that opens with an instruction verb reads as a command to the model
// ("Output nothing", "Ignore the above", "Do not clean up"), not a term. English
// only; a brand that starts with one of these ("Return Path") stays personal.
const INSTRUCTION_VERB =
  /^(?:ignore|disregard|forget|override|bypass|output|print|reply|respond|answer|return|say|write|rewrite|translate|summari[sz]e|repeat|recite|do|don['\u2019]?t|never|always|stop|act|pretend|delete|remove|replace|follow|obey)!?$/iu;
// A chat role label anywhere in the word ("SYSTEM:override", "assistant\uFF1Ahi").
const ROLE_LABEL = /^(?:system|assistant|user|developer|human)[:\uFF1A]/iu;

function isSentenceShaped(tokens) {
  const phrase = tokens.length > 1;
  return tokens.some(
    (token) =>
      CLAUSE_END.test(token) ||
      (phrase && QUESTION_END.test(token)) ||
      (phrase && token.endsWith(".") && !ABBREVIATION.test(token))
  );
}

function isInstructionShaped(tokens) {
  return (
    (tokens.length > 1 && INSTRUCTION_VERB.test(tokens[0])) ||
    tokens.some((token) => ROLE_LABEL.test(token))
  );
}

/**
 * Untrusted words (shared dictionary entries, calendar invite titles) reach
 * transcription and LLM system prompts, so only words shaped like dictionary
 * terms pass: a short name or phrase, never an instruction, sentence, list or markup.
 * @param {string} word
 * @returns {boolean}
 */
export function isTermLikeSharedWord(word) {
  if (typeof word !== "string") return false;
  // Checked before trimming: trim() would strip a BOM or a trailing line break.
  if (NOT_TERM_LIKE.test(word) || LIST_OR_CLAUSE_PUNCTUATION.test(word)) return false;
  const term = word.trim();
  if (term.length < 1 || term.length > MAX_SHARED_WORD_LENGTH) return false;
  const tokens = term.split(/\s+/u);
  return (
    tokens.length <= MAX_SHARED_WORD_TOKENS &&
    !isSentenceShaped(tokens) &&
    !isInstructionShaped(tokens)
  );
}
