const fs = require("fs");
const path = require("path");
const { app } = require("electron");
const debugLogger = require("./debugLogger");

const ONBOARDING_COMPLETED_FILE = ".onboarding-completed";
const ONBOARDING_COMPLETED_TMP_FILE = ".onboarding-completed.tmp";

function readMarker(markerPath) {
  try {
    const raw = fs.readFileSync(markerPath, "utf8").trim();
    if (!raw) return { completed: true, authSkipped: false };
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === "object") {
        if (parsed.completed === false) return null;
        return { completed: true, authSkipped: parsed.authSkipped === true };
      }
    } catch {
      // Non-JSON sentinel contents still indicate completion.
    }
    return { completed: true, authSkipped: false };
  } catch (error) {
    if (error?.code !== "ENOENT") {
      debugLogger.warn(
        "Failed to read onboarding completion marker",
        { error: error?.message },
        "onboardingState"
      );
    }
    return null;
  }
}

function getOnboardingState(userDataPath = app.getPath("userData")) {
  const marker = readMarker(path.join(userDataPath, ONBOARDING_COMPLETED_FILE));
  if (marker) return marker;

  // Existing installs from builds before this sentinel already have both a
  // database and userData .env on disk. Recognize them when localStorage loses
  // onboardingCompleted after an update.
  const hasDb =
    fs.existsSync(path.join(userDataPath, "transcriptions.db")) ||
    fs.existsSync(path.join(userDataPath, "transcriptions-dev.db"));
  if (hasDb && fs.existsSync(path.join(userDataPath, ".env"))) {
    const hasAccountFiles =
      fs.existsSync(path.join(userDataPath, "auth-token.bin")) ||
      fs.existsSync(path.join(userDataPath, "account-scope-binding.json"));
    return { completed: true, authSkipped: !hasAccountFiles };
  }

  return { completed: false, authSkipped: false };
}

function markOnboardingCompleted(options = {}, userDataPath = app.getPath("userData")) {
  const authSkipped = options?.authSkipped === true;
  const target = path.join(userDataPath, ONBOARDING_COMPLETED_FILE);
  const existing = readMarker(target);
  if (existing?.completed === true && existing.authSkipped === authSkipped) {
    return true;
  }
  const tmp = path.join(userDataPath, ONBOARDING_COMPLETED_TMP_FILE);
  try {
    fs.mkdirSync(userDataPath, { recursive: true });
    fs.writeFileSync(
      tmp,
      JSON.stringify({
        completed: true,
        authSkipped,
        completedAt: new Date().toISOString(),
      }),
      { mode: 0o600 }
    );
    fs.renameSync(tmp, target);
    return true;
  } catch (error) {
    try {
      fs.rmSync(tmp, { force: true });
    } catch {}
    debugLogger.warn(
      "Failed to persist onboarding completion marker",
      { error: error?.message },
      "onboardingState"
    );
    return false;
  }
}

function clearOnboardingCompleted(userDataPath = app.getPath("userData")) {
  for (const name of [ONBOARDING_COMPLETED_FILE, ONBOARDING_COMPLETED_TMP_FILE]) {
    try {
      fs.rmSync(path.join(userDataPath, name), { force: true });
    } catch (error) {
      debugLogger.warn(
        "Failed to clear onboarding completion marker",
        { error: error?.message },
        "onboardingState"
      );
    }
  }
}

module.exports = {
  ONBOARDING_COMPLETED_FILE,
  ONBOARDING_COMPLETED_TMP_FILE,
  getOnboardingState,
  markOnboardingCompleted,
  clearOnboardingCompleted,
};
