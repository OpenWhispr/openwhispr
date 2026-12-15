package com.openwhispr.dictation

import org.apache.commons.compress.archivers.tar.TarArchiveEntry
import org.apache.commons.compress.archivers.tar.TarArchiveInputStream
import org.apache.commons.compress.compressors.bzip2.BZip2CompressorInputStream
import java.io.File
import java.util.UUID

/**
 * Extracts a single-directory or flat `.tar.bz2` model bundle into `destDir` via a sibling
 * staging directory, rejecting path traversal, symlinks, hardlinks, absolute paths, and nested
 * subdirectories.
 */
object TarBz2Extractor {
  private const val BUFFER_BYTES = 64 * 1024

  fun extract(archive: File, destDir: File, isCancelled: () -> Boolean = { false }) {
    require(archive.isFile) { "Archive does not exist: ${archive.path}" }
    val parent = requireNotNull(destDir.canonicalFile.parentFile) { "Invalid destination directory." }
    parent.mkdirs()
    val staging = File(parent, ".${destDir.name}.extract-${UUID.randomUUID()}").canonicalFile
    check(staging.mkdir()) { "Cannot create temporary extraction directory." }

    try {
      var topLevelPrefix: String? = null
      var sawFlatEntry = false
      var extractedFiles = 0

      archive.inputStream().buffered(BUFFER_BYTES).use { raw ->
        BZip2CompressorInputStream(raw).use { bzip ->
          TarArchiveInputStream(bzip).use { tar ->
            val buffer = ByteArray(BUFFER_BYTES)
            while (true) {
              check(!isCancelled()) { "Download cancelled." }
              val entry = tar.nextEntry ?: break
              val targetName = resolveEntryFileName(entry, topLevelPrefix, sawFlatEntry) { prefix, flat ->
                topLevelPrefix = prefix
                sawFlatEntry = flat
              } ?: continue

              val out = File(staging, targetName).canonicalFile
              require(out.parentFile == staging) { "Archive entry escapes destination: ${entry.name}" }
              require(!out.exists()) { "Duplicate archive entry: $targetName" }

              out.outputStream().buffered(BUFFER_BYTES).use { output ->
                while (true) {
                  check(!isCancelled()) { "Download cancelled." }
                  val count = tar.read(buffer)
                  if (count < 0) break
                  output.write(buffer, 0, count)
                }
              }
              extractedFiles += 1
            }
          }
        }
      }

      check(extractedFiles > 0) { "Archive contains no model files." }
      check(!isCancelled()) { "Download cancelled." }

      val canonicalDest = destDir.canonicalFile
      if (canonicalDest.exists()) {
        check(canonicalDest.deleteRecursively()) { "Cannot clear model destination directory." }
      }
      if (!staging.renameTo(canonicalDest)) {
        check(canonicalDest.mkdirs()) { "Cannot create model destination directory." }
        for (stagedFile in staging.listFiles().orEmpty()) {
          val destination = File(canonicalDest, stagedFile.name)
          check(stagedFile.renameTo(destination)) { "Cannot move extracted file ${stagedFile.name}." }
        }
      }
    } finally {
      if (staging.exists()) {
        staging.deleteRecursively()
      }
    }
  }

  private fun resolveEntryFileName(
    entry: TarArchiveEntry,
    currentPrefix: String?,
    sawFlatEntry: Boolean,
    updateLayout: (prefix: String?, flat: Boolean) -> Unit,
  ): String? {
    val rawName = entry.name
    require(rawName.isNotEmpty()) { "Empty archive entry name." }
    require(!rawName.startsWith("/") && !rawName.contains('\\') && !rawName.contains('\u0000')) {
      "Unsafe archive entry path: $rawName"
    }
    require(
      !entry.isSymbolicLink &&
        !entry.isLink &&
        !entry.isCharacterDevice &&
        !entry.isBlockDevice &&
        !entry.isFIFO
    ) {
      "Unsupported archive entry type: $rawName"
    }

    if (entry.isDirectory) {
      val trimmed = rawName.trimEnd('/')
      require(trimmed.isNotEmpty()) { "Unsafe archive directory entry: $rawName" }
      val parts = trimmed.split('/')
      require(parts.none { it.isEmpty() || it == "." || it == ".." }) {
        "Unsafe archive directory entry: $rawName"
      }
      require(parts.size == 1 && !sawFlatEntry && (currentPrefix == null || currentPrefix == parts[0])) {
        "Subdirectories are not allowed in model archive: $rawName"
      }
      updateLayout(parts[0], false)
      return null
    }

    require(entry.isFile && !rawName.endsWith('/')) { "Unsupported archive entry: $rawName" }
    val parts = rawName.split('/')
    require(parts.none { it.isEmpty() || it == "." || it == ".." }) {
      "Unsafe archive entry path: $rawName"
    }
    return when (parts.size) {
      1 -> {
        require(currentPrefix == null) { "Mixed flat and nested entries in model archive: $rawName" }
        updateLayout(null, true)
        parts[0]
      }
      2 -> {
        require(!sawFlatEntry && (currentPrefix == null || currentPrefix == parts[0])) {
          "Subdirectories are not allowed in model archive: $rawName"
        }
        updateLayout(parts[0], false)
        parts[1]
      }
      else -> throw IllegalArgumentException("Subdirectories are not allowed in model archive: $rawName")
    }
  }
}
