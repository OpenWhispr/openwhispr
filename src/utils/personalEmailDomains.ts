const PERSONAL_EMAIL_DOMAINS = new Set<string>([
  "gmail.com",
  "googlemail.com",
  "outlook.com",
  "hotmail.com",
  "live.com",
  "msn.com",
  "yahoo.com",
  "yahoo.co.uk",
  "ymail.com",
  "rocketmail.com",
  "icloud.com",
  "me.com",
  "mac.com",
  "privaterelay.appleid.com",
  "private.icloud.com",
  "proton.me",
  "protonmail.com",
  "pm.me",
  "aol.com",
  "fastmail.com",
  "fastmail.fm",
  "tutanota.com",
  "tuta.io",
  "gmx.com",
  "gmx.de",
  "gmx.net",
  "mail.com",
  "zoho.com",
  "yandex.com",
  "yandex.ru",
  "duck.com",
  "hey.com",
  "qq.com",
  "163.com",
  "126.com",
  "sina.com",
]);

export function emailDomain(email: string): string {
  if (typeof email !== "string") return "";
  const trimmed = email.trim();
  const angle = /<([^<>]+)>/.exec(trimmed);
  const addr = (angle ? angle[1] : trimmed).trim();
  const at = addr.lastIndexOf("@");
  if (at === -1) return "";
  return addr
    .slice(at + 1)
    .trim()
    .toLowerCase();
}

export function isPersonalEmailDomain(domain: string): boolean {
  if (typeof domain !== "string") return false;
  return PERSONAL_EMAIL_DOMAINS.has(domain.toLowerCase());
}

// Email-privacy relays hand every user an alias on one provider domain (or a subdomain of
// it), so the domain is a crowd rather than a company. Mirrors the API's relay list.
const PRIVACY_RELAY_DOMAINS = new Set<string>([
  "mozmail.com",
  "simplelogin.com",
  "simplelogin.co",
  "simplelogin.fr",
  "simplelogin.io",
  "slmail.me",
  "slmails.com",
  "aleeas.com",
  "8shield.net",
  "8alias.com",
  "dralias.com",
  "passmail.net",
  "passmail.com",
  "passinbox.com",
  "passfwd.com",
  "anonaddy.me",
  "anonaddy.com",
  "addy.io",
]);

function isPrivacyRelayDomain(domain: string): boolean {
  const labels = domain.split(".");
  return labels.some((_, index) => PRIVACY_RELAY_DOMAINS.has(labels.slice(index).join(".")));
}

/** The address's domain when it belongs to a company, or null for personal providers. */
export function workEmailDomain(email: string | null | undefined): string | null {
  const domain = emailDomain(email ?? "");
  return domain && !isPersonalEmailDomain(domain) ? domain : null;
}

/**
 * The domain a workspace can be made discoverable to: a verified work address, never a personal
 * provider or a privacy relay. The API has the final say (its free-mail list is broader).
 */
export function discoveryEmailDomain(
  email: string | null | undefined,
  emailVerified: boolean | null | undefined
): string | null {
  if (emailVerified !== true) return null;
  const domain = workEmailDomain(email);
  return domain && !isPrivacyRelayDomain(domain) ? domain : null;
}
