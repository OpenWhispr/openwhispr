// Outside ASCII, punctuation, symbols (emoji), spaces and invisible characters
// never belong to a link, so they end it: CJK text puts "，密码" right after one.
const SEPARATOR = String.raw`\p{P}\p{S}\p{Z}\p{C}`;
// Latin letters, combining marks and full-width digits, "-" and "_" stay in the
// link ("/meet/josé"), so it's never cut into a shorter one that still looks
// valid. Letters of other scripts end it ("123456789会议"), unless they start a
// path segment or a query value ("/名前", "?uname=张三").
const LINK_LETTER = String.raw`\p{scx=Latin}\p{M}\uff10-\uff19`;
const FULL_WIDTH_DASH = String.raw`\uff0d\uff3f`;
// A name in a query value stays whole when it runs straight into the next
// parameter ("?uname=O’Connor&pwd=…", "?uname=Alex山田&pwd=…"): cutting it would
// drop the passcode after it.
const NAME_IN_QUERY = String.raw`(?<==[^\s"'<>&#=?]{0,200})[\p{L}\p{M}\p{N}\-.+_~%()\u2019\u30fb\u00b7\u2027\u2010\u2011\u200c\u200d${FULL_WIDTH_DASH}]{1,200}(?=&(?:amp;)?[\w.\-]{1,30}=)`;
// The URL parser reads "。", "．" and "｡" in a host as dots ("ｚｏｏｍ．ｕｓ").
const HOST_DOT = String.raw`(?<=:\/\/[^/?#\\\s"'<>]{1,253})[\u3002\uff0e\uff61](?=[\p{L}\p{N}])`;
const URL_PATTERN = new RegExp(
  String.raw`https?:\/\/(?:(?!["'<>])[!-~]|[${FULL_WIDTH_DASH}]|(?![${SEPARATOR}])[${LINK_LETTER}]` +
    String.raw`|(?<=[/=])(?:(?![${SEPARATOR}])[^\0-\x7f]|[${FULL_WIDTH_DASH}])+` +
    `|${NAME_IN_QUERY}|${HOST_DOT})+`,
  "giu"
);
// Sentence punctuation and wrapping ("(link)", "**link**", "`link`") after a link.
const TRAILING_PUNCTUATION = new Set([..."(),.;:!?[]{}|*`"]);
const OPENING_BRACKETS = { ")": "(", "]": "[", "}": "{" };
// A link that starts right after one of these sits inside the previous link
// ("?next=https://…"), and isn't the invite's, unless whitespace, a quote or an
// angle bracket came between them.
const NESTED_URL_PREFIX = /[=/?&#]/;
const URL_END = /[\s"'<>]/;
// Vendors never put full-width letters, digits or dashes in a link's path: one
// that has them was typed in full-width mode or has text glued on, and its
// meeting ID wouldn't open. The URL parser maps them to ASCII in the host, and in
// the query they only spoil a parameter, so those links are kept as they were.
const FULL_WIDTH_CHAR = /[\uff0d\uff10-\uff19\uff21-\uff3a\uff3f\uff41-\uff5a]/;
const MEETING_URL_RULES = [
  {
    hostname: "zoom.us",
    allowSubdomains: true,
    pathnamePattern: /^\/(?:j|w|my)\/[^/]+/i,
  },
  { hostname: "meet.google.com", pathnamePattern: /^\/[^/]+/ },
  {
    hostname: "teams.microsoft.com",
    pathnamePattern: /^\/(?:l\/meetup-join|meet)\/[^/]+/i,
  },
  { hostname: "teams.live.com", pathnamePattern: /^\/meet\/[^/]+/i },
  { hostname: "webex.com", allowSubdomains: true, pathnamePattern: /^\/[^/]+/ },
  { hostname: "chime.aws", pathnamePattern: /^\/[^/]+/ },
];

function isAllowedHostname(candidateHostname, allowedHostname, allowSubdomains) {
  return (
    candidateHostname === allowedHostname ||
    (allowSubdomains && candidateHostname.endsWith(`.${allowedHostname}`))
  );
}

// Keeps a closing bracket the link itself opened ("?context={…}"). Encoded
// brackets count too, both ways: "%7b…}" keeps its "}", "(…%28Ops%29)" drops its ")".
function trimTrailingPunctuation(value) {
  const brackets = { "(": 0, ")": 0, "[": 0, "]": 0, "{": 0, "}": 0 };
  for (const char of value.replace(/%(?:28|29|5b|5d|7b|7d)/gi, decodeURIComponent)) {
    if (char in brackets) brackets[char] += 1;
  }
  let end = value.length;
  while (end > 0 && TRAILING_PUNCTUATION.has(value[end - 1])) {
    const char = value[end - 1];
    const opener = OPENING_BRACKETS[char];
    if (opener && brackets[opener] >= brackets[char]) break;
    if (char in brackets) brackets[char] -= 1;
    end -= 1;
  }
  return value.slice(0, end);
}

function isMeetingUrl(value) {
  const rawPath = value.replace(/^[^:]*:\/\/[^/\\?#]*/, "").split(/[?#]/)[0];
  if (FULL_WIDTH_CHAR.test(rawPath)) return false;
  try {
    const url = new URL(value);
    return MEETING_URL_RULES.some(
      ({ hostname, allowSubdomains, pathnamePattern }) =>
        isAllowedHostname(url.hostname, hostname, allowSubdomains) &&
        pathnamePattern.test(url.pathname)
    );
  } catch {
    return false;
  }
}

export function getMeetingJoinUrl(event) {
  if (!event) return null;
  const hangoutLink = event.hangout_link?.trim();
  if (hangoutLink) return hangoutLink;
  if (!event.conference_data) return null;
  try {
    const data = JSON.parse(event.conference_data);
    const uri = data?.entryPoints
      ?.find((ep) => ep.entryPointType === "video" && ep.uri?.trim())
      ?.uri?.trim();
    return uri || null;
  } catch {
    return null;
  }
}

// Finds a meeting link in loose text (EventKit has no structured conference
// data — Zoom/Meet/Teams/Webex links live in url, location, or notes).
export function extractMeetingUrl(candidates) {
  if (!Array.isArray(candidates)) return null;
  for (const candidate of candidates) {
    if (typeof candidate !== "string") continue;
    let previousEnd = -1;
    try {
      for (const match of candidate.matchAll(URL_PATTERN)) {
        const isNested =
          previousEnd >= 0 &&
          NESTED_URL_PREFIX.test(candidate[match.index - 1]) &&
          !URL_END.test(candidate.slice(previousEnd, match.index));
        previousEnd = match.index + match[0].length;
        if (isNested) continue;
        const value = trimTrailingPunctuation(match[0]);
        if (isMeetingUrl(value)) return value;
      }
    } catch {
      // An unbroken run of millions of characters overflows the regex stack;
      // skip that text rather than fail the whole calendar sync.
    }
  }
  return null;
}
