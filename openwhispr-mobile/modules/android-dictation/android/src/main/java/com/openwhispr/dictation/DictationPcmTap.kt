package com.openwhispr.dictation

import java.io.ByteArrayOutputStream

/**
 * Hands one take's microphone audio to JS in [CHUNK_MS] chunks, for a live transcription, while
 * the recorder still writes the WAV. JS asks for it ([stream]) once it knows the take goes live;
 * until then the first [REPLAY_MS] are held, so the stream starts at the take's first word. A
 * take nobody asks for in time stops holding and is never streamed.
 */
internal class DictationPcmTap(
  private val sampleRate: Int,
  private val send: (ByteArray) -> Unit,
) {
  companion object {
    const val CHUNK_MS = 100
    const val REPLAY_MS = 10_000
  }
  private enum class State { WAITING, STREAMING, OFF }

  private val chunkBytes = sampleRate * 2 * CHUNK_MS / 1000
  private val replayBytes = sampleRate * 2 * REPLAY_MS / 1000
  private val pending = ByteArrayOutputStream()
  private val held = ArrayList<ByteArray>()
  private var heldBytes = 0
  private var state = State.WAITING

  /** One read from the recorder thread: little-endian PCM16, mono. */
  @Synchronized fun frame(data: ByteArray) {
    if (state == State.OFF) return
    pending.write(data)
    while (pending.size() >= chunkBytes) {
      val all = pending.toByteArray()
      pending.reset()
      pending.write(all, chunkBytes, all.size - chunkBytes)
      chunk(all.copyOf(chunkBytes))
    }
  }

  /** Starts the stream with the audio held so far; false when the take's start was no longer held. */
  @Synchronized fun stream(): Boolean {
    if (state != State.WAITING) return state == State.STREAMING
    state = State.STREAMING
    held.forEach(send)
    held.clear(); heldBytes = 0
    return true
  }

  /** The take stopped: sends the last partial chunk. */
  @Synchronized fun end() {
    if (state == State.STREAMING && pending.size() > 0) send(pending.toByteArray())
    pending.reset()
    held.clear(); heldBytes = 0
    state = State.OFF
  }

  private fun chunk(bytes: ByteArray) {
    when (state) {
      State.STREAMING -> send(bytes)
      State.WAITING -> if (heldBytes + bytes.size > replayBytes) {
        held.clear(); heldBytes = 0; state = State.OFF
      } else { held.add(bytes); heldBytes += bytes.size }
      State.OFF -> Unit
    }
  }
}
