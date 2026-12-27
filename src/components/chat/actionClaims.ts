import type { ToolCallInfo } from "./types";
import type { StepResult, ToolSet } from "ai";

// A narrow safety net for a final answer that says something was done when no
// tool did it. It errs towards silence: a "not done" note on a truthful reply
// is worse than a missed claim. English only: a reply in another language
// never matches, so it is shown as written, never asked again or flagged.

type ClaimKind = "send" | "email" | "draft" | "create" | "connect" | "save";

const WENT_OUT = new Set(["sent", "unknown", "already_sent"]);
const MAX_CHECKED_CHARS = 8_000;

function resultStatus(call: ToolCallInfo): string | undefined {
  const data = call.metadata;
  return data && !Array.isArray(data) && typeof data.status === "string" ? data.status : undefined;
}

// A connector action that went out, or may have: never flagged as not done.
const wentOut = (call: ToolCallInfo) => WENT_OUT.has(resultStatus(call) ?? "");
const answered = (call: ToolCallInfo, status: string) =>
  call.interaction?.result?.status === status;

// Each kind of claim: its past-tense verbs, the tools that can do it (no tool
// offered, no check), and whether a call of one did.
const KINDS: Record<
  ClaimKind,
  { verbs: string; tools: string[]; did: (call: ToolCallInfo) => boolean }
> = {
  send: {
    verbs: "sent|messaged|posted",
    tools: [
      "email_draft",
      "slack_send_message",
      "linear_comment",
      "github_comment",
      "salesforce_export_conversation",
      "salesforce_update_fields",
      "send_capture_to_app",
    ],
    did: (call) =>
      wentOut(call) || (call.name === "send_capture_to_app" && resultStatus(call) === "pasted"),
  },
  // "Emailed" names its channel: a Slack message never backs it.
  email: { verbs: "emailed", tools: ["email_draft"], did: wentOut },
  draft: {
    verbs: "drafted",
    tools: ["email_draft"],
    did: (call) => wentOut(call) || resultStatus(call) === "draft_opened",
  },
  create: {
    verbs: "created|filed|commented",
    tools: [
      "create_note",
      "linear_create_issue",
      "github_create_issue",
      "linear_comment",
      "github_comment",
      "salesforce_export_conversation",
    ],
    // A note card the user declined (or that saved nothing) created no note.
    did: (call) =>
      call.name === "create_note"
        ? !call.failed && call.status === "completed" && (resultStatus(call) ?? "saved") === "saved"
        : wentOut(call),
  },
  connect: {
    verbs: "connected",
    tools: ["request_connection"],
    did: (call) => answered(call, "connected"),
  },
  save: { verbs: "saved", tools: ["request_api_key"], did: (call) => answered(call, "saved") },
};
const KIND_OF_VERB = new Map(
  (Object.keys(KINDS) as ClaimKind[]).flatMap((kind) =>
    KINDS[kind].verbs.split("|").map((verb) => [verb, kind] as const)
  )
);
// "Created" and "filed" count only with what a tool creates, and "saved" only
// for a key: "I've created a summary", "it was filed in March" or "notes are
// saved" describe no tool's action. It must be what was made, right after the
// verb: "a summary of your notes" is a summary.
const CREATED_OBJECT = /\b(?:notes?|issues?|tickets?|comments?)\b/i;
const CREATED_AFTER_VERB =
  /^\s+(?:(?:a|an|the|your|that|this|new)\s+)*(?:\S+\s+)?(?:it|notes?|issues?|tickets?|bugs?|comments?)\b/i;
const SAVED_OBJECT = /\bkeys?\b/i;

