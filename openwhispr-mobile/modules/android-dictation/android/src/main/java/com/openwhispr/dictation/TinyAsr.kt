package com.openwhispr.dictation

/** src/main/cpp/tinyasr_jni.c. Call everything for one handle from one thread. */
internal object TinyAsr {
  /** False where the build has no library for the phone's processor. */
  val supported: Boolean by lazy { runCatching { System.loadLibrary("tinyasr-jni") }.isSuccess }

  external fun detect(model: ByteArray, vad: ByteArray, audio: FloatArray, candidates: String, confidence: FloatArray): String?
  /** [beam]: 0 for the library's default, 1 for greedy decoding. */
  external fun open(model: String, vad: String, language: String, beam: Int): Long
  external fun push(handle: Long, audio: FloatArray)
  external fun finish(handle: Long)
  external fun next(handle: Long): ByteArray?
  external fun close(handle: Long)
}
