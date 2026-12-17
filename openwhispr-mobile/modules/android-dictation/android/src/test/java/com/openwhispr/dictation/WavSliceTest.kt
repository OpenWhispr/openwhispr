package com.openwhispr.dictation

import org.junit.Assert.*
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File
import java.net.URI
import java.nio.ByteBuffer
import java.nio.ByteOrder

class WavSliceTest {
  @get:Rule val temporary = TemporaryFolder()

  private fun writeMonoWav(file: File, sampleRate: Int, samples: ShortArray) {
    val dataBytes = samples.size * 2
    val buf = ByteBuffer.allocate(44 + dataBytes).order(ByteOrder.LITTLE_ENDIAN)
    buf.put("RIFF".toByteArray(Charsets.US_ASCII))
    buf.putInt(36 + dataBytes)
    buf.put("WAVEfmt ".toByteArray(Charsets.US_ASCII))
    buf.putInt(16)
    buf.putShort(1)
    buf.putShort(1)
    buf.putInt(sampleRate)
    buf.putInt(sampleRate * 2)
    buf.putShort(2)
    buf.putShort(16)
    buf.put("data".toByteArray(Charsets.US_ASCII))
    buf.putInt(dataBytes)
    samples.forEach { buf.putShort(it) }
    file.writeBytes(buf.array())
  }

  @Test fun returnsNoTailUriWhenRemainingTailIsUnderOneSecond() {
    val wav = File(temporary.root, "short-tail.wav")
    // 2.5 seconds at 24 kHz = 60,000 samples; checkpoint at 1,800 ms leaves 700 ms (< 1,000 ms).
    writeMonoWav(wav, 24000, ShortArray(60000) { (it % 1000).toShort() })
    val res = WavSlice.sliceTail(temporary.root, wav, 1800.0)
    assertEquals(2500.0, res["durationMs"] as Double, 0.1)
    assertNull(res["tailUri"])
  }

  @Test fun returnsNoTailUriWithoutWritingToDiskWhenTailExceedsMaxTailMs() {
    val wav = File(temporary.root, "huge-tail.wav")
    writeMonoWav(wav, 24000, ShortArray(72000) { 100 })
    val res = WavSlice.sliceTail(temporary.root, wav, 0.0, maxTailMs = 1500.0)
    assertEquals(3000.0, res["durationMs"] as Double, 0.1)
    assertNull(res["tailUri"])
    assertEquals(emptyList<String>(), temporary.root.list()?.filter { it.startsWith("meeting-tail-") } ?: emptyList<String>())
  }

  @Test fun slicesExactTailWithValidWavHeaderWhenAtLeastOneSecondRemains() {
    val wav = File(temporary.root, "meeting.wav")
    // 3.0 seconds at 24 kHz = 72,000 samples; slice from 1,000 ms -> 2.0 s (48,000 samples) tail.
    val allSamples = ShortArray(72000) { (it % 3000 - 1500).toShort() }
    writeMonoWav(wav, 24000, allSamples)

    val res = WavSlice.sliceTail(temporary.root, wav, 1000.0)
    assertEquals(3000.0, res["durationMs"] as Double, 0.1)
    val tailUri = res["tailUri"] as? String
    assertNotNull(tailUri)

    val tailFile = File(URI(tailUri!!))
    assertTrue(tailFile.isFile)
    val bytes = tailFile.readBytes()
    assertEquals(44 + 48000 * 2, bytes.size)

    val header = ByteBuffer.wrap(bytes).order(ByteOrder.LITTLE_ENDIAN)
    assertEquals("RIFF", bytes.copyOfRange(0, 4).toString(Charsets.US_ASCII))
    assertEquals(36 + 48000 * 2, header.getInt(4))
    assertEquals(24000, header.getInt(24))
    assertEquals(48000 * 2, header.getInt(40))

    val payload = ByteBuffer.wrap(bytes, 44, bytes.size - 44).slice().order(ByteOrder.LITTLE_ENDIAN)
    assertEquals(allSamples[24000], payload.getShort(0))
    assertEquals(allSamples[71999], payload.getShort((48000 - 1) * 2))
  }

  @Test fun pcm16WavSourceStreamsAndDownsamplesMultiChunk24kHzWithoutBoundsErrors() {
    val wav = File(temporary.root, "meeting-24k.wav")
    // 2.5 seconds at 24 kHz = 60,000 frames (> 3x the 16,384-frame streaming chunk size).
    val samples = ShortArray(60000) { 16384 }
    writeMonoWav(wav, 24000, samples)

    val src = DiarizationEngine.Pcm16WavSource.tryOpen(wav)
    assertNotNull(src)
    assertEquals(40000L, src!!.totalSamples16k)

    val window = src.readWindow16k(0L, 40000) {}
    assertEquals(40000, window.size)
    assertEquals(0.5f, window.first(), 0.001f)
    assertEquals(0.5f, window.last(), 0.001f)
  }
}
