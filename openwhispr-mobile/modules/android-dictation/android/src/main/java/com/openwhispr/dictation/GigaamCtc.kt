package com.openwhispr.dictation

import com.k2fsa.sherpa.onnx.FeatureConfig
import com.k2fsa.sherpa.onnx.OfflineModelConfig
import com.k2fsa.sherpa.onnx.OfflineNemoEncDecCtcModelConfig
import com.k2fsa.sherpa.onnx.OfflineRecognizer
import com.k2fsa.sherpa.onnx.OfflineRecognizerConfig
import java.io.File
import java.io.RandomAccessFile

internal object GigaamCtc {
  private const val RATE = ParakeetChunks.RATE
  private const val CHUNK_FRAMES = 28 * RATE
  private const val WINDOW_FRAMES = RATE / 10
  private const val MIN_POWER_PER_SAMPLE = 0.000_001
  private const val CLEAR_POWER_PER_SAMPLE = 0.000_1
  private const val MIN_QUIET_CORRELATION = 0.35

  fun load(directory: File): OfflineRecognizer {
    val model = File(directory, "model.int8.onnx")
    val tokens = File(directory, "tokens.txt")
    require(model.length() == 242080937L && tokens.length() == 843L) {
      "GigaAM v4 CTC is not available. Please download it first from Models."
    }
    return OfflineRecognizer(config = OfflineRecognizerConfig(
      featConfig = FeatureConfig(sampleRate = RATE, featureDim = 64),
      modelConfig = OfflineModelConfig(
        nemo = OfflineNemoEncDecCtcModelConfig(model = model.path),
        tokens = tokens.path, modelType = "nemo_ctc", numThreads = 4, provider = "cpu")))
  }

  fun transcribe(
    wav: RandomAccessFile,
    sampleCount: Int,
    recognizer: () -> OfflineRecognizer,
    checkActive: () -> Unit,
  ): String {
    val pieces = mutableListOf<String>()
    var start = 0
    // Keep every inference below the export's 30-second limit.
    while (sampleCount - start >= 320) {
      checkActive()
      val remaining = sampleCount - start
      val length = if (remaining <= CHUNK_FRAMES + RATE / 2) remaining else CHUNK_FRAMES
      val samples = ParakeetChunks.read(wav, start, start + length)
      val cut = if (length < remaining) cutAtPause(samples) else length
      start += cut
      if (!hasSpeech(samples, cut)) continue

      val engine = recognizer()
      checkActive()
      val stream = engine.createStream()
      try {
        stream.acceptWaveform(if (cut == length) samples else samples.copyOf(cut), RATE)
        engine.decode(stream)
        checkActive()
        val text = engine.getResult(stream).text.trim()
        if (text.isNotEmpty()) pieces.add(text)
      } finally {
        stream.release()
      }
    }
    return pieces.joinToString(" ")
  }

  // Move a boundary that lands in speech to the nearest quiet window in the preceding four seconds.
  private fun cutAtPause(samples: FloatArray): Int {
    val last = samples.size - WINDOW_FRAMES
    if (!isAudible(samples, last, samples.size)) return samples.size
    val earliest = samples.size - 4 * RATE
    for (start in last - WINDOW_FRAMES downTo earliest step WINDOW_FRAMES) {
      if (!isAudible(samples, start, start + WINDOW_FRAMES)) return start + WINDOW_FRAMES / 2
    }
    return samples.size
  }

  private fun isAudible(samples: FloatArray, start: Int, end: Int): Boolean =
    power(samples, start, end) >= (end - start) * MIN_POWER_PER_SAMPLE

  private fun hasSpeech(samples: FloatArray, count: Int): Boolean {
    if (count < WINDOW_FRAMES) return isAudible(samples, 0, count)
    val lastStart = count - WINDOW_FRAMES
    return (0..lastStart step WINDOW_FRAMES).any { hasSpeechWindow(samples, it) } ||
      (lastStart % WINDOW_FRAMES != 0 && hasSpeechWindow(samples, lastStart))
  }

  // Quiet voiced samples resemble their neighbours; weak white noise does not.
  private fun hasSpeechWindow(samples: FloatArray, start: Int): Boolean {
    val end = start + WINDOW_FRAMES
    val energy = power(samples, start, end)
    if (energy < WINDOW_FRAMES * MIN_POWER_PER_SAMPLE) return false
    if (energy >= WINDOW_FRAMES * CLEAR_POWER_PER_SAMPLE) return true
    var correlation = 0.0
    for (index in start + 1 until end)
      correlation += samples[index].toDouble() * samples[index - 1]
    return correlation >= energy * MIN_QUIET_CORRELATION
  }

  private fun power(samples: FloatArray, start: Int, end: Int): Double {
    var power = 0.0
    for (index in start until end) {
      val sample = samples[index].toDouble()
      power += sample * sample
    }
    return power
  }
}
