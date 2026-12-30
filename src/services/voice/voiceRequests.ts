const NOTE_WRITE_LIMIT = "This model can't save or edit notes. Nothing was changed.";
const DIRECT_REQUEST = /^(?:(?:can|could|would) you )?(?:please,? )?/i;
const SPELLING_REQUEST =
  "Could you spell it or tell me the topic? You can use words like Alpha Bravo Charlie.";
const TWO_LETTERS = "I heard only two letters. Could you repeat them or spell with words?";
const UNCLEAR_SPELLING = "I'm still unsure. Could you say one word per letter, like A as in apple?";
const SPELLING_PROMPTS = new Set([SPELLING_REQUEST, TWO_LETTERS, UNCLEAR_SPELLING]);
const PHONETIC_WORDS = new Set(
  "alpha alfa bravo charlie delta echo foxtrot golf hotel india juliet juliett kilo lima mike november oscar papa pappa quebec romeo sierra tango uniform victor whiskey whisky xray yankee zulu".split(
    " "
  )
);
const ARTICLE_ACRONYM =
  /^[Ww]hat does an? ([A-Z]{2,4}|[a-zA-Z]) (?:mean|stand for)(?: in one sentence)?$/;
const STAND_FOR = / stand for(?: in one sentence)?$/i;

function separatedLetters(text: string): string | undefined {
  if (/^[a-z](?:[., -]+[a-z]){1,7}\.?$/i.test(text))
    return text.replace(/[., -]/g, "").toUpperCase();
}

function definitionRequest(text: string): string {
  return text
    .trim()
    .replace(DIRECT_REQUEST, "")
    .replace(/[.?!]+$/, "");
}

// A recognizer may join code words. Keep any unknown half so a damaged
// spelling can prompt for clarification but never supply a guessed letter.
function splitCodeWord(word: string): string[] {
  // Each code word has four to eight letters.
  if (word.length < 8 || word.length > 16 || PHONETIC_WORDS.has(word)) return [word];
  let partial: string[] | undefined;
  for (let i = 4; i <= word.length - 4; i++) {
    const left = word.slice(0, i);
    const right = word.slice(i);
    const first = PHONETIC_WORDS.has(left);
    const second = PHONETIC_WORDS.has(right);
    if (first && second) return [left, right];
    if (first || second) partial = [left, right];
  }
  return partial ?? [word];
}

