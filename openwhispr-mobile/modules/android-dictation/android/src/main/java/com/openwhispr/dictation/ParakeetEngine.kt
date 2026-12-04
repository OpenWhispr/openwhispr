package com.openwhispr.dictation

import android.content.Context
import android.net.Uri
import android.os.SystemClock
import com.k2fsa.sherpa.onnx.OfflineModelConfig
import com.k2fsa.sherpa.onnx.OfflineRecognizer
import com.k2fsa.sherpa.onnx.OfflineRecognizerConfig
import com.k2fsa.sherpa.onnx.OfflineTransducerModelConfig
import expo.modules.kotlin.Promise
import java.io.File
import java.io.RandomAccessFile
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicLong

/** Owns one Sherpa recognizer on one worker. Cancellation discards results; it never frees an
 * ONNX session while native inference is using it. Model downloads are verified by the caller. */
class ParakeetEngine(
  private val context: Context,
  /** Windows decoded so far of a recording's total; a meeting's note shows "Part 3 of 8". */
  private val onProgress: (done: Int, total: Int) -> Unit = { _, _ -> },
) {
  private val worker = Executors.newSingleThreadExecutor()
  private val generation = AtomicLong()
  private var recognizer: OfflineRecognizer? = null
  private var loadedModel: Pair<String, Boolean>? = null

  fun transcribe(input: File, directory: File, promise: Promise) =
    transcribe(input, directory, promise, gigaam = false)

  fun transcribeGigaam(input: File, directory: File, promise: Promise) =
    transcribe(input, directory, promise, gigaam = true)

  private fun transcribe(input: File, directory: File, promise: Promise, gigaam: Boolean) {
    val job = generation.get()
    fun checkActive() = check(job == generation.get()) { "Dictation cancelled." }
    worker.execute {
      var converted: File? = null
      try {
        checkActive()
        val started = SystemClock.elapsedRealtime()
        val decoded = AudioDecoder.decode(context, input) { job != generation.get() }
        converted = File(Uri.parse(decoded["uri"] as String).path!!)
        checkActive()
        val sampleCount = ((converted.length() - 44) / 2).toInt()
        val tokens = mutableListOf<ParakeetChunks.Token>()
        val text = RandomAccessFile(converted, "r").use { wav ->
          if (gigaam) {
            GigaamCtc.transcribe(wav, sampleCount, { recognizerFor(directory, true) }, ::checkActive)
          } else {
            val engine = recognizerFor(directory, false)
            checkActive()
            transcribeParakeet(wav, sampleCount, engine, tokens, ::checkActive)
          }
        }
        checkActive()
        promise.resolve(mapOf("text" to text,
          "duration" to sampleCount.toDouble() / ParakeetChunks.RATE,
          "processingMs" to SystemClock.elapsedRealtime() - started,
          "tokenTimings" to tokens.map { mapOf("token" to it.text, "startTime" to it.start, "endTime" to it.end) }))
      } catch (error: Exception) {
        promise.reject(if (gigaam) "ERR_GIGAAM" else "ERR_PARAKEET", error.message, error)
      } finally { converted?.delete() }
    }
  }

  private fun recognizerFor(directory: File, gigaam: Boolean): OfflineRecognizer {
    val key = directory.path to gigaam
    recognizer?.let { if (loadedModel == key) return it }
    releaseNow()
    val engine = if (gigaam) GigaamCtc.load(directory) else loadParakeet(directory)
    recognizer = engine
    loadedModel = key
    return engine
  }

  private fun loadParakeet(directory: File): OfflineRecognizer {
    val expected = mapOf("encoder.int8.onnx" to 652184281L, "decoder.int8.onnx" to 11845275L,
      "joiner.int8.onnx" to 6355277L, "tokens.txt" to 93939L)
    expected.forEach { (name, size) -> require(File(directory, name).length() == size) {
      "Parakeet model is not available. Please download it first from Models."
    } }
    return OfflineRecognizer(config = OfflineRecognizerConfig(modelConfig = OfflineModelConfig(
      transducer = OfflineTransducerModelConfig(
        encoder = File(directory, "encoder.int8.onnx").path,
        decoder = File(directory, "decoder.int8.onnx").path,
        joiner = File(directory, "joiner.int8.onnx").path),
      tokens = File(directory, "tokens.txt").path,
      modelType = "nemo_transducer", numThreads = 4, provider = "cpu")))
  }

  private fun transcribeParakeet(
    wav: RandomAccessFile,
    sampleCount: Int,
    engine: OfflineRecognizer,
    tokens: MutableList<ParakeetChunks.Token>,
    checkActive: () -> Unit,
  ): String {
    val windows = ParakeetChunks.windows(sampleCount)
    val texts = mutableListOf<String>()
    onProgress(0, windows.size)
    for ((index, window) in windows.withIndex()) {
      checkActive()
      if (index > 0) onProgress(index, windows.size)
      val audio = ParakeetChunks.trimSilence(ParakeetChunks.read(wav, window))
      if (audio.samples.isEmpty()) continue
      val stream = engine.createStream()
      try {
        stream.acceptWaveform(audio.samples, ParakeetChunks.RATE)
        engine.decode(stream)
        checkActive()
        val result = engine.getResult(stream)
        check(result.timestamps.size == result.tokens.size) { "Parakeet returned incomplete word timing. Please try again." }
        val offset = (window.start + audio.offset).toDouble() / ParakeetChunks.RATE
        val chunkTokens = result.tokens.indices.map { i ->
          val start = offset + result.timestamps[i]
          ParakeetChunks.Token(result.tokens[i], start, start + result.durations.getOrElse(i) { 0f })
        }
        val owned = if (windows.size == 1) chunkTokens else ParakeetChunks.ownedTokens(chunkTokens, window)
        tokens.addAll(owned)
        texts.add(if (windows.size == 1) result.text.trim() else ParakeetChunks.text(owned))
      } finally { stream.release() }
    }
    checkActive()
    onProgress(windows.size, windows.size)
    return texts.filter { it.isNotBlank() }.joinToString(" ")
  }

  fun cancel() { generation.incrementAndGet() }
  fun release(promise: Promise) { worker.execute { releaseNow(); promise.resolve(null) } }
  private fun releaseNow() { recognizer?.release(); recognizer = null; loadedModel = null }
  fun close() { cancel(); worker.execute { releaseNow() }; worker.shutdown() }
}
