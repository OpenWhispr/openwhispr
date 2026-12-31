package com.openwhispr.dictation

import java.io.File
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class InsertionServiceConfigTest {
  private val config = File("src/main/res/xml/ow_insertion.xml").readText()

  @Test fun shortcutsCanOptInWithoutFilteringAnyKeysByDefault() {
    assertTrue(config.contains("""android:canRequestFilterKeyEvents="true""""))
    assertFalse(config.contains("flagRequestFilterKeyEvents"))
  }

  @Test fun theServiceStaysNotAnAccessibilityToolAndKeepsItsInputMethodConnection() {
    // Google Play reserves isAccessibilityTool="true" for disability tools and lists voice assistants
    // as ineligible. Screens marked accessibility-data-sensitive (Gmail's mailto: compose) are reached
    // through flagInputMethodEditor instead.
    assertTrue(Regex("""android:isAccessibilityTool="false"""").containsMatchIn(config))
    assertFalse(Regex("""android:isAccessibilityTool="true"""").containsMatchIn(config))
    assertTrue(Regex("""flagInputMethodEditor""").containsMatchIn(config))
  }
}
