package com.openwhispr.dictation

/** What a finished dictation writes into the field it was started in. */
data class Insertion(val text: String, val cursor: Int)

enum class InsertMethod(val wire: String) { SET_TEXT("set_text"), PASTE("paste"), TYPE("type") }

/** A field's own text and selection, with any placeholder it shows read as empty. */
data class Field(val text: String, val start: Int, val end: Int)

/** Where dictated words go, kept free of Android so it can be unit tested. */
object InsertionPlan {
  /**
   * Reads a field as accessibility reports it. A field showing its placeholder holds nothing, whether it flags the
   * placeholder as a hint or not: WhatsApp's empty message box reports "Message" as its text, unflagged, with no
   * caret. A focused field with text in it always has a caret, so no caret (-1) means the field is empty.
   * WhatsApp's empty search box does have a caret: it holds one zero-width space, reports "Search…" in its place,
   * unflagged and with no hint, and puts the caret at 1, so the words went in mid-placeholder ("S coffee at
   * 6earch…"). A placeholder-shaped text (ending in an ellipsis) with no hint reported and the caret at 0 or 1
   * reads as empty too; typed text ending in "…" with the caret parked at its start is the only thing it mistakes.
   */
  fun field(text: String, start: Int, end: Int, showingHint: Boolean, hint: String? = null): Field =
    if (showingHint || (start == -1 && end == -1) || unflaggedPlaceholder(text, start, end, hint)) Field("", 0, 0)
    else Field(text, start, end)

  /**
   * The text a field holds when read back after a write, to check the words landed. A field with no caret or
   * selection (-1, -1) reads as empty in [field], since some editors fill an unselected box with placeholder
   * text; but Reddit's search box (Jetpack Compose) reports no caret even while it holds the words just
   * written, so every read-back looked unchanged. Here only a hint shown as text counts as empty: a placeholder
   * can't contain the dictated words, so it can't pass for them.
   */
  fun readBack(text: String, start: Int, end: Int, showingHint: Boolean, hint: String? = null): String =
    if (!showingHint && start == -1 && end == -1) text else field(text, start, end, showingHint, hint).text

  /**
   * Whether a field shows text but reports no caret, which [field] reads as an empty placeholder. Jetpack
   * Compose text boxes report no caret even with real text in them; the service then puts the caret at the end.
   */
  fun caretHidden(text: String, start: Int, end: Int, showingHint: Boolean) =
    !showingHint && text.isNotEmpty() && start == -1 && end == -1

  private fun unflaggedPlaceholder(text: String, start: Int, end: Int, hint: String?): Boolean =
    hint.isNullOrEmpty() && start == end && start in 0..1 && text.length > 1 &&
      (text.endsWith("…") || text.endsWith("..."))

  /**
   * Words dictated over a selection replace exactly that selection, so they go in only while the field is
   * unchanged. Words dictated at a caret go in at the caret as it is now, as a paste would, so typing a space
   * or fixing a word while OpenWhispr listens doesn't push the dictation out to the app. Returns null when it
   * can't be placed safely, and the dictation is kept in OpenWhispr instead.
   */
  fun plan(
    capturedText: String, capturedStart: Int, capturedEnd: Int,
    currentText: String, currentStart: Int, currentEnd: Int,
    dictated: String,
  ): Insertion? {
    val unchanged = currentText == capturedText && currentStart == capturedStart && currentEnd == capturedEnd
    if (unchanged) return place(currentText, currentStart, currentEnd, dictated)
    // A selection made while listening may not be one the user wants replaced.
    if (capturedStart != capturedEnd || currentStart != currentEnd) return null
    return place(currentText, currentStart, currentEnd, dictated)
  }

  /**
   * Whether the dictated words are now in the field. Editors tidy what they're given (Chrome's address bar
   * drops a leading space and adds its own suggestion), so this looks for the words, ignoring spacing, in a
   * field that changed, rather than for the exact text written.
   */
  fun landed(before: String, after: String, dictated: String): Boolean {
    val words = squash(dictated)
    if (words.isEmpty()) return after == before
    return after != before && squash(after).contains(words)
  }

