const { createBoundLogin } = require("./boundLogin");

// Slack logins are user tokens the user pastes in: a Slack app they create in
// their workspace and install there gives them one under OAuth & Permissions,
// with no redirect through any server. The scopes the app needs:
const SLACK_USER_SCOPES = [
  "chat:write",
  "channels:read",
  "groups:read",
  "im:write",
  "mpim:write",
  "users:read",
  "users:read.email",
];
const EXPIRY_SKEW_MS = 60 * 1000;
// A login made by the OAuth flow of earlier builds: its PKCE refresh token
// expired 30 days after it was issued.
const REFRESH_TOKEN_TTL_MS = 30 * 24 * 60 * 60 * 1000;
// A user token posts as the user. Bot (xoxb-) and app-level (xapp-) tokens
// can't, and a rotating one (xoxe.xoxp-) expires within hours with nothing to
// refresh it, so only a plain user token is taken.
const SLACK_USER_TOKEN = /^xoxp-[A-Za-z0-9-]+$/;
const MAX_TOKEN_LENGTH = 512;
// auth.test answers that mean the token itself is no good.
const TOKEN_REFUSED = new Set([
  "invalid_auth",
  "not_authed",
  "token_revoked",
  "token_expired",
  "account_inactive",
  "not_allowed_token_type",
]);

function codedError(code) {
  return Object.assign(new Error(code), { code });
}

// Only the login a pending action was approved under may act for it.
function sameLogin(entry, binding) {
  return Boolean(
    entry &&
    binding &&
    entry.generation === binding.generation &&
    entry.credential.userId === binding.accountId &&
    entry.credential.teamId === binding.workspaceId
  );
}

function createSlackAuth({
  api,
  credentials,
  // Optional: told about a credential write that failed for a reason other
  // than a reconnect/disconnect race (disk, permission, encryption errors
  // from credentialStore) via logger.warn(message, describeError(error),
  // area). Never a token or a raw error.message.
  logger = null,
  now = Date.now,
}) {
  // Checks a pasted user token with auth.test and returns the login it makes.
  // Nothing is saved here: the connector manager saves it under the account
  // and generation that started the Connect.
  async function authorize({ token, signal } = {}) {
    const value = typeof token === "string" ? token.trim() : "";
    if (!value) throw codedError("token_missing");
    if (value.length > MAX_TOKEN_LENGTH || !SLACK_USER_TOKEN.test(value)) {
      throw codedError("token_not_user");
    }
    const identity = await api.call("auth.test", {}, { token: value });
    if (signal?.aborted) throw codedError("oauth_cancelled");
    if (!identity.ok) {
      if (identity.source === "network") throw codedError("network");
      // A 429, or Slack's own "ratelimited" in a 200.
      if (identity.errorCode === "rate_limited" || identity.errorCode === "ratelimited") {
        throw codedError("rate_limited");
      }
      throw codedError(
        TOKEN_REFUSED.has(identity.errorCode) ? "invalid_token" : "token_exchange_failed"
      );
    }
    const data = identity.data;
    if (typeof data?.user_id !== "string" || typeof data?.team_id !== "string") {
      throw codedError("token_exchange_failed");
    }
    return {
      accessToken: value,
      refreshToken: null,
      expiresAt: null,
      refreshIssuedAt: null,
      // What Slack granted, so an action that needs a scope the token lacks
      // is refused up front.
      ...(identity.scopes ? { scopes: identity.scopes } : {}),
      userId: data.user_id,
      userName: data.user,
      teamId: data.team_id,
      teamName: data.team,
      teamUrl: data.url,
      pasted: true,
      needsReconnect: false,
    };
  }

  // A pasted token never expires on its own; a login from an earlier build's
  // OAuth flow that has asks for a new token rather than a refresh.
  async function refresh(binding) {
    return login.markReconnect(binding);
  }

  const login = createBoundLogin({
    connectorId: "slack",
    credentials,
    sameLogin,
    isFresh: (credential) => !credential.expiresAt || credential.expiresAt - EXPIRY_SKEW_MS > now(),
    refresh,
    logger,
  });

  // A pasted token belongs to the user's own Slack app, so removing it here
  // only forgets it; they revoke it in Slack if they want. A login from an
  // earlier build's OAuth flow is revoked as before: with token rotation,
  // auth.revoke revokes only the token it is given, so the refresh token and
  // the access token go separately. Best effort: the local login is deleted
  // whatever Slack answers.
  async function revoke(credential) {
    if (credential?.pasted) return;
    for (const token of [credential?.refreshToken, credential?.accessToken]) {
      if (typeof token === "string" && token) await api.call("auth.revoke", {}, { token });
    }
  }

  function statusOf(credential) {
    const refreshExpired = Boolean(
      credential.refreshToken &&
      credential.refreshIssuedAt &&
      now() - credential.refreshIssuedAt > REFRESH_TOKEN_TTL_MS
    );
    return {
      connected: true,
      accountLabel: credential.userName ?? null,
      workspaceLabel: credential.teamName ?? null,
      needsReconnect: Boolean(credential.needsReconnect) || refreshExpired,
    };
  }

  return {
    authorize,
    getAccessToken: login.getAccessToken,
    markReconnect: login.markReconnect,
    revoke,
    statusOf,
  };
}

module.exports = {
  createSlackAuth,
  SLACK_USER_SCOPES,
  SLACK_USER_TOKEN,
};
