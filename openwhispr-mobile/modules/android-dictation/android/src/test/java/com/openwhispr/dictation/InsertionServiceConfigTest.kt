package com.openwhispr.dictation

import java.io.File
import org.junit.Assert.assertTrue
import org.junit.Test

class InsertionServiceConfigTest {
  private val config = File("src/main/res/xml/ow_insertion.xml").readText()

  @Test fun theServiceIsAnAccessibilityToolSoGmailComposeFromAMailtoLinkCanBeRead() {
    // Gmail's compose screen opened by a mailto: link is accessibility-data-sensitive: a service that
    // isn't a tool reads no text box there, and the bubble never shows.
    assertTrue(Regex("""android:isAccessibilityTool="true"""").containsMatchIn(config))
  }
}
