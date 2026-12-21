package com.openwhispr.dictation

import org.junit.Assert.*
import org.junit.Test

class BubbleModesTest {
  @Test fun `modes travel to the pipeline by their JS names`() {
    assertEquals("dictate", BubbleMode.DICTATE.wire)
    assertEquals("write", BubbleMode.ASSISTANT.wire)
    assertEquals("translate", BubbleMode.TRANSLATE.wire)
    assertEquals("edit", BubbleMode.EDIT.wire)
    assertEquals(BubbleMode.ASSISTANT, BubbleMode.fromWire("write"))
    assertEquals(BubbleMode.DICTATE, BubbleMode.fromWire(null))
    assertEquals(BubbleMode.DICTATE, BubbleMode.fromWire("nonsense"))
  }

  @Test fun `every message the app sends has its own tab, and only Still writing has no action`() {
    for (wire in listOf("no-speech", "offline", "out-of-words", "sign-in", "key-problem", "out-of-credit", "model-needed", "failed"))
      assertTrue(wire, StatusMessage.fromWire(wire)!!.hasAction)
    assertFalse(StatusMessage.STILL_WRITING.hasAction)
    assertNull(StatusMessage.fromWire("unknown"))
  }

  @Test fun `the menu offers Edit selection only with text selected, and always ends with Settings`() {
    assertEquals(
      listOf(MenuItem.ASSISTANT, MenuItem.TRANSLATE, MenuItem.SETTINGS),
      BubbleMenuPolicy.rows(assistantOn = true, hasSelection = false, assistantBlocked = false).map { it.item },
    )
    assertEquals(
      listOf(MenuItem.ASSISTANT, MenuItem.TRANSLATE, MenuItem.EDIT, MenuItem.SETTINGS),
      BubbleMenuPolicy.rows(assistantOn = true, hasSelection = true, assistantBlocked = false).map { it.item },
    )
  }

  @Test fun `with the Assistant off the hold menu offers only Settings`() {
    val withoutSelection = BubbleMenuPolicy.rows(assistantOn = false, hasSelection = false, assistantBlocked = false)
    val withBlockedSelection = BubbleMenuPolicy.rows(assistantOn = false, hasSelection = true, assistantBlocked = true)
    assertEquals(listOf(MenuRow(MenuItem.SETTINGS, enabled = true)), withoutSelection)
    assertEquals(listOf(MenuRow(MenuItem.SETTINGS, enabled = true)), withBlockedSelection)
  }

  @Test fun `without an available assistant its rows stay greyed while Settings stays enabled`() {
    val rows = BubbleMenuPolicy.rows(assistantOn = true, hasSelection = true, assistantBlocked = true)
    assertEquals(listOf(MenuItem.ASSISTANT, MenuItem.TRANSLATE, MenuItem.EDIT, MenuItem.SETTINGS), rows.map { it.item })
    assertEquals(listOf(false, false, false, true), rows.map { it.enabled })
    assertTrue(BubbleMenuPolicy.rows(assistantOn = true, hasSelection = true, assistantBlocked = false).all { it.enabled })
  }

  @Test fun `a failed take's tab stays 7 s, the others 4 s`() {
    for (message in listOf(StatusMessage.NO_SPEECH, StatusMessage.OFFLINE, StatusMessage.FAILED, StatusMessage.OUT_OF_WORDS, StatusMessage.KEY_PROBLEM, StatusMessage.OUT_OF_CREDIT, StatusMessage.MIC_OFF))
      assertEquals(message.name, 7000L, BubbleMenuPolicy.holdFor(message))
    assertEquals(4000L, BubbleMenuPolicy.holdFor(StatusMessage.SAVED))
    assertEquals(4000L, BubbleMenuPolicy.holdFor(StatusMessage.COPIED))
    assertEquals(7000L, BubbleMenuPolicy.tabLeavesAt(0L, null, touching = false, holdMs = 7000L))
  }

