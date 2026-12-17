package com.openwhispr.dictation

import android.app.ActivityManager
import android.content.Context
import com.k2fsa.sherpa.onnx.FastClusteringConfig
import com.k2fsa.sherpa.onnx.OfflineSpeakerDiarization
import com.k2fsa.sherpa.onnx.OfflineSpeakerDiarizationConfig
import com.k2fsa.sherpa.onnx.OfflineSpeakerDiarizationSegment
import com.k2fsa.sherpa.onnx.OfflineSpeakerSegmentationModelConfig
import com.k2fsa.sherpa.onnx.OfflineSpeakerSegmentationPyannoteModelConfig
import com.k2fsa.sherpa.onnx.SpeakerEmbeddingExtractor
import com.k2fsa.sherpa.onnx.SpeakerEmbeddingExtractorConfig
import expo.modules.kotlin.Promise
import java.io.File
import java.io.RandomAccessFile
import java.nio.ByteBuffer
import java.nio.ByteOrder
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicLong
import kotlin.math.min
import kotlin.math.sqrt

/**
 * CPU-only speaker separation. Reads PCM16 WAVs directly from disk (avoiding duplicate cache WAVs
 * and the 1-hour upload decoder cliff), runs single-pass separation when the recording fits
 * comfortably in memory, and automatically falls back to overlapping 12-minute windows (~44 MiB)
 * stitched by overlap + TitaNet voiceprints for 30–120 minute meetings.
 */
class DiarizationEngine(private val context: Context) {
  private val worker = Executors.newSingleThreadExecutor()
  private val generation = AtomicLong()

  companion object {
    private const val MODEL_RATE = 16000
    /** Up to 20 minutes (~73 MiB FloatArray) runs single-pass when JVM + system memory allow. */
    private const val SINGLE_PASS_MAX_SAMPLES = MODEL_RATE * 20L * 60L
    /** 12-minute bounded window (~43.9 MiB FloatArray) with 30-second seam overlap for long meetings. */
    private const val WINDOW_SAMPLES = MODEL_RATE * 12 * 60
    private const val OVERLAP_SAMPLES = MODEL_RATE * 30
    private const val MAX_DECODED_MEETING_FRAMES = MODEL_RATE * 7200L
    private const val STITCH_MIN_COSINE = 0.50f
  }

  private data class TimedSegment(val start: Double, val end: Double, val speakerId: Int?)

