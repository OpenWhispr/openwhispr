#!/usr/bin/env swift
//
// Deterministically renders the looping Picture-in-Picture tutorial MP4s for
// iOS keyboard activation (`keyboard-install.mp4` and `keyboard-full-access.mp4`).
//
// Why Swift + CoreGraphics + AVFoundation?
// - Zero external dependencies (no ffmpeg or ImageMagick required on macOS).
// - Authentic Apple SF Pro system typography & smooth 30fps vector animations.
// - Writes H.264 video + a silent AAC audio track (iOS requires an audio track
//   for AVPictureInPictureController to auto-start PiP).
//
// Usage (from openwhispr-mobile/):
//   swift scripts/build-pip-tutorial-videos.swift

import AVFoundation
import CoreGraphics
import CoreMedia
import CoreText
import Foundation

// MARK: - Math & Easing Helpers

func clamp(_ x: Double, _ lo: Double = 0, _ hi: Double = 1) -> Double {
  return min(max(x, lo), hi)
}

func progress(_ t: Double, _ start: Double, _ end: Double) -> Double {
  guard end > start else { return t >= end ? 1 : 0 }
  return clamp((t - start) / (end - start))
}

func easeOutCubic(_ x: Double) -> Double {
  let c = clamp(x)
  let inv = 1.0 - c
  return 1.0 - inv * inv * inv
}

func easeInOutCubic(_ x: Double) -> Double {
  let c = clamp(x)
  return c < 0.5 ? 4 * c * c * c : 1 - pow(-2 * c + 2, 3) / 2
}

func easeOutBack(_ x: Double) -> Double {
  let c = clamp(x)
  let c1 = 1.4
  let c3 = c1 + 1
  return 1 + c3 * pow(c - 1, 3) + c1 * pow(c - 1, 2)
}

func lerp(_ a: Double, _ b: Double, _ t: Double) -> Double {
  return a + (b - a) * clamp(t)
}

// MARK: - Color Helpers

struct RGBA {
  let r: CGFloat
  let g: CGFloat
  let b: CGFloat
  let a: CGFloat

  init(_ r: CGFloat, _ g: CGFloat, _ b: CGFloat, _ a: CGFloat = 1) {
    self.r = r
    self.g = g
    self.b = b
    self.a = a
  }

  init(hex: UInt32, alpha: CGFloat = 1) {
    self.r = CGFloat((hex >> 16) & 0xFF) / 255.0
    self.g = CGFloat((hex >> 8) & 0xFF) / 255.0
    self.b = CGFloat(hex & 0xFF) / 255.0
    self.a = alpha
  }

  var cgColor: CGColor {
    CGColor(srgbRed: r, green: g, blue: b, alpha: a)
  }

  func withAlpha(_ alpha: CGFloat) -> RGBA {
    RGBA(r, g, b, alpha)
  }

  static func mix(_ c1: RGBA, _ c2: RGBA, _ t: Double) -> RGBA {
    let f = CGFloat(clamp(t))
    return RGBA(
      c1.r + (c2.r - c1.r) * f,
      c1.g + (c2.g - c1.g) * f,
      c1.b + (c2.b - c1.b) * f,
      c1.a + (c2.a - c1.a) * f
    )
  }
}

enum Palette {
  static let outerBg = RGBA(hex: 0x0F1013)
  static let stageBg = RGBA(hex: 0x16171A)
  static let stageBorder = RGBA(hex: 0x2C2D32)
  static let cardBg = RGBA(hex: 0x242529)
  static let cardHighlight = RGBA(hex: 0x33353C)
  static let separator = RGBA(hex: 0x383A40)
  static let label = RGBA(hex: 0xF5F6FA)
  static let secondaryLabel = RGBA(hex: 0x989BA6)
  static let tertiaryLabel = RGBA(hex: 0x6E717C)
  static let toggleOff = RGBA(hex: 0x393A40)
  static let toggleOn = RGBA(hex: 0x34C759)
  static let systemBlue = RGBA(hex: 0x0A84FF)
  static let keyboardIconBg = RGBA(hex: 0x63666F)
  static let alertBg = RGBA(hex: 0x25262B)
  static let alertBtnSecondary = RGBA(hex: 0x3A3B42)
}

// MARK: - CoreGraphics Drawing Primitives (top-left origin via flipped CTM)

func roundedRectPath(_ rect: CGRect, radius: CGFloat) -> CGPath {
  let r = min(radius, min(rect.width, rect.height) / 2)
  return CGPath(roundedRect: rect, cornerWidth: r, cornerHeight: r, transform: nil)
}

func fillRoundedRect(_ ctx: CGContext, _ rect: CGRect, radius: CGFloat, color: RGBA) {
  ctx.saveGState()
  ctx.addPath(roundedRectPath(rect, radius: radius))
  ctx.setFillColor(color.cgColor)
  ctx.fillPath()
  ctx.restoreGState()
}

func strokeRoundedRect(_ ctx: CGContext, _ rect: CGRect, radius: CGFloat, color: RGBA, width: CGFloat) {
  ctx.saveGState()
  ctx.addPath(roundedRectPath(rect, radius: radius))
  ctx.setStrokeColor(color.cgColor)
  ctx.setLineWidth(width)
  ctx.strokePath()
  ctx.restoreGState()
}

func fillCircle(_ ctx: CGContext, center: CGPoint, radius: CGFloat, color: RGBA) {
  ctx.saveGState()
  ctx.setFillColor(color.cgColor)
  ctx.fillEllipse(in: CGRect(x: center.x - radius, y: center.y - radius, width: radius * 2, height: radius * 2))
  ctx.restoreGState()
}

func strokeCircle(_ ctx: CGContext, center: CGPoint, radius: CGFloat, color: RGBA, width: CGFloat) {
  ctx.saveGState()
  ctx.setStrokeColor(color.cgColor)
  ctx.setLineWidth(width)
  ctx.strokeEllipse(in: CGRect(x: center.x - radius, y: center.y - radius, width: radius * 2, height: radius * 2))
  ctx.restoreGState()
}

enum FontWeight {
  case regular, medium, semibold, bold

  var ctFontWeight: CGFloat {
    switch self {
    case .regular: return 0.0
    case .medium: return 0.23
    case .semibold: return 0.30
    case .bold: return 0.40
    }
  }
}

var fontCache: [String: CTFont] = [:]

