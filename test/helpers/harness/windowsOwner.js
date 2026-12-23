const os = require("node:os");
const { execFileSync } = require("node:child_process");

// A file created from an elevated prompt (GitHub's runners included) belongs to the
// Administrators group. For tests of checks that want the signed-in user as owner.
function ownByCurrentUser(file) {
  if (process.platform !== "win32") return;
  const account = `${process.env.USERDOMAIN}\\${os.userInfo().username}`;
  execFileSync("icacls", [file, "/setowner", account], { stdio: "pipe", windowsHide: true });
}

module.exports = { ownByCurrentUser };