  /**
   * [landed], for a field that shows accessibility only part of its text ([partialText]). A web editor keeps the
   * caret in view, so after a long paste it shows the end of the words while their start has scrolled out of the
   * lines it reports: the words count as in when the field changed and now shows their last [PARTIAL_TAIL] letters.
   */
  fun landedInPart(before: String, after: String, dictated: String): Boolean {
    if (landed(before, after, dictated)) return true
    // Letters and digits only: a live-preview editor (Obsidian) hides Markdown marks such as "-", "*" and "#" in what it reports.
    val words = letters(dictated)
    return words.isNotEmpty() && after != before && letters(after).contains(words.takeLast(PARTIAL_TAIL))
  }

  private fun letters(text: String) = text.filter { it.isLetterOrDigit() }

  private const val PARTIAL_TAIL = 80

  /**
   * Whether a paste into a paged note (Samsung Notes' note body) filled the page and carried on onto the next one.
   * Samsung Notes shows accessibility one text box, holding the first page only, so the words that ran onto the
   * next page can't be read back: the box ends with the start of the words, put in at [caret], and nothing else.
   * The words shown stop at a space or line break, since a page ends between lines, so a paste cut off mid-word
   * isn't taken for one. Words that fit on the page are [landed]'s to find. The box must have changed: a paste
   * that did nothing over a selection the words start with would otherwise read as one.
   */
  fun ranOnPastPage(before: String, caret: Int, after: String, dictated: String): Boolean {
    if (caret !in 0..before.length) return false
    val head = squash(before.substring(0, caret))
    val now = squash(after)
    if (now == squash(before) || !now.startsWith(head)) return false
    val shown = now.substring(head.length)
    val words = squash(dictated)
    if (shown.isEmpty() || shown.length >= words.length || !words.startsWith(shown)) return false
    // A page ends between laid-out lines, so the words shown stop at a space or line break of the answer.
    var seen = 0
    val cut = dictated.indexOfFirst { !it.isWhitespace() && ++seen == shown.length }
    return cut >= 0 && cut + 1 < dictated.length && dictated[cut + 1].isWhitespace()
  }

  /** Apps whose note body is paged, with only the first page shown to accessibility: Samsung Notes. */
  val PAGED_NOTE_APPS = setOf("com.samsung.android.app.notes")

  private fun squash(text: String) = text.filterNot { it.isWhitespace() }

  /**
   * How the words go into the field: set its text, or paste them at the caret. Paste only for a field that
   * takes paste but not set-text (Samsung Notes' note body), so a field is never written twice by trying
   * one after the other; a field that lists neither is asked to set its text, as always.
   *
   * Setting a field's text replaces all of it with what the service read plus the words, so it is safe only
   * when the read was the whole field. A [partial] field may show accessibility only part of its text: a web
   * editor (Obsidian's CodeMirror note) reports just the lines it has laid out, with its blank lines left out,
   * so setting its text deleted the rest of the note and every paragraph break. Such a field only ever gets a
   * paste, which adds the words at its own caret and touches nothing else; one that takes no paste is not
   * written at all (null), and the words stay in OpenWhispr.
   */
  fun method(setText: Boolean, paste: Boolean, partial: Boolean = false): InsertMethod? = when {
    partial -> if (paste) InsertMethod.PASTE else null
    paste && !setText -> InsertMethod.PASTE
    else -> InsertMethod.SET_TEXT
  }

  /**
   * Whether a field's text as accessibility reads it may be only part of what it holds: a multi-line field
   * drawn by a WebView (an app built on web pages, like Obsidian, or a page in a browser), given the class names
   * of the field and the nodes above it. A web page decides what it shows accessibility, and editors built on
   * contenteditable report only what they have laid out. A single-line web box (a search box) reports its whole
   * value, and keeps set-text, which leaves the clipboard alone.
   */
  fun partialText(multiLine: Boolean, classNames: List<String?>) = multiLine && classNames.any { it == WEB_VIEW_CLASS }

