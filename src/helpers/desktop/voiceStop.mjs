const STOP_UTTERANCES = new Set([
  "stop",
  "stop now",
  "stop it",
  "cancel",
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
  "cancela",
  "fermati",
  "annulla",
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
  "बस",
  "बंद करो",
]);

/** @param {unknown} rawText */
export function isVoiceStopCommand(rawText) {
  if (typeof rawText !== "string") return false;
  const cleaned = rawText
    .normalize("NFKC")
    .toLowerCase()
    .replace(/[!?.،,。！？\-–—]+/gu, " ")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]+/g, "")
    .normalize("NFC")
    .replace(/\s+/g, " ")
    .trim();

  // Match the entire command so "stop the timer, thanks" remains a task.
  const command = cleaned
    .replace(/^please /u, "")
    .replace(/ (?:please|thanks|thank you)$/u, "")
    .replace(/\bthat(?:’s|s| is) enough$/u, "that's enough");
  return STOP_UTTERANCES.has(command);
}
