const fs = require("fs");
const path = require("path");
const { app } = require("electron");
const debugLogger = require("./debugLogger");

const completedPath = () => path.join(app.getPath("userData"), ".onboarding-completed");
const completedTmpPath = () => path.join(app.getPath("userData"), ".onboarding-completed.tmp");
// Written as onboarding finishes, also by builds from before the marker above.
const bundleMigratedPath = () => path.join(app.getPath("userData"), ".bundle-migrated");

function readMarker() {
  try {
    const marker = JSON.parse(fs.readFileSync(completedPath(), "utf8"));
    return { completed: true, authSkipped: marker?.authSkipped === true };
  } catch (error) {
    if (error.code === "ENOENT") return null;
    // Only finishing onboarding creates the file, so a damaged one still counts.
    debugLogger.warn(
      "Onboarding completion marker unreadable",
      { error: error.message },
      "onboardingState"
    );
    return { completed: true, authSkipped: false };
  }
}

// A database and a .env are no proof of a finished onboarding: a first launch
// writes both (the .env with its default hotkey) before the user sees a step.
// The older file doesn't say whether the user had an account, so it reads as
// one, and the sign-in screen it leads to still offers going on without.
function getOnboardingState() {
  return (
    readMarker() ?? {
      completed: fs.existsSync(bundleMigratedPath()),
      authSkipped: false,
    }
  );
}

function markOnboardingCompleted({ authSkipped }) {
  if (readMarker()?.authSkipped === authSkipped) return;
  const tmp = completedTmpPath();
  try {
    fs.writeFileSync(tmp, JSON.stringify({ authSkipped }), { mode: 0o600 });
    fs.renameSync(tmp, completedPath());
  } catch (error) {
    debugLogger.warn(
      "Failed to save the onboarding completion marker",
      { error: error.message },
      "onboardingState"
    );
  }
}

function clearOnboardingCompleted() {
  for (const file of [completedPath(), completedTmpPath(), bundleMigratedPath()]) {
    fs.rmSync(file, { force: true });
  }
}

module.exports = { getOnboardingState, markOnboardingCompleted, clearOnboardingCompleted };
