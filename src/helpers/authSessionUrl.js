// Better Auth adds /api/auth only when the configured base URL has no path.
function getSessionUrl(authUrl) {
  const url = new URL(authUrl);
  const basePath = url.pathname.replace(/\/+$/, "") || "/api/auth";
  url.pathname = `${basePath}/get-session`;
  return url.href;
}

module.exports = { getSessionUrl };
