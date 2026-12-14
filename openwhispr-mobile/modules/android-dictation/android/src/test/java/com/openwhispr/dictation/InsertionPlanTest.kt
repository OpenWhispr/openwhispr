package com.openwhispr.dictation

import org.junit.Assert.*
import org.junit.Test

class InsertionPlanTest {
  @Test fun unchangedFieldGetsTheWordsAtTheCaret() {
    assertEquals(Insertion("Hi there", 8), InsertionPlan.plan("Hi ", 3, 3, "Hi ", 3, 3, "there"))
  }

  @Test fun selectionIsReplacedWhileTheFieldIsUnchanged() {
    assertEquals(Insertion("Hi friend", 9), InsertionPlan.plan("Hi you", 3, 6, "Hi you", 3, 6, "friend"))
  }

  @Test fun typingWhileListeningStillInsertsAtTheCurrentCaret() {
    // A space typed after "Hello there." while OpenWhispr listened.
    assertEquals(
      Insertion("Hello there. One two", 20),
      InsertionPlan.plan("Hello there.", 12, 12, "Hello there. ", 13, 13, "One two"),
    )
  }

  @Test fun aChangedSelectionIsNeverReplaced() {
    assertNull(InsertionPlan.plan("Hi you", 3, 6, "Hi you!", 3, 6, "friend"))
    assertNull(InsertionPlan.plan("Hi ", 3, 3, "Hi you", 3, 6, "friend"))
  }

  @Test fun wordsCountAsLandedWhenTheEditorTidiesSpacing() {
    // Chrome's address bar drops the leading space typed while listening.
    assertTrue(InsertionPlan.landed(" ", "One, two, three.", "One, two, three."))
    // ...or adds its own suggestion after the words.
    assertTrue(InsertionPlan.landed("", "One two.com", "One two"))
  }

  @Test fun aPasteThatFillsTheNotePageAndRunsOnCounts() {
    // Samsung Notes (build 65, I-65-3): the box holds page 1 only; the rest of the letter went onto page 2.
    val before = "\n\n\nNotes so far.\nThe launch station is safe."
    val letter = "Hi Priya,\n\nThe review is on Monday and the slides are done.\n\nBest,\nJosh"
    val after = "$before\nHi Priya,"
    assertFalse(InsertionPlan.landed(before, after, letter))
    assertTrue(InsertionPlan.ranOnPastPage(before, before.length, after, letter))
    // A caret mid-page: the words fill the rest of the page and the old text after the caret moves on with them.
    val mid = "First line.\nSecond line."
    assertTrue(InsertionPlan.ranOnPastPage(mid, 11, "First line. Hi Priya, The review", letter))
    // An edit over a selection that runs onto the next page.
    assertTrue(InsertionPlan.ranOnPastPage("Old words here.", 4, "Old Hi Priya,", letter))
  }

  @Test fun anythingButTheStartOfTheWordsAtTheCaretIsNotAPageEnd() {
    val letter = "Hi Priya, the review is on Monday."
    // Nothing went in, or only whitespace.
    assertFalse(InsertionPlan.ranOnPastPage("Notes.", 6, "Notes.", letter))
    assertFalse(InsertionPlan.ranOnPastPage("Notes.", 6, "Notes.\n\n", letter))
    // Words from the middle of the answer, or other words.
    assertFalse(InsertionPlan.ranOnPastPage("Notes.", 6, "Notes. the review", letter))
    assertFalse(InsertionPlan.ranOnPastPage("Notes.", 6, "Notes. Hello there", letter))
    // The text before the caret changed.
    assertFalse(InsertionPlan.ranOnPastPage("Notes.", 6, "Note Hi Priya,", letter))
    // The whole answer is there: that's landed's case, not a page end.
    assertFalse(InsertionPlan.ranOnPastPage("Notes.", 6, "Notes. $letter", letter))
    // An edit over a selection the answer starts with, where the paste did nothing.
    val selected = "Notes. Hi Priya, the review"
    assertFalse(InsertionPlan.ranOnPastPage(selected, 7, selected, "Hi Priya, the review is on Monday."))
    // Cut off mid-word: a page ends between lines, so that's a paste that stopped short.
    assertFalse(InsertionPlan.ranOnPastPage("Notes.", 6, "Notes. H", letter))
    assertFalse(InsertionPlan.ranOnPastPage("Notes.", 6, "Notes. Hi Pri", letter))
    // A caret outside the text.
    assertFalse(InsertionPlan.ranOnPastPage("Notes.", 9, "Notes. Hi", letter))
  }

