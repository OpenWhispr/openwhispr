package com.openwhispr.dictation

import kotlin.math.PI
import org.junit.Assert.*
import org.junit.Test

class BubblePolicyTest {
  private fun visible(
    appVisible: Boolean = false, practice: Boolean = false, accessibility: Boolean = true,
    typing: Boolean = false, hidden: Boolean = false, busy: Boolean = false,
  ) = BubblePolicy.visible(appVisible, practice, accessibility, typing, hidden, busy)

  @Test fun showsOnlyWhileATextBoxIsFocusedInAnotherApp() {
    assertTrue(visible(typing = true))
    assertFalse(visible(typing = false))
    assertFalse(visible(appVisible = true, typing = true))
  }

  @Test fun secondaryAndHardwareKeyboardEditorsDoNotRequireASoftKeyboard() {
    assertTrue(BubblePolicy.checkEditor(secondary = true, hardwareKeyboard = false, imeVisible = false))
    assertTrue(BubblePolicy.checkEditor(secondary = false, hardwareKeyboard = true, imeVisible = false))
    assertTrue(BubblePolicy.checkEditor(secondary = false, hardwareKeyboard = false, imeVisible = true))
    assertFalse(BubblePolicy.checkEditor(secondary = false, hardwareKeyboard = false, imeVisible = false))
  }

  @Test fun floatingDesktopImeToolbarDoesNotPushTheBubbleToTheTop() {
    assertNull(BubblePolicy.keyboardTop(top = 128, bottom = 288, screenHeight = 1080))
    assertNull(BubblePolicy.keyboardTop(top = 0, bottom = 1080, screenHeight = 1080))
    assertEquals(670, BubblePolicy.keyboardTop(top = 670, bottom = 1080, screenHeight = 1080))
  }

  @Test fun phonePositionStaysPutAsTheFloatingToolbarAppearsAndDisappearsAfterUndocking() {
    // Fold5 landscape. The same text field stays focused while the toolbar moves into place.
    val toolbar = listOf(null, 328 to 474, 140 to 286, null, 135 to 281, null, 135 to 281)
    fun position(bounds: Pair<Int, Int>?): Int {
      val keyboard = bounds?.let { BubblePolicy.keyboardTop(it.first, it.second, 904) }
      return BubblePolicy.bubbleTop(null, keyboard, 904, 147, 42, 126) - 36
    }
    assertEquals(listOf(378), toolbar.map(::position).distinct())
    assertEquals(335, position(560 to 904))
  }

  @Test fun followsFocusAcrossDisplaysOnlyBetweenGesturesAndDictations() {
    assertEquals(41, BubblePolicy.overlayDisplay(0, 41, busy = false, touching = false))
    assertEquals(41, BubblePolicy.overlayDisplay(41, 0, busy = true, touching = false))
    assertEquals(41, BubblePolicy.overlayDisplay(41, 0, busy = false, touching = true))
    assertEquals(0, BubblePolicy.overlayDisplay(41, 0, busy = false, touching = false))
  }

  @Test fun resumedPhoneAppDoesNotHideAnExternalEditorOrCancelItsRecording() {
    assertFalse(BubblePolicy.appOnBubbleDisplay(null, 0, 0, busy = false))
    assertFalse(BubblePolicy.appOnBubbleDisplay(0, 0, 41, busy = false))
    assertFalse(BubblePolicy.appOnBubbleDisplay(0, 41, 0, busy = true))
    assertTrue(BubblePolicy.appOnBubbleDisplay(0, 41, 0, busy = false))
    assertTrue(BubblePolicy.appOnBubbleDisplay(41, 41, 0, busy = true))
    assertTrue(BubblePolicy.appOnBubbleDisplay(41, 0, 41, busy = false))
  }