  @Test fun `only a take the person's own key refused waits through a visit to the app`() {
    assertTrue(BubbleMenuPolicy.waitsForKey(StatusMessage.KEY_PROBLEM))
    assertTrue(BubbleMenuPolicy.waitsForKey(StatusMessage.OUT_OF_CREDIT))
    for (message in StatusMessage.entries.filter { it != StatusMessage.KEY_PROBLEM && it != StatusMessage.OUT_OF_CREDIT })
      assertFalse(message.name, BubbleMenuPolicy.waitsForKey(message))
  }

  @Test fun `the first-time hint shows three times until the menu has been opened`() {
    assertTrue(BubbleMenuPolicy.showsHint(menuUsed = false, timesShown = 0))
    assertTrue(BubbleMenuPolicy.showsHint(menuUsed = false, timesShown = 2))
    assertFalse(BubbleMenuPolicy.showsHint(menuUsed = false, timesShown = 3))
    assertFalse(BubbleMenuPolicy.showsHint(menuUsed = true, timesShown = 0))
  }

  @Test fun `a finger finds the row under it, not the gaps or the edges`() {
    val rows = BubbleMenuPolicy.rows(assistantOn = true, hasSelection = true, assistantBlocked = false)
    // 6 padding, 44 rows, 2 gaps: rows at 6–50, 52–96, 98–142, 144–188.
    assertNull(BubbleMenuPolicy.rowAt(3f, 50f, 208f, rows, 6f, 44f, 2f))
    assertEquals(0, BubbleMenuPolicy.rowAt(20f, 50f, 208f, rows, 6f, 44f, 2f))
    assertNull(BubbleMenuPolicy.rowAt(51f, 50f, 208f, rows, 6f, 44f, 2f))
    assertEquals(1, BubbleMenuPolicy.rowAt(60f, 50f, 208f, rows, 6f, 44f, 2f))
    assertEquals(2, BubbleMenuPolicy.rowAt(140f, 50f, 208f, rows, 6f, 44f, 2f))
    assertNull(BubbleMenuPolicy.rowAt(143f, 50f, 208f, rows, 6f, 44f, 2f))
    assertEquals(3, BubbleMenuPolicy.rowAt(160f, 50f, 208f, rows, 6f, 44f, 2f))
    assertNull(BubbleMenuPolicy.rowAt(192f, 50f, 208f, rows, 6f, 44f, 2f))
    assertNull(BubbleMenuPolicy.rowAt(20f, -1f, 208f, rows, 6f, 44f, 2f))
    assertNull(BubbleMenuPolicy.rowAt(20f, 209f, 208f, rows, 6f, 44f, 2f))
  }

  @Test fun `the Assistant rows show unless the switch or workspace turned them off`() {
    assertTrue(BubbleMenuPolicy.assistantOn(null))
    assertTrue(BubbleMenuPolicy.assistantOn("menu"))
    assertFalse(BubbleMenuPolicy.assistantOn("talk"))
    // Builds before the Assistant switch saved "Nothing"; that means Assistant off too.
    assertFalse(BubbleMenuPolicy.assistantOn("nothing"))
  }

  @Test fun `the tab stays while touched and leaves 4 s after it came out or was let go`() {
    assertEquals(4000L, BubbleMenuPolicy.tabLeavesAt(0L, null, touching = false))
    assertNull(BubbleMenuPolicy.tabLeavesAt(0L, null, touching = true))
    assertEquals(13000L, BubbleMenuPolicy.tabLeavesAt(0L, 9000L, touching = false))
  }

  @Test fun `Translate names its target, Spanish when nothing is saved`() {
    assertEquals("French", BubbleMenuPolicy.translateTarget("French"))
    assertEquals("Spanish", BubbleMenuPolicy.translateTarget(null))
    assertEquals("Spanish", BubbleMenuPolicy.translateTarget("  "))
  }

  @Test fun `hiding lasts 15 minutes`() {
    assertEquals(15 * 60 * 1000L, BubblePolicy.HIDE_FOR_MS)
  }

  @Test fun `a take the person's own key refused rests 15 minutes after their last visit to the app`() {
    assertEquals(15 * 60 * 1000L, BubblePolicy.KEY_TAKE_REST_MS)
  }