func makeSystemFont(size: CGFloat, weight: FontWeight) -> CTFont {
  let key = "\(size)-\(weight.ctFontWeight)"
  if let cached = fontCache[key] { return cached }
  let base = CTFontCreateUIFontForLanguage(.system, size, nil)
    ?? CTFontCreateWithName("HelveticaNeue" as CFString, size, nil)
  let traits: [CFString: Any] = [kCTFontWeightTrait: weight.ctFontWeight]
  let desc = CTFontDescriptorCreateWithAttributes([
    kCTFontFamilyNameAttribute: CTFontCopyFamilyName(base),
    kCTFontSizeAttribute: size,
    kCTFontTraitsAttribute: traits,
  ] as CFDictionary)
  let font = CTFontCreateWithFontDescriptor(desc, size, nil)
  fontCache[key] = font
  return font
}

enum HAlign { case left, center, right }

func drawText(
  _ ctx: CGContext,
  _ text: String,
  in rect: CGRect,
  size: CGFloat,
  weight: FontWeight = .regular,
  color: RGBA,
  align: HAlign = .left
) {
  let font = makeSystemFont(size: size, weight: weight)
  let attrs: [NSAttributedString.Key: Any] = [
    NSAttributedString.Key(rawValue: kCTFontAttributeName as String): font,
    NSAttributedString.Key(rawValue: kCTForegroundColorAttributeName as String): color.cgColor,
  ]
  let attrStr = NSAttributedString(string: text, attributes: attrs)
  let line = CTLineCreateWithAttributedString(attrStr)
  var ascent: CGFloat = 0
  var descent: CGFloat = 0
  var leading: CGFloat = 0
  let width = CGFloat(CTLineGetTypographicBounds(line, &ascent, &descent, &leading))

  let x: CGFloat
  switch align {
  case .left: x = rect.minX
  case .center: x = rect.midX - width / 2
  case .right: x = rect.maxX - width
  }
  // Flip locally so CoreText draws upright inside our top-left flipped coordinate space.
  let baselineY = rect.midY + (ascent - descent) / 2
  ctx.saveGState()
  ctx.translateBy(x: x, y: baselineY)
  ctx.scaleBy(x: 1, y: -1)
  ctx.textPosition = .zero
  CTLineDraw(line, ctx)
  ctx.restoreGState()
}

func drawWrappedText(
  _ ctx: CGContext,
  _ text: String,
  in rect: CGRect,
  size: CGFloat,
  weight: FontWeight = .regular,
  color: RGBA,
  align: CTTextAlignment = .left,
  lineSpacing: CGFloat = 4
) {
  let font = makeSystemFont(size: size, weight: weight)
  var alignment = align
  var spacing = lineSpacing
  let paragraphStyle: CTParagraphStyle = withUnsafeBytes(of: &alignment) { alignBuf in
    withUnsafeBytes(of: &spacing) { spacingBuf in
      var settings = [
        CTParagraphStyleSetting(
          spec: .alignment,
          valueSize: MemoryLayout<CTTextAlignment>.size,
          value: alignBuf.baseAddress!
        ),
        CTParagraphStyleSetting(
          spec: .lineSpacingAdjustment,
          valueSize: MemoryLayout<CGFloat>.size,
          value: spacingBuf.baseAddress!
        ),
      ]
      return CTParagraphStyleCreate(&settings, settings.count)
    }
  }
  let attrs: [NSAttributedString.Key: Any] = [
    NSAttributedString.Key(rawValue: kCTFontAttributeName as String): font,
    NSAttributedString.Key(rawValue: kCTForegroundColorAttributeName as String): color.cgColor,
    NSAttributedString.Key(rawValue: kCTParagraphStyleAttributeName as String): paragraphStyle,
  ]
  let attrStr = NSAttributedString(string: text, attributes: attrs)
  let framesetter = CTFramesetterCreateWithAttributedString(attrStr)

  ctx.saveGState()
  ctx.translateBy(x: rect.minX, y: rect.maxY)
  ctx.scaleBy(x: 1, y: -1)
  let path = CGPath(rect: CGRect(origin: .zero, size: rect.size), transform: nil)
  let frame = CTFramesetterCreateFrame(framesetter, CFRange(location: 0, length: 0), path, nil)
  CTFrameDraw(frame, ctx)
  ctx.restoreGState()
}

// MARK: - iOS Settings UI Components

func drawIOSToggle(_ ctx: CGContext, center: CGPoint, onProgress: Double) {
  let w: CGFloat = 86
  let h: CGFloat = 50
  let rect = CGRect(x: center.x - w / 2, y: center.y - h / 2, width: w, height: h)
  let trackColor = RGBA.mix(Palette.toggleOff, Palette.toggleOn, onProgress)
  fillRoundedRect(ctx, rect, radius: h / 2, color: trackColor)

  let thumbD: CGFloat = 42
  let travel = w - thumbD - 8
  let thumbX = rect.minX + 4 + travel * CGFloat(clamp(onProgress))
  let thumbRect = CGRect(x: thumbX, y: rect.minY + 4, width: thumbD, height: thumbD)

  ctx.saveGState()
  ctx.setShadow(offset: CGSize(width: 0, height: 2), blur: 6, color: RGBA(0, 0, 0, 0.35).cgColor)
  fillRoundedRect(ctx, thumbRect, radius: thumbD / 2, color: RGBA(1, 1, 1, 1))
  ctx.restoreGState()
}

func drawChevronRight(_ ctx: CGContext, center: CGPoint, size: CGFloat, color: RGBA, width: CGFloat = 3.2) {
  ctx.saveGState()
  ctx.setStrokeColor(color.cgColor)
  ctx.setLineWidth(width)
  ctx.setLineCap(.round)
  ctx.setLineJoin(.round)
  ctx.move(to: CGPoint(x: center.x - size * 0.35, y: center.y - size * 0.5))
  ctx.addLine(to: CGPoint(x: center.x + size * 0.35, y: center.y))
  ctx.addLine(to: CGPoint(x: center.x - size * 0.35, y: center.y + size * 0.5))
  ctx.strokePath()
  ctx.restoreGState()
}