  @Test fun practiceAlwaysShowsAndAnActiveDictationStaysOnScreen() {
    assertTrue(visible(appVisible = true, practice = true))
    assertTrue(visible(busy = true, typing = false))
    assertTrue(visible(busy = true, hidden = true))
    assertFalse(visible(appVisible = true, busy = true))
  }

  @Test fun hidingForAnHourWinsOverTyping() {
    assertFalse(visible(typing = true, hidden = true))
  }

  @Test fun withoutAccessibilityTheBubbleFallsBackToShowingInTheBackground() {
    assertTrue(visible(accessibility = false))
    assertFalse(visible(accessibility = false, hidden = true))
  }

  @Test fun passwordAndReadOnlyFieldsNeverTakeDictation() {
    assertTrue(BubblePolicy.canDictate(editable = true, password = false))
    assertFalse(BubblePolicy.canDictate(editable = true, password = true))
    assertFalse(BubblePolicy.canDictate(editable = false, password = false))
  }

  @Test fun aFocusedContainerTakesDictationThroughTheOneTextBoxInsideIt() {
    // Samsung Notes: the focused ScrollView holds one EditText that isn't marked focused.
    assertEquals(0, BubblePolicy.containedField(listOf(false)))
    assertEquals(1, BubblePolicy.containedField(listOf(false, true, false)))
    assertNull(BubblePolicy.containedField(emptyList()))
    // Two boxes and no telling which one the keyboard types into: none.
    assertNull(BubblePolicy.containedField(listOf(false, false)))
    assertNull(BubblePolicy.containedField(listOf(true, true)))
  }

  @Test fun deepBelowAComposeScreenOnlyTheFocusedTextBoxTakesDictation() {
    // Reddit: the input-focused node is the whole Compose screen; its search or reply box sits far below.
    assertTrue(BubblePolicy.deepField(focused = true))
    // A lone box deep in a screen may be any field on it, so it isn't taken just for being alone.
    assertFalse(BubblePolicy.deepField(focused = false))
    assertTrue(BubblePolicy.DEEP_FIELD_NODES > BubblePolicy.CONTAINED_FIELD_NODES)
  }

  @Test fun releasedBubbleSettlesOnTheNearestEdge() {
    assertTrue(BubblePolicy.dockRight(700f, 1080))
    assertFalse(BubblePolicy.dockRight(300f, 1080))
  }

  @Test fun hideTargetCatchesOnlyANearbyBubble() {
    assertTrue(BubblePolicy.overTarget(540f, 1900f, 540f, 1950f, 120f))
    assertFalse(BubblePolicy.overTarget(540f, 1500f, 540f, 1950f, 120f))
  }

  @Test fun cancelTargetIsWiderThanTheCrossAndYieldsToTheBubble() {
    // ✕ centred at (400, 1000), 48 dp target at 3x density: 72 px each way.
    assertTrue(BubblePolicy.overCancel(400f, 1000f, 400f, 1000f, 72f, onBubble = false))
    assertTrue(BubblePolicy.overCancel(330f, 1070f, 400f, 1000f, 72f, onBubble = false))
    assertFalse(BubblePolicy.overCancel(300f, 1000f, 400f, 1000f, 72f, onBubble = false))
    assertFalse(BubblePolicy.overCancel(400f, 1100f, 400f, 1000f, 72f, onBubble = false))
    assertFalse(BubblePolicy.overCancel(460f, 1000f, 400f, 1000f, 72f, onBubble = true))
  }

  @Test fun bubbleSitsAboveTheKeyboardAndNeverOverIt() {
    // Default: just above the keyboard.
    assertEquals(1200 - 40 - 150, BubblePolicy.bubbleTop(null, 1200, 2400, 150, 40, 100))
    // Where the user left it, when that is above the keyboard.
    assertEquals(600, BubblePolicy.bubbleTop(600, 1200, 2400, 150, 40, 100))
    // Pushed up when the keyboard would cover it.
    assertEquals(1010, BubblePolicy.bubbleTop(1500, 1200, 2400, 150, 40, 100))
    // Never under the status bar.
    assertEquals(100, BubblePolicy.bubbleTop(10, 1200, 2400, 150, 40, 100))
  }

