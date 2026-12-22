// Only complete, self-contained calculations. A reference such as "in my notes"
// or "add eleven to that number" needs the usual context.
const UNITS = "one|two|three|four|five|six|seven|eight|nine";
const TEENS = "ten|eleven|twelve|thirteen|fourteen|fifteen|sixteen|seventeen|eighteen|nineteen";
const TENS = "twenty|thirty|forty|fifty|sixty|seventy|eighty|ninety";
const NUMBER = String.raw`(?:\d+(?:[.,]\d+)?|zero|${UNITS}|${TEENS}|(?:${TENS})(?:[ -](?:${UNITS}))?)`;
const CALCULATION = new RegExp(
  String.raw`^(?:(?:what(?: is|['’]s)|calculate|how much is)\s+)?${NUMBER}\s*(?:[+×÷*/−]|-(?![a-z])|plus|minus|times|divided by|multiplied by)\s*${NUMBER}(?:,?\s+please)?[?.!]?$`,
  "iu"
);

export function isStandaloneCalculation(text: string): boolean {
  const request = text.trim();
  // A compact answer like 12/4 or 3-2 can be a date or a score.
  return !/^\d+[-/]\d+[?.!]?$/.test(request) && CALCULATION.test(request);
}

const NOTE_WRITE_LIMIT = "This model can't save or edit notes. Nothing was changed.";
const DIRECT_REQUEST = /^(?:(?:can|could|would) you )?(?:please,? )?/;
const WEATHER =
  /^(?:(?:today's|current|local) )?(?:weather|(?:weather )?forecast|temperature)(?: like)?(?: (?:in|for|at|today|tomorrow|right now|this|outside|tonight|around)\b|$)/;
const NEWS =
  /^(?:(?:latest|breaking|today's|current) (?:\w+ )?news(?: (?:from|on|in|for|about|today|right now|this|headlines)\b|$)|(?:in|on) the news\b|news (?:today|headlines)\b|top headlines\b)/;
const LIVE_DATA =
  /^(?:current|latest|live|today's) (?:stock |market )?(?:price|prices|score|scores|exchange rate)\b/;
const CALENDAR =
  /^(?:(?:what|when)(?:'s| is) my next (?:meeting|appointment|event)$|what(?:'s| is) on my (?:calendar|schedule)|(?:show|check|read|list)(?: me)? my (?:calendar|schedule|meetings)|when am i (?:free|available)|am i (?:free|available)(?! to\b)|do i have (?:any )?meetings?)\b/;

export function isNoteLookup(text: string): boolean {
  return /^(?:find|search|list|show|look up)(?: me)? (?:in |for )?my notes?\b/.test(
    text.trim().toLowerCase().replace(DIRECT_REQUEST, "")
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
  if (/^(?:read|show|find|play)(?: ?back)? (?:me )?my (?:.+ )?snippets?\b/.test(request)) {
    return "This model can't look up your saved snippets.";
  }
  if (/\b(?:my notes|this note|transcript|on (?:my |the )?screen|according to)\b/.test(request))
    return;
  if (CALENDAR.test(request)) {
    return "This model can't check your calendar.";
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
  const topic = request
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
