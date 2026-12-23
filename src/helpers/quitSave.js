// Before a quit, a restart or an update install, the control panel saves what only it holds: note
// edits still waiting for their delayed save, and a recording's transcript since its last save.
// If that fails or doesn't finish, the user decides whether to lose it.
const debugLogger = require("./debugLogger");

const SAVE_LIMIT_MS = 5000;
const SAVE_SCRIPT =
  "Promise.all([window.savePendingNoteEdits?.(), window.saveLiveTranscript?.()]).then((results) => results.every((saved) => saved !== false))";

let confirming = null;
// While an exit the save allowed is under way: it isn't held or asked about again.
let leaving = false;

// The quit may still be called off, so nothing may be torn down for it yet.
const isSavingBeforeQuit = () => confirming !== null && !leaving;

/** `getPage` answers the live control panel window; `canSave` is false once the database is closed. */
function createQuitSave({ getPage, canSave, showMessageBox, t, onStay }) {
  const pageToSave = () => {
    const page = getPage();
    // A page that crashed or is still loading holds nothing.
    return page &&
      canSave() &&
      !page.webContents.isCrashed() &&
      !page.webContents.isLoadingMainFrame()
      ? page
      : null;
  };

  // The user chose to lose what isn't saved, so this exit's shutdown doesn't ask again.
  let lossAccepted = false;

  // "timeout" when the page doesn't answer in time.
  const save = async () => {
    const page = pageToSave();
    if (!page) return "saved";
    let timer;
    try {
      return await Promise.race([
        page.webContents
          .executeJavaScript(SAVE_SCRIPT)
          .then((saved) => (saved === false ? "unsaved" : "saved")),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve("timeout"), SAVE_LIMIT_MS);
        }),
      ]);
    } catch (error) {
      debugLogger.error("Saving before quit failed", { error: error.message });
      // A page that closed or crashed meanwhile has nothing left to save.
      return pageToSave() ? "unsaved" : "saved";
    } finally {
      clearTimeout(timer);
    }
  };

  const quitAnyway = async (stayLabel) => {
    const options = {
      type: "warning",
      title: t("dialog.unsavedChanges.title"),
      message: t("dialog.unsavedChanges.message"),
      detail: t("dialog.unsavedChanges.detail"),
      buttons: [stayLabel, t("dialog.unsavedChanges.quit")],
      defaultId: 0,
      cancelId: 0,
      noLink: true,
    };
    const page = getPage();
    try {
      const { response } =
        page?.isVisible() && !page.isMinimized()
          ? await showMessageBox(page, options)
          : await showMessageBox(options);
      return response === 1;
    } catch (error) {
      // An app that can neither ask nor quit would have to be killed.
      debugLogger.error("Could not ask about unsaved changes", { error: error.message });
      return true;
    }
  };

  const confirm = () => {
    confirming ??= (async () => {
      const outcome = await save();
      if (outcome === "saved") return outcome;
      debugLogger.warn("Quit with unsaved changes", { outcome });
      if (await quitAnyway(t("dialog.unsavedChanges.stay"))) return "accepted";
      onStay();
      return "stay";
    })().finally(() => {
      confirming = null;
    });
    return confirming;
  };

  return {
    /** Whether a quit starting now has to be held for the save. */
    needed: () => !leaving && pageToSave() !== null,

    lossAccepted: () => lossAccepted,

    /**
     * Saves, then runs `exit`, which quits the app. False, without running it, when something
     * isn't saved and the user keeps the app open. `discard` neither saves nor asks.
     */
    async leave(exit, { discard = false } = {}) {
      const answer = discard ? "accepted" : await confirm();
      if (answer === "stay") return false;
      leaving = true;
      lossAccepted = answer === "accepted";
      try {
        return await exit();
      } finally {
        leaving = false;
        lossAccepted = false;
      }
    },

    /** What was typed or said during the shutdown, too late to keep the app open. */
    async finish(accepted) {
      let outcome = await save();
      while (outcome !== "saved" && !accepted && !(await quitAnyway(t("common.retry")))) {
        outcome = await save();
      }
      if (outcome !== "saved") debugLogger.warn("Quit without its last changes", { outcome });
    },
  };
}

module.exports = { createQuitSave, isSavingBeforeQuit, SAVE_LIMIT_MS };
