// OpenWhispr accounts: signing in, and everything that only works signed in
// (OpenWhispr Cloud models, sync and backup, workspaces, the OpenWhispr API).
// This build runs without them by default: the app stays signed out, works on
// local models, self-hosted servers and the user's own provider keys, and never
// signs in to OpenWhispr's servers. OPENWHISPR_ACCOUNTS=on in the repository's
// .env turns them back on, for the renderer (src/vite.config.mjs defines
// __OPENWHISPR_ACCOUNTS__) and main (src/helpers/accountsSwitch.js) alike.
//
// Undefined means on: the renderer test harness and main's Node imports of
// policyRules.ts build without vite.config.mjs, so tests keep exercising the
// account features and main's local-model rules are unchanged.
declare const __OPENWHISPR_ACCOUNTS__: string | undefined;

export const ACCOUNTS_ENABLED: boolean =
  typeof __OPENWHISPR_ACCOUNTS__ === "undefined" || __OPENWHISPR_ACCOUNTS__ !== "off";