  @Test fun wordsAlreadyThereOrMissingDoNotCountAsLanded() {
    assertFalse(InsertionPlan.landed("Hello", "Hello", "Hello"))
    assertFalse(InsertionPlan.landed("Hi ", "Hi ", "there"))
    assertFalse(InsertionPlan.landed("Hi ", "Hi you", "there"))
  }

  @Test fun anOutOfRangeCaretIsRefused() {
    assertNull(InsertionPlan.plan("Hi", 2, 2, "Hi", 5, 5, "there"))
  }

  @Test fun aPlaceholderReadsAsAnEmptyField() {
    // WhatsApp's empty message box: its placeholder as the text, unflagged, with no caret.
    assertEquals(Field("", 0, 0), InsertionPlan.field("Message", -1, -1, showingHint = false))
    assertEquals(Field("", 0, 0), InsertionPlan.field("Search", 0, 0, showingHint = true))
    assertEquals(Field("", 0, 0), InsertionPlan.field("", -1, -1, showingHint = false))
  }

  @Test fun anUnflaggedPlaceholderWithACaretReadsAsEmpty() {
    // WhatsApp's empty search box on a Galaxy A73: "Search…", unflagged, no hint, caret at 1.
    assertEquals(Field("", 0, 0), InsertionPlan.field("Search…", 1, 1, showingHint = false, hint = null))
    assertEquals(Field("", 0, 0), InsertionPlan.field("Search...", 0, 0, showingHint = false, hint = ""))
    val (text, start, end) = InsertionPlan.field("Search…", 1, 1, showingHint = false)
    assertEquals(Insertion("coffee at 6", 11), InsertionPlan.plan(text, start, end, text, start, end, "coffee at 6"))
  }

  @Test fun typedTextEndingInAnEllipsisIsKept() {
    // The caret past the start, a hint reported, or a selection: it's the user's text.
    assertEquals(Field("Wait…", 5, 5), InsertionPlan.field("Wait…", 5, 5, showingHint = false))
    assertEquals(Field("Search…", 1, 1), InsertionPlan.field("Search…", 1, 1, showingHint = false, hint = "Search…"))
    assertEquals(Field("Wait…", 0, 5), InsertionPlan.field("Wait…", 0, 5, showingHint = false))
    assertEquals(Field("Hi", 1, 1), InsertionPlan.field("Hi", 1, 1, showingHint = false))
  }

  @Test fun aFieldWithACaretKeepsItsText() {
    assertEquals(Field("Hi ", 3, 3), InsertionPlan.field("Hi ", 3, 3, showingHint = false))
    assertEquals(Field("Hi you", 3, 6), InsertionPlan.field("Hi you", 3, 6, showingHint = false))
  }

  @Test fun dictationReplacesAnUnflaggedPlaceholder() {
    val (text, start, end) = InsertionPlan.field("Message", -1, -1, showingHint = false)
    assertEquals(Insertion("Hello", 5), InsertionPlan.plan(text, start, end, text, start, end, "Hello"))
  }

