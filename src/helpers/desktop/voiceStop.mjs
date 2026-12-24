const STOP_UTTERANCES = new Set([
  "stop",
  "stop now",
  "stop it",
  "abort",
  "halt",
  "enough",
  "that's enough",
  "stop that's enough",
  "quiet",
  "be quiet",
  "arrete",
  "arretez",
  "tais toi",
  "stoppe",
  "stopp",
  "halt an",
  "aufhoren",
  "para",
  "detente",
  "basta",
  "fermati",
  "pare",
  "parar",
  "стоп",
  "остановись",
  "хватит",
  "止めて",
  "やめて",
  "ストップ",
  "停止",
  "停下",
  "别说了",
  "멈춰",
  "그만",
  "रुको",
  "रुकिए",
  "ठहरो",
  "बस",
  "बंद करो",
]);
const CANCEL_UTTERANCES = new Set(["cancel", "cancela", "annulla"]);
// A recognizer can group repeated commands into one segment. Only collapse
// exact repetitions of a complete short phrase, before or after removing "please".
const REPEATED_PHRASE = /^(\S+(?: \S+){0,2}?)(?: \1)+$/u;

/**
 * @param {unknown} rawText
 * @param {{ cancelIsAnswer?: boolean }} [options]
 */
export function isVoiceStopCommand(rawText, { cancelIsAnswer = false } = {}) {
  if (typeof rawText !== "string") return false;
  const cleaned = rawText
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[!?.،,。！？।\-–—]+/gu, " ")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]+/g, "")
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .trim();

  // Match the entire command so "stop the timer, thanks" remains a task.
  const command = cleaned
    .replace(/\bthat(?:’s|s| is) enough\b/gu, "that's enough")
    .replace(REPEATED_PHRASE, "$1")
    .replace(/^please /u, "")
    .replace(/^(?:(?:can|could|would|will) )?you (?:please )?(?=stop\b)/u, "")
    .replace(/ (?:please|thanks|thank you)$/u, "")
    .replace(REPEATED_PHRASE, "$1");
  return STOP_UTTERANCES.has(command) || (!cancelIsAnswer && CANCEL_UTTERANCES.has(command));
}
