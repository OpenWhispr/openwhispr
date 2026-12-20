// Whether live speaker identification can run for the given meeting system
// audio mode.
//
// "native" (the macOS Core Audio tap) delivers 24 kHz mono s16le PCM through
// sendMeetingAudio("system"), which the identifier reads.
export function supportsLiveSpeakerIdentification(systemAudioMode) {
  return systemAudioMode === "native";
}