  @Test fun wordsAfterTextAtACaretGetALeadingSpace() {
    // Seen on a Galaxy A73: "…Tishan." + "Oh," became "…Tishan.Oh,".
    assertEquals(Insertion("Tishan. Oh,", 11), InsertionPlan.plan("Tishan.", 7, 7, "Tishan.", 7, 7, "Oh,"))
    // Mid-text too: the space goes before the words, the caret after them.
    assertEquals(Insertion("Hi there!", 8), InsertionPlan.plan("Hi!", 2, 2, "Hi!", 2, 2, "there"))
    // After a closing quote.
    assertEquals(Insertion("said \"hi\" then", 14), InsertionPlan.plan("said \"hi\"", 9, 9, "said \"hi\"", 9, 9, "then"))
  }

  @Test fun noLeadingSpaceWhereNoneBelongs() {
    assertEquals(Insertion("Hi", 2), InsertionPlan.plan("", 0, 0, "", 0, 0, "Hi"))
    assertEquals(Insertion("One\nTwo", 7), InsertionPlan.plan("One\n", 4, 4, "One\n", 4, 4, "Two"))
    assertEquals(Insertion("Hi there", 8), InsertionPlan.plan("Hi ", 3, 3, "Hi ", 3, 3, "there"))
    assertEquals(Insertion("(note", 5), InsertionPlan.plan("(", 1, 1, "(", 1, 1, "note"))
    assertEquals(Insertion("said \"hi", 8), InsertionPlan.plan("said \"", 6, 6, "said \"", 6, 6, "hi"))
    assertEquals(Insertion("“hi", 3), InsertionPlan.plan("“", 1, 1, "“", 1, 1, "hi"))
    // Words that start with punctuation or a space.
    assertEquals(Insertion("Hi, there", 9), InsertionPlan.plan("Hi", 2, 2, "Hi", 2, 2, ", there"))
    assertEquals(Insertion("Done.", 5), InsertionPlan.plan("Done", 4, 4, "Done", 4, 4, "."))
    assertEquals(Insertion("Hi there", 8), InsertionPlan.plan("Hi", 2, 2, "Hi", 2, 2, " there"))
  }

  @Test fun aReplacedSelectionGetsNoLeadingSpace() {
    assertEquals(Insertion("Hifriend", 8), InsertionPlan.plan("Hiyou", 2, 5, "Hiyou", 2, 5, "friend"))
  }

  @Test fun pasteOnlyForAFieldThatTakesPasteButNotSetText() {
    // Samsung Notes' note body lists paste but not set-text.
    assertEquals(InsertMethod.PASTE, InsertionPlan.method(setText = false, paste = true))
    assertEquals(InsertMethod.SET_TEXT, InsertionPlan.method(setText = true, paste = true))
    assertEquals(InsertMethod.SET_TEXT, InsertionPlan.method(setText = true, paste = false))
    assertEquals(InsertMethod.SET_TEXT, InsertionPlan.method(setText = false, paste = false))
  }

  @Test fun aFieldWhoseTextMayBePartialIsNeverSet() {
    // Obsidian's note (CodeMirror in a WebView) lists set-text and paste, but shows accessibility only its laid-out lines.
    assertEquals(InsertMethod.PASTE, InsertionPlan.method(setText = true, paste = true, partial = true))
    assertEquals(InsertMethod.PASTE, InsertionPlan.method(setText = false, paste = true, partial = true))
    // No paste: nothing is written, rather than set-text over text it can't see.
    assertNull(InsertionPlan.method(setText = true, paste = false, partial = true))
    assertNull(InsertionPlan.method(setText = false, paste = false, partial = true))
  }

  @Test fun aMultiLineFieldInsideAWebViewReadsAsPartial() {
    assertTrue(InsertionPlan.partialText(true, listOf("android.widget.EditText", "android.view.View", "android.webkit.WebView")))
    assertTrue(InsertionPlan.partialText(true, listOf("android.webkit.WebView")))
    // A single-line web box (a search box) reports its whole value.
    assertFalse(InsertionPlan.partialText(false, listOf("android.widget.EditText", "android.webkit.WebView")))
    // Native boxes report all their text.
    assertFalse(InsertionPlan.partialText(true, listOf("android.widget.EditText", "android.widget.FrameLayout", null)))
    assertFalse(InsertionPlan.partialText(true, emptyList()))
  }