  @Test fun levelFollowsLoudness() {
    assertEquals(0f, BubblePolicy.level(ShortArray(160), 160), 0f)
    val quiet = BubblePolicy.level(ShortArray(160) { 100 }, 160)
    val loud = BubblePolicy.level(ShortArray(160) { 12000 }, 160)
    assertTrue(loud > quiet)
    assertTrue(loud <= 1f)
  }

  @Test fun normalSpeechFillsAboutHalfTheBarAndRoomNoiseStaysFlat() {
    // 0.01 of full scale is -40 dBFS, about where normal speech lands on the speech-recognition microphone.
    val speech = BubblePolicy.level(ShortArray(160) { if (it % 2 == 0) 328 else -328 }, 160)
    assertEquals(0.5f, speech, 0.02f)
    val roomNoise = BubblePolicy.level(ShortArray(160) { if (it % 2 == 0) 20 else -20 }, 160)
    assertEquals(0f, roomNoise, 0f)
  }

  @Test fun listeningDrawsTheLogosThreeBarsAndTheyMoveLikeAWaveform() {
    val half = (PI / 2).toFloat()
    // At rest: the logo, 9 / 20 / 9 dp, whatever the wave.
    assertArrayEquals(floatArrayOf(9f, 20f, 9f), BubblePolicy.bars(0f, 0f, 0f), 0.001f)
    assertArrayEquals(floatArrayOf(9f, 20f, 9f), BubblePolicy.bars(0f, 0f, 0f, wave = 2f), 0.001f)
    // At its crest a bar takes all its growth: the middle reaches 30 dp, a side 24.
    assertEquals(30f, BubblePolicy.bars(1f, 1f, 1f, wave = half)[1], 0.001f)
    assertEquals(24f, BubblePolicy.bars(1f, 1f, 1f, wave = half - 2.2f)[0], 0.001f)
    // Full voice, the bars stand at different heights.
    assertEquals(3, BubblePolicy.bars(1f, 1f, 1f, wave = -half).toSet().size)
    // As a syllable fades the middle drops first, and a side still carrying it stands above the middle.
    val fading = BubblePolicy.bars(0.3f, 1f, 1f, wave = half - 2.2f)
    assertTrue(fading[0] > fading[1])
    // As the wave turns, the heights change though the voice holds.
    assertFalse(BubblePolicy.bars(1f, 1f, 1f, wave = 0f).contentEquals(BubblePolicy.bars(1f, 1f, 1f, wave = 1f)))
    // Lagging sides: the middle can move before they do.
    assertArrayEquals(floatArrayOf(9f, 9f), BubblePolicy.bars(1f, 0f, 0f, wave = 1f).let { floatArrayOf(it[0], it[2]) }, 0.001f)
    // Silence breathes ±1 dp; a loud voice doesn't.
    assertArrayEquals(floatArrayOf(10f, 21f, 10f), BubblePolicy.bars(0f, 0f, 0f, breath = 1f), 0.001f)
    assertArrayEquals(BubblePolicy.bars(1f, 1f, 1f, wave = 1f), BubblePolicy.bars(1f, 1f, 1f, wave = 1f, breath = 1f), 0.001f)
  }

  @Test fun theWaveTurnsFasterTheLouderTheVoice() {
    val soft = BubblePolicy.waveStep(0f, 0f, 100L)
    val loud = BubblePolicy.waveStep(0f, 1f, 100L)
    assertTrue(soft > 0f)
    assertEquals((0.35f + 1.1f) / 0.35f, loud / soft, 0.01f)
    assertTrue(BubblePolicy.waveStep(6f, 1f, 100L) < 2 * PI)
  }

