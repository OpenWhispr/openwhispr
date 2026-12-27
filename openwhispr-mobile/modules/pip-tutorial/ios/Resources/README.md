# PiP Tutorial Video Assets

Bundled looping MP4 files in this folder are loaded by `PipTutorialModule.swift` via `Bundle.main.url(forResource:withExtension:)`.

## Bundled videos

| Filename                   | Used by                    | Walkthrough                                                |
| -------------------------- | -------------------------- | ---------------------------------------------------------- |
| `keyboard-install.mp4`     | `KeyboardIntroStep`        | Keyboards → Turn on OpenWhispr → Allow Full Access → Allow |
| `keyboard-full-access.mp4` | `KeyboardFullAccessScreen` | Keyboards → Allow Full Access → Allow                      |

## Format requirements

- **Container:** MP4 (H.264 video + silent AAC audio track)
- **Aspect ratio:** Landscape 16:10 (`960 × 600` @ 30 fps) — floats cleanly across the bottom of iOS Settings without obscuring the `Keyboards` row above it
- **Silent audio track:** Required so iOS `AVPictureInPictureController` auto-starts PiP when transitioning into Settings
- **Self-contained dark card:** High-contrast iOS dark styling with large bottom captions legible at 1/3 phone width

## Regenerating the videos

Both clips are generated deterministically on macOS using CoreGraphics + AVFoundation (no `ffmpeg` required):

```bash
swift scripts/build-pip-tutorial-videos.swift
```

Save/commit the updated `.mp4` files in this folder, then run `npx expo prebuild --clean` (or `pod install`) so the CocoaPod resource bundle picks them up.

## Behavior when missing

If a video file is absent, `PipTutorial.start(name)` resolves `video_missing`, which `startKeyboardPipTutorial` reports to Sentry. Users still see the in-app steps and the `Settings.bundle` backup checklist inside `Settings → OpenWhispr`.
