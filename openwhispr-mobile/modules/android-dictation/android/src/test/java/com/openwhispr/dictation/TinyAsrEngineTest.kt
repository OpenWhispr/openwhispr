package com.openwhispr.dictation

import java.io.File
import java.util.zip.GZIPOutputStream
import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder

class TinyAsrEngineTest {
  @get:Rule val folder = TemporaryFolder()

  private fun download(content: String, modified: Long) = File(folder.root, "model.gz").apply {
    GZIPOutputStream(outputStream()).use { it.write(content.toByteArray()) }
    setLastModified(modified)
  }

  @Test fun picksTheModelThatKnowsTheLanguage() {
    assertEquals("en-es-it-pt.tzf", TinyAsrEngine.modelFor("en"))
    assertEquals("fr-de.tzf", TinyAsrEngine.modelFor("de"))
    assertThrows(IllegalArgumentException::class.java) { TinyAsrEngine.modelFor("ru") }
  }

  private val notNeeded: (List<String>) -> TinyAsrEngine.Heard? = { throw AssertionError("No detection expected") }

  @Test fun usesTheOnlyLanguageWithoutDetection() {
    assertEquals("de", TinyAsrEngine.chooseLanguage(listOf("de"), notNeeded))
  }

  @Test fun detectsAmongTheListedLanguagesOrAnyLanguage() {
    for (languages in listOf(listOf("en", "de"), emptyList())) {
      val language = TinyAsrEngine.chooseLanguage(languages) { candidates ->
        assertEquals(languages, candidates)
        TinyAsrEngine.Heard("de", 0.9f)
      }
      assertEquals("de", language)
    }
  }

  private fun hearing(listed: TinyAsrEngine.Heard, any: TinyAsrEngine.Heard) =
    { candidates: List<String> -> if (candidates.isEmpty()) any else listed }

  @Test fun rejectsAnotherLanguageThatSoundsLikeAListedOne() {
    val detect = hearing(listed = TinyAsrEngine.Heard("de", 0.01f), any = TinyAsrEngine.Heard("nl", 0.95f))
    assertThrows(TinyAsrEngine.UnsupportedLanguageException::class.java) {
      TinyAsrEngine.chooseLanguage(listOf("en", "de"), detect)
    }
  }

  @Test fun prefersAClearLanguageOutsideTheListOnly() {
    val listed = TinyAsrEngine.Heard("de", 0.4f)
    fun chosen(any: TinyAsrEngine.Heard) = TinyAsrEngine.chooseLanguage(listOf("en", "de"), hearing(listed, any))
    assertEquals("fr", chosen(TinyAsrEngine.Heard("fr", 0.9f)))
    assertEquals("de", chosen(TinyAsrEngine.Heard("fr", 0.5f)))
    assertEquals("de", chosen(TinyAsrEngine.Heard("nl", 0.5f)))
  }

  @Test fun stopsAtTheFirstAttemptWithText() {
    val attempts = mutableListOf<Pair<Int, Int>>()
    val text = TinyAsrEngine.firstText { beam, silence ->
      attempts += beam to silence
      if (silence > 0) "words" else ""
    }
    assertEquals("words", text)
    assertEquals(listOf(0 to 0, 0 to 8000), attempts)
  }

  @Test fun givesNoTextAfterThreeEmptyAttempts() {
    val attempts = mutableListOf<Pair<Int, Int>>()
    assertEquals("", TinyAsrEngine.firstText { beam, silence -> attempts += beam to silence; "" })
    assertEquals(listOf(0 to 0, 0 to 8000, 1 to 8000), attempts)
  }

  @Test fun findsNoLanguageInSilence() {
    assertNull(TinyAsrEngine.chooseLanguage(emptyList()) { null })
  }

  @Test fun rejectsSpeechThatIsClearlyInAnotherLanguage() {
    for (languages in listOf(listOf("en", "ru"), emptyList()))
      assertThrows(TinyAsrEngine.UnsupportedLanguageException::class.java) {
        TinyAsrEngine.chooseLanguage(languages) { TinyAsrEngine.Heard("ru", 0.9f) }
      }
  }

  @Test fun rejectsAListWithoutASupportedLanguageEvenWhenUnsure() {
    assertThrows(TinyAsrEngine.UnsupportedLanguageException::class.java) {
      TinyAsrEngine.chooseLanguage(listOf("ru", "pl")) { TinyAsrEngine.Heard("ru", 0.4f) }
    }
  }

  @Test fun picksASupportedLanguageWhenDetectionIsUnsure() {
    val asked = mutableListOf<List<String>>()
    val language = TinyAsrEngine.chooseLanguage(emptyList()) { candidates ->
      asked += candidates
      if (candidates.isEmpty()) TinyAsrEngine.Heard("nl", 0.4f) else TinyAsrEngine.Heard("de", 0.8f)
    }
    assertEquals("de", language)
    assertEquals(listOf("en", "es", "it", "pt", "fr", "de"), asked.last())
    assertEquals("en", TinyAsrEngine.chooseLanguage(listOf("en", "ru")) { TinyAsrEngine.Heard("ru", 0.5f) })
  }

  @Test fun unpacksOnceAndAgainAfterANewDownload() {
    download("first", 1_000_000)
    val file = TinyAsrEngine.unpacked(folder.root, "model")
    assertEquals("first", file.readText())
    file.writeText("kept")
    assertEquals("kept", TinyAsrEngine.unpacked(folder.root, "model").readText())
    download("second", file.lastModified() + 10_000)
    assertEquals("second", TinyAsrEngine.unpacked(folder.root, "model").readText())
    assertFalse(File(folder.root, "model.part").exists())
  }

  @Test fun asksForTheDownloadWhenAFileIsMissing() {
    val error = assertThrows(IllegalArgumentException::class.java) { TinyAsrEngine.unpacked(folder.root, "model") }
    assertTrue(error.message!!.contains("download"))
  }
}
