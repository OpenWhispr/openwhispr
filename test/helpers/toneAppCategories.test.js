const test = require("node:test");
const assert = require("node:assert/strict");

const {
  classifyToneAppCategory,
  matchAppDictationRule,
  resolveDictationTarget,
  sanitizeRuleMatchers,
} = require("../../src/helpers/toneAppCategories");

const categoryOf = (appSignature, extra = {}) =>
  classifyToneAppCategory({ appSignature, ...extra });

// Each signature is the shape one platform hands the classifier: macOS
// "<app name> <bundle id>", Windows "<exe> <window class>", Linux "<WM_CLASS>".
test("desktop apps map to their category on every platform", () => {
  const expectations = {
    personal: [
      "WhatsApp net.whatsapp.WhatsApp",
      "Telegram ru.keepcoder.Telegram",
      "Messages com.apple.MobileSMS",
      "Signal org.whispersystems.signal-desktop",
      "Discord com.hnc.Discord",
      "LINE jp.naver.line.mac",
      // macOS names translate; the bundle id still names the app.
      "微信 com.tencent.xinWeChat",
      "카카오톡 com.kakao.KakaoTalkMac",
      "WhatsApp.exe ApplicationFrameWindow",
      "Telegram.exe Qt51517QWindowIcon",
      "LINE.exe",
      "PhoneExperienceHost.exe",
      "org.telegram.desktop",
      "signal",
    ],
    work: [
      "Slack com.tinyspeck.slackmacgap",
      "Microsoft Teams com.microsoft.teams2",
      "zoom.us us.zoom.xos",
      "slack.exe Chrome_WidgetWin_1",
      "ms-teams.exe TeamsWebView",
      "Zoom.exe ZPContentViewWndClass",
      "teams-for-linux",
      "mattermost",
      "钉钉 com.alibaba.DingTalkMac",
      "企业微信 com.tencent.WeWorkMac",
    ],
    email: [
      "Mail com.apple.mail",
      "Microsoft Outlook com.microsoft.Outlook",
      "Superhuman com.superhuman.electron",
      "Spark Desktop com.readdle.SparkDesktop",
      "Mimestream com.mimestream.Mimestream",
      "Canary Mail io.canarymail.mac",
      "Proton Mail ch.protonmail.desktop",
      "OUTLOOK.EXE rctrl_renwnd32",
      "olk.exe",
      "MailClient.exe",
      "thunderbird",
      "org.gnome.Evolution",
      "geary",
      "org.kde.kmail2",
    ],
  };
  for (const [category, signatures] of Object.entries(expectations)) {
    for (const signature of signatures) {
      assert.equal(categoryOf(signature), category, signature);
    }
  }
});

test("unlisted apps and look-alike names are other", () => {
  for (const signature of [
    "Notion notion.id",
    "Visual Studio Code com.microsoft.VSCode",
    "Google Chrome Canary com.google.Chrome.canary", // a browser with no page known
    "Notion.exe Chrome_WidgetWin_1", // the Chromium class alone isn't a browser
    "Mailchimp", // "mail" only as a whole token
    "Slackware Installer",
    "Teamspeak",
    "",
  ]) {
    assert.equal(categoryOf(signature), "other", signature);
  }
  assert.equal(classifyToneAppCategory(null), "other");
});

test("a browser is judged by the page's host", () => {
  const chrome = "Google Chrome com.google.Chrome";
  assert.equal(categoryOf(chrome, { urlHost: "mail.google.com" }), "email");
  assert.equal(categoryOf(chrome, { urlHost: "outlook.office.com" }), "email");
  assert.equal(categoryOf(chrome, { urlHost: "app.slack.com" }), "work");
  assert.equal(categoryOf(chrome, { urlHost: "openwhispr.slack.com" }), "work");
  assert.equal(categoryOf(chrome, { urlHost: "www.linkedin.com" }), "work");
  assert.equal(categoryOf(chrome, { urlHost: "web.whatsapp.com" }), "personal");
  assert.equal(categoryOf(chrome, { urlHost: "x.com" }), "personal");
  assert.equal(categoryOf(chrome, { urlHost: "github.com" }), "other");
  assert.equal(categoryOf(chrome, { urlHost: "notslack.com" }), "other");
});

