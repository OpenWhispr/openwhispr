package com.openwhispr.dictation

import java.io.File
import java.io.FileOutputStream
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.ByteOrder

/**
 * Inspects a meeting WAV recorded by [MeetingCaptureService] and optionally slices its
 * untranscribed tail `[startMs, durationMs]` to a cache WAV in O(1) memory, so recovering an
 * interrupted 30-minute Cloud meeting never has to re-upload the already-checkpointed audio.
 */
internal object WavSlice {
  private const val HEADER_BYTES = 44
  private const val MIN_TAIL_MS = 1000.0
  private const val DEFAULT_MAX_TAIL_MS = 180_000.0
  private const val STALE_CACHE_TTL_MS = 3_600_000L

  fun sliceTail(
    cacheDir: File,
    source: File,
    startMs: Double,
    maxTailMs: Double = DEFAULT_MAX_TAIL_MS,
  ): Map<String, Any?> {
    sweepStaleCacheTails(cacheDir)
    if (!startMs.isFinite() || !source.isFile || source.length() <= HEADER_BYTES) {
      return mapOf("durationMs" to 0.0, "tailUri" to null)
    }
    RandomAccessFile(source, "r").use { input ->
      val riffHeader = ByteArray(12)
      input.readFully(riffHeader)
      check(String(riffHeader, 0, 4) == "RIFF" && String(riffHeader, 8, 4) == "WAVE") {
        "Not a WAV file."
      }

      var format = -1
      var channels = -1
      var sampleRate = -1
      var bitsPerSample = -1
      var dataOffset = -1L
      var dataDeclaredBytes = 0L
      val chunkHdr = ByteArray(8)

      while (input.filePointer + 8L <= input.length()) {
        input.readFully(chunkHdr)
        val chunkId = String(chunkHdr, 0, 4)
        val chunkSize = ByteBuffer.wrap(chunkHdr, 4, 4).order(ByteOrder.LITTLE_ENDIAN).int.toLong() and 0xFFFF_FFFFL
        val chunkStart = input.filePointer
        if (chunkId == "fmt " && chunkSize >= 16L && chunkStart + chunkSize <= input.length()) {
          val fmtBytes = ByteArray(16)
          input.readFully(fmtBytes)
          val fmt = ByteBuffer.wrap(fmtBytes).order(ByteOrder.LITTLE_ENDIAN)
          format = fmt.getShort(0).toInt() and 0xFFFF
          channels = fmt.getShort(2).toInt() and 0xFFFF
          sampleRate = fmt.getInt(4)
          bitsPerSample = fmt.getShort(14).toInt() and 0xFFFF
        } else if (chunkId == "data") {
          dataOffset = chunkStart
          dataDeclaredBytes = chunkSize
          break
        }
        val padded = chunkSize + (chunkSize and 1L)
        val nextPos = chunkStart + padded
        if (nextPos <= chunkStart || nextPos > input.length()) break
        input.seek(nextPos)
      }

      check(
        dataOffset >= 0L &&
          format == 1 &&
          bitsPerSample == 16 &&
          channels in 1..2 &&
          sampleRate > 0,
      ) { "Unsupported WAV." }

      val bytesPerFrame = channels * 2
      val availableBytes = (input.length() - dataOffset).coerceAtLeast(0L)
      // An unfinalized live WAV from a killed process may still carry placeholder size 0 in the
      // header while real PCM frames were already flushed to disk; prefer actual available bytes
      // when `dataDeclaredBytes == 0L`, otherwise cap to `minOf(availableBytes, dataDeclaredBytes)`.
      val rawDataBytes = if (dataDeclaredBytes > 0L) minOf(availableBytes, dataDeclaredBytes) else availableBytes
      val totalDataBytes = (rawDataBytes / bytesPerFrame) * bytesPerFrame
      val totalFrames = totalDataBytes / bytesPerFrame
      val durationMs = totalFrames * 1000.0 / sampleRate
      val clampedStartMs = startMs.coerceAtLeast(0.0)
      val tailMs = durationMs - clampedStartMs
      if (tailMs < MIN_TAIL_MS || (maxTailMs > 0.0 && tailMs > maxTailMs)) {
        return mapOf("durationMs" to durationMs, "tailUri" to null)
      }

      val startFrame = ((clampedStartMs * sampleRate) / 1000.0).toLong().coerceIn(0L, totalFrames)
      val startByte = dataOffset + startFrame * bytesPerFrame
      val sliceDataBytes = (dataOffset + totalDataBytes - startByte).coerceAtLeast(0L)
      if (sliceDataBytes <= 0L || sliceDataBytes > Int.MAX_VALUE - HEADER_BYTES) {
        return mapOf("durationMs" to durationMs, "tailUri" to null)
      }

      val outFile = File(cacheDir, "meeting-tail-${System.nanoTime()}.wav")
      try {
        val outHeader = buildCanonicalPcmHeader(channels, sampleRate, bitsPerSample, sliceDataBytes.toInt())
        FileOutputStream(outFile).use { output ->
          output.write(outHeader)
          input.seek(startByte)
          val chunk = ByteArray(65536)
          var remaining = sliceDataBytes
          while (remaining > 0L) {
            val toRead = minOf(chunk.size.toLong(), remaining).toInt()
            val read = input.read(chunk, 0, toRead)
            if (read <= 0) break
            output.write(chunk, 0, read)
            remaining -= read
          }
        }
        return mapOf("durationMs" to durationMs, "tailUri" to outFile.toURI().toString())
      } catch (error: Exception) {
        outFile.delete()
        throw error
      }
    }
  }

  private fun buildCanonicalPcmHeader(
    channels: Int,
    sampleRate: Int,
    bitsPerSample: Int,
    dataBytes: Int,
  ): ByteArray {
    val blockAlign = channels * (bitsPerSample / 8)
    val byteRate = sampleRate * blockAlign
    val buf = ByteBuffer.allocate(HEADER_BYTES).order(ByteOrder.LITTLE_ENDIAN)
    buf.put("RIFF".toByteArray(Charsets.US_ASCII))
    buf.putInt(36 + dataBytes)
    buf.put("WAVEfmt ".toByteArray(Charsets.US_ASCII))
    buf.putInt(16)
    buf.putShort(1)
    buf.putShort(channels.toShort())
    buf.putInt(sampleRate)
    buf.putInt(byteRate)
    buf.putShort(blockAlign.toShort())
    buf.putShort(bitsPerSample.toShort())
    buf.put("data".toByteArray(Charsets.US_ASCII))
    buf.putInt(dataBytes)
    return buf.array()
  }

  private fun sweepStaleCacheTails(cacheDir: File) {
    runCatching {
      val now = System.currentTimeMillis()
      cacheDir.listFiles()?.forEach { file ->
        if (
          file.isFile &&
          file.name.startsWith("meeting-tail-") &&
          file.name.endsWith(".wav") &&
          now - file.lastModified() > STALE_CACHE_TTL_MS
        ) {
          file.delete()
        }
      }
    }
  }
}
