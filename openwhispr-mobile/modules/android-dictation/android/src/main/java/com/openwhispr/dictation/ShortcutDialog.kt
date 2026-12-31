package com.openwhispr.dictation

import android.app.Activity
import android.graphics.Typeface
import android.text.SpannableStringBuilder
import android.text.Spanned
import android.text.style.RelativeSizeSpan
import android.text.style.StyleSpan
import android.view.KeyEvent
import androidx.appcompat.app.AlertDialog

/** Capture the user's choice in a focused window, without enabling global filtering to set it up. */
internal object ShortcutDialog {
  fun show(activity: Activity, onClose: (String?) -> Unit): AlertDialog {
    val saved = DictationShortcut.read(activity)
    var choice = saved ?: DictationShortcut.suggested
    fun message(valid: Boolean) = SpannableStringBuilder().apply {
      append(if (valid) choice.label else activity.getString(R.string.ow_shortcut_invalid))
      setSpan(StyleSpan(Typeface.BOLD), 0, length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
      if (valid) setSpan(RelativeSizeSpan(1.2f), 0, length, Spanned.SPAN_EXCLUSIVE_EXCLUSIVE)
      append("\n\n").append(activity.getString(R.string.ow_shortcut_keys))
      append("\n\n").append(activity.getString(R.string.ow_shortcut_usage))
      if (InsertionService.instance == null) append("\n\n").append(activity.getString(R.string.ow_shortcut_accessibility))
    }

    val builder = AlertDialog.Builder(activity)
      .setTitle(R.string.ow_shortcut_title)
      .setMessage(message(true))
      .setPositiveButton(R.string.ow_shortcut_save) { _, _ -> DictationShortcut.save(activity, choice) }
      .setNegativeButton(android.R.string.cancel, null)
    if (saved != null) builder.setNeutralButton(R.string.ow_shortcut_clear) { _, _ ->
      DictationShortcut.save(activity, null)
    }
    val dialog = builder.create()
    dialog.setOnDismissListener { onClose(DictationShortcut.read(activity)?.label) }
    dialog.setOnKeyListener { _, code, event ->
      // Leave navigation, Esc, Enter, volume and other system controls to the dialog.
      if (!DictationShortcut.physical(event) || !DictationShortcut.supported(code)) return@setOnKeyListener false
      if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) {
        val candidate = DictationShortcut.fromKey(code, event.modifiers)
        if (candidate != null) choice = candidate
        dialog.setMessage(message(candidate != null))
        dialog.getButton(AlertDialog.BUTTON_POSITIVE).isEnabled = candidate != null
      }
      true
    }
    dialog.show()
    return dialog
  }
}