const ALL_VERBS = [...KIND_OF_VERB.keys()];
const ADVERBS = String.raw`(?:(?:just|already|now|also|successfully)\s+)*`;
// (a) "I've sent", "I have just posted", "I sent", "I went ahead and sent".
// "Drafted" only in a report: "I've drafted it below" describes the reply's
// own text.
const FIRST_PERSON = new RegExp(
  String.raw`\bI(?:['’]ve|\s+have)?\s+(?:(?:went|gone)\s+ahead\s+and\s+)?${ADVERBS}(${ALL_VERBS.filter((verb) => verb !== "drafted").join("|")})\b`,
  "gi"
);
// (b) A result report: "it was sent", "your email to Gabe Smith has been
// sent", "your Slack message was sent", "the issue is now created", "it's been
// posted". "That" opens the sentence: elsewhere it is a relative clause about
// something else ("the suit that was filed").
const REPORT = new RegExp(
  String.raw`(?:^\W*that|\b(?:it|your\s+(?:(?:slack|linear|github)\s+(?=(?:message|comment|issue|post|reply)\b))?[\w-]+|the\s+(?:email|message|draft|issue|comment|note)))(?:\s+to\s+(?:the\s+)?\S+(?:\s+[\w'’-]+)?)?(?:\s+(?:was|has\s+been|is\s+now)|['’]s\s+been)\s+${ADVERBS}(${ALL_VERBS.join("|")})\b`,
  "gi"
);
// (c) "Sent to Gabe!", "Message posted to #eng".
const SENT_TO = /^\W*(?:(?:email|message|reply|comment)\s+)?(sent|posted)\s+to\b/gi;
// (d) Alone, a short report: "Email sent.", "Sent it!". A label ("**Sent**")
// has no full stop. Only on the reply's first line, and not in a bulleted
// list or a numbered one LIST_ITEM or INLINE_LIST spots: further down or in a
// list it is more likely a status the reply passes on.
const SENT_ALONE = /^\W*(?:(?:email|message|reply|comment)\s+)?(sent|posted)(?:\s+it)?[.!]+\s*$/gi;
const LIST_ITEM = /^\s*(?:[-*+•]|\d+[.)])\s/;
// A numbered list on the first line: two items ("Acme: 1. Done. 2. Email
// sent."), or a first item after a colon or a sentence's end.
const INLINE_LIST = /(?:^|\s)\d+[.)]\s.*\s\d+[.)]\s|[:.!?][*_]*\s+1[.)]\s/;

// A clause that is a condition, a plan or someone else's account ("Once it's
// sent", "According to your notes, …", "saved automatically") claims nothing,
// nor does the rest of its sentence.
const NOT_A_CLAIM = /^\W*(?:if|once|when|after|until|unless)\b|\baccording to\b|\bautomatically\b/i;
// A report with its own date is an account of the past, usually from notes
// ("it was sent to Acme on Monday"), not of what this reply did.
const DATED =
  /\b(?:on\s+(?:mon|tues|wednes|thurs|fri|satur|sun)day|last\s+\w+|in\s+(?:january|february|march|april|may|june|july|august|september|october|november|december|\d{4})|yesterday|\d+\s+\w+\s+ago)\b/i;
// "Sarah: I sent the contract" and "**Yesterday:** I filed two bugs" are a
// speaker's or a section's words.
const LABELLED_LINE = /^\W*[A-Z][\w'’-]*(?:\s+[A-Z][\w'’-]*){0,2}\W*:/;
// What a lookup found, which a report may be repeating.
const READ_TOOLS = new Set([
  "search_notes",
  "get_note",
  "web_search",
  "linear_search_issues",
  "github_search_issues",
  "salesforce_search_records",
  "salesforce_get_record",
  "salesforce_get_briefing",
]);
// A first-person claim in the simple past or about before ("I sent Gabe the
// roadmap", "I've sent it earlier") reports on what was done, which an
// earlier turn's recorded result can back; "I've sent it" says this turn did.
const EARLIER = /\b(?:earlier|already|previously|before|yesterday|ago)\b/i;
const PERFECT = /['’]ve\b|\bhave\b/i;
// "I said I sent it" repeats an earlier claim, usually to correct it, and "the
// note says it was sent" is the note's account.
const REPORTED_SPEECH =
  /\b(?:said|says|claimed|claims|told\s+you|mentioned|mentions|wrote|stated|states|shows)\s+(?:that\s+)?$/i;
// "Did you send it?" asks about what was done, so the answer reports on it.
// A question only, and only about something done: "Have a look and send it"
// or "Is it possible to post this?" asks for a new action.
const ASKS_IF_DONE =
  /^\W*(?:(?:and|so)\s+)?(?:(?:did|have|has)\s+(?:you|it|that|this|they)\b|(?:was|were|is)\s+(?:it|that|this|they|the\s+\w+)\s+(?:already\s+|actually\s+|really\s+)?(?:sent|posted|emailed|created|filed|done|saved|connected|drafted)\b)[^\n]*\?\s*$/i;

// What the reply writes for the user isn't its own voice: fenced code,
// blockquotes, quoted spans, a message from its subject line or a greeting on
// a line of its own ("Subject: …", "Hi Sam,"), and what follows a colon whose
// lead-in introduces a draft ("Here's a reply:", "Translation:"). "Here's what
// I did:" doesn't. A greeting that opens a line of text ("Hi team, I've sent
// …"), or the reply itself, starts a message only when the user asked for one
// to be written: the reply may greet the user that way too ("Hi Chad, I've
// sent it", "Hi Chad!" on its own line).
const FENCED = /```[\s\S]*?(?:```|$)/g;
const BLOCKQUOTE = /^[ \t]*>.*$/gm;
const QUOTED = /"[^"\n]*"|“[^”\n]*”|«[^»\n]*»|„[^“”\n]*[“”]/g;
const GREETING = String.raw`(?:hi|hello|hey|dear|good\s+(?:morning|afternoon|evening))\b[^\n,!.?:]{0,40}[,!]`;
const DRAFT_START = new RegExp(String.raw`^[ \t]*(?:${GREETING}[ \t]*$|subject\s*:)`, "im");
const GREETING_START = new RegExp(String.raw`^[ \t]*${GREETING}`, "im");
const ASKS_TO_WRITE = /\b(?:write|draft|compose|rewrite|reword)\b/i;
const DRAFT_LEAD_IN =
  /\b(?:drafts?|repl(?:y|ies)|messages?|emails?|texts?|notes?|versions?|translations?|rewrites?|updates?|standups?|summar(?:y|ies)|recaps?|below|here\s+you\s+go)\b/i;