  internal class Pcm16WavSource(
    private val file: File,
    val channels: Int,
    val sampleRate: Int,
    val totalInputFrames: Long,
  ) {
    val totalSamples16k: Long = (totalInputFrames * MODEL_RATE) / sampleRate

    fun readWindow16k(startSample16k: Long, count16k: Int, checkCancelled: () -> Unit): FloatArray {
      if (count16k <= 0 || startSample16k >= totalSamples16k) return FloatArray(0)
      val outCount = minOf(count16k.toLong(), totalSamples16k - startSample16k).toInt()
      if (sampleRate == MODEL_RATE && channels == 1) {
        val out = FloatArray(outCount)
        RandomAccessFile(file, "r").use { raf ->
          raf.seek(44L + startSample16k * 2L)
          val bytes = ByteArray(32768)
          var offset = 0
          while (offset < outCount) {
            checkCancelled()
            val n = min(bytes.size / 2, outCount - offset)
            raf.readFully(bytes, 0, n * 2)
            val buf = ByteBuffer.wrap(bytes, 0, n * 2).order(ByteOrder.LITTLE_ENDIAN)
            repeat(n) { out[offset++] = buf.short.toFloat() / 32768f }
          }
        }
        return out
      }

      // Stream & linear-downsample (e.g. 24 kHz -> 16 kHz) in small chunks so no full-rate array is held.
      val out = FloatArray(outCount)
      val ratio = sampleRate.toDouble() / MODEL_RATE.toDouble()
      val bytesPerFrame = channels * 2
      val startInFrame = (startSample16k * ratio).toLong().coerceIn(0L, (totalInputFrames - 1L).coerceAtLeast(0L))
      val endInFrame = minOf(totalInputFrames, ((startSample16k + outCount) * ratio).toLong() + 2L)
      val chunkFrames = 16384
      val byteBuf = ByteArray((chunkFrames + 2) * bytesPerFrame)
      val monoChunk = FloatArray(chunkFrames + 2)

      RandomAccessFile(file, "r").use { raf ->
        var outIdx = 0
        var chunkStartFrame = startInFrame
        while (outIdx < outCount && chunkStartFrame < endInFrame) {
          checkCancelled()
          val framesToRead = minOf(chunkFrames.toLong() + 1L, totalInputFrames - chunkStartFrame).toInt()
          if (framesToRead <= 0) break
          raf.seek(44L + chunkStartFrame * bytesPerFrame)
          raf.readFully(byteBuf, 0, framesToRead * bytesPerFrame)
          val bb = ByteBuffer.wrap(byteBuf, 0, framesToRead * bytesPerFrame).order(ByteOrder.LITTLE_ENDIAN)
          for (i in 0 until framesToRead) {
            var sum = 0f
            for (c in 0 until channels) sum += bb.short.toFloat() / 32768f
            monoChunk[i] = sum / channels
          }
          val chunkEndLimit = chunkStartFrame + framesToRead - 1
          while (outIdx < outCount) {
            val pos = (startSample16k + outIdx) * ratio
            val idx0 = pos.toLong()
            if (idx0 >= chunkEndLimit && chunkStartFrame + framesToRead < totalInputFrames) break
            val local0 = (idx0 - chunkStartFrame).toInt().coerceIn(0, framesToRead - 1)
            val local1 = (local0 + 1).coerceAtMost(framesToRead - 1)
            val frac = (pos - idx0).toFloat().coerceIn(0f, 1f)
            out[outIdx++] = monoChunk[local0] * (1f - frac) + monoChunk[local1] * frac
          }
          chunkStartFrame += (framesToRead - 1).coerceAtLeast(1)
        }
      }
      return out
    }

    companion object {
      fun tryOpen(file: File): Pcm16WavSource? {
        if (!file.isFile || file.length() <= 44L) return null
        return runCatching {
          RandomAccessFile(file, "r").use { raf ->
            val header = ByteArray(44)
            raf.readFully(header)
            if (String(header, 0, 4) != "RIFF" || String(header, 8, 4) != "WAVE") return null
            if (String(header, 12, 4) != "fmt " || String(header, 36, 4) != "data") return null
            val bb = ByteBuffer.wrap(header).order(ByteOrder.LITTLE_ENDIAN)
            val format = bb.getShort(20).toInt() and 0xFFFF
            val channels = bb.getShort(22).toInt() and 0xFFFF
            val rate = bb.getInt(24)
            val bits = bb.getShort(34).toInt() and 0xFFFF
            if (format != 1 || bits != 16 || channels !in 1..2 || rate <= 0) return null
            val bytesPerFrame = channels * 2
            val frames = ((raf.length() - 44L).coerceAtLeast(0L)) / bytesPerFrame
            if (frames <= 0L) return null
            Pcm16WavSource(file, channels, rate, frames)
          }
        }.getOrNull()
      }
    }
  }

