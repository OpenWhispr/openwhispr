// What kind of writing a dictation is, judged from the app it goes into, so
// Tone & Style can apply the tone the user picked for it: "personal" messages,
// "work" messages, "email", or "other" for every app not listed here.
//
// App identities match by whole token or phrase, never bare substring. The
// identity per platform:
//   macOS:   the app's name + bundle id ("Mail com.apple.mail"); the name is
//            localized (WeChat is 微信 on a Chinese system), so apps that
//            translate it are listed by their bundle id's token too
//   Windows: the exe name + window class ("OUTLOOK.EXE rctrl_renwnd32")
//   Linux:   the WM_CLASS or app id ("org.telegram.desktop")
// A browser is judged by its page instead: the host when macOS accessibility
// exposes the page URL and it's a listed site, otherwise the site name its
// window title ends with ("Inbox (3) - me@gmail.com - Gmail - Google Chrome").

const APP_SIGNATURES = {
  personal: [
    "whatsapp",
    "telegram",
    "telegramdesktop",
    "keepcoder",
    "messages",
    "mobilesms",
    "phoneexperiencehost",
    "signal",
    "messenger",
    "instagram",
    "facebook",
    "wechat",
    "weixin",
    "xinwechat",
    "naver.line",
    "line.exe",
    "viber",
    "kakaotalk",
    "kakaotalkmac",
    "discord",
    "beeper",
    "threema",
    "zalo",
  ],
  work: [
    "slack",
    "teams",
    "msteams",
    "teams-for-linux",
    "google chat",
    "linkedin",
    "mattermost",
    "rocket.chat",
    "rocketchat",
    "zulip",
    "webex",
    "zoom",
    "zoom.us",
    "lark",
    "feishu",
    "dingtalk",
    "dingtalkmac",
    "wxwork",
    "wecom",
    "weworkmac",
    "chanty",
    "flock",
    "pumble",
    "ringcentral",
  ],
  email: [
    "mail",
    "outlook",
    "olk",
    "hxoutlook",
    "gmail",
    "superhuman",
    "spark",
    "airmail",
    "thunderbird",
    "betterbird",
    "mimestream",
    "hey",
    "protonmail",
    "canarymail",
    "postbox",
    "em client",
    "mailclient",
    "mailspring",
    "evolution",
    "geary",
    "kmail",
    "kmail2",
    "bluemail",
    "missive",
    "shortwave",
    "tutanota",
  ],
};

const BROWSER_SIGNATURES = [
  "chrome",
  "chromium",
  "safari",
  "firefox",
  "msedge",
  "microsoft edge",
  "microsoft-edge",
  "arc",
  "brave",
  "opera",
  "vivaldi",
  "zen",
  "orion",
  "dia",
  "comet",
  "librewolf",
  "waterfox",
  "floorp",
  "thorium",
  "yandex",
  "duckduckgo",
  "sidekick",
];

// Hosts match exactly or as a parent domain ("app.slack.com" ends in "slack.com").
const SITE_HOSTS = {
  personal: [
    "whatsapp.com",
    "telegram.org",
    "instagram.com",
    "messenger.com",
    "facebook.com",
    "x.com",
    "twitter.com",
    "discord.com",
    "messages.google.com",
    "snapchat.com",
  ],
  work: [
    "slack.com",
    "teams.microsoft.com",
    "teams.live.com",
    "teams.cloud.microsoft",
    "chat.google.com",
    "linkedin.com",
    "zoom.us",
  ],
  email: [
    "mail.google.com",
    "outlook.live.com",
    "outlook.office.com",
    "outlook.office365.com",
    "outlook.cloud.microsoft",
    "mail.yahoo.com",
    "mail.proton.me",
    "app.fastmail.com",
    "mail.superhuman.com",
    "app.hey.com",
    "mail.zoho.com",
    "mail.aol.com",
    "app.tuta.com",
  ],
};

// The site name a page title ends with, compared whole after normalizing.
const SITE_TITLES = {
  personal: [
    "whatsapp",
    "whatsapp business",
    "telegram",
    "telegram web",
    "instagram",
    "messenger",
    "facebook",
    "x",
    "discord",
    "google messages",
    "messages for web",
    "phone link",
  ],
  work: ["slack", "microsoft teams", "google chat", "linkedin", "zoom"],
  email: [
    "gmail",
    "outlook",
    "yahoo mail",
    "proton mail",
    "fastmail",
    "superhuman",
    "hey",
    "zoho mail",
    "icloud mail",
  ],
};

