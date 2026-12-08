// Environment for a Windows PowerShell 5.1 child. A PowerShell 7 parent puts
// its own module folders first in PSModulePath, so 5.1 would load PS7 modules
// (Get-Acl, Expand-Archive) that fail there. Without it, 5.1 rebuilds its own.
function windowsPowerShellEnv(extra = {}) {
  const env = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (key.toUpperCase() !== "PSMODULEPATH") env[key] = value;
  }
  return { ...env, ...extra };
}

module.exports = { windowsPowerShellEnv };