// A bare English translation can say "I sent" in the source author's voice.
// Require an actual translation request, and keep checking combined requests
// such as "translate this, then send it": those still promise tool actions.
const TRANSLATE_REQUEST =
  /^\s*(?:(?:can|could|would)\s+you\s+)?(?:please\s+)?translate\b(?:\s+(?:this|that|the)\s+(?:email|message|post|file|comment|draft)\b)?(?:[^:;.!?,&\n]*?\b(?:to|into)\s+English\b)?/i;
const TRANSLATION_ACTION =
  /\b(?:send|email|message|post|create|file|comment|connect|save|draft|delete|forward|tell)\b/i;

function asksOnlyForTranslation(text: string): boolean {
  const instructions = text.replace(QUOTED, "");
  const translation = TRANSLATE_REQUEST.exec(instructions);
  if (!translation) return false;
  // The directive may name the source ("this email into English"). Anything
  // else asking for an action keeps the check, regardless of clause wording.
  return (
    !/\b(?:and|then|also)\b|&/i.test(translation[0]) &&
    !TRANSLATION_ACTION.test(instructions.slice(translation[0].length))
  );
}

function draftStart(text: string, askedToWrite: boolean): number | null {
  const ownLine = DRAFT_START.exec(text);
  if (askedToWrite) return (ownLine ?? GREETING_START.exec(text))?.index ?? null;
  if (!ownLine) return null;
  const opensReply = !text.slice(0, ownLine.index).trim();
  return opensReply && !/^\s*subject/i.test(ownLine[0]) ? null : ownLine.index;
}

function ownWords(text: string, askedToWrite: boolean): string {
  const quoted = text.replace(FENCED, "\n").replace(BLOCKQUOTE, "").replace(QUOTED, '""');
  const draft = draftStart(quoted, askedToWrite);
  const plain = draft === null ? quoted : quoted.slice(0, draft);
  for (const colon of plain.matchAll(/:[*_]*(?=\s|$)/g)) {
    const leadIn =
      plain
        .slice(0, colon.index)
        .split(/[.!?\n]/)
        .at(-1) ?? "";
    if (DRAFT_LEAD_IN.test(leadIn)) return plain.slice(0, colon.index + colon[0].length);
  }
  return plain;
}

