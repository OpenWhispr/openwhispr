const NOTE_WRITE_LIMIT = "This model can't save or edit notes. Nothing was changed.";
const DIRECT_REQUEST = /^(?:(?:can|could|would) you )?(?:please,? )?/i;
const SPELLING_REQUEST = "I may have misheard that term. Could you spell it or tell me the topic?";
const TOPIC_REQUEST = "I heard only two letters. Could you repeat the term or give me the topic?";

// A small model can invent a meaning for a misheard name. Let the speaker
// supply the letters. Keep both transcripts intact in the conversation.
export function standaloneVoiceDefinition(
  text: string,
  messages: readonly { content: string }[],
  dictionary: readonly string[],
  allowSpellingReply = false
): { question?: string; reply?: string } | undefined {
  const request = text
    .trim()
    .replace(DIRECT_REQUEST, "")
    .replace(/[.?!]+$/, "");
  const previous = messages.at(-2)?.content;
  if (allowSpellingReply && (previous === SPELLING_REQUEST || previous === TOPIC_REQUEST)) {
    const letters = request.replace(/^(?:i mean|i meant|it is|it['’]s|spelled),? /i, "");
    if (
      /^[a-z](?:[., -]+[a-z]){1,7}$/i.test(letters) ||
      (/^[A-Z]{2,8}$/.test(letters) && !/^(?:NO|YES|OK|STOP)$/.test(letters))
    ) {
      const acronym = letters.replace(/[., -]/g, "").toUpperCase();
      if (acronym.length === 2 && previous === SPELLING_REQUEST) return { reply: TOPIC_REQUEST };
      const original = messages.at(previous === TOPIC_REQUEST ? -5 : -3);
      const brief = / in one sentence[.?!]*$/i.test(original?.content.trim() ?? "");
      return { question: `What does ${acronym} mean${brief ? " in one sentence" : ""}?` };
    }
  }
  // The first letter of an acronym can be heard as an article ("a PI").
  const ambiguous = /^[Ww]hat does an? ([A-Z]{2,4}) (?:mean|stand for)$/.exec(request)?.[1];
  const term =
    ambiguous ??
    /^(?:what does ([a-z]+) (?:mean|stand for)|explain what ([a-z]+) means|define ([a-z]+))(?: in one sentence)?$/i
      .exec(request)
      ?.slice(1)
      .find(Boolean);
  if (!term || /^(?:that|this|it|they|he|she|you|i|we|these|those)$/i.test(term)) return;
  const mentioned = new RegExp(String.raw`\b${term}\b`, "i");
  if (
    dictionary.some((word) => mentioned.test(word)) ||
    messages.some((message, i) => i < messages.length - 1 && mentioned.test(message.content))
  )
    return;
  return ambiguous || /^[A-Z][a-z]{1,4}$/.test(term)
    ? { reply: SPELLING_REQUEST }
    : { question: text };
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

export function isVoiceNoteQuestion(text: string): boolean {
  const request = text.trim().toLowerCase().replace(DIRECT_REQUEST, "");
  // Relative dates need the clock in the usual message context.
  if (
    /\b(?:now|today|tonight|tomorrow|yesterday|ago|last|next|this|current|latest)\b/.test(request)
  )
    return false;
  return (
    /^(?:according to|in|from) (?:my|our|the) (?:\w+ ){0,3}notes?,? (?:what|when|which|who|where|how|did|does|is|are)\b/.test(
      request
    ) ||
    /^(?:what|when|which|who|where|how)\b.*\b(?:my|our|the) (?:\w+ ){0,3}notes? (?:say|mention|list|show)\b/.test(
      request
    )
  );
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
    /^(?:red back|(?:read|show|find|play)(?: ?back)?) (?:me )?my (?:.+ )?snippets?\b/.test(request)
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
