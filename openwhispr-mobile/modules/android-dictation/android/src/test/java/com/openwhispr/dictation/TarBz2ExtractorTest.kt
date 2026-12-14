package com.openwhispr.dictation

import org.apache.commons.compress.archivers.tar.TarArchiveEntry
import org.apache.commons.compress.archivers.tar.TarArchiveOutputStream
import org.apache.commons.compress.archivers.tar.TarConstants
import org.apache.commons.compress.compressors.bzip2.BZip2CompressorOutputStream
import org.junit.Assert.assertArrayEquals
import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Rule
import org.junit.Test
import org.junit.rules.TemporaryFolder
import java.io.File

class TarBz2ExtractorTest {
  @get:Rule val temporary = TemporaryFolder()

  private sealed class Spec {
    data class Dir(val name: String) : Spec()
    data class Regular(val name: String, val bytes: ByteArray) : Spec()
    data class Symlink(val name: String, val target: String) : Spec()
    data class Hardlink(val name: String, val target: String) : Spec()
  }

  private fun writeTarBz2(name: String, entries: List<Spec>): File {
    val file = File(temporary.root, name)
    file.outputStream().buffered().use { raw ->
      BZip2CompressorOutputStream(raw).use { bzip ->
        TarArchiveOutputStream(bzip).apply {
          setLongFileMode(TarArchiveOutputStream.LONGFILE_POSIX)
        }.use { tar ->
          for (spec in entries) {
            when (spec) {
              is Spec.Dir -> {
                val entry = TarArchiveEntry(if (spec.name.endsWith("/")) spec.name else "${spec.name}/", true)
                tar.putArchiveEntry(entry)
                tar.closeArchiveEntry()
              }
              is Spec.Regular -> {
                val entry = TarArchiveEntry(spec.name, true).apply { size = spec.bytes.size.toLong() }
                tar.putArchiveEntry(entry)
                tar.write(spec.bytes)
                tar.closeArchiveEntry()
              }
              is Spec.Symlink -> {
                val entry = TarArchiveEntry(spec.name, TarConstants.LF_SYMLINK, true).apply { linkName = spec.target }
                tar.putArchiveEntry(entry)
                tar.closeArchiveEntry()
              }
              is Spec.Hardlink -> {
                val entry = TarArchiveEntry(spec.name, TarConstants.LF_LINK, true).apply { linkName = spec.target }
                tar.putArchiveEntry(entry)
                tar.closeArchiveEntry()
              }
            }
          }
        }
      }
    }
    return file
  }

  @Test fun extractsSingleTopLevelFolderIntoFlatDestinationAndCleansStaging() {
    val encoderBytes = ByteArray(150_000) { (it % 251).toByte() }
    val tokensBytes = "a 0\nb 1\n".toByteArray(Charsets.UTF_8)
    val archive = writeTarBz2(
      "ribbon.tar.bz2",
      listOf(
        Spec.Dir("sherpa-onnx-ribbon-1-int8"),
        Spec.Regular("sherpa-onnx-ribbon-1-int8/encoder.int8.onnx", encoderBytes),
        Spec.Regular("sherpa-onnx-ribbon-1-int8/tokens.txt", tokensBytes),
      ),
    )
    val dest = File(temporary.root, "android-models/openwhispr-ribbon-1")

    TarBz2Extractor.extract(archive, dest)

    assertTrue(dest.isDirectory)
    assertArrayEquals(encoderBytes, File(dest, "encoder.int8.onnx").readBytes())
    assertArrayEquals(tokensBytes, File(dest, "tokens.txt").readBytes())
    assertEquals(setOf("encoder.int8.onnx", "tokens.txt"), dest.list()?.toSet())
    assertTrue(dest.parentFile!!.list()!!.none { it.contains(".extract-") })
  }

  @Test fun extractsFlatArchiveAndReplacesStaleDestinationFiles() {
    val dest = File(temporary.root, "android-models/openwhispr-ribbon-1").apply {
      mkdirs()
      File(this, "stale.onnx").writeBytes(byteArrayOf(9, 9, 9))
    }
    val archive = writeTarBz2(
      "flat.tar.bz2",
      listOf(Spec.Regular("tokens.txt", "ok".toByteArray(Charsets.UTF_8))),
    )

    TarBz2Extractor.extract(archive, dest)

    assertFalse(File(dest, "stale.onnx").exists())
    assertEquals("ok", File(dest, "tokens.txt").readText())
  }

  @Test fun rejectsPathTraversalAbsolutePathsNestedSubdirectoriesAndLinksWithoutTouchingDest() {
    val dest = File(temporary.root, "android-models/openwhispr-ribbon-1")
    val maliciousCases = listOf(
      listOf(Spec.Regular("../escape.txt", byteArrayOf(1))),
      listOf(Spec.Regular("sherpa-onnx-ribbon-1-int8/../../escape.txt", byteArrayOf(1))),
      listOf(Spec.Regular("/etc/passwd", byteArrayOf(1))),
      listOf(Spec.Regular("sherpa-onnx-ribbon-1-int8/sub/encoder.int8.onnx", byteArrayOf(1))),
      listOf(
        Spec.Regular("folder-a/encoder.int8.onnx", byteArrayOf(1)),
        Spec.Regular("folder-b/tokens.txt", byteArrayOf(2)),
      ),
      listOf(Spec.Symlink("sherpa-onnx-ribbon-1-int8/tokens.txt", "/etc/hosts")),
      listOf(Spec.Hardlink("sherpa-onnx-ribbon-1-int8/tokens.txt", "/etc/hosts")),
    )

    for ((index, entries) in maliciousCases.withIndex()) {
      val archive = writeTarBz2("bad-$index.tar.bz2", entries)
      assertThrows("Case $index should fail", IllegalArgumentException::class.java) {
        TarBz2Extractor.extract(archive, dest)
      }
      assertFalse(dest.exists())
      assertFalse(File(temporary.root, "escape.txt").exists())
      assertTrue(
        dest.parentFile?.list()?.none { it.contains(".extract-") } ?: true
      )
    }
  }

  @Test fun abortsMidExtractionWhenCancelledAndCleansStagingWithoutTouchingDest() {
    val largePayload = ByteArray(256 * 1024) { (it % 127).toByte() }
    val archive = writeTarBz2(
      "cancel.tar.bz2",
      listOf(
        Spec.Dir("sherpa-onnx-ribbon-1-int8"),
        Spec.Regular("sherpa-onnx-ribbon-1-int8/encoder.int8.onnx", largePayload),
        Spec.Regular("sherpa-onnx-ribbon-1-int8/tokens.txt", "a 0\n".toByteArray(Charsets.UTF_8)),
      ),
    )
    val dest = File(temporary.root, "android-models/openwhispr-ribbon-1")
    var checks = 0
    val error = assertThrows(IllegalStateException::class.java) {
      TarBz2Extractor.extract(archive, dest) {
        checks += 1
        checks >= 3
      }
    }
    assertEquals("Download cancelled.", error.message)
    assertFalse(dest.exists())
    assertTrue(dest.parentFile!!.list()!!.none { it.contains(".extract-") })
  }
}
