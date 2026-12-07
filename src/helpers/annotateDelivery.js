// Annotate (#3634): carries out a delivery plan (annotateDeliveryPlan.js) in a
// fixed order: save the PNG, paste the image, paste the text, copy image and
// text. Each failure maps to a reason the UI translates; clipboard.js's own
// English error messages never leave this module.

const debugLogger = require("./debugLogger");
const { buildPathText } = require("./annotateDeliveryPlan");
const { saveAnnotationPng: defaultSaveAnnotationPng } = require("./annotateStorage");

function pasteFailureReason(reason) {
  return reason === "accessibility-missing" ? "accessibility" : "paste-failed";
}

function pasteErrorReason(error) {
  return error?.code === "ACCESSIBILITY_PERMISSION_REQUIRED" ? "accessibility" : "paste-failed";
}

/**
 * Returns { success, outcome, path?, reason?, fellBackToFile? }. `outcome` is
 * the plan's on success and "failed" otherwise; a file that was saved before a
 * later step failed still reports its path.
 */
async function deliverAnnotation({
  plan,
  png,
  folder,
  targetWindow = null,
  clipboardManager,
  platform = process.platform,
  saveAnnotationPng = defaultSaveAnnotationPng,
}) {
  let savedPath = null;
  const finish = (fields) => ({
    ...fields,
    ...(savedPath ? { path: savedPath } : {}),
    ...(plan.fellBackToFile ? { fellBackToFile: true } : {}),
  });
  const fail = (reason) => {
    debugLogger.warn(
      "Annotation delivery failed",
      { mode: plan.mode, reason, saved: Boolean(savedPath) },
      "annotate"
    );
    return finish({ success: false, outcome: "failed", reason });
  };

  if (plan.saveFile) {
    try {
      savedPath = saveAnnotationPng(png, { folder }).path;
    } catch (error) {
      debugLogger.warn(
        "Annotation could not be saved",
        { code: error?.code ?? null, bytes: png?.length ?? 0 },
        "annotate"
      );
      return fail("save-failed");
    }
  }

  if (plan.pasteImage) {
    let result;
    try {
      result = await clipboardManager.pasteImage(png, { targetWindow });
    } catch {
      result = { pasted: false, reason: "paste-failed" };
    }
    if (!result?.pasted) return fail(pasteFailureReason(result?.reason));
  }

  let text = "";
  if (plan.pasteText === "path" && savedPath)
    text = buildPathText(savedPath, plan.transcript, platform);
  else if (plan.pasteText === "transcript") text = plan.transcript;
  if (text) {
    try {
      const result = await clipboardManager.pasteText(text, {
        targetWindow,
        silentAccessibilityCheck: true,
      });
      if (result?.pasted === false) return fail(pasteFailureReason(result.reason));
    } catch (error) {
      return fail(pasteErrorReason(error));
    }
  }

  if (plan.copyImageAndText) {
    let result;
    try {
      result = await clipboardManager.copyImageAndText(png, plan.transcript);
    } catch {
      result = { copied: false };
    }
    if (!result?.copied) return fail("paste-failed");
  }

  return finish({ success: true, outcome: plan.outcome });
}

module.exports = { deliverAnnotation };