test("a host that names no app leaves it to a site name the host carries", () => {
  const safari = "Safari com.apple.Safari";
  assert.equal(
    categoryOf(safari, { urlHost: "www.icloud.com", windowTitle: "iCloud Mail" }),
    "email"
  );
  assert.equal(
    categoryOf(safari, { urlHost: "mail.yahoo.co.uk", windowTitle: "Inbox - Yahoo Mail" }),
    "email"
  );
  assert.equal(
    categoryOf(safari, { urlHost: "app.slack-gov.com", windowTitle: "general - Slack" }),
    "work"
  );
  // A page whose own title is a site name doesn't make its host that site.
  assert.equal(categoryOf(safari, { urlHost: "www.notion.so", windowTitle: "Hey" }), "other");
  assert.equal(categoryOf(safari, { urlHost: "www.notion.so", windowTitle: "Outlook" }), "other");
  assert.equal(
    categoryOf(safari, { urlHost: "mail.google.com", windowTitle: "Weekly report - Notion" }),
    "email"
  );
  assert.equal(
    categoryOf(safari, { urlHost: "docs.google.com", windowTitle: "Plan - Google Docs" }),
    "other"
  );
});

test("without a host, a browser is judged by the site name its title ends with", () => {
  const cases = [
    ["Google Chrome com.google.Chrome", "Inbox (3) - me@gmail.com - Gmail", "email"],
    [
      "Google Chrome com.google.Chrome",
      "Inbox - me@gmail.com - Gmail - Google Chrome – Saket (work.com)",
      "email",
    ],
    ["chrome.exe Chrome_WidgetWin_1", "Mail - Saket Sharma - Outlook - Google Chrome", "email"],
    [
      "msedge.exe Chrome_WidgetWin_1",
      "Gmail and 4 more pages - Work - Microsoft\u200b Edge",
      "email",
    ],
    ["firefox", "engineering (Channel) - OpenWhispr - Slack — Mozilla Firefox", "work"],
    ["Arc company.thebrowser.Browser", "(5) Feed | LinkedIn", "work"],
    ["Safari com.apple.Safari", "Chat | Saket | Microsoft Teams", "work"],
    ["brave.exe Chrome_WidgetWin_1", "(3) WhatsApp - Brave", "personal"],
    ["Safari com.apple.Safari", "Home / X", "personal"],
    ["msedge.exe Chrome_WidgetWin_1", "Inbox - me@gmail.com - Gmail - Microsoft Edge", "email"],
    ["microsoft-edge", "Inbox - Gmail - Microsoft Edge", "email"],
    ["librewolf", "Inbox - Gmail \u2014 LibreWolf", "email"],
    ["Google Chrome com.google.Chrome", "Slack pricing - Google Search", "other"],
    [
      "Google Chrome com.google.Chrome",
      "Outlook paste bug · Issue #12 · org/app - Google Chrome",
      "other",
    ],
    // A page whose own title is a bare site name is still that page.
    ["Google Chrome com.google.Chrome", "outlook - Google Search - Google Chrome", "other"],
    ["Google Chrome com.google.Chrome", "Slack - Google Docs - Google Chrome", "other"],
    ["Safari com.apple.Safari", "Pixies - Hey - YouTube", "other"],
    ["firefox", "Zoom - YouTube \u2014 Mozilla Firefox", "other"],
    // A browser's name inside the page title is part of the page, not its suffix.
    ["Google Chrome com.google.Chrome", "gmail - Brave Search - Google Chrome", "other"],
    ["brave.exe Chrome_WidgetWin_1", "slack - Brave Search - Brave", "other"],
    ["Safari com.apple.Safari", "slack - Brave Search", "other"],
    ["Google Chrome com.google.Chrome", "Discord - Opera forums - Google Chrome", "other"],
    ["firefox", "Inbox - Gmail \u2014 Mozilla Firefox Private Browsing", "email"],
  ];
  for (const [appSignature, windowTitle, category] of cases) {
    assert.equal(classifyToneAppCategory({ appSignature, windowTitle }), category, windowTitle);
  }
});