  @Test fun aPartialReadWithItsLinesAndBlankLinesMissingIsNeverWrittenBack() {
    // Allu's note, as Obsidian shows it to accessibility once paragraph 1 has scrolled away: paragraphs 2 to 5,
    // their blank lines left out. Setting the field's text to the plan would delete paragraph 1 and every blank line.
    val note = "P1.\n\nP2.\n\nP3.\n\nP4.\n\nP5 start. After this."
    val shown = "P2.\nP3.\nP4.\nP5 start. After this."
    val caret = shown.indexOf(" After")
    val plan = InsertionPlan.plan(shown, caret, caret, shown, caret, caret, "This is a test.")!!
    assertFalse(plan.text.contains("P1."))
    assertFalse(plan.text.contains("\n\n"))
    // So such a field is pasted into, and the paste carries the dictated words alone: nothing of the note is rewritten.
    assertEquals(InsertMethod.PASTE, InsertionPlan.method(setText = true, paste = true, partial = true))
    val pasted = InsertionPlan.pasted(plan, caret)
    assertEquals(" This is a test.", pasted)
    val after = note.replace("P5 start.", "P5 start.$pasted")
    assertTrue(after.startsWith("P1.\n\nP2.\n\nP3.\n\nP4.\n\n"))
  }

  @Test fun aLongPasteIntoAPartialFieldCountsWhenItsEndIsShown() {
    val words = (1..60).joinToString(" ") { "word$it" } + "."
    // Obsidian shows the lines around the caret after the paste: the end of the words, not their start.
    val before = "Paragraph 23 ends here."
    val after = (40..60).joinToString(" ") { "word$it" } + ". Paragraph 23 ends here."
    assertFalse(InsertionPlan.landed(before, after, words))
    assertTrue(InsertionPlan.landedInPart(before, after, words))
    // A field that didn't change, or shows none of the words, still hasn't taken them.
    assertFalse(InsertionPlan.landedInPart(before, before, words))
    assertFalse(InsertionPlan.landedInPart(before, "Something else.", words))
  }

  @Test fun aPastedListCountsWhenTheEditorHidesItsMarkdownMarks() {
    val before = "Paragraph 23 ends here."
    val words = "Plan for the week:\n- **Ship** the beta on Tuesday\n- Write the release notes\n- Check the crash rate daily"
    // Obsidian's live preview reports the list items without "- " and "**".
    val after = "Plan for the week:\nShip the beta on Tuesday\nWrite the release notes\nCheck the crash rate daily\nParagraph 23 ends here."
    assertFalse(InsertionPlan.landed(before, after, words))
    assertTrue(InsertionPlan.landedInPart(before, after, words))
  }

  @Test fun aPasteCarriesOnlyTheDictatedWordsWithTheirLeadingSpace() {
    val atCaret = InsertionPlan.plan("Hello", 5, 5, "Hello", 5, 5, "world")!!
    assertEquals(" world", InsertionPlan.pasted(atCaret, 5))
    val overSelection = InsertionPlan.plan("Hiyou", 2, 5, "Hiyou", 2, 5, "friend")!!
    assertEquals("friend", InsertionPlan.pasted(overSelection, 2))
  }

  @Test fun aFieldWithNoCaretReadsBackWithItsText() {
    // Reddit's search box (Compose) reports no caret (-1, -1) while holding the words just written.
    assertEquals("Best hiking trails.", InsertionPlan.readBack("Best hiking trails.", -1, -1, showingHint = false))
    assertTrue(InsertionPlan.landed("", InsertionPlan.readBack("Best hiking trails.", -1, -1, false), "Best hiking trails."))
    // A hint shown as text is still nothing, caret or not.
    assertEquals("", InsertionPlan.readBack("Search Reddit", -1, -1, showingHint = true))
    // With a caret, it reads as field() does.
    assertEquals("Hi there", InsertionPlan.readBack("Hi there", 8, 8, showingHint = false))
    assertEquals("", InsertionPlan.readBack("Search…", 0, 0, showingHint = false))
  }

