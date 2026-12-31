package com.openwhispr.dictation

import android.accessibilityservice.AccessibilityService
import android.accessibilityservice.AccessibilityServiceInfo
import android.content.res.Configuration
import android.graphics.Rect
import android.os.Build
import android.os.Bundle
import android.os.Handler
import android.os.Looper
import android.os.SystemClock
import android.view.KeyEvent
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo

class InsertionService : AccessibilityService() {
  companion object {
    var instance: InsertionService? = null; private set
    private const val TAG = "OpenWhisprLearn"
    /** How long after a paste the clipboard gets its earlier content back: after the editor has read it. */
    private const val CLIPBOARD_RESTORE_MS = 600L
    /** Only a guard against a cycle: [isPartial] walks to the window's root, and a tree deeper counts as partial. */
    private const val PARTIAL_ANCESTOR_LIMIT = 500
  }
  private sealed interface Target {
    data class Node(val node: AccessibilityNodeInfo, val text: String, val start: Int, val end: Int) : Target
    data class Editor(val pkg: String, val key: Int, val field: Field) : Target
  }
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

  private fun readBack(node: AccessibilityNodeInfo): String =
    InsertionPlan.readBack(
      node.text?.toString().orEmpty(), node.textSelectionStart, node.textSelectionEnd, node.isShowingHintText,
      node.hintText?.toString(),
    )

  /**
   * [readField], except for a field that shows text but no caret. Jetpack Compose text boxes (Reddit's search
   * and comment boxes) report a caret only to a screen reader, so one with words in it read as an empty
   * placeholder, and dictation wrote over the words. Such a field is asked to put its caret at the end of its
   * text: a box whose text is real takes it, and the words then go after it; WhatsApp's empty message box,
   * whose "Message" is only a placeholder, has no such text to put a caret in, and still reads as empty.
   */
  private fun resolvedField(node: AccessibilityNodeInfo, partial: Boolean = isPartial(node)): Field {
    val field = readField(node)
    val text = node.text?.toString().orEmpty()
    // The end of a part of the text is not the end of the field: leave a web editor's caret where it is.
    if (partial) return field
    if (!InsertionPlan.caretHidden(text, node.textSelectionStart, node.textSelectionEnd, node.isShowingHintText)) return field
    val placed = runCatching { select(node, text.length, text.length) }.getOrDefault(false)
    DebugLog.event('I', "ins", "caret_hidden", "pkg" to node.packageName, "chars" to text.length, "placed" to placed)
    return if (placed) Field(text, text.length, text.length) else field
  }

  /** [InsertionPlan.partialText] for [node]: it is multi-line, and it or a node above it is a WebView. */
  private fun isPartial(node: AccessibilityNodeInfo): Boolean {
    if (!node.isMultiLine) return false
    val classes = mutableListOf<String?>(node.className?.toString())
    // Up to the window's root: a field nested deeper than any fixed limit must still be found inside its WebView.
    var parent = runCatching { node.parent }.getOrNull()
    var depth = 0
    while (parent != null && depth++ < PARTIAL_ANCESTOR_LIMIT) {
      classes += parent.className?.toString()
      if (InsertionPlan.partialText(true, classes)) { parent.recycle(); return true }
      val up = runCatching { parent.parent }.getOrNull()
      parent.recycle()
      parent = up
    }
    // A tree deeper than the limit is treated as partial: never set text that may not be all there.
    parent?.let { it.recycle(); return true }
    return InsertionPlan.partialText(true, classes)
  }

  private var shortcut: DictationShortcut? = null
  private val press = ShortcutPress()
  private var shortcutAvailable = false
  private val releaseFilter = Runnable {
    // A keyboard can disconnect before sending key-up. Don't keep filtering in that case.
    press.clear()
    updateKeyFilter()
  }

  override fun onServiceConnected() {
    DebugLog.init(this)
    instance = this
    DebugLog.event('I', "app", "accessibility.connected")
    reloadShortcut()
    DictationService.emit?.invoke("onStatusChange", emptyMap())
  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    // Plugging in or removing a keyboard can leave the same editor focused.
    if (shortcut != null) onEditorChanged()
  }

  internal fun reloadShortcut() {
    shortcut = DictationShortcut.read(this)
    refreshTyping()
    updateKeyFilter()
  }