  @Test fun theReadyBubbleShrinksWhenIdleOrOverASearchFieldOnlyWhenThoseAreOn() {
    fun shrunk(ready: Boolean = true, idle: Boolean = false, whenIdle: Boolean = true, search: Boolean = false, inSearch: Boolean = false) =
      BubblePolicy.shrunk(ready, idle, whenIdle, search, inSearch)
    assertFalse(shrunk())
    assertTrue(shrunk(idle = true))
    assertFalse(shrunk(idle = true, whenIdle = false))
    assertTrue(shrunk(search = true, inSearch = true))
    assertFalse(shrunk(search = true))
    // Search-field shrinking is part of shrinking: with shrinking off, nothing shrinks.
    assertFalse(shrunk(search = true, inSearch = true, whenIdle = false))
    // Dictating, writing and results are always full size.
    assertFalse(shrunk(ready = false, idle = true, search = true, inSearch = true))
  }

  @Test fun searchFieldsAreFoundByIdHintDescriptionOrSearchView() {
    fun search(vararg labels: String?, classes: List<String?> = listOf("android.widget.EditText")) =
      BubblePolicy.searchField(labels.toList(), classes)
    assertTrue(search("com.app:id/search_src_text"))
    assertTrue(search("com.app:id/editSearch"))
    assertTrue(search("com.app:id/searchbox"))
    assertTrue(search(null, "Search contacts"))
    assertTrue(search("com.app:id/input", classes = listOf("android.widget.EditText", "androidx.appcompat.widget.SearchView")))
    assertFalse(search("com.app:id/research_notes"))
    assertFalse(search("com.app:id/message", "Type a message"))
    assertFalse(search())
  }

  @Test fun appearanceIsClampedToWhatTheBubbleCanShow() {
    assertEquals(0.8f, BubbleAppearance().alpha, 0f)
    assertEquals(1f, BubbleAppearance().scale, 0f)
    assertEquals(0.2f, BubbleAppearance(opacity = 0.05f).alpha, 0f)
    assertEquals(1f, BubbleAppearance(opacity = 3f).alpha, 0f)
    assertEquals(0.8f, BubbleAppearance(opacity = Float.NaN).alpha, 0f)
    assertEquals(48 / 64f, BubbleAppearance(size = 10).scale, 0f)
    assertEquals(88 / 64f, BubbleAppearance(size = 200).scale, 0f)
  }

  @Test fun restoresOnlyAChoiceTheUserLeftOnWithPermissionsStillGranted() {
    assertTrue(BubblePolicy.shouldRestore(wanted = true, sdk = 34, overlay = true, microphone = true))
    assertFalse(BubblePolicy.shouldRestore(wanted = false, sdk = 34, overlay = true, microphone = true))
    assertFalse(BubblePolicy.shouldRestore(wanted = true, sdk = 34, overlay = false, microphone = true))
    assertFalse(BubblePolicy.shouldRestore(wanted = true, sdk = 34, overlay = true, microphone = false))
    assertFalse(BubblePolicy.shouldRestore(wanted = true, sdk = 25, overlay = true, microphone = true))
  }

  @Test fun aSavedSizeOutsideTheBubbleRangeFallsBackToMedium() {
    assertEquals(48, BubblePolicy.restoredSize(48))
    assertEquals(80, BubblePolicy.restoredSize(80))
    assertEquals(64, BubblePolicy.restoredSize(0))
    assertEquals(64, BubblePolicy.restoredSize(200))
  }

  @Test fun keepsThePipelineAwakeOnlyWhileADictationIsInFlight() {
    assertTrue(BubblePolicy.keepsPipelineAwake(BubbleState.LISTENING, false))
    assertTrue(BubblePolicy.keepsPipelineAwake(BubbleState.PROCESSING, false))
    assertTrue(BubblePolicy.keepsPipelineAwake(BubbleState.READY, true))
    for (state in listOf(BubbleState.READY, BubbleState.RETRY, BubbleState.RECOVER))
      assertFalse(BubblePolicy.keepsPipelineAwake(state, false))
  }

