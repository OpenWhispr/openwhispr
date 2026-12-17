const { renderOAuthResultPage } = require("./connectors/oauthResultPage");

// The page the browser shows once a calendar's sign-in returns to the loopback
// server, served by that server, so connecting a calendar never goes through
// openwhispr.com. `provider` is "googleCalendar" or "microsoftCalendar"; the copy
// is read when the page is shown, since the language may change meanwhile.
function calendarResultPage(provider, { t } = {}) {
  return ({ ok }) => {
    // Loaded only when a page is shown, so requiring this module stays cheap.
    const translate = t ?? ((key) => require("./i18nMain").i18nMain.t(key));
    const copy = (key) => translate(`integrations.${provider}.browser.${key}`);
    return renderOAuthResultPage({
      ok,
      title: copy(ok ? "connectedTitle" : "failedTitle"),
      body: copy(ok ? "connectedBody" : "failedBody"),
    });
  };
}

module.exports = { calendarResultPage };
