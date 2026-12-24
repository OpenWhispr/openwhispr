// "other" leaves ordinary command handling available (e.g. Open Calculator).
// Both "other" and "panel" keep the answer in the panel.
export type AssistantIntent = "panel" | "draft" | "insert" | "edit" | "other";

const GREETING_PREFIX =
  /^(?:(?:hey|hi|hello|ok|okay|alright|so|well|actually|sorry|excuse me|um|uh|hmm|oh|ah|wait|quick question|real quick)[,:\s]+)+(?=\S)/;
const POLITE_PREFIX = /^(?:please,? )?(?:(?:can|could|would|will) you )?(?:please,? )?/;
const TRAILING_PLEASE = /(?:,?\s+please)+$/;

const EDIT_COMMAND =
  /^(?:(?:rewrite|rephrase|revise|edit|replace|correct|fix|polish|improve|shorten|lengthen|expand|elaborate|translate|format|simplify|proofread|reword|change|summarize) (?:this|that|it|(?:the |my )?(?:selection|selected text|highlighted text|typos|grammar|spelling))\b|(?:summarize|shorten|simplify|proofread|polish|rephrase|rewrite) (?:this|that|it)\b|translate (?:(?:this|that|it|the (?:selection|selected text)) )?(?:to|into) \S+|(?:turn|convert) (?:this|that|it|the (?:selection|selected text)) (?:to|into) \S+)/;
const STYLE_COMMAND =
  /^make (?:this|it|that|the (?:selection|selected text)) (?:sound )?(?:more |less )?(?:formal|casual|professional|concise|polite|friendly|clear|shorter|longer|clearer|friendlier|warmer|punchier|simpler|brief|briefer|direct|stronger|softer|natural|uppercase|lowercase|title case|bulleted|a list)\b/;
const LOCALIZED_EDIT_COMMAND =
  /^(?:(?:corrige|reescribe|reformula|resume|traduce|hazlo|hazla|haz esto|mejora|acorta|simplifica|corrigez|reformulez?|réécris|réécrivez|résumez?|traduisez?|traduis|rends[- ](?:le|la|ça)|korrigiere?|schreib(?:e)? (?:das|dies|es) um|formuliere? (?:das|dies|es) um|übersetze?|fasse? (?:das|dies|es) zusammen|mach(?:e)? (?:das|dies|es)|correggi|riscrivi|riformula|riassumi|traduci|corrija|reescreva|reformule|resuma|traduza|исправь|перепиши|переведи|сократи|виправ|переклади|скороти|صحح|أعد صياغة|ترجم|لخص)(?!\p{L})|修正して|書き直して|翻訳して|要約して|修改|重写|改写|翻译|總結|总结|翻譯)/u;

const DESTINATION =
  /(?:^| )(?:here|at (?:the |my |this )?(?:cursor|caret|insertion point)|(?:in|into) (?:this|the (?:current|focused|active)) (?:field|text box|box|document|input|composer|editor|email|message|note|chat))$/;
const EXTERNAL_TARGET_CLAUSE =
  /\b(?:(?:in|into) (?:(?:a|the|my) )?(?:(?:search|subject|body|address|message|chat|comment|title|name|input) (?:field|box|bar|area)|textedit|slack|notion|chrome|google chrome|safari|notes|apple notes|cursor|codex|claude(?: code)?|chatgpt|gemini|terminal|iterm2?|ghostty|warp|vscode|vs code|visual studio code|editor|browser|finder|mail|outlook|messages|discord|teams|linear|window|app)|on (?:the )?(?:(?:search|address|message|input) (?:field|box|bar)|screen))\b/;
const NON_PLACEMENT_WRITE_CONTEXT =
  /\b(?:about|saying|asking|explaining|how|why|what|where|whether|which|who|using|living|working|happening|happened|the word|script|code|function|program|poem|story|essay|tutorial|article|post)\b|\S+\s+that\b/;
const PHRASAL_PUT = /^(?:together|off|up|down|out|on|away|back|forth|forward)\b/;

const DIRECT_ACTION_LEAD =
  /^(?:open|launch|click|double[- ]click|right[- ]click|tap|scroll|press|switch to|focus|send|share|forward|pass|hand off|copy|ask|tell (?!me\b)|message|prompt|have \S+ (?:review|check|fix|explain|summarize|write|draft|answer|look)|take a screenshot and (?:send|share|forward|pass|hand off))\b/;