test("a Windows UWP app is named by its frame's title", () => {
  const frame = "ApplicationFrameHost.exe ApplicationFrameWindow";
  assert.equal(categoryOf(frame, { windowTitle: "WhatsApp" }), "personal");
  assert.equal(categoryOf(frame, { windowTitle: "Phone Link" }), "personal");
  assert.equal(categoryOf(frame, { windowTitle: "Calculator" }), "other");
});

test("a native app's title never changes its category", () => {
  assert.equal(
    categoryOf("Visual Studio Code com.microsoft.VSCode", { windowTitle: "notes - Gmail" }),
    "other"
  );
  assert.equal(categoryOf("Slack com.tinyspeck.slackmacgap", { windowTitle: "Gmail" }), "work");
});

test("app dictation rules match desktop apps by bundle id, exe, wm_class, and UWP title", () => {
  const matchers = [
    {
      id: "r-cursor",
      match: { kind: "app", appId: "com.todesktop.230313mzl4w4u92", appName: "Cursor" },
    },
    { id: "r-term", match: { kind: "app", appId: "com.apple.Terminal", appName: "Terminal" } },
    { id: "r-code", match: { kind: "app", appId: "Code.exe", appName: "Visual Studio Code" } },
    { id: "r-wa", match: { kind: "app", appName: "WhatsApp" } },
  ];

  assert.equal(
    matchAppDictationRule({ appSignature: "Cursor com.todesktop.230313mzl4w4u92" }, matchers),
    "r-cursor"
  );
  assert.equal(
    matchAppDictationRule({ appSignature: "Terminal com.apple.Terminal" }, matchers),
    "r-term"
  );
  assert.equal(
    matchAppDictationRule({ appSignature: "Code.exe Chrome_WidgetWin_1" }, matchers),
    "r-code"
  );
  assert.equal(
    matchAppDictationRule(
      { appSignature: "ApplicationFrameHost.exe ApplicationFrameWindow", windowTitle: "WhatsApp" },
      matchers
    ),
    "r-wa"
  );
  assert.equal(matchAppDictationRule({ appSignature: "Notes com.apple.Notes" }, matchers), null);
});

test("website dictation rules match browsers by host, subdomain, and title fallback", () => {
  const matchers = [
    { id: "r-gh", match: { kind: "site", urlHost: "github.com" } },
    { id: "r-jira", match: { kind: "site", urlHost: "atlassian.net" } },
    { id: "r-docs", match: { kind: "site", urlHost: "docs.google.com" } },
  ];

  const chrome = "Google Chrome com.google.Chrome";
  assert.equal(
    matchAppDictationRule({ appSignature: chrome, urlHost: "github.com" }, matchers),
    "r-gh"
  );
  assert.equal(
    matchAppDictationRule({ appSignature: chrome, urlHost: "gist.github.com" }, matchers),
    "r-gh"
  );
  assert.equal(
    matchAppDictationRule({ appSignature: chrome, urlHost: "openwhispr.atlassian.net" }, matchers),
    "r-jira"
  );
  // Title fallback when urlHost isn't exposed (Linux, or Windows when no host is read)
  assert.equal(
    matchAppDictationRule(
      {
        appSignature: "chrome.exe Chrome_WidgetWin_1",
        windowTitle: "PR #12 - GitHub - Google Chrome",
      },
      matchers
    ),
    "r-gh"
  );
  assert.equal(
    matchAppDictationRule(
      { appSignature: "firefox", windowTitle: "Q4 Plan - Google Docs — Mozilla Firefox" },
      matchers
    ),
    "r-docs"
  );
  assert.equal(
    matchAppDictationRule(
      { appSignature: "firefox", windowTitle: "OW-42 Fix bug - Jira — Mozilla Firefox" },
      matchers
    ),
    "r-jira"
  );
  // Non-browser app never matches a site rule even if title contains GitHub
  assert.equal(
    matchAppDictationRule(
      { appSignature: "Terminal com.apple.Terminal", windowTitle: "github.com - GitHub" },
      matchers
    ),
    null
  );
});