  internal fun onShortcutAvailability(available: Boolean) {
    if (available == shortcutAvailable) return
    shortcutAvailable = available
    if (shortcut != null) updateKeyFilter()
  }

  /** Request keyboard events only while the user has a shortcut and the bubble is available. */
  private fun updateKeyFilter() {
    handler.removeCallbacks(releaseFilter)
    val active = shortcut != null && shortcutAvailable
    if (!active && press.held) handler.postDelayed(releaseFilter, 1_000L)
    val info = serviceInfo ?: return
    val filter = AccessibilityServiceInfo.FLAG_REQUEST_FILTER_KEY_EVENTS
    val enable = active || press.held
    if (enable == (info.flags and filter != 0)) return
    info.flags = if (enable) info.flags or filter else info.flags and filter.inv()
    serviceInfo = info
  }

  override fun onKeyEvent(event: KeyEvent): Boolean {
    val binding = shortcut
    if (!DictationShortcut.physical(event)) return false
    val consumed = press.handle(binding, event.deviceId, event.keyCode, event.modifiers,
      event.action, event.repeatCount) {
      val bubble = DictationService.instance ?: return@handle false
      if (!shortcutAvailable || !bubble.canUseShortcut()) return@handle false
      // Return the filtering decision before any editor queries or audio work.
      handler.post {
        if (instance === this && shortcut === binding && DictationService.instance === bubble) {
          bubble.toggleFromShortcut(this)
        }
      }
      true
    }
    if (consumed && (!shortcutAvailable || binding == null) && !press.held) updateKeyFilter()
    return consumed
  }

