import AVFoundation

extension DirectDictationTests {
  static func pcm(seconds: Double, amplitude: Double, hz: Double = 220) -> Data {
    let count = Int(seconds * 16_000)
    var data = Data(capacity: count * 2)
    for index in 0..<count {
      let sample = Int16(amplitude * 32_767 * sin(2 * .pi * hz * Double(index) / 16_000))
      withUnsafeBytes(of: sample.littleEndian) { data.append(contentsOf: $0) }
    }
    return data
  }

  /// RMS (0...1) of an audio file decoded to float.
  static func decodedRms(_ url: URL) -> (frames: Int, rate: Double, rms: Double) {
    let file = try! AVAudioFile(forReading: url)
    let buffer = AVAudioPCMBuffer(pcmFormat: file.processingFormat, frameCapacity: AVAudioFrameCount(file.length))!
    try! file.read(into: buffer)
    let samples = UnsafeBufferPointer(start: buffer.floatChannelData![0], count: Int(buffer.frameLength))
    let energy = samples.reduce(0.0) { $0 + Double($1) * Double($1) }
    return (Int(buffer.frameLength), file.fileFormat.sampleRate, (energy / Double(max(samples.count, 1))).squareRoot())
  }

  static func testAudio() {
    let folder = FileManager.default.temporaryDirectory.appendingPathComponent("direct-\(UUID().uuidString)")
    try! FileManager.default.createDirectory(at: folder, withIntermediateDirectories: true)
    defer { try? FileManager.default.removeItem(at: folder) }
    let pcmURL = folder.appendingPathComponent("take.pcm")
    let m4aURL = folder.appendingPathComponent("take.m4a")

    let writer = try! PcmFileWriter(url: pcmURL)
    try! writer.append(Data([0x10, 0x00, 0x00, 0x80]))      // 16 and -32768
    try! writer.append(pcm(seconds: 1, amplitude: 0.05))
    writer.close()
    expect(writer.sampleCount, 16_002, "sampleCount")
    expect(writer.peakSample, 32_768, "peak is the largest absolute value")
    expect(writer.durationMs, 1000, "durationMs")
    expect((try! Data(contentsOf: pcmURL)).count, 32_004, "bytes on disk")

    expect(DirectGain.factor(peakSample: 0), 1, "silence: no gain")
    expect(DirectGain.factor(peakSample: 32_767), 1, "never attenuates")
    expect(abs(DirectGain.factor(peakSample: 2_294) - 10) < 0.01, true, "0.07 of full scale → ×10")
    expect(DirectGain.factor(peakSample: 100), 31.6, "capped at 30 dB")

    // A quiet 1 s tone boosted ×10 and encoded.
    let quiet = try! PcmFileWriter(url: pcmURL)
    try! quiet.append(pcm(seconds: 1, amplitude: 0.05))
    quiet.close()
    try! DirectAudioEncoder.encodeAAC(pcmURL: pcmURL, m4aURL: m4aURL, gain: 10)
    // An MPEG-4 file, not CoreAudio: bytes 4-8 of an MP4 are "ftyp".
    let header = (try? Data(contentsOf: m4aURL).prefix(8)) ?? Data()
    expect(String(decoding: header.suffix(4), as: UTF8.self), "ftyp", "the take is written as MPEG-4")
    let boosted = decodedRms(m4aURL)
    expect(boosted.rate, 16_000, "AAC sample rate")
    expect(abs(boosted.frames - 16_000) < 3_000, true, "about one second of frames")
    expect(abs(boosted.rms - 0.5 / 2.0.squareRoot()) < 0.06, true, "0.05 × 10 = 0.5 amplitude")
    let size = (try! FileManager.default.attributesOfItem(atPath: m4aURL.path)[.size] as! NSNumber).intValue
    expect(size > 0 && size < 32_000, true, "smaller than the PCM")

    // Clamps instead of wrapping around.
    try! DirectAudioEncoder.encodeAAC(pcmURL: pcmURL, m4aURL: m4aURL, gain: 100)
    expect(decodedRms(m4aURL).rms > 0.8, true, "clipped square-ish wave, not wrapped noise")

    // Replaces an existing file; fails cleanly on a missing input.
    try! DirectAudioEncoder.encodeAAC(pcmURL: pcmURL, m4aURL: m4aURL, gain: 1)
    expect(abs(decodedRms(m4aURL).rms - 0.05 / 2.0.squareRoot()) < 0.01, true, "unity gain")
    var threw = false
    do { try DirectAudioEncoder.encodeAAC(pcmURL: folder.appendingPathComponent("missing.pcm"), m4aURL: m4aURL, gain: 1) } catch { threw = true }
    expect(threw, true, "missing input throws")

    var silent = SpeechActivityMeter()
    silent.add(pcm(seconds: 1, amplitude: 0))
    expect(silent.result().reason, "nearly_silent", "silence")
    expect(silent.result().noSpeechLikely, true, "silence is no speech")

    var short = SpeechActivityMeter()
    short.add(pcm(seconds: 0.1, amplitude: 0.3))
    expect(short.result().reason, "too_short", "under 250 ms")

    // The level mode D produced on the phone: peak RMS about 0.02.
    var quietSpeech = SpeechActivityMeter()
    quietSpeech.add(pcm(seconds: 0.5, amplitude: 0))
    for _ in 0..<10 { quietSpeech.add(pcm(seconds: 0.1, amplitude: 0.03)) }   // fed in chunks
    expect(quietSpeech.result().reason, "speech_activity_detected", "quiet tone over silence")
    expect(quietSpeech.result().noSpeechLikely, false, "quiet speech is speech")
    expect(quietSpeech.result().durationMs, 1500, "duration")

    // Start/stop finger-tap impulses next to the mic must not collapse DirectGain to 1x and drown quiet speech.
    var tappedTake = SpeechActivityMeter()
    tappedTake.add(pcm(seconds: 0.04, amplitude: 1.0, hz: 400))    // 40 ms full-scale start tap
    tappedTake.add(pcm(seconds: 0.4, amplitude: 0))                // pause before speaking
    tappedTake.add(pcm(seconds: 1.0, amplitude: 0.015, hz: 220))   // raw unboosted speech (~491 peak)
    tappedTake.add(pcm(seconds: 0.04, amplitude: 0.95, hz: 400))   // 40 ms stop tap on Confirm
    let sustainedPeak = tappedTake.representativePeakSample()
    expect(sustainedPeak > 400 && sustainedPeak < 600, true, "sustained peak ignores start/stop tap clicks")
    let tappedGain = DirectGain.factor(peakSample: sustainedPeak)
    expect(tappedGain > 30, true, "quiet speech with tap clicks still gets ~30 dB boost")
    expect(tappedTake.result(gain: tappedGain).noSpeechLikely, false, "tapped quiet speech is detected as speech")

    // A single short spoken word ("Yes", 300 ms) inside a long 4 s pause still measures the word's peak, not silence.
    var shortWordInPause = SpeechActivityMeter()
    shortWordInPause.add(pcm(seconds: 2.0, amplitude: 0))
    shortWordInPause.add(pcm(seconds: 0.3, amplitude: 0.07, hz: 220))
    shortWordInPause.add(pcm(seconds: 2.0, amplitude: 0))
    let wordPeak = shortWordInPause.representativePeakSample()
    expect(abs(DirectGain.factor(peakSample: wordPeak) - 10) < 0.2, true, "short word in long pause keeps word peak")

    // PcmFileScan recovers the sustained speech peak from disk even when bounded by full-scale tap clicks.
    let tappedFile = try! PcmFileWriter(url: pcmURL)
    try! tappedFile.append(pcm(seconds: 0.04, amplitude: 1.0, hz: 400))
    try! tappedFile.append(pcm(seconds: 1.0, amplitude: 0.02, hz: 220))
    try! tappedFile.append(pcm(seconds: 0.04, amplitude: 1.0, hz: 400))
    tappedFile.close()
    let scanned = try! PcmFileScan.scan(pcmURL)
    expect(DirectGain.factor(peakSample: scanned.peakSample) > 25, true, "disk scan ignores tap transients")
    expect(scanned.activity.noSpeechLikely, false, "disk scan keeps speech activity")

    expect(SpeechActivityMeter().result().reason, "analysis_empty", "no audio")
    expect(directMeterLevel(rms: 1), 1, "0 dB clamps to 1")
    expect(directMeterLevel(rms: 0), 0, "silence clamps to 0")
    expect(abs(directMeterLevel(rms: 0.1) - 0.6) < 0.001, true, "-20 dB maps to 0.6")
  }
}