func drawChevronLeft(_ ctx: CGContext, center: CGPoint, size: CGFloat, color: RGBA, width: CGFloat = 3.6) {
  ctx.saveGState()
  ctx.setStrokeColor(color.cgColor)
  ctx.setLineWidth(width)
  ctx.setLineCap(.round)
  ctx.setLineJoin(.round)
  ctx.move(to: CGPoint(x: center.x + size * 0.3, y: center.y - size * 0.5))
  ctx.addLine(to: CGPoint(x: center.x - size * 0.3, y: center.y))
  ctx.addLine(to: CGPoint(x: center.x + size * 0.3, y: center.y + size * 0.5))
  ctx.strokePath()
  ctx.restoreGState()
}

func drawCheckmark(_ ctx: CGContext, center: CGPoint, size: CGFloat, color: RGBA, width: CGFloat = 5) {
  ctx.saveGState()
  ctx.setStrokeColor(color.cgColor)
  ctx.setLineWidth(width)
  ctx.setLineCap(.round)
  ctx.setLineJoin(.round)
  ctx.move(to: CGPoint(x: center.x - size * 0.42, y: center.y + size * 0.04))
  ctx.addLine(to: CGPoint(x: center.x - size * 0.10, y: center.y + size * 0.36))
  ctx.addLine(to: CGPoint(x: center.x + size * 0.44, y: center.y - size * 0.32))
  ctx.strokePath()
  ctx.restoreGState()
}

func drawMicIconBadge(_ ctx: CGContext, origin: CGPoint, size: CGFloat) {
  let rect = CGRect(origin: origin, size: CGSize(width: size, height: size))
  fillRoundedRect(ctx, rect, radius: size * 0.24, color: RGBA(hex: 0xFF3B30))
  let cx = rect.midX
  let cy = rect.midY
  // Capsule body
  let capW = size * 0.24
  let capH = size * 0.42
  fillRoundedRect(
    ctx,
    CGRect(x: cx - capW / 2, y: cy - capH * 0.62, width: capW, height: capH),
    radius: capW / 2,
    color: RGBA(1, 1, 1, 1)
  )
  // Stand arc & stem
  ctx.saveGState()
  ctx.setStrokeColor(RGBA(1, 1, 1, 1).cgColor)
  ctx.setLineWidth(2.6)
  ctx.setLineCap(.round)
  ctx.addArc(
    center: CGPoint(x: cx, y: cy - size * 0.02),
    radius: size * 0.23,
    startAngle: 0.15,
    endAngle: .pi - 0.15,
    clockwise: false
  )
  ctx.move(to: CGPoint(x: cx, y: cy + size * 0.21))
  ctx.addLine(to: CGPoint(x: cx, y: cy + size * 0.34))
  ctx.move(to: CGPoint(x: cx - size * 0.14, y: cy + size * 0.34))
  ctx.addLine(to: CGPoint(x: cx + size * 0.14, y: cy + size * 0.34))
  ctx.strokePath()
  ctx.restoreGState()
}

func drawKeyboardIconBadge(_ ctx: CGContext, origin: CGPoint, size: CGFloat) {
  let rect = CGRect(origin: origin, size: CGSize(width: size, height: size))
  fillRoundedRect(ctx, rect, radius: size * 0.24, color: Palette.keyboardIconBg)

  let kbW = size * 0.66
  let kbH = size * 0.44
  let kbRect = CGRect(x: rect.midX - kbW / 2, y: rect.midY - kbH / 2, width: kbW, height: kbH)
  strokeRoundedRect(ctx, kbRect, radius: 5, color: RGBA(1, 1, 1, 0.95), width: 2.4)

  // Tiny keys inside
  let keyCols = 5
  let gap: CGFloat = 2.6
  let padX: CGFloat = 4.5
  let keyW = (kbW - padX * 2 - gap * CGFloat(keyCols - 1)) / CGFloat(keyCols)
  let keyH: CGFloat = 4.2
  for row in 0..<2 {
    for col in 0..<keyCols {
      let kx = kbRect.minX + padX + CGFloat(col) * (keyW + gap)
      let ky = kbRect.minY + 4.5 + CGFloat(row) * (keyH + 2.8)
      fillRoundedRect(ctx, CGRect(x: kx, y: ky, width: keyW, height: keyH), radius: 1.2, color: RGBA(1, 1, 1, 0.9))
    }
  }
  // Spacebar
  let spW = kbW * 0.52
  fillRoundedRect(
    ctx,
    CGRect(x: rect.midX - spW / 2, y: kbRect.maxY - 6.5, width: spW, height: 3.4),
    radius: 1.4,
    color: RGBA(1, 1, 1, 0.9)
  )
}

func drawTapIndicator(_ ctx: CGContext, at center: CGPoint, tapProgress: Double) {
  guard tapProgress > 0 && tapProgress < 1 else { return }

  // Fade in -> press down -> ripple out -> fade out
  let fadeIn = easeOutCubic(progress(tapProgress, 0.0, 0.22))
  let fadeOut = 1.0 - easeInOutCubic(progress(tapProgress, 0.72, 1.0))
  let alpha = fadeIn * fadeOut

  let pressDown = easeInOutCubic(progress(tapProgress, 0.22, 0.44))
  let pressUp = easeOutCubic(progress(tapProgress, 0.44, 0.72))
  let scale = 1.0 - 0.18 * pressDown + 0.18 * pressUp

  // Expanding ripple after press peak
  let rippleP = easeOutCubic(progress(tapProgress, 0.34, 0.96))
  if rippleP > 0 {
    let rippleRadius = CGFloat(lerp(24, 64, rippleP))
    let rippleAlpha = CGFloat((1.0 - rippleP) * 0.55)
    strokeCircle(ctx, center: center, radius: rippleRadius, color: RGBA(1, 1, 1, rippleAlpha), width: 3.5)
  }

  // Outer glow halo
  let outerR = CGFloat(34 * scale)
  fillCircle(ctx, center: center, radius: outerR, color: RGBA(1, 1, 1, CGFloat(0.24 * alpha)))
  strokeCircle(ctx, center: center, radius: outerR, color: RGBA(1, 1, 1, CGFloat(0.65 * alpha)), width: 2.5)

  // Inner core touch dot
  let innerR = CGFloat(19 * scale)
  fillCircle(ctx, center: center, radius: innerR, color: RGBA(1, 1, 1, CGFloat(0.88 * alpha)))
}

// MARK: - Scene Rendering

enum TutorialVariant {
  case fullInstall
  case fullAccessOnly

  var filename: String {
    switch self {
    case .fullInstall: return "keyboard-install.mp4"
    case .fullAccessOnly: return "keyboard-full-access.mp4"
    }
  }

