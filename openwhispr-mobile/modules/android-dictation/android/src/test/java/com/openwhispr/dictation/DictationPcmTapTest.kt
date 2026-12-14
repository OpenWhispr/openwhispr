package com.openwhispr.dictation

import org.junit.Assert.*
import org.junit.Test

/** 16 kHz: 20 ms reads are 640 bytes, 100 ms chunks 3,200. */
class DictationPcmTapTest {
  private val sent = mutableListOf<ByteArray>()
  private val voices = mutableListOf<Boolean>()
  private val tap = DictationPcmTap(16000) { bytes, voiced -> sent.add(bytes); voices.add(voiced) }
  private fun read(ms: Int, value: Byte = 1) = repeat(ms / 20) { tap.frame(ByteArray(640) { value }) }

  @Test fun nothingIsSentUntilAsked() {
    read(500)
    assertTrue(sent.isEmpty())
  }

  @Test fun askingSendsTheHeldStartThenStreamsInChunks() {
    read(300, 1)
    assertTrue(tap.stream())
    assertEquals(3, sent.size)
    read(200, 2)
    assertEquals(5, sent.size)
    assertTrue(sent.all { it.size == 3200 })
    assertEquals(1.toByte(), sent[0][0])
    assertEquals(2.toByte(), sent[4][0])
  }

  @Test fun endSendsTheLastPartialChunk() {
    tap.stream()
    read(140)
    tap.end()
    assertEquals(listOf(3200, 1280), sent.map { it.size })
    read(100)
    assertEquals(2, sent.size)
  }

  @Test fun cancelledEndDropsTrailingPartialChunk() {
    tap.stream()
    read(140)
    tap.end(flush = false)
    assertEquals(listOf(3200), sent.map { it.size })
  }

  @Test fun aStartNoLongerHeldIsNeverStreamed() {
    read(DictationPcmTap.REPLAY_MS + 200)
    assertFalse(tap.stream())
    read(200)
    assertTrue(sent.isEmpty())
  }

  @Test fun aTakeNobodyAskedForSendsNothingAtEnd() {
    read(150)
    tap.end()
    assertFalse(tap.stream())
    assertTrue(sent.isEmpty())
  }

  @Test fun eachChunkSaysWhetherTheMeterHeardAVoice() {
    tap.stream()
    read(100)
    tap.level(0.6f); read(20); read(80)
    tap.level(0.05f); read(100)
    assertEquals(listOf(false, true, false), voices)
  }
}