test("resolveDictationTarget returns both category and matchedRuleId", () => {
  const matchers = [{ id: "r-slack", match: { kind: "app", appId: "com.tinyspeck.slackmacgap" } }];
  assert.deepEqual(
    resolveDictationTarget({ appSignature: "Slack com.tinyspeck.slackmacgap" }, matchers),
    { appCategory: "work", matchedRuleId: "r-slack" }
  );
  assert.deepEqual(resolveDictationTarget({ appSignature: "Mail com.apple.mail" }, matchers), {
    appCategory: "email",
    matchedRuleId: null,
  });
});

test("rule specificity: site rules beat browser app rules and deeper subdomains win", () => {
  const matchers = [
    {
      id: "r-chrome",
      match: { kind: "app", appId: "com.google.Chrome", appName: "Google Chrome" },
    },
    { id: "r-google", match: { kind: "site", urlHost: "google.com" } },
    { id: "r-docs", match: { kind: "site", urlHost: "docs.google.com" } },
  ];
  const chrome = "Google Chrome com.google.Chrome";
  assert.equal(
    matchAppDictationRule({ appSignature: chrome, urlHost: "docs.google.com" }, matchers),
    "r-docs"
  );
  assert.equal(
    matchAppDictationRule({ appSignature: chrome, urlHost: "search.google.com" }, matchers),
    "r-google"
  );
  assert.equal(
    matchAppDictationRule({ appSignature: chrome, urlHost: "example.org" }, matchers),
    "r-chrome"
  );
});

test("site rules never match UWP desktop apps and avoid generic subdomain false positives", () => {
  const matchers = [
    { id: "r-wa", match: { kind: "site", urlHost: "whatsapp.com" } },
    { id: "r-docs", match: { kind: "site", urlHost: "docs.google.com" } },
    { id: "r-gh", match: { kind: "site", urlHost: "github.com" } },
    { id: "r-jira", match: { kind: "site", urlHost: "myorg.atlassian.net" } },
    { id: "r-wiki", match: { kind: "site", urlHost: "en.wikipedia.org" } },
  ];

  // Windows UWP WhatsApp must not match a website rule.
  assert.equal(
    matchAppDictationRule(
      { appSignature: "ApplicationFrameHost.exe ApplicationFrameWindow", windowTitle: "WhatsApp" },
      matchers
    ),
    null
  );
  // Generic "- Docs" or "- en" must not falsely match docs.google.com or en.wikipedia.org.
  assert.equal(
    matchAppDictationRule(
      {
        appSignature: "chrome.exe Chrome_WidgetWin_1",
        windowTitle: "API Reference - Docs - Google Chrome",
      },
      matchers
    ),
    null
  );
  assert.equal(
    matchAppDictationRule(
      { appSignature: "chrome.exe Chrome_WidgetWin_1", windowTitle: "Home - en - Google Chrome" },
      matchers
    ),
    null
  );
  // Real GitHub PR and repo page titles without urlHost still match github.com.
  assert.equal(
    matchAppDictationRule(
      {
        appSignature: "chrome.exe Chrome_WidgetWin_1",
        windowTitle: "Add app rules · Pull Request #3858 · OpenWhispr/openwhispr - Google Chrome",
      },
      matchers
    ),
    "r-gh"
  );
  assert.equal(
    matchAppDictationRule(
      {
        appSignature: "firefox",
        windowTitle: "GitHub - OpenWhispr/openwhispr: Voice dictation — Mozilla Firefox",
      },
      matchers
    ),
    "r-gh"
  );
  // Subdomain atlassian.net rule inherits Jira/Confluence title aliases.
  assert.equal(
    matchAppDictationRule(
      { appSignature: "firefox", windowTitle: "ENG-42 Fix bug - Jira — Mozilla Firefox" },
      matchers
    ),
    "r-jira"
  );
});