  var duration: Double {
    switch self {
    case .fullInstall: return 11.4
    case .fullAccessOnly: return 8.6
    }
  }
}

struct FrameState {
  let slideToKeyboards: Double       // 0 = OpenWhispr page, 1 = Keyboards page
  let keyboardsRowHighlight: Double  // 0..1 highlight on Keyboards row tap
  let openWhisprToggle: Double       // 0..1 green toggle
  let fullAccessReveal: Double       // 0..1 slide/fade of Allow Full Access row
  let fullAccessToggle: Double       // 0..1 green toggle
  let alertOpacity: Double           // 0..1 iOS confirmation alert
  let alertScale: Double             // scale of alert card
  let allowButtonHighlight: Double   // 0..1 highlight on Allow button
  let doneBadge: Double              // 0..1 subtle completion checkmark badge
  let tapTarget: CGPoint?
  let tapProgress: Double
  let caption: String
  let captionAlpha: Double
}

func computeState(variant: TutorialVariant, t: Double, stage: CGRect) -> FrameState {
  // Coordinates relative to stage
  let keyboardsRowCenter = CGPoint(x: stage.minX + 250, y: stage.minY + 266)
  let openWhisprToggleCenter = CGPoint(x: stage.maxX - 92, y: stage.minY + 150)
  let fullAccessToggleCenter = CGPoint(x: stage.maxX - 92, y: stage.minY + 234)
  let allowBtnCenter = CGPoint(x: stage.midX + 114, y: stage.minY + 320)

  switch variant {
  case .fullInstall:
    // Timeline (11.4s):
    // 0.0 - 2.2: Page 1 (OpenWhispr) -> tap Keyboards at 0.8..1.75
    // 2.0 - 2.55: Push transition to Page 2 (Keyboards)
    // 2.55 - 4.8: Tap OpenWhispr toggle at 3.0..3.95 -> toggle ON 3.35..3.75, reveal Full Access 3.55..4.15
    // 4.8 - 6.95: Tap Allow Full Access toggle at 5.25..6.15 -> toggle ON 5.6..5.95
    // 6.4 - 9.2: Alert enters 6.15..6.65 -> tap Allow at 7.4..8.35 -> alert exits 8.35..8.75
    // 9.2 - 11.4: Both ON + done check badge
    let slide = easeInOutCubic(progress(t, 2.0, 2.58))
    let kbTap = progress(t, 0.78, 1.85)
    let kbHighlight = sin(clamp(progress(t, 1.0, 1.65)) * .pi)

    let owTap = progress(t, 2.95, 4.0)
    let owToggle = easeInOutCubic(progress(t, 3.32, 3.72))
    let faReveal = easeOutCubic(progress(t, 3.58, 4.2))

    let faTap = progress(t, 5.15, 6.15)
    let faToggle = easeInOutCubic(progress(t, 5.52, 5.92))

    let alertIn = easeOutCubic(progress(t, 6.1, 6.52))
    let alertOut = easeInOutCubic(progress(t, 8.32, 8.7))
    let alertAlpha = clamp(alertIn * (1.0 - alertOut))
    let alertScale = lerp(0.92, 1.0, easeOutBack(progress(t, 6.1, 6.55))) * lerp(1.0, 0.96, alertOut)

    let allowTap = progress(t, 7.25, 8.32)
    let allowHighlight = sin(clamp(progress(t, 7.55, 8.15)) * .pi)

    let done = easeOutBack(progress(t, 9.0, 9.55))

    let (tapTarget, tapProgress): (CGPoint?, Double)
    if t < 2.0 {
      (tapTarget, tapProgress) = (keyboardsRowCenter, kbTap)
    } else if t < 4.7 {
      (tapTarget, tapProgress) = (openWhisprToggleCenter, owTap)
    } else if t < 6.3 {
      (tapTarget, tapProgress) = (fullAccessToggleCenter, faTap)
    } else if t < 8.6 {
      (tapTarget, tapProgress) = (allowBtnCenter, allowTap)
    } else {
      (tapTarget, tapProgress) = (nil, 0)
    }

    let (caption, captionAlpha) = selectCaption(t: t, beats: [
      (0.0, 2.25, "Tap Keyboards"),
      (2.25, 4.7, "Turn on OpenWhispr"),
      (4.7, 6.15, "Turn on Allow Full Access"),
      (6.15, 8.85, "Tap Allow"),
      (8.85, 11.4, "All set. Come back here."),
    ])

    return FrameState(
      slideToKeyboards: slide,
      keyboardsRowHighlight: kbHighlight,
      openWhisprToggle: owToggle,
      fullAccessReveal: faReveal,
      fullAccessToggle: faToggle,
      alertOpacity: alertAlpha,
      alertScale: alertScale,
      allowButtonHighlight: allowHighlight,
      doneBadge: done,
      tapTarget: tapTarget,
      tapProgress: tapProgress,
      caption: caption,
      captionAlpha: captionAlpha
    )

  case .fullAccessOnly:
    // Timeline (8.6s):
    // 0.0 - 2.0: Page 1 (OpenWhispr) -> tap Keyboards at 0.7..1.7
    // 1.85 - 2.4: Push to Page 2 (OpenWhispr already ON, Full Access visible & OFF)
    // 2.4 - 4.4: Tap Allow Full Access at 2.85..3.85 -> toggle ON 3.2..3.6
    // 3.85 - 6.5: Alert enters 3.8..4.2 -> tap Allow at 4.95..6.0 -> alert exits 6.0..6.35
    // 6.5 - 8.6: Both ON + done check badge
    let slide = easeInOutCubic(progress(t, 1.85, 2.42))
    let kbTap = progress(t, 0.7, 1.72)
    let kbHighlight = sin(clamp(progress(t, 0.92, 1.55)) * .pi)

    let faTap = progress(t, 2.85, 3.85)
    let faToggle = easeInOutCubic(progress(t, 3.22, 3.62))

    let alertIn = easeOutCubic(progress(t, 3.8, 4.22))
    let alertOut = easeInOutCubic(progress(t, 6.0, 6.38))
    let alertAlpha = clamp(alertIn * (1.0 - alertOut))
    let alertScale = lerp(0.92, 1.0, easeOutBack(progress(t, 3.8, 4.25))) * lerp(1.0, 0.96, alertOut)

    let allowTap = progress(t, 4.95, 6.0)
    let allowHighlight = sin(clamp(progress(t, 5.25, 5.85)) * .pi)

    let done = easeOutBack(progress(t, 6.6, 7.15))

    let (tapTarget, tapProgress): (CGPoint?, Double)
    if t < 1.85 {
      (tapTarget, tapProgress) = (keyboardsRowCenter, kbTap)
    } else if t < 4.0 {
      (tapTarget, tapProgress) = (fullAccessToggleCenter, faTap)
    } else if t < 6.2 {
      (tapTarget, tapProgress) = (allowBtnCenter, allowTap)
    } else {
      (tapTarget, tapProgress) = (nil, 0)
    }

    let (caption, captionAlpha) = selectCaption(t: t, beats: [
      (0.0, 2.1, "Tap Keyboards"),
      (2.1, 3.85, "Turn on Allow Full Access"),
      (3.85, 6.45, "Tap Allow"),
      (6.45, 8.6, "All set. Come back here."),
    ])

    return FrameState(
      slideToKeyboards: slide,
      keyboardsRowHighlight: kbHighlight,
      openWhisprToggle: 1.0,
      fullAccessReveal: 1.0,
      fullAccessToggle: faToggle,
      alertOpacity: alertAlpha,
      alertScale: alertScale,
      allowButtonHighlight: allowHighlight,
      doneBadge: done,
      tapTarget: tapTarget,
      tapProgress: tapProgress,
      caption: caption,
      captionAlpha: captionAlpha
    )
  }
}

