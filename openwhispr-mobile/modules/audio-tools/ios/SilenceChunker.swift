import Foundation

// Cuts a stream of mono samples into chunks of at most `maxFrames`. Each cut lands in the
// quietest 200 ms of the stretch before the limit (the last 10 s, or the chunk's second half when
// that is shorter), so a word is not split across two uploads. The rule is the one
// `splitWindowsAtSilence` (src/lib/notes/wavRange.ts) applies to a meeting's backfill.
struct SilenceChunker {
  struct Bounds: Equatable {
    let startFrame: Int
    let frameCount: Int
  }

  private static let snapSeconds = 10
  private static let quietFrameMs = 200

  private let maxFrames: Int
  private let holdFrames: Int
  private let quietFrames: Int
  // The stretch a cut may land in, held back until the audio after it shows a cut is needed.
  private var held: [Float] = []
  private var chunkStart = 0
  private var framesInChunk = 0
  private(set) var chunks: [Bounds] = []

  init(maxFrames: Int, sampleRate: Int) {
    self.maxFrames = max(1, maxFrames)
    holdFrames = min(Self.snapSeconds * sampleRate, self.maxFrames / 2)
    quietFrames = max(1, sampleRate * Self.quietFrameMs / 1000)
    held.reserveCapacity(holdFrames)
  }

  // `write` appends samples to the chunk being written; `endChunk` closes it, so the next write
  // starts a new one.
  mutating func append(
    _ samples: UnsafeBufferPointer<Float>,
    write: (UnsafeBufferPointer<Float>) throws -> Void,
    endChunk: () throws -> Void
  ) throws {
    var offset = 0
    while offset < samples.count {
      if framesInChunk + held.count == maxFrames {
        try cut(write: write, endChunk: endChunk)
      }
      let remaining = samples.count - offset
      let direct = maxFrames - holdFrames - framesInChunk
      if direct > 0 {
        let count = min(remaining, direct)
        try write(UnsafeBufferPointer(rebasing: samples[offset..<(offset + count)]))
        framesInChunk += count
        offset += count
      } else {
        let count = min(remaining, maxFrames - framesInChunk - held.count)
        held.append(contentsOf: samples[offset..<(offset + count)])
        offset += count
      }
    }
  }

  mutating func finish(write: (UnsafeBufferPointer<Float>) throws -> Void) throws {
    try writeHeld(upTo: held.count, write: write)
    held.removeAll()
    if framesInChunk > 0 {
      chunks.append(Bounds(startFrame: chunkStart, frameCount: framesInChunk))
    }
    chunkStart += framesInChunk
    framesInChunk = 0
  }

  private mutating func cut(
    write: (UnsafeBufferPointer<Float>) throws -> Void,
    endChunk: () throws -> Void
  ) throws {
    let cutIndex = quietestOffset()
    try writeHeld(upTo: cutIndex, write: write)
    chunks.append(Bounds(startFrame: chunkStart, frameCount: framesInChunk))
    try endChunk()
    chunkStart += framesInChunk
    framesInChunk = 0
    held.removeFirst(cutIndex)
    // What follows the cut opens the next chunk; it is shorter than the stretch written directly.
    try writeHeld(upTo: held.count, write: write)
    held.removeAll(keepingCapacity: true)
  }

  private mutating func writeHeld(
    upTo count: Int,
    write: (UnsafeBufferPointer<Float>) throws -> Void
  ) throws {
    guard count > 0 else { return }
    try held.withUnsafeBufferPointer { buffer in
      try write(UnsafeBufferPointer(rebasing: buffer[0..<count]))
    }
    framesInChunk += count
  }

  // The middle of the quietest 200 ms of the held stretch, or its end when it is shorter than that.
  private func quietestOffset() -> Int {
    let frameCount = held.count / quietFrames
    guard frameCount > 0 else { return held.count }
    var bestFrame = 0
    var bestEnergy = Float.greatestFiniteMagnitude
    for frame in 0..<frameCount {
      var energy: Float = 0
      for index in (frame * quietFrames)..<((frame + 1) * quietFrames) {
        energy += held[index] * held[index]
      }
      if energy < bestEnergy {
        bestEnergy = energy
        bestFrame = frame
      }
    }
    return bestFrame * quietFrames + quietFrames / 2
  }
}