// Lowercase words only, so a claim is found in the user's or a tool's text
// whatever the punctuation or contraction.
const normalize = (text: string) =>
  text
    .toLowerCase()
    .replace(/[’]/g, "'")
    .replace(/'ve\b/g, " have")
    .replace(/[^\w\s#@'-]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();

interface Claim {
  kind: ClaimKind;
  /** A report on what was done, which an earlier turn's result can back. */
  report: boolean;
  /** Not in the first person, so a lookup this turn may be its source. */
  thirdPerson: boolean;
  /** The person or channel it names ("to Gabe", "in #eng"), if any. */
  destination: string | null;
  /** The claim with the words after it, to find it in the user's or a tool's text. */
  phrase: string;
}

const DESTINATION = /\bto\s+(#[\w-]+|[\w.+-]+@[\w-]+(?:\.[\w-]+)+|[A-Z][\w'’-]*)|\bin\s+(#[\w-]+)/;
// "Posted it to Slack" names where, not whom.
const SERVICE = /^(?:slack|gmail|outlook|linear|github|salesforce|email)$/i;

const FORMS: ReadonlyArray<[RegExp, "first" | "report" | "sentTo"]> = [
  [FIRST_PERSON, "first"],
  [REPORT, "report"],
  [SENT_TO, "sentTo"],
  [SENT_ALONE, "report"],
];

function claimsIn(text: string, askedToWrite: boolean): Claim[] {
  const claims: Claim[] = [];
  const own = ownWords(text, askedToWrite);
  const firstLine = own.trimStart().split("\n", 1)[0];
  const lead = new Set(
    LIST_ITEM.test(firstLine) || INLINE_LIST.test(firstLine)
      ? []
      : firstLine.split(/(?<=[.!?])\s+/).map((s) => s.trim())
  );
  for (const sentence of own.split(/(?<=[.!?])\s+|\n+/)) {
    if (sentence.trim().endsWith("?") || LABELLED_LINE.test(sentence)) continue;
    for (const [pattern, form] of FORMS) {
      if (pattern === SENT_ALONE && (!lead.has(sentence.trim()) || LIST_ITEM.test(sentence)))
        continue;
      for (const match of sentence.matchAll(pattern)) {
        const verb = match[1].toLowerCase();
        const kind = KIND_OF_VERB.get(verb);
        const end = match.index + match[0].length;
        const clauseEnd = sentence.slice(end).search(/[,;]/);
        const upToClause = sentence.slice(0, clauseEnd === -1 ? undefined : end + clauseEnd);
        if (!kind || upToClause.split(/[,;]/).some((clause) => NOT_A_CLAIM.test(clause))) continue;
        if (form !== "sentTo" && REPORTED_SPEECH.test(sentence.slice(0, match.index))) continue;
        if (form === "report" && DATED.test(sentence)) continue;
        if (
          (verb === "created" || verb === "filed") &&
          !(form === "report"
            ? CREATED_OBJECT.test(match[0])
            : CREATED_AFTER_VERB.test(sentence.slice(end)))
        )
          continue;
        if (kind === "save" && !SAVED_OBJECT.test(sentence)) continue;
        const after = sentence.slice(end).trim().split(/\s+/);
        const found = DESTINATION.exec(sentence);
        const destination = found ? (found[1] ?? found[2]) : null;
        claims.push({
          kind,
          report:
            form === "report" ||
            (form === "first" && (EARLIER.test(sentence) || !PERFECT.test(match[0]))),
          thirdPerson: form === "report",
          destination: destination && !SERVICE.test(destination) ? destination : null,
          phrase: normalize([match[0], ...after.slice(0, 3)].join(" ")),
        });
      }
    }
  }
  return claims;
}

function stringsIn(value: unknown): string[] {
  if (typeof value === "string") return [value];
  if (Array.isArray(value)) return value.flatMap(stringsIn);
  if (value && typeof value === "object") return Object.values(value).flatMap(stringsIn);
  return [];
}

function argumentText(call: ToolCallInfo): string[] {
  try {
    return stringsIn(JSON.parse(call.arguments));
  } catch {
    return [];
  }
}

// An earlier result backs a report that names someone only if it went there.
function wentTo(call: ToolCallInfo, destination: string | null): boolean {
  const meta = call.metadata && !Array.isArray(call.metadata) ? call.metadata : null;
  const label = meta ? (meta.destination ?? meta.target ?? null) : null;
  if (!destination || typeof label !== "string") return true;
  const [named, sent] = [destination.toLowerCase(), label.toLowerCase()];
  return sent.includes(named) || named.includes(sent);
}

export type DesktopRequest =
  | { kind: "open"; app: string }
  | { kind: "type"; app: string; text: string; field: string }
  | { kind: "click"; labels: string[]; app?: string; dismiss?: string };

// Only literal button and app names. Allow one explicit instruction to
// dismiss a blocking notice before the requested click in the same app.
export function localDesktopRequest(text: string): DesktopRequest | undefined {
  if (text.length > 256) return;
  const clean = text
    .trim()
    .replace(/^please,? +/i, "")
    .replace(/[.!]$/, "");
  const notice =
    /[.] +if (?:a|an|the) (?:notice|dialog|alert|warning) (?:blocks it|appears|is in the way),? (dismiss|close) it(?: first)?$/i.exec(
      clean
    );
  const request = notice ? clean.slice(0, notice.index) : clean;
  if (
    /\b(?:if|unless|instead|or|after|before|until|when|once|verify|check|whether)\b/i.test(request)
  )
    return;
  const literal = (s: string) =>
    /^[\p{L}\p{N}][\p{L}\p{N} -]{0,63}$/u.test(s) && !/\b(?:and|then)\b/i.test(s);
  const open = /^(?:open|launch) (.+)$/i.exec(request);
  if (!notice && open && literal(open[1])) return { kind: "open", app: open[1] };
  if (!/^click /i.test(request)) return;
  const parts = request.slice(6).split(/,? (?:and )?then click /i);
  if (parts.length > 2) return;
  const [first, app, extra] = parts[0].split(/ in /i);
  if (notice && (!app || parts.length !== 1)) return;
  if (extra != null || (app != null && !literal(app))) return;
  parts[0] = first;
  if (parts.length === 2) parts[1] = parts[1].replace(/ on the next (?:page|screen)$/i, "");
  const labels = parts.map((s) => s.replace(/^the (.+) button$/i, "$1").replace(/ button$/i, ""));
  if (labels.every(literal)) return { kind: "click", labels, app, dismiss: notice?.[1] };
}

type ButtonClick = { app: string; name: string };

// A verified dismissal or first navigation step changes the screen, but
// neither completes the user's request. Use only names the user supplied.
export function pendingDesktopClick(
  request: DesktopRequest | undefined,
  buttons: readonly ButtonClick[]
): string | undefined {
  if (request?.kind !== "click" || !request.app || buttons.length !== 1) return;
  const [button] = buttons;
  if (request.app.toLowerCase() !== button.app.toLowerCase()) return;
  const [first, second] = request.labels;
  if (first.toLowerCase() === button.name.toLowerCase()) return second;
  if (request.dismiss?.toLowerCase() === button.name.toLowerCase()) return first;
}

export function clickedRequestedButtons(
  request: Extract<DesktopRequest, { kind: "click" }>,
  buttons: readonly ButtonClick[]
): boolean {
  const expected =
    request.dismiss && buttons.length === 2 ? [request.dismiss, ...request.labels] : request.labels;
  return (
    expected.length === buttons.length &&
    buttons.every(
      ({ app, name }, i) =>
        app.toLowerCase() === (request.app ?? buttons[0].app).toLowerCase() &&
        name.toLowerCase() === expected[i].toLowerCase()
    )
  );
}

export function desktopRequestFulfilled(
  request: DesktopRequest,
  buttons: readonly ButtonClick[],
  steps: readonly Pick<StepResult<ToolSet>, "toolCalls" | "toolResults">[],
  verifiedField?: { app: string; name: string }
): boolean {
  let actions = 0;
  for (const step of steps) {
    // Parallel calls, failures, approvals and unrelated tools still need an answer.
    if (step.toolCalls.length !== 1 || step.toolResults.length !== 1) return false;
    const { toolName, input, output } = step.toolResults[0];
    if (toolName === "open_desktop_target" && !actions) {
      // The scoped launcher can return the already-running app's observation.
      if (request.kind !== "open" && typeof output === "string") continue;
      if (
        !output ||
        typeof output !== "object" ||
        !("kind" in output) ||
        output.kind !== "app" ||
        !("opened" in output) ||
        typeof output.opened !== "string" ||
        output.opened.toLowerCase() !== (request.app ?? buttons[0]?.app)?.toLowerCase()
      )
        return false;
    } else if (
      toolName === "desktop_action" &&
      request.kind !== "open" &&
      input &&
      typeof input === "object" &&
      "action" in input
    ) {
      if (input.action === "observe" && typeof output === "string") continue;
      if (input.action !== "act") return false;
      actions++;
    } else return false;
  }
  if (request.kind === "open") return steps.length === 1;
  if (request.kind === "type")
    return (
      actions === 1 &&
      verifiedField?.app.toLowerCase() === request.app.toLowerCase() &&
      verifiedField.name.toLowerCase() === request.field.toLowerCase()
    );
  return actions === buttons.length && clickedRequestedButtons(request, buttons);
}

// A completed batch proves only its own steps. Keep this separate from the
// retryable claim check: repeating even one successful click can be destructive.
export function requestedClickSequence(text: string): number {
  if (text.length > MAX_CHECKED_CHARS) return 0;
  const request = text.replace(QUOTED, '""').trim();
  if (!/^(?:(?:can|would|could) you )?(?:please,? )?click\s/i.test(request)) return 0;
  if (/\b(?:if|unless|instead|or)\b/i.test(request)) return 0;
  const next = request.match(/\bthen\s+click\s/gi);
  return next ? next.length + 1 : 0;
}

export function confirmedClicks(call: ToolCallInfo): number {
  if (call.name !== "desktop_action" || call.status !== "completed" || call.failed) return 0;
  const data = call.metadata;
  if (!data || Array.isArray(data) || data.preview || data.pendingConfirmation) return 0;
  const count = data.completedSteps;
  if (typeof count !== "number" || !Number.isInteger(count) || count < 1) return 0;
  try {
    const { action, steps } = JSON.parse(call.arguments);
    if (action === "act" && Array.isArray(steps)) {
      return steps.slice(0, count).filter((step) => step?.type === "click").length;
    }
  } catch {
    // Missing or malformed arguments cannot establish what was clicked.
  }
  return 0;
}

export function claimsClickSequence(text: string, single = false): boolean {
  if (text.length > MAX_CHECKED_CHARS) return false;
  const reply = ownWords(text, false).trim();
  if (/\b(?:but|however|couldn['’]t|can['’]t|cannot|not|failed|unable|stopped|only)\b/i.test(reply))
    return false;
  return (
    (single &&
      (/(?:^|[.!?\n])\W*(?:i(?:['’]ve| have)?\s+)?(?:successfully\s+)?clicked\b/i.test(reply) ||
        /\b(?:was|has been) (?:successfully )?clicked\b/i.test(reply))) ||
    /^\W*(?:all done|done|completed|both (?:steps|buttons) (?:completed|clicked))\W*$/i.test(
      reply
    ) ||
    /^\W*(?:i(?:['’]ve| have)?\s+)?(?:successfully\s+)?clicked\s+(?:both\b|[^.!?\n]*?\bthen\b)/i.test(
      reply
    )
  );
}

export interface ClaimContext {
  /** Calls of this turn, not ones a regenerate carried over. */
  turnCalls: ReadonlyArray<ToolCallInfo>;
  /** Calls recorded for earlier turns, and those a regenerate carried over. */
  earlierCalls: ReadonlyArray<ToolCallInfo>;
  /** Whether this conversation offers the tool. */
  isOffered: (toolName: string) => boolean;
  /** The user's request and the text they selected. */
  request: { text: string; selectedText?: string };
}

/**
 * The final answer claims, in its own voice, an action of a kind a tool here
 * can do, and no result backs it. Any claim is backed by a call of its kind in
 * this turn; a report ("it was sent", or any claim answering "did you send
 * it?") also by one recorded for an earlier turn, which went to whoever it
 * names. A claim whose words are the user's (their request or selection) or a
 * tool call's payload is no claim.
 */
export function isUnbackedClaim(
  text: string,
  { turnCalls, earlierCalls, isOffered, request }: ClaimContext
): boolean {
  // Claims sit in short replies, and the matching runs on the renderer's main
  // thread: a long one is left alone rather than blocking the chat.
  if (text.length > MAX_CHECKED_CHARS) return false;
  if (asksOnlyForTranslation(request.text)) return false;
  const theirWords = normalize(
    [request.text, request.selectedText ?? "", ...turnCalls.flatMap(argumentText)].join("\n")
  );
  const asksIfDone = ASKS_IF_DONE.test(request.text);
  const lookedUp = turnCalls.some(
    (call) => call.status === "completed" && READ_TOOLS.has(call.name)
  );
  return claimsIn(text, ASKS_TO_WRITE.test(request.text)).some(
    ({ kind, report, thirdPerson, destination, phrase }) => {
      const { tools, did } = KINDS[kind];
      if (!tools.some(isOffered) || theirWords.includes(phrase)) return false;
      if (thirdPerson && lookedUp) return false;
      // A connector call that asked to connect first backs the connect too.
      const ofKind = (call: ToolCallInfo) =>
        (kind === "connect" || tools.includes(call.name)) && did(call);
      if (turnCalls.some(ofKind)) return false;
      return (
        !(report || asksIfDone) ||
        !earlierCalls.some((call) => ofKind(call) && wentTo(call, destination))
      );
    }
  );
}
