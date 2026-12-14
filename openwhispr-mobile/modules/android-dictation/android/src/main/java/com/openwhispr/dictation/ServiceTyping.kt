package com.openwhispr.dictation

import android.accessibilityservice.AccessibilityService
import androidx.annotation.RequiresApi

/**
 * Types words into the focused field through the accessibility service's own input connection, as a keyboard
 * would (Android 13+, flagInputMethodEditor). Kept apart from [InsertionService] so its Android 13 types never
 * reach the service's class on older Android.
 */
@RequiresApi(33)
internal object ServiceTyping {
  /**
   * Types [words] over the selection or at the caret of the field holding the service's input connection, a
   * word at a time ([InsertionPlan.typingChunks]), and returns how many pieces went in. 0 when nothing was
   * typed: no connection to a field of [pkg], or one whose text around its caret isn't the [field] the words
   * were planned for (another window of the same app, a dialog, a caret elsewhere), so the caller can paste.
   */
  fun type(service: AccessibilityService, pkg: String, field: Field, words: String): Int {
    val input = runCatching { service.inputMethod }.getOrNull() ?: return 0
    if (!input.currentInputStarted || input.currentInputEditorInfo?.packageName != pkg) return 0
    val connection = input.currentInputConnection ?: return 0
    val around = runCatching { connection.getSurroundingText(CHECK_CHARS, CHECK_CHARS, 0) }.getOrNull() ?: return 0
    val text = around.text?.toString() ?: return 0
    val selStart = around.selectionStart.coerceIn(0, text.length)
    val selEnd = around.selectionEnd.coerceIn(selStart, text.length)
    if (!InsertionPlan.sameCaret(field, text.substring(0, selStart), text.substring(selStart, selEnd))) return 0
    var typed = 0
    runCatching { InsertionPlan.typingChunks(words).forEach { connection.commitText(it, 1, null); typed++ } }
    return typed
  }

  private const val CHECK_CHARS = 64
}
