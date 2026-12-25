// set-active-account-scope asks the auth server's get-session whose bearer is
// stored before it scopes an account. Harnesses answer that request from a
// map of bearer -> account id.
function createSessionOwners() {
  const owners = new Map();
  const lookups = [];
  return {
    owners,
    lookups,
    // Set to an async function to hold (or, by rejecting, fail) each answer.
    server: null,
    // The get-session answer for a stubbed net.fetch, or null for any other URL.
    answer(url, init) {
      if (!String(url).endsWith("/api/auth/get-session")) return null;
      const authorization = new Headers(init?.headers).get("Authorization") ?? "";
      const token = authorization.replace(/^Bearer /, "");
      lookups.push(token);
      const respond = () => {
        const owner = owners.get(token);
        const body = owner ? { session: { token }, user: { id: owner } } : null;
        return new Response(JSON.stringify(body), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      };
      return this.server ? this.server(token).then(respond) : respond();
    },
    // Electron's net stub with get-session answered ahead of whatever fetch a
    // test mocks on it (t.mock.method replaces the target's fetch).
    net(net) {
      return new Proxy(net, {
        get: (target, property, receiver) => {
          if (property !== "fetch") return Reflect.get(target, property, receiver);
          const fetch = target.fetch;
          return (url, init) => this.answer(url, init) ?? fetch(url, init);
        },
      });
    },
    // For harnesses that test something else, as ipcMain.handle's stub: a
    // scope request for an account is answered as that bearer's owner, as the
    // renderer only asks for the account its own get-session returned.
    trusting(channel, handler, getToken) {
      if (channel !== "set-active-account-scope") return handler;
      return (event, accountId, ...rest) => {
        const token = getToken();
        if (typeof accountId === "string" && token) owners.set(token, accountId);
        return handler(event, accountId, ...rest);
      };
    },
  };
}

module.exports = { createSessionOwners };