const CATEGORIES = ["email", "work", "personal"];

const escapeRegExp = (text) => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const tokenPattern = (entry) => new RegExp(`(?:^|[^a-z0-9])${escapeRegExp(entry)}(?:$|[^a-z0-9])`);

const APP_PATTERNS = Object.fromEntries(
  CATEGORIES.map((category) => [category, APP_SIGNATURES[category].map(tokenPattern)])
);
// Apps judged by their window title rather than their own identity: browsers,
// and on Windows the frame host every UWP app (WhatsApp, Phone Link) runs in,
// whose title is the app's name.
const TITLE_JUDGED_PATTERNS = [...BROWSER_SIGNATURES, "applicationframehost"].map(tokenPattern);
const BROWSER_PATTERNS = BROWSER_SIGNATURES.map(tokenPattern);

// Every Chromium and Electron window on Windows has this class, so "chrome"
// inside it says nothing about the app.
const CHROMIUM_WINDOW_CLASS = /chrome_widgetwin_\d+/g;

// A title segment that is the browser's own name, as a whole segment, so a
// page such as "gmail - Brave Search" keeps its words.
const BROWSER_TITLE_NAME =
  /^(?:google chrome|chromium|microsoft edge|mozilla firefox|firefox|librewolf|waterfox|floorp|zen browser|brave|opera|vivaldi|thorium|yandex)(?: private browsing| \(.*\))?$/;
const TITLE_SEPARATOR = /\s[-\u2013\u2014|\u00b7\u2022/]\s/;
const ZERO_WIDTH = /[\u200b-\u200f\u202a-\u202e\ufeff]/g;

function normalizeSignature(appSignature) {
  return String(appSignature || "")
    .toLowerCase()
    .replace(ZERO_WIDTH, "")
    .replace(CHROMIUM_WINDOW_CLASS, " ");
}

function matchApp(signature) {
  return CATEGORIES.find((category) =>
    APP_PATTERNS[category].some((pattern) => pattern.test(signature))
  );
}

// The browser's name ends the title, or comes just before the profile Chrome
// on macOS appends after it.
function withoutBrowserName(segments) {
  const last = segments.length - 1;
  if (BROWSER_TITLE_NAME.test(segments[last])) return segments.slice(0, last);
  if (last > 0 && BROWSER_TITLE_NAME.test(segments[last - 1])) return segments.slice(0, last - 1);
  return segments;
}

function matchHost(urlHost) {
  const host = urlHost.toLowerCase().replace(/^www\./, "");
  return CATEGORIES.find((category) =>
    SITE_HOSTS[category].some((site) => host === site || host.endsWith(`.${site}`))
  );
}

// Whether a host carries a site name's brand, its first word, as a label:
// "icloud mail" on www.icloud.com, "yahoo mail" on mail.yahoo.co.uk.
function hostCarriesSite(urlHost, siteName) {
  return urlHost.toLowerCase().split(/[.-]/).includes(siteName.split(" ")[0]);
}

function extractTitleSegments(windowTitle) {
  if (!windowTitle) return [];
  const title = String(windowTitle).toLowerCase().replace(ZERO_WIDTH, "");
  return withoutBrowserName(title.split(TITLE_SEPARATOR).map((segment) => segment.trim()))
    .map((segment) =>
      segment
        .replace(/^\(\d+\+?\)\s*/, "")
        .replace(/\sand \d+ more (?:pages?|tabs?)$/, "")
        .trim()
    )
    .filter(Boolean);
}

function extractTitleCandidates(windowTitle) {
  if (!windowTitle) return [];
  const title = String(windowTitle).toLowerCase().replace(ZERO_WIDTH, "");
  const segments = extractTitleSegments(windowTitle);
  return segments.slice(title.endsWith("microsoft edge") ? -2 : -1);
}

// The site name is the last segment of the page title; Edge may put a profile
// name after it, so there the segment before counts too. Whole-segment
// equality keeps a page that merely mentions a site name out.
function matchTitle(windowTitle, accepts = () => true) {
  const candidates = extractTitleCandidates(windowTitle);
  return (
    CATEGORIES.find((category) =>
      candidates.some((segment) => SITE_TITLES[category].includes(segment) && accepts(segment))
    ) ?? "other"
  );
}