func selectCaption(t: Double, beats: [(Double, Double, String)]) -> (String, Double) {
  let fade = 0.22
  for (start, end, label) in beats {
    if t >= start && t < end {
      let fadeIn = start == 0 ? 1.0 : easeOutCubic(progress(t, start, start + fade))
      let fadeOut = (end == beats.last!.1) ? 1.0 : (1.0 - easeInOutCubic(progress(t, end - fade, end)))
      return (label, clamp(min(fadeIn, fadeOut)))
    }
  }
  return (beats.last!.2, 1.0)
}

func renderFrame(
  ctx: CGContext,
  width: Int,
  height: Int,
  variant: TutorialVariant,
  time: Double
) {
  let w = CGFloat(width)
  let h = CGFloat(height)

  // Flip to top-left origin so layout matches UIKit / CSS coordinates.
  ctx.saveGState()
  ctx.translateBy(x: 0, y: h)
  ctx.scaleBy(x: 1, y: -1)

  // Solid outer backdrop
  ctx.setFillColor(Palette.outerBg.cgColor)
  ctx.fill(CGRect(x: 0, y: 0, width: w, height: h))

  // Miniature iOS Settings viewport
  let stage = CGRect(x: 34, y: 24, width: w - 68, height: 438)
  let state = computeState(variant: variant, t: time, stage: stage)

  fillRoundedRect(ctx, stage, radius: 26, color: Palette.stageBg)

  // Clip inner pages to the rounded stage frame
  ctx.saveGState()
  ctx.addPath(roundedRectPath(stage, radius: 26))
  ctx.clip()

  // Slide offset for UINavigationController-style push
  let page1ShiftX = -stage.width * 0.30 * CGFloat(state.slideToKeyboards)
  let page2ShiftX = stage.width * (1.0 - CGFloat(state.slideToKeyboards))

  // --- PAGE 1: Settings -> OpenWhispr ---
  if state.slideToKeyboards < 0.999 {
    ctx.saveGState()
    ctx.translateBy(x: page1ShiftX, y: 0)

    // Top nav header
    drawText(
      ctx,
      "OpenWhispr",
      in: CGRect(x: stage.minX, y: stage.minY + 18, width: stage.width, height: 44),
      size: 28,
      weight: .semibold,
      color: Palette.label,
      align: .center
    )

    // Section header
    drawText(
      ctx,
      "ALLOW OPENWHISPR TO ACCESS",
      in: CGRect(x: stage.minX + 46, y: stage.minY + 90, width: stage.width - 92, height: 28),
      size: 20,
      weight: .medium,
      color: Palette.secondaryLabel,
      align: .left
    )

    // Grouped card with 2 rows: Microphone + Keyboards
    let cardRect = CGRect(x: stage.minX + 34, y: stage.minY + 128, width: stage.width - 68, height: 184)
    fillRoundedRect(ctx, cardRect, radius: 22, color: Palette.cardBg)

    // Row 1: Microphone (ON)
    let row1Rect = CGRect(x: cardRect.minX, y: cardRect.minY, width: cardRect.width, height: 92)
    drawMicIconBadge(ctx, origin: CGPoint(x: row1Rect.minX + 24, y: row1Rect.midY - 24), size: 48)
    drawText(
      ctx,
      "Microphone",
      in: CGRect(x: row1Rect.minX + 92, y: row1Rect.minY, width: 380, height: row1Rect.height),
      size: 28,
      weight: .regular,
      color: Palette.label
    )
    drawIOSToggle(ctx, center: CGPoint(x: row1Rect.maxX - 66, y: row1Rect.midY), onProgress: 1.0)

    // Hairline separator
    ctx.setFillColor(Palette.separator.cgColor)
    ctx.fill(CGRect(x: cardRect.minX + 92, y: cardRect.minY + 91.5, width: cardRect.width - 92, height: 1.5))

    // Row 2: Keyboards (highlights when tapped)
    let row2Rect = CGRect(x: cardRect.minX, y: cardRect.minY + 92, width: cardRect.width, height: 92)
    if state.keyboardsRowHighlight > 0.01 {
      ctx.saveGState()
      ctx.addPath(roundedRectPath(cardRect, radius: 22))
      ctx.clip()
      ctx.setFillColor(Palette.cardHighlight.withAlpha(CGFloat(state.keyboardsRowHighlight)).cgColor)
      ctx.fill(row2Rect)
      ctx.restoreGState()
    }
    drawKeyboardIconBadge(ctx, origin: CGPoint(x: row2Rect.minX + 24, y: row2Rect.midY - 24), size: 48)
    drawText(
      ctx,
      "Keyboards",
      in: CGRect(x: row2Rect.minX + 92, y: row2Rect.minY, width: 380, height: row2Rect.height),
      size: 28,
      weight: .medium,
      color: Palette.label
    )
    drawChevronRight(ctx, center: CGPoint(x: row2Rect.maxX - 36, y: row2Rect.midY), size: 18, color: Palette.tertiaryLabel)

    // Dim page 1 slightly as page 2 slides over
    if state.slideToKeyboards > 0.01 {
      ctx.setFillColor(RGBA(0, 0, 0, CGFloat(0.35 * state.slideToKeyboards)).cgColor)
      ctx.fill(stage)
    }

    ctx.restoreGState()
  }

  // --- PAGE 2: Settings -> OpenWhispr -> Keyboards ---
  if state.slideToKeyboards > 0.001 {
    ctx.saveGState()
    ctx.translateBy(x: page2ShiftX, y: 0)

    // Solid background for pushed page
    ctx.setFillColor(Palette.stageBg.cgColor)
    ctx.fill(stage)

    // Nav bar with back button pill + centered title
    let backPill = CGRect(x: stage.minX + 28, y: stage.minY + 20, width: 52, height: 42)
    fillRoundedRect(ctx, backPill, radius: 21, color: Palette.cardBg)
    drawChevronLeft(ctx, center: CGPoint(x: backPill.midX - 1, y: backPill.midY), size: 17, color: Palette.label)

    drawText(
      ctx,
      "Keyboards",
      in: CGRect(x: stage.minX, y: stage.minY + 18, width: stage.width, height: 44),
      size: 28,
      weight: .semibold,
      color: Palette.label,
      align: .center
    )

    // Grouped card grows smoothly from 1 row (88px) to 2 rows (172px) as Full Access reveals
    let rowH: CGFloat = 84
    let extraH = rowH * CGFloat(state.fullAccessReveal)
    let cardRect = CGRect(x: stage.minX + 34, y: stage.minY + 108, width: stage.width - 68, height: rowH + extraH)
    fillRoundedRect(ctx, cardRect, radius: 22, color: Palette.cardBg)

    // Row 1: OpenWhispr
    let row1Rect = CGRect(x: cardRect.minX, y: cardRect.minY, width: cardRect.width, height: rowH)
    drawText(
      ctx,
      "OpenWhispr",
      in: CGRect(x: row1Rect.minX + 28, y: row1Rect.minY, width: 420, height: row1Rect.height),
      size: 28,
      weight: .medium,
      color: Palette.label
    )
    drawIOSToggle(ctx, center: CGPoint(x: row1Rect.maxX - 66, y: row1Rect.midY), onProgress: state.openWhisprToggle)

    // Row 2: Allow Full Access (slides open when OpenWhispr is toggled on)
    if state.fullAccessReveal > 0.02 {
      ctx.saveGState()
      ctx.addPath(roundedRectPath(cardRect, radius: 22))
      ctx.clip()

      let faAlpha = CGFloat(easeOutCubic(progress(state.fullAccessReveal, 0.2, 1.0)))
      ctx.setFillColor(Palette.separator.withAlpha(faAlpha).cgColor)
      ctx.fill(CGRect(x: cardRect.minX + 28, y: cardRect.minY + rowH - 0.5, width: cardRect.width - 28, height: 1.5))

      let row2Rect = CGRect(x: cardRect.minX, y: cardRect.minY + rowH, width: cardRect.width, height: rowH)
      drawKeyboardIconBadge(ctx, origin: CGPoint(x: row2Rect.minX + 26, y: row2Rect.midY - 21), size: 42)
      drawText(
        ctx,
        "Allow Full Access",
        in: CGRect(x: row2Rect.minX + 86, y: row2Rect.minY, width: 440, height: row2Rect.height),
        size: 27,
        weight: .medium,
        color: Palette.label.withAlpha(faAlpha)
      )
      ctx.setAlpha(faAlpha)
      drawIOSToggle(ctx, center: CGPoint(x: row2Rect.maxX - 66, y: row2Rect.midY), onProgress: state.fullAccessToggle)
      ctx.restoreGState()
    }

    // Footnote below card
    let footnoteY = cardRect.maxY + 18
    drawWrappedText(
      ctx,
      "When using one of these keyboards, the keyboard can access all the data you type. About Third-Party Keyboards & Privacy…",
      in: CGRect(x: stage.minX + 52, y: footnoteY, width: stage.width - 104, height: 74),
      size: 20,
      weight: .regular,
      color: Palette.secondaryLabel,
      align: .left,
      lineSpacing: 5
    )

    // Subtle green checkmark pill in final "All set" beat
    if state.doneBadge > 0.01 {
      let badgeW: CGFloat = 240
      let badgeH: CGFloat = 52
      let s = CGFloat(max(0.01, state.doneBadge))
      let badgeCenter = CGPoint(x: stage.midX, y: stage.maxY - 54)
      ctx.saveGState()
      ctx.translateBy(x: badgeCenter.x, y: badgeCenter.y)
      ctx.scaleBy(x: s, y: s)
      let localRect = CGRect(x: -badgeW / 2, y: -badgeH / 2, width: badgeW, height: badgeH)
      fillRoundedRect(ctx, localRect, radius: badgeH / 2, color: Palette.toggleOn.withAlpha(0.18))
      strokeRoundedRect(ctx, localRect, radius: badgeH / 2, color: Palette.toggleOn.withAlpha(0.45), width: 2)
      fillCircle(ctx, center: CGPoint(x: localRect.minX + 28, y: 0), radius: 13, color: Palette.toggleOn)
      drawCheckmark(ctx, center: CGPoint(x: localRect.minX + 28, y: 0), size: 15, color: RGBA(1, 1, 1, 1), width: 3.2)
      drawText(
        ctx,
        "Full Access On",
        in: CGRect(x: localRect.minX + 52, y: -badgeH / 2, width: badgeW - 60, height: badgeH),
        size: 23,
        weight: .semibold,
        color: Palette.toggleOn
      )
      ctx.restoreGState()
    }

    // --- iOS Full Access Confirmation Alert ---
    if state.alertOpacity > 0.01 {
      let a = CGFloat(state.alertOpacity)
      ctx.setFillColor(RGBA(0, 0, 0, 0.56 * a).cgColor)
      ctx.fill(stage)

      let alertW: CGFloat = 516
      let alertH: CGFloat = 294
      let alertCenter = CGPoint(x: stage.midX, y: stage.midY + 6)

      ctx.saveGState()
      ctx.setAlpha(a)
      ctx.translateBy(x: alertCenter.x, y: alertCenter.y)
      ctx.scaleBy(x: CGFloat(state.alertScale), y: CGFloat(state.alertScale))

      let alertRect = CGRect(x: -alertW / 2, y: -alertH / 2, width: alertW, height: alertH)
      ctx.saveGState()
      ctx.setShadow(offset: CGSize(width: 0, height: 14), blur: 32, color: RGBA(0, 0, 0, 0.55).cgColor)
      fillRoundedRect(ctx, alertRect, radius: 34, color: Palette.alertBg)
      ctx.restoreGState()
      strokeRoundedRect(ctx, alertRect, radius: 34, color: RGBA(1, 1, 1, 0.12), width: 1.5)

      drawWrappedText(
        ctx,
        "Allow Full Access for “OpenWhispr” Keyboards?",
        in: CGRect(x: alertRect.minX + 30, y: alertRect.minY + 26, width: alertW - 60, height: 74),
        size: 26,
        weight: .bold,
        color: Palette.label,
        align: .left,
        lineSpacing: 4
      )

      drawWrappedText(
        ctx,
        "Full access allows OpenWhispr to transcribe your speech into text across any app.",
        in: CGRect(x: alertRect.minX + 30, y: alertRect.minY + 106, width: alertW - 60, height: 82),
        size: 21,
        weight: .regular,
        color: Palette.secondaryLabel,
        align: .left,
        lineSpacing: 4
      )

      // Side-by-side rounded pill buttons (iOS 18/26 style)
      let btnGap: CGFloat = 16
      let btnW = (alertW - 56 - btnGap) / 2
      let btnH: CGFloat = 62
      let btnY = alertRect.maxY - btnH - 22

      let denyRect = CGRect(x: alertRect.minX + 28, y: btnY, width: btnW, height: btnH)
      fillRoundedRect(ctx, denyRect, radius: btnH / 2, color: Palette.alertBtnSecondary)
      drawText(ctx, "Don’t Allow", in: denyRect, size: 24, weight: .semibold, color: Palette.label, align: .center)

      let allowRect = CGRect(x: denyRect.maxX + btnGap, y: btnY, width: btnW, height: btnH)
      let allowColor = RGBA.mix(Palette.systemBlue, RGBA(hex: 0x4DA6FF), state.allowButtonHighlight)
      fillRoundedRect(ctx, allowRect, radius: btnH / 2, color: allowColor)
      drawText(ctx, "Allow", in: allowRect, size: 24, weight: .bold, color: RGBA(1, 1, 1, 1), align: .center)

      ctx.restoreGState()
    }

    ctx.restoreGState()
  }

  // Tap ripple indicator rendered inside the clipped stage above everything
  if let tapPos = state.tapTarget {
    drawTapIndicator(ctx, at: tapPos, tapProgress: state.tapProgress)
  }

  ctx.restoreGState() // End stage clip

  // Subtle crisp stage frame border
  strokeRoundedRect(ctx, stage, radius: 26, color: Palette.stageBorder, width: 2)

  // --- Bottom Large High-Contrast Caption ---
  let captionRect = CGRect(x: 34, y: 478, width: w - 68, height: 102)
  drawText(
    ctx,
    state.caption,
    in: captionRect,
    size: 46,
    weight: .semibold,
    color: Palette.label.withAlpha(CGFloat(state.captionAlpha)),
    align: .center
  )

  ctx.restoreGState()
}

