package com.openwhispr.dictation

import android.accessibilityservice.AccessibilityService
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo

class InsertionService : AccessibilityService() {
  companion object {
    var instance: InsertionService? = null; private set
    private const val TAG = "OpenWhisprLearn"
  }
  private data class Target(val node: AccessibilityNodeInfo, val text: String, val start: Int, val end: Int)
  private var target: Target? = null
  /**
   * The package of the app the last captured field belongs to, "" when there was no field. Tone &
   * Style picks the kind of app from it; only the package name leaves the service, never the text.
   */
  var targetApp: String = ""; private set
  private val handler = Handler(Looper.getMainLooper())
  /** The field the last dictation went into, read again for 45 s so a fix there can be learned. */
  private var watched: AccessibilityNodeInfo? = null
  private val watch = FieldWatch()
  private val poll = Runnable { pollField() }
  private var lastLogged: String? = null
  private fun readField(node: AccessibilityNodeInfo): Field =
    InsertionPlan.field(
      node.text?.toString().orEmpty(), node.textSelectionStart, node.textSelectionEnd, node.isShowingHintText,
      node.hintText?.toString(),
    )

  override fun onServiceConnected() { DebugLog.init(this); instance = this; DebugLog.event('I', "app", "accessibility.connected"); refreshTyping(); DictationService.emit?.invoke("onStatusChange", emptyMap()) }
  // Focus and window changes only decide whether the bubble shows. They check whether the focused
  // field takes text and isn't a password. A field's text is read when dictation starts, and again
  // for 45 s after the bubble typed into it, from that field alone, so a word fixed there can be
  // learned (Dictionary's C11). No other field is read.
  override fun onAccessibilityEvent(event: AccessibilityEvent?) {
    handler.removeCallbacks(typingCheck); handler.postDelayed(typingCheck, 120)
  }
  /** One reading of the watched field; reschedules itself while the watch lasts. */
  private fun pollField() {
    val field = watched ?: return
    val now = SystemClock.uptimeMillis()
    if (!watch.active(now)) { DebugLog.logcat(TAG, "Watch window over"); stopWatch(); return }
    if (!runCatching { field.refresh() }.getOrDefault(false)) { DebugLog.logcat(TAG, "Watched field gone (refresh failed)"); stopWatch(); return }
    val current = readField(field).text
    if (current != lastLogged) { DebugLog.logcat(TAG, "Field now ${current.length} chars"); lastLogged = current }
    val edit = watch.sample(current, field.isPassword, now)
    if (edit != null) DebugLog.logcat(TAG, "Field edit reported (${edit.second.length} chars)")
    if (edit != null) DictationService.emit?.invoke("onFieldEdited", mapOf("before" to edit.first, "after" to edit.second))
    if (watch.watching) handler.postDelayed(poll, FieldWatch.POLL_MS) else stopWatch()
  }
  private fun startWatch(field: AccessibilityNodeInfo, text: String) {
    stopWatch()
    watched = AccessibilityNodeInfo.obtain(field)
    watch.start(text, SystemClock.uptimeMillis())
    DebugLog.logcat(TAG, "Watching the dictated field for ${FieldWatch.WINDOW_MS / 1000} s")
    handler.postDelayed(poll, FieldWatch.POLL_MS)
  }
  private fun stopWatch() {
    if (watched != null) DebugLog.logcat(TAG, "Field watch ended")
    handler.removeCallbacks(poll)
    watch.stop(); watched?.recycle(); watched = null
  }
  private val typingCheck = Runnable { refreshTyping() }
  fun refreshTyping() {
    val service = DictationService.instance ?: return
    val keyboard = runCatching { windows.firstOrNull { it.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD } }.getOrNull()
    val top = keyboard?.let { Rect().also(it::getBoundsInScreen).top }
    val field = if (keyboard == null) null else runCatching { focusedField() }.getOrNull()
    val typing = field != null && BubblePolicy.canDictate(field.isEditable, field.isPassword)
    // The focused node's identity (window and source id) tells a newly focused field from typing in the same one.
    val key = field?.hashCode()
    val search = typing && runCatching { searchField(field!!) }.getOrDefault(false)
    val system = typing && runCatching { inSystemWindow(field!!) }.getOrDefault(false)
    field?.recycle()
    service.onTyping(typing, top, key, search, system)
  }
  /**
   * Whether the field sits in a system window, such as a notification's inline Reply box in the
   * pulled-down shade. Reads only the window's type.
   */
  private fun inSystemWindow(field: AccessibilityNodeInfo): Boolean {
    val window = field.window ?: return false
    return try { window.type == AccessibilityWindowInfo.TYPE_SYSTEM } finally { window.recycle() }
  }
  /** This service's window manager: the only one that can add a window above the notification shade. */
  val overlayWindows get() = getSystemService(WINDOW_SERVICE) as android.view.WindowManager
  /** Reads the field's id, hint and description, and its nearest ancestors' ids and classes. */
  private fun searchField(field: AccessibilityNodeInfo): Boolean {
    val labels = mutableListOf<CharSequence?>(field.viewIdResourceName, field.contentDescription)
    if (Build.VERSION.SDK_INT >= 26) { labels += field.hintText; if (field.isShowingHintText) labels += field.text }
    val classes = mutableListOf<CharSequence?>(field.className)
    var parent = field.parent
    repeat(3) {
      val node = parent ?: return@repeat
      labels += node.viewIdResourceName; classes += node.className
      parent = node.parent; node.recycle()
    }
    parent?.recycle()
    return BubblePolicy.searchField(labels, classes)
  }
  override fun onInterrupt() { clearTarget(); stopWatch() }
  override fun onDestroy() { handler.removeCallbacks(typingCheck); clearTarget(); stopWatch(); instance = null; DictationService.instance?.onTyping(false, null); DictationService.emit?.invoke("onStatusChange", emptyMap()); super.onDestroy() }
  /** Moves the caret after edited words still highlighted from [insert], unless the user moved on. */
  private fun settleHighlight(start: Int, end: Int) {
    val node = focusedField() ?: return
    try {
      val field = readField(node)
      if (field.start == start && field.end == end) select(node, end, end)
    } finally { node.recycle() }
  }
  fun clearTarget() { target?.node?.recycle(); target = null }
  private fun focusedField(): AccessibilityNodeInfo? {
    val root = rootInActiveWindow ?: return null
    return try { root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT) } finally { root.recycle() }
  }
  fun captureTarget(): String {
    // A new dictation ends the watch on the last one's field.
    stopWatch()
    clearTarget()
    targetApp = ""
    val node = focusedField() ?: return ""
    targetApp = node.packageName?.toString().orEmpty()
    if (!node.isEditable || node.isPassword) { node.recycle(); return "" }
    val (text, start, end) = readField(node)
    if (start < 0 || end < start || end > text.length) {
      node.recycle(); return ""
    }
    target = Target(node, text, start, end)
    return text.substring(start, end)
  }
  /**
   * Whether the focused field has text selected, so the hold menu offers Edit selection. Reads only the
   * selection bounds of the focused field, and only when the user holds the bubble.
   */
  fun hasSelection(): Boolean {
    val node = focusedField() ?: return false
    return try {
      if (!node.isEditable || node.isPassword) false
      else readField(node).let { it.end > it.start && it.start >= 0 }
    } finally { node.recycle() }
  }

  private fun select(node: AccessibilityNodeInfo, start: Int, end: Int) =
    node.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, Bundle().apply {
      putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, start)
      putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, end)
    })

  /**
   * Writes [text] where the dictation started. With [highlight] (Edit selection), the new words stay
   * selected for 1.2 s, the field's own highlight showing what changed, then the caret moves after them.
   */
  fun insert(text: String, highlight: Boolean = false, run: String? = null, done: (Boolean) -> Unit) {
    val pkg = targetApp
    fun outcome(ok: Boolean, reason: String) {
      DebugLog.event(if (ok) 'I' else 'W', "ins", "result", "run" to run, "method" to "set_text", "ok" to ok,
        "reason" to reason, "pkg" to pkg, "chars" to text.length)
      done(ok)
    }
    val complete: (Boolean) -> Unit = { ok -> outcome(ok, if (ok) "verified" else "not_verified") }
    val captured = target ?: return outcome(false, "no_target")
    val current = focusedField()
    if (current == null) { clearTarget(); return outcome(false, "no_focus") }
    if (!current.isEditable || current.isPassword) { current.recycle(); clearTarget(); return outcome(false, "not_editable") }
    val (currentText, start, end) = readField(current)
    val plan = if (current != captured.node) null
      else InsertionPlan.plan(captured.text, captured.start, captured.end, currentText, start, end, text)
    if (plan == null) { current.recycle(); clearTarget(); return outcome(false, if (current != captured.node) "field_changed" else "no_plan") }
    val result = plan.text
    val inserted = current.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, Bundle().apply {
      putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, result)
    })
    val wordsStart = plan.cursor - (result.length - (currentText.length - (end - start)))
    if (inserted) {
      if (highlight && wordsStart in 0..plan.cursor) select(current, wordsStart, plan.cursor) else select(current, plan.cursor, plan.cursor)
    }
    clearTarget()
    if (!inserted) { current.recycle(); return outcome(false, "set_text_refused") }
    // Some editors acknowledge an action without applying it. Verify the result;
    // never retry a write because that can duplicate text in another application.
    handler.postDelayed({
      val after = runCatching { if (current.refresh()) readField(current).text else null }.getOrNull()
      val verified = after != null && InsertionPlan.landed(currentText, after, text)
      if (after == null) DebugLog.event('W', "ins", "field_gone", "run" to run, "pkg" to pkg)
      if (verified && highlight && wordsStart >= 0)
        handler.postDelayed({ settleHighlight(wordsStart, plan.cursor) }, BubbleMenuPolicy.EDIT_HIGHLIGHT_MS)
      // Dictionary's C11: watch the field for a word the user fixes after the paste.
      if (verified && !current.isPassword) runCatching { startWatch(current, after!!) }
      current.recycle(); complete(verified)
    }, 150)
  }
}
