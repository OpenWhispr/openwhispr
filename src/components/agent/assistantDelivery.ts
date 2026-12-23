// "other" leaves ordinary command handling available (e.g. Open Calculator).
// Both "other" and "panel" keep the answer in the panel.
export type AssistantIntent = "panel" | "draft" | "insert" | "edit" | "other";

const EDIT_COMMAND =
  /^(?:rewrite|rephrase|revise|edit|replace|correct|fix|polish|improve|shorten|lengthen|expand|elaborate|translate|format|simplify|proofread|reword|change) (?:this|that|it|(?:the |my )?(?:selection|selected text|highlighted text|typos|grammar|spelling))\b/;
const STYLE_COMMAND =
  /^make (?:this|it|that|the (?:selection|selected text)) (?:sound )?(?:more |less )?(?:formal|casual|professional|concise|polite|friendly|clear|shorter|longer|clearer|friendlier|warmer|uppercase|lowercase)\b/;
const DESTINATION =
  /(?:^| )(?:here|at (?:the |my |this )?(?:cursor|caret|insertion point)|(?:in|into) (?:this|the (?:current|focused|active)) (?:field|text box|document))$/;

function normalizedRequest(transcript: string) {
  return transcript
    .trim()
    .toLowerCase()
    .replace(/\s+/g, " ")
    .replace(/^(?:please,? )?(?:(?:can|could|would) you )?(?:please,? )?/, "")
    .replace(/[.!?]+$/, "");
}

// App handoff can start a new chat and paste without a caret or a desktop
// action. Bind it to the destination in a direct request on this turn.
export function requestedAppHandoff(transcript: string) {
  const request = normalizedRequest(transcript);
  const destination =
    request.match(
      /^(?:send|share|forward|pass|hand off) (?:.+? )?(?:to|with) (?:a new chat in )?(?:the )?(.+)$/
    )?.[1] ?? request.match(/^(?:ask|tell|message|prompt) (?!me\b)(.+)$/)?.[1];
  if (!destination) return;
  const words = (text: string) =>
    text
      .toLowerCase()
      .match(/[\p{L}\p{N}]+/gu)
      ?.join(" ") ?? "";
  const named = words(destination);
  return (target: string) => {
    const name = words(target);
    return !!name && (named === name || named.startsWith(name + " "));
  };
}

// Only a direct instruction in the transcript can authorize a write. In
// particular, a question can mention an insertion and a draft can end in '?'.
export function assistantIntent(transcript: string): AssistantIntent {
  const request = normalizedRequest(transcript);
  // Instructions about a UI can mention every step of an action. Keep the
  // launcher and desktop typing tools out of these turns, even without a caret.
  if (
    /^(?:how|what|where|when|why|who|which|should|explain|describe|tell me|show me how|walk me through|thanks?|thank you)\b/.test(
      request
    ) ||
    /^(?:i (?:want|need) to know|help me understand|give me instructions)\b/.test(request) ||
    /\bhow (?:do|can|could|should|would) (?:i|we)\b/.test(request) ||
    /^(?:(?:can|could|would|do|did|may|am|should) i|is there|is it|do you know)\b/.test(request) ||
    request.startsWith("¿")
  )
    return "panel";

  const fallback =
    /^(?:write|draft|compose|rewrite|rephrase|help me (?:write|draft|with a reply))\b/.test(request)
      ? "draft"
      : "panel";

  // Ambiguity disqualifies a reply from placement. Keep independent
  // desktop commands (including named fields and compound steps) intact.
  const ambiguous =
    /\b(?:if|maybe|whether|instead|unless|not|never|don['’]t|without|or)\b|[.!?] /.test(request) ||
    /\b(?:and|then) (?:send|submit|post|publish|press)\b/.test(request);

  if (EDIT_COMMAND.test(request) || STYLE_COMMAND.test(request))
    return ambiguous ? fallback : "edit";

  const placement = request.match(/^(insert|paste|type|put|write) (.+)$/);
  if (placement) {
    const [, verb, rest] = placement;
    if (/^(?:about|of|why|how|what|where|whether)\b/.test(rest)) return fallback;
    if (verb === "write" && /\b(?:about|saying|asking|explaining|how|why|what|where)\b/.test(rest))
      return fallback;
    if (
      DESTINATION.test(rest) ||
      /^(?:here|at (?:the |my )?(?:cursor|caret))[:,]?(?: |$)/.test(rest) ||
      (verb === "type" && /^(?:"[^"]+"|“[^”]+”|'[^']+')$/.test(rest))
    )
      return ambiguous ? fallback : "insert";
  }
  // "Draft a reply and paste it here" names both the task and the destination.
  const draft = request.match(/^(?:draft|compose|generate) .+ and (?:insert|paste|type|put) (.+)$/);
  if (draft && DESTINATION.test(draft[1])) return ambiguous ? fallback : "insert";
  if (/^(?:don['’]t|do not|never|maybe|if|perhaps|should)\b/.test(request)) return "panel";
  if (fallback === "draft" || /^(?:insert|paste|put) (?:it|that|this|something)\b/.test(request))
    return fallback;
  return "other";
}