  @Test fun theWindowFollowsSizeAndLookOpacityInEveryState() {
    // Josh, 20 Nov: listening and writing were solid; the bubble keeps its opacity throughout.
    val faint = BubbleAppearance(opacity = 0.5f).alpha
    assertEquals(0.5f, BubblePolicy.windowAlpha(faint, menuOpen = false), 0f)
    assertEquals(1f, BubblePolicy.windowAlpha(1f, menuOpen = false), 0f)
    // The open menu keeps its readability floor, and never goes below it.
    assertEquals(BubbleMenuPolicy.MENU_MIN_ALPHA, BubblePolicy.windowAlpha(faint, menuOpen = true), 0f)
    assertEquals(0.9f, BubblePolicy.windowAlpha(0.9f, menuOpen = true), 0f)
  }

  @Test fun theStatusTabFollowsOpacityButStaysReadable() {
    assertEquals(BubbleMenuPolicy.MENU_MIN_ALPHA, BubblePolicy.tabAlpha(0.3f), 0f)
    assertEquals(0.95f, BubblePolicy.tabAlpha(0.95f), 0f)
    assertEquals(1f, BubblePolicy.tabAlpha(1f), 0f)
  }

  private fun layer(
    current: OverlayLayer = OverlayLayer.APP, accessibility: Boolean = true, locked: Boolean = false,
    systemField: Boolean = false, busy: Boolean = false, touching: Boolean = false, presentation: Boolean = false,
  ) = BubblePolicy.overlayLayer(current, accessibility, locked, systemField, busy, touching, presentation)

  @Test fun presentationEditorRequiresTheConnectedServiceAndAnUnlockedScreen() {
    assertEquals(OverlayLayer.ABOVE_SHADE, layer(presentation = true))
    assertEquals(OverlayLayer.APP, layer(presentation = true, locked = true))
    assertEquals(OverlayLayer.APP, layer(presentation = true, accessibility = false))
    assertEquals(OverlayLayer.APP, layer(current = OverlayLayer.ABOVE_SHADE, presentation = true, locked = true, busy = true))
    assertEquals(OverlayLayer.APP, layer(current = OverlayLayer.ABOVE_SHADE, presentation = false))
  }

  @Test fun presentationLayerChangesWaitForTheEndOfAGestureOrDictation() {
    assertEquals(OverlayLayer.APP, layer(presentation = true, touching = true))
    assertEquals(OverlayLayer.APP, layer(presentation = true, busy = true))
    assertEquals(OverlayLayer.ABOVE_SHADE, layer(current = OverlayLayer.ABOVE_SHADE, touching = true))
    assertEquals(OverlayLayer.ABOVE_SHADE, layer(current = OverlayLayer.ABOVE_SHADE, busy = true))
  }

  @Test fun goesAboveTheShadeOnlyForATextBoxInASystemWindow() {
    assertEquals(OverlayLayer.ABOVE_SHADE, layer(systemField = true))
    assertEquals(OverlayLayer.APP, layer(systemField = false))
    // An ordinary app field keeps the app layer, and the shade closing brings the bubble back to it.
    assertEquals(OverlayLayer.APP, layer(current = OverlayLayer.ABOVE_SHADE, systemField = false))
  }

  @Test fun staysInTheAppLayerWithoutTheAccessibilityService() {
    assertEquals(OverlayLayer.APP, layer(accessibility = false, systemField = true))
    assertEquals(OverlayLayer.APP, layer(current = OverlayLayer.ABOVE_SHADE, accessibility = false, busy = true, touching = true))
  }

