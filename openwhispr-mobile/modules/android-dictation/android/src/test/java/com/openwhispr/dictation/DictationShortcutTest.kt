package com.openwhispr.dictation

import android.view.KeyEvent.*
import org.junit.Assert.*
import org.junit.Test

class DictationShortcutTest {
  private val shortcut = DictationShortcut.suggested
  private val ctrlAlt = META_CTRL_ON or META_ALT_ON
  private val press = ShortcutPress()
  private var toggles = 0
  private fun key(code: Int = KEYCODE_D, mods: Int = ctrlAlt, action: Int = ACTION_DOWN,
                  repeat: Int = 0, device: Int = 1, available: Boolean = true): Boolean =
    press.handle(shortcut, device, code, mods, action, repeat) {
      if (available) toggles++
      available
    }

  @Test fun suggestionIgnoresLockAndSideBitsButRequiresTheExactModifiers() {
    assertTrue(shortcut.matches(KEYCODE_D, ctrlAlt or META_CTRL_LEFT_ON or META_ALT_RIGHT_ON or META_CAPS_LOCK_ON))
    for (other in listOf(0, META_CTRL_ON, META_ALT_ON, ctrlAlt or META_SHIFT_ON,
        ctrlAlt or META_META_ON, ctrlAlt or META_FUNCTION_ON, ctrlAlt or META_SYM_ON)) {
      assertFalse(shortcut.matches(KEYCODE_D, other))
    }
    assertFalse(shortcut.matches(KEYCODE_A, ctrlAlt))
  }

  @Test fun ordinaryTypingAndSystemControlsCannotBeBound() {
    for (code in listOf(KEYCODE_SPACE, KEYCODE_A, KEYCODE_Z, KEYCODE_0, KEYCODE_9)) {
      assertNull(DictationShortcut.fromKey(code, 0))
      assertNull(DictationShortcut.fromKey(code, META_SHIFT_ON))
      assertNotNull(DictationShortcut.fromKey(code, META_CTRL_ON or META_SHIFT_ON))
      assertNotNull(DictationShortcut.fromKey(code, META_META_ON))
    }
    for (code in listOf(KEYCODE_HOME, KEYCODE_BACK, KEYCODE_VOLUME_UP, KEYCODE_CTRL_RIGHT, KEYCODE_POWER))
      assertNull(DictationShortcut.fromKey(code, ctrlAlt))
    assertNull(DictationShortcut.fromKey(KEYCODE_D, ctrlAlt or META_FUNCTION_ON))
    assertNotNull(DictationShortcut.fromKey(KEYCODE_F8, 0))
  }

  @Test fun repeatAndReleaseAreConsumedWithoutASecondToggleEvenIfModifiersLiftFirst() {
    assertFalse(key(KEYCODE_CTRL_LEFT))
    assertFalse(key(KEYCODE_ALT_LEFT))
    assertTrue(key())
    assertTrue(key(repeat = 1))
    assertFalse(key(KEYCODE_ALT_LEFT, META_CTRL_ON, ACTION_UP))
    assertTrue(key(mods = 0, repeat = 3))
    assertFalse(key(device = 2, action = ACTION_UP))
    assertTrue(key(mods = 0, action = ACTION_UP, available = false))
    assertFalse(press.held)
    assertEquals(1, toggles)
    assertTrue(key())
    assertTrue(key(action = ACTION_UP))
    assertEquals(2, toggles)
  }

  @Test fun aSecondKeyboardDoesNotStealTheFirstRelease() {
    assertTrue(key())
    assertTrue(key(device = 2))
    assertTrue(key(action = ACTION_UP))
    assertTrue(press.held)
    assertTrue(press.handle(null, 2, KEYCODE_D, 0, ACTION_UP, 0) { error("release") })
    assertFalse(press.held)
  }

  @Test fun losingAKeyboardCannotLeaveTheFilterEnabled() {
    assertTrue(key())
    press.clear()
    assertFalse(press.held)
    assertFalse(key(action = ACTION_UP))
  }

  @Test fun disabledHiddenOrUnmatchedKeysPassThroughIncludingTheirRelease() {
    assertFalse(press.handle(null, 1, KEYCODE_D, ctrlAlt, ACTION_DOWN, 0) { error("disabled") })
    assertFalse(key(available = false))
    assertFalse(key(repeat = 1))
    assertFalse(key(action = ACTION_UP))
    assertFalse(key(KEYCODE_A))
    assertFalse(key(KEYCODE_A, action = ACTION_UP))
    assertFalse(key(action = -1))
    assertEquals(0, toggles)
  }
}
