package com.openwhispr.dictation

import android.Manifest
import android.content.Context
import android.content.pm.PackageManager
import android.media.AudioDeviceInfo
import android.media.AudioFormat
import android.media.AudioRecord

/** The microphone boundary; WavRecorder owns framing, persistence and lifecycle. */
internal interface PcmInput {
  val bufferSize: Int
  val initialized: Boolean
  val recording: Boolean
  fun start()
  fun read(buffer: ShortArray): Int
  fun stop()
  fun release()
}

internal class MicrophoneInput(context: Context, sampleRate: Int, owner: String) : PcmInput {
  private val choice = DictationMicrophone.get(context, owner)
  private val preferred = if (choice == DictationMicrophone.DEFAULT) null
    else choice.device(context) ?: throw MicrophoneUnavailable()
  override val bufferSize = maxOf(4096, AudioRecord.getMinBufferSize(sampleRate,
    AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT))
  private val audio: AudioRecord
  init {
    if (context.checkSelfPermission(Manifest.permission.RECORD_AUDIO) != PackageManager.PERMISSION_GRANTED)
      throw SecurityException("Microphone permission required.")
    audio = AudioRecord(choice.source, sampleRate,
      AudioFormat.CHANNEL_IN_MONO, AudioFormat.ENCODING_PCM_16BIT, bufferSize)
  }
  override val initialized get() = audio.state == AudioRecord.STATE_INITIALIZED
  override val recording get() = audio.recordingState == AudioRecord.RECORDSTATE_RECORDING
  val route: AudioDeviceInfo? get() = audio.routedDevice
  private fun verifyRoute() {
    if (preferred == null) return
    val actual = route ?: throw MicrophoneUnavailable()
    if (!choice.accepts(preferred.id, actual.id, actual.type)) throw MicrophoneUnavailable()
  }
  override fun start() {
    if (preferred != null && !audio.setPreferredDevice(preferred)) throw MicrophoneUnavailable()
    audio.startRecording()
    verifyRoute()
    if (DebugLog.enabled) DebugLog.event('I', "mic", "input", "mode" to choice.wire,
      "route" to runCatching { route?.type }.getOrNull(), "source" to choice.source)
  }
  fun readAvailable(buffer: ShortArray) = audio.read(buffer, 0, buffer.size, AudioRecord.READ_NON_BLOCKING)
  override fun read(buffer: ShortArray) = audio.read(buffer, 0, buffer.size)
  override fun stop() = audio.stop()
  override fun release() = audio.release()
}