// MARK: - MP4 Encoding (H.264 + Silent AAC Track)

func makeSilentAudioBuffer(sampleRate: Double, channels: Int, frameCount: Int, pts: CMTime) -> CMSampleBuffer? {
  var asbd = AudioStreamBasicDescription(
    mSampleRate: sampleRate,
    mFormatID: kAudioFormatLinearPCM,
    mFormatFlags: kAudioFormatFlagIsSignedInteger | kAudioFormatFlagIsPacked,
    mBytesPerPacket: UInt32(channels * 2),
    mFramesPerPacket: 1,
    mBytesPerFrame: UInt32(channels * 2),
    mChannelsPerFrame: UInt32(channels),
    mBitsPerChannel: 16,
    mReserved: 0
  )

  var formatDesc: CMAudioFormatDescription?
  let fmtStatus = CMAudioFormatDescriptionCreate(
    allocator: kCFAllocatorDefault,
    asbd: &asbd,
    layoutSize: 0,
    layout: nil,
    magicCookieSize: 0,
    magicCookie: nil,
    extensions: nil,
    formatDescriptionOut: &formatDesc
  )
  guard fmtStatus == noErr, let format = formatDesc else { return nil }

  let byteCount = frameCount * channels * 2
  var blockBuffer: CMBlockBuffer?
  let blockStatus = CMBlockBufferCreateWithMemoryBlock(
    allocator: kCFAllocatorDefault,
    memoryBlock: nil,
    blockLength: byteCount,
    blockAllocator: kCFAllocatorDefault,
    customBlockSource: nil,
    offsetToData: 0,
    dataLength: byteCount,
    flags: 0,
    blockBufferOut: &blockBuffer
  )
  guard blockStatus == noErr, let block = blockBuffer else { return nil }
  CMBlockBufferFillDataBytes(with: 0, blockBuffer: block, offsetIntoDestination: 0, dataLength: byteCount)

  var sampleBuffer: CMSampleBuffer?
  let sampleStatus = CMAudioSampleBufferCreateReadyWithPacketDescriptions(
    allocator: kCFAllocatorDefault,
    dataBuffer: block,
    formatDescription: format,
    sampleCount: frameCount,
    presentationTimeStamp: pts,
    packetDescriptions: nil,
    sampleBufferOut: &sampleBuffer
  )
  guard sampleStatus == noErr else { return nil }
  return sampleBuffer
}