  /** [threshold]: how far apart two voices must be to stay separate speakers (sherpa's default 0.5). */
  fun diarize(input: File, directory: File, numberOfSpeakers: Int, promise: Promise, threshold: Float = 0.5f) {
    val job = generation.get()
    worker.execute {
      var converted: File? = null
      var engine: OfflineSpeakerDiarization? = null
      var embedder: SpeakerEmbeddingExtractor? = null
      fun assertCurrent() = check(job == generation.get()) { "Meeting processing cancelled." }
      try {
        assertCurrent()
        require(numberOfSpeakers in 0..32) { "Invalid speaker count." }
        require(threshold in 0.05f..0.95f) { "Invalid speaker threshold." }
        val segmentation = File(directory, "segmentation.int8.onnx")
        val embedding = File(directory, "nemo_en_titanet_small.onnx")
        require(segmentation.length() == 1540506L && embedding.length() == 40257283L) {
          "Download the meeting speaker models first."
        }

        val source = Pcm16WavSource.tryOpen(input) ?: run {
          val decoded = AudioDecoder.decode(context, input, MAX_DECODED_MEETING_FRAMES) { job != generation.get() }
          val pcm = File(android.net.Uri.parse(decoded["uri"] as String).path!!)
          converted = pcm
          requireNotNull(Pcm16WavSource.tryOpen(pcm)) { "Audio could not be decoded." }
        }

        val sampleCount = source.totalSamples16k
        val runtime = Runtime.getRuntime()
        runtime.gc()
        val heapAvailable = runtime.maxMemory() - (runtime.totalMemory() - runtime.freeMemory())
        val memory = ActivityManager.MemoryInfo()
        context.getSystemService(ActivityManager::class.java).getMemoryInfo(memory)

        val singlePass = sampleCount <= SINGLE_PASS_MAX_SAMPLES &&
          DiarizationMemory.fits(sampleCount, heapAvailable, memory.availMem, memory.lowMemory)
        val requiredSamples = if (singlePass) sampleCount else minOf(sampleCount, WINDOW_SAMPLES.toLong())

        require(DiarizationMemory.fits(requiredSamples, heapAvailable, memory.availMem, memory.lowMemory)) {
          "Not enough free memory to process this meeting. Your recording is saved; close other apps and retry."
        }

        val active = OfflineSpeakerDiarization(config = OfflineSpeakerDiarizationConfig(
          segmentation = OfflineSpeakerSegmentationModelConfig(
            pyannote = OfflineSpeakerSegmentationPyannoteModelConfig(model = segmentation.path, windowShiftRatio = 0.1f),
            numThreads = 2, provider = "cpu"),
          embedding = SpeakerEmbeddingExtractorConfig(model = embedding.path, numThreads = 2, provider = "cpu"),
          clustering = FastClusteringConfig(numClusters = if (numberOfSpeakers == 0) -1 else numberOfSpeakers, threshold = threshold),
          minDurationOn = 0.3f, minDurationOff = 0.5f))
        engine = active
        check(active.sampleRate() == MODEL_RATE) { "Unsupported speaker model sample rate." }
        assertCurrent()

        val finalSegments: List<TimedSegment> = if (singlePass) {
          val samples = source.readWindow16k(0L, sampleCount.toInt(), ::assertCurrent)
          assertCurrent()
          active.process(samples).sortedBy { it.start }.map {
            TimedSegment(it.start.toDouble(), it.end.toDouble(), if (it.speaker >= 0) it.speaker else null)
          }
        } else {
          val ext = SpeakerEmbeddingExtractor(
            config = SpeakerEmbeddingExtractorConfig(model = embedding.path, numThreads = 2, provider = "cpu"),
          )
          embedder = ext
          processWindowed(source, active, ext, numberOfSpeakers, ::assertCurrent)
        }

        assertCurrent()
        val speakerCount = finalSegments.mapNotNull { it.speakerId }.distinct().size
        promise.resolve(mapOf(
          "speakerCount" to speakerCount,
          "segments" to finalSegments.map {
            mapOf("start" to it.start, "end" to it.end, "speakerId" to it.speakerId)
          },
          "embeddings" to emptyMap<String, Any>(),
        ))
      } catch (error: Exception) {
        promise.reject("ERR_DIARIZATION", error.message, error)
      } catch (error: OutOfMemoryError) {
        promise.reject("ERR_DIARIZATION_MEMORY", "Not enough memory. Your meeting recording is saved for retry.", error)
      } finally {
        embedder?.release()
        engine?.release()
        converted?.delete()
      }
    }
  }