test("app rules avoid bundle/exe prefix collisions, loose appName fallthrough, and non-ASCII substrings", () => {
  const matchers = [
    { id: "r-mail", match: { kind: "app", appId: "com.apple.mail", appName: "Mail" } },
    {
      id: "r-chrome",
      match: { kind: "app", appId: "com.google.Chrome", appName: "Google Chrome" },
    },
    { id: "r-code", match: { kind: "app", appId: "Code.exe", appName: "Visual Studio Code" } },
    { id: "r-wechat", match: { kind: "app", appName: "微信" } },
  ];

  // Apple Mail must not match Proton Mail via generic "Mail" token.
  assert.equal(
    matchAppDictationRule({ appSignature: "Proton Mail ch.protonmail.desktop" }, matchers),
    null
  );
  // Chrome must not match Chrome Canary or a Chrome PWA bundle id.
  assert.equal(
    matchAppDictationRule({ appSignature: "Chrome Canary com.google.Chrome.canary" }, matchers),
    null
  );
  assert.equal(
    matchAppDictationRule({ appSignature: "Linear com.google.Chrome.app.abc123" }, matchers),
    null
  );
  // Code.exe must not match code-insiders.exe or claude-code.exe.
  assert.equal(
    matchAppDictationRule({ appSignature: "code-insiders.exe Chrome_WidgetWin_1" }, matchers),
    null
  );
  // Non-ASCII whole-token match: 微信 must not match 企业微信.
  assert.equal(
    matchAppDictationRule({ appSignature: "企业微信 com.tencent.WeWorkMac" }, matchers),
    null
  );
  assert.equal(
    matchAppDictationRule({ appSignature: "微信 com.tencent.xinWeChat" }, matchers),
    "r-wechat"
  );
});

test("sanitizeRuleMatchers enforces host validity and array cap", () => {
  const bad = [
    { id: "bare-tld", match: { kind: "site", urlHost: "com" } },
    { id: "ok", match: { kind: "site", urlHost: "example.xn--p1ai" } },
  ];
  assert.deepEqual(sanitizeRuleMatchers(bad), [
    { id: "ok", match: { kind: "site", urlHost: "example.xn--p1ai" } },
  ]);
  const many = Array.from({ length: 150 }, (_, i) => ({
    id: `r-${i}`,
    match: { kind: "app", appName: `App${i}` },
  }));
  assert.equal(sanitizeRuleMatchers(many).length, 100);
  // Unicode IDNs normalize to punycode hosts cleanly.
  assert.deepEqual(
    sanitizeRuleMatchers([{ id: "idn", match: { kind: "site", urlHost: "münchen.de" } }]),
    [{ id: "idn", match: { kind: "site", urlHost: "xn--mnchen-3ya.de" } }]
  );
});

test("browser title fallback avoids false positives on search/video/subdomain pages and Linux hyphen collisions", () => {
  const siteMatchers = [
    { id: "r-gh", match: { kind: "site", urlHost: "github.com" } },
    { id: "r-gist", match: { kind: "site", urlHost: "gist.github.com" } },
    { id: "r-docs", match: { kind: "site", urlHost: "docs.google.com" } },
    { id: "r-gmail", match: { kind: "site", urlHost: "mail.google.com" } },
  ];
  const chrome = "chrome.exe Chrome_WidgetWin_1";

  // Unrelated pages mentioning GitHub must not trigger a github.com rule.
  assert.equal(
    matchAppDictationRule(
      {
        appSignature: chrome,
        windowTitle: "OpenWhispr - GitHub pricing - Google Search - Google Chrome",
      },
      siteMatchers
    ),
    null
  );
  assert.equal(
    matchAppDictationRule(
      { appSignature: chrome, windowTitle: "Tutorial - GitHub Actions - YouTube - Google Chrome" },
      siteMatchers
    ),
    null
  );
  assert.equal(
    matchAppDictationRule(
      { appSignature: chrome, windowTitle: "GitHub - Google Search - Google Chrome" },
      siteMatchers
    ),
    null
  );
  // Service subdomains (docs.google.com, mail.google.com) must not match generic "- Google" tabs.
  assert.equal(
    matchAppDictationRule(
      { appSignature: chrome, windowTitle: "Weather today - Google - Google Chrome" },
      siteMatchers
    ),
    null
  );
  // gist.github.com must not inherit github.com title aliases on generic GitHub tabs.
  assert.equal(
    matchAppDictationRule(
      { appSignature: chrome, windowTitle: "PR #12 - GitHub - Google Chrome" },
      [{ id: "r-gist", match: { kind: "site", urlHost: "gist.github.com" } }]
    ),
    null
  );
  // Linux non-dotted StartupWMClass "Code" must not collide with hyphenated variants.
  const linuxMatchers = [
    { id: "r-code", match: { kind: "app", appId: "Code", appName: "Visual Studio Code" } },
  ];
  assert.equal(matchAppDictationRule({ appSignature: "code-insiders" }, linuxMatchers), null);
  assert.equal(matchAppDictationRule({ appSignature: "claude-code" }, linuxMatchers), null);
  assert.equal(matchAppDictationRule({ appSignature: "code" }, linuxMatchers), "r-code");
});