const SCREEN_OR_ROUTINE_QUERY =
  /^(?:what(?:'s|’s| is) (?:on (?:my |the )?screen|in this window)|what (?:saved )?(?:desktop )?routines? do i have)\b/;
const COMPOUND_DESKTOP_COMMAND =
  /[.!?]\s+(?:please,? )?(?:open|launch|click|press|scroll|switch to|focus|send|share|forward|hand off)\b/;

const FRENCH_COMMENT_QUESTION =
  "comment (?:est-ce|puis-je|peux-tu|peut-on|fait-on|faut-il|dit-on|ça\\b|je |tu |nous |vous |se |s['’]|on (?:fait|peut|cr[eé]e|ouvre|trouve|active|d[eé]sactive|change|utilise|lance|met|va)\\b|(?:faire|cr[eé]er|ouvrir|trouver|activer|d[eé]sactiver|changer|utiliser|configurer|d[eé]marrer|lancer|ajouter|supprimer|modifier|envoyer|partager|aller|acc[eé]der|passer|fermer|mettre|voir|afficher|marche|fonctionne|va)\\b)";

const ENGLISH_QUESTION_LEAD =
  /^(?:how|what|where|when|why|who|which|should|explain|describe|tell me|show me how|walk me through|thanks?|thank you)\b/;
const ENGLISH_INFO_LEAD =
  /^(?:i (?:want|need) to know|i(?:'m|’m| am) curious\b|let me know\b|help me understand|give me (?:instructions|(?:a |an |some )?(?:summary|overview|explanation|breakdown|list|ideas?|examples?|tips|advice|quick (?:summary|overview|explanation|recap))\b)|compare\b|list (?!running |open |active |(?:my )?(?:saved )?(?:desktop )?routines?\b|(?:the )?(?:open |running |active )?(?:apps?|applications?|windows?|tabs?)\b)|check (?:the )?(?:weather|forecast|temperature|time|date|news|stock(?:s| price)?|scores?)\b|any idea (?:how|what|where|when|why|whether|if))/;
const ENGLISH_AUX_QUESTION =
  /^(?:is|are|was|were|do|does|did|has|have (?:i|we|you|they)|had|will|can|could|would|may|am|should)\b/;
const LOCALIZED_QUESTION_LEAD = new RegExp(
  `^(?:(?:cómo|como|qué|que|dónde|donde|cuándo|cuando|por qué|por que|quién|quien|cuál|cual|explica|dime|gracias|quoi|qu['’]est-ce|où|ou|quand|pourquoi|qui|quel(?:le)?s?|explique|dis[- ]moi|merci|wie|was|wo|wann|warum|wer|welche[rsmn]?|erklär(?:e|en)?|danke|cosa|che cosa|dove|perché|perche|chi|quale|spiega|grazie|o que|onde|obrigad[oa]|как|что|где|когда|почему|кто|какой|объясни|спасибо|як|що|де|коли|чому|хто|дякую|كيف|ماذا|أين|متى|لماذا|شكرا|شكراً)(?!\\p{L})|${FRENCH_COMMENT_QUESTION}|怎么|怎麼|如何|什么|什麼|为什么|為什麼|哪里|哪裡|谢谢|謝謝|どう|何|なぜ|どこ|ありがとう)`,
  "u"
);
const LOCALIZED_DRAFT_LEAD =
  /^(?:(?:escribe|redacta|borrador|rédigez?|écris|écrivez|schreib(?:e|en)?|verfasse?|scrivi|escreva|напиши|составь|اكتب)(?!\p{L})|書いて|下書き|写一|寫一)/u;
const LOCALIZED_INSERT_COMMAND =
  /^(?:(?:pon(?:lo|la)?|pega(?:lo|la)?|inserta(?:lo|la)?|escribe)(?:\s+.+)?\s+(?:aqu[ií]|en el cursor)(?:,?\s+por favor)?|(?:mets|colle|ins[eè]re|[eé]cris)(?:\s+.+)?\s+ici(?:,?\s+s['’]il (?:vous|te) pla[iî]t)?|(?:f[uü]g(?:e|en)?|setz(?:e|en)?|schreib(?:e|en)?)(?:\s+.+)?\s+hier(?:\s+(?:ein|hin))?(?:,?\s+bitte)?|(?:(?:これを|それを|答えを|返事を)\s*)?ここに(?:入力|貼|挿入|書).*|(?:把.+?)?(?:粘贴|粘貼|插入|输入|輸入|写|寫|放)(?:到|在)(?:这里|這裡|这儿|這兒).*)$/u;

const GUIDE_GUIDANCE_REQUEST = new RegExp(
  `^(?:how (?:do|can|could|should|would) (?:i|we)|show me how|walk me through|where (?:is|are|do i find)|help me find|which (?:button|menu|tab|icon|option|setting)|what button|give me instructions|in (?:\\S+,?\\s+){1,4}how (?:do|can|could|should|would) (?:i|we)\\b|(?:can|could) i (?:start|create|open|find|change|enable|disable|switch|toggle)|¿?cómo |${FRENCH_COMMENT_QUESTION}|wie |come |como |как |як |怎么|怎麼|どう|كيف )`,
  "u"
);

const HANDOFF_FOLLOWUP_CANCEL =
  /^(?:(?:(?:no|nope|nah)[,:\s]+)?(?:cancel|stop|abort|never ?mind|forget (?:it|that|this)|skip (?:it|that|this)|just answer|keep it|stay here)\b|(?:no|nope|nah)(?:,?\s+(?:thanks?|thank you|please|i['’]m good|it['’]s (?:ok|okay|fine)|that['’]s (?:ok|okay|fine|all)))?$|(?:don['’]t|do not)$|wait(?: a (?:sec|second|moment|minute))?$)|\b(?:don['’]t|do not|never) (?:send|share|forward|pass|hand off|paste|bother|do (?:it|that))\b/;
const UNRELATED_ACTION_LEAD =
  /^(?:open|launch|click|double[- ]click|right[- ]click|tap|scroll|press|switch to|focus|close|quit|minimize|maximize|search|find|run|type|paste|insert|write|draft|compose|rewrite|edit)\b/;

const PLACEMENT_AMBIGUOUS =
  /\b(?:if|maybe|perhaps|whether|instead|unless|not|never|don['’]t|do not|without|or)\b|[.!?] |\b(?:and|then) (?:send|submit|post|publish|press)\b/;
const EDIT_AMBIGUOUS =
  /^(?:maybe|perhaps|if)\b|\b(?:maybe|perhaps|whether)\b|\b(?:don['’]t|do not|never) (?:edit|replace|rewrite|change|paste|insert)\b|\bor (?:show|keep|leave|just)\b|\b(?:and|then) (?:send|submit|post|publish|press)\b/;
const EXTERNAL_REFUSAL_OR_HEDGE =
  /\b(?:maybe|perhaps|whether|if|or (?:show|wait|keep|leave|just)|(?:don['’]t|do not|never) (?:paste|put|insert|write|type|send))\b/;

const HANDOFF_VERBS =
  "(?:send|share|forward|pass|hand off|copy|envía(?:lo|la|me|nos)?|envia(?:lo|la|me|nos)?|manda(?:lo|la)?|comparte|envoie(?:-le|-la|-les)?|envoies|partage|schick(?:e|en)?|sende(?:n)?|teile(?:n)?|invia|condividi|envie|compartilhe|отправь|перешли|поделись|надішли|أرسل|ارسل|شارك)";
const HANDOFF_PREPOSITIONS =
  "(?:to|with|into|in|a|al|con|à|au|avec|an|mit|para|com|в|на|с|до|إلى|الى)";
const HANDOFF_ASK_VERBS = "(?:ask|tell|message|prompt)";
const HANDOFF_FILLER_PREFIX =
  /^(?:(?:a )?(?:new )?(?:chat|conversation|thread|tab|window) (?:in|with) |(?:a )?new |(?:the|my|this|el|la|le|l'|der|die|das|den|dem|o|os|as) )+/u;
const HANDOFF_TRAILING_CLAUSE =
  /(?: (?:window|app|chat|conversation|thread|tab)| (?:to|and|asking|for|with|in|about|que|pour|um) .+)$/u;
const HANDOFF_NON_DEST_PREPOSITION_TAIL =
  /^(?:(?:a|the|this|my) (?:screenshot|image|capture|photo|picture|file|attachment)|english|spanish|french|german|italian|portuguese|japanese|chinese|arabic|russian|ukrainian)\b/;
const HANDOFF_TRAILING_INFINITIVE =
  /^(?:summarize|review|explain|fix|check|help|answer|write|draft|debug|refactor|analyze|analyse|inspect|read|translate|run|test|build|look|implement|create|make|find|solve|update)\b/;

// Mirrors resolveTargetForAppQuery aliases in src/helpers/annotateTargets.js so
// STT variants and canonical target labels stay aligned across both boundaries.
const TARGET_ALIAS_GROUPS: readonly (readonly string[])[] = [
  ["claude code", "claudecode", "claude cli"],
  ["claude", "claude desktop", "claude ai"],
  ["chatgpt", "chat gpt", "codex", "openai"],
  ["gemini", "google gemini", "gemini cli", "google ai studio", "ai studio"],
  ["antigravity", "anti gravity", "google antigravity"],
  ["cursor"],
  ["grok"],
  ["visual studio code", "vs code", "vscode"],
  ["chrome", "google chrome"],
  ["notes", "apple notes"],
  ["iterm", "iterm2", "iterm 2"],
  ["clipboard", "copy", "copy only"],
  ["previous", "previous app", "last app"],
];

const TARGET_CANONICAL = new Map<string, string>();
for (const group of TARGET_ALIAS_GROUPS) {
  const canonical = group[0];
  for (const alias of group) {
    TARGET_CANONICAL.set(alias, canonical);
    TARGET_CANONICAL.set(alias.replace(/\s+/g, ""), canonical);
  }
}

function words(text: string): string {
  return (
    text
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu)
      ?.join(" ") ?? ""
  );
}

function canonicalTarget(text: string): string {
  const normalized = words(text);
  if (!normalized) return "";
  return (
    TARGET_CANONICAL.get(normalized) ??
    TARGET_CANONICAL.get(normalized.replace(/\s+/g, "")) ??
    normalized
  );
}

function normalizeBase(transcript: string): { request: string; hadPolitePrefix: boolean } {
  const cleaned = transcript.trim().toLowerCase().replace(/\s+/g, " ").replace(GREETING_PREFIX, "");
  const withoutPolite = cleaned.replace(POLITE_PREFIX, "");
  return {
    request: withoutPolite.replace(/[.!?？؟。]+$/u, ""),
    hadPolitePrefix: withoutPolite !== cleaned,
  };
}

function stripQuotedOrColonPayload(request: string): string {
  const colonMatch = request.match(/^([^:]+):/);
  if (colonMatch && /\b(?:here|cursor|caret)\b/.test(colonMatch[1])) return colonMatch[1];
  return request.replace(/"[^"]*"|“[^”]*”|'[^']*'/g, '""');
}

function extractCjkHandoffDestination(request: string): string | null {
  // Japanese SOV: "これをCodexに送って", "Codexに送信して"
  const ja = request.match(
    /(?:これを|それを|あれを|スクリーンショットを)?\s*([a-z0-9][a-z0-9 ._-]*?)\s*[にへ]\s*(?:送っ|送信|共有)/u
  );
  if (ja) return ja[1].trim();
  // Chinese: "把这个发给Codex", "发送这个给Codex", "把截图分享给Claude"
  const zh = request.match(
    /(?:发送|發送|发|發|分享|转发|轉發).*?(?:给|給)\s*([a-z0-9][a-z0-9 ._-]*)/u
  );
  if (zh) return zh[1].trim();
  return null;
}

function extractHandoffDestination(request: string): string | null {
  if (/^(?:maybe|perhaps|don['’]t|do not|never|if|should)\b/.test(request)) return null;
  if (
    ENGLISH_QUESTION_LEAD.test(request) ||
    ENGLISH_INFO_LEAD.test(request) ||
    LOCALIZED_QUESTION_LEAD.test(request)
  ) {
    return null;
  }

  const cjk = extractCjkHandoffDestination(request);
  if (cjk) return cjk;

  // "Have Claude review this"
  const haveApp = request.match(
    /^have (?:the |my )?(.+?) (?:review|check|fix|explain|summarize|write|draft|answer|look at)\b/
  );
  if (haveApp) return haveApp[1];

  // Direct or compound "... and send/share/copy ... to/with <destination>"
  const handoffClause =
    request.match(new RegExp(`(?:^|\\band )(${HANDOFF_VERBS}(?:\\s+.+))$`, "u"))?.[1] ?? null;
  if (handoffClause) {
    // Strip trailing politeness and "in/into a new chat|conversation|thread|tab|window"
    // so "Send this prompt to Codex in a new chat please" resolves to "Codex",
    // while keeping "Send this to a new chat in Codex" intact.
    const clause = handoffClause
      .replace(TRAILING_PLEASE, "")
      .replace(/ (?:in|into) a new (?:chat|conversation|thread|tab|window)$/, "");
    const prepositionPattern = new RegExp(`(?:^|\\s)${HANDOFF_PREPOSITIONS}\\s+`, "gu");
    const matches = [...clause.matchAll(prepositionPattern)];
    if (matches.length > 0) {
      const isNonDestinationMatch = (match: RegExpMatchArray): boolean => {
        const prep = match[0].trim();
        const tail = clause.slice((match.index ?? 0) + match[0].length).trim();
        return (
          (prep === "to" && HANDOFF_TRAILING_INFINITIVE.test(tail)) ||
          ((prep === "with" || prep === "in") && HANDOFF_NON_DEST_PREPOSITION_TAIL.test(tail))
        );
      };
      let chosenIndex = matches.length - 1;
      while (chosenIndex >= 0 && isNonDestinationMatch(matches[chosenIndex])) {
        chosenIndex -= 1;
      }
      if (chosenIndex >= 0) {
        const chosen = matches[chosenIndex];
        return clause.slice((chosen.index ?? 0) + chosen[0].length).trim();
      }
    }
  }

  // "Open a new chat in Codex and send this" / "Open Codex and send this"
  const openAndSend = request.match(
    /^(?:open|launch|switch to) (?:(?:a )?(?:new )?(?:chat|conversation|tab|window) in )?(?:the |my )?(.+?) and (?:send|share|forward|pass|hand off)\b/
  );
  if (openAndSend) return openAndSend[1];

  const askTarget = request.match(new RegExp(`^${HANDOFF_ASK_VERBS} (?!me\\b)(.+)$`, "u"))?.[1];
  if (askTarget) return askTarget;

  return null;
}

function cleanHandoffCandidate(rawDestination: string): string {
  let candidate = rawDestination
    .trim()
    .replace(TRAILING_PLEASE, "")
    .replace(HANDOFF_FILLER_PREFIX, "");
  // Strip trailing app/clause qualifiers ("Cursor window", "Codex to summarize this",
  // "Claude how do I fix this", "Codex in a new chat"), while keeping canonical
  // multi-word aliases like "last app" / "previous app" intact.
  candidate = candidate
    .replace(/ (?:in|into) a new (?:chat|conversation|thread|tab|window).*$/, "")
    .replace(/ how (?:do|can|could|should|would) (?:i|we)\b.*$/, "")
    .replace(/ (?:please|now)$/, "")
    .trim();
  if (TARGET_CANONICAL.has(words(candidate))) return candidate;
  return candidate
    .replace(HANDOFF_TRAILING_CLAUSE, "")
    .replace(/ (?:window|app|chat|conversation|thread|tab)$/, "")
    .trim();
}

// App handoff can start a new chat and paste without a caret or a desktop
// action. Bind it to the destination in a direct request on this turn.
export function requestedAppHandoff(transcript: string): ((target: string) => boolean) | undefined {
  const { request } = normalizeBase(transcript);
  const rawDestination = extractHandoffDestination(request);
  if (!rawDestination) return;
  const candidate = cleanHandoffCandidate(rawDestination);
  const namedWords = words(candidate);
  if (!namedWords) return;
  const namedCanonical = canonicalTarget(candidate);
  const namedCompact = namedWords.replace(/\s+/g, "");

  return (target: string) => {
    const targetWords = words(target);
    if (!targetWords) return false;
    const targetCanonical = canonicalTarget(target);
    if (namedCanonical === targetCanonical) return true;
    const targetCompact = targetWords.replace(/\s+/g, "");
    if (namedCompact === targetCompact) return true;
    // Prevent "Claude Code" (including with trailing words like "Claude Code please")
    // from matching bare "Claude".
    if (
      (namedWords === "claude code" || namedWords.startsWith("claude code ")) &&
      targetWords === "claude"
    ) {
      return false;
    }
    if (namedCanonical !== namedWords && targetCanonical !== namedCanonical) return false;
    return namedWords.startsWith(targetWords + " ");
  };
}

/** True when the user asked to type literal text directly without naming an external app or compound action. */
export function isLiteralTypingRequest(transcript: string): boolean {
  const { request } = normalizeBase(transcript);
  const match = request.match(/^type (.+)$/);
  if (!match) return false;
  const rest = match[1].replace(TRAILING_PLEASE, "");
  const frame = stripQuotedOrColonPayload(request);
  return (
    !EXTERNAL_TARGET_CLAUSE.test(frame) &&
    !PLACEMENT_AMBIGUOUS.test(frame) &&
    !/^(?:about|of|why|how|what|where|whether)\b/.test(rest) &&
    !/^(?:a |an |the |my )?(?:reply|message|email|note|letter|response)\b/.test(rest)
  );
}

/**
 * True for UI / how-to / where-is guidance questions that benefit from Guide
 * mode's read-only observation and visual annotations (never factual Q&A like
 * weather, gratitude, drafts, or caret insertions).
 */
export function isGuideGuidanceRequest(transcript: string): boolean {
  const { request } = normalizeBase(transcript);
  return GUIDE_GUIDANCE_REQUEST.test(request);
}

/**
 * True when a user reply to an `ask_user` prompt cancels, declines, or switches
 * to an unrelated command rather than confirming a prior app handoff.
 */
export function isHandoffFollowUpCancelled(transcript: string): boolean {
  const rawLower = transcript
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/[.!?？؟。]+$/u, "");
  if (/^wait(?: a (?:sec|second|moment|minute))?$/.test(rawLower)) return true;
  const { request } = normalizeBase(transcript);
  return HANDOFF_FOLLOWUP_CANCEL.test(request) || UNRELATED_ACTION_LEAD.test(request);
}

/**
 * True when a user reply to an `ask_user` prompt can continue a prior app handoff
 * (confirmations or negative option answers like "Don't include the screenshot",
 * never cancellations or unrelated questions).
 */
export function isHandoffFollowUpReply(transcript: string): boolean {
  if (isHandoffFollowUpCancelled(transcript)) return false;
  const intent = assistantIntent(transcript);
  if (intent === "other") return true;
  if (intent === "panel") {
    const { request } = normalizeBase(transcript);
    return /^(?:don['’]t|do not)\b/.test(request) && !/[?？؟]$/.test(transcript.trim());
  }
  return false;
}

// Only a direct instruction in the transcript can authorize a write. In
// particular, a question can mention an insertion and a draft can end in '?'.
export function assistantIntent(transcript: string): AssistantIntent {
  const raw = transcript.trim();
  const { request, hadPolitePrefix } = normalizeBase(raw);

  // Read-only screen/routine inspection and compound question+command requests
  // still need desktop tools rather than being withheld as plain panel Q&A.
  if (SCREEN_OR_ROUTINE_QUERY.test(request) || COMPOUND_DESKTOP_COMMAND.test(request)) {
    return "other";
  }

  // Direct commands and app handoffs can embed a question as their payload
  // (e.g. "Ask Claude how do I fix this?", "Open Chrome and search how do I...").
  const directHandoff = requestedAppHandoff(raw);
  const startsWithDirectAction = DIRECT_ACTION_LEAD.test(request);

  if (
    !startsWithDirectAction &&
    !directHandoff &&
    (ENGLISH_QUESTION_LEAD.test(request) ||
      ENGLISH_INFO_LEAD.test(request) ||
      LOCALIZED_QUESTION_LEAD.test(request) ||
      /\bhow (?:do|can|could|should|would) (?:i|we)\b/.test(request) ||
      ENGLISH_AUX_QUESTION.test(request) ||
      request.startsWith("¿"))
  ) {
    return "panel";
  }

  const isDraftLead =
    /^(?:write|draft|compose|brainstorm|rewrite|rephrase|help me (?:write|draft|brainstorm|with a reply))\b/.test(
      request
    ) || LOCALIZED_DRAFT_LEAD.test(request);
  const fallback: AssistantIntent = isDraftLead ? "draft" : "panel";

  const frame = stripQuotedOrColonPayload(request);
  const placementAmbiguous = PLACEMENT_AMBIGUOUS.test(frame);
  const editAmbiguous = EDIT_AMBIGUOUS.test(frame);

  // Explicit "write/draft ... and insert/paste/type/put <destination>" must be
  // checked before write-content guards ("Write an email about Q3 and paste it here").
  const draftAndPlace = request.match(
    /^(?:write|draft|compose|brainstorm|generate|help me (?:write|draft|brainstorm)) .+ and (?:insert|paste|type|put) (.+)$/
  );
  if (draftAndPlace && DESTINATION.test(draftAndPlace[1].replace(TRAILING_PLEASE, ""))) {
    return placementAmbiguous ? fallback : "insert";
  }

  // Compound draft + app handoff ("Write a prompt and send it to Codex") needs
  // app handoff tools, not panel-only draft mode.
  if (directHandoff && /\band (?:send|share|forward|pass|hand off)\b/.test(request)) {
    return "other";
  }

  // Direct commands targeting a named external app/UI field ("Write hello in TextEdit",
  // "Paste this in Slack", 'Type "Blue" into the Subject field in Editor. Do not submit it.')
  // belong to desktop control — unless refused/hedged or ordinary draft prose.
  const externalLead = request.match(/^(write|draft|compose|insert|paste|put|type)\b/);
  if (
    externalLead &&
    EXTERNAL_TARGET_CLAUSE.test(frame) &&
    !DESTINATION.test(frame.replace(TRAILING_PLEASE, ""))
  ) {
    const verb = externalLead[1];
    const postVerbFrame = frame.replace(/^(?:write|draft|compose)\s+/, "");
    const isProseDraft =
      (verb === "write" || verb === "draft" || verb === "compose") &&
      NON_PLACEMENT_WRITE_CONTEXT.test(postVerbFrame);
    if (isProseDraft || EXTERNAL_REFUSAL_OR_HEDGE.test(frame)) {
      return fallback;
    }
    return "other";
  }

  if (
    EDIT_COMMAND.test(request) ||
    STYLE_COMMAND.test(request) ||
    LOCALIZED_EDIT_COMMAND.test(request)
  ) {
    return editAmbiguous ? fallback : "edit";
  }

  if (LOCALIZED_INSERT_COMMAND.test(request)) {
    return placementAmbiguous ? fallback : "insert";
  }

  const placement = request.match(/^(insert|paste|type|put|write) (.+)$/);
  if (placement) {
    const [, verb, rawRest] = placement;
    const rest = rawRest.replace(TRAILING_PLEASE, "");
    if (verb === "put" && PHRASAL_PUT.test(rest)) return "panel";
    if (/^(?:about|of|why|how|what|where|whether)\b/.test(rest)) return fallback;

    // "Write a reply here saying I will be late" places the reply at the caret.
    if (verb === "write" && /^.+ here (?:saying|that)\b/.test(rest)) {
      return placementAmbiguous ? fallback : "insert";
    }

    const explicitDestination = DESTINATION.test(rest);
    const nonHereDestination = explicitDestination && !/(?:^| )here$/.test(rest);
    if (verb === "write" && !nonHereDestination && NON_PLACEMENT_WRITE_CONTEXT.test(rest)) {
      return fallback;
    }

    if (
      explicitDestination ||
      /^(?:here|at (?:the |my )?(?:cursor|caret))[:,]?(?: |$)/.test(rest) ||
      (verb === "type" && /^(?:"[^"]+"|“[^”]+”|'[^']+')$/.test(rest))
    ) {
      return placementAmbiguous ? fallback : "insert";
    }

    // Un-anchored insert/paste/put (e.g. "Insert a thank-you note", "Paste the summary")
    // or long prose "Type a reply to Sarah" stay in the panel rather than firing desktop_action.
    if (verb === "insert" || verb === "paste" || verb === "put") return fallback;
    if (
      verb === "type" &&
      /^(?:a |an |the |my )?(?:reply|message|email|note|letter|response)\b/.test(rest)
    ) {
      return fallback;
    }
  }

  if (/^(?:don['’]t|do not|never|maybe|if|perhaps|should)\b/.test(request)) return "panel";
  if (fallback === "draft") return "draft";

  // Catch remaining non-English or unmarked questions ending in a question mark
  // when they were not polite commands or direct app handoffs.
  if (/[?？؟]$/.test(raw) && !hadPolitePrefix && !startsWithDirectAction && !directHandoff) {
    return "panel";
  }

  return "other";
}
