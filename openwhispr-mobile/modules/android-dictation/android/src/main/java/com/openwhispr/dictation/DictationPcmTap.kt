package com.openwhispr.dictation

import java.io.ByteArrayOutputStream

/**
 * Hands one take's microphone audio to JS in [CHUNK_MS] chunks, for a live transcription, while
 * the recorder still writes the WAV. Each chunk says whether the bubble's [VoiceMeter] heard a
 * voice in it, so JS can tell missed words from silence. JS asks for it ([stream]) once it knows
 * the take goes live; until then the first [REPLAY_MS] are held, so the stream starts at the
 * take's first word. A take nobody asks for in time stops holding and is never streamed.
 */
internal class DictationPcmTap(
  private val sampleRate: Int,
  private val send: (ByteArray, Boolean) -> Unit,
) {
  companion object {
    const val CHUNK_MS = 100
    const val REPLAY_MS = 10_000
    /** A VoiceMeter level above this is a voice; the room rests at 0. */
    const val VOICE_LEVEL = 0.15f
  }
  private class Chunk(val bytes: ByteArray, val voiced: Boolean)
  private enum class State { WAITING, STREAMING, OFF }

  private val chunkBytes = sampleRate * 2 * CHUNK_MS / 1000
  private val replayBytes = sampleRate * 2 * REPLAY_MS / 1000
  private val pending = ByteArrayOutputStream()
  private val held = ArrayList<Chunk>()
  private var voiced = false
  private var heldBytes = 0
  private var state = State.WAITING

  /** The meter's level for the read that [frame] gets next. */
  @Synchronized fun level(value: Float) { if (value > VOICE_LEVEL) voiced = true }

  /** One read from the recorder thread: little-endian PCM16, mono. */
  @Synchronized fun frame(data: ByteArray) {
    if (state == State.OFF) return
    pending.write(data)
    while (pending.size() >= chunkBytes) {
      val all = pending.toByteArray()
      pending.reset()
      pending.write(all, chunkBytes, all.size - chunkBytes)
      chunk(Chunk(all.copyOf(chunkBytes), voiced))
      voiced = false
    }
  }

  /** Starts the stream with the audio held so far; false when the take's start was no longer held. */
  @Synchronized fun stream(): Boolean {
    if (state != State.WAITING) return state == State.STREAMING
    state = State.STREAMING
    held.forEach { send(it.bytes, it.voiced) }
    held.clear(); heldBytes = 0
    return true
  }

  /** The take stopped: sends the last partial chunk unless cancelled. */
  @Synchronized fun end(flush: Boolean = true) {
    if (flush && state == State.STREAMING && pending.size() > 0) send(pending.toByteArray(), voiced)
    pending.reset()
    held.clear(); heldBytes = 0
    state = State.OFF
  }

  private fun chunk(next: Chunk) {
    when (state) {
      State.STREAMING -> send(next.bytes, next.voiced)
      State.WAITING -> if (heldBytes + next.bytes.size > replayBytes) {
        held.clear(); heldBytes = 0; state = State.OFF
      } else { held.add(next); heldBytes += next.bytes.size }
      State.OFF -> Unit
    }
  }
}
