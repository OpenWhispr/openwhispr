package com.openwhispr.dictation

/**
 * What a recording is for. A tap dictates; the hold menu picks the others. [wire] is the JS
 * pipeline's DictationMode (src/android/pipeline.ts).
 */
enum class BubbleMode(val wire: String) {
  DICTATE("dictate"), ASSISTANT("write"), TRANSLATE("translate"), EDIT("edit");

  companion object {
    fun fromWire(value: String?) = entries.firstOrNull { it.wire == value } ?: DICTATE
  }
}

/** The messages the status tab beside the bubble can show. Each has its own words and at most one action. */
enum class StatusMessage(val wire: String, val hasAction: Boolean) {
  STILL_WRITING("still-writing", false),
  SAVED("saved", true),
  NO_SPEECH("no-speech", true),
  OFFLINE("offline", true),
  OUT_OF_WORDS("out-of-words", true),
  MIC_OFF("mic-off", true),
  COPIED("copied", true),
  SIGN_IN("sign-in", true),
  /** The person's own provider key was refused. */
  KEY_PROBLEM("key-problem", true),
  /** The person's own provider key is out of credit. */
  OUT_OF_CREDIT("out-of-credit", true),
  MODEL_NEEDED("model-needed", true),
  FAILED("failed", true),
  /** The meeting service holds the microphone. */
  MEETING_RECORDING("meeting-recording", true);

  companion object {
    fun fromWire(value: String?) = entries.firstOrNull { it.wire == value }
  }
}

/** Why the Assistant row is greyed out. */
enum class AssistantBlock(val wire: String) {
  SIGN_IN("sign-in"), UNAVAILABLE("unavailable");

  companion object {
    fun fromWire(value: String?) = entries.firstOrNull { it.wire == value }
  }
}

/** What can sit in the hold menu: the three assistant voice modes, and Settings. */
enum class MenuItem(val mode: BubbleMode? = null) {
  ASSISTANT(BubbleMode.ASSISTANT),
  TRANSLATE(BubbleMode.TRANSLATE),
  EDIT(BubbleMode.EDIT),
  SETTINGS,
}

/** One row of the hold menu. */
data class MenuRow(val item: MenuItem, val enabled: Boolean)

/** Trailing concentric 32 dp icon badge inside the status tab (Saved → Copy, then Copied → ✓). */
enum class TabActionIcon { COPY, COPIED_CHECK }

/** Decisions behind the hold menu and the status tab, kept free of Android views so they can be unit tested. */
object BubbleMenuPolicy {
  /** How long a finger stays down before the menu opens. Lifting earlier is a tap, which dictates. */
  const val HOLD_MS = 400L
  /** How long the status tab stays out when nothing touches it. */
  const val TAB_HOLD_MS = 4000L
  /** How long the in-place "Copied ✓" confirmation holds after tapping the copy icon. */
  const val COPIED_CONFIRM_HOLD_MS = 1200L
  /** A failed take's tab stays longer: its recording, kept for Retry, goes when the tab does. */
  const val FAILURE_TAB_HOLD_MS = 7000L
  /** The first-time hint ("Tap to dictate · Hold for more") tucks back after 3 s. */
  const val HINT_HOLD_MS = 3000L
  /** The hint shows the first three times the bubble appears, until the menu has been opened once. */
  const val HINT_TIMES = 3
  /** "Still writing…" only appears when writing is slow. */
  const val STILL_WRITING_AFTER_MS = 3000L
  /** How long the bottom toast ("Bubble hidden for 15 minutes · Undo") stays up. */
  const val TOAST_HOLD_MS = 4000L
  /** How long edited words stay highlighted (selected) before the caret moves after them. */
  const val EDIT_HIGHLIGHT_MS = 1200L

  /**
   * With the Assistant on: Assistant and Translate always, Edit selection when text is selected
   * (all three greyed when the assistant isn't available), and Settings at the bottom.
   * With the Assistant off: only Settings. Settings is always enabled.
   */
  fun rows(assistantOn: Boolean, hasSelection: Boolean, assistantBlocked: Boolean): List<MenuRow> = buildList {
    if (assistantOn) {
      add(MenuRow(MenuItem.ASSISTANT, !assistantBlocked))
      add(MenuRow(MenuItem.TRANSLATE, !assistantBlocked))
      if (hasSelection) add(MenuRow(MenuItem.EDIT, !assistantBlocked))
    }
    add(MenuRow(MenuItem.SETTINGS, true))
  }

  /**
   * The row under a finger at [y] (relative to the menu's top), given the menu's inner padding,
   * the row height and the gap between rows. Null between rows' edges, outside, or on a greyed row.
   */
  fun rowAt(y: Float, x: Float, width: Float, rows: List<MenuRow>, padding: Float, rowHeight: Float, gap: Float): Int? {
    if (x < 0 || x > width) return null
    val offset = y - padding
    if (offset < 0) return null
    val index = (offset / (rowHeight + gap)).toInt()
    if (index !in rows.indices) return null
    if (offset - index * (rowHeight + gap) > rowHeight) return null
    return index
  }