  @Test fun neverStaysAboveTheLockScreen() {
    // The accessibility layer draws over the keyguard: a dictation in flight, a finger or a Reply box
    // on the lock screen never keeps the bubble there.
    assertEquals(OverlayLayer.APP, layer(current = OverlayLayer.ABOVE_SHADE, locked = true, busy = true))
    assertEquals(OverlayLayer.APP, layer(current = OverlayLayer.ABOVE_SHADE, locked = true, touching = true))
    assertEquals(OverlayLayer.APP, layer(locked = true, systemField = true))
  }

  @Test fun aDictationInFlightKeepsItsLayer() {
    assertEquals(OverlayLayer.ABOVE_SHADE, layer(current = OverlayLayer.ABOVE_SHADE, busy = true))
    assertEquals(OverlayLayer.APP, layer(current = OverlayLayer.APP, busy = true))
    // A Reply box focused mid-dictation still lifts the bubble above the shade.
    assertEquals(OverlayLayer.ABOVE_SHADE, layer(current = OverlayLayer.APP, busy = true, systemField = true))
  }

  @Test fun neverChangesLayerUnderAFinger() {
    assertEquals(OverlayLayer.APP, layer(current = OverlayLayer.APP, systemField = true, touching = true))
    assertEquals(OverlayLayer.ABOVE_SHADE, layer(current = OverlayLayer.ABOVE_SHADE, touching = true))
  }

  @Test fun editorInputTypesTakeDictationExceptNullAndPasswords() {
    // Gmail's mailto: subject (EditText) and body (WebView) report text input types, with flags above bit 11.
    assertTrue(BubblePolicy.canDictateInputType(0x00004031)) // TYPE_CLASS_TEXT | TYPE_TEXT_VARIATION_EMAIL_SUBJECT | CAP_SENTENCES
    assertTrue(BubblePolicy.canDictateInputType(0x000200a1)) // TYPE_CLASS_TEXT | TYPE_TEXT_VARIATION_WEB_EDIT_TEXT | MULTI_LINE
    assertTrue(BubblePolicy.canDictateInputType(0x00000002)) // TYPE_CLASS_NUMBER (plain number box)
    // TYPE_NULL (0) isn't a text editor; every text or number password variation stays off-limits, flags included.
    assertFalse(BubblePolicy.canDictateInputType(0))
    assertFalse(BubblePolicy.canDictateInputType(0x00000081)) // TYPE_TEXT_VARIATION_PASSWORD
    assertFalse(BubblePolicy.canDictateInputType(0x00080081)) // TYPE_TEXT_VARIATION_PASSWORD | FLAG_NO_SUGGESTIONS
    assertFalse(BubblePolicy.canDictateInputType(0x00000091)) // TYPE_TEXT_VARIATION_VISIBLE_PASSWORD
    assertFalse(BubblePolicy.canDictateInputType(0x000000e1)) // TYPE_TEXT_VARIATION_WEB_PASSWORD
    assertFalse(BubblePolicy.canDictateInputType(0x00000012)) // TYPE_NUMBER_VARIATION_PASSWORD
  }

  @Test fun editorSearchAndFieldIdentityFollowEditorAttributes() {
    // IME_ACTION_SEARCH (3) in the bottom byte of imeOptions marks a search box, even with IME flags set.
    assertTrue(BubblePolicy.editorSearchField(0x02000003, listOf(null)))
    assertTrue(BubblePolicy.editorSearchField(0x00000006, listOf("Search mail")))
    assertFalse(BubblePolicy.editorSearchField(0x00000005, listOf("Subject", "Compose email")))
    // Subject and body in the same compose screen get distinct keys, and re-reading the same field matches.
    val subject = BubblePolicy.editorFieldKey("com.google.android.gm", 101, "subject", "Subject", 0x4031, 0x05)
    val body = BubblePolicy.editorFieldKey("com.google.android.gm", 102, "body", "Compose email", 0x200a1, 0x01)
    assertNotEquals(subject, body)
    assertEquals(subject, BubblePolicy.editorFieldKey("com.google.android.gm", 101, "subject", "Subject", 0x4031, 0x05))
  }
}
