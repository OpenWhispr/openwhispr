package com.openwhispr.dictation

import android.content.Context
import android.os.SystemClock
import expo.modules.kotlin.Promise
import java.io.File
import java.io.RandomAccessFile
import java.util.concurrent.Executors
import java.util.concurrent.atomic.AtomicLong
import java.util.zip.GZIPInputStream
import org.json.JSONArray

/** Telegram's TinyASR. The model is small enough to load for each recording and free after it. */
class TinyAsrEngine(private val context: Context) {
  internal class UnsupportedLanguageException(language: String) :
    IllegalArgumentException("TinyASR does not support this language: $language")
  internal data class Heard(val language: String, val confidence: Float)

  companion object {
    /** Each model file knows its own languages. */
    private val MODEL_LANGUAGES = mapOf(
      "en-es-it-pt.tzf" to listOf("en", "es", "it", "pt"),
      "fr-de.tzf" to listOf("fr", "de"),
    )
    /** Language detection hears at most the first 30 s of speech; a minute usually holds that. */
    private const val DETECTION_SAMPLES = 60 * ParakeetChunks.RATE
    /** Short clips of a supported language are sometimes heard as another one, but usually with less confidence. */
    private const val SURE = 0.7f

    /**
     * The default beam search can find no words at all where speech starts abruptly or is fast.
     * Half a second of silence in front, and then greedy decoding, bring most of them back.
     * Each pair is the beam (0 is the default, 1 is greedy) and the samples of silence.
     */
    private val ATTEMPTS = listOf(0 to 0, 0 to ParakeetChunks.RATE / 2, 1 to ParakeetChunks.RATE / 2)

    /** The text of the first attempt that finds any words. */
    internal fun firstText(decode: (beam: Int, silence: Int) -> String): String =
      ATTEMPTS.firstNotNullOfOrNull { (beam, silence) -> decode(beam, silence).ifEmpty { null } }.orEmpty()

    internal fun modelFor(language: String): String =
      MODEL_LANGUAGES.entries.firstOrNull { language in it.value }?.key
        ?: throw UnsupportedLanguageException(language)

    /**
     * The one language to transcribe in, or null when there is no speech. [languages] are the codes the user
     * speaks, empty for any. [detect] picks the likeliest of the codes it gets, or of all it knows for none.
     */
    internal fun chooseLanguage(languages: List<String>, detect: (List<String>) -> Heard?): String? {
      languages.singleOrNull()?.let { return it }
      val heard = detect(languages) ?: return null
      // Speech in none of the listed languages is still heard as one of them, but with little confidence.
      val likeliest = if (heard.confidence >= SURE || languages.isEmpty()) heard else detect(emptyList()) ?: heard
      val supported = MODEL_LANGUAGES.values.flatten()
      val candidates = supported.filter { languages.isEmpty() || it in languages }
      if (candidates.isEmpty() || (likeliest.confidence >= SURE && likeliest.language !in supported))
        throw UnsupportedLanguageException(likeliest.language)
      if (likeliest.confidence >= SURE) return likeliest.language
      if (heard.language in supported) return heard.language
      return candidates.singleOrNull() ?: detect(candidates)?.language
    }

    /** The unpacked copy of a verified `.gz` download, written beside it on first use. */
    internal fun unpacked(directory: File, name: String): File {
      val archive = File(directory, "$name.gz")
      require(archive.isFile) { "TinyASR model is not available. Please download it first from Models." }
      val file = File(directory, name)
      if (file.isFile && file.lastModified() >= archive.lastModified()) return file
      val partial = File(directory, "$name.part")
      GZIPInputStream(archive.inputStream()).use { input -> partial.outputStream().use { input.copyTo(it); it.fd.sync() } }
      check(partial.renameTo(file)) { "Could not unpack the TinyASR model." }
      return file
    }

    /** `[{"text":"Hello,","start":0.5,"end":0.9}, …]`; `join` marks a word written without a space before it. */
    private fun appendWords(text: StringBuilder, json: String) {
      val words = JSONArray(json)
      for (index in 0 until words.length()) {
        val word = words.getJSONObject(index)
        if (text.isNotEmpty() && !word.optBoolean("join")) text.append(' ')
        text.append(word.getString("text"))
      }
    }
  }

  private val worker = Executors.newSingleThreadExecutor()
  private val generation = AtomicLong()

  /** [languages]: the codes the speech can be in; empty means any. */
  fun transcribe(input: File, directory: File, languages: List<String>, promise: Promise) {
    val job = generation.get()
    fun checkActive() = check(job == generation.get()) { "Dictation cancelled." }
    worker.execute {
      var converted: File? = null
      try {
        checkActive()
        check(TinyAsr.supported) { "TinyASR needs a 64-bit ARM phone." }
        val started = SystemClock.elapsedRealtime()
        val decoded = AudioDecoder.decode(context, input) { job != generation.get() }
        converted = File(android.net.Uri.parse(decoded["uri"] as String).path!!)
        checkActive()
        val sampleCount = ((converted.length() - 44) / 2).toInt()
        val text = RandomAccessFile(converted, "r").use { wav ->
          val recording = Recording(wav, sampleCount, directory, ::checkActive)
          val language = chooseLanguage(languages, recording::detect)
          if (language == null) "" else firstText { beam, silence -> recording.transcribe(language, beam, silence) }
        }
        promise.resolve(mapOf("text" to text, "duration" to sampleCount.toDouble() / ParakeetChunks.RATE,
          "processingMs" to SystemClock.elapsedRealtime() - started))
      } catch (error: UnsupportedLanguageException) {
        promise.reject("ERR_TINYASR_LANGUAGE", error.message, error)
      } catch (error: Exception) { promise.reject("ERR_TINYASR", error.message, error) }
      finally { converted?.delete() }
    }
  }

  private class Recording(
    private val wav: RandomAccessFile,
    private val sampleCount: Int,
    private val directory: File,
    private val checkActive: () -> Unit,
  ) {
    private val vad = unpacked(directory, "silero_vad.onnx")

    private fun samples(start: Int, count: Int): FloatArray {
      val end = minOf(sampleCount, start + count)
      return ParakeetChunks.read(wav, ParakeetChunks.Window(start, end, start, end))
    }

    /** Listens to the first minute that holds speech. */
    fun detect(candidates: List<String>): Heard? {
      val model = unpacked(directory, "tinylid.bin").readBytes()
      val vadModel = vad.readBytes()
      val confidence = FloatArray(1)
      for (start in 0 until sampleCount step DETECTION_SAMPLES) {
        checkActive()
        TinyAsr.detect(model, vadModel, samples(start, DETECTION_SAMPLES), candidates.joinToString(","), confidence)
          ?.let { return Heard(it, confidence[0]) }
      }
      return null
    }

    fun transcribe(language: String, beam: Int, silence: Int): String {
      val text = StringBuilder()
      val handle = TinyAsr.open(unpacked(directory, modelFor(language)).path, vad.path, language, beam)
      try {
        fun drain() {
          while (true) {
            checkActive()
            appendWords(text, (TinyAsr.next(handle) ?: return).decodeToString())
          }
        }
        TinyAsr.push(handle, FloatArray(silence))
        for (start in 0 until sampleCount step ParakeetChunks.RATE) {
          TinyAsr.push(handle, samples(start, ParakeetChunks.RATE))
          drain()
        }
        TinyAsr.finish(handle)
        drain()
      } finally { TinyAsr.close(handle) }
      return text.toString().trim()
    }
  }

  fun cancel() { generation.incrementAndGet() }
  fun close() { cancel(); worker.shutdown() }
}