/**
 * @param {{ appSignature?: string, windowTitle?: string, urlHost?: string } | null} context
 * @returns {"personal" | "work" | "email" | "other"}
 */
function classifyToneAppCategory(context) {
  if (!context) return "other";
  const signature = normalizeSignature(context.appSignature);
  const app = matchApp(signature);
  if (app) return app;
  if (!TITLE_JUDGED_PATTERNS.some((pattern) => pattern.test(signature))) return "other";
  const byHost = context.urlHost && matchHost(context.urlHost);
  if (byHost) return byHost;
  if (!context.windowTitle) return "other";
  // A host not listed here (iCloud Mail is www.icloud.com) leaves it to the
  // title, but only to a site name the host itself carries: a Notion page
  // titled "Hey" or "Outlook" stays other.
  return matchTitle(
    context.windowTitle,
    (siteName) => !context.urlHost || hostCarriesSite(context.urlHost, siteName)
  );
}

function isBrowserSignature(appSignature) {
  const signature = normalizeSignature(appSignature);
  return BROWSER_PATTERNS.some((pattern) => pattern.test(signature));
}

const MAX_RULE_MATCHERS = 100;
const SITE_HOST_PATTERN =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/i;

// Site names page titles end with that the host doesn't carry, for browsers that
// don't expose the URL (Windows, Linux). SITE_TITLES covers the ones it does.
const RULE_SITE_TITLE_ALIASES = {
  "docs.google.com": ["google docs", "google sheets", "google slides"],
  "mail.google.com": ["gmail"],
  "teams.live.com": ["microsoft teams"],
  "icloud.com": ["icloud", "icloud mail"],
  "atlassian.net": ["jira", "confluence", "atlassian"],
  "x.com": ["twitter"],
  "twitter.com": ["x", "twitter"],
};

const GENERIC_SUBDOMAIN_LABELS = new Set([
  "www",
  "app",
  "web",
  "mail",
  "docs",
  "chat",
  "m",
  "mobile",
  "portal",
  "admin",
  "my",
  "go",
  "co",
  "com",
  "org",
  "net",
  "edu",
  "gov",
]);

// Only multi-tenant workspace hosts inherit parent title aliases on subdomains
// (e.g. "acme.atlassian.net" -> Jira/Confluence); distinct services like
// "gist.github.com" must not inherit "github.com" title aliases.
const MULTI_TENANT_ALIAS_DOMAINS = ["atlassian.net", "slack.com"];
const GENERIC_WEB_PREFIX_LABELS = new Set(["www", "app", "web", "m", "mobile"]);
const GITHUB_THREAD_TITLE = /^(?:pull request|issue|discussion) #\d+$/;
const GITHUB_REPO_TITLE = /^[^/\s]+\/[^/\s:]+(?::|$)/;
// Linux cuts a process name to this many characters.
const LINUX_PROCESS_NAME_LENGTH = 15;

