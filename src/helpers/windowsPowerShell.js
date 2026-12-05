// Windows PowerShell 5.1 started with PowerShell 7's PSModulePath loads PowerShell 7's
// copies of its built-in modules, which don't work in 5.1 (Expand-Archive extracts
// nothing and exits 0, Get-Acl fails to load). The app inherits that variable when
// it is started from a pwsh session; dropping it lets 5.1 build its own default path,
// as it does when Explorer starts the app.
function windowsPowerShellEnv(extra = {}, env = process.env) {
  const result = {};
  for (const [key, value] of Object.entries(env)) {
    if (key.toLowerCase() !== "psmodulepath") result[key] = value;
  }
  return { ...result, ...extra };
}

module.exports = { windowsPowerShellEnv };