  private fun processWindowed(
    source: Pcm16WavSource,
    diarizer: OfflineSpeakerDiarization,
    embedder: SpeakerEmbeddingExtractor,
    maxSpeakers: Int,
    checkCancelled: () -> Unit,
  ): List<TimedSegment> {
    val totalSamples = source.totalSamples16k
    val stepSamples = WINDOW_SAMPLES - OVERLAP_SAMPLES
    val overlapSec = OVERLAP_SAMPLES.toDouble() / MODEL_RATE
    val seamOffsetSec = overlapSec / 2.0

    val globalCentroids = mutableListOf<FloatArray?>()
    val globalCounts = mutableListOf<Int>()
    val result = mutableListOf<TimedSegment>()
    var prevTailSegments: List<TimedSegment> = emptyList()

    var winStart = 0L
    var windowIndex = 0
    while (winStart < totalSamples) {
      checkCancelled()
      val winLen = minOf(WINDOW_SAMPLES.toLong(), totalSamples - winStart).toInt()
      if (winLen < MODEL_RATE / 2) break
      val winOffsetSec = winStart.toDouble() / MODEL_RATE

      var chunk: FloatArray? = source.readWindow16k(winStart, winLen, checkCancelled)
      checkCancelled()
      val rawSegs: Array<OfflineSpeakerDiarizationSegment> = diarizer.process(chunk!!)
      val localSegs = rawSegs.sortedBy { it.start }
      val localVoices = extractRepresentativeVoices(chunk, localSegs, embedder, checkCancelled)
      // Drop the ~44 MiB window array before allocating the next window.
      chunk = null

      val localSpeakers = localSegs.map { it.speaker }.filter { it >= 0 }.distinct()
      val localToGlobal = HashMap<Int, Int>()

      if (windowIndex == 0) {
        for (spk in localSpeakers) {
          val gid = globalCentroids.size
          localToGlobal[spk] = gid
          globalCentroids.add(localVoices[spk])
          globalCounts.add(if (localVoices[spk] != null) 1 else 0)
        }
      } else {
        val overlapEndSec = winOffsetSec + overlapSec
        // 1. Match speakers active in the 30-second overlap region by shared speaking time.
        val shared = HashMap<Pair<Int, Int>, Double>()
        for (seg in localSegs) {
          if (seg.speaker < 0) continue
          val absStart = winOffsetSec + seg.start
          val absEnd = winOffsetSec + seg.end
          if (absStart >= overlapEndSec) break
          val clippedEnd = minOf(absEnd, overlapEndSec)
          for (prev in prevTailSegments) {
            val gid = prev.speakerId ?: continue
            val ov = minOf(clippedEnd, prev.end) - maxOf(absStart, prev.start)
            if (ov > 0.0) {
              val key = seg.speaker to gid
              shared[key] = (shared[key] ?: 0.0) + ov
            }
          }
        }
        val takenGlobal = HashSet<Int>()
        shared.entries.sortedByDescending { it.value }.forEach { (pair, seconds) ->
          val (localId, globalId) = pair
          if (seconds >= 0.4 && localId !in localToGlobal && globalId !in takenGlobal) {
            localToGlobal[localId] = globalId
            takenGlobal.add(globalId)
          }
        }

        // 2. Match remaining speakers by TitaNet voiceprint cosine similarity against centroids.
        for (spk in localSpeakers) {
          if (spk in localToGlobal) continue
          val vec = localVoices[spk]
          var bestGid = -1
          var bestSim = -1f
          var bestAnyGid = -1
          var bestAnySim = -1f
          if (vec != null) {
            for (gid in globalCentroids.indices) {
              val centroid = globalCentroids[gid] ?: continue
              val sim = cosine(vec, centroid)
              if (sim > bestAnySim) {
                bestAnySim = sim
                bestAnyGid = gid
              }
              if (gid !in takenGlobal && sim > bestSim) {
                bestSim = sim
                bestGid = gid
              }
            }
          }
          val allowNew = maxSpeakers <= 0 || globalCentroids.size < maxSpeakers
          val chosenGid = when {
            bestGid >= 0 && bestSim >= STITCH_MIN_COSINE -> bestGid
            !allowNew && bestGid >= 0 -> bestGid
            !allowNew && bestAnyGid >= 0 -> bestAnyGid
            allowNew -> {
              globalCentroids.add(null)
              globalCounts.add(0)
              globalCentroids.lastIndex
            }
            globalCentroids.isNotEmpty() -> 0
            else -> {
              globalCentroids.add(null)
              globalCounts.add(0)
              0
            }
          }
          localToGlobal[spk] = chosenGid
          takenGlobal.add(chosenGid)
        }

        // Update centroids with newly matched embeddings.
        for ((localId, gid) in localToGlobal) {
          val vec = localVoices[localId] ?: continue
          val existing = globalCentroids[gid]
          val n = globalCounts[gid]
          if (existing == null || n == 0) {
            globalCentroids[gid] = vec
            globalCounts[gid] = 1
          } else {
            val blended = FloatArray(existing.size) { i -> (existing[i] * n + vec[i]) / (n + 1) }
            globalCentroids[gid] = normalize(blended)
            globalCounts[gid] = n + 1
          }
        }
      }

      val mapped = localSegs.map { seg ->
        TimedSegment(
          start = winOffsetSec + seg.start.toDouble(),
          end = winOffsetSec + seg.end.toDouble(),
          speakerId = if (seg.speaker >= 0) localToGlobal[seg.speaker] else null,
        )
      }

      val hasNext = winStart + winLen < totalSamples
      val nextWinStartSec = (winStart + stepSamples).toDouble() / MODEL_RATE
      val cutStart = if (windowIndex == 0) 0.0 else winOffsetSec + seamOffsetSec
      val cutEnd = if (hasNext) nextWinStartSec + seamOffsetSec else Double.MAX_VALUE

      for (seg in mapped) {
        val s = maxOf(seg.start, cutStart)
        val e = minOf(seg.end, cutEnd)
        if (e - s < 0.08) continue
        val prev = result.lastOrNull()
        if (prev != null && prev.speakerId == seg.speakerId && s - prev.end <= 0.15) {
          result[result.lastIndex] = prev.copy(end = maxOf(prev.end, e))
        } else {
          result.add(TimedSegment(s, e, seg.speakerId))
        }
      }

      prevTailSegments = if (hasNext) mapped.filter { it.end > nextWinStartSec } else emptyList()
      if (!hasNext) break
      winStart += stepSamples
      windowIndex += 1
    }
    return result
  }