  private const val WEB_VIEW_CLASS = "android.webkit.WebView"

  /**
   * When the service reads a field after writing to it, in ms after the write and then after each read: some
   * editors report the new text a moment late (Samsung Notes' note body after a paste).
   */
  val VERIFY_DELAYS_MS = longArrayOf(150L, 300L, 600L)

  /**
   * [words] in the pieces the service types them in: a word at a time with the space before it, as a keyboard
   * sends them, never splitting a word. Samsung Notes takes one long piece as it takes a paste, and adds a line
   * break after it.
   */
  fun typingChunks(words: String): List<String> {
    if (words.isEmpty()) return emptyList()
    val chunks = mutableListOf<String>()
    var start = 0
    for (i in 1 until words.length) {
      if (words[i].isWhitespace() && !words[i - 1].isWhitespace()) { chunks += words.substring(start, i); start = i }
    }
    chunks += words.substring(start)
    return chunks
  }

  /**
   * Whether the text an input connection shows around its caret ([before] it, and [selected]) belongs to the
   * same place in the same field as [field], the field as accessibility read it. Compared by letters and digits
   * only, since a web editor's accessibility text can hide its Markdown marks (Obsidian's live preview), and by
   * the last few before the caret, since a field may show accessibility only part of its text.
   * A field with nothing before its caret can't be told apart, and counts as the same.
   */
  fun sameCaret(field: Field, before: String, selected: String): Boolean {
    val start = field.start.coerceIn(0, field.text.length)
    val end = field.end.coerceIn(start, field.text.length)
    if (letters(selected) != letters(field.text.substring(start, end))) return false
    val expected = letters(field.text.substring(0, start)).takeLast(CARET_CHECK_LETTERS)
    return letters(before).endsWith(expected)
  }

  private const val CARET_CHECK_LETTERS = 12

  /** The words [insertion] adds where the field's selection started at [start]: what a paste must put in. */
  fun pasted(insertion: Insertion, start: Int) = insertion.text.substring(start, insertion.cursor)

  private fun place(text: String, start: Int, end: Int, dictated: String): Insertion? {
    if (start < 0 || end < start || end > text.length) return null
    val words = if (start == end && needsLeadingSpace(text, start, dictated)) " $dictated" else dictated
    return Insertion(text.substring(0, start) + words + text.substring(end), start + words.length)
  }

  /**
   * Words dictated at a caret right after other text get a space in front, as the iOS keyboard does, so
   * "…Tishan." and "Oh," don't run together. Not at the start of a field or line, after a space or an opening
   * bracket or quote, or when the words start with punctuation or a space. A selection is replaced as it is.
   */
  private fun needsLeadingSpace(text: String, caret: Int, dictated: String): Boolean {
    if (caret == 0 || dictated.isEmpty()) return false
    val first = dictated[0]
    if (first.isWhitespace() || first in TRAILING_PUNCTUATION) return false
    val before = text[caret - 1]
    // Web editors (Gmail's compose body) anchor an empty line's caret with a zero-width format character.
    if (isBlankBeforeCaret(before) || before in OPENERS) return false
    // A straight quote opens only when nothing is right before it: `said "` vs `said "hi"`.
    if (before in STRAIGHT_QUOTES) return caret >= 2 && !isBlankBeforeCaret(text[caret - 2]) && text[caret - 2] !in OPENERS
    return true
  }

  private fun isBlankBeforeCaret(ch: Char) = ch.isWhitespace() || ch.category == CharCategory.FORMAT

  private const val TRAILING_PUNCTUATION = ".,;:!?)]}…%"
  private const val OPENERS = "([{“‘«¿¡"
  private const val STRAIGHT_QUOTES = "\"'"
}
