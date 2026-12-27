const STRIPPED_KEYS = new Set(["psmodulepath", "psexecutionpolicypreference"]);

// Windows PowerShell 5.1 started with PowerShell 7's PSModulePath loads PowerShell 7's
// copies of its built-in modules, which don't work in 5.1 (Expand-Archive extracts
// nothing and exits 0, Get-Acl fails to load). Dropping PSModulePath lets 5.1 build
// its own default path, and dropping PSExecutionPolicyPreference keeps a parent
// session's execution policy override from affecting inline commands. Extra keys
// replace inherited entries case-insensitively so CreateProcessW never receives
// duplicate names with different casing.
function windowsPowerShellEnv(extra = {}, env = process.env) {
  const overridden = new Set(Object.keys(extra).map((key) => key.toLowerCase()));
  const result = {};
  for (const [key, value] of Object.entries(env)) {
    const lower = key.toLowerCase();
    if (!STRIPPED_KEYS.has(lower) && !overridden.has(lower)) {
      result[key] = value;
    }
  }
  for (const [key, value] of Object.entries(extra)) {
    if (value !== undefined) result[key] = value;
  }
  return result;
}

module.exports = { windowsPowerShellEnv };
