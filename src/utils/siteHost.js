const SITE_HOST_PATTERN =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{2,59})$/;

/**
 * The bare host of a website a user typed or a browser reported, or "" when it
 * isn't one. ESM so Settings (renderer) and main (via require(esm)) agree.
 * @param {unknown} raw
 */
export function normalizeSiteHost(raw) {
  if (typeof raw !== "string") return "";
  const bareHost = (host) => host.toLowerCase().replace(/^www\./, "");
  const host = bareHost(raw.trim().replace(/^https?:\/\//i, ""))
    .replace(/[/?#].*$/, "")
    .replace(/:\d+$/, "")
    .replace(/\.+$/, "");
  if (!/[^\x00-\x7f]/.test(host)) return SITE_HOST_PATTERN.test(host) ? host : "";
  try {
    const punycode = bareHost(new URL(`https://${host}`).hostname);
    return SITE_HOST_PATTERN.test(punycode) ? punycode : "";
  } catch {
    return "";
  }
}