function normalizeRuleHost(raw) {
  if (typeof raw !== "string") return "";
  const stripped = raw
    .trim()
    .toLowerCase()
    .replace(/^https?:\/\//, "")
    .replace(/^www\./, "")
    .replace(/[/?#].*$/, "")
    .replace(/:\d+$/, "")
    .replace(/\.+$/, "");
  if (!stripped) return "";
  let candidate = stripped;
  if (/[^\x00-\x7f]/.test(candidate)) {
    try {
      candidate = new URL(`https://${candidate}`).hostname.toLowerCase().replace(/^www\./, "");
    } catch {
      return "";
    }
  }
  return SITE_HOST_PATTERN.test(candidate) ? candidate : "";
}

function isWordChar(ch) {
  return Boolean(ch) && /[\p{L}\p{N}]/u.test(ch);
}

// Zero-regex whole-token match supporting Unicode letters/digits.
function containsWholeToken(haystack, needle) {
  if (!haystack || !needle) return false;
  let pos = haystack.indexOf(needle);
  while (pos !== -1) {
    const before = pos > 0 ? haystack[pos - 1] : "";
    const after = pos + needle.length < haystack.length ? haystack[pos + needle.length] : "";
    if (!isWordChar(before) && !isWordChar(after)) return true;
    pos = haystack.indexOf(needle, pos + 1);
  }
  return false;
}

// Exact whitespace-delimited token match for bundle IDs ("com.google.chrome")
// and executables ("code.exe") so dots/hyphens never cause prefix collisions.
function containsExactSpaceToken(haystack, needle) {
  if (!haystack || !needle) return false;
  let pos = haystack.indexOf(needle);
  while (pos !== -1) {
    const before = pos > 0 ? haystack[pos - 1] : "";
    const after = pos + needle.length < haystack.length ? haystack[pos + needle.length] : "";
    const beforeOk = !before || /\s/.test(before);
    const afterOk = !after || /\s/.test(after);
    if (beforeOk && afterOk) return true;
    pos = haystack.indexOf(needle, pos + 1);
  }
  return false;
}

function getSiteTitleAliases(host) {
  const listedIn = (site) => CATEGORIES.find((category) => SITE_HOSTS[category].includes(site));
  const [prefix, ...parent] = host.split(".");
  const site =
    MULTI_TENANT_ALIAS_DOMAINS.find((domain) => host.endsWith(`.${domain}`)) ??
    (!listedIn(host) && GENERIC_WEB_PREFIX_LABELS.has(prefix) ? parent.join(".") : host);
  return [
    ...(RULE_SITE_TITLE_ALIASES[site] ?? []),
    ...(SITE_TITLES[listedIn(site)] ?? []).filter((title) => hostCarriesSite(site, title)),
  ];
}

function deriveSiteBrandLabel(host) {
  const labels = host.split(".");
  if (labels.length < 2) return "";
  const hasTwoPartSuffix =
    labels.length >= 3 &&
    labels[labels.length - 2].length <= 3 &&
    labels[labels.length - 1].length === 2;
  const registrableCount = hasTwoPartSuffix ? 3 : 2;
  // Service-specific subdomains (e.g. docs.google.com, gist.github.com) must not
  // fall back to matching the root brand label ("google", "github").
  if (labels.length > registrableCount) {
    const subLabels = labels.slice(0, labels.length - registrableCount);
    if (!subLabels.every((label) => GENERIC_WEB_PREFIX_LABELS.has(label))) return "";
  }
  const candidate = labels[labels.length - registrableCount];
  if (!candidate || candidate.length < 3 || GENERIC_SUBDOMAIN_LABELS.has(candidate)) return "";
  return candidate;
}

function matchesSiteRule(context, signature, targetHost) {
  const cleanTarget = normalizeRuleHost(targetHost);
  if (!cleanTarget) return false;
  if (!BROWSER_PATTERNS.some((pattern) => pattern.test(signature))) return false;

  if (context.urlHost) {
    const actualHost = normalizeRuleHost(context.urlHost);
    return (
      Boolean(actualHost) && (actualHost === cleanTarget || actualHost.endsWith(`.${cleanTarget}`))
    );
  }

  // Fallback when urlHost isn't exposed (Windows / Linux / browsers without URL access).
  const segments = extractTitleSegments(context.windowTitle);
  const candidates = extractTitleCandidates(context.windowTitle);
  if (candidates.length === 0) return false;

  // GitHub ends many titles with the repository instead of its own name:
  // "Title · Pull Request #12 · org/repo" or "GitHub - org/repo: desc".
  if (
    cleanTarget === "github.com" &&
    segments.some(
      (segment, index) =>
        (GITHUB_THREAD_TITLE.test(segment) || (index === 0 && segment === "github")) &&
        GITHUB_REPO_TITLE.test(segments[index + 1] ?? "")
    )
  ) {
    return true;
  }

  const aliases = getSiteTitleAliases(cleanTarget);
  const brandLabel = aliases.length === 0 ? deriveSiteBrandLabel(cleanTarget) : "";
  return candidates.some(
    (segment) =>
      segment === cleanTarget || aliases.includes(segment) || (brandLabel && segment === brandLabel)
  );
}

// GNOME on Wayland only tells the process: "nautilus" for org.gnome.Nautilus,
// "telegram-deskto" for org.telegram.desktop.
function matchesProcessName(signature, appId, appName) {
  if (/\s/.test(signature)) return false;
  const labels = appId.split(".");
  const isDesktopId = labels.length > 2;
  const processName = (isDesktopId ? labels.at(-1) : appId).slice(0, LINUX_PROCESS_NAME_LENGTH);
  return signature === processName || (isDesktopId && containsWholeToken(signature, appName));
}

function matchesAppRule(context, signature, match) {
  const appId =
    typeof match.appId === "string" ? match.appId.trim().toLowerCase().slice(0, 200) : "";
  const appName =
    typeof match.appName === "string"
      ? match.appName.replace(ZERO_WIDTH, "").trim().toLowerCase().slice(0, 120)
      : "";

  if (appId) {
    if (containsExactSpaceToken(signature, appId)) return true;
    if (matchesProcessName(signature, appId, appName)) return true;
    // When an explicit appId (bundle ID, Windows .exe, or Linux WM_CLASS/binary)
    // is stored, avoid falling through to generic appName tokens on native apps
    // (e.g. "Code" must not match "code-insiders", and Apple Mail must not match
    // Proton Mail), while still allowing Windows UWP frame titles.
    return Boolean(
      appName &&
      containsWholeToken(signature, "applicationframehost") &&
      extractTitleCandidates(context.windowTitle).includes(appName)
    );
  }

  if (appName) {
    if (containsWholeToken(signature, appName)) return true;
    if (
      containsWholeToken(signature, "applicationframehost") &&
      extractTitleCandidates(context.windowTitle).includes(appName)
    ) {
      return true;
    }
  }

  return false;
}

function sanitizeRuleMatchers(matchers) {
  if (!Array.isArray(matchers) || matchers.length === 0) return [];
  const safe = [];
  const maxInspect = Math.min(matchers.length, MAX_RULE_MATCHERS * 2);
  for (let i = 0; i < maxInspect; i++) {
    if (safe.length >= MAX_RULE_MATCHERS) break;
    const entry = matchers[i];
    if (!entry || typeof entry !== "object") continue;
    const id = typeof entry.id === "string" ? entry.id.trim().slice(0, 80) : "";
    const match = entry.match;
    if (!id || !match || typeof match !== "object") continue;
    if (match.kind === "site") {
      const urlHost = normalizeRuleHost(match.urlHost);
      if (!urlHost) continue;
      safe.push({ id, match: { kind: "site", urlHost } });
    } else if (match.kind === "app") {
      const appId = typeof match.appId === "string" ? match.appId.trim().slice(0, 200) : "";
      const appName = typeof match.appName === "string" ? match.appName.trim().slice(0, 120) : "";
      if (!appId && !appName) continue;
      safe.push({
        id,
        match: {
          kind: "app",
          ...(appId ? { appId } : {}),
          ...(appName ? { appName } : {}),
        },
      });
    }
  }
  return safe;
}

// Of several matching sites, a known URL takes the most specific host. A title
// names the site but not whose workspace it is ("Board - Jira" on either of two
// atlassian.net rules), so there only a rule that covers all of them is safe.
function pickSiteRule(entries, hostKnown) {
  const within = (host, site) => host === site || host.endsWith(`.${site}`);
  return entries.find(({ match }) =>
    entries.every((other) =>
      hostKnown
        ? within(match.urlHost, other.match.urlHost)
        : within(other.match.urlHost, match.urlHost)
    )
  );
}

/**
 * Matches the focused app/window context against enabled user rules.
 * Precedence: the site rule (see pickSiteRule) > matching app rule (list order).
 * Runs inside the main process so raw window titles and URLs never leave main.
 *
 * @param {{ appSignature?: string, windowTitle?: string, urlHost?: string } | null} context
 * @param {Array<{ id: string, match: { kind: "app" | "site", appId?: string, appName?: string, urlHost?: string } }>} matchers
 * @returns {string | null}
 */
function matchAppDictationRule(context, matchers) {
  if (!context) return null;
  const safeMatchers = sanitizeRuleMatchers(matchers);
  if (safeMatchers.length === 0) return null;
  const signature = normalizeSignature(context.appSignature);

  // 1. Site rules take precedence over browser app rules.
  const siteRule = pickSiteRule(
    safeMatchers.filter(
      ({ match }) => match.kind === "site" && matchesSiteRule(context, signature, match.urlHost)
    ),
    Boolean(context.urlHost)
  );
  if (siteRule) return siteRule.id;

  // 2. Desktop app rules match in list order.
  for (const entry of safeMatchers) {
    if (entry.match.kind !== "app") continue;
    if (matchesAppRule(context, signature, entry.match)) return entry.id;
  }

  return null;
}

function resolveDictationTarget(context, matchers) {
  return {
    appCategory: classifyToneAppCategory(context),
    matchedRuleId: matchAppDictationRule(context, matchers),
  };
}

module.exports = {
  classifyToneAppCategory,
  isBrowserSignature,
  matchAppDictationRule,
  resolveDictationTarget,
  sanitizeRuleMatchers,
};
