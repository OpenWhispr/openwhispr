// Before a quit, a restart or an update install, the control panel saves what only it holds: note
// edits still waiting for their delayed save, and a recording's transcript since its last save.
// If that fails or doesn't finish, the user decides whether to lose it.
const debugLogger = require("./debugLogger");

const SAVE_LIMIT_MS = 5000;
const FINAL_SAVE_LIMIT_MS = 1500;
const SAVE_SCRIPT =
  "Promise.all([window.savePendingNoteEdits?.(), window.saveLiveTranscript?.()]).then((results) => results.every((saved) => saved !== false))";

let confirming = null;

// The quit may still be called off, so nothing may be torn down for it yet.
const isSavingBeforeQuit = () => confirming !== null;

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

  // The user chose to lose what isn't saved, so the shutdown doesn't ask again.
  let accepted = false;

  // "timeout" when the page doesn't answer in time.
  const save = async (limitMs) => {
    const page = pageToSave();
    if (!page) return "saved";
    let timer;
    try {
      return await Promise.race([
        page.webContents
          .executeJavaScript(SAVE_SCRIPT)
          .then((saved) => (saved === false ? "unsaved" : "saved")),
        new Promise((resolve) => {
          timer = setTimeout(() => resolve("timeout"), limitMs);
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
    const { response } = page?.isVisible()
      ? await showMessageBox(page, options)
      : await showMessageBox(options);
    return response === 1;
  };

  return {
    needed: () => pageToSave() !== null,

    /** False when something isn't saved and the user keeps the app open. */
    confirm() {
      confirming ??= (async () => {
        const outcome = await save(SAVE_LIMIT_MS);
        if (outcome === "saved") return true;
        debugLogger.warn("Quit with unsaved changes", { outcome });
        accepted = await quitAnyway(t("dialog.unsavedChanges.stay"));
        if (!accepted) onStay();
        return accepted;
      })().finally(() => {
        confirming = null;
      });
      return confirming;
    },

    /** What was typed or said during the shutdown, too late to keep the app open. */
    async finish() {
      let outcome = await save(FINAL_SAVE_LIMIT_MS);
      while (outcome === "unsaved" && !accepted && !(await quitAnyway(t("common.retry")))) {
        outcome = await save(FINAL_SAVE_LIMIT_MS);
      }
      if (outcome !== "saved") debugLogger.warn("Quit without its last changes", { outcome });
    },
  };
}

module.exports = { createQuitSave, isSavingBeforeQuit, SAVE_LIMIT_MS, FINAL_SAVE_LIMIT_MS };
