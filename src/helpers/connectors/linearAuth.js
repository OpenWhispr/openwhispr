// Linear logins (Linear spec §5.1) are personal API keys the user pastes in,
// made in Linear under Settings → Security & access, with no redirect through
// any server. A refresh only ever reads or flags the one login an action is
// bound to (createBoundLogin).
const { describeError } = require("./errorSummary");
const { createBoundLogin } = require("./boundLogin");

// Linear's personal API keys begin lin_api_. An OAuth access token
// (lin_oauth_) expires within a day with nothing here to refresh it.
const LINEAR_API_KEY = /^lin_api_[A-Za-z0-9]+$/;
const MAX_KEY_LENGTH = 512;
// Refreshing 5 minutes early kept an action of an earlier build's OAuth login
// from starting with a token that expires on the way.
const EXPIRY_SKEW_MS = 5 * 60 * 1000;
// Who the key belongs to, and to which workspace.
const IDENTITY_QUERY =
  "query LinearIdentity { viewer { id name } organization { id name urlKey } }";

function codedError(code) {
  return Object.assign(new Error(code), { code });
}

function nonEmptyString(value) {
  return typeof value === "string" && value.length > 0;
}

function identityOf(data) {
  const viewer = data?.viewer;
  const organization = data?.organization;
  if (
    !nonEmptyString(viewer?.id) ||
    !nonEmptyString(organization?.id) ||
    !nonEmptyString(organization?.urlKey)
  ) {
    return null;
  }
  return {
    userId: viewer.id,
    userName: nonEmptyString(viewer.name) ? viewer.name : null,
    organizationId: organization.id,
    organizationName: nonEmptyString(organization.name) ? organization.name : null,
    organizationUrlKey: organization.urlKey,
  };
}

// Only the login a pending action was approved under may act for it.
function sameLogin(entry, binding) {
  return Boolean(
    entry &&
    binding &&
    entry.generation === binding.generation &&
    entry.credential.userId === binding.accountId &&
    entry.credential.organizationId === binding.workspaceId
  );
}

function createLinearAuth({
  api,
  credentials,
  // Optional: told about failures worth a log line via
  // logger.warn(message, { errorName, errorCode }, area). Never a token,
  // a name or a raw error.message.
  logger = null,
  now = Date.now,
}) {
  // A pasted key needs no OAuth client, so Linear is always available.
  function isConfigured() {
    return true;
  }

  // Best effort, both tokens at once so neither waits on the other under
  // the manager's revoke deadline: the refresh token ends the grant, and the
  // access token is revoked too in case Linear only ends the token it gets.
  // revokeToken (linearApi.js) never throws, but the try/catch stays as a
  // last line of defense; either way a failed revoke is logged, by kind
  // only, never the token.
  async function revokeTokens(tokens) {
    await Promise.all(
      tokens
        .filter(({ token }) => nonEmptyString(token))
        .map(async ({ kind, token }) => {
          try {
            const result = await api.revokeToken(token);
            if (!result.ok) {
              logger?.warn("linear revoke failed", { tokenKind: kind }, "connectors");
            }
          } catch (error) {
            logger?.warn(
              "linear revoke failed",
              { tokenKind: kind, ...describeError(error) },
              "connectors"
            );
          }
        })
    );
  }

  // Checks a pasted personal API key against Linear and returns the login it
  // makes. Nothing is saved here: the connector manager saves it under the
  // account and generation that started the Connect.
  async function authorize({ token, signal } = {}) {
    const value = typeof token === "string" ? token.trim() : "";
    if (!value) throw codedError("token_missing");
    if (value.length > MAX_KEY_LENGTH || !LINEAR_API_KEY.test(value)) {
      throw codedError("invalid_token");
    }
    const identity = await api.graphql(IDENTITY_QUERY, {}, { token: value });
    if (signal?.aborted) throw codedError("oauth_cancelled");
    if (!identity.ok) {
      if (identity.errorCode === "unauthorized" || identity.errorCode === "forbidden") {
        throw codedError("invalid_token");
      }
      if (identity.errorCode === "rate_limited") throw codedError("rate_limited");
      if (identity.status === undefined) throw codedError("network");
      throw codedError("token_exchange_failed");
    }
    const who = identityOf(identity.data);
    if (!who) throw codedError("token_exchange_failed");
    return {
      accessToken: value,
      refreshToken: null,
      expiresAt: null,
      ...who,
      pasted: true,
      needsReconnect: false,
    };
  }

  // A pasted key never expires on its own. One Linear refuses (revoked, or a
  // login from an earlier build's OAuth flow that expired) asks for a new key.
  async function refresh(binding) {
    return login.markReconnect(binding);
  }

  const login = createBoundLogin({
    connectorId: "linear",
    credentials,
    sameLogin,
    isFresh: (credential) =>
      credential.expiresAt === null ||
      credential.expiresAt === undefined ||
      credential.expiresAt - EXPIRY_SKEW_MS > now(),
    refresh,
    logger,
  });

  // A pasted key is the user's own, so removing it here only forgets it;
  // they revoke it in Linear if they want. A login from an earlier build's
  // OAuth flow is revoked, best effort: the local login goes whatever Linear
  // answers.
  async function revoke(credential) {
    if (credential?.pasted) return;
    await revokeTokens([
      { kind: "refresh", token: credential?.refreshToken },
      { kind: "access", token: credential?.accessToken },
    ]);
  }

  function statusOf(credential) {
    return {
      connected: true,
      accountLabel: credential.userName ?? null,
      workspaceLabel: credential.organizationName ?? null,
      needsReconnect: Boolean(credential.needsReconnect),
    };
  }

  return {
    authorize,
    getAccessToken: login.getAccessToken,
    boundCredential: login.boundCredential,
    markReconnect: login.markReconnect,
    revoke,
    statusOf,
    isConfigured,
  };
}

module.exports = {
  createLinearAuth,
  LINEAR_API_KEY,
  EXPIRY_SKEW_MS,
};
