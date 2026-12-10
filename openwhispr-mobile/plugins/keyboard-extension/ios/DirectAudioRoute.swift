import Foundation

enum DirectAudioRoute {
  // The raw values of AVAudioSession.Port's Bluetooth ports, so this file needs no AVFoundation.
  private static let bluetoothPorts: Set<String> = ["BluetoothA2DPOutput", "BluetoothHFP", "BluetoothLE"]

  static let defaultStartTimeout: TimeInterval = 3
  static let bluetoothStartTimeout: TimeInterval = 8

  static func hasBluetoothPort(_ portTypes: [String]) -> Bool {
    portTypes.contains(where: bluetoothPorts.contains)
  }

  /// How long capture may take to start before the take is dropped and the path turned off.
  /// On a phone, WebKit started in under half a second on the built-in mic but took about 2 s
  /// over AirPods, and a car kit or an older headset bringing up its call link can take longer.
  /// A start that fails outright still fails at once, whatever the route.
  static func startTimeout(portTypes: [String]) -> TimeInterval {
    hasBluetoothPort(portTypes) ? bluetoothStartTimeout : defaultStartTimeout
  }

  /// True when recording in the keyboard would disturb the user's audio: on a real phone,
  /// WebKit's capture paused other audio for good, where the app's own recording mixes with it
  /// (and keeps AirPods with high-quality recording at full quality). Then the keyboard uses the
  /// handoff, unless the user chose to have their audio paused for the take (`pausesOtherAudio`,
  /// the snapshot's `pauseOtherAudio`): the keyboard then asks iOS to resume it afterwards. An
  /// active phone or VoIP call always blocks direct capture. Bluetooth output alone doesn't block:
  /// with nothing playing, AirPods dropping to call quality for the take costs the user nothing.
  static func blocksDirectCapture(
    otherAudioPlaying: Bool,
    pausesOtherAudio: Bool,
    callActive: Bool = false
  ) -> Bool {
    if callActive { return true }
    return otherAudioPlaying && !pausesOtherAudio
  }

  /// How long after capture stops (or finishes releasing WebKit audio resources) the keyboard asks
  /// iOS to resume the audio it paused. WebKit gives up its audio session a moment after the
  /// microphone stops, and a session of the keyboard's own started before that would only
  /// interrupt WebKit's.
  static let resumeOtherAudioDelay: TimeInterval = 0.5

  /// Maximum staleness past the scheduled resume time before a delayed wake (such as after iOS
  /// suspends the keyboard) drops the resume instead of playing audio unexpectedly later.
  static let resumeOtherAudioMaxStalenessMs: Int64 = 5_000
}