  /**
   * After a light/dark switch the keyboard and the app below redraw in their new colours: for a
   * moment the keyboard can report itself gone (Samsung's restarts), and its top or the focused
   * field's identity can read as changed. The hold menu stays open through that ([THEME_SETTLE_MS]).
   */
  const val THEME_SETTLE_MS = 1500L

  private fun settling(sinceThemeSwitchMs: Long?) =
    sinceThemeSwitchMs != null && sinceThemeSwitchMs in 0 until THEME_SETTLE_MS

  /**
   * With the menu open, a report that the keyboard has gone within [THEME_SETTLE_MS] of a switch is
   * held back and checked again once that time is up: it is usually the keyboard restarting.
   */
  fun holdsKeyboardLoss(wasTyping: Boolean, typing: Boolean, sinceThemeSwitchMs: Long?) =
    wasTyping && !typing && settling(sinceThemeSwitchMs)

  /**
   * Whether a keyboard report closes the open hold menu: any change does ([wasTyping] → [typing],
   * a new keyboard top or a new field), except a moved top or a new field id while still typing,
   * within [THEME_SETTLE_MS] of a light/dark switch ([sinceThemeSwitchMs], null when none).
   */
  fun keyboardClosesMenu(
    wasTyping: Boolean,
    typing: Boolean,
    topChanged: Boolean,
    fieldChanged: Boolean,
    sinceThemeSwitchMs: Long?,
  ): Boolean {
    if (wasTyping != typing) return true
    if (!topChanged && !fieldChanged) return false
    return !(settling(sinceThemeSwitchMs) && typing)
  }

  /**
   * Whether the Assistant rows show in the hold menu (Settings › Bubble › Assistant on, and not
   * turned off by the workspace). "talk" and "nothing" (from earlier builds) both mean Assistant off,
   * leaving only Settings in the hold menu.
   */
  fun assistantOn(setting: String?) = setting != "talk" && setting != "nothing"

  /**
   * The menu follows Size & look's size like the bubble, kept between 87.5 % and 125 % so its
   * 12 sp second lines stay readable on the smallest bubble.
   */
  fun menuScale(bubbleScale: Float) = if (bubbleScale.isNaN()) 1f else bubbleScale.coerceIn(0.875f, 1.25f)

  /** The least see-through the open menu gets, so its rows stay readable over any app (Josh, 20 Nov). */
  const val MENU_MIN_ALPHA = 0.85f

  /** The open menu follows Size & look's see-through like the bubble, but never below [MENU_MIN_ALPHA]. */
  fun menuAlpha(bubbleAlpha: Float) = if (bubbleAlpha.isNaN()) 1f else bubbleAlpha.coerceIn(MENU_MIN_ALPHA, 1f)

  /** A tab touched by a finger stays; otherwise it leaves [holdMs] after it last came out or was let go. */
  fun tabLeavesAt(shownAt: Long, releasedAt: Long?, touching: Boolean, holdMs: Long = TAB_HOLD_MS): Long? =
    if (touching) null else maxOf(shownAt, releasedAt ?: 0L) + holdMs

  /** How long a message's tab stays out: failures 7 s, the first-time hint 3 s, the rest 4 s. */
  fun holdFor(message: StatusMessage): Long = when (message) {
    StatusMessage.SAVED, StatusMessage.COPIED, StatusMessage.STILL_WRITING -> TAB_HOLD_MS
    else -> FAILURE_TAB_HOLD_MS
  }

  /**
   * A take refused by the person's own provider key waits while they fix the key in the app, and the
   * bubble offers it again on their way back. Every other failed take goes when the app opens.
   */
  fun waitsForKey(message: StatusMessage) = message == StatusMessage.KEY_PROBLEM || message == StatusMessage.OUT_OF_CREDIT

  /** Whether the first-time hint shows now: the menu hasn't been opened, and it has shown fewer than 3 times. */
  fun showsHint(menuUsed: Boolean, timesShown: Int) =
    !menuUsed && timesShown < HINT_TIMES

  /** Whether StatusMessage.SAVED has text ready to copy straight to the clipboard in place. */
  fun savedCanCopy(text: String?) = !text.isNullOrEmpty()

  /**
   * Translate offers its target in the second line ("Into Spanish"). The target is the label saved in
   * Settings › Bubble › Assistant › Translate; nothing saved reads as Spanish, the pipeline's own default.
   */
  fun translateTarget(saved: String?) = saved?.trim()?.takeIf { it.isNotEmpty() } ?: "Spanish"
}
