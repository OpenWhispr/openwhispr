package com.openwhispr.dictation

import android.content.Context
import android.view.InputDevice
import android.view.KeyEvent

/** The only keyboard data saved is the combination explicitly confirmed in Settings. */
internal class DictationShortcut private constructor(val code: Int, val modifiers: Int) {
  val label: String get() = buildList {
    if (modifiers and KeyEvent.META_CTRL_ON != 0) add("Ctrl")
    if (modifiers and KeyEvent.META_ALT_ON != 0) add("Alt")
    if (modifiers and KeyEvent.META_SHIFT_ON != 0) add("Shift")
    if (modifiers and KeyEvent.META_META_ON != 0) add("Meta")
    add(when (code) {
      KeyEvent.KEYCODE_SPACE -> "Space"
      else -> KeyEvent.keyCodeToString(code).removePrefix("KEYCODE_")
    })
  }.joinToString(" + ")

  fun matches(key: Int, normalizedModifiers: Int) =
    code == key && modifiers == (normalizedModifiers and MODIFIERS)

  companion object {
    private const val KEY = "dictationShortcut"
    private const val COMMAND = KeyEvent.META_CTRL_ON or KeyEvent.META_ALT_ON or KeyEvent.META_META_ON
    // Use the normalized, side-independent bits. Extra Fn or Sym must not trigger a match.
    private const val MODIFIERS = COMMAND or KeyEvent.META_SHIFT_ON or KeyEvent.META_FUNCTION_ON or KeyEvent.META_SYM_ON
    val suggested = DictationShortcut(KeyEvent.KEYCODE_D, KeyEvent.META_CTRL_ON or KeyEvent.META_ALT_ON)

    fun supported(code: Int) = code in KeyEvent.KEYCODE_A..KeyEvent.KEYCODE_Z ||
      code in KeyEvent.KEYCODE_0..KeyEvent.KEYCODE_9 || code == KeyEvent.KEYCODE_SPACE ||
      code in KeyEvent.KEYCODE_F1..KeyEvent.KEYCODE_F12

    fun fromKey(code: Int, normalizedModifiers: Int): DictationShortcut? {
      if (!supported(code)) return null
      val mods = normalizedModifiers and MODIFIERS
      if (mods and (KeyEvent.META_FUNCTION_ON or KeyEvent.META_SYM_ON) != 0) return null
      if (mods and COMMAND == 0 && code !in KeyEvent.KEYCODE_F1..KeyEvent.KEYCODE_F12) return null
      return DictationShortcut(code, mods)
    }

    fun physical(event: KeyEvent) = event.deviceId >= 0 && event.isFromSource(InputDevice.SOURCE_KEYBOARD) &&
      event.flags and KeyEvent.FLAG_SOFT_KEYBOARD == 0

    private fun preferences(context: Context) =
      context.getSharedPreferences(DictationService.PREFERENCES, Context.MODE_PRIVATE)

    fun read(context: Context): DictationShortcut? {
      val value = preferences(context).getString(KEY, null) ?: return null
      val code = value.substringBefore(':').toIntOrNull() ?: return null
      val mods = value.substringAfter(':', "").toIntOrNull() ?: return null
      return fromKey(code, mods)
    }

    fun save(context: Context, shortcut: DictationShortcut?) {
      preferences(context).edit().putString(KEY, shortcut?.let { "${it.code}:${it.modifiers}" }).apply()
      InsertionService.instance?.reloadShortcut()
    }
  }
}

/** Consume the matching key's repeats and release even if the modifiers were released first.
 * Modifier keys themselves and all unrelated events continue to the focused app. */
internal class ShortcutPress {
  private val heldKeys = mutableMapOf<Int, Int>()
  val held get() = heldKeys.isNotEmpty()
  fun clear() = heldKeys.clear()

  fun handle(shortcut: DictationShortcut?, source: Int, code: Int, modifiers: Int,
             action: Int, repeat: Int, trigger: () -> Boolean): Boolean {
    val sameKey = heldKeys[source] == code
    if (action == KeyEvent.ACTION_UP) {
      if (sameKey) heldKeys.remove(source)
      return sameKey
    }
    if (action != KeyEvent.ACTION_DOWN) return false
    if (repeat != 0) return sameKey
    // A disconnected keyboard can lose its release. A fresh down starts a new press.
    if (sameKey) heldKeys.remove(source)
    if (shortcut?.matches(code, modifiers) != true || !trigger()) return false
    heldKeys[source] = code
    return true
  }
}