  @Test fun aComposeBoxWithWordsButNoCaretKeepsItsWords() {
    // Reddit's search box holds "Best hiking trails." and reports no caret until it has accessibility focus.
    assertTrue(InsertionPlan.caretHidden("Best hiking trails.", -1, -1, showingHint = false))
    assertFalse(InsertionPlan.caretHidden("", -1, -1, showingHint = false))
    assertFalse(InsertionPlan.caretHidden("Search", -1, -1, showingHint = true))
    assertFalse(InsertionPlan.caretHidden("Hi", 2, 2, showingHint = false))
    // Once the box takes a caret at its end, the words go after its text, not over it.
    assertEquals(Insertion("Best hiking trails. Near Cape Town.", 35),
      InsertionPlan.plan("Best hiking trails.", 19, 19, "Best hiking trails.", 19, 19, "Near Cape Town."))
  }

  @Test fun typedWordsGoInAWordAtATime() {
    // Samsung Notes takes one long piece as a paste and adds a line break after it; a word at a time it doesn't.
    assertEquals(listOf("A", " brand", " new", " note."), InsertionPlan.typingChunks("A brand new note."))
    // The space before dictated words rides with the first word, and runs of spaces and line breaks stay as said.
    assertEquals(listOf(" And", " then"), InsertionPlan.typingChunks(" And then"))
    assertEquals(listOf("One.", "\n\nTwo", "  three"), InsertionPlan.typingChunks("One.\n\nTwo  three"))
    assertEquals(listOf("word"), InsertionPlan.typingChunks("word"))
    assertEquals(emptyList<String>(), InsertionPlan.typingChunks(""))
    // Every piece together is exactly the words.
    val long = "This is the first sentence. This is the second, with a comma.\nAnd a new line."
    assertEquals(long, InsertionPlan.typingChunks(long).joinToString(""))
  }

  @Test fun typingGoesOnlyWhereTheWordsWerePlanned() {
    val note = Field("Hi team,\n\nLunch is on Friday.", 29, 29)
    // The connection's caret sits where accessibility read it.
    assertTrue(InsertionPlan.sameCaret(note, "Hi team,\n\nLunch is on Friday.", ""))
    // It shows only the end of a long field's text: still the same place.
    assertTrue(InsertionPlan.sameCaret(note, "nch is on Friday.", ""))
    // Obsidian's live preview hides Markdown marks from accessibility; letters still match.
    assertTrue(InsertionPlan.sameCaret(Field("Plan\nShip it", 12, 12), "# Plan\n- **Ship** it", ""))
    // Another window of the same app, or a caret somewhere else: no typing.
    assertFalse(InsertionPlan.sameCaret(note, "Groceries: milk, eggs.", ""))
    assertFalse(InsertionPlan.sameCaret(note, "Hi team,\n\nLunch is", ""))
    // A selection must be the same words.
    val selected = Field("I'm inviting you all to lunch this Friday.", 24, 29)
    assertTrue(InsertionPlan.sameCaret(selected, "I'm inviting you all to ", "lunch"))
    assertFalse(InsertionPlan.sameCaret(selected, "I'm inviting you all to ", ""))
    // An empty field can't be told from another: counts as the same.
    assertTrue(InsertionPlan.sameCaret(Field("", 0, 0), "", ""))
  }

  @Test fun noLeadingSpaceAfterAZeroWidthCaretAnchorOnAnEmptyWebEditorLine() {
    // Gmail's WebView compose body anchors the caret on an empty line with U+200B (zero-width space).
    val anchored = "OpenWhispr 1.2.6 · Android 16\n---\n\n\u200b"
    val planned = InsertionPlan.plan(anchored, anchored.length, anchored.length, anchored, anchored.length, anchored.length, "Hello team.")!!
    assertEquals("Hello team.", InsertionPlan.pasted(planned, anchored.length))
  }
}