function readSpelling(request: string) {
  const text = request
    .replace(/^(?:i mean|i meant|it is|it['’]s|spelled),? /i, "")
    .replace(/x-ray|\bx ray\b/gi, "xray");
  if (/^(?:[a-z][. -]?\d|\d[. -]?[a-z])$/i.test(text)) return { reply: UNCLEAR_SPELLING };
  if (/^[A-Z]{2,8}$/.test(text) && !/^(?:NO|YES|OK|STOP)$/.test(text))
    return { acronym: text, compact: true };
  const letters = separatedLetters(text);
  if (letters) return { acronym: letters };

  // "A as in apple" must agree on the letter. Never fill gaps from partial words.
  if (/^[a-z],? as in /i.test(text)) {
    const initials = text.replace(/\b([a-z]),? as in \1[a-z]+\b/gi, "$1").replace(/ and /gi, " ");
    const acronym = separatedLetters(initials);
    return acronym ? { acronym, phonetic: true } : { reply: UNCLEAR_SPELLING };
  }
  const words = text
    .toLowerCase()
    .split(/[., -]+/)
    .flatMap(splitCodeWord);
  if (words.length < 2 || words.length > 8) return;
  const known = words.filter((word) => PHONETIC_WORDS.has(word)).length;
  // Allow a single Greek symbol in an otherwise explicit phonetic spelling.
  const symbol =
    known >= 2 && known === words.length - 1 && words.some((w) => w === "α" || w === "δ");
  if (known === words.length || symbol)
    return {
      acronym: words
        .map((word) => (word === "α" ? "a" : word === "δ" ? "d" : word[0]))
        .join("")
        .toUpperCase(),
      phonetic: true,
    };
  if (
    (known >= 3 && known >= words.length - 2) ||
    (known === 2 && words.length === 3 && !/\b(?:in|of|for|on|at|about)\b/i.test(text))
  )
    return { reply: UNCLEAR_SPELLING };
}

// A small model can invent a meaning for a misheard name. Let the speaker
// supply the letters. Keep both transcripts intact in the conversation.
export function standaloneVoiceDefinition(
  text: string,
  messages: readonly { content: string }[],
  dictionary: readonly string[],
  allowSpellingReply = false
): { question?: string; reply?: string } | undefined {
  const request = definitionRequest(text);
  const previous = messages.at(-2)?.content;
  const prompted = previous && SPELLING_PROMPTS.has(previous);
  if (allowSpellingReply && (prompted || /^i meant?,? /i.test(request))) {
    const spelling = readSpelling(request);
    if (prompted && spelling?.reply) return spelling;
    if (spelling?.acronym) {
      const { acronym, phonetic, compact } = spelling;
      // Retries may be clipped differently. Retain the question across consecutive prompts.
      let index = messages.length - 3;
      if (index < 0) return;
      if (
        !prompted &&
        ((!phonetic && acronym.length < 3) ||
          !directDefinition(messages[index].content, messages.slice(0, -2), dictionary)?.question)
      )
        return;
      while (index >= 2 && SPELLING_PROMPTS.has(messages[index - 1].content)) index -= 2;
      const original = definitionRequest(messages[index].content);
      if (acronym.length === 2 && !phonetic) {
        if (previous === SPELLING_REQUEST) return { reply: TWO_LETTERS };
        const lastTry = readSpelling(definitionRequest(messages.at(-3)?.content ?? ""));
        if (acronym !== lastTry?.acronym || (ARTICLE_ACRONYM.test(original) && compact))
          return { reply: UNCLEAR_SPELLING };
      }
      const meaning = STAND_FOR.test(original) ? "stand for" : "mean";
      const brief = / in one sentence$/i.test(original);
      return { question: `What does ${acronym} ${meaning}${brief ? " in one sentence" : ""}?` };
    }
  }
  return directDefinition(text, messages, dictionary);
}

function directDefinition(
  text: string,
  messages: readonly { content: string }[],
  dictionary: readonly string[]
): { question?: string; reply?: string } | undefined {
  const request = definitionRequest(text);
  // The first letter of an acronym can be heard as an article ("a PI").
  const ambiguous = ARTICLE_ACRONYM.exec(request)?.[1];
  const rawTerm =
    ambiguous ??
    /^(?:what does ([a-zαδ., -]+?) (?:mean|stand for)|explain what ([a-z., -]+?) means|define ([a-z., -]+?))(?: in one sentence)?$/i
      .exec(request)
      ?.slice(1)
      .find(Boolean);
  if (!rawTerm) {
    // A damaged "stand for" can leave a different question after a
    // phonetic spelling. Don't guess the missing instruction.
    const purpose =
      /^what is ([a-z., -]+) for$/i.exec(request)?.[1] ??
      /^what does ((?:[a-z.,-]+ ){3,7}[a-z]+)$/i.exec(request)?.[1];
    if (purpose && purpose.includes(" ") && readSpelling(purpose)?.reply)
      return { reply: SPELLING_REQUEST };
    return;
  }
  const spelling = STAND_FOR.test(request) ? readSpelling(rawTerm) : undefined;
  if (spelling?.reply) return { reply: SPELLING_REQUEST };
  const acronym = spelling?.phonetic ? spelling.acronym : separatedLetters(rawTerm);
  const term = acronym ?? rawTerm;
  if (
    !/^[a-z]+$/i.test(term) ||
    (!ambiguous && !acronym && /^(?:that|this|it|they|he|she|you|i|we|these|those)$/i.test(term))
  )
    return;
  const mentioned = new RegExp(String.raw`\b${term}\b`, "i");
  if (
    dictionary.some((word) => mentioned.test(word)) ||
    messages.some((message, i) => i < messages.length - 1 && mentioned.test(message.content))
  )
    return;
  return ambiguous || /^[A-Z][a-z]{1,4}$/.test(term)
    ? { reply: SPELLING_REQUEST }
    : { question: acronym ? text.replace(" " + rawTerm, " " + acronym) : text };
}

const WEATHER =
  /^(?:(?:today's|current|local) )?(?:weather|(?:weather )?forecast|temperature)(?: (?:is )?like)?(?: (?:in|for|at|today|tomorrow|right now|this|outside|tonight|around)\b|$)/;
const NEWS =
  /^(?:(?:latest|breaking|today's|current) (?:\w+ )?news(?: (?:from|on|in|for|about|today|right now|this|headlines)\b|$)|(?:in|on) the news\b|news (?:today|headlines)\b|top headlines\b)/;
const LIVE_DATA =
  /^(?:current|latest|live|today's) (?:stock |market )?(?:price|prices|score|scores|exchange rate)\b/;
const CALENDAR =
  /^(?:(?:what(?: time)?|when)(?:'s| is) my next (?:meeting|appointment|event)(?: today| tomorrow)?$|(?:what time|when) my next (?:meeting|appointment|event) is$|what(?:'s| is) on my (?:calendar|schedule)|(?:show|check|read|list)(?: me)? my (?:calendar|schedule|meetings)|when am i (?:free|available)|am i (?:free|available)(?! to\b)|do i have (?:any )?(?:meetings?|appointments?|events?))\b/;

export function isNoteLookup(text: string): boolean {
  return /^(?:find|search|list|show|look up)(?: me)? (?:in |for )?my notes?\b/.test(
    text.trim().toLowerCase().replace(DIRECT_REQUEST, "")
  );
}

const TRAILING_NOTES = /,? (?:according to|in|from) (?:my|our|the) (?:\w+ ){0,3}notes?$/i;

// Limit exact matching to direct attribute questions with a short, explicit
// subject. Comparisons, references and complex clauses keep semantic matches.
export function voiceNoteSubject(text: string): string | undefined {
  const request = text
    .trim()
    .replace(/[.!?]+$/, "")
    .replace(TRAILING_NOTES, "");
  const subject =
    /\b(?:(?:what|which|how) \w+ (?:is|are|was|were)|(?:what|which) (?:is|was|are|were) (?:the )?\w+ of|how much \w+(?: \w+){0,3} for) (?:the|our|my) (.+)$/i.exec(
      request
    )?.[1] ??
    /\bhow much (?:does|did|do|will) (?:the|our|my) (.+) cost$/i.exec(request)?.[1] ??
    /\bwho (?:is|was) the (\w+ \w+ (?:of|at) the .+)$/i.exec(request)?.[1];
  if (!subject) return;
  const name = subject.replace(/ (?:of|at) the /i, " ");
  if (
    /^[\p{L}\p{N}’'-]+(?: [\p{L}\p{N}’'-]+){0,3}$/u.test(name) &&
    !/\b(?:and|or|of|with|in|on|at|for|to|that|other|again|please|notes?|worth|due)\b| \w{3,}(?:ing|ed)$/i.test(
      name
    )
  )
    return name;
}

export function isSnippetReadback(text: string): boolean {
  const request = text.trim().replace(DIRECT_REQUEST, "");
  // "Read back" is sometimes transcribed as "red back".
  const trigger =
    /^(?:read|red) back (?:to me )?my ((?:[\p{L}\p{N}’'-]+ ){1,6})snippet[.!?]?$/iu.exec(
      request
    )?.[1];
  return !!trigger && !/\b(?:and|then|or|from|to|with|notes?|transcripts?)\b/i.test(trigger);
}

export function isVoiceNoteQuestion(text: string): boolean {
  const request = text
    .trim()
    .toLowerCase()
    .replace(DIRECT_REQUEST, "")
    .replace(/[.!?]+$/, "");
  // Relative dates need the clock in the usual message context.
  if (
    /\b(?:now|today|tonight|tomorrow|yesterday|ago|last|next|this|current|latest)\b/.test(request)
  )
    return false;
  return (
    /^(?:according to|in|from) (?:my|our|the) (?:\w+ ){0,3}notes?[,.:—]? (?:what|when|which|who|where|how|did|does|is|are)\b/.test(
      request
    ) ||
    /^(?:what|when|which|who|where|how)\b.*\b(?:my|our|the) (?:\w+ ){0,3}notes? (?:say|mention|list|show)\b/.test(
      request
    ) ||
    (TRAILING_NOTES.test(request) && Boolean(voiceNoteSubject(request)))
  );
}

// Offline full-text search requires every term. Keep response instructions out
// of the search, but keep qualifiers such as "my July notes" in the query.
export function localNoteQuestion(text: string) {
  const request = text.trim();
  const question = request.replace(
    /[?!.]\s+(?:answer|reply) (?:with|in) (?:the |a )?\w+ only[.!]?$/i,
    ""
  );
  if (!isVoiceNoteQuestion(question)) return;
  const subject = voiceNoteSubject(question);
  const unqualified = /\b(?:according to|in|from) (?:my|our|the) notes?\b/i.test(question);
  const query = unqualified && subject ? subject.replace(/['’]s\b/gi, "") : question;
  return { subject, query, valueOnly: question !== request };
}

// Small local models can claim a successful action or invent fresh information
// even after being told they have no tools. Match direct requests only.
export function toolFreeVoiceReply(text: string, previousReply?: string): string | undefined {
  const request = text
    .toLowerCase()
    .replace(/’/g, "'")
    .replace(/\s+/g, " ")
    .trim()
    .replace(DIRECT_REQUEST, "")
    .replace(/[.?!]+$/, "");

  if (/^(?:thanks|thank you)(?:[,.]? that's all(?: for now)?)?$/.test(request)) {
    return "You're welcome.";
  }
  if (
    /^(?:make|take|add|create|save|update|edit|delete) (?:a |the |my |this )?note\b/.test(request)
  ) {
    return NOTE_WRITE_LIMIT;
  }
  if (
    previousReply === NOTE_WRITE_LIMIT &&
    /^(?:actually,? )?(?:make|change|move) (?:it|that)\b/.test(request)
  ) {
    return NOTE_WRITE_LIMIT;
  }
  if (/^(?:add|remove|delete) .+ (?:to|from) (?:my |the )?dictionary\b/.test(request)) {
    return "This model can't change your dictionary. Nothing was changed.";
  }
  if (/^copy .+ to (?:my |the )?clipboard\b/.test(request)) {
    return "This model can't copy text to your clipboard.";
  }
  if (
    /^(?:r[ei]d back|(?:read|show|find|play)(?: ?back)?) (?:me )?my (?:.+ )?snippets?\b/.test(
      request
    ) ||
    /^what(?: does my (?:.+ )?snippet say|(?:'s| is) in my (?:.+ )?snippets?)$/.test(request)
  ) {
    return "This model can't look up your saved snippets.";
  }
  if (
    /\b(?:(?:my|our|the|this) (?:\w+ )?notes?|transcript|on (?:my |the )?screen|according to)\b/.test(
      request
    )
  )
    return;
  const query = request.replace(/^tell me (?=what|when|how)/, "");
  if (CALENDAR.test(query)) {
    return "This model can't check your calendar.";
  }
  if (
    /^(?:(?:check|read|show|search|list)(?: me)? my (?:inbox|(?:new |unread |latest )?emails?)$|what(?:'s| is) in my inbox\b|what emails? (?:have i received|did i get)\b|do i have (?:any )?(?:new |unread )?emails?$)/.test(
      query
    )
  ) {
    return "This model can't check your email.";
  }
  if (/^(?:search (?:the )?(?:web|internet)|look .+ up online)\b/.test(request)) {
    return "This model can't search the web.";
  }
  if (
    /\b(?:usually|typically|historical|average|mean|means|definition|in general|last year)\b/.test(
      request
    )
  )
    return;
  const topic = query
    .replace(/^(?:what(?:'s| is| are)?|how(?:'s| is)|tell me|give me|show me|check|get|find) /, "")
    .replace(/^the /, "");
  if (
    (WEATHER.test(topic) &&
      !/\b(?:if|\d+ degrees?|forecast for (?:my|our|your|the project))\b/.test(topic)) ||
    NEWS.test(topic) ||
    LIVE_DATA.test(topic) ||
    /^(?:will it (?:rain|snow)|is it (?:raining|snowing))\b/.test(request)
  ) {
    return "This model can't check live information on the web.";
  }
}