  @Test fun `the menu follows the bubble's size, within readable bounds`() {
    assertEquals(1f, BubbleMenuPolicy.menuScale(1f), 0f)
    assertEquals(1.125f, BubbleMenuPolicy.menuScale(1.125f), 0f)
    assertEquals(0.875f, BubbleMenuPolicy.menuScale(0.75f), 0f)
    assertEquals(1.25f, BubbleMenuPolicy.menuScale(1.375f), 0f)
    assertEquals(1f, BubbleMenuPolicy.menuScale(Float.NaN), 0f)
  }

  @Test fun `the open menu follows the bubble's see-through, never below 85 %`() {
    assertEquals(0.85f, BubbleMenuPolicy.menuAlpha(0.5f), 0f)
    assertEquals(0.85f, BubbleMenuPolicy.menuAlpha(0.2f), 0f)
    assertEquals(0.9f, BubbleMenuPolicy.menuAlpha(0.9f), 0f)
    assertEquals(1f, BubbleMenuPolicy.menuAlpha(1f), 0f)
    assertEquals(1f, BubbleMenuPolicy.menuAlpha(Float.NaN), 0f)
  }

  @Test fun `the keyboard redrawing after a light-dark switch keeps the hold menu open`() {
    // Any change closes it with no switch, as before.
    assertTrue(BubbleMenuPolicy.keyboardClosesMenu(true, true, topChanged = true, fieldChanged = false, sinceThemeSwitchMs = null))
    assertTrue(BubbleMenuPolicy.keyboardClosesMenu(true, true, topChanged = false, fieldChanged = true, sinceThemeSwitchMs = 5000))
    // Within the settle window a moved top or a new field id while still typing keeps it.
    assertFalse(BubbleMenuPolicy.keyboardClosesMenu(true, true, topChanged = true, fieldChanged = false, sinceThemeSwitchMs = 300))
    assertFalse(BubbleMenuPolicy.keyboardClosesMenu(true, true, topChanged = true, fieldChanged = true, sinceThemeSwitchMs = 0))
    // The keyboard going away always closes it.
    assertTrue(BubbleMenuPolicy.keyboardClosesMenu(true, false, topChanged = true, fieldChanged = true, sinceThemeSwitchMs = 300))
    // Nothing changed: nothing to close.
    assertFalse(BubbleMenuPolicy.keyboardClosesMenu(true, true, topChanged = false, fieldChanged = false, sinceThemeSwitchMs = null))
    assertTrue(BubbleMenuPolicy.keyboardClosesMenu(true, true, topChanged = true, fieldChanged = false, sinceThemeSwitchMs = BubbleMenuPolicy.THEME_SETTLE_MS))
  }

  @Test fun `a keyboard gone right after a light-dark switch is checked again before the menu closes`() {
    assertTrue(BubbleMenuPolicy.holdsKeyboardLoss(wasTyping = true, typing = false, sinceThemeSwitchMs = 900))
    assertFalse(BubbleMenuPolicy.holdsKeyboardLoss(wasTyping = true, typing = false, sinceThemeSwitchMs = null))
    assertFalse(BubbleMenuPolicy.holdsKeyboardLoss(wasTyping = true, typing = false, sinceThemeSwitchMs = BubbleMenuPolicy.THEME_SETTLE_MS))
    assertFalse(BubbleMenuPolicy.holdsKeyboardLoss(wasTyping = true, typing = true, sinceThemeSwitchMs = 900))
    assertFalse(BubbleMenuPolicy.holdsKeyboardLoss(wasTyping = false, typing = false, sinceThemeSwitchMs = 900))
  }

  @Test fun `saved text offers in-place copy when non-empty and settles after a brief copied confirmation`() {
    assertTrue(BubbleMenuPolicy.savedCanCopy("Rollout is green."))
    assertFalse(BubbleMenuPolicy.savedCanCopy(""))
    assertFalse(BubbleMenuPolicy.savedCanCopy(null))
    assertEquals(1200L, BubbleMenuPolicy.COPIED_CONFIRM_HOLD_MS)
  }
}
