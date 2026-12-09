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

    // A harder press (80 ms) or a double tap at either end of the take fills a whole window
    // there; the sustained level comes from the middle of the take, so neither sets the gain.
    var longEdgeTaps = SpeechActivityMeter()
    longEdgeTaps.add(pcm(seconds: 0.005, amplitude: 0.015))
    longEdgeTaps.add(pcm(seconds: 0.08, amplitude: 1.0, hz: 400))
    longEdgeTaps.add(pcm(seconds: 2.0, amplitude: 0.015))
    longEdgeTaps.add(pcm(seconds: 0.03, amplitude: 1.0, hz: 400))
    longEdgeTaps.add(pcm(seconds: 0.07, amplitude: 0.015))
    longEdgeTaps.add(pcm(seconds: 0.03, amplitude: 1.0, hz: 400))
    longEdgeTaps.add(pcm(seconds: 0.01, amplitude: 0.015))
    expect(DirectGain.factor(peakSample: longEdgeTaps.representativePeakSample()) > 30, true,
      "long and double taps at the take's ends don't set the gain")

    // A sample the gain pushes past the knee is rounded off below full scale, in order and
    // with its sign; one under the knee passes unchanged.
    expect(DirectGain.limited(20_000), 20_000, "limiter leaves samples under the knee alone")
    expect(DirectGain.limited(-20_000), -20_000, "limiter leaves negative samples under the knee alone")
    let bent = DirectGain.limited(40_000)
    let bentMore = DirectGain.limited(400_000)
    expect(bent > 26_213 && bent < bentMore && bentMore <= 32_767, true, "limiter bends overshoot toward full scale")
    expect(DirectGain.limited(-400_000) >= -32_767, true, "limiter holds negative overshoot inside Int16")

    // A single short spoken word ("Yes", 300 ms) inside a long 4 s pause still measures the word's peak, not silence.
    var shortWordInPause = SpeechActivityMeter()
    shortWordInPause.add(pcm(seconds: 2.0, amplitude: 0))
    shortWordInPause.add(pcm(seconds: 0.3, amplitude: 0.07, hz: 220))
    shortWordInPause.add(pcm(seconds: 2.0, amplitude: 0))
    let wordPeak = shortWordInPause.representativePeakSample()
    expect(abs(DirectGain.factor(peakSample: wordPeak) - 10) < 0.2, true, "short word in long pause keeps word peak")

    // A crisp 100 ms word ("No", 5 frames) inside silence must not be skipped to 0 (which would collapse gain to 1x).
    var crispWord = SpeechActivityMeter()
    crispWord.add(pcm(seconds: 1.0, amplitude: 0))
    crispWord.add(pcm(seconds: 0.1, amplitude: 0.015, hz: 220))
    crispWord.add(pcm(seconds: 1.0, amplitude: 0))
    let crispPeak = crispWord.representativePeakSample()
    expect(crispPeak > 400 && crispPeak < 600, true, "100 ms word keeps its peak instead of collapsing to silence")
    expect(DirectGain.factor(peakSample: crispPeak) > 30, true, "100 ms quiet word still gets full boost")

    // A realistic 160 ms Hann-enveloped word keeps a peak near its vowel center (no +16 dB tail over-boost).
    var envelopedWord = SpeechActivityMeter()
    envelopedWord.add(pcm(seconds: 0.5, amplitude: 0))
    let wordSamples = Int(0.16 * 16_000)
    var wordPcm = Data(capacity: wordSamples * 2)
    for i in 0..<wordSamples {
      let env = 0.5 * (1 - cos(2 * .pi * Double(i) / Double(wordSamples - 1)))
      let sample = Int16(0.15 * env * 32_767 * sin(2 * .pi * 220 * Double(i) / 16_000))
      withUnsafeBytes(of: sample.littleEndian) { wordPcm.append(contentsOf: $0) }
    }
    envelopedWord.add(wordPcm)
    envelopedWord.add(pcm(seconds: 0.5, amplitude: 0))
    let envPeak = envelopedWord.representativePeakSample()
    expect(envPeak > 3_500 && envPeak < 5_000, true, "Hann-enveloped 160 ms word measures near vowel peak")

    // A 100 ms word is measured within its 3 dB of headroom (here its second-loudest frame), not
    // at the level it sustains: that reading over-boosts the word into clipping.
    var peakyWord = SpeechActivityMeter()
    peakyWord.add(pcm(seconds: 0.5, amplitude: 0))
    let peakySamples = Int(0.1 * 16_000)
    var peakyPcm = Data(capacity: peakySamples * 2)
    for i in 0..<peakySamples {
      let env = 0.5 * (1 - cos(2 * .pi * Double(i) / Double(peakySamples - 1)))
      let sample = Int16(0.06 * env * 32_767 * sin(2 * .pi * 220 * Double(i) / 16_000))
      withUnsafeBytes(of: sample.littleEndian) { peakyPcm.append(contentsOf: $0) }
    }
    peakyWord.add(peakyPcm)
    peakyWord.add(pcm(seconds: 0.5, amplitude: 0))
    let peakyPeak = peakyWord.representativePeakSample()
    expect(peakyPeak, 1_769, "100 ms peaky word measures near its 1963 peak")

    // Boundary taps around digital silence return 0 peak so gain stays at 1x instead of boosting silence.
    var tapsOnly = SpeechActivityMeter()
    tapsOnly.add(pcm(seconds: 0.04, amplitude: 1.0, hz: 400))
    tapsOnly.add(pcm(seconds: 1.0, amplitude: 0))
    tapsOnly.add(pcm(seconds: 0.04, amplitude: 1.0, hz: 400))
    expect(tapsOnly.representativePeakSample(), 0, "taps around digital silence have 0 sustained peak")
    expect(DirectGain.factor(peakSample: tapsOnly.representativePeakSample()), 1, "taps around silence stay unity gain")

    // A brief 20 ms mid-take bump inside quiet speech is also ignored.
    var midBump = SpeechActivityMeter()
    midBump.add(pcm(seconds: 0.5, amplitude: 0.015, hz: 220))
    midBump.add(pcm(seconds: 0.02, amplitude: 1.0, hz: 400))
    midBump.add(pcm(seconds: 0.5, amplitude: 0.015, hz: 220))
    let midBumpPeak = midBump.representativePeakSample()
    expect(midBumpPeak > 400 && midBumpPeak < 600, true, "20 ms mid-take bump ignored")

    // Taps don't land on 20 ms frame boundaries or flush with the take's ends: a 40 ms tap is
    // ignored wherever it falls, including after a lead-in and ahead of the stop.
    for offsetMs in [0, 5, 10, 15] {
      var shifted = SpeechActivityMeter()
      shifted.add(pcm(seconds: 0.5 + Double(offsetMs) / 1000, amplitude: 0.015, hz: 220))
      shifted.add(pcm(seconds: 0.04, amplitude: 1.0, hz: 400))
      shifted.add(pcm(seconds: 0.5, amplitude: 0.015, hz: 220))
      let peak = shifted.representativePeakSample()
      expect(peak > 400 && peak < 600, true, "40 ms mid-take tap ignored at +\(offsetMs) ms")
    }
    var insetTaps = SpeechActivityMeter()
    insetTaps.add(pcm(seconds: 0.07, amplitude: 0.015, hz: 220))   // prewarmed audio ahead of the start tap
    insetTaps.add(pcm(seconds: 0.04, amplitude: 1.0, hz: 400))
    insetTaps.add(pcm(seconds: 1.0, amplitude: 0.015, hz: 220))
    insetTaps.add(pcm(seconds: 0.04, amplitude: 0.95, hz: 400))    // touch-down on Confirm
    insetTaps.add(pcm(seconds: 0.13, amplitude: 0.015, hz: 220))   // finger still down until touch-up
    let insetPeak = insetTaps.representativePeakSample()
    expect(insetPeak > 400 && insetPeak < 600, true, "taps inset from the take's ends ignored")
    expect(DirectGain.factor(peakSample: insetPeak) > 30, true, "inset taps keep the speech boost")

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