  private fun extractRepresentativeVoices(
    chunk: FloatArray,
    segments: List<OfflineSpeakerDiarizationSegment>,
    embedder: SpeakerEmbeddingExtractor,
    checkCancelled: () -> Unit,
  ): Map<Int, FloatArray> {
    val out = HashMap<Int, FloatArray>()
    val bySpeaker = segments.filter { it.speaker >= 0 && (it.end - it.start) >= 0.8f }.groupBy { it.speaker }
    for ((spk, turns) in bySpeaker) {
      checkCancelled()
      val best = turns.maxByOrNull { it.end - it.start } ?: continue
      var s = (best.start * MODEL_RATE).toInt().coerceIn(0, chunk.size)
      var e = (best.end * MODEL_RATE).toInt().coerceIn(0, chunk.size)
      val maxLen = MODEL_RATE * 8
      if (e - s > maxLen) {
        s += (e - s - maxLen) / 2
        e = s + maxLen
      }
      if (e - s < MODEL_RATE / 2) continue
      val slice = chunk.copyOfRange(s, e)
      val stream = embedder.createStream()
      try {
        stream.acceptWaveform(slice, MODEL_RATE)
        stream.inputFinished()
        if (embedder.isReady(stream)) {
          out[spk] = normalize(embedder.compute(stream))
        }
      } finally {
        stream.release()
      }
    }
    return out
  }

  private fun normalize(v: FloatArray): FloatArray {
    var sum = 0.0
    for (x in v) sum += x * x
    val norm = sqrt(sum).toFloat()
    if (norm <= 1e-8f) return v
    return FloatArray(v.size) { v[it] / norm }
  }

  private fun cosine(a: FloatArray, b: FloatArray): Float {
    val len = min(a.size, b.size)
    if (len == 0) return 0f
    var dot = 0f
    for (i in 0 until len) dot += a[i] * b[i]
    return dot
  }

  fun cancel() { generation.incrementAndGet() }
  fun close() { cancel(); worker.shutdown() }
}
