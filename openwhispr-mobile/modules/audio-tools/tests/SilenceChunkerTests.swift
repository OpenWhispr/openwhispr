import Foundation

// Standalone native Swift test runner for SilenceChunker (compiled with SilenceChunker.swift).
// Verifies where the cuts land and that the chunks hold every sample once, in order.

private func assertEqual<T: Equatable>(_ actual: T, _ expected: T, _ message: String) {
  if actual != expected {
    fputs("FAIL: \(message) (expected \(expected), got \(actual))\n", stderr)
    exit(1)
  }
}

private func assertTrue(_ condition: Bool, _ message: String) {
  if !condition {
    fputs("FAIL: \(message)\n", stderr)
    exit(1)
  }
}

private let sampleRate = 16_000

private func tone(seconds: Double) -> [Float] {
  (0..<Int(seconds * Double(sampleRate))).map { index in
    0.5 * sin(2 * Float.pi * 220 * Float(index) / Float(sampleRate))
  }
}

private func silence(seconds: Double) -> [Float] {
  [Float](repeating: 0, count: Int(seconds * Double(sampleRate)))
}

private struct Split {
  let bounds: [SilenceChunker.Bounds]
  let written: [[Float]]
}

// Feeds the samples in buffers of `feed` frames, as the decoder hands them over.
private func split(_ samples: [Float], maxSeconds: Int, feed: Int = 4096) throws -> Split {
  var chunker = SilenceChunker(maxFrames: maxSeconds * sampleRate, sampleRate: sampleRate)
  var written: [[Float]] = []
  var open = false
  let write: (UnsafeBufferPointer<Float>) throws -> Void = { buffer in
    if !open {
      written.append([])
      open = true
    }
    written[written.count - 1].append(contentsOf: buffer)
  }
  var offset = 0
  while offset < samples.count {
    let count = min(feed, samples.count - offset)
    try samples[offset..<(offset + count)].withUnsafeBufferPointer { buffer in
      try chunker.append(buffer, write: write, endChunk: { open = false })
    }
    offset += count
  }
  try chunker.finish(write: write)
  return Split(bounds: chunker.chunks, written: written)
}

private func assertCoversEverySample(_ result: Split, _ samples: [Float], _ name: String) {
  assertEqual(result.written.count, result.bounds.count, "\(name): a file per reported chunk")
  var cursor = 0
  for (index, chunk) in result.bounds.enumerated() {
    assertEqual(chunk.startFrame, cursor, "\(name): chunk \(index) starts where the last ended")
    assertEqual(chunk.frameCount, result.written[index].count, "\(name): chunk \(index) length")
    assertTrue(chunk.frameCount > 0, "\(name): chunk \(index) is not empty")
    cursor += chunk.frameCount
  }
  assertEqual(cursor, samples.count, "\(name): chunks cover the whole recording")
  assertTrue(result.written.flatMap { $0 } == samples, "\(name): samples unchanged and in order")
}

@main
struct SilenceChunkerTestRunner {
  static func main() throws {
    // A pause inside the last 10 s before the limit takes the cut, at the middle of its
    // first 200 ms.
    let paused = tone(seconds: 113) + silence(seconds: 1) + tone(seconds: 66)
    for feed in [4096, 1, 160_000, 1_000_003] {
      let result = try split(paused, maxSeconds: 120, feed: feed)
      assertCoversEverySample(result, paused, "pause (feed \(feed))")
      assertEqual(result.bounds.count, 2, "pause (feed \(feed)): two chunks")
      assertEqual(
        result.bounds[0].frameCount, 113 * sampleRate + sampleRate / 10,
        "pause (feed \(feed)): first chunk ends 100 ms into the pause")
      assertEqual(
        result.bounds[1].startFrame, 113 * sampleRate + sampleRate / 10,
        "pause (feed \(feed)): second chunk reports its real start")
    }
    print("PASS: cuts in a pause near the limit and reports each chunk's real start")

    // A pause outside the last 10 s is not reached for: the cut stays within 10 s of the limit.
    let earlyPause = tone(seconds: 60) + silence(seconds: 2) + tone(seconds: 100)
    let early = try split(earlyPause, maxSeconds: 120)
    assertCoversEverySample(early, earlyPause, "early pause")
    assertEqual(early.bounds.count, 2, "early pause: two chunks")
    assertTrue(
      early.bounds[0].frameCount >= 110 * sampleRate
        && early.bounds[0].frameCount <= 120 * sampleRate,
      "early pause: cut within 10 s of the limit (got \(early.bounds[0].frameCount))")
    print("PASS: keeps the cut within 10 s of the limit")

    // Later chunks start from the real cut, so their limit is counted from there.
    let long = (0..<5).flatMap { _ in tone(seconds: 114.5) + silence(seconds: 0.5) }
    let longResult = try split(long, maxSeconds: 120)
    assertCoversEverySample(longResult, long, "long")
    assertTrue(longResult.bounds.count >= 5, "long: at least five chunks")
    for chunk in longResult.bounds {
      assertTrue(chunk.frameCount <= 120 * sampleRate, "long: no chunk over the limit")
    }
    assertTrue(
      longResult.bounds[1].startFrame != 120 * sampleRate,
      "long: second chunk does not start on the fixed grid")
    print("PASS: every chunk at most the limit, starts following the real cuts")

    // A recording that fits one chunk, exactly at the limit included, is never cut.
    for seconds in [0.05, 30, 120] {
      let short = tone(seconds: seconds)
      let result = try split(short, maxSeconds: 120)
      assertCoversEverySample(result, short, "single (\(seconds) s)")
      assertEqual(result.bounds.count, 1, "single (\(seconds) s): one chunk")
      assertEqual(result.bounds[0].startFrame, 0, "single (\(seconds) s): starts at zero")
    }
    let empty = try split([], maxSeconds: 120)
    assertEqual(empty.bounds.count, 0, "empty: no chunks")
    assertEqual(empty.written.count, 0, "empty: nothing written")
    print("PASS: a recording within the limit is one chunk; an empty one is none")

    // Limits shorter than the 10 s window, down to a single frame, still cut and lose nothing.
    let brief = tone(seconds: 3.3)
    for maxFrames in [1, 2, 7, 3_199, 3_200, 16_000, 16_001] {
      var chunker = SilenceChunker(maxFrames: maxFrames, sampleRate: sampleRate)
      var written: [[Float]] = []
      var open = false
      let write: (UnsafeBufferPointer<Float>) throws -> Void = { buffer in
        if !open {
          written.append([])
          open = true
        }
        written[written.count - 1].append(contentsOf: buffer)
      }
      try brief.withUnsafeBufferPointer { buffer in
        try chunker.append(buffer, write: write, endChunk: { open = false })
      }
      try chunker.finish(write: write)
      let result = Split(bounds: chunker.chunks, written: written)
      assertCoversEverySample(result, brief, "limit \(maxFrames)")
      for chunk in result.bounds {
        assertTrue(chunk.frameCount <= maxFrames, "limit \(maxFrames): no chunk over the limit")
      }
    }
    print("PASS: short limits")
  }
}