const inChrome = (title, ...hosts) =>
  matchAppDictationRule(
    { appSignature: "chrome.exe Chrome_WidgetWin_1", windowTitle: `${title} - Google Chrome` },
    hosts.map((urlHost) => ({ id: urlHost, match: { kind: "site", urlHost } }))
  );

test("a GitHub thread title counts only beside its repository", () => {
  const github = "github.com";
  assert.equal(inChrome("Fix by sam · Pull Request #12 · acme/app", github), github);
  assert.equal(inChrome("GitHub - acme/app: A tool", github), github);
  assert.equal(inChrome("Fix login · Issue #12 · GitHub import · Settings · GitLab", github), null);
});

test("a title shared by two workspaces applies neither one's rule", () => {
  const [acme, other, all] = ["acme.atlassian.net", "other.atlassian.net", "atlassian.net"];
  assert.equal(inChrome("Board - Jira", acme), acme);
  assert.equal(inChrome("Board - Jira", acme, other), null);
  assert.equal(inChrome("Board - Jira", acme, all), all, "a rule for every workspace still holds");
});

test("sites the tone classifier knows match a rule by their title too", () => {
  for (const [title, host] of [
    ["Mail - Sam - Outlook", "outlook.office.com"],
    ["Chat | Microsoft Teams", "teams.microsoft.com"],
    ["Inbox - Yahoo Mail", "mail.yahoo.com"],
    ["Telegram Web", "web.telegram.org"],
    ["general - Acme - Slack", "app.slack.com"],
  ]) {
    assert.equal(inChrome(title, host), host);
  }
  assert.equal(inChrome("Sam - Google Chat", "docs.google.com"), null);
});

test("a site whose name is several words matches the host that joins them", () => {
  const site = "stackoverflow.com";
  assert.equal(inChrome("Newest Questions - Stack Overflow", site), site);
  assert.equal(inChrome("Avoiding a stack overflow in C - Blog", site), null);
  assert.equal(inChrome("Jobs - Stack Overflow Careers", site), null);
});

test("installed apps match the identity each platform reports", () => {
  const matches = (appSignature, appId, appName) =>
    matchAppDictationRule({ appSignature }, [{ id: "r", match: { kind: "app", appId, appName } }]);
  assert.equal(matches("WindowsTerminal.exe CASCADIA", "WindowsTerminal.exe", "Terminal"), "r");
  assert.equal(matches("olk.exe Olk Host", "olk.exe", "Outlook (new)"), "r");
  // GNOME on Wayland reports the process name, cut to 15 characters.
  assert.equal(matches("nautilus", "org.gnome.Nautilus", "Files"), "r");
  assert.equal(matches("gnome-text-edit", "gnome-text-editor", "Text Editor"), "r");
  assert.equal(matches("telegram-deskto", "org.telegram.desktop", "Telegram"), "r");
  assert.equal(matches("Proton Mail ch.protonmail.desktop", "com.apple.mail", "Mail"), null);
});
