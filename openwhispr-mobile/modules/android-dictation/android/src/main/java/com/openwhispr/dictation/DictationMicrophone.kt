package com.openwhispr.dictation

import android.content.Context
import android.media.AudioDeviceInfo
import android.media.AudioManager
import android.media.MediaRecorder
import android.os.Build
import androidx.core.content.edit

internal class MicrophoneUnavailable : IllegalStateException("Selected microphone unavailable. Check the microphone in Settings.")

/** Android port ids change on reconnect. Resolve the requested kind again for each take. */
internal enum class DictationMicrophone(val wire: String) {
  DEFAULT("default"), USB("usb"), PHONE("phone");

  val source: Int get() = if (this == USB) MediaRecorder.AudioSource.MIC else MediaRecorder.AudioSource.VOICE_RECOGNITION

  fun matches(type: Int): Boolean = when (this) {
    DEFAULT -> true
    PHONE -> type == AudioDeviceInfo.TYPE_BUILTIN_MIC
    USB -> type == AudioDeviceInfo.TYPE_USB_DEVICE || type == AudioDeviceInfo.TYPE_USB_ACCESSORY ||
      (Build.VERSION.SDK_INT >= 26 && type == AudioDeviceInfo.TYPE_USB_HEADSET)
  }

  fun device(context: Context): AudioDeviceInfo? {
    if (this == DEFAULT) return null
    val inputs = context.getSystemService(AudioManager::class.java)?.getDevices(AudioManager.GET_DEVICES_INPUTS)
    return inputs?.firstOrNull { matches(it.type) }
  }

  /** A phone may choose between several built-in mics. For USB the displayed port must match. */
  fun accepts(preferredId: Int, actualId: Int, actualType: Int) =
    matches(actualType) && (this != USB || actualId == preferredId)

  companion object {
    private const val KEY = "dictationMicrophone"
    private fun preferences(context: Context) = context.getSharedPreferences(DictationService.PREFERENCES, Context.MODE_PRIVATE)
    fun choice(value: String?, owner: String): DictationMicrophone =
      if (owner == "meeting") DEFAULT else entries.firstOrNull { it.wire == value } ?: DEFAULT
    fun get(context: Context, owner: String = "in_app") = choice(preferences(context).getString(KEY, null), owner)
    fun set(context: Context, value: String) {
      require(entries.any { it.wire == value })
      preferences(context).edit { putString(KEY, value) }
    }
  }
}