func renderVideo(variant: TutorialVariant, outputURL: URL) throws {
  let width = 960
  let height = 600
  let fps: Int32 = 30
  let totalFrames = Int((variant.duration * Double(fps)).rounded())

  if FileManager.default.fileExists(atPath: outputURL.path) {
    try FileManager.default.removeItem(at: outputURL)
  }

  let writer = try AVAssetWriter(outputURL: outputURL, fileType: .mp4)
  writer.shouldOptimizeForNetworkUse = true

  let videoSettings: [String: Any] = [
    AVVideoCodecKey: AVVideoCodecType.h264,
    AVVideoWidthKey: width,
    AVVideoHeightKey: height,
    AVVideoCompressionPropertiesKey: [
      AVVideoAverageBitRateKey: 900_000,
      AVVideoProfileLevelKey: AVVideoProfileLevelH264HighAutoLevel,
      AVVideoMaxKeyFrameIntervalKey: Int(fps),
    ],
  ]
  let videoInput = AVAssetWriterInput(mediaType: .video, outputSettings: videoSettings)
  videoInput.expectsMediaDataInRealTime = false

  let pixelAttrs: [String: Any] = [
    kCVPixelBufferPixelFormatTypeKey as String: kCVPixelFormatType_32BGRA,
    kCVPixelBufferWidthKey as String: width,
    kCVPixelBufferHeightKey as String: height,
    kCVPixelBufferCGBitmapContextCompatibilityKey as String: true,
  ]
  let adaptor = AVAssetWriterInputPixelBufferAdaptor(
    assetWriterInput: videoInput,
    sourcePixelBufferAttributes: pixelAttrs
  )

  let audioSettings: [String: Any] = [
    AVFormatIDKey: kAudioFormatMPEG4AAC,
    AVNumberOfChannelsKey: 2,
    AVSampleRateKey: 44_100,
    AVEncoderBitRateKey: 64_000,
  ]
  let audioInput = AVAssetWriterInput(mediaType: .audio, outputSettings: audioSettings)
  audioInput.expectsMediaDataInRealTime = false

  writer.add(videoInput)
  writer.add(audioInput)

  guard writer.startWriting() else {
    throw writer.error ?? NSError(domain: "PipVideoBuilder", code: 1, userInfo: [NSLocalizedDescriptionKey: "Failed to start writing"])
  }
  writer.startSession(atSourceTime: .zero)

  let colorSpace = CGColorSpace(name: CGColorSpace.sRGB)!
  let bitmapInfo = CGBitmapInfo.byteOrder32Little.rawValue | CGImageAlphaInfo.premultipliedFirst.rawValue

  // Pull-driven multi-track writing via requestMediaDataWhenReady so AVAssetWriter
  // schedules both video and silent audio tracks cleanly without stalling.
  let group = DispatchGroup()
  let videoQueue = DispatchQueue(label: "pip.video.writer")
  let audioQueue = DispatchQueue(label: "pip.audio.writer")

  var frameIndex = 0
  var videoFinished = false
  group.enter()
  videoInput.requestMediaDataWhenReady(on: videoQueue) {
    while videoInput.isReadyForMoreMediaData {
      if frameIndex >= totalFrames || writer.status != .writing {
        if !videoFinished {
          videoFinished = true
          videoInput.markAsFinished()
          group.leave()
        }
        return
      }

      autoreleasepool {
        var pixelBuffer: CVPixelBuffer?
        if let pool = adaptor.pixelBufferPool {
          CVPixelBufferPoolCreatePixelBuffer(kCFAllocatorDefault, pool, &pixelBuffer)
        }
        if let pb = pixelBuffer {
          CVPixelBufferLockBaseAddress(pb, [])
          if let baseAddr = CVPixelBufferGetBaseAddress(pb) {
            let bytesPerRow = CVPixelBufferGetBytesPerRow(pb)
            if let ctx = CGContext(
              data: baseAddr,
              width: width,
              height: height,
              bitsPerComponent: 8,
              bytesPerRow: bytesPerRow,
              space: colorSpace,
              bitmapInfo: bitmapInfo
            ) {
              ctx.setAllowsAntialiasing(true)
              ctx.setShouldAntialias(true)
              ctx.interpolationQuality = .high
              let time = Double(frameIndex) / Double(fps)
              renderFrame(ctx: ctx, width: width, height: height, variant: variant, time: time)
            }
          }
          CVPixelBufferUnlockBaseAddress(pb, [])

          let pts = CMTime(value: CMTimeValue(frameIndex), timescale: fps)
          adaptor.append(pb, withPresentationTime: pts)
        }
      }
      frameIndex += 1
    }
  }

  let sampleRate: Double = 44_100
  let totalSamples = Int((variant.duration * sampleRate).rounded())
  let chunkSamples = 4096
  var writtenSamples = 0
  var audioFinished = false
  group.enter()
  audioInput.requestMediaDataWhenReady(on: audioQueue) {
    while audioInput.isReadyForMoreMediaData {
      if writtenSamples >= totalSamples || writer.status != .writing {
        if !audioFinished {
          audioFinished = true
          audioInput.markAsFinished()
          group.leave()
        }
        return
      }

      autoreleasepool {
        let count = min(chunkSamples, totalSamples - writtenSamples)
        let audioPts = CMTime(value: CMTimeValue(writtenSamples), timescale: CMTimeScale(sampleRate))
        if let sampleBuf = makeSilentAudioBuffer(sampleRate: sampleRate, channels: 2, frameCount: count, pts: audioPts) {
          audioInput.append(sampleBuf)
        }
        writtenSamples += count
      }
    }
  }

  group.wait()

  let sem = DispatchSemaphore(value: 0)
  writer.finishWriting { sem.signal() }
  sem.wait()

  if writer.status != .completed {
    throw writer.error ?? NSError(domain: "PipVideoBuilder", code: 3, userInfo: [NSLocalizedDescriptionKey: "Writer status: \(writer.status.rawValue)"])
  }

  let attrs = try FileManager.default.attributesOfItem(atPath: outputURL.path)
  let bytes = (attrs[.size] as? Int) ?? 0
  print("Wrote \(outputURL.lastPathComponent) (\(totalFrames) frames, \(String(format: "%.1f", variant.duration))s, \(bytes / 1024) KB)")
}

// MARK: - Entry Point

let resourcesDir: URL
if CommandLine.arguments.count > 1 {
  resourcesDir = URL(fileURLWithPath: CommandLine.arguments[1]).standardizedFileURL
} else {
  let scriptURL = URL(fileURLWithPath: CommandLine.arguments[0]).standardizedFileURL
  let mobileRoot = scriptURL.deletingLastPathComponent().deletingLastPathComponent()
  resourcesDir = mobileRoot
    .appendingPathComponent("modules")
    .appendingPathComponent("pip-tutorial")
    .appendingPathComponent("ios")
    .appendingPathComponent("Resources")
}

try FileManager.default.createDirectory(at: resourcesDir, withIntermediateDirectories: true)

for variant in [TutorialVariant.fullInstall, TutorialVariant.fullAccessOnly] {
  let out = resourcesDir.appendingPathComponent(variant.filename)
  try renderVideo(variant: variant, outputURL: out)
}