  // Focus and window changes only decide whether the bubble shows. They check whether the focused
  // field takes text and isn't a password. A field's text is read when dictation starts, and again
  // for 45 s after the bubble typed into it, from that field alone, so a word fixed there can be
  // learned (Dictionary's C11). No other field is read.
  override fun onAccessibilityEvent(event: AccessibilityEvent?) {
    handler.removeCallbacks(typingCheck); handler.postDelayed(typingCheck, 120)
  }
  @androidx.annotation.RequiresApi(33)
  override fun onCreateInputMethod(): android.accessibilityservice.InputMethod =
    ServiceTyping.createInputMethod(this) { onEditorChanged() }
  private val lateTypingCheck = Runnable { refreshTyping() }
  private fun onEditorChanged() {
    handler.removeCallbacks(typingCheck); handler.postDelayed(typingCheck, 120)
    // A hidden window drops its focus events while its keyboard opens, so look once more after it rises.
    handler.removeCallbacks(lateTypingCheck); handler.postDelayed(lateTypingCheck, 350)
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
  private var editorFallbackLogged: Int? = null
  fun refreshTyping() {
    val service = DictationService.instance ?: return
    val keyboard = runCatching { windows.firstOrNull { it.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD } }.getOrNull()
    val top = keyboard?.let { Rect().also(it::getBoundsInScreen).top }
    // A physical keyboard can hide the IME. Leave normal bubble visibility unchanged until opt-in.
    val checkField = keyboard != null || (shortcut != null && resources.configuration.let {
      it.keyboard == Configuration.KEYBOARD_QWERTY && it.hardKeyboardHidden != Configuration.HARDKEYBOARDHIDDEN_YES
    })
    val field = if (checkField) runCatching { focusedField() }.getOrNull() else null
    if (checkField && field == null && Build.VERSION.SDK_INT >= 33) {
      val editor = runCatching { ServiceTyping.focusedEditor(this, packageName) }.getOrNull()
      if (editor != null) {
        if (editor.key != editorFallbackLogged) {
          editorFallbackLogged = editor.key
          DebugLog.event('I', "ins", "editor_fallback", "pkg" to editor.pkg, "search" to editor.search)
        }
        service.onTyping(true, top, editor.key, editor.search, false)
        return
      }
    }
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
  override fun onDestroy() {
    handler.removeCallbacks(releaseFilter)
    handler.removeCallbacks(typingCheck)
    handler.removeCallbacks(lateTypingCheck)
    clearTarget()
    stopWatch()
    instance = null
    DictationService.instance?.onTyping(false, null)
    DictationService.emit?.invoke("onStatusChange", emptyMap())
    super.onDestroy()
  }
  /** Moves the caret after edited words still highlighted from [insert], unless the user moved on. */
  private fun settleHighlight(start: Int, end: Int) {
    val node = focusedField() ?: return
    try {
      val field = readField(node)
      if (field.start == start && field.end == end) select(node, end, end)
    } finally { node.recycle() }
  }
  fun clearTarget() { (target as? Target.Node)?.node?.recycle(); target = null }
  private var containedLogged: Int? = null
  /**
   * The node the keyboard types into. Usually the input-focused node itself; when that isn't a text box
   * (Samsung Notes' note body is a focused ScrollView), the one text box inside it ([BubblePolicy.containedField]).
   * Otherwise the focused node as it is, which callers then read as not editable.
   */
  private fun focusedField(): AccessibilityNodeInfo? {
    val root = rootInActiveWindow ?: return null
    val focus = try { root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT) } finally { root.recycle() } ?: return null
    if (focus.isEditable) return focus
    val inner = runCatching { containedField(focus) }.getOrNull() ?: return focus
    val key = focus.hashCode()
    if (key != containedLogged) {
      containedLogged = key
      // Classes and capabilities only, never text.
      val actions = inner.actionList.map { it.id }
      DebugLog.event('I', "ins", "contained_field", "pkg" to focus.packageName, "container" to focus.className,
        "field" to inner.className, "set_text" to (AccessibilityNodeInfo.ACTION_SET_TEXT in actions),
        "paste" to (AccessibilityNodeInfo.ACTION_PASTE in actions), "caret" to inner.textSelectionStart)
    }
    focus.recycle()
    return inner
  }
  /**
   * The text box inside [container]: first a few levels down, where an unambiguous box counts (Samsung Notes);
   * then, when that finds none, further down for the one box marked focused. Jetpack Compose apps (Reddit's
   * search and comment boxes) report their whole screen as the input-focused node, with the focused text box
   * many levels below it. Never descends into a text box.
   */
  private fun containedField(container: AccessibilityNodeInfo): AccessibilityNodeInfo? {
    val found = mutableListOf<AccessibilityNodeInfo>()
    var level = listOf(container)
    var read = 0
    repeat(BubblePolicy.CONTAINED_FIELD_DEPTH) {
      val next = mutableListOf<AccessibilityNodeInfo>()
      for (node in level) for (i in 0 until node.childCount) {
        if (read++ >= BubblePolicy.CONTAINED_FIELD_NODES) break
        val child = runCatching { node.getChild(i) }.getOrNull() ?: continue
        if (child.isEditable) found += child else next += child
      }
      level.forEach { if (it !== container) it.recycle() }
      level = next
    }
    level.forEach { if (it !== container) it.recycle() }
    val pick = BubblePolicy.containedField(found.map { it.isFocused })
    found.forEachIndexed { i, node -> if (i != pick) node.recycle() }
    if (pick != null) return found[pick]
    val deep = focusedFieldBelow(container)
    if (deep == null) DebugLog.event('I', "ins", "no_contained_field", "pkg" to container.packageName,
      "container" to container.className, "boxes" to found.size)
    return deep
  }
  /** The text box marked focused anywhere below [container], read breadth first up to [BubblePolicy.DEEP_FIELD_NODES] nodes. */
  private fun focusedFieldBelow(container: AccessibilityNodeInfo): AccessibilityNodeInfo? {
    val queue = ArrayDeque<AccessibilityNodeInfo>()
    var read = 0
    var pick: AccessibilityNodeInfo? = null
    fun expand(node: AccessibilityNodeInfo) {
      for (i in 0 until node.childCount) {
        if (pick != null || read++ >= BubblePolicy.DEEP_FIELD_NODES) return
        val child = runCatching { node.getChild(i) }.getOrNull() ?: continue
        when {
          !child.isEditable -> queue.addLast(child)
          BubblePolicy.deepField(child.isFocused) -> pick = child
          else -> child.recycle()
        }
      }
    }
    expand(container)
    while (pick == null && queue.isNotEmpty() && read < BubblePolicy.DEEP_FIELD_NODES) {
      val node = queue.removeFirst()
      expand(node); node.recycle()
    }
    queue.forEach { it.recycle() }
    if (pick != null) DebugLog.event('I', "ins", "deep_field", "pkg" to container.packageName, "read" to read)
    return pick
  }
  /** Whether the input-focused node is a container around the text box (Samsung Notes' note body), not the box. */
  private fun focusIsContainer(): Boolean {
    val root = rootInActiveWindow ?: return false
    val focus = try { root.findFocus(AccessibilityNodeInfo.FOCUS_INPUT) } finally { root.recycle() } ?: return false
    return try { !focus.isEditable } finally { focus.recycle() }
  }
  fun captureTarget(): String {
    // A new dictation ends the watch on the last one's field.
    stopWatch()
    clearTarget()
    targetApp = ""
    val node = focusedField()
    if (node == null) {
      if (Build.VERSION.SDK_INT < 33) return ""
      val snapshot = runCatching { ServiceTyping.readEditor(this, packageName) }.getOrNull() ?: return ""
      targetApp = snapshot.pkg
      target = Target.Editor(snapshot.pkg, snapshot.key, snapshot.field)
      return snapshot.field.text.substring(snapshot.field.start, snapshot.field.end)
    }
    targetApp = node.packageName?.toString().orEmpty()
    if (!node.isEditable || node.isPassword) { node.recycle(); return "" }
    val (text, start, end) = resolvedField(node)
    if (start < 0 || end < start || end > text.length) {
      node.recycle(); return ""
    }
    target = Target.Node(node, text, start, end)
    return text.substring(start, end)
  }
  /**
   * Whether the focused field has text selected, so the hold menu offers Edit selection. Reads only the
   * selection bounds of the focused field, and only when the user holds the bubble.
   */
  fun hasSelection(): Boolean {
    val node = focusedField()
    if (node == null) return Build.VERSION.SDK_INT >= 33 && runCatching { ServiceTyping.hasSelection(this, packageName) }.getOrDefault(false)
    return try {
      if (!node.isEditable || node.isPassword) false
      else readField(node).let { it.end > it.start && it.start >= 0 }
    } finally { node.recycle() }
  }

  /**
   * Pastes [words] into [node] through the clipboard, for an editor that takes paste but not set-text. What
   * was on the clipboard goes back a moment later, when Android lets the service read it; when it doesn't
   * (Android 10+ keeps the clipboard from apps without focus), the clipboard is emptied instead.
   */
  private fun paste(node: AccessibilityNodeInfo, words: String): Boolean {
    val clipboard = getSystemService(android.content.ClipboardManager::class.java) ?: return false
    val previous = runCatching { clipboard.primaryClip }.getOrNull()
    val clip = android.content.ClipData.newPlainText("OpenWhispr", words)
    // Marked sensitive, so keyboards don't offer the words as a clipboard suggestion afterwards.
    if (Build.VERSION.SDK_INT >= 33) clip.description.extras =
      android.os.PersistableBundle().apply { putBoolean(android.content.ClipDescription.EXTRA_IS_SENSITIVE, true) }
    if (!runCatching { clipboard.setPrimaryClip(clip) }.isSuccess) return false
    val pasted = node.performAction(AccessibilityNodeInfo.ACTION_PASTE)
    // Put the clipboard back; when Android kept it from the service, empty it rather than leave the words
    // there for the keyboard's clipboard suggestion.
    handler.postDelayed({
      runCatching {
        if (previous != null) clipboard.setPrimaryClip(previous)
        else if (Build.VERSION.SDK_INT >= 28) clipboard.clearPrimaryClip()
      }
    }, CLIPBOARD_RESTORE_MS)
    DebugLog.event('I', "ins", "paste", "ok" to pasted, "restored" to (previous != null))
    return pasted
  }

  /**
   * Types [words] into the focused field instead of pasting them (Android 13+, [ServiceTyping]), so Android
   * shows no "Copied to clipboard" notice and the clipboard is left alone. False only when nothing was typed,
   * so the caller can paste instead; once a word has gone in, the verification judges the rest, since pasting
   * then would repeat words.
   */
  private fun type(pkg: String, field: Field, words: String): Boolean {
    if (Build.VERSION.SDK_INT < 33) return false
    val pieces = ServiceTyping.type(this, pkg, field, words)
    return (pieces > 0).also { DebugLog.event('I', "ins", "type", "ok" to it, "pieces" to pieces) }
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
    var method: InsertMethod? = InsertMethod.SET_TEXT
    var partial = false
    fun outcome(ok: Boolean, reason: String) {
      DebugLog.event(if (ok) 'I' else 'W', "ins", "result", "run" to run, "method" to (method?.wire ?: "none"),
        "partial" to partial, "ok" to ok,
        "reason" to reason, "pkg" to pkg, "chars" to text.length)
      done(ok)
    }
    val complete: (Boolean) -> Unit = { ok -> outcome(ok, if (ok) "verified" else "not_verified") }
    val captured = target ?: return outcome(false, "no_target")
    if (captured is Target.Editor) {
      method = InsertMethod.TYPE
      partial = true
      insertIntoEditor(captured, text, highlight, run, ::outcome, complete)
      return
    }
    captured as Target.Node
    val current = focusedField()
    if (current == null) { clearTarget(); return outcome(false, "no_focus") }
    if (!current.isEditable || current.isPassword) { current.recycle(); clearTarget(); return outcome(false, "not_editable") }
    partial = isPartial(current)
    val (currentText, start, end) = resolvedField(current, partial)
    val plan = if (current != captured.node) null
      else InsertionPlan.plan(captured.text, captured.start, captured.end, currentText, start, end, text)
    if (plan == null) { current.recycle(); clearTarget(); return outcome(false, if (current != captured.node) "field_changed" else "no_plan") }
    val result = plan.text
    val actions = current.actionList.map { it.id }
    method = InsertionPlan.method(
      AccessibilityNodeInfo.ACTION_SET_TEXT in actions, AccessibilityNodeInfo.ACTION_PASTE in actions, partial,
    )
    // A field whose text may be partial and that takes no paste: writing it could delete what it doesn't show.
    val pasteOrSet = method ?: run { current.recycle(); clearTarget(); return outcome(false, "partial_no_paste") }
    // A field that takes the words through the clipboard gets them typed instead when the service can, so the
    // user sees no clipboard notice; paste stays for when it can't.
    val words = InsertionPlan.pasted(plan, start)
    val typed = pasteOrSet == InsertMethod.PASTE && type(pkg, Field(currentText, start, end), words)
    val write = if (typed) InsertMethod.TYPE else pasteOrSet
    method = write
    val wordsStart = plan.cursor - (result.length - (currentText.length - (end - start)))
    // A paste into a paged note can fill the page and carry on onto a page accessibility doesn't show.
    val paged = write != InsertMethod.SET_TEXT && pkg in InsertionPlan.PAGED_NOTE_APPS &&
      runCatching { focusIsContainer() }.getOrDefault(false)
    val inserted = when (write) {
      InsertMethod.SET_TEXT -> current.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, Bundle().apply {
        putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, result)
      }).also { ok ->
        if (ok) {
          if (highlight && wordsStart in 0..plan.cursor) select(current, wordsStart, plan.cursor) else select(current, plan.cursor, plan.cursor)
        }
      }
      // The paste replaces the selection, or goes in at the caret, as typing would; the caret ends after it.
      InsertMethod.PASTE -> paste(current, words)
      InsertMethod.TYPE -> true
    }
    clearTarget()
    if (!inserted) { current.recycle(); return outcome(false, "${write.wire}_refused") }
    // Some editors acknowledge an action without applying it. Verify the result, reading the field again a
    // few times, since some (Samsung Notes' note body) report the new text a moment late. Only the reads
    // repeat: never retry a write, because that can duplicate text in another application.
    fun verify(attempt: Int) {
      val after = runCatching { if (current.refresh()) readBack(current) else null }.getOrNull()
      val landed = after != null &&
        (if (partial) InsertionPlan.landedInPart(currentText, after, text) else InsertionPlan.landed(currentText, after, text))
      val last = attempt + 1 >= InsertionPlan.VERIFY_DELAYS_MS.size
      // Only once the field has had its time to report the paste, so text still arriving isn't taken for a page end.
      val ranOn = !landed && last && after != null && paged && InsertionPlan.ranOnPastPage(currentText, start, after, text)
      val verified = landed || ranOn
      if (!verified && after != null && !last) {
        handler.postDelayed({ verify(attempt + 1) }, InsertionPlan.VERIFY_DELAYS_MS[attempt + 1]); return
      }
      if (after == null) DebugLog.event('W', "ins", "field_gone", "run" to run, "pkg" to pkg)
      if (verified && attempt > 0) DebugLog.event('I', "ins", "verified_late", "run" to run, "attempt" to attempt)
      if (ranOn) DebugLog.event('I', "ins", "verified_page_end", "run" to run, "pkg" to pkg)
      if (verified && highlight && wordsStart >= 0)
        handler.postDelayed({ settleHighlight(wordsStart, plan.cursor) }, BubbleMenuPolicy.EDIT_HIGHLIGHT_MS)
      // Dictionary's C11: watch the field for a word the user fixes after the paste.
      // Not after a page run-on: the box holds only part of the words, and text reflowing between pages
      // would read as an edit.
      // Nor in a field that shows only part of its text: scrolling changes which lines it shows.
      if (verified && !ranOn && !partial && !current.isPassword) runCatching { startWatch(current, after!!) }
      current.recycle(); complete(verified)
    }
    handler.postDelayed({ verify(0) }, InsertionPlan.VERIFY_DELAYS_MS[0])
  }

  /**
   * Writes [text] into an editor whose window hid its accessibility tree (Gmail's `mailto:` compose),
   * typing through the service's input connection and reading back around the caret to verify it landed.
   */
  private fun insertIntoEditor(
    captured: Target.Editor,
    text: String,
    highlight: Boolean,
    run: String?,
    outcome: (Boolean, String) -> Unit,
    complete: (Boolean) -> Unit,
  ) {
    if (Build.VERSION.SDK_INT < 33) { clearTarget(); return outcome(false, "no_focus") }
    val snapshot = runCatching { ServiceTyping.readEditor(this, packageName) }.getOrNull()
    if (snapshot == null) { clearTarget(); return outcome(false, "no_focus") }
    if (snapshot.pkg != captured.pkg || snapshot.key != captured.key) {
      clearTarget(); return outcome(false, "field_changed")
    }
    val (currentText, start, end) = snapshot.field
    val plan = InsertionPlan.plan(
      captured.field.text, captured.field.start, captured.field.end, currentText, start, end, text,
    ) ?: run { clearTarget(); return outcome(false, "no_plan") }
    val words = InsertionPlan.pasted(plan, start)
    val docStart = if (snapshot.offset >= 0) snapshot.offset + start else -1
    val docEnd = if (docStart >= 0) docStart + words.length else -1
    val highlightRange = if (highlight && docStart >= 0) docStart..docEnd else null
    val pieces = runCatching {
      ServiceTyping.typeEditor(this, captured.pkg, captured.key, snapshot.field, words, highlightRange)
    }.getOrDefault(0)
    clearTarget()
    DebugLog.event('I', "ins", "type", "ok" to (pieces > 0), "pieces" to pieces, "editor_only" to true)
    if (pieces <= 0 && words.isNotEmpty()) return outcome(false, "type_refused")
    fun verify(attempt: Int) {
      val after = runCatching { ServiceTyping.readEditor(this, packageName) }.getOrNull()
        ?.takeIf { it.pkg == captured.pkg && it.key == captured.key }?.field?.text
      val verified = after != null && InsertionPlan.landedInPart(currentText, after, text)
      val last = attempt + 1 >= InsertionPlan.VERIFY_DELAYS_MS.size
      if (!verified && after != null && !last) {
        handler.postDelayed({ verify(attempt + 1) }, InsertionPlan.VERIFY_DELAYS_MS[attempt + 1]); return
      }
      if (after == null) DebugLog.event('W', "ins", "field_gone", "run" to run, "pkg" to captured.pkg)
      if (verified && attempt > 0) DebugLog.event('I', "ins", "verified_late", "run" to run, "attempt" to attempt)
      if (verified && highlightRange != null) {
        handler.postDelayed({
          runCatching { ServiceTyping.settleHighlight(this, captured.pkg, captured.key, docStart, docEnd) }
        }, BubbleMenuPolicy.EDIT_HIGHLIGHT_MS)
      }
      complete(verified)
    }
    handler.postDelayed({ verify(0) }, InsertionPlan.VERIFY_DELAYS_MS[0])
  }
}
