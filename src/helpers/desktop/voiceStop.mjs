const STOP_UTTERANCES = new Set([
  "stop",
  "please stop",
  "stop now",
  "stop it",
  "cancel",
  "abort",
  "halt",
  "enough",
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

  if (!cleaned) return false;
  return STOP_UTTERANCES.has(cleaned);
}
