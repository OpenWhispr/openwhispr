import AppIntents
import Foundation

/// The iPhone way in: picked under Settings → Action Button → Shortcut (iPhone 15 Pro
/// and later), or run from Siri or Shortcuts. One press starts dictation,
/// the next stops it and copies the transcript, so it works in any app with the
/// keyboard closed. Same recording path as ToggleHotkeyDictationIntent; only the
/// banner wording differs (an iPhone pastes by touch, not ⌘V).
/// Returns no dialog: a result card needs a manual Done, and pressing the Action
/// Button again would re-run the intent instead of dismissing it.
struct QuickDictationIntent: AppIntent {
  static var title: LocalizedStringResource = "Quick Dictation"
  static var description = IntentDescription(
    "Starts OpenWhispr dictation in any app. Run it again to stop and copy the transcript.")
  static var openAppWhenRun: Bool = false

  func perform() async throws -> some IntentResult {
    await HotkeyDictationRunner.toggle(trigger: .quickDictation)
    return .result()
  }
}
