package com.openwhispr.dictation

import android.content.Context
import android.os.SystemClock
import java.util.concurrent.atomic.AtomicBoolean
import kotlin.math.abs

/** A bounded, foreground-only level check. Only the route and a signal classification reach JS. */
internal class MicrophoneCheck {
  private val busy = AtomicBoolean(false)
  @Volatile private var active = false
  fun begin(): Boolean {
    if (!busy.compareAndSet(false, true)) return false
    active = true
    return true
  }
  fun cancel() { active = false }

  fun run(context: Context): Map<String, String> = try {
    WavRecorder.withTestMicrophone {
      if (!active) return@withTestMicrophone emptyMap()
      val input = MicrophoneInput(context, 16000, "in_app")
      try {
        check(input.initialized)
        if (!active) return@withTestMicrophone emptyMap()
        input.start()
        check(input.recording)
        val route = input.route
        val buffer = ShortArray(1024)
        var peak = 0
        var samples = 0
        val end = SystemClock.elapsedRealtime() + 3000
        while (active && SystemClock.elapsedRealtime() < end) {
          val count = input.readAvailable(buffer)
          check(count >= 0)
          if (count == 0) {
            Thread.sleep(10)
            continue
          }
          for (i in 0 until count) peak = maxOf(peak, abs(buffer[i].toInt()))
          samples += count
        }
        if (!active) return@withTestMicrophone emptyMap()
        if (route?.id != input.route?.id) throw MicrophoneUnavailable()
        mapOf("device" to route?.productName?.toString().orEmpty(), "signal" to signal(samples, peak))
      } finally {
        try { if (input.recording) input.stop() } finally { input.release() }
      }
    }
  } finally {
    cancel()
    busy.set(false)
  }

  companion object {
    fun signal(samples: Int, peak: Int) = when {
      samples < WavRecorder.MIN_SAMPLES -> "interrupted"
      peak == 0 -> "silent"
      peak < WavRecorder.MIN_PEAK -> "quiet"
      else -> "sound"
    }
  }
}
