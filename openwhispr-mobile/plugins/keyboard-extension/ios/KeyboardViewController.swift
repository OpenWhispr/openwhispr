import os
import SwiftUI
import UIKit

private enum KeyboardLog {
  static let ui = Logger(subsystem: "com.gizmolabs.openwhispr.keyboard", category: "UI")
  static let transcription = Logger(
    subsystem: "com.gizmolabs.openwhispr.keyboard",
    category: "Transcription"
  )
  static let storage = Logger(subsystem: "com.gizmolabs.openwhispr.keyboard", category: "Storage")

  static func echo(_ message: String) {
    #if DEBUG
    NSLog("[OpenWhisprKeyboard] %@", message)
    #endif
  }
}

/// Every colour the keyboard draws. Theme-dependent ones are dynamic: iOS applies both a
/// light/dark switch and the host field's keyboardAppearance to the extension, so views
/// restyle with no code. (Overriding the style from textDocumentProxy.keyboardAppearance
/// freezes it: for a default field the proxy reports the style resolved at focus.)
private enum Palette {
  /// A colour that resolves differently for light vs dark appearance.
  private static func dynamic(light: UIColor, dark: UIColor) -> UIColor {
    UIColor { traits in traits.userInterfaceStyle == .dark ? dark : light }
  }

  private static func rgb(_ r: CGFloat, _ g: CGFloat, _ b: CGFloat) -> UIColor {
    UIColor(red: r / 255, green: g / 255, blue: b / 255, alpha: 1)
  }

  // Apple's iOS 26 keys, one colour for every key, measured over the system glass:
  // (255,255,255) on (226,228,232) light, (61,61,61) on (23,23,23) dark. The view is
  // transparent, so the system draws the glass and these composite over it. Dark is a
  // grey that also matches Apple over a coloured backdrop ((126,61,63) on (108,22,24)).
  // Apple's light keys blend with the app content beneath the glass, which an extension
  // cannot see, so light matches on plain backdrops only.
  static let keyBackground = dynamic(light: UIColor(white: 1, alpha: 0.96), dark: UIColor(white: 0.73, alpha: 0.235))
  // Pressed function key: (196,197,200) light, (125,125,125) dark.
  static let keyPressedBackground = dynamic(light: UIColor(white: 0, alpha: 0.135), dark: UIColor(white: 1, alpha: 0.44))
  // Disabled return: key (191,193,197) / (116,116,116), glyph (172,173,177) / (129,129,129).
  static let keyDisabledBackground = dynamic(light: UIColor(white: 0, alpha: 0.155), dark: UIColor(white: 1, alpha: 0.40))
  static let keyDisabledText = dynamic(light: rgb(172, 173, 177), dark: rgb(129, 129, 129))
  // The prominent return key (Go, Search, Send, Done…) is system blue in both modes; held,
  // it shows as a plain key (keyBackground, keyText glyph).
  static let returnKeyProminent = rgb(0, 122, 255)
  static let keyText = dynamic(light: .black, dark: .white)
  // Key preview balloon, opaque as Apple's in both modes: the key under it stays hidden (its
  // glyph shows through Apple's dark one by at most 3). No shadow.
  static let popupBackground = dynamic(light: .white, dark: UIColor(white: 80 / 255, alpha: 1))

  // OpenWhispr brand blue (#4577E9, brand/solid in design/tokens/colors.json) and
  // warning amber read well on both appearances, so they stay fixed.
  static let accent = UIColor(red: 0.271, green: 0.467, blue: 0.914, alpha: 1.0)
  static let issue = UIColor(red: 0.851, green: 0.467, blue: 0.024, alpha: 1.0)

  // Ink for the persistent "Turn on Full Access" pill (#1C1300 on issue amber #D97706
  // = 5.8:1, passes AA). White on the same amber is 3.2:1 and fails AA for body text.
  // The transient amber states keep white ink — a 1.2s flash is not something a
  // low-vision user has to read, a permanent notice is.
  static let issueInk = UIColor(red: 0.110, green: 0.075, blue: 0.000, alpha: 1.0)

  // The desktop app's accent purple (#6C50E9, oklch(0.55 0.22 285)). Tints the
  // cancel button while cleanup runs. Fixed across appearances like accent.
  static let cleanupAccent = UIColor(red: 0.424, green: 0.314, blue: 0.914, alpha: 1.0)

  // Desktop Brand Glass blue gradient (#5588F0 → #3466E2), matching the main app
  // and desktop primary buttons. Used for the "Activate" dictation button.
  static let brandGradientStart = UIColor(red: 0.333, green: 0.533, blue: 0.941, alpha: 1.0)
  static let brandGradientEnd = UIColor(red: 0.204, green: 0.400, blue: 0.886, alpha: 1.0)
}

/// Apple's iOS 26 keycap type, measured at 3x on the iPhone 17 Pro: capitals and digits
/// have a 15.3pt cap height and lowercase a 13pt x-height (Apple draws lowercase larger),
/// all regular weight, on one baseline 6.5pt below the key's centre in portrait. The faces
/// that change with orientation are in Keycaps.
private enum KeyFont {
  static let modeLabel = UIFont.systemFont(ofSize: 17.75, weight: .regular)  // 123, ABC
  static let pageLabel = UIFont.systemFont(ofSize: 15, weight: .regular)  // 123 in row 3
  static let domainLabel = UIFont.systemFont(ofSize: 19, weight: .regular)  // .com, larger than 123/ABC
  static let moreSymbolsLabel = UIFont.systemFont(ofSize: 12, weight: .semibold)  // #+= in row 3
  static let glyph = UIImage.SymbolConfiguration(pointSize: 19, weight: .regular)  // shift, delete, return, globe
  static let characterBaseline: CGFloat = 6.5
  static let moreSymbolsBaseline: CGFloat = 3.17

  /// Apple sets ".", ",", "_", "#" and ":" lower than the other characters' baseline.
  static func baseline(for character: String) -> CGFloat {
    switch character {
    case ".", ",": return characterBaseline + 2.67
    case "_": return characterBaseline + 3
    case "#", ":": return characterBaseline + 1
    default: return characterBaseline
    }
  }

  /// The bottom row's field keys: its "#" is the regular-size one, on the shared baseline.
  static func shortcutBaseline(for character: String, raisesPeriod: Bool) -> CGFloat {
    switch character {
    case "#": return characterBaseline
    case "." where raisesPeriod: return baseline(for: character) - 4
    default: return baseline(for: character)
    }
  }
  // Apple's caps-lock glyph sits a little above centre (shift/delete: Keycaps; return glyphs:
  // ReturnKeyStyle).
  static let capsLockGlyphOffset: CGFloat = -0.33

  /// Apple's iOS 26 keycaps are SF Compact (narrower round letters than SF Pro), which has no
  /// public font API, so this loads the copy iOS ships. Sizes keep SF Pro's cap and x-heights.
  /// Nil where the file is missing; the SF Pro fallback then matches every height and baseline.
  static func compact(size: CGFloat, weight: CGFloat, caseSensitive: Bool = false) -> UIFont? {
    var path = "/System/Library/Fonts/Core/SFCompact.ttf"
    #if targetEnvironment(simulator)
    path = (ProcessInfo.processInfo.environment["IPHONE_SIMULATOR_ROOT"] ?? "") + path
    #endif
    guard let descriptors = CTFontManagerCreateFontDescriptorsFromURL(
      URL(fileURLWithPath: path) as CFURL
    ) as? [CTFontDescriptor], let descriptor = descriptors.first else { return nil }
    var weighted = CTFontDescriptorCreateCopyWithVariation(descriptor, 0x7767_6874 as CFNumber, weight)
    if caseSensitive {
      weighted = CTFontDescriptorCreateCopyWithFeature(
        weighted, kCaseSensitiveLayoutType as CFNumber, kCaseSensitiveLayoutOnSelector as CFNumber
      )
    }
    return CTFontCreateWithFontDescriptor(weighted, size, nil) as UIFont
  }
}

/// The keycap faces and nudges that change with orientation. Landscape keys are shorter:
/// there Apple sets letters 11% smaller with lowercase 0.67pt higher, the "123" key at the
/// 15pt row-3 size but "ABC" full size and 0.5pt lower, ".com" 0.5pt lower and shift/delete
/// on centre (17 Pro).
private struct Keycaps: Equatable {
  struct Label: Equatable {
    let font: UIFont
    let baseline: CGFloat
  }

  let lowercase: UIFont
  /// Also digits and symbols, which Apple raises to the capitals (case-sensitive forms).
  let uppercase: UIFont
  /// …except ":", "#" and "_", which Apple draws larger and without those forms.
  let large: UIFont
  /// The mode key's titles: "123" on the letters page, "ABC" on the others.
  let label123: Label
  let labelABC: Label
  let domainBaseline: CGFloat  // .com
  /// The lowercase baseline, from the capitals'.
  let lowercaseBaselineShift: CGFloat
  /// Shift and delete glyphs, from UIKit's centring.
  let edgeGlyphOffset: CGFloat

  static let portrait = Keycaps(
    scale: 1,
    label123: Label(font: KeyFont.modeLabel, baseline: 5.5),
    labelABC: Label(font: KeyFont.modeLabel, baseline: 5.5),
    domainBaseline: 3.67,
    lowercaseBaselineShift: 0,
    edgeGlyphOffset: 0.67
  )
  static let landscape = Keycaps(
    scale: 0.89,
    label123: Label(font: KeyFont.pageLabel, baseline: 4.83),
    labelABC: Label(font: KeyFont.modeLabel, baseline: 6),
    domainBaseline: 4.17,
    lowercaseBaselineShift: -0.67,
    edgeGlyphOffset: 0
  )

  private init(
    scale: CGFloat,
    label123: Label,
    labelABC: Label,
    domainBaseline: CGFloat,
    lowercaseBaselineShift: CGFloat,
    edgeGlyphOffset: CGFloat
  ) {
    lowercase = KeyFont.compact(size: 24.67 * scale, weight: 420)
      ?? UIFont.systemFont(ofSize: 24.5 * scale, weight: UIFont.Weight(-0.08))
    uppercase = KeyFont.compact(size: 22.4 * scale, weight: 480, caseSensitive: true)
      ?? UIFont.systemFont(ofSize: 21.5 * scale, weight: UIFont.Weight(0.1))
    large = KeyFont.compact(size: 27 * scale, weight: 480) ?? uppercase
    self.label123 = label123
    self.labelABC = labelABC
    self.domainBaseline = domainBaseline
    self.lowercaseBaselineShift = lowercaseBaselineShift
    self.edgeGlyphOffset = edgeGlyphOffset
  }

  func character(_ display: String) -> UIFont {
    switch display {
    case ":", "#", "_": return large
    default: return uppercase
    }
  }
}

/// Route through row/stack boundaries so a key's enlarged target also works in
/// the gaps between rows. UIKit's default hit testing stops at a parent whose
/// bounds do not contain the touch, before consulting the key's point(inside:).
/// Touches no key claims keep UIKit's default target.
/// The toolbar. One of its buttons (the compact dictation pill) can take touches a little
/// below the bar, to make a 44pt target out of the 40pt strip.
private final class ToolbarView: UIView {
  weak var touchOutsetTarget: UIView?
  var touchOutset: CGFloat = 4

  private func extendedTargetFrame() -> CGRect? {
    guard let target = touchOutsetTarget, !target.isHidden else { return nil }
    var frame = target.convert(target.bounds, to: self)
    frame.size.height += touchOutset
    return frame
  }

  override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
    super.point(inside: point, with: event) || extendedTargetFrame()?.contains(point) == true
  }

  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    if let hit = super.hitTest(point, with: event), hit !== self { return hit }
    if let target = touchOutsetTarget, extendedTargetFrame()?.contains(point) == true {
      // The pill's own subviews (the hand-off link) decide as if the touch were inside it.
      let inside = target.convert(point, from: self)
      let clamped = CGPoint(x: inside.x, y: min(inside.y, target.bounds.maxY - 1))
      return target.hitTest(clamped, with: event) ?? target
    }
    return super.hitTest(point, with: event)
  }
}

private final class KeyboardRowsStack: UIStackView {
  /// Padding around the rows that still routes to the nearest key, as the system
  /// keyboard does at its edges.
  var touchMargins = UIEdgeInsets.zero
  /// A patch of the padding another control owns (the compact dictation pill's target).
  var excludedRegion: CGRect?

  override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
    if let excludedRegion, excludedRegion.contains(point) { return false }
    let expanded = bounds.inset(
      by: UIEdgeInsets(
        top: -touchMargins.top,
        left: -touchMargins.left,
        bottom: -touchMargins.bottom,
        right: -touchMargins.right
      )
    )
    return expanded.contains(point)
  }

  /// True while the space-bar trackpad owns the keyboard: UIKit only calls `hitTest` for new
  /// `.began` touches, so returning `nil` blocks stray touches (and their highlights, menus,
  /// and long-press recognizers) at the root without interrupting the active space-bar touch.
  var suppressesNewTouches = false

  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    guard !suppressesNewTouches else { return nil }
    guard let defaultTarget = super.hitTest(point, with: event) else { return nil }

    var nearest: KeyButton?
    var nearestDistance = CGFloat.infinity
    var nearestCenterDistance = CGFloat.infinity

    func visit(_ view: UIView) {
      guard !view.isHidden, view.isUserInteractionEnabled, view.alpha >= 0.01 else { return }
      if let key = view as? KeyButton {
        guard key.isEnabled,
              key.point(inside: key.convert(point, from: self), with: event) else { return }

        // Prefer the visible key rectangle over another key's expanded area.
        // In a gap, choose the nearer edge; center distance breaks edge ties.
        // This avoids UIKit's reverse-subview-order bias in overlapping targets.
        let rect = key.convert(key.bounds, to: self)
        let dx = max(rect.minX - point.x, 0, point.x - rect.maxX)
        let dy = max(rect.minY - point.y, 0, point.y - rect.maxY)
        let distance = dx * dx + dy * dy
        let centerDX = point.x - rect.midX
        let centerDY = point.y - rect.midY
        let centerDistance = centerDX * centerDX + centerDY * centerDY
        if distance < nearestDistance
          || (distance == nearestDistance && centerDistance < nearestCenterDistance) {
          nearest = key
          nearestDistance = distance
          nearestCenterDistance = centerDistance
        }
        return
      }
      view.subviews.forEach(visit)
    }

    subviews.forEach(visit)
    // Between letter keys the boundary leans toward the letter the word is likely to
    // continue with; the resolver answers nil to keep the nearest key.
    if let nearest, let resolved = letterResolver?(point, nearest) { return resolved }
    return nearest ?? defaultTarget
  }

  /// Dynamic hit targets: given a touch (its point, the nearest key and the event's time,
  /// which tells one touch's repeated hit tests apart), the letter key it means.
  var letterResolver: ((CGPoint, KeyButton) -> KeyButton?)?
}

private extension UIColor {
  func brightened(by amount: CGFloat) -> UIColor {
    var h: CGFloat = 0, s: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
    getHue(&h, saturation: &s, brightness: &b, alpha: &a)
    return UIColor(hue: h, saturation: s, brightness: max(0, min(b + amount, 1.0)), alpha: a)
  }
}

private final class KeyButton: UIButton {
  var hitTestOutsets = UIEdgeInsets(top: 6, left: 3, bottom: 6, right: 3)
  /// What the key inserts; the title is only what it shows (” displays, " inserts).
  var output: String?
  /// A key with custom touch tracking still has a single activation for assistive input.
  var accessibilityAction: (() -> Void)?

  override func accessibilityActivate() -> Bool {
    guard let accessibilityAction else { return super.accessibilityActivate() }
    accessibilityAction()
    return true
  }

  var normalBackground: UIColor = .clear {
    didSet { refreshPressedLook() }
  }
  var pressedBackground: UIColor?
  /// The glyph colour while pressed, where it isn't the key's tint (the held blue return).
  var pressedTint: UIColor? {
    didSet { refreshPressedLook() }
  }
  /// Keeps the pressed look while a long press owns the touch (delete repeating), as Apple's
  /// key stays pressed for the whole hold.
  var isLongPressed = false {
    didSet { refreshPressedLook() }
  }
  /// Where the title's baseline sits below the key's centre; nil keeps UIKit's centring.
  var titleBaselineFromCenter: CGFloat? {
    didSet { setNeedsLayout() }
  }
  /// Nudges the glyph down (or up, negative) from UIKit's centring to Apple's position.
  var imageOffsetY: CGFloat = 0 {
    didSet { setNeedsLayout() }
  }
  /// What holding the key offers, where that isn't the letter's accents (the phone pad's +).
  var alternates: [String]?
  /// Trackpad mode: the key keeps its shape and loses its label, as Apple's keys do.
  var labelsFaded = false {
    didSet {
      guard labelsFaded != oldValue else { return }
      UIView.animate(withDuration: 0.15, delay: 0, options: [.beginFromCurrentState, .allowUserInteraction]) {
        self.titleLabel?.alpha = self.labelsFaded ? 0 : 1
        self.imageView?.alpha = self.labelsFaded ? 0 : 1
      }
    }
  }

  // UIKit asks for this rect on every layout, so the nudge neither accumulates nor gets lost
  // when the image changes, as a frame offset or a transform applied after layout did.
  override func imageRect(forContentRect contentRect: CGRect) -> CGRect {
    super.imageRect(forContentRect: contentRect).offsetBy(dx: 0, dy: imageOffsetY)
  }

  // Same luminous-rim treatment as PillBackgroundView: a white top-lit gradient
  // masked to the border stroke, so the button reads as glass-edged. Opt-in —
  // only the toolbar's options and agent buttons use it.
  var showsGlassRim = false {
    didSet {
      guard showsGlassRim != oldValue else { return }
      if showsGlassRim { installGlassRim() } else { removeGlassRim() }
    }
  }

  private static let glassRimWidth: CGFloat = 1.5
  private var glassRimLayer: CAGradientLayer?

  private func installGlassRim() {
    let rim = CAGradientLayer()
    rim.colors = [
      UIColor(white: 1, alpha: 0.55).cgColor,
      UIColor(white: 1, alpha: 0.12).cgColor,
    ]
    rim.startPoint = CGPoint(x: 0.5, y: 0)
    rim.endPoint = CGPoint(x: 0.5, y: 1)
    let mask = CAShapeLayer()
    mask.fillColor = UIColor.clear.cgColor
    mask.strokeColor = UIColor.black.cgColor
    mask.lineWidth = Self.glassRimWidth
    rim.mask = mask
    layer.addSublayer(rim)
    glassRimLayer = rim
    setNeedsLayout()
  }

  private func removeGlassRim() {
    glassRimLayer?.removeFromSuperlayer()
    glassRimLayer = nil
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    if let titleBaselineFromCenter, let label = titleLabel, let font = label.font {
      label.frame.origin.y =
        bounds.midY + titleBaselineFromCenter - font.ascender - (label.bounds.height - font.lineHeight) / 2
    }
    if let rim = glassRimLayer, let mask = rim.mask as? CAShapeLayer {
      rim.frame = bounds
      mask.frame = bounds
      let inset = Self.glassRimWidth / 2
      mask.path = UIBezierPath(
        roundedRect: bounds.insetBy(dx: inset, dy: inset),
        cornerRadius: max(0, layer.cornerRadius - inset)
      ).cgPath
    }
  }

  override var isHighlighted: Bool {
    didSet { refreshPressedLook() }
  }

  // UIKit darkens a highlighted image that falls back to the normal state's; Apple's pressed
  // glyphs keep their colour, so the highlighted state carries the same image and size.
  override func setImage(_ image: UIImage?, for state: UIControl.State) {
    super.setImage(image, for: state)
    if state == .normal { super.setImage(image, for: .highlighted) }
  }

  override func setPreferredSymbolConfiguration(
    _ configuration: UIImage.SymbolConfiguration?, forImageIn state: UIControl.State
  ) {
    super.setPreferredSymbolConfiguration(configuration, forImageIn: state)
    if state == .normal { super.setPreferredSymbolConfiguration(configuration, forImageIn: .highlighted) }
  }

  private func refreshPressedLook() {
    let isPressed = isHighlighted || isLongPressed
    backgroundColor = isPressed ? (pressedBackground ?? normalBackground) : normalBackground
    // nil hands the glyph back to the button's tint.
    imageView?.tintColor = isPressed ? pressedTint : nil
  }

  override func point(inside point: CGPoint, with event: UIEvent?) -> Bool {
    let expanded = bounds.inset(
      by: UIEdgeInsets(
        top: -hitTestOutsets.top,
        left: -hitTestOutsets.left,
        bottom: -hitTestOutsets.bottom,
        right: -hitTestOutsets.right
      )
    )
    return expanded.contains(point)
  }
}

/// A diagonal-gradient (top-left → bottom-right) background, rounded to its
/// corner radius, with a soft drop shadow. Sits behind the transparent record
/// button so the button's icon/text render on top of it.
///
/// `.adaptive` is the idle dictation style — a dark-grey filled pill in light
/// mode, an outlined (transparent + light border) pill in dark mode. `.solid`
/// is a flat colour fill used for transient states (processing, errors).
private final class PillBackgroundView: UIView {
  enum Style {
    case adaptive            // grey fill (light) / outlined (dark) — "Tap to speak"
    case gradient([UIColor]) // brand blue gradient
    case solid(UIColor)      // flat colour — transient/issue states
  }

  private static let adaptiveFill = UIColor { traits in
    traits.userInterfaceStyle == .dark
      ? .clear
      : UIColor(red: 0.27, green: 0.27, blue: 0.29, alpha: 1.0)
  }

  private static let rimWidth: CGFloat = 1.5

  private let gradientLayer = CAGradientLayer()
  private let rimLayer = CAGradientLayer()    // glass edge highlight
  private let rimMask = CAShapeLayer()        // masks the rim to the border only
  private let highlightLayer = CALayer()      // white press overlay (lightens on touch)
  private var style: Style = .adaptive

  override init(frame: CGRect) {
    super.init(frame: frame)
    isUserInteractionEnabled = false
    layer.cornerCurve = .continuous

    // Base gradient fill (used by .gradient), behind everything.
    gradientLayer.startPoint = CGPoint(x: 0, y: 0)
    gradientLayer.endPoint = CGPoint(x: 1, y: 1)
    gradientLayer.cornerCurve = .continuous
    gradientLayer.masksToBounds = true
    layer.addSublayer(gradientLayer)

    // The "glass" is a luminous rim on the border — bright at the top edge,
    // fading down — rather than a sheen across the surface. A white vertical
    // gradient is masked to just the border stroke.
    rimLayer.colors = [
      UIColor(white: 1, alpha: 0.55).cgColor,
      UIColor(white: 1, alpha: 0.12).cgColor,
    ]
    rimLayer.startPoint = CGPoint(x: 0.5, y: 0)
    rimLayer.endPoint = CGPoint(x: 0.5, y: 1)
    rimMask.fillColor = UIColor.clear.cgColor
    rimMask.strokeColor = UIColor.black.cgColor
    rimMask.lineWidth = Self.rimWidth
    rimLayer.mask = rimMask
    layer.addSublayer(rimLayer)

    // White overlay on top of the fill (but behind the button's content, which
    // is a sibling view) — fades in on press so the button lights up.
    highlightLayer.backgroundColor = UIColor.white.cgColor
    highlightLayer.opacity = 0
    highlightLayer.masksToBounds = true
    layer.addSublayer(highlightLayer)

    // Drop shadow so the pill reads as a raised button.
    layer.shadowColor = UIColor.black.cgColor
    layer.shadowOpacity = 0.20
    layer.shadowRadius = 5
    layer.shadowOffset = CGSize(width: 0, height: 2)

    apply()
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    CATransaction.begin()
    CATransaction.setDisableActions(true)
    gradientLayer.frame = bounds
    gradientLayer.cornerRadius = layer.cornerRadius

    rimLayer.frame = bounds
    rimMask.frame = bounds
    let inset = Self.rimWidth / 2
    rimMask.path = UIBezierPath(
      roundedRect: bounds.insetBy(dx: inset, dy: inset),
      cornerRadius: max(0, layer.cornerRadius - inset)
    ).cgPath

    highlightLayer.frame = bounds
    highlightLayer.cornerRadius = layer.cornerRadius

    layer.shadowPath = UIBezierPath(roundedRect: bounds, cornerRadius: layer.cornerRadius).cgPath
    CATransaction.commit()
  }

  func setStyle(_ style: Style) {
    self.style = style
    apply()
  }

  // Pressed = lights up: white overlay fades in and the shadow softens.
  func setPressed(_ pressed: Bool) {
    CATransaction.begin()
    CATransaction.setAnimationDuration(0.09)
    highlightLayer.opacity = pressed ? 0.22 : 0
    layer.shadowOpacity = pressed ? 0.12 : 0.20
    CATransaction.commit()
  }

  private func apply() {
    switch style {
    case .adaptive:
      gradientLayer.isHidden = true
      backgroundColor = Self.adaptiveFill
    case .gradient(let colors):
      gradientLayer.isHidden = false
      gradientLayer.colors = colors.map { $0.cgColor }
      backgroundColor = .clear
    case .solid(let color):
      gradientLayer.isHidden = true
      backgroundColor = color
    }
  }
}

/// Three dots that bounce up and down in a staggered wave — the animated
/// "Processing" indicator, so the state reads as alive rather than stuck.
private final class ProcessingDotsView: UIView {
  private static let dotSize: CGFloat = 4.5
  private static let gap: CGFloat = 4
  static let preferredSize = CGSize(width: dotSize * 3 + gap * 2, height: 14)

  private let dots: [CALayer]

  override init(frame: CGRect) {
    dots = (0..<3).map { _ in
      let dot = CALayer()
      dot.backgroundColor = UIColor.white.cgColor
      dot.cornerRadius = ProcessingDotsView.dotSize / 2
      return dot
    }
    super.init(frame: frame)
    isUserInteractionEnabled = false
    dots.forEach { layer.addSublayer($0) }
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  override var intrinsicContentSize: CGSize { Self.preferredSize }

  override func layoutSubviews() {
    super.layoutSubviews()
    var x: CGFloat = 0
    for dot in dots {
      dot.frame = CGRect(
        x: x, y: bounds.midY - Self.dotSize / 2,
        width: Self.dotSize, height: Self.dotSize
      )
      x += Self.dotSize + Self.gap
    }
  }

  func startAnimating() {
    for (index, dot) in dots.enumerated() {
      dot.removeAllAnimations()
      let move = CABasicAnimation(keyPath: "transform.translation.y")
      move.fromValue = 1.5
      move.toValue = -2.5
      let fade = CABasicAnimation(keyPath: "opacity")
      fade.fromValue = 0.55
      fade.toValue = 1.0
      let group = CAAnimationGroup()
      group.animations = [move, fade]
      group.duration = 0.55
      group.autoreverses = true
      group.repeatCount = .infinity
      group.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
      group.beginTime = CACurrentMediaTime() + Double(index) * 0.15
      dot.add(group, forKey: "bounce")
    }
  }

  func stopAnimating() {
    dots.forEach { $0.removeAllAnimations() }
  }
}

/// Apple's iOS 26 key preview, measured on the iPhone 17 Pro: a head 12pt wider than the
/// key on each side with 12pt corners, its top 66pt above the key's, joined to the key by
/// an S-curve, and no shadow. Extensions can't draw above their view, so a top-row head
/// starts at the view's top instead. An edge key's head is flush with the key's outer side
/// and reaches 22pt (left edge) or 20pt (right edge) past its inner side, its letter centred
/// where a full-width head ending there would centre it (17 Pro and Pro Max).
private final class KeyPopupView: UIView {
  private static let headOutset: CGFloat = 12
  private static let leftEdgeReach: CGFloat = 22
  private static let rightEdgeReach: CGFloat = 20
  private static let headRise: CGFloat = 66
  private static let headHeight: CGFloat = 50
  private static let headRadius: CGFloat = 12
  private static let neckLength: CGFloat = 22
  private static let glyphBaseline: CGFloat = 47
  private static let glyphScale: CGFloat = 1.556

  private let fill = UIView()
  private let shapeMask = CAShapeLayer()
  private let label = UILabel()
  private weak var owner: UIView?
  private var pendingHide: DispatchWorkItem?

  override init(frame: CGRect) {
    super.init(frame: frame)
    isUserInteractionEnabled = false
    isHidden = true
    fill.backgroundColor = Palette.popupBackground
    shapeMask.fillColor = UIColor.black.cgColor
    fill.layer.mask = shapeMask
    addSubview(fill)
    label.textAlignment = .center
    label.textColor = Palette.keyText
    addSubview(label)
  }

  required init?(coder: NSCoder) {
    fatalError("init(coder:) has not been implemented")
  }

  /// The preview can use the keyboard's top padding, but follows the keys' side margins.
  func show(
    _ text: String,
    font: UIFont,
    keyFrame: CGRect,
    keyCornerRadius: CGFloat,
    container: UIView,
    owner: UIView
  ) {
    var (minX, maxX) = (keyFrame.minX - Self.headOutset, keyFrame.maxX + Self.headOutset)
    var glyphMidX = keyFrame.midX
    let margins = container.layoutMarginsGuide.layoutFrame
    if minX < margins.minX {
      (minX, maxX) = (keyFrame.minX, keyFrame.maxX + Self.leftEdgeReach)
      glyphMidX = maxX - keyFrame.width / 2 - Self.headOutset
    } else if maxX > margins.maxX {
      (minX, maxX) = (keyFrame.minX - Self.rightEdgeReach, keyFrame.maxX)
      glyphMidX = minX + keyFrame.width / 2 + Self.headOutset
    }
    let head = CGRect(
      x: minX,
      y: max(container.bounds.minY, keyFrame.minY - Self.headRise),
      width: maxX - minX,
      height: Self.headHeight
    )
    frame = head.union(keyFrame)
    let headRect = head.offsetBy(dx: -frame.minX, dy: -frame.minY)
    let keyRect = keyFrame.offsetBy(dx: -frame.minX, dy: -frame.minY)
    fill.frame = bounds
    shapeMask.frame = fill.bounds
    shapeMask.path = Self.balloon(head: headRect, key: keyRect, keyCornerRadius: keyCornerRadius).cgPath

    // The keycap's own face and weight, enlarged: Apple's preview letter matches its key's.
    label.font = font.withSize(font.pointSize * Self.glyphScale)
    label.text = text
    label.sizeToFit()
    label.frame.origin = CGPoint(
      x: glyphMidX - frame.minX - label.bounds.width / 2,
      y: headRect.minY + Self.glyphBaseline - label.font.ascender
        - (label.bounds.height - label.font.lineHeight) / 2
    )
    pendingHide?.cancel()
    pendingHide = nil
    self.owner = owner
    isHidden = false
  }

  /// Hides the preview, but only for the key that showed it when `owner` is given, so a
  /// rolled second key's preview survives the first key's release. `after` keeps it up a
  /// moment past the release, as Apple's does (~50ms, measured on iOS 26.5); a new
  /// `show` or an immediate `hide` cancels the wait.
  func hide(owner: UIView? = nil, after delay: TimeInterval = 0) {
    guard owner == nil || owner === self.owner else { return }
    pendingHide?.cancel()
    pendingHide = nil
    guard delay > 0 else {
      isHidden = true
      self.owner = nil
      return
    }
    let work = DispatchWorkItem { [weak self] in self?.hide(owner: owner) }
    pendingHide = work
    DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
  }

  private static func balloon(head: CGRect, key: CGRect, keyCornerRadius r: CGFloat) -> UIBezierPath {
    let neckEnd = min(head.maxY + neckLength, key.maxY - r)
    let neckMid = (head.maxY + neckEnd) / 2
    let path = UIBezierPath()
    path.move(to: CGPoint(x: head.minX, y: head.minY + headRadius))
    path.addArc(
      withCenter: CGPoint(x: head.minX + headRadius, y: head.minY + headRadius),
      radius: headRadius, startAngle: .pi, endAngle: 1.5 * .pi, clockwise: true
    )
    path.addArc(
      withCenter: CGPoint(x: head.maxX - headRadius, y: head.minY + headRadius),
      radius: headRadius, startAngle: 1.5 * .pi, endAngle: 0, clockwise: true
    )
    path.addLine(to: CGPoint(x: head.maxX, y: head.maxY))
    path.addCurve(
      to: CGPoint(x: key.maxX, y: neckEnd),
      controlPoint1: CGPoint(x: head.maxX, y: neckMid),
      controlPoint2: CGPoint(x: key.maxX, y: neckMid)
    )
    path.addArc(
      withCenter: CGPoint(x: key.maxX - r, y: key.maxY - r),
      radius: r, startAngle: 0, endAngle: 0.5 * .pi, clockwise: true
    )
    path.addArc(
      withCenter: CGPoint(x: key.minX + r, y: key.maxY - r),
      radius: r, startAngle: 0.5 * .pi, endAngle: .pi, clockwise: true
    )
    path.addLine(to: CGPoint(x: key.minX, y: neckEnd))
    path.addCurve(
      to: CGPoint(x: head.minX, y: head.maxY),
      controlPoint1: CGPoint(x: key.minX, y: neckMid),
      controlPoint2: CGPoint(x: head.minX, y: neckMid)
    )
    path.close()
    return path
  }
}

private struct DictationLinkView: View {
  let url: URL
  /// Receives the URL opener this Link calls, for a control that can't be a Link (a menu row).
  var onOpenURLAvailable: ((OpenURLAction) -> Void)? = nil
  @Environment(\.openURL) private var openURL

  var body: some View {
    Link(destination: url) {
      Color.clear
        .contentShape(Rectangle())
    }
    .onAppear { onOpenURLAvailable?(openURL) }
  }
}

final class KeyboardViewController: UIInputViewController, UIGestureRecognizerDelegate {
  private static func infoString(_ key: String) -> String? {
    guard let value = Bundle.main.object(forInfoDictionaryKey: key) as? String else { return nil }
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
  }

  private static var resolvedContainingAppBundleID: String {
    if let configured = infoString("OpenWhisprContainingAppBundleIdentifier") {
      return configured
    }
    let bundleID = Bundle.main.bundleIdentifier ?? "com.gizmolabs.openwhispr.keyboard"
    let suffix = ".keyboard"
    return bundleID.hasSuffix(suffix) ? String(bundleID.dropLast(suffix.count)) : bundleID
  }

  private static var appUrlScheme: String {
    infoString("OpenWhisprAppScheme") ?? "openwhispr"
  }

  private static var darwinStatusNotificationName: String {
    "\(resolvedContainingAppBundleID).keyboardStatusChanged"
  }
  private static var darwinTranscriptReadyNotificationName: String {
    "\(resolvedContainingAppBundleID).transcriptReady"
  }

  private enum KeyboardLayoutMode {
    case letters
    case numbers
    case symbols
  }

  private enum KeyRole {
    case character
    case utility
  }

  private enum CachedImages {
    static let shift = UIImage(systemName: "shift")?.withRenderingMode(.alwaysTemplate)
    static let shiftFill = UIImage(systemName: "shift.fill")?.withRenderingMode(.alwaysTemplate)
    static let capslockFill = UIImage(systemName: "capslock.fill")?.withRenderingMode(.alwaysTemplate)

    // Transparent image the size of the animated processing dots, so the button
    // reserves the right space while the real dots are overlaid on top.
    static let processingDotsSpacer = UIGraphicsImageRenderer(
      size: ProcessingDotsView.preferredSize
    ).image { _ in }

    // The full OpenWhispr logo mark: a ring enclosing three rounded bars
    // (short / tall / short), matching the app icon. Rendered as a template so
    // the button tint applies.
    static let brandLogoMark = makeBrandLogoMark()

    private static func makeBrandLogoMark() -> UIImage {
      let diameter: CGFloat = 24
      let ringWidth: CGFloat = 1.8
      let barWidth: CGFloat = 2.2
      let barSpacing: CGFloat = 2.6
      let barHeights: [CGFloat] = [7, 11, 7]

      let renderer = UIGraphicsImageRenderer(size: CGSize(width: diameter, height: diameter))
      let image = renderer.image { _ in
        UIColor.black.setStroke()
        UIColor.black.setFill()

        let ringRect = CGRect(
          x: ringWidth / 2,
          y: ringWidth / 2,
          width: diameter - ringWidth,
          height: diameter - ringWidth
        )
        let ring = UIBezierPath(ovalIn: ringRect)
        ring.lineWidth = ringWidth
        ring.stroke()

        let totalBarsWidth = barWidth * CGFloat(barHeights.count)
          + barSpacing * CGFloat(barHeights.count - 1)
        var x = (diameter - totalBarsWidth) / 2
        for height in barHeights {
          let rect = CGRect(x: x, y: (diameter - height) / 2, width: barWidth, height: height)
          UIBezierPath(roundedRect: rect, cornerRadius: barWidth / 2).fill()
          x += barWidth + barSpacing
        }
      }
      return image.withRenderingMode(.alwaysTemplate)
    }
  }

  private enum Metrics {
    // The toolbar: options and agent on one side, the pinned dictation pill on the other (mirrored in left-handed mode).
    static let dictationButtonSize: CGFloat = 40
    /// The pill as a mic button beside the suggestions: a 44pt target.
    static let compactPillWidth: CGFloat = 44
    /// How far the compact pill's touch target reaches below the 40pt strip, to make 44pt.
    static let compactPillTouchOutset: CGFloat = 4
    /// The suggestion row above the toolbar, in the "row" bar style.
    static let suggestionRowHeight: CGFloat = 36
    /// After the last key, suggestions for the next word stay this long before the strip
    /// returns to the dictation pill.
    static let suggestionRestDelay: TimeInterval = 3
    /// How long the host gets to report the text around a cursor that left the known text.
    static let trackpadSnapshotDelay: TimeInterval = 0.08
    /// How long after the last key a host's report of the text is taken as current.
    static let fieldReportSettleDelay: TimeInterval = 0.4
    /// How often the recording waveform takes one step, whichever recorder feeds it.
    static let voiceMeterInterval: TimeInterval = 0.12
    /// Where the pill's icon starts; the animated dots overlay the icon's place.
    static let pillLeadingInset: CGFloat = 16
    static let toolbarButtonSize: CGFloat = 36
    static let toolbarButtonInset: CGFloat = 8
    static let processingCancelSize: CGFloat = 30
    static let recordingWaveformBarCount = 28
    static let recordingWaveformHeight: CGFloat = 84
    static let recordingWaveformBarWidth: CGFloat = 3
    static let recordingWaveformBarSpacing: CGFloat = 4
    static let recordingActionButtonSize: CGFloat = 36
    /// The keyboard grows by this while the agent review card shows: at Apple's height its
    /// text gets about three lines in landscape.
    static let agentReviewExtraHeight: CGFloat = 40
  }

  private enum KeyboardSize {
    case compact, regular, large

    static func detect(width: CGFloat) -> KeyboardSize {
      guard width.isFinite, width > 0 else { return .regular }
      if width >= 410 { return .large }
      if width < 375 { return .compact }
      return .regular
    }
  }

  private struct KeyboardMetrics: Equatable {
    /// Some hosts draw glass above the keyboard. Reserve space inside the view in every host.
    let topPadding: CGFloat
    let stripGapBelow: CGFloat
    /// The toolbar's side inset, from the keyboard's edge: leading buttons and the trailing pill
    /// sit this far in, plus their own 8pt. The bar itself starts at sideMargin, so the strip reaches past it.
    var stripSideInset: CGFloat
    let sideMargin: CGFloat
    let keyGap: CGFloat
    let keyHeight: CGFloat
    let rowGap: CGFloat
    let bottomPadding: CGFloat
    let keyCornerRadius: CGFloat
    /// Shift, delete, and the #+= / 123 key on the symbol pages, in letter keys.
    var functionKeys: CGFloat = 1.35
    /// …plus this many key gaps (iPhone Duo: 1.3w + 0.3g).
    var functionGaps: CGFloat = 0
    /// 123/ABC and return: 2.5w + 1.5g in portrait, so they end under Z and start under M.
    var bottomKeys: CGFloat = 2.5
    var bottomGaps: CGFloat = 1.5
    /// Return, where it isn't as wide as that (iPhone Duo: 1.5w + 0.5g, so it starts under L).
    var returnKeys: CGFloat?
    var returnGaps: CGFloat?
    /// A dictation key, one letter wide, between space and return: Apple's mic key (iPhone Duo).
    var micKey = false
    /// The webSearch "." key, in letter keys.
    var searchShortcutKeys: CGFloat = 1
    /// Return beside it: 1.75w + 0.75g in portrait (63.33pt on the 17 Pro, 70pt on the Pro Max).
    var narrowReturnKeys: CGFloat = 1.75
    var narrowReturnGaps: CGFloat = 0.75
    var isLandscape = false
    /// Portrait phone keyboards grow slightly while browsing emoji to fit four rows; landscape
    /// and wide/tablet layouts already have room or shouldn't take more of the screen.
    var addsEmojiPortraitExtraHeight = true
    var keycaps = Keycaps.portrait

    var keyboardHeight: CGFloat {
      topPadding + Metrics.dictationButtonSize + stripGapBelow + 4 * keyHeight + 3 * rowGap + bottomPadding
    }

    // Keys: Apple's iOS 26 keyboard, measured on the iOS 26.5 simulator at 3x: 17 Pro
    // (402pt) and 17 Pro Max (440pt). Margins and gaps stay put; keys grow with width.
    // In portrait the toolbar has one row gap above and below it.
    static let regular = KeyboardMetrics(
      topPadding: 11, stripGapBelow: 11, stripSideInset: 3,
      sideMargin: 6.5, keyGap: 6, keyHeight: 43, rowGap: 11, bottomPadding: 3,
      keyCornerRadius: 8
    )
    // 17 Pro Max: rows sit 2pt higher than on the 17 Pro's 3pt padding.
    static let large = KeyboardMetrics(
      topPadding: 11, stripGapBelow: 11, stripSideInset: 4,
      sideMargin: 6.5, keyGap: 6, keyHeight: 45, rowGap: 11, bottomPadding: 5,
      keyCornerRadius: 8
    )
    // Home-button phones (needsInputModeSwitchKey, no system bar): iPhone SE (3rd gen),
    // 375pt at 2x. Same margins; shorter keys, wider row gaps.
    static let homeButton = KeyboardMetrics(
      topPadding: 12, stripGapBelow: 12, stripSideInset: 3,
      sideMargin: 6.5, keyGap: 6, keyHeight: 42, rowGap: 12, bottomPadding: 4,
      keyCornerRadius: 8
    )
    // Under 375pt without a globe key: Display Zoom on Face ID phones (320pt), which
    // can't be measured here. Apple's margins, shorter keys.
    static let compact = KeyboardMetrics(
      topPadding: 10, stripGapBelow: 10, stripSideInset: 3,
      sideMargin: 6.5, keyGap: 6, keyHeight: 39, rowGap: 10, bottomPadding: 3,
      keyCornerRadius: 7
    )
    // 17 Pro landscape: 123 and return span two keys (Q–W, O–P); key corners as in
    // portrait. No glass is drawn above the view here; the pill sits 5pt from the top and
    // from row 1, so the keys keep Apple's landscape height.
    static let landscape = KeyboardMetrics(
      topPadding: 5, stripGapBelow: 5, stripSideInset: 4,
      sideMargin: 4, keyGap: 6, keyHeight: 27.33, rowGap: 8, bottomPadding: 4,
      keyCornerRadius: 8, functionKeys: 1.33, bottomKeys: 2, bottomGaps: 1,
      searchShortcutKeys: 0.785, narrowReturnKeys: 1.435, narrowReturnGaps: 0,
      isLandscape: true, addsEmojiPortraitExtraHeight: false, keycaps: .landscape
    )

    // iPad, docked across the screen: Apple's iPad keyboard isn't modelled, so the phone
    // layout keeps the 309pt height and the gap above the strip it had before this rebuild.
    static let tablet = KeyboardMetrics(
      topPadding: 7, stripGapBelow: 11, stripSideInset: 4,
      sideMargin: 6.5, keyGap: 6, keyHeight: 53, rowGap: 11, bottomPadding: 6,
      keyCornerRadius: 8, addsEmojiPortraitExtraHeight: false
    )

    // iPhone Duo, both screens: Apple's keyboard measured on the iOS 27.3 simulator at 3x
    // (outer screen 466 × 678pt, inner 669 × 951pt). iOS insets the keyboard view from the
    // screen's sides (7pt in portrait, 75pt in landscape) and bottom (32pt and 16pt), so
    // the keys start 18.5pt (within 0.5px of Apple's 18.67pt at 3x) and 82pt from the screen's
    // edge and end 39pt and 20pt above its bottom. Gaps are 6 × 11pt in portrait and 7 × 9pt in
    // landscape. There is no system bar under the keys: 123, the globe and emoji are a letter
    // key each, under Q, W and E.
    static func duo(_ posture: DuoPosture) -> KeyboardMetrics {
      let keyHeight: CGFloat
      switch posture {
      case .closedPortrait: keyHeight = 45
      case .openPortrait: keyHeight = 48.83
      case .closedLandscape: keyHeight = 33.25
      case .openLandscape: keyHeight = 42.75
      }
      let landscape = posture == .closedLandscape || posture == .openLandscape
      return KeyboardMetrics(
        topPadding: landscape ? 5 : 7, stripGapBelow: landscape ? 5 : 7, stripSideInset: 4,
        sideMargin: landscape ? 7 : 11.5, keyGap: landscape ? 7 : 6, keyHeight: keyHeight,
        rowGap: landscape ? 9 : 11, bottomPadding: landscape ? 4 : 7,
        keyCornerRadius: 8, functionKeys: 1.3, functionGaps: 0.3, bottomKeys: 2, bottomGaps: 1,
        returnKeys: 1.5, returnGaps: 0.5, micKey: true, narrowReturnKeys: 1.5, narrowReturnGaps: 0.5,
        isLandscape: landscape, addsEmojiPortraitExtraHeight: posture == .closedPortrait
      )
    }

    static func current(for inputs: LayoutInputs) -> KeyboardMetrics {
      if let posture = inputs.duo { return .duo(posture) }
      if inputs.tablet { return .tablet }
      if inputs.landscape { return .landscape }
      let size = KeyboardSize.detect(width: inputs.width)
      if inputs.homeButton, size != .large { return .homeButton }
      switch size {
      case .compact: return .compact
      case .regular: return .regular
      case .large: return .large
      }
    }
  }

  /// The bottom row Apple shows for a keyboard type: the field keys between space and
  /// return, and how wide they are.
  private struct BottomRowLayout: Equatable {
    enum ShortcutWidth {
      case shared  // URL: the keys share the space bar's span
      case half    // email, twitter: half a 123 key each
      case letter  // webSearch: one letter key
    }

    var shortcuts: [String] = []
    var shortcutWidth = ShortcutWidth.half
    var showsSpace = true
    var showsReturn = true
    var narrowReturn = false
    /// Apple draws email's and web search's "." 4pt higher than a typed period (17 Pro).
    var raisesPeriod = false

    /// `letters`: the page showing. Twitter's @ and # replace return on letters only; its
    /// 123 and #+= pages have Apple's usual space and return (iOS 26.5).
    static func forKeyboardType(_ type: UIKeyboardType?, letters: Bool) -> BottomRowLayout {
      switch type {
      case .twitter? where !letters: return BottomRowLayout()
      case .URL?: return BottomRowLayout(shortcuts: [".", "/", ".com"], shortcutWidth: .shared, showsSpace: false)
      case .emailAddress?: return BottomRowLayout(shortcuts: ["@", "."], raisesPeriod: true)
      case .webSearch?:
        return BottomRowLayout(shortcuts: ["."], shortcutWidth: .letter, narrowReturn: true, raisesPeriod: true)
      case .twitter?: return BottomRowLayout(shortcuts: ["@", "#"], showsReturn: false)
      default: return BottomRowLayout()
      }
    }
  }

  /// Width constraints refreshBottomRow switches between, rebuilt with the keys.
  private struct BottomRowConstraints {
    var halfWidth: [NSLayoutConstraint] = []
    var letterWidth: [NSLayoutConstraint] = []
    var sharedWidth: [NSLayoutConstraint] = []
    var returnWidth: NSLayoutConstraint?
    var narrowReturnWidth: NSLayoutConstraint?
  }

  /// Apple's iOS 26 return key per returnKeyType: a glyph, and blue for the actions.
  private struct ReturnKeyStyle: Equatable {
    let symbolName: String
    let accessibilityLabel: String
    let isProminent: Bool
    /// From UIKit's centring to Apple's position (17 Pro): its return glyphs sit 1.83pt above
    /// the key's centre, ✓ 1.5pt, ↵ 0.5pt above and the phone 6.33pt below.
    var glyphOffsetY: CGFloat = -1.83

    static func forReturnKeyType(_ type: UIReturnKeyType?) -> ReturnKeyStyle {
      switch type ?? .default {
      case .go: return ReturnKeyStyle(symbolName: "arrow.right", accessibilityLabel: "Go", isProminent: true)
      case .join: return ReturnKeyStyle(symbolName: "arrow.right", accessibilityLabel: "Join", isProminent: true)
      case .route: return ReturnKeyStyle(symbolName: "arrow.right", accessibilityLabel: "Route", isProminent: true)
      case .search, .google, .yahoo:
        return ReturnKeyStyle(symbolName: "magnifyingglass", accessibilityLabel: "Search", isProminent: true)
      case .send: return ReturnKeyStyle(symbolName: "arrow.up", accessibilityLabel: "Send", isProminent: true)
      case .done:
        return ReturnKeyStyle(symbolName: "checkmark", accessibilityLabel: "Done", isProminent: true, glyphOffsetY: -1.5)
      case .emergencyCall:
        return ReturnKeyStyle(
          symbolName: "phone", accessibilityLabel: "Emergency call", isProminent: true, glyphOffsetY: 6.33
        )
      case .next: return ReturnKeyStyle(symbolName: "chevron.right", accessibilityLabel: "Next", isProminent: false)
      case .continue:
        return ReturnKeyStyle(symbolName: "chevron.right", accessibilityLabel: "Continue", isProminent: false)
      default:
        return ReturnKeyStyle(
          symbolName: "return.left", accessibilityLabel: "Return", isProminent: false, glyphOffsetY: -0.5
        )
      }
    }
  }

  private struct ReturnKeyState: Equatable {
    let style: ReturnKeyStyle
    /// Greyed while the field is empty and asks for that (enablesReturnKeyAutomatically).
    let isDisabled: Bool
  }

  /// Which of iPhone Duo's screens the keyboard is on, and which way up.
  private enum DuoPosture: Equatable {
    case closedPortrait, closedLandscape, openPortrait, openLandscape
  }

  /// What the key metrics and the built keys depend on.
  private struct LayoutInputs: Equatable {
    var width: CGFloat
    var landscape: Bool
    /// needsInputModeSwitchKey: the globe key shows, on Home-button iPhones and iPhone Duo.
    var homeButton: Bool
    var tablet: Bool
    var duo: DuoPosture?

    /// Equal but for a sub-point width change, which is only pixel rounding.
    func matches(_ other: LayoutInputs) -> Bool {
      var widthAligned = other
      widthAligned.width = width
      return abs(width - other.width) <= 1 && widthAligned == self
    }
  }

  // Replaced in viewDidLoad, once the view knows its width.
  private var metrics: KeyboardMetrics = .regular

  private let rootStack = UIStackView()
  // The toolbar: options and agent on the left with a right-pinned dictation pill (mirrored in left-handed mode).
  // The strip guide is the pill-high strip at the top of the band, where the buttons centre.
  private let topBar = ToolbarView()
  private let stripGuide = UILayoutGuide()
  private var stripTopConstraint: NSLayoutConstraint?
  private var stripLeadingConstraint: NSLayoutConstraint?
  private var stripTrailingConstraint: NSLayoutConstraint?
  private let recordButton = UIButton(type: .system)
  private let recordButtonBackground = PillBackgroundView()
  private let processingDots = ProcessingDotsView()
  // Sits on the inboard side of the processing pill ("Transcribing"/"Cleaning up"/"Writing"
  // or held dictation) to abandon it. Hidden in every other state and while compacted.
  private let processingCancelButton = UIButton(type: .system)
  private var wantsProcessingCancel = false
  private let optionsButton = KeyButton(type: .system)
  private let optionsIndicatorDot: UIView = {
    let dot = UIView()
    dot.translatesAutoresizingMaskIntoConstraints = false
    dot.backgroundColor = Palette.accent
    dot.layer.cornerRadius = 3.5
    dot.isUserInteractionEnabled = false
    dot.isHidden = true
    return dot
  }()
  // SwiftUI's opener, handed over by the dictation Link: the only way an extension opens its app.
  private var openURLAction: OpenURLAction?
  private let keyboardRowsStack = KeyboardRowsStack()
  private let lettersRowsStack = UIStackView()
  private let numbersRowsStack = UIStackView()
  private let symbolsRowsStack = UIStackView()
  private let keyPopup = KeyPopupView()
  // One letter key's width, (row width − 9 gaps) / 10. Every key width is a multiple of
  // it, so the layout follows the screen width without any width constants.
  private let keyWidthGuide = UILayoutGuide()
  private var keyWidthGuideConstraint: NSLayoutConstraint?
  // A letter key's width where a row has more than ten keys (German: eleven). Function
  // and bottom-row keys keep the ten-key widths above, as Apple's German keyboard does.
  private let letterWidthGuide = UILayoutGuide()
  private var letterWidthGuideConstraint: NSLayoutConstraint?
  /// The typing language, layout and the rest, from the App Group.
  private var typingSettings = TypingSettings(defaults: nil)
  private var letterRows: [[Character]] {
    typingSettings.swissFrenchKeys
      ? KeyRows.swissFrenchLetters(layout: typingSettings.layout)
      : KeyRows.letters(language: typingSettings.language, layout: typingSettings.layout)
  }
  /// Keys in the widest letter row: ten (Spanish's ñ and AZERTY's m make the home row ten
  /// too), or eleven with the German umlaut keys.
  private var letterColumns: Int { letterRows.map(\.count).max() ?? 10 }

  // Typing help: the lexicon, corrector and session for the typing language. Nil until the
  // first key needs it, and for good without Full Access or when the lexicon is missing;
  // the keyboard then types plainly, as it always did.
  private var typingEngine: TypingEngine?
  private var typingDocument: UUID?
  private var typingContextAfter: String?
  private var learnedWordsClearSeen: String?
  private var didLoadTypingEngine = false
  /// Where the lexicons are, when not in the extension's bundle (tests, the harness).
  static var typingResourcesOverride: URL?
  /// Lets each test keyboard use its own preferences and device languages.
  var typingPreferencesOverride: (defaults: UserDefaults, preferredLanguages: [String], region: String?)?
  private let suggestionBar = SuggestionBarView()
  // Chinese: the pinyin lexicon, decoder and session, in place of the typing engine, and the
  // candidates they offer, shown over the suggestion bar.
  private var pinyinEngine: PinyinEngine?
  private var didLoadPinyinEngine = false
  private var pinyinDocument: UUID?
  private var pinyinContextAfter: String?
  private let candidateBar = PinyinCandidateBarView()
  private var shownPinyinCandidates: [PinyinCandidate] = []
  private var isSuggestionBarShown = false
  private var suggestionRefreshScheduled = false
  private var lastKeystrokeAt: CFTimeInterval = 0
  private var suggestionRestTimer: Timer?
  private var fieldSyncTimer: Timer?
  /// The pill shows a resting state ("Tap to speak", or "Insert dictation" for a take waiting
  /// for its place), not a take in progress, so suggestions may take its place while typing.
  private var isPillIdle = false
  private var pillTitle = ""
  private var pillCompactWidthConstraint: NSLayoutConstraint?
  private var pillMinWidthConstraint: NSLayoutConstraint?
  private var toolbarHorizontalConstraints: [NSLayoutConstraint] = []
  private var recordClearanceWithAgentConstraint: NSLayoutConstraint?
  private var recordClearanceWithoutAgentConstraint: NSLayoutConstraint?
  private var suggestionToolbarWithAgentConstraint: NSLayoutConstraint?
  private var suggestionToolbarWithoutAgentConstraint: NSLayoutConstraint?
  private var suggestionStripConstraints: [NSLayoutConstraint] = []
  private var suggestionRowConstraints: [NSLayoutConstraint] = []
  private var globeButton: KeyButton?
  private var emojiButton: KeyButton?
  /// Apple's mic key, where the metrics have one: it does what the dictation pill does.
  private var micButton: KeyButton?
  private var letterButtonsByCode: [UInt16: KeyButton] = [:]
  private var hitTargets: HitTargetModel?
  private var swipeDecoder: SwipeDecoder?
  private let swipeRecognizer = SwipeTypingRecognizer()
  private let swipeTrail = SwipeTrailLayer()
  // Space-bar trackpad.
  private var trackpadGesture = TrackpadGesture()
  private var trackpadCursor: TrackpadCursorModel?
  private var trackpadLeftKnownText = false
  private var trackpadLeftKnownTextAt: CFTimeInterval = 0
  private var trackpadHoldTimer: Timer?
  // Long-press accents.
  private let accentPopup = AccentPopupView()
  private weak var accentKey: KeyButton?
  /// Letter keys with a finger still on them, in the order they went down (`commitHeldLetters`).
  private var heldLetters: [(key: KeyButton, committed: Bool, isInside: Bool, point: CGPoint?)] = []
  /// Key feedback; tests swap in a counter, since a simulator has nothing to feel.
  var keyFeedback: KeyFeedbackGenerating = SystemKeyFeedback()
  private let numberPadStack = UIStackView()
  private var isNumberPadShown = false
  private weak var bottomRow: UIStackView?
  // Emoji: loaded the first time the panel opens or a word asks for its emoji.
  private var emojiCatalog: EmojiCatalog?
  private var didLoadEmojiCatalog = false
  private var emojiPreferences: EmojiPreferences?
  private var emojiPanel: EmojiPanelView?
  private var emojiPanelConstraints: [NSLayoutConstraint] = []
  private var isEmojiPanelShown = false
  private var isEmojiSearching = false
  private var emojiKeyConstraints: (withEmoji: [NSLayoutConstraint], withoutEmoji: [NSLayoutConstraint]) = ([], [])

  private let recordingCanvas = UIView()
  /// Held while the recording canvas shows, so the screen doesn't lock mid-dictation.
  private let screenAwake = ScreenAwakeLock()
  // Shown whenever hasFullAccess is false, in place of the keys AND the
  // dictation strip — the amber pill and this panel are never on screen
  // together. Built lazily: the healthy path never needs it and the
  // extension's memory budget is tight.
  private let fullAccessPanel = UIView()
  private let fullAccessPanelTitleLabel = UILabel()
  private let fullAccessPanelBodyLabel = UILabel()
  private let fullAccessPanelCloseButton = UIButton(type: .system)
  private var fullAccessPanelGlobeButton: KeyButton?
  private var didSetupFullAccessPanel = false
  private var isFullAccessPanelShown: Bool {
    // A UIView accepts interaction by default, even before the panel is installed.
    didSetupFullAccessPanel && fullAccessPanel.isUserInteractionEnabled
  }
  // Controller-lifetime on purpose: a fresh keyboard session shows the panel
  // again, and the App Group is unavailable for persistence.
  private var didDismissFullAccessPanel = false
  private let recordingCaptionLabel = UILabel()
  // Top-of-canvas header, shown only for agent recordings ("Tell {name} What to
  // Write"); hidden for normal dictation, which has no title.
  private let recordingHeaderLabel = UILabel()
  private let recordingWaveformStack = UIStackView()
  private let recordingConfirmButton = UIButton(type: .system)
  private let recordingCancelButton = UIButton(type: .system)

  private let agentButton = KeyButton(type: .system)

  private let agentReviewCanvas = UIView()
  private let agentReviewHeaderLabel = UILabel()
  private let agentReviewTextView = UITextView()
  // The card's main action, top right: Insert for a draft, Copy for an answer.
  private let agentReviewInsertButton = UIButton(type: .system)
  // Insert for an answer, bottom right: an answer is for the user to read, so inserting it comes second.
  private let agentReviewAnswerInsertButton = UIButton(type: .system)
  private let agentReviewDismissButton = UIButton(type: .system)
  private let agentReviewRegenerateButton = UIButton(type: .system)
  private let agentReviewFollowUpButton = UIButton(type: .system)
  private let agentReviewPagerPrevButton = UIButton(type: .system)
  private let agentReviewPagerNextButton = UIButton(type: .system)
  private let agentReviewPagerLabel = UILabel()
  private let agentReviewActionStack = UIStackView()
  // "Open OpenWhispr" wake-links overlaying the regenerate/follow-up buttons,
  // enabled only when the app's heartbeat is stale (both actions need it alive).
  private var agentReviewRegenerateWakeLink: UIHostingController<DictationLinkView>?
  private var agentReviewFollowUpWakeLink: UIHostingController<DictationLinkView>?

  private var recordingWaveformBars: [UIView] = []
  private var characterButtons: [KeyButton] = []
  private var shiftButton: KeyButton?
  private var modeButton: KeyButton?
  private var spaceButton: KeyButton?
  private var returnButton: KeyButton?
  // The bottom row's field-specific keys (URL ". / .com", email "@ .", …) and the width
  // constraints refreshBottomRow switches between.
  private var shortcutButtons: [KeyButton] = []
  private var bottomRowConstraints = BottomRowConstraints()
  private var appliedBottomRowLayout: BottomRowLayout?
  /// What the return key last drew, so a keystroke that doesn't change it skips the redraw.
  private var appliedReturnKeyState: ReturnKeyState?
  /// The field the keyboard last typed into, and the last one seen reporting text.
  private var typedDocument: UUID?
  private var reportingDocument: UUID?
  private var dictationLinkHosting: UIHostingController<DictationLinkView>?
  private var dictationWakeURL: URL?
  // Detected once at setup (the host is fixed for the extension's lifetime).
  // Avoids calling the heavy private-API host detection on every button refresh.
  private var hostIsOwnApp = false
  private var directDictationOverride: DirectDictationControlling?
  // Records and transcribes in the keyboard when the app isn't running (iOS 26+). Never
  // instantiates DirectDictationRuntime.shared while Full Access is off, so a pre-Full-Access
  // load cannot freeze the runtime with a nil App Group container.
  private var directDictation: DirectDictationControlling? {
    get {
      guard hasFullAccess else { return nil }
      if let override = directDictationOverride { return override }
      if #available(iOS 26.0, *) { return DirectDictationRuntime.shared }
      return nil
    }
    set { directDictationOverride = newValue }
  }
  /// Already-loaded direct dictation runtime (or test fake). Cleanup and status checks use this
  /// so they never force-initialize `DirectDictationRuntime.shared`.
  private var loadedDirectDictation: DirectDictationControlling? {
    if let override = directDictationOverride { return override }
    if #available(iOS 26.0, *) { return DirectDictationRuntime.sharedIfLoaded }
    return nil
  }
  private var didRequestCancelForCurrentSession = false

  private var layoutMode: KeyboardLayoutMode = .letters
  /// Something was typed on the 123/#+= pages since leaving letters; space then returns to
  /// letters, as on Apple's keyboard (a bare space keeps the page).
  private var typedOnSymbolPage = false
  private var isShiftEnabled = true
  private var isCapsLocked = false
  /// The last shift tap that could start a double tap (CACurrentMediaTime, as lastKeystrokeAt).
  private var lastShiftTapAt: CFTimeInterval?

  private var deleteRepeatTimer: Timer?
  private var deleteRepeatCount = 0
  private var lastDeleteRepeatInterval: TimeInterval?
  private var isDeleteLongPressActive = false
  private weak var activeDeleteLongPressButton: KeyButton?
  /// Timestamp when the keyboard itself deleted the buffer to empty, distinguishing a lagging
  /// empty-field report after delete-to-empty from an explicit host clear (e.g. chat Send).
  private var lastDeletedToEmptyAt: CFTimeInterval = 0
  private var issueResetTimer: Timer?
  private var recordingPollTimer: Timer?
  private var waitForTranscriptTimer: Timer?
  private var isObservingHandoffNotifications = false
  private var didBuildKeyboard = false
  private var lastMetricsWidth: CGFloat = 0
  private var appliedLayoutInputs: LayoutInputs?
  private var keysBuiltWithGlobe = false
  private var rootHeightConstraint: NSLayoutConstraint?
  private var keyboardHeightConstraint: NSLayoutConstraint?
  private var isRemoteRecordingActive = false
  private var isDarwinStartPending = false
  private var darwinStartPendingTicks = 0
  private var darwinStartActiveTicks = 0
  private var didRequestStopForCurrentSession = false
  // The job the user cancelled from the processing pill. A transcript that
  // still lands for it (the app finished before observing the cancel) is
  // discarded by job id instead of being inserted into the field.
  private var cancelledProcessingJobId: String?
  private var voiceMeterHistory: [CGFloat] = []
  private var smoothedVoiceLevel: CGFloat = 0
  private var pendingDirectLevel: Float = 0
  private var lastDirectLevelUpdate: TimeInterval = 0

  // Agent flow state. isAgentGenerating gates the "Writing" pill + result poll so
  // it can't collide with a normal-dictation transcription. The Link overlay
  // drives the not-ready handoff exactly like the record button's.
  private var agentLinkHosting: UIHostingController<DictationLinkView>?
  // The current recording is an agent instruction (spoken → generated), so its
  // canvas header and post-stop state differ from normal dictation. Set when the
  // agent button starts recording in place; cleared on reset/exit.
  private var isAgentRecordingActive = false
  // The recording-canvas header shown for the current agent recording. Compose
  // uses "Tell {name} What to Write"; a follow-up overrides it with "Describe
  // your changes". nil ⇒ the compose default (resolved when the canvas shows).
  private var agentRecordingHeaderText: String?
  // Example instruction shown under the waveform (in place of "Listening")
  // while an agent recording is live. One random pick per recording, stashed at
  // record-start so canvas re-shows don't reshuffle it.
  // Selection-flavored hints stay in the shared pool even when nothing is
  // highlighted — they're the only discoverability that highlighted text can
  // be operated on.
  private static let agentComposeHints = [
    "Translate the highlighted text to Spanish",
    "Write a formal apology for being late",
    "Turn the highlighted text into a bullet list",
    "Ask for a deadline extension",
    "Write a birthday message for my coworker, Jessica",
  ]
  private static let agentFollowUpHints = [
    "Make it more casual",
    "Add a sign-off",
    "Make it shorter",
  ]
  private var agentRecordingHint: String?
  // The keyboard is running a voice assistant request itself (DirectDictation's assistant): it
  // records the instruction, asks the server and shows the card, with the app not running. Set
  // from the tap until the card, a failure or a cancel.
  private var isDirectAssistantTurn = false
  // refreshRecordButton clears the recording header and hint; a direct request keeps its own.
  private var directAssistantCaption: String?
  private var directAssistantHint: String?
  // What refreshAgentButton last drew: the wand's tap starts a request of the keyboard's own.
  private var agentDrawnDirect = false

  // An example to say, unless the app's own walkthrough is telling the user what to say.
  private func agentHint(from hints: [String]) -> String? {
    KeyboardHandoffProvider.shared.agentHintsHidden() ? nil : hints.randomElement()
  }
  private var isAgentGenerating = false
  private var waitForAgentResultTimer: Timer?
  private var agentReviewNoteResetTimer: Timer?
  private var isAgentReviewShown = false
  // Pager state, local to the shown card: every generated version and the one
  // currently displayed. Switching pages only updates the text view (no App
  // Group writes); insert uses agentReviewVersions[agentReviewActiveIndex].
  private var agentReviewVersions: [String] = []
  // Which versions answer a question the user asked for themselves, in step with the versions.
  // A version past its end is a draft.
  private var agentReviewAnswers: [Bool] = []
  private var isActiveAgentVersionAnswer: Bool {
    agentReviewAnswers.indices.contains(agentReviewActiveIndex) && agentReviewAnswers[agentReviewActiveIndex]
  }
  private var agentReviewActiveIndex = 0
  // The session the shown reply belongs to, so follow-up/regenerate thread onto
  // it. Empty when no card is shown.
  private var agentReviewSessionId = ""
  private var isDirectReview = false
  private var lastReviewOwnerCheck: TimeInterval = 0
  // A card action (regenerate or follow-up) is generating with the previous
  // versions retained underneath: an error/app-death/cancel restores the card
  // (existing versions stay insertable) instead of dropping to idle, per the plan.
  // The keyboard keeps the card's extra height until the action ends, so it doesn't
  // shrink and grow again under the host app.
  private var isAgentActionInFlight = false {
    didSet { if isViewLoaded { view.setNeedsLayout() } }
  }
  // Set while a regenerate is generating: the session/recording-job is unchanged
  // so the pre-action result is still readable. Any result adopted (poll OR the
  // Darwin agent_ready path) must be newer than this action timestamp. nil for
  // the initial compose and follow-up (a fresh recording job supersedes instead).
  private var agentActionMinUpdatedAtMs: Int64?
  // Rejection memory for agent generations the user cancelled or that timed out
  // in the keyboard while the app kept streaming. The app can race past its own
  // cancel checkpoint and write agent_ready + a result seconds later (or on the
  // next keyboard open, ≤10 min); every adoption point (poll, Darwin agent_ready,
  // resume-on-reopen) drops a result matching one of these so a cancelled/timed-
  // out card can't pop up unprompted. Mirrors `cancelledProcessingJobId`.
  //   compose/follow-up: the recording jobId the result carries.
  //   regenerate: the action's atMs (its result's jobId is "<atMs>-<uuid>").
  private var rejectedAgentJobIds: Set<String> = []
  private var rejectedAgentActionAtMs: Set<Int64> = []

  /// The keyboard's own window before the view is laid out. UIScreen.main only when there is
  /// none yet: on iPhone Duo and in other resizable scenes it may not be the screen in use.
  private var containerBounds: CGRect {
    if let window = view.window, window.bounds.width > 0 { return window.bounds }
    return UIScreen.main.bounds
  }

  private var layoutWidth: CGFloat {
    view.bounds.width > 0 ? view.bounds.width : containerBounds.width
  }

  private var isLandscapeLayout: Bool {
    switch traitCollection.verticalSizeClass {
    case .compact: return true
    case .regular: return false
    default: return containerBounds.width > containerBounds.height
    }
  }

  /// iPad docked, or iPhone Duo's inner display (a phone idiom with iPad's regular × regular
  /// size classes). Landscape on a Pro Max is regular wide but compact high, so it stays a phone.
  private var isTabletLayout: Bool {
    if traitCollection.userInterfaceIdiom == .pad { return true }
    return traitCollection.horizontalSizeClass == .regular
      && traitCollection.verticalSizeClass == .regular
  }

  /// iPhone Duo is the one phone that needs the globe key and is larger than a Home-button
  /// phone: wider than any other iPhone in portrait (the Pro Max is 440pt), taller than any in
  /// landscape, and regular × regular when open.
  private func duoPosture(width: CGFloat) -> DuoPosture? {
    guard traitCollection.userInterfaceIdiom == .phone, needsInputModeSwitchKey else { return nil }
    if traitCollection.horizontalSizeClass == .regular, traitCollection.verticalSizeClass == .regular {
      guard width >= 600 else { return nil }
      return width >= 760 ? .openLandscape : .openPortrait
    }
    guard min(screenBounds.width, screenBounds.height) > 440 else { return nil }
    if isLandscapeLayout { return .closedLandscape }
    return width >= 400 ? .closedPortrait : nil
  }

  /// The screen the keyboard is on; its own window is only as large as the keyboard. On
  /// iPhone Duo that is the screen in use, which UIScreen.main may not be.
  private var screenBounds: CGRect {
    view.window?.windowScene?.screen.bounds ?? UIScreen.main.bounds
  }

  private func layoutInputs(width: CGFloat) -> LayoutInputs {
    let duo = duoPosture(width: width)
    return LayoutInputs(
      width: width,
      landscape: isLandscapeLayout,
      homeButton: needsInputModeSwitchKey,
      // A floating iPad keyboard is phone-sized and takes the phone layout.
      tablet: duo == nil && isTabletLayout && width >= 600,
      duo: duo
    )
  }

  override func viewDidLoad() {
    super.viewDidLoad()
    KeyboardLog.ui.info("Keyboard loaded. hasFullAccess=\(self.hasFullAccess, privacy: .public)")
    KeyboardLog.echo("Keyboard loaded. hasFullAccess=\(self.hasFullAccess)")
    // A fold, unfold, or rotation can deliver the size-class flip after the bounds change without
    // triggering another layout pass; request layout so refreshMetricsIfNeeded() re-evaluates.
    registerForTraitChanges([UITraitHorizontalSizeClass.self, UITraitVerticalSizeClass.self]) {
      (self: Self, _) in
      self.view.setNeedsLayout()
    }
    metrics = KeyboardMetrics.current(for: layoutInputs(width: layoutWidth))
    typingSettings = loadTypingSettings()
    setupLayout()
    applyKeyboardHeight()
    refreshRecordButton()
    buildKeyboardIfNeeded()
  }

  override func viewDidLayoutSubviews() {
    super.viewDidLayoutSubviews()
    refreshMetricsIfNeeded()
    applyKeyboardHeight()
    if topBar.touchOutsetTarget != nil { refreshPillTouchReservation() }
  }

  private var geometrySize: CGSize = .zero

  /// Read the key frames when input needs them. The host's layout callback can run
  /// before the nested stacks have applied a new height.
  private func engineForCurrentLayout() -> TypingEngine? {
    guard let engine = typingEngine else { return nil }
    let size = keyboardRowsStack.bounds.size
    guard size != geometrySize, let geometry = laidOutKeyGeometry() else { return engine }
    geometrySize = size
    engine.corrector.geometry = geometry
    engine.session.clearTapPoints()
    for index in heldLetters.indices { heldLetters[index].point = nil }
    hitTargets = HitTargetModel(lexicon: engine.lexicon, geometry: geometry)
    let decoder = SwipeDecoder(lexicon: engine.lexicon, geometry: geometry)
    decoder.setLearnedWords(engine.learnedWords.words)
    decoder.setContactWords(engine.systemWords.words.values)
    swipeDecoder = decoder
    return engine
  }

  private func applyKeyboardHeight() {
    // The keys keep their height at the bottom; the taller overlay above them takes the extra.
    let cardExtra: CGFloat = (isAgentReviewShown || isAgentActionInFlight) ? Metrics.agentReviewExtraHeight : 0
    let keyboardHeight = contentHeight + max(cardExtra, emojiExtraHeight)

    if let keyboardHeightConstraint {
      keyboardHeightConstraint.constant = keyboardHeight
    } else {
      let constraint = view.heightAnchor.constraint(equalToConstant: keyboardHeight)
      constraint.priority = UILayoutPriority(999)
      constraint.isActive = true
      keyboardHeightConstraint = constraint
    }
    preferredContentSize = CGSize(width: view.bounds.width, height: keyboardHeight)
  }

  /// The resting pill hands the dictation to the app (it reads "Tap to speak" either way).
  private var pillOpensApp = false

  /// Routing state last drawn onto the pill and agent button (meeting lease, warm in-place
  /// session, direct-capture eligibility, and document ID). The poll redraws them when state
  /// drifts while the keyboard stays open, skipping mid-press ticks so UIKit's touch-down target
  /// is never swapped out under a held finger.
  private var micDrawnForMeeting = false
  private var micDrawnInPlace = false
  private var micDrawnDirect = false
  private var micDrawnHadDocumentID = false
  private var agentDrawnForMeeting = false
  private var agentDrawnInPlace = false
  private var agentDrawnHadDocumentID = false
  private var isRecordButtonPressed = false
  private var isAgentButtonPressed = false
  private var lastDirectEligibilityCheck: TimeInterval = 0
  private static let directEligibilityPollInterval: TimeInterval = 1.0

  // Between viewWillAppear and viewWillDisappear: the only time the field may be read from a
  // deferred block.
  private var isKeyboardOnScreen = false
  /// True only between viewWillDisappear and the next viewDidAppear, so off-screen direct
  /// failures avoid invisible animations without affecting off-window touch tests.
  private var didDisappear = false

  // A field's keys (number pad, return key, URL row) follow it here and in viewDidAppear,
  // never later from textWillChange: iOS can tear down the old field's document interface
  // in between, and reading its traits then crashes the keyboard.
  override func textDidChange(_ textInput: UITextInput?) {
    super.textDidChange(textInput)
    noteFieldReport()
    syncTypingSessionWithField()
    syncPinyinSessionWithField()
    syncShiftWithContextIfNeeded()
    refreshFieldAwareKeys()
    if isKeyboardOnScreen, Self.directOwner === self { loadedDirectDictation?.fieldChanged() }
    if isKeyboardOnScreen, hasFullAccess, Self.directOwner === self, currentDocumentID != nil {
      if !micDrawnHadDocumentID, isRecordButtonAtRest {
        refreshRecordButton()
      } else if !agentDrawnHadDocumentID, !agentButton.isHidden, !isDirectTakeActive {
        refreshAgentButton()
      }
    }
    if hasFullAccess {
      _ = consumePendingTranscriptIfAvailable(trigger: "textDidChange")
    }
  }

  // The field's text and traits may not be known at viewDidLoad, and iOS needn't send
  // textDidChange when the keyboard opens: shift and the return key follow the field here.
  override func viewWillAppear(_ animated: Bool) {
    super.viewWillAppear(animated)
    isKeyboardOnScreen = true
    didDisappear = false
    reloadTypingSettings()
    noteFieldReport()
    syncTypingSessionWithField()
    syncPinyinSessionWithField()
    syncShiftWithContextIfNeeded()
    refreshFieldAwareKeys()
    if hasFullAccess, !isDirectTakeActive {
      // Spin up WebKit and any on-device model during the keyboard's slide-in animation rather
      // than waiting for viewDidAppear, so an immediate first tap finds capture ready.
      directDictation?.warmUp()
      directDictation?.attach(to: view)
    }
  }

  override func viewDidAppear(_ animated: Bool) {
    super.viewDidAppear(animated)
    // iOS holds back touches near the screen's edges while it checks for a system gesture:
    // on an iPhone they reached the keys about 80 ms late (measured by Hex, whose keyboard has
    // the same fix), so q, a, p, l, shift, delete and space lagged and could land after the
    // next key. Apple's own keyboard has no such delay.
    Self.stopDelayingTouches(view.window?.gestureRecognizers)
    preloadTypingEngine()
    // The field's traits can arrive after viewWillAppear with no textDidChange to announce
    // them (an empty number field): the pad, the bottom row and the return key follow here.
    refreshFieldAwareKeys()
    // Without Full Access every write below is a no-op and every resume gate
    // reads a dead App Group. Today this method reaches refreshRecordButton()
    // anyway, but only because four separate resume gates each happen to fail
    // closed — an explicit guard means a future early return can't silently
    // reintroduce a dead-but-healthy-looking keyboard.
    guard hasFullAccess else {
      refreshRecordButton()
      return
    }
    KeyboardHandoffProvider.shared.markShown()
    KeyboardHandoffProvider.shared.storeHostReturnInfo(from: self)
    attachDirectDictation()
    // On every way out of here (the review card returns early), and last, so a resumed or
    // finished direct take isn't repainted by the handoff paths below.
    defer { directDictation?.keyboardDidAppear() }
    refreshOptionsButton()
    refreshAgentButton()
    // The review card owns the screen until the user acts on it; don't let a
    // stale recording flag or resume path tear it down on reappear. Re-gate its
    // controls so the regenerate/follow-up wake-links reflect current app
    // liveness after time away.
    if isAgentReviewShown {
      refreshAgentReviewControls()
      startHandoffObservers()
      startRecordingPoll()
      return
    }
    let consumedPendingTranscript = consumePendingTranscriptIfAvailable(trigger: "viewDidAppear")
    isRemoteRecordingActive = KeyboardHandoffProvider.shared.isRecordingActive()
    if isRemoteRecordingActive {
      // Recover the agent flag if the keyboard was rebuilt mid-recording, so the
      // canvas header/accent and the post-stop generating path are correct.
      isAgentRecordingActive = KeyboardHandoffProvider.shared.hasAgentJobForCurrentRecording()
      enterRecordingMode()
    } else if !consumedPendingTranscript && !resumeFreshHandoffState() {
      // Launch can reset shared status before the app starts regenerating.
      if isAgentGenerating, agentActionMinUpdatedAtMs != nil {
        enterAgentGenerating()
      } else {
        refreshRecordButton()
      }
    }
    logRecordMarker("viewDidAppear", extra: "consumedPending=\(consumedPendingTranscript)")
    startHandoffObservers()
    startRecordingPoll()
  }

  override func didReceiveMemoryWarning() {
    super.didReceiveMemoryWarning()
    loadedDirectDictation?.releaseLocalModelWhenIdle()
    swipeDecoder?.releaseIndex()
  }

  override func viewWillDisappear(_ animated: Bool) {
    super.viewWillDisappear(animated)
    isKeyboardOnScreen = false
    didDisappear = true
    isRecordButtonPressed = false
    isAgentButtonPressed = false
    logRecordMarker("viewWillDisappear")
    resetKeyInteractionState()
    hideEmojiPanel()
    directKeyboardWillDisappear()
    // The process owns direct drafts. Never show a controller's cached text on reappearance.
    if isDirectReview { hideAgentReviewCard() }
    // The letters of a reading left unfinished stay in the field as they are.
    cancelPinyinComposition()
    suggestionRestTimer?.invalidate()
    suggestionRestTimer = nil
    fieldSyncTimer?.invalidate()
    fieldSyncTimer = nil
    issueResetTimer?.invalidate()
    // Read as "an issue owns the pill" (isRecordButtonAtRest); the invalidated timer will never
    // reset the pill, and the review card's early return in viewDidAppear skips the refresh that
    // would otherwise clear it.
    issueResetTimer = nil
    waitForTranscriptTimer?.invalidate()
    // Read as "a transcript is still on its way" (isRecordButtonAtRest, the Darwin status
    // handler), so a reused controller must not keep a dead one. viewDidAppear starts a new
    // wait when the app is still transcribing.
    waitForTranscriptTimer = nil
    waitForAgentResultTimer?.invalidate()
    // A card that outlives the keyboard being hidden (an answer just copied, to paste elsewhere)
    // comes back with its capsule, not the note whose timer stops here.
    clearAgentReviewNote()
    stopRecordingPoll()
    stopHandoffObservers()
    // Recording goes on without the keyboard on screen; the screen may sleep again then.
    screenAwake.set(held: false)
  }

  deinit {
    stopDeleteRepeating()
    stopTrackpadHoldTimer()
    suggestionRestTimer?.invalidate()
    fieldSyncTimer?.invalidate()
    issueResetTimer?.invalidate()
    waitForTranscriptTimer?.invalidate()
    waitForAgentResultTimer?.invalidate()
    agentReviewNoteResetTimer?.invalidate()
    stopRecordingPoll()
    stopHandoffObservers()
  }

  @objc private func handleCharacterKeyTapped(_ sender: KeyButton, forEvent event: UIEvent? = nil) {
    guard !trackpadGesture.isTracking else { return }
    guard let index = heldLetters.firstIndex(where: { $0.key === sender }) else {
      // Typed with no touch going down first (VoiceOver): the feedback comes now.
      // A physical touch whose touch-down was suppressed (trackpad, page flip) must not fire on lift.
      guard event?.allTouches?.isEmpty != false else { return }
      typeCharacterKey(sender, playsFeedback: true, tapPoint: nil)
      return
    }
    let committed = heldLetters[index].committed
    let point = heldLetters[index].point
    heldLetters.remove(at: index)
    // It went in when the next key went down.
    if committed { return }
    typeCharacterKey(sender, playsFeedback: false, tapPoint: point)
  }

  /// `playsFeedback`: false when the click and haptic came as the key was touched.
  private func typeCharacterKey(_ sender: KeyButton, playsFeedback: Bool, tapPoint: CGPoint? = nil) {
    guard let output = sender.output else { return }
    if playsFeedback { playKeyClick() }

    let insertion = layoutMode == .letters && isShiftEnabled ? output.uppercased() : output
    // Chinese quotation marks come from the pinyin path, which knows which side is open.
    let text = pinyin != nil
      ? insertion : smartQuoteSubstitution(for: insertion) ?? insertion
    typeText(text, at: layoutMode == .letters ? tapPoint : nil)
    if layoutMode != .letters {
      // Apple's apostrophe returns to letters at once ("rock 'n' roll", "'90s").
      if output == "'" { returnToLetters() } else { typedOnSymbolPage = true }
    }

    // Shift ends after one letter unless the field capitalizes the next one too (all
    // characters). Decided from the field, not the text before the cursor: iOS doesn't
    // report the keyboard's own inserts back in time, and some hosts never report text.
    if layoutMode == .letters && !isCapsLocked {
      let shiftStaysOn = fieldCapitalization == .allCharacters && pinyin == nil
      if shiftStaysOn != isShiftEnabled {
        isShiftEnabled = shiftStaysOn
        refreshShiftState()
      }
    }
    refreshAfterEdit()
  }

  @objc private func handleCharacterKeyDown(_ sender: KeyButton, forEvent event: UIEvent? = nil) {
    guard !trackpadGesture.isTracking else { return }
    let previousMode = layoutMode
    commitPendingRollover()
    // Committing a pending space or apostrophe on 123/#+= can return to letters and hide `sender`.
    guard layoutMode == previousMode else { return }
    let point = layoutMode == .letters
      ? event?.touches(for: sender)?.first?.location(in: keyboardRowsStack)
      : nil
    heldLetters.append((key: sender, committed: false, isInside: true, point: point))
    // As on Apple's keyboard, the click and haptic come as a key is touched, so they keep an
    // even beat however the fingers overlap. Typing it later plays nothing more.
    playKeyClick()
    guard let text = sender.title(for: .normal) else { return }
    keyPopup.show(
      text,
      font: sender.titleLabel?.font ?? metrics.keycaps.uppercase,
      keyFrame: sender.convert(sender.bounds, to: rootStack),
      keyCornerRadius: metrics.keyCornerRadius,
      container: rootStack,
      owner: sender
    )
  }

  @objc private func handleCharacterKeyDragExit(_ sender: KeyButton) {
    for index in heldLetters.indices where heldLetters[index].key === sender {
      heldLetters[index].isInside = false
    }
    keyPopup.hide(owner: sender, after: 0.05)
  }

  @objc private func handleCharacterKeyDragEnter(_ sender: KeyButton) {
    for index in heldLetters.indices where heldLetters[index].key === sender {
      heldLetters[index].isInside = true
    }
  }

  @objc private func handleCharacterKeyReleased(_ sender: KeyButton) {
    heldLetters.removeAll { $0.key === sender }
    keyPopup.hide(owner: sender, after: 0.05)
  }

  /// Another key went down while the space bar was still held (not yet trackpad mode): type
  /// the space now so fast two-thumb typing keeps press order.
  private func commitPendingSpace() {
    let output = trackpadGesture.commitPendingSpace()
    if output != .none {
      stopTrackpadHoldTimer()
      applyTrackpad(output)
    }
  }

  /// Flushes any pending space tap and held letters in press order before the next key acts.
  private func commitPendingRollover() {
    commitPendingSpace()
    commitHeldLetters()
  }

  /// Another key went down: every letter still held types now, in the order they went down,
  /// as on Apple's keyboard. Fast typing then keeps the order the keys were pressed in,
  /// whatever order the fingers lift; a letter's own lift later adds nothing. A letter
  /// showing its accent row or dragged outside its key is left alone.
  private func commitHeldLetters() {
    for index in heldLetters.indices
    where !heldLetters[index].committed && heldLetters[index].isInside && heldLetters[index].key !== accentKey {
      heldLetters[index].committed = true
      typeCharacterKey(heldLetters[index].key, playsFeedback: false, tapPoint: heldLetters[index].point)
    }
  }

  /// Return and shortcut keys whose touch-down already played the feedback.
  private var keysPlayedOnTouch = Set<ObjectIdentifier>()
  /// Backspace keys whose touch-down already deleted once, so lifting doesn't delete again.
  private var backspacesDeletedOnDown = Set<ObjectIdentifier>()
  /// Shift keys whose touch-down already toggled shift, so lifting doesn't toggle again.
  private var shiftsHandledOnDown = Set<ObjectIdentifier>()
  /// Layout mode active when `modeButton` (`123`/`ABC`) went down, preventing double-flips when
  /// a pending Space or apostrophe already returned to letters before `modeButton` lifts.
  private var modeButtonDownMode: KeyboardLayoutMode?
  /// Layout mode active when row-3 `pageKey` (`#+=`/`123`) went down.
  private var pageButtonDownMode: KeyboardLayoutMode?
  /// Return key was transiently disabled on touch-down (e.g. lagging host `hasText`); if it
  /// enables before touch-up, lifting should still submit instead of being dropped.
  private var returnDisabledOnDown = false

  private func clearTouchTrackingState() {
    heldLetters.removeAll()
    keysPlayedOnTouch.removeAll()
    backspacesDeletedOnDown.removeAll()
    shiftsHandledOnDown.removeAll()
    modeButtonDownMode = nil
    pageButtonDownMode = nil
    returnDisabledOnDown = false
  }

  /// A key other than a letter or delete went down (return, a shortcut).
  @objc private func handleOtherKeyDown(_ sender: KeyButton) {
    guard !trackpadGesture.isTracking else { return }
    commitPendingRollover()
    // A greyed return key does nothing, as on Apple's keyboard. Checked after rollover so a
    // single held character into Return enables the key in time on empty auto-enabled fields.
    if sender === returnButton && isReturnKeyDisabled {
      returnDisabledOnDown = true
      return
    }
    if sender === returnButton { returnDisabledOnDown = false }
    keysPlayedOnTouch.insert(ObjectIdentifier(sender))
    playKeyClick()
  }

  @objc private func handleOtherKeyReleased(_ sender: KeyButton) {
    keysPlayedOnTouch.remove(ObjectIdentifier(sender))
    if sender === returnButton { returnDisabledOnDown = false }
  }

  private func performSingleBackspace() {
    playKeyClick()
    deleteBackwardOnce()
    // "Hello. W" ⌫ starts a sentence again.
    syncShiftWithContextIfNeeded()
    refreshAfterEdit()
  }

  @objc private func handleBackspaceDown(_ sender: KeyButton) {
    guard !trackpadGesture.isTracking else { return }
    commitPendingRollover()
    backspacesDeletedOnDown.insert(ObjectIdentifier(sender))
    performSingleBackspace()
  }

  @objc private func handleBackspaceReleased(_ sender: KeyButton) {
    backspacesDeletedOnDown.remove(ObjectIdentifier(sender))
  }

  private func performShiftTap() {
    playKeyClick()
    let tap = ShiftKeyTap.after(
      isEnabled: isShiftEnabled, isCapsLocked: isCapsLocked, at: CACurrentMediaTime(),
      previousTap: lastShiftTapAt, lastKeystroke: lastKeystrokeAt
    )
    isShiftEnabled = tap.isEnabled
    isCapsLocked = tap.isCapsLocked
    lastShiftTapAt = tap.tapTime
    refreshShiftState()
  }

  @objc private func handleShiftDown(_ sender: KeyButton) {
    guard !trackpadGesture.isTracking else { return }
    commitPendingRollover()
    shiftsHandledOnDown.insert(ObjectIdentifier(sender))
    performShiftTap()
  }

  @objc private func handleShiftReleased(_ sender: KeyButton) {
    shiftsHandledOnDown.remove(ObjectIdentifier(sender))
  }

  @objc private func handleShiftTapped(_ sender: KeyButton? = nil, forEvent event: UIEvent? = nil) {
    let handledOnDown = sender.map { shiftsHandledOnDown.remove(ObjectIdentifier($0)) != nil } ?? false
    guard !trackpadGesture.isTracking, !handledOnDown else { return }
    guard event?.allTouches?.isEmpty != false else { return }
    commitPendingRollover()
    performShiftTap()
  }

  /// A key typed without stamping lastKeystrokeAt (the emoji search field, the double-space
  /// period): the next shift tap is a single tap, not the second of a pair.
  private func endShiftDoubleTap() {
    lastShiftTapAt = nil
  }

  @objc private func handleBackspaceTapped(_ sender: KeyButton? = nil, forEvent event: UIEvent? = nil) {
    let deletedOnDown = sender.map { backspacesDeletedOnDown.remove(ObjectIdentifier($0)) != nil } ?? false
    guard !trackpadGesture.isTracking, !deletedOnDown else { return }
    guard event?.allTouches?.isEmpty != false else { return }
    commitPendingRollover()
    performSingleBackspace()
  }

  @objc private func handleBackspaceLongPress(_ gesture: UILongPressGestureRecognizer) {
    switch gesture.state {
    case .began:
      guard !trackpadGesture.isTracking else { return }
      isDeleteLongPressActive = true
      if let button = gesture.view as? KeyButton {
        backspacesDeletedOnDown.remove(ObjectIdentifier(button))
        button.isLongPressed = true
        activeDeleteLongPressButton = button
      }
      startDeleteRepeating()
    case .ended, .cancelled, .failed:
      if let button = gesture.view as? KeyButton {
        backspacesDeletedOnDown.remove(ObjectIdentifier(button))
        button.isLongPressed = false
      }
      guard isDeleteLongPressActive else { return }
      isDeleteLongPressActive = false
      activeDeleteLongPressButton = nil
      stopDeleteRepeating()
      syncShiftWithContextIfNeeded()
      refreshAfterEdit()
    default:
      break
    }
  }

  @objc private func handleModeKeyDown(_ sender: KeyButton) {
    guard !trackpadGesture.isTracking else { return }
    let previousMode = layoutMode
    commitPendingRollover()
    // If committing a pending Space or apostrophe already returned from 123/#+= to letters,
    // leave `modeButtonDownMode` nil so lifting this finger doesn't flip back to 123.
    modeButtonDownMode = layoutMode == previousMode ? previousMode : nil
  }

  @objc private func handleModeKeyReleased(_ sender: KeyButton) {
    modeButtonDownMode = nil
  }

  /// Bottom row 123/ABC: letters ⇄ numbers.
  @objc private func handleModeKeyTapped(_ sender: KeyButton? = nil, forEvent event: UIEvent? = nil) {
    let downMode = modeButtonDownMode
    modeButtonDownMode = nil
    guard !trackpadGesture.isTracking else { return }
    if let downMode {
      guard layoutMode == downMode else { return }
    } else {
      guard event?.allTouches?.isEmpty != false else { return }
    }
    let previousMode = layoutMode
    commitPendingRollover()
    guard layoutMode == previousMode else { return }
    playKeyClick()
    layoutMode = layoutMode == .letters ? .numbers : .letters
    typedOnSymbolPage = false
    isCapsLocked = false
    isShiftEnabled = layoutMode == .letters ? shouldAutoCapitalize() : false
    refreshVisibleKeyboardMode()
    refreshShiftState()
  }

  @objc private func handlePageKeyDown(_ sender: KeyButton) {
    guard !trackpadGesture.isTracking else { return }
    let previousMode = layoutMode
    commitPendingRollover()
    pageButtonDownMode = layoutMode == previousMode ? previousMode : nil
  }

  @objc private func handlePageKeyReleased(_ sender: KeyButton) {
    pageButtonDownMode = nil
  }

  /// Row 3 #+= / 123: numbers ⇄ symbols.
  @objc private func handlePageKeyTapped(_ sender: KeyButton? = nil, forEvent event: UIEvent? = nil) {
    let downMode = pageButtonDownMode
    pageButtonDownMode = nil
    guard !trackpadGesture.isTracking else { return }
    if let downMode {
      guard layoutMode == downMode else { return }
    } else {
      guard event?.allTouches?.isEmpty != false else { return }
    }
    let previousMode = layoutMode
    commitPendingRollover()
    guard layoutMode == previousMode, layoutMode == .numbers || layoutMode == .symbols else { return }
    playKeyClick()
    layoutMode = layoutMode == .numbers ? .symbols : .numbers
    refreshVisibleKeyboardMode()
  }

  /// `playsFeedback`: false for a space typed by a touch, which played it as it began.
  @objc private func handleSpaceTapped(playsFeedback: Bool = true) {
    if playsFeedback { playKeyClick() }
    if !applyDoubleSpacePeriod() {
      typeText(" ")
    }
    if layoutMode != .letters && typedOnSymbolPage { returnToLetters() }
    syncShiftWithContextIfNeeded()
    refreshAfterEdit()
  }

  /// Leaves the 123/#+= pages for letters, with shift following the text (after "e.g. " too).
  private func returnToLetters() {
    layoutMode = .letters
    typedOnSymbolPage = false
    isCapsLocked = false
    isShiftEnabled = shouldAutoCapitalize()
    refreshVisibleKeyboardMode()
    refreshShiftState()
  }

  @objc private func handleShortcutTapped(_ sender: KeyButton, forEvent event: UIEvent? = nil) {
    let playedOnDown = keysPlayedOnTouch.remove(ObjectIdentifier(sender)) != nil
    guard !trackpadGesture.isTracking, let output = sender.output else { return }
    if !playedOnDown {
      guard event?.allTouches?.isEmpty != false else { return }
      playKeyClick()
    }
    if output == ".", let session = pinyin {
      // Dedicated URL/search "." shortcut stays ASCII rather than converting to Chinese "。".
      commitPinyinComposition()
      textDocumentProxy.insertText(".")
      typedDocument = currentDocumentID
      session.noteInserted(".")
    } else {
      typeText(output)
    }
    syncShiftWithContextIfNeeded()
    refreshAfterEdit()
  }

  @objc private func handleNextKeyboardTapped() {
    guard !trackpadGesture.isTracking else { return }
    playKeyClick()
    advanceToNextInputMode()
  }

  @objc private func handleInputModeListButton(_ sender: UIButton, forEvent event: UIEvent) {
    guard !trackpadGesture.isTracking else { return }
    handleInputModeList(from: sender, with: event)
  }

  private func applyDoubleSpacePeriod() -> Bool {
    guard !isEmojiSearching else { return false }
    // Chinese ends a sentence with its own full stop, from the punctuation keys.
    guard pinyin == nil else { return false }
    // Space over a selection replaces it with a space, never ". ".
    guard (textDocumentProxy.selectedText ?? "").isEmpty else { return false }
    let context = currentContextBeforeCursor ?? ""
    guard context.last == " ",
      let priorIndex = context.index(context.endIndex, offsetBy: -2, limitedBy: context.startIndex)
    else { return false }
    let prior = context[priorIndex]
    guard prior.isLetter || prior.isNumber else { return false }

    endShiftDoubleTap()
    textDocumentProxy.deleteBackward()
    insertUntracked(". ")
    typing?.noteDeletedBackward()
    typing?.noteInserted(". ")
    return true
  }

  private func smartQuoteSubstitution(for character: String) -> String? {
    guard character == "\"" || character == "'", usesSmartQuotes else { return nil }
    let context = currentContextBeforeCursor ?? ""
    let opening = shouldUseOpeningQuote(context: context)
    if character == "\"" {
      return opening ? "\u{201C}" : "\u{201D}"
    }
    return opening ? "\u{2018}" : "\u{2019}"
  }

  /// The field's smart-quotes setting; by default off where a curly quote breaks the text
  /// (addresses, URLs, passwords), as UIKit's default depends on the keyboard type.
  private var usesSmartQuotes: Bool {
    switch textDocumentProxy.smartQuotesType ?? .default {
    case .no: return false
    case .yes: return true
    default: break
    }
    if textDocumentProxy.isSecureTextEntry == true { return false }
    switch textDocumentProxy.keyboardType ?? .default {
    case .URL, .emailAddress: return false
    default: return true
    }
  }

  private func shouldUseOpeningQuote(context: String) -> Bool {
    guard let last = context.last else { return true }
    if last.isWhitespace { return true }
    if last == "(" || last == "[" || last == "{" { return true }
    return false
  }

  @objc private func handleReturnTapped(_ sender: KeyButton? = nil, forEvent event: UIEvent? = nil) {
    let playedOnDown = sender.map { keysPlayedOnTouch.remove(ObjectIdentifier($0)) != nil } ?? false
    let wasDisabledOnDown = returnDisabledOnDown
    returnDisabledOnDown = false
    guard !trackpadGesture.isTracking else { return }
    // Greyed: Apple's does nothing. Asked fresh, as hasText may have changed since the redraw.
    guard !isReturnKeyDisabled else { return }
    if !playedOnDown {
      // Allow touch-free (VoiceOver) taps and physical taps whose host `hasText` caught up after
      // rollover while Return was transiently disabled; reject touches suppressed by trackpad.
      guard wasDisabledOnDown || event?.allTouches?.isEmpty != false else { return }
      playKeyClick()
    }
    typeText("\n")
    syncShiftWithContextIfNeeded()
    refreshAfterEdit()
  }

  private func setupLayout() {
    // (Nearly) transparent so the system keyboard backdrop shows through, letting the
    // keyboard blend seamlessly with the system chrome above and below (the
    // candidate area and the globe/dictation safe-area bar) instead of sitting
    // on a mismatched grey panel. Keys keep their own backgrounds.
    // iOS sends a keyboard extension no touches where its pixels are fully transparent, so
    // a clear view drops every tap in the gaps and padding that KeyboardRowsStack routes.
    // 0.1% black is invisible (no pixel value changes) and keeps those taps.
    view.backgroundColor = UIColor(white: 0, alpha: 0.001)

    // The toolbar, then the gap to row 1, then the rows.
    rootStack.axis = .vertical
    rootStack.spacing = metrics.stripGapBelow
    // The padding is a layout margin, not an offset from the edges, so the stack
    // spans the whole keyboard and touches in the padding can reach the rows.
    rootStack.isLayoutMarginsRelativeArrangement = true
    rootStack.insetsLayoutMarginsFromSafeArea = false
    rootStack.translatesAutoresizingMaskIntoConstraints = false
    view.addSubview(rootStack)

    // iOS first lays a third-party keyboard out at its own default height (444pt on a
    // 17 Pro) for a frame or two before adopting ours. The content keeps its own height
    // on the bottom edge, so keys never stretch; only the top constraint yields.
    rootHeightConstraint = rootStack.heightAnchor.constraint(equalToConstant: contentHeight)
    rootHeightConstraint?.priority = UILayoutPriority(999)
    let rootTopConstraint = rootStack.topAnchor.constraint(equalTo: view.topAnchor)
    rootTopConstraint.priority = .defaultHigh

    NSLayoutConstraint.activate([
      rootStack.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      rootStack.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      rootStack.bottomAnchor.constraint(equalTo: view.bottomAnchor),
      rootTopConstraint,
      // A view shorter than the keyboard squeezes the rows (their heights yield) rather
      // than pushing the toolbar off the top, where it can't be tapped.
      rootStack.topAnchor.constraint(greaterThanOrEqualTo: view.topAnchor),
      rootHeightConstraint,
    ].compactMap { $0 })
    setupTopBar()
    setupKeyboardArea()
    setupRecordingCanvas()
    setupAgentReviewCanvas()
  }

  private func setupRecordingCanvas() {
    // Transparent like the root view, so the recording overlay sits directly on
    // the system keyboard backdrop (the keys are faded out while it's shown). It
    // still intercepts touches, so the hidden keys can't be tapped.
    recordingCanvas.backgroundColor = .clear
    recordingCanvas.translatesAutoresizingMaskIntoConstraints = false
    recordingCanvas.alpha = 0
    recordingCanvas.isUserInteractionEnabled = false
    view.addSubview(recordingCanvas)

    configureIconButton(
      recordingCancelButton,
      systemImage: "xmark",
      accessibilityLabel: "Cancel recording",
      action: #selector(handleCancelRecordingTapped)
    )
    recordingCanvas.addSubview(recordingCancelButton)

    configureIconButton(
      recordingConfirmButton,
      systemImage: "checkmark",
      accessibilityLabel: "Confirm and transcribe",
      action: #selector(handleStopRecordingTapped)
    )
    recordingCanvas.addSubview(recordingConfirmButton)

    recordingWaveformStack.axis = .horizontal
    recordingWaveformStack.spacing = Metrics.recordingWaveformBarSpacing
    recordingWaveformStack.alignment = .center
    recordingWaveformStack.translatesAutoresizingMaskIntoConstraints = false
    recordingCanvas.addSubview(recordingWaveformStack)

    for _ in 0..<Metrics.recordingWaveformBarCount {
      let bar = UIView()
      bar.translatesAutoresizingMaskIntoConstraints = false
      bar.backgroundColor = Palette.accent
      bar.layer.cornerRadius = 1.5
      bar.alpha = 0.5
      bar.widthAnchor.constraint(equalToConstant: Metrics.recordingWaveformBarWidth).isActive = true
      bar.heightAnchor.constraint(equalToConstant: Metrics.recordingWaveformHeight).isActive = true
      bar.transform = CGAffineTransform(scaleX: 1, y: 0.08)
      recordingWaveformBars.append(bar)
      recordingWaveformStack.addArrangedSubview(bar)
    }

    recordingCaptionLabel.translatesAutoresizingMaskIntoConstraints = false
    recordingCaptionLabel.text = "Listening"
    recordingCaptionLabel.font = UIFont.systemFont(ofSize: 13, weight: .medium)
    recordingCaptionLabel.textColor = Palette.keyText.withAlphaComponent(0.55)
    recordingCaptionLabel.textAlignment = .center
    recordingCanvas.addSubview(recordingCaptionLabel)

    recordingHeaderLabel.translatesAutoresizingMaskIntoConstraints = false
    recordingHeaderLabel.font = UIFont.systemFont(ofSize: 15, weight: .semibold)
    recordingHeaderLabel.textColor = Palette.keyText
    recordingHeaderLabel.textAlignment = .center
    recordingHeaderLabel.adjustsFontSizeToFitWidth = true
    recordingHeaderLabel.minimumScaleFactor = 0.8
    recordingHeaderLabel.isHidden = true
    recordingCanvas.addSubview(recordingHeaderLabel)

    NSLayoutConstraint.activate([
      recordingCanvas.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      recordingCanvas.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      recordingCanvas.topAnchor.constraint(equalTo: view.topAnchor),
      recordingCanvas.bottomAnchor.constraint(equalTo: view.bottomAnchor),

      recordingCancelButton.leadingAnchor.constraint(equalTo: recordingCanvas.leadingAnchor, constant: 16),
      recordingCancelButton.topAnchor.constraint(equalTo: recordingCanvas.topAnchor, constant: 12),
      recordingCancelButton.widthAnchor.constraint(equalToConstant: Metrics.recordingActionButtonSize),
      recordingCancelButton.heightAnchor.constraint(equalToConstant: Metrics.recordingActionButtonSize),

      recordingConfirmButton.trailingAnchor.constraint(equalTo: recordingCanvas.trailingAnchor, constant: -16),
      recordingConfirmButton.topAnchor.constraint(equalTo: recordingCanvas.topAnchor, constant: 12),
      recordingConfirmButton.widthAnchor.constraint(equalToConstant: Metrics.recordingActionButtonSize),
      recordingConfirmButton.heightAnchor.constraint(equalToConstant: Metrics.recordingActionButtonSize),

      recordingHeaderLabel.centerYAnchor.constraint(equalTo: recordingCancelButton.centerYAnchor),
      recordingHeaderLabel.leadingAnchor.constraint(equalTo: recordingCancelButton.trailingAnchor, constant: 8),
      recordingHeaderLabel.trailingAnchor.constraint(equalTo: recordingConfirmButton.leadingAnchor, constant: -8),

      recordingWaveformStack.centerXAnchor.constraint(equalTo: recordingCanvas.centerXAnchor),
      recordingWaveformStack.centerYAnchor.constraint(equalTo: recordingCanvas.centerYAnchor, constant: -6),

      recordingCaptionLabel.centerXAnchor.constraint(equalTo: recordingCanvas.centerXAnchor),
      recordingCaptionLabel.topAnchor.constraint(equalTo: recordingWaveformStack.bottomAnchor, constant: 14),
    ])
  }

  /// The agent review overlay: an alpha-swapped card (like recordingCanvas) at
  /// the existing keyboard height. Its top row mirrors the recording canvas (✕
  /// dismiss / ✓ insert in the corners, Copy in place of ✓ for an answer) with the
  /// "Ask for changes" follow-up capsule centred between them; a scrollable read-only
  /// text view of the generated text; a bottom bar with ↻ regenerate leading, the 1/N
  /// pager centred and, for an answer, Insert trailing. The header label is hidden by default and only surfaces to flash a
  /// transient note (see flashAgentReviewNote), swapping out with the capsule.
  private func setupAgentReviewCanvas() {
    agentReviewCanvas.backgroundColor = .clear
    agentReviewCanvas.translatesAutoresizingMaskIntoConstraints = false
    agentReviewCanvas.alpha = 0
    agentReviewCanvas.isUserInteractionEnabled = false
    view.addSubview(agentReviewCanvas)

    // Hidden until flashAgentReviewNote surfaces it: it shares the top-centre slot
    // with the follow-up capsule, hiding the capsule while a note is shown.
    agentReviewHeaderLabel.translatesAutoresizingMaskIntoConstraints = false
    agentReviewHeaderLabel.font = UIFont.systemFont(ofSize: 13, weight: .semibold)
    agentReviewHeaderLabel.textColor = Palette.keyText.withAlphaComponent(0.55)
    agentReviewHeaderLabel.textAlignment = .center
    agentReviewHeaderLabel.adjustsFontSizeToFitWidth = true
    agentReviewHeaderLabel.minimumScaleFactor = 0.8
    agentReviewHeaderLabel.isHidden = true
    agentReviewCanvas.addSubview(agentReviewHeaderLabel)

    agentReviewTextView.translatesAutoresizingMaskIntoConstraints = false
    agentReviewTextView.backgroundColor = .clear
    // Read-only but scrollable: scrolling is a scroll-view behaviour independent
    // of text selection, so leaving it non-selectable avoids any selection UI
    // (which keyboard extensions can't present anyway) while still scrolling.
    agentReviewTextView.isEditable = false
    agentReviewTextView.isSelectable = false
    agentReviewTextView.isScrollEnabled = true
    agentReviewTextView.alwaysBounceVertical = true
    agentReviewTextView.showsVerticalScrollIndicator = true
    agentReviewTextView.textContainerInset = UIEdgeInsets(top: 4, left: 2, bottom: 4, right: 2)
    agentReviewTextView.font = UIFont.systemFont(ofSize: 16, weight: .regular)
    agentReviewTextView.textColor = Palette.keyText
    agentReviewCanvas.addSubview(agentReviewTextView)

    configureIconButton(
      agentReviewDismissButton,
      systemImage: "xmark",
      accessibilityLabel: "Dismiss",
      action: #selector(handleAgentReviewDismissTapped)
    )
    agentReviewCanvas.addSubview(agentReviewDismissButton)

    configureIconButton(
      agentReviewInsertButton,
      systemImage: "checkmark",
      accessibilityLabel: "Insert",
      action: #selector(handleAgentReviewInsertTapped)
    )
    agentReviewInsertButton.backgroundColor = Palette.cleanupAccent
    agentReviewInsertButton.tintColor = .white
    agentReviewCanvas.addSubview(agentReviewInsertButton)

    configureIconButton(
      agentReviewAnswerInsertButton,
      systemImage: "text.insert",
      accessibilityLabel: "Insert",
      action: #selector(handleAgentReviewAnswerInsertTapped)
    )
    agentReviewAnswerInsertButton.isHidden = true
    agentReviewCanvas.addSubview(agentReviewAnswerInsertButton)

    configureIconButton(
      agentReviewRegenerateButton,
      systemImage: "arrow.clockwise",
      accessibilityLabel: "Regenerate",
      action: #selector(handleAgentReviewRegenerateTapped)
    )
    configureIconButton(
      agentReviewPagerPrevButton,
      systemImage: "chevron.left",
      accessibilityLabel: "Previous version",
      action: #selector(handleAgentReviewPagerPrevTapped),
      symbolPointSize: 15
    )
    configureIconButton(
      agentReviewPagerNextButton,
      systemImage: "chevron.right",
      accessibilityLabel: "Next version",
      action: #selector(handleAgentReviewPagerNextTapped),
      symbolPointSize: 15
    )
    configureAgentReviewFollowUpCapsule()

    // The pager chevrons hug the "1/N" label with no pill background, reading as
    // a single control rather than three separate keys.
    agentReviewPagerPrevButton.backgroundColor = .clear
    agentReviewPagerNextButton.backgroundColor = .clear
    agentReviewPagerLabel.translatesAutoresizingMaskIntoConstraints = false
    agentReviewPagerLabel.font = UIFont.systemFont(ofSize: 15, weight: .semibold)
    agentReviewPagerLabel.textColor = Palette.keyText.withAlphaComponent(0.55)
    agentReviewPagerLabel.textAlignment = .center
    agentReviewPagerLabel.setContentHuggingPriority(.required, for: .horizontal)

    agentReviewActionStack.axis = .horizontal
    agentReviewActionStack.alignment = .center
    agentReviewActionStack.spacing = 2
    agentReviewActionStack.translatesAutoresizingMaskIntoConstraints = false
    agentReviewActionStack.addArrangedSubview(agentReviewPagerPrevButton)
    agentReviewActionStack.addArrangedSubview(agentReviewPagerLabel)
    agentReviewActionStack.addArrangedSubview(agentReviewPagerNextButton)
    agentReviewCanvas.addSubview(agentReviewActionStack)

    agentReviewRegenerateButton.translatesAutoresizingMaskIntoConstraints = false
    agentReviewCanvas.addSubview(agentReviewRegenerateButton)
    agentReviewCanvas.addSubview(agentReviewFollowUpButton)

    NSLayoutConstraint.activate([
      agentReviewCanvas.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      agentReviewCanvas.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      agentReviewCanvas.topAnchor.constraint(equalTo: view.topAnchor),
      agentReviewCanvas.bottomAnchor.constraint(equalTo: view.bottomAnchor),

      // Top row mirrors the recording canvas: ✕ leading / ✓ trailing at 16,12.
      agentReviewDismissButton.leadingAnchor.constraint(equalTo: agentReviewCanvas.leadingAnchor, constant: 16),
      agentReviewDismissButton.topAnchor.constraint(equalTo: agentReviewCanvas.topAnchor, constant: 12),
      agentReviewDismissButton.widthAnchor.constraint(equalToConstant: Metrics.recordingActionButtonSize),
      agentReviewDismissButton.heightAnchor.constraint(equalToConstant: Metrics.recordingActionButtonSize),

      agentReviewInsertButton.trailingAnchor.constraint(equalTo: agentReviewCanvas.trailingAnchor, constant: -16),
      agentReviewInsertButton.topAnchor.constraint(equalTo: agentReviewCanvas.topAnchor, constant: 12),
      agentReviewInsertButton.widthAnchor.constraint(equalToConstant: Metrics.recordingActionButtonSize),
      agentReviewInsertButton.heightAnchor.constraint(equalToConstant: Metrics.recordingActionButtonSize),

      // Follow-up capsule fills the top-centre slot between ✕ and ✓. Leading/
      // trailing ≥ constraints keep it clear of both edge buttons on narrow widths.
      agentReviewFollowUpButton.heightAnchor.constraint(equalToConstant: Metrics.recordingActionButtonSize),
      agentReviewFollowUpButton.centerXAnchor.constraint(equalTo: agentReviewCanvas.centerXAnchor),
      agentReviewFollowUpButton.centerYAnchor.constraint(equalTo: agentReviewDismissButton.centerYAnchor),
      agentReviewFollowUpButton.leadingAnchor.constraint(
        greaterThanOrEqualTo: agentReviewDismissButton.trailingAnchor, constant: 8),
      agentReviewFollowUpButton.trailingAnchor.constraint(
        lessThanOrEqualTo: agentReviewInsertButton.leadingAnchor, constant: -8),

      // The header shares the capsule's slot: shown only while a note flashes.
      agentReviewHeaderLabel.centerYAnchor.constraint(equalTo: agentReviewDismissButton.centerYAnchor),
      agentReviewHeaderLabel.leadingAnchor.constraint(equalTo: agentReviewDismissButton.trailingAnchor, constant: 8),
      agentReviewHeaderLabel.trailingAnchor.constraint(equalTo: agentReviewInsertButton.leadingAnchor, constant: -8),

      // Bottom bar: ↻ regenerate leading, pager centred, an answer's Insert trailing.
      agentReviewAnswerInsertButton.trailingAnchor.constraint(equalTo: agentReviewCanvas.trailingAnchor, constant: -16),
      agentReviewAnswerInsertButton.centerYAnchor.constraint(equalTo: agentReviewRegenerateButton.centerYAnchor),
      agentReviewAnswerInsertButton.widthAnchor.constraint(equalToConstant: Metrics.recordingActionButtonSize),
      agentReviewAnswerInsertButton.heightAnchor.constraint(equalToConstant: Metrics.recordingActionButtonSize),
      agentReviewRegenerateButton.leadingAnchor.constraint(equalTo: agentReviewCanvas.leadingAnchor, constant: 16),
      agentReviewRegenerateButton.bottomAnchor.constraint(equalTo: agentReviewCanvas.bottomAnchor, constant: -12),
      agentReviewRegenerateButton.widthAnchor.constraint(equalToConstant: Metrics.recordingActionButtonSize),
      agentReviewRegenerateButton.heightAnchor.constraint(equalToConstant: Metrics.recordingActionButtonSize),

      agentReviewPagerPrevButton.widthAnchor.constraint(equalToConstant: 24),
      agentReviewPagerPrevButton.heightAnchor.constraint(equalToConstant: Metrics.recordingActionButtonSize),
      agentReviewPagerNextButton.widthAnchor.constraint(equalToConstant: 24),
      agentReviewPagerNextButton.heightAnchor.constraint(equalToConstant: Metrics.recordingActionButtonSize),

      // Pager centred on the regenerate button's baseline.
      agentReviewActionStack.centerXAnchor.constraint(equalTo: agentReviewCanvas.centerXAnchor),
      agentReviewActionStack.centerYAnchor.constraint(equalTo: agentReviewRegenerateButton.centerYAnchor),
      agentReviewActionStack.leadingAnchor.constraint(
        greaterThanOrEqualTo: agentReviewRegenerateButton.trailingAnchor, constant: 8),
      agentReviewActionStack.trailingAnchor.constraint(
        lessThanOrEqualTo: agentReviewAnswerInsertButton.leadingAnchor, constant: -8),

      // Text view spans between the ✕ top row and the ↻ bottom bar.
      agentReviewTextView.topAnchor.constraint(equalTo: agentReviewDismissButton.bottomAnchor, constant: 10),
      agentReviewTextView.leadingAnchor.constraint(equalTo: agentReviewCanvas.leadingAnchor, constant: 18),
      agentReviewTextView.trailingAnchor.constraint(equalTo: agentReviewCanvas.trailingAnchor, constant: -18),
      agentReviewTextView.bottomAnchor.constraint(equalTo: agentReviewRegenerateButton.topAnchor, constant: -10),
    ])

    setupAgentReviewWakeLinks()
  }

  /// The follow-up control is a labelled capsule ("🎙 Ask for changes") rather
  /// than a bare icon button — built with UIButton.Configuration like the record
  /// button. It keeps the 36pt height/key styling; the mic glyph is tinted the
  /// agent purple while the label stays key-text.
  private func configureAgentReviewFollowUpCapsule() {
    agentReviewFollowUpButton.translatesAutoresizingMaskIntoConstraints = false
    agentReviewFollowUpButton.backgroundColor = Palette.keyBackground
    agentReviewFollowUpButton.layer.cornerRadius = Metrics.recordingActionButtonSize / 2
    agentReviewFollowUpButton.layer.cornerCurve = .continuous
    agentReviewFollowUpButton.accessibilityLabel = "Ask for changes"

    var config = UIButton.Configuration.plain()
    config.title = "Ask for changes"
    // The title tints key-text (baseForegroundColor); the mic glyph is pinned to
    // the agent purple with an alwaysOriginal image so it ignores that tint.
    config.baseForegroundColor = Palette.keyText
    config.image = UIImage(systemName: "mic.fill")?
      .withTintColor(Palette.cleanupAccent, renderingMode: .alwaysOriginal)
    config.imagePadding = 6
    config.imagePlacement = .leading
    config.contentInsets = NSDirectionalEdgeInsets(top: 0, leading: 12, bottom: 0, trailing: 14)
    config.preferredSymbolConfigurationForImage = UIImage.SymbolConfiguration(pointSize: 13, weight: .semibold)
    config.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { incoming in
      var outgoing = incoming
      outgoing.font = UIFont.systemFont(ofSize: 13, weight: .semibold)
      return outgoing
    }
    agentReviewFollowUpButton.configuration = config
    agentReviewFollowUpButton.addTarget(
      self, action: #selector(handleAgentReviewFollowUpTapped), for: .touchUpInside
    )
  }

  /// Overlays each app-requiring card control (regenerate, follow-up) with a
  /// SwiftUI Link to OpenWhispr, mirroring the entry button's handoff link. The
  /// links stay disabled while the app is alive; refreshAgentReviewControls
  /// enables them when the heartbeat goes stale so a tap wakes the app instead.
  ///
  /// Each button also gets a zero-duration press recogniser (like the record
  /// button's) that, when its wake-link is live, writes the request/action into
  /// the App Group *before* the Link opens the app — so the woken app performs
  /// the right work instead of an unrelated recording:
  ///   • follow-up → a recording-handoff URL; the gesture writes a follow_up
  ///     request + hides the card, so the recording becomes an agent follow-up.
  ///   • regenerate → an `intent=agent-action` URL the app short-circuits into
  ///     its cold-start `runAgentAction` replay; the gesture writes the action
  ///     + at-ms twin first (NO recording is started for a regenerate wake).
  private func setupAgentReviewWakeLinks() {
    guard let regenerateURL = makeKeyboardWakeURL(intent: "agent-action"),
          let followUpURL = makeKeyboardWakeURL(intent: "agent-recording") else { return }

    agentReviewRegenerateWakeLink = installWakeLink(url: regenerateURL, over: agentReviewRegenerateButton)
    agentReviewFollowUpWakeLink = installWakeLink(url: followUpURL, over: agentReviewFollowUpButton)

    let regeneratePress = UILongPressGestureRecognizer(
      target: self, action: #selector(handleRegenerateWakePress(_:))
    )
    regeneratePress.minimumPressDuration = 0
    regeneratePress.cancelsTouchesInView = false
    regeneratePress.delaysTouchesBegan = false
    regeneratePress.delegate = self
    agentReviewRegenerateButton.addGestureRecognizer(regeneratePress)

    let followUpPress = UILongPressGestureRecognizer(
      target: self, action: #selector(handleFollowUpWakePress(_:))
    )
    followUpPress.minimumPressDuration = 0
    followUpPress.cancelsTouchesInView = false
    followUpPress.delaysTouchesBegan = false
    followUpPress.delegate = self
    agentReviewFollowUpButton.addGestureRecognizer(followUpPress)
  }

  private func makeKeyboardWakeURL(intent: String) -> URL? {
    let provider = KeyboardHandoffProvider.shared
    var components = URLComponents(string: "\(Self.appUrlScheme)://keyboard-dictation")!
    components.queryItems = [
      URLQueryItem(name: "source", value: "keyboard"),
      URLQueryItem(name: "intent", value: intent)
    ]
    if let scheme = provider.hostUrlScheme(from: self) {
      components.queryItems?.append(URLQueryItem(name: "returnScheme", value: scheme))
    }
    if let bundle = provider.detectHostBundleID(from: self) {
      components.queryItems?.append(URLQueryItem(name: "hostBundle", value: bundle))
      if intent == "dictation" { hostIsOwnApp = provider.isContainingAppBundle(bundle) }
    }
    return components.url
  }

  /// Regenerate wake: when the wake-link is live (app dead), write the action +
  /// at-ms twin so the woken app replays it via runAgentAction. The Link opens
  /// the `intent=agent-action` URL simultaneously; no recording is started.
  @objc private func handleRegenerateWakePress(_ gesture: UILongPressGestureRecognizer) {
    guard gesture.state == .ended,
          agentReviewRegenerateWakeLink?.view.isUserInteractionEnabled == true,
          !agentReviewSessionId.isEmpty else { return }
    let atMs = KeyboardHandoffProvider.shared.writeAgentRegenerateAction(sessionId: agentReviewSessionId)
    enterAgentRegenerating(minUpdatedAtMs: atMs)
    logRecordMarker("handleRegenerateWakePress", extra: "session=\(agentReviewSessionId)")
  }

  /// Follow-up wake: when the wake-link is live, write a follow_up request and
  /// hide the card before the Link opens the recording-handoff URL — so the
  /// recording the woken app starts is a legitimate agent follow-up job.
  @objc private func handleFollowUpWakePress(_ gesture: UILongPressGestureRecognizer) {
    guard gesture.state == .ended,
          agentReviewFollowUpWakeLink?.view.isUserInteractionEnabled == true,
          !agentReviewSessionId.isEmpty else { return }
    KeyboardHandoffProvider.shared.writeAgentFollowUpRequest(sessionId: agentReviewSessionId)
    KeyboardHandoffProvider.shared.markHandoffIntent(agent: true)
    isAgentActionInFlight = true
    isAgentRecordingActive = true
    logRecordMarker("handleFollowUpWakePress", extra: "session=\(agentReviewSessionId)")
    hideAgentReviewCard(clearState: false)
  }

  private func installWakeLink(
    url: URL,
    over button: UIButton
  ) -> UIHostingController<DictationLinkView> {
    let hosting = UIHostingController(rootView: DictationLinkView(url: url))
    hosting.view.backgroundColor = .clear
    hosting.view.isOpaque = false
    hosting.view.isUserInteractionEnabled = false
    hosting.view.translatesAutoresizingMaskIntoConstraints = false
    addChild(hosting)
    button.addSubview(hosting.view)
    hosting.didMove(toParent: self)
    NSLayoutConstraint.activate([
      hosting.view.leadingAnchor.constraint(equalTo: button.leadingAnchor),
      hosting.view.trailingAnchor.constraint(equalTo: button.trailingAnchor),
      hosting.view.topAnchor.constraint(equalTo: button.topAnchor),
      hosting.view.bottomAnchor.constraint(equalTo: button.bottomAnchor),
    ])
    return hosting
  }

  private func configureIconButton(
    _ button: UIButton,
    systemImage: String,
    accessibilityLabel: String,
    action: Selector,
    size: CGFloat = Metrics.recordingActionButtonSize,
    symbolPointSize: CGFloat = 15
  ) {
    button.translatesAutoresizingMaskIntoConstraints = false
    button.backgroundColor = Palette.keyBackground
    button.layer.cornerRadius = size / 2
    button.layer.cornerCurve = .continuous
    button.tintColor = Palette.keyText
    button.setImage(UIImage(systemName: systemImage), for: .normal)
    button.setPreferredSymbolConfiguration(
      UIImage.SymbolConfiguration(pointSize: symbolPointSize, weight: .semibold),
      forImageIn: .normal
    )
    button.accessibilityLabel = accessibilityLabel
    button.addTarget(self, action: action, for: .touchUpInside)
  }

  private func setupFullAccessPanelIfNeeded() {
    guard !didSetupFullAccessPanel else { return }
    didSetupFullAccessPanel = true

    fullAccessPanel.backgroundColor = .clear
    fullAccessPanel.translatesAutoresizingMaskIntoConstraints = false
    fullAccessPanel.alpha = 0
    fullAccessPanel.isUserInteractionEnabled = false
    view.addSubview(fullAccessPanel)

    configureIconButton(
      fullAccessPanelCloseButton,
      systemImage: "xmark",
      accessibilityLabel: "Dismiss",
      action: #selector(handleFullAccessPanelCloseTapped)
    )
    fullAccessPanel.addSubview(fullAccessPanelCloseButton)

    fullAccessPanelTitleLabel.translatesAutoresizingMaskIntoConstraints = false
    fullAccessPanelTitleLabel.text = "Dictation needs Full Access"
    fullAccessPanelTitleLabel.font = UIFont.systemFont(ofSize: 16, weight: .semibold)
    fullAccessPanelTitleLabel.textColor = Palette.keyText
    fullAccessPanelTitleLabel.textAlignment = .center
    fullAccessPanelTitleLabel.adjustsFontSizeToFitWidth = true
    fullAccessPanelTitleLabel.minimumScaleFactor = 0.8
    fullAccessPanel.addSubview(fullAccessPanelTitleLabel)

    fullAccessPanelBodyLabel.translatesAutoresizingMaskIntoConstraints = false
    // Names the destination rather than promising the app will surface it: the
    // Home banner only fires when the app update boundary reveals the loss, and
    // a mid-version revoke (manual toggle, keyboard re-added, iOS upgrade) is
    // invisible to the probe — so this path is the only reliable way back.
    fullAccessPanelBodyLabel.text =
      "In OpenWhispr, open Account ▸ Preferences ▸ Keyboard."
    fullAccessPanelBodyLabel.font = UIFont.systemFont(ofSize: 13, weight: .regular)
    fullAccessPanelBodyLabel.textColor = Palette.keyText.withAlphaComponent(0.7)
    fullAccessPanelBodyLabel.textAlignment = .center
    fullAccessPanelBodyLabel.numberOfLines = 0
    fullAccessPanel.addSubview(fullAccessPanelBodyLabel)

    // Apple requires the keyboard-switching affordance even here; the factory
    // wires both input-mode targets and hides itself when iOS says no switcher
    // is needed.
    let globe = makeNextKeyboardButton()
    globe.translatesAutoresizingMaskIntoConstraints = false
    fullAccessPanelGlobeButton = globe
    fullAccessPanel.addSubview(globe)

    NSLayoutConstraint.activate([
      fullAccessPanel.leadingAnchor.constraint(equalTo: view.leadingAnchor),
      fullAccessPanel.trailingAnchor.constraint(equalTo: view.trailingAnchor),
      fullAccessPanel.topAnchor.constraint(equalTo: view.topAnchor),
      fullAccessPanel.bottomAnchor.constraint(equalTo: view.bottomAnchor),

      fullAccessPanelCloseButton.leadingAnchor.constraint(
        equalTo: fullAccessPanel.leadingAnchor, constant: 16
      ),
      fullAccessPanelCloseButton.topAnchor.constraint(
        equalTo: fullAccessPanel.topAnchor, constant: 12
      ),
      fullAccessPanelCloseButton.widthAnchor.constraint(
        equalToConstant: Metrics.recordingActionButtonSize
      ),
      fullAccessPanelCloseButton.heightAnchor.constraint(
        equalToConstant: Metrics.recordingActionButtonSize
      ),

      // Centered slightly high so the 187pt landscape height still clears
      // the ✕ above and the globe below.
      fullAccessPanelTitleLabel.centerXAnchor.constraint(equalTo: fullAccessPanel.centerXAnchor),
      fullAccessPanelTitleLabel.centerYAnchor.constraint(
        equalTo: fullAccessPanel.centerYAnchor, constant: -16
      ),
      fullAccessPanelTitleLabel.leadingAnchor.constraint(
        greaterThanOrEqualTo: fullAccessPanel.leadingAnchor, constant: 24
      ),
      fullAccessPanelTitleLabel.trailingAnchor.constraint(
        lessThanOrEqualTo: fullAccessPanel.trailingAnchor, constant: -24
      ),

      fullAccessPanelBodyLabel.topAnchor.constraint(
        equalTo: fullAccessPanelTitleLabel.bottomAnchor, constant: 6
      ),
      fullAccessPanelBodyLabel.centerXAnchor.constraint(equalTo: fullAccessPanel.centerXAnchor),
      fullAccessPanelBodyLabel.leadingAnchor.constraint(
        greaterThanOrEqualTo: fullAccessPanel.leadingAnchor, constant: 32
      ),
      fullAccessPanelBodyLabel.trailingAnchor.constraint(
        lessThanOrEqualTo: fullAccessPanel.trailingAnchor, constant: -32
      ),

      globe.leadingAnchor.constraint(equalTo: fullAccessPanel.leadingAnchor, constant: 6),
      globe.bottomAnchor.constraint(equalTo: fullAccessPanel.bottomAnchor, constant: -6),
      globe.widthAnchor.constraint(equalToConstant: 42),
      globe.heightAnchor.constraint(equalToConstant: 42),
    ])
  }

  private func showFullAccessPanel(animated: Bool) {
    guard !isFullAccessPanelShown else { return }
    hideEmojiPanel()
    setupFullAccessPanelIfNeeded()
    fullAccessPanel.isUserInteractionEnabled = true
    view.bringSubviewToFront(fullAccessPanel)
    let apply = {
      self.fullAccessPanel.alpha = 1
      self.rootStack.alpha = 0
    }
    if animated {
      UIView.animate(withDuration: 0.18, delay: 0, options: .curveEaseOut, animations: apply)
    } else {
      apply()
    }
    UIAccessibility.post(notification: .screenChanged, argument: fullAccessPanelTitleLabel)
  }

  private func hideFullAccessPanel(animated: Bool) {
    guard isFullAccessPanelShown else { return }
    fullAccessPanel.isUserInteractionEnabled = false
    let apply = {
      self.fullAccessPanel.alpha = 0
      self.rootStack.alpha = 1
    }
    if animated {
      UIView.animate(withDuration: 0.18, delay: 0, options: .curveEaseOut, animations: apply)
    } else {
      apply()
    }
  }

  @objc private func handleFullAccessPanelCloseTapped() {
    didDismissFullAccessPanel = true
    hideFullAccessPanel(animated: true)
  }

  // The one thing the keyboard CAN do without Full Access: local UI. The pill
  // re-opens the panel, so it is honestly tappable again.
  @objc private func handleFullAccessPillTapped() {
    didDismissFullAccessPanel = false
    showFullAccessPanel(animated: true)
  }

  /// The canvas opens while a direct take is still starting; until the mic is live it says so,
  /// since nothing spoken before then is recorded.
  private func refreshRecordingCaption() {
    if loadedDirectDictation?.state == .starting {
      recordingCaptionLabel.text = "Starting…"
    } else if isAgentRecordingActive {
      recordingCaptionLabel.text = agentRecordingHint.map { "\u{201C}\($0)\u{201D}" } ?? "Listening"
    } else {
      recordingCaptionLabel.text = "Listening"
    }
  }

  private func showRecordingCanvas() {
    screenAwake.set(held: true)
    hideEmojiPanel()
    setCanvasActionButtonsEnabled(true)
    recordingCanvas.isUserInteractionEnabled = true

    if isAgentRecordingActive {
      // Deep-link/recovery starts never pass through the tap handlers, so pick
      // (and stash) a hint lazily here.
      if agentRecordingHint == nil {
        agentRecordingHint = agentHint(from: Self.agentComposeHints)
      }
      recordingHeaderLabel.text = agentRecordingHeaderText
        ?? "Tell \(KeyboardHandoffProvider.shared.agentName()) What to Write"
      recordingHeaderLabel.isHidden = false
      setRecordingWaveformColor(Palette.cleanupAccent)
    } else {
      recordingHeaderLabel.isHidden = true
      setRecordingWaveformColor(Palette.accent)
    }
    refreshRecordingCaption()

    UIView.animate(withDuration: 0.18, delay: 0, options: .curveEaseOut, animations: {
      self.recordingCanvas.alpha = 1
      self.rootStack.alpha = 0
    })
  }

  private func setRecordingWaveformColor(_ color: UIColor) {
    for bar in recordingWaveformBars {
      bar.backgroundColor = color
    }
  }

  private func hideRecordingCanvas() {
    screenAwake.set(held: false)
    recordingCanvas.isUserInteractionEnabled = false
    resetRecordingWaveformBars()

    UIView.animate(withDuration: 0.18, delay: 0, options: .curveEaseOut, animations: {
      self.recordingCanvas.alpha = 0
      self.rootStack.alpha = (self.isAgentReviewShown || self.isFullAccessPanelShown) ? 0 : 1
    })
  }

  private func setCanvasActionButtonsEnabled(_ enabled: Bool) {
    recordingCancelButton.isEnabled = enabled
    recordingConfirmButton.isEnabled = enabled
    let alpha: CGFloat = enabled ? 1 : 0.5
    recordingCancelButton.alpha = alpha
    recordingConfirmButton.alpha = alpha
  }

  private func resetRecordingWaveformBars() {
    for bar in recordingWaveformBars {
      bar.alpha = 0.35
      bar.transform = CGAffineTransform(scaleX: 1, y: 0.08)
    }
  }

  /// The toolbar: options menu and agent wand on the left with the dictation pill pinned to the
  /// right edge (mirrored in left-handed mode) so the pill's tap target stays stationary when
  /// suggestions appear.
  private func setupTopBar() {
    topBar.translatesAutoresizingMaskIntoConstraints = false
    topBar.addLayoutGuide(stripGuide)

    // The pill background sits behind the button; the button itself is
    // transparent so its icon and label render on top. Corner radius is half the
    // height, giving a full pill in every state.
    recordButtonBackground.translatesAutoresizingMaskIntoConstraints = false
    recordButtonBackground.layer.cornerRadius = Metrics.dictationButtonSize / 2
    topBar.addSubview(recordButtonBackground)

    recordButton.translatesAutoresizingMaskIntoConstraints = false
    topBar.addSubview(recordButton)

    // Press feedback. The hand-off tap is handled by the SwiftUI link overlay,
    // so observe touches without consuming them (cancelsTouchesInView = false)
    // and recognise alongside the link's own gesture.
    let pressGesture = UILongPressGestureRecognizer(
      target: self,
      action: #selector(handleRecordButtonPress(_:))
    )
    pressGesture.minimumPressDuration = 0
    pressGesture.cancelsTouchesInView = false
    pressGesture.delaysTouchesBegan = false
    pressGesture.delegate = self
    recordButton.addGestureRecognizer(pressGesture)

    // Animated dots overlaid where the leading icon sits, shown only in the
    // "Processing"/"Starting"/"Stopping" states.
    processingDots.translatesAutoresizingMaskIntoConstraints = false
    processingDots.isHidden = true
    recordButton.addSubview(processingDots)
    NSLayoutConstraint.activate([
      processingDots.leadingAnchor.constraint(equalTo: recordButton.leadingAnchor, constant: Metrics.pillLeadingInset),
      processingDots.centerYAnchor.constraint(equalTo: recordButton.centerYAnchor),
      processingDots.widthAnchor.constraint(equalToConstant: ProcessingDotsView.preferredSize.width),
      processingDots.heightAnchor.constraint(equalToConstant: ProcessingDotsView.preferredSize.height),
    ])

    // X to cancel an in-flight transcription, pinned just inboard of the pill;
    // shown only in cancellable states (e.g. Transcribing/Cleaning up/Writing).
    configureIconButton(
      processingCancelButton,
      systemImage: "xmark",
      accessibilityLabel: "Cancel transcription",
      action: #selector(handleProcessingCancelTapped),
      size: Metrics.processingCancelSize,
      symbolPointSize: 13
    )
    processingCancelButton.isHidden = true
    topBar.addSubview(processingCancelButton)

    configureToolbarButton(
      optionsButton,
      image: Self.optionsIcon,
      accessibilityLabel: "Dictation options"
    )
    optionsButton.titleLabel?.font = .systemFont(ofSize: 13, weight: .semibold)
    optionsButton.setTitleColor(.label, for: .normal)
    optionsButton.setTitleColor(.label, for: .highlighted)
    optionsButton.showsMenuAsPrimaryAction = true
    optionsButton.addSubview(optionsIndicatorDot)
    NSLayoutConstraint.activate([
      optionsIndicatorDot.widthAnchor.constraint(equalToConstant: 7),
      optionsIndicatorDot.heightAnchor.constraint(equalToConstant: 7),
      optionsIndicatorDot.topAnchor.constraint(equalTo: optionsButton.topAnchor, constant: 4),
      optionsIndicatorDot.trailingAnchor.constraint(equalTo: optionsButton.trailingAnchor, constant: -4),
    ])
    refreshOptionsButton()

    // Agent entry button, sitting inboard of the options button. A press
    // gesture (not a tap target) so it can write the request before the Link
    // overlay fires the handoff — the same coordination the record button uses.
    configureToolbarButton(
      agentButton,
      image: UIImage(systemName: "wand.and.stars"),
      accessibilityLabel: "Ask the voice assistant"
    )
    let agentPress = UILongPressGestureRecognizer(
      target: self,
      action: #selector(handleAgentButtonPress(_:))
    )
    agentPress.minimumPressDuration = 0
    agentPress.cancelsTouchesInView = false
    agentPress.delaysTouchesBegan = false
    agentPress.delegate = self
    agentButton.addGestureRecognizer(agentPress)

    let stripLeading = stripGuide.leadingAnchor.constraint(equalTo: topBar.leadingAnchor, constant: stripEdgeOffset)
    let stripTrailing = stripGuide.trailingAnchor.constraint(equalTo: topBar.trailingAnchor, constant: -stripEdgeOffset)
    let stripTop = stripGuide.topAnchor.constraint(equalTo: topBar.topAnchor)
    stripTopConstraint = stripTop
    stripLeadingConstraint = stripLeading
    stripTrailingConstraint = stripTrailing
    // The pill is pinned to the right edge (or left edge in left-handed mode) in every state
    // and sizes itself to its content at rest, capped by its clearance so a long label can't overlap
    // the options and assistant buttons.
    NSLayoutConstraint.activate([
      stripGuide.heightAnchor.constraint(equalToConstant: Metrics.dictationButtonSize),
      stripTop,
      stripGuide.bottomAnchor.constraint(equalTo: topBar.bottomAnchor),
      stripLeading,
      stripTrailing,

      optionsButton.centerYAnchor.constraint(equalTo: stripGuide.centerYAnchor),
      optionsButton.widthAnchor.constraint(equalToConstant: Metrics.toolbarButtonSize),
      optionsButton.heightAnchor.constraint(equalToConstant: Metrics.toolbarButtonSize),

      agentButton.centerYAnchor.constraint(equalTo: stripGuide.centerYAnchor),
      agentButton.widthAnchor.constraint(equalToConstant: Metrics.toolbarButtonSize),
      agentButton.heightAnchor.constraint(equalToConstant: Metrics.toolbarButtonSize),

      recordButton.centerYAnchor.constraint(equalTo: stripGuide.centerYAnchor),
      recordButton.heightAnchor.constraint(equalToConstant: Metrics.dictationButtonSize),

      // Background tracks the button's frame exactly.
      recordButtonBackground.leadingAnchor.constraint(equalTo: recordButton.leadingAnchor),
      recordButtonBackground.trailingAnchor.constraint(equalTo: recordButton.trailingAnchor),
      recordButtonBackground.topAnchor.constraint(equalTo: recordButton.topAnchor),
      recordButtonBackground.bottomAnchor.constraint(equalTo: recordButton.bottomAnchor),

      processingCancelButton.centerYAnchor.constraint(equalTo: recordButton.centerYAnchor),
      processingCancelButton.widthAnchor.constraint(equalToConstant: Metrics.processingCancelSize),
      processingCancelButton.heightAnchor.constraint(equalToConstant: Metrics.processingCancelSize),
    ])

    let pillMinWidth = recordButton.widthAnchor.constraint(greaterThanOrEqualToConstant: 0)
    // Below the clearance cap, which a very long title must still respect.
    pillMinWidth.priority = .defaultHigh
    pillMinWidth.isActive = true
    pillMinWidthConstraint = pillMinWidth
    pillCompactWidthConstraint = recordButton.widthAnchor.constraint(equalToConstant: Metrics.compactPillWidth)
    applyToolbarHandedness()

    setupAgentLink()
    refreshAgentButton()
    setupDictationLink()

    rootStack.addArrangedSubview(topBar)
    setupSuggestionBar()
  }

  /// The round options and agent buttons: a grey disc with a glass rim.
  private func configureToolbarButton(_ button: KeyButton, image: UIImage?, accessibilityLabel: String) {
    button.translatesAutoresizingMaskIntoConstraints = false
    button.tintColor = .label
    button.normalBackground = UIColor.secondarySystemBackground
    button.pressedBackground = UIColor { traits in
      let delta: CGFloat = traits.userInterfaceStyle == .dark ? 0.12 : -0.10
      return UIColor.secondarySystemBackground.resolvedColor(with: traits).brightened(by: delta)
    }
    button.layer.cornerRadius = Metrics.toolbarButtonSize / 2
    button.showsGlassRim = true
    button.setImage(image, for: .normal)
    button.setPreferredSymbolConfiguration(
      UIImage.SymbolConfiguration(pointSize: 15, weight: .semibold),
      forImageIn: .normal
    )
    button.accessibilityLabel = accessibilityLabel
    topBar.addSubview(button)
  }

  /// The strip's inset from the bar, which starts at the keys' side margin.
  private var stripEdgeOffset: CGFloat { metrics.stripSideInset - metrics.sideMargin }

  private func refreshAfterEdit() {
    noteFieldReport()
    refreshReturnKey()
    scheduleSuggestionRefresh()
  }

  /// A key's text: through the typing session, which may correct the word it ends.
  private func typeText(_ text: String, at tapPoint: CGPoint? = nil) {
    if isEmojiSearching {
      endShiftDoubleTap()
      // The letter keys type the emoji search, not the document.
      if text == "\n" { endEmojiSearch() } else { emojiPanel?.appendSearch(text) }
      return
    }
    lastKeystrokeAt = CACurrentMediaTime()
    if let session = pinyin {
      typePinyin(text, at: tapPoint, session: session)
      return
    }
    guard let session = typing else {
      insertUntracked(text)
      return
    }
    if replaceSelection(with: text, session: session) { return }
    // A nonreporting host can withhold every callback. Recheck before a boundary can
    // learn or replace the word, even if no field-change notification arrived.
    if let first = text.first, !TypingSession.isWordCharacter(first) { session.policy = fieldPolicy }
    performEdit(session.insert(text, at: tapPoint))
  }

  /// The proxy removes a selection as one operation. Applying a word-sized sequence of
  /// backspaces there would delete unselected characters after its first backspace.
  private func replaceSelection(with text: String, session: TypingSession) -> Bool {
    let proxy = textDocumentProxy
    guard proxy.selectedText?.isEmpty == false else { return false }
    session.reset()
    session.resync(before: proxy.documentContextBeforeInput)
    if text.isEmpty {
      proxy.deleteBackward()
    } else {
      insertUntracked(text)
      session.noteInserted(text)
    }
    return true
  }

  /// Text the session doesn't decide on.
  private func insertUntracked(_ text: String) {
    commitPinyinComposition()
    textDocumentProxy.insertText(text)
    typedDocument = currentDocumentID
  }

  private func performEdit(_ edit: TextEdit) {
    for _ in 0..<edit.deleteCount { textDocumentProxy.deleteBackward() }
    if !edit.insert.isEmpty { textDocumentProxy.insertText(edit.insert) }
    typedDocument = currentDocumentID
  }

  /// Backspace: undoes the correction just made or removes a swiped word whole; otherwise
  /// one character.
  private func deleteBackwardOnce() {
    if isEmojiSearching {
      endShiftDoubleTap()
      emojiPanel?.deleteSearchBackward()
      return
    }
    lastKeystrokeAt = CACurrentMediaTime()
    if let session = pinyin, session.isComposing {
      session.backspace()
      showPinyinComposition(session)
      return
    }
    let session = typing
    if let session, replaceSelection(with: "", session: session) {
      if session.tail.isEmpty { lastDeletedToEmptyAt = lastKeystrokeAt }
      return
    }
    if let edit = session?.backspace() {
      performEdit(edit)
    } else {
      textDocumentProxy.deleteBackward()
      resyncPinyinAfterDelete()
    }
    if session?.tail.isEmpty == true || pinyinEngine?.session.recentContext.isEmpty == true {
      lastDeletedToEmptyAt = lastKeystrokeAt
    }
  }

  // MARK: - Typing help

  private var contentHeight: CGFloat {
    metrics.keyboardHeight + (showsSuggestionRow ? Metrics.suggestionRowHeight : 0)
  }

  private var showsSuggestionRow: Bool {
    typingSettings.barStyle == .row
      && (typingSettings.suggestionsEnabled || typingSettings.language.composesReadings)
  }

  private var typingDefaults: UserDefaults? {
    typingPreferencesOverride?.defaults ?? KeyboardHandoffProvider.shared.sharedDefaults()
  }

  private var typingRegion: String? {
    typingPreferencesOverride.map(\.region) ?? Locale.current.region?.identifier
  }

  private func loadTypingSettings() -> TypingSettings {
    TypingSettings(
      defaults: hasFullAccess ? typingDefaults : nil,
      preferredLanguages: typingPreferencesOverride?.preferredLanguages ?? Locale.preferredLanguages
    )
  }

  /// Picks up a language, layout, bar style, word suggestions or left-handed mode changed in the
  /// app (or in another keyboard process) since this keyboard last showed.
  private func reloadTypingSettings() {
    let next = loadTypingSettings()
    applyLearnedWordsClearIfNeeded()
    guard next != typingSettings else { return }
    let keysChanged = next.language != typingSettings.language || next.layout != typingSettings.layout
      || next.typingHelpEnabled != typingSettings.typingHelpEnabled
      || next.swissFrenchKeys != typingSettings.swissFrenchKeys
    let handednessChanged = next.leftHandedMode != typingSettings.leftHandedMode
    let barChanged = next.barStyle != typingSettings.barStyle
      || next.suggestionsEnabled != typingSettings.suggestionsEnabled
      || next.language.composesReadings != typingSettings.language.composesReadings
      || handednessChanged
    typingSettings = next
    if keysChanged {
      cancelPinyinComposition()
      pinyinEngine = nil
      didLoadPinyinEngine = false
      typingEngine = nil
      didLoadTypingEngine = false
      emojiPanel?.language = typingSettings.language
      if didBuildKeyboard { rebuildKeyboard() }
      syncShiftWithContextIfNeeded()
    }
    if handednessChanged {
      clearSuggestionBarConstraints()
      applyToolbarHandedness()
    }
    if barChanged { applySuggestionBarStyle() }
    refreshSuggestions()
  }

  static func stopDelayingTouches(_ recognizers: [UIGestureRecognizer]?) {
    recognizers?.forEach { $0.delaysTouchesBegan = false }
  }

  private var typing: TypingSession? { loadedTypingEngine()?.session }

  /// Loads the typing engine as the keyboard appears rather than on the first key, and has
  /// the word list read ahead in the background, so the first words don't wait on the disk.
  private func preloadTypingEngine() {
    guard let lexicon = loadedTypingEngine()?.lexicon ?? loadedPinyinEngine()?.lexicon else { return }
    DispatchQueue.global(qos: .utility).async { lexicon.prefetch() }
  }

  private func loadedTypingEngine() -> TypingEngine? {
    // Chinese is typed through the pinyin engine.
    guard !typingSettings.language.composesReadings else { return nil }
    if didLoadTypingEngine {
      if let session = typingEngine?.session, currentDocumentID != typingDocument {
        attachTypingSession(session)
      }
      return engineForCurrentLayout()
    }
    // Without Full Access the keyboard keeps to plain typing: there is no bar to show a
    // correction in and nowhere to keep learned words. The same for a language it has no
    // word list for.
    guard hasFullAccess, typingSettings.typingHelpEnabled else { return nil }
    didLoadTypingEngine = true
    guard let resources = Self.typingResourcesOverride ?? Bundle.main.resourceURL else { return nil }
    let storage = KeyboardHandoffProvider.shared.containerURL()
    typingEngine = TypingEngine(
      language: typingSettings.language, layout: typingSettings.layout, resources: resources, storage: storage
    )
    guard let engine = typingEngine else { return nil }
    engine.lexicon.writesDoubleS = typingSettings.language.writesDoubleS(in: typingRegion)
    attachTypingSession(engine.session)
    suggestionBar.quotes = typingSettings.language.quotes
    let language = typingSettings.language
    engine.session.emojiForWord = { [weak self] word in
      guard let self, let catalog = self.loadedEmojiCatalog(),
        let emoji = catalog.emoji(forWord: word, language: language)
      else { return nil }
      return self.emojiPreferences?.preferred(for: emoji) ?? emoji.string
    }
    engine.session.onWordLearned = { [weak self] word in
      self?.swipeDecoder?.addLearnedWord(word)
    }
    // iOS text replacements and contact names. Asked once per keyboard; the answer comes
    // later on the main queue. Not in the test harness, which has no system lexicon.
    if Self.typingResourcesOverride == nil {
      requestSupplementaryLexicon { [weak self, weak engine] lexicon in
        let entries = lexicon.entries.map { (input: $0.userInput, replacement: $0.documentText) }
        DispatchQueue.main.async {
          engine?.setSystemEntries(entries)
          if let engine { self?.swipeDecoder?.setContactWords(engine.systemWords.words.values) }
        }
      }
    }
    // The rows were laid out before the engine existed: build the swipe decoder and the
    // key targets now, or a swipe as the very first touch would have nothing to decode it.
    return engineForCurrentLayout()
  }

  /// The app's "Clear learned words" leaves a timestamp; the keyboard forgets once per stamp.
  private func applyLearnedWordsClearIfNeeded() {
    guard hasFullAccess, let defaults = KeyboardHandoffProvider.shared.sharedDefaults(),
      let requested = defaults.string(forKey: TypingSettings.learnedWordsClearedAtKey),
      requested != learnedWordsClearSeen
    else { return }
    if requested == defaults.string(forKey: "keyboard_learned_words_cleared_applied_ms") {
      typingEngine?.reloadLearnedWords()
      if let engine = typingEngine { swipeDecoder?.setLearnedWords(engine.learnedWords.words) }
    } else {
      guard let storage = KeyboardHandoffProvider.shared.containerURL() else { return }
      if let engine = loadedTypingEngine() {
        guard engine.clearLearnedWords(storage: storage) else { return }
        swipeDecoder?.setLearnedWords(engine.learnedWords.words)
      } else {
        for language in TypingLanguage.alphabetic {
          let store = LearnedWordStore(url: TypingEngine.learnedWordsURL(in: storage, language: language))
          guard store.removeAll() else { return }
        }
      }
      defaults.set(requested, forKey: "keyboard_learned_words_cleared_applied_ms")
    }
    learnedWordsClearSeen = requested
  }

  /// What the current text field says about itself.
  private var fieldTraits: FieldTraits {
    let proxy = textDocumentProxy
    var traits = FieldTraits()
    traits.autocorrectionOff = proxy.autocorrectionType == .no
    traits.spellCheckingOff = proxy.spellCheckingType == .no
    switch proxy.keyboardType ?? .default {
    case .URL: traits.keyboard = .url
    case .emailAddress: traits.keyboard = .email
    case .numberPad, .decimalPad, .phonePad, .asciiCapableNumberPad, .numbersAndPunctuation:
      traits.keyboard = .number
    case .asciiCapable: traits.keyboard = .ascii
    default: traits.keyboard = .standard
    }
    if let contentType = proxy.textContentType ?? nil {
      switch contentType {
      case .username: traits.contentType = "username"
      case .password: traits.contentType = "password"
      case .newPassword: traits.contentType = "new-password"
      case .oneTimeCode: traits.contentType = "one-time-code"
      case .emailAddress: traits.contentType = "email"
      default: break
      }
    }
    traits.isSecure = proxy.isSecureTextEntry == true
    traits.hidesText = traits.isSecure || fieldHidesItsText
      || (proxy.hasText && proxy.documentContextBeforeInput == nil && proxy.documentContextAfterInput == nil)
    return traits
  }

  /// What help the field gets: none where it asks for none, in address and number
  /// keyboards, and for names, passwords and codes.
  private var fieldPolicy: TypingFieldPolicy {
    var policy = TypingFieldPolicy(traits: fieldTraits)
    if !typingSettings.autocorrectEnabled { policy.autocorrects = false }
    return policy
  }

  private func attachTypingSession(_ session: TypingSession) {
    fieldSyncTimer?.invalidate()
    typingDocument = currentDocumentID
    typingContextAfter = textDocumentProxy.documentContextAfterInput
    session.reset()
    session.policy = fieldPolicy
    session.resync(before: textDocumentProxy.documentContextBeforeInput)
  }

  /// The field's text or cursor may have changed under the keyboard.
  private func syncTypingSessionWithField() {
    guard didLoadTypingEngine, let session = typingEngine?.session else { return }
    let proxy = textDocumentProxy
    if currentDocumentID != typingDocument {
      attachTypingSession(session)
      syncShiftWithContextIfNeeded()
      scheduleSuggestionRefresh()
      return
    }
    let policy = fieldPolicy
    let reactivated = session.policy == .none && policy != .none
    if session.policy != policy {
      session.policy = policy
      scheduleSuggestionRefresh()
    }
    let after = proxy.documentContextAfterInput
    let moved = after != typingContextAfter || proxy.selectedText?.isEmpty == false
    typingContextAfter = after
    let now = CACurrentMediaTime()
    // An already-reporting host explicitly reporting an empty field (e.g. chat Send/Clear) is a
    // real reset rather than a lagging echo of typing — unless the keyboard itself just deleted
    // the buffer to empty within the settle window.
    let clearedByHost = !proxy.hasText
      && (proxy.documentContextBeforeInput ?? "").isEmpty
      && reportingDocument != nil
      && reportingDocument == currentDocumentID
      && !session.tail.isEmpty
      && now - lastDeletedToEmptyAt >= Metrics.fieldReportSettleDelay
    // Hosts report the keyboard's own typing back late, sometimes several keys late. While
    // keys are coming in, the session's own record of the text is the right one and a stale
    // report would only wind it back, so reports wait until typing pauses.
    let sinceKey = now - lastKeystrokeAt
    guard reactivated || moved || clearedByHost || sinceKey >= Metrics.fieldReportSettleDelay else {
      fieldSyncTimer?.invalidate()
      let timer = Timer(timeInterval: Metrics.fieldReportSettleDelay - sinceKey + 0.02, repeats: false) { [weak self] _ in
        self?.syncTypingSessionWithField()
      }
      RunLoop.main.add(timer, forMode: .common)
      fieldSyncTimer = timer
      return
    }
    // A field that reports nothing (it hides its text, or the host never reports) leaves
    // the session with what the keyboard itself typed.
    if proxy.documentContextBeforeInput != nil || !proxy.hasText {
      session.resync(before: proxy.documentContextBeforeInput ?? "")
    }
    syncShiftWithContextIfNeeded()
    scheduleSuggestionRefresh()
  }

  /// Key centres as laid out, for the engines; nil before the first layout.
  private func laidOutKeyGeometry() -> KeyGeometry? {
    guard !lettersRowsStack.isHidden, let first = characterButtons.first, !first.bounds.isEmpty
    else { return nil }
    var centres: [Character: CGPoint] = [:]
    for button in characterButtons {
      guard let letter = button.output?.first else { continue }
      let frame = button.convert(button.bounds, to: keyboardRowsStack)
      centres[letter] = CGPoint(x: frame.midX, y: frame.midY)
    }
    return KeyGeometry(
      centres: centres,
      pitch: first.bounds.width + metrics.keyGap,
      keySize: first.bounds.size,
      rowPitch: first.bounds.height + metrics.rowGap,
      language: typingSettings.language
    )
  }

  // MARK: Suggestion bar

  /// After the key's own work, so a suggestion lookup never delays a keystroke; several
  /// edits in one turn share one refresh.
  private func scheduleSuggestionRefresh() {
    guard !suggestionRefreshScheduled else { return }
    suggestionRefreshScheduled = true
    DispatchQueue.main.async { [weak self] in
      guard let self else { return }
      self.suggestionRefreshScheduled = false
      guard !self.didDisappear else { return }
      self.refreshSuggestions()
    }
  }

  private func refreshSuggestions() {
    if let session = pinyin {
      suggestionBar.show([])
      let candidates: [PinyinCandidate]
      if session.isComposing {
        // Marked text has already replaced any selection; always show composition candidates.
        candidates = session.candidates()
      } else if typingSettings.suggestionsEnabled, textDocumentProxy.selectedText?.isEmpty != false {
        candidates = session.predictions()
      } else {
        candidates = []
      }
      shownPinyinCandidates = candidates
      candidateBar.isHidden = false
      candidateBar.show(candidates.map(\.text), highlightsFirst: session.isComposing)
      updateSuggestionBarVisibility()
      return
    }
    candidateBar.isHidden = true
    let canSuggest = (didLoadTypingEngine || lastKeystrokeAt > 0) && textDocumentProxy.selectedText?.isEmpty != false
    let suggestions = canSuggest ? typing?.suggestions() ?? [] : []
    suggestionBar.show(suggestions)
    updateSuggestionBarVisibility()
  }

  /// "row": the bar has its own row and always shows. "strip": it takes the pill's place
  /// while a word is being typed, and for a moment after for the next word; at rest the
  /// pill is back. A take in progress always owns the strip. With suggestions turned off in
  /// the app the strip never shows for Latin languages, while Chinese still shows candidates
  /// during active pinyin composition.
  private func updateSuggestionBarVisibility() {
    suggestionRestTimer?.invalidate()
    suggestionRestTimer = nil
    guard typingSettings.barStyle == .strip else {
      setSuggestionStripShown(false)
      return
    }
    let allowsStrip = typingSettings.suggestionsEnabled || typingSettings.language.composesReadings
    guard allowsStrip else {
      setSuggestionStripShown(false)
      return
    }
    var shows = false
    // Whether there are suggestions right now doesn't count: the pill moving aside and back
    // with every word that has none looked jumpy. It stays aside for the typing session.
    // Asked only after a key: either engine loads on first use.
    func composing() -> Bool? {
      if let session = pinyin { return session.isComposing }
      guard typingSettings.suggestionsEnabled, let session = typing, session.policy.suggests else { return nil }
      return !session.composing.isEmpty
    }
    if isPillIdle, lastKeystrokeAt > 0, let isComposing = composing() {
      if isComposing {
        shows = true
      } else if typingSettings.suggestionsEnabled {
        let remaining = Metrics.suggestionRestDelay - (CACurrentMediaTime() - lastKeystrokeAt)
        if remaining > 0 {
          shows = true
          let timer = Timer(timeInterval: remaining, repeats: false) { [weak self] _ in
            self?.updateSuggestionBarVisibility()
          }
          RunLoop.main.add(timer, forMode: .common)
          suggestionRestTimer = timer
        }
      }
    }
    setSuggestionStripShown(shows)
  }

  private func setSuggestionStripShown(_ shown: Bool) {
    guard shown != isSuggestionBarShown else { return }
    isSuggestionBarShown = shown
    if typingSettings.barStyle == .strip { suggestionBar.isHidden = !shown }
    applyPillCompactness()
  }

  private var isStripCompact: Bool {
    isSuggestionBarShown && typingSettings.barStyle == .strip
  }

  private func setProcessingCancelVisible(_ visible: Bool) {
    wantsProcessingCancel = visible
    syncProcessingCancelVisibility()
  }

  private func syncProcessingCancelVisibility() {
    let shouldHide = !wantsProcessingCancel || isStripCompact
    guard processingCancelButton.isHidden != shouldHide else { return }
    processingCancelButton.isHidden = shouldHide
    syncToolbarClearanceConstraints()
  }

  /// Positions the toolbar buttons using physical left/right anchors so handedness stays
  /// consistent regardless of system layout direction: right-handed (default: options + agent left,
  /// pill right) or left-handed (pill left, agent + options right).
  private func applyToolbarHandedness() {
    NSLayoutConstraint.deactivate(toolbarHorizontalConstraints)
    recordClearanceWithAgentConstraint?.isActive = false
    recordClearanceWithoutAgentConstraint?.isActive = false
    toolbarHorizontalConstraints = []
    recordClearanceWithAgentConstraint = nil
    recordClearanceWithoutAgentConstraint = nil

    if typingSettings.leftHandedMode {
      toolbarHorizontalConstraints = [
        recordButton.leftAnchor.constraint(
          equalTo: stripGuide.leftAnchor,
          constant: Metrics.toolbarButtonInset
        ),
        processingCancelButton.leftAnchor.constraint(
          equalTo: recordButton.rightAnchor,
          constant: Metrics.toolbarButtonInset
        ),
        optionsButton.rightAnchor.constraint(
          equalTo: stripGuide.rightAnchor,
          constant: -Metrics.toolbarButtonInset
        ),
        agentButton.rightAnchor.constraint(
          equalTo: optionsButton.leftAnchor,
          constant: -Metrics.toolbarButtonInset
        ),
      ]
      let withAgent = recordButton.rightAnchor.constraint(
        lessThanOrEqualTo: agentButton.leftAnchor,
        constant: -Metrics.toolbarButtonInset
      )
      withAgent.priority = UILayoutPriority(999)
      recordClearanceWithAgentConstraint = withAgent
      let withoutAgent = recordButton.rightAnchor.constraint(
        lessThanOrEqualTo: optionsButton.leftAnchor,
        constant: -Metrics.toolbarButtonInset
      )
      withoutAgent.priority = UILayoutPriority(999)
      recordClearanceWithoutAgentConstraint = withoutAgent
    } else {
      toolbarHorizontalConstraints = [
        optionsButton.leftAnchor.constraint(
          equalTo: stripGuide.leftAnchor,
          constant: Metrics.toolbarButtonInset
        ),
        agentButton.leftAnchor.constraint(
          equalTo: optionsButton.rightAnchor,
          constant: Metrics.toolbarButtonInset
        ),
        recordButton.rightAnchor.constraint(
          equalTo: stripGuide.rightAnchor,
          constant: -Metrics.toolbarButtonInset
        ),
        processingCancelButton.rightAnchor.constraint(
          equalTo: recordButton.leftAnchor,
          constant: -Metrics.toolbarButtonInset
        ),
      ]
      let withAgent = recordButton.leftAnchor.constraint(
        greaterThanOrEqualTo: agentButton.rightAnchor,
        constant: Metrics.toolbarButtonInset
      )
      withAgent.priority = UILayoutPriority(999)
      recordClearanceWithAgentConstraint = withAgent
      let withoutAgent = recordButton.leftAnchor.constraint(
        greaterThanOrEqualTo: optionsButton.rightAnchor,
        constant: Metrics.toolbarButtonInset
      )
      withoutAgent.priority = UILayoutPriority(999)
      recordClearanceWithoutAgentConstraint = withoutAgent
    }
    NSLayoutConstraint.activate(toolbarHorizontalConstraints)
    syncToolbarClearanceConstraints()
  }

  /// Keeps the suggestion bar and pill clearance aligned with whether the agent button,
  /// processing cancel button, and left-handed mode are currently active.
  private func syncToolbarClearanceConstraints() {
    let showAgent = !agentButton.isHidden
    let recordClearance = processingCancelButton.isHidden
      ? Metrics.toolbarButtonInset
      : Metrics.toolbarButtonInset + Metrics.processingCancelSize + Metrics.toolbarButtonInset
    let signedRecordClearance = typingSettings.leftHandedMode ? -recordClearance : recordClearance

    var changed = false
    func setActive(_ constraint: NSLayoutConstraint?, _ active: Bool) {
      guard let constraint, constraint.isActive != active else { return }
      constraint.isActive = active
      changed = true
    }
    for constraint in [recordClearanceWithAgentConstraint, recordClearanceWithoutAgentConstraint] {
      if let constraint, constraint.constant != signedRecordClearance {
        constraint.constant = signedRecordClearance
        changed = true
      }
    }
    if showAgent {
      setActive(recordClearanceWithoutAgentConstraint, false)
      setActive(recordClearanceWithAgentConstraint, true)
      setActive(suggestionToolbarWithoutAgentConstraint, false)
      setActive(suggestionToolbarWithAgentConstraint, true)
    } else {
      setActive(recordClearanceWithAgentConstraint, false)
      setActive(recordClearanceWithoutAgentConstraint, true)
      setActive(suggestionToolbarWithAgentConstraint, false)
      setActive(suggestionToolbarWithoutAgentConstraint, true)
    }
    if changed { topBar.setNeedsLayout() }
  }

  /// Beside the suggestions the pill collapses in place at its pinned edge to a 44pt icon
  /// button. Its taps and states remain the pill's own.
  private func applyPillCompactness() {
    let compact = isStripCompact
    if var config = recordButton.configuration {
      config.title = compact ? nil : pillTitle
      config.imagePadding = compact ? 0 : 7
      config.contentInsets = compact
        ? NSDirectionalEdgeInsets(top: 8, leading: 8, bottom: 8, trailing: 8)
        : NSDirectionalEdgeInsets(top: 8, leading: Metrics.pillLeadingInset, bottom: 8, trailing: 18)
      recordButton.configuration = config
    }
    // The full pill is sized by its content, and on a phone it sometimes kept the round
    // button's width with its title back. A floor from the title's own size holds it open.
    pillMinWidthConstraint?.constant = compact ? 0 : fullPillWidth()
    pillCompactWidthConstraint?.isActive = compact
    syncProcessingCancelVisibility()
    topBar.setNeedsLayout()
    topBar.touchOutsetTarget = compact ? recordButton : nil
    // Laid out now, in both directions: left to the next pass, the pill kept its old frame
    // for a while (its full title squeezed into the round button on the way back).
    if topBar.bounds.width > 0 { topBar.layoutIfNeeded() }
    refreshPillTouchReservation()
  }

  private func fullPillWidth() -> CGFloat {
    let font = UIFont.systemFont(ofSize: 16, weight: .semibold)
    let titleWidth = ceil((pillTitle as NSString).size(withAttributes: [.font: font]).width)
    let image = recordButton.configuration?.image.map { ceil($0.size.width) + 7 } ?? 0
    return Metrics.pillLeadingInset + image + titleWidth + 18
  }

  /// The compact pill's target reaches 4pt into the gap above row 1; the rows give that
  /// patch up, or the Q–P keys' enlarged targets would take it.
  private func refreshPillTouchReservation() {
    guard topBar.touchOutsetTarget != nil else {
      keyboardRowsStack.excludedRegion = nil
      return
    }
    if rootStack.bounds.width > 0 { rootStack.layoutIfNeeded() }
    let pill = recordButton.convert(recordButton.bounds, to: keyboardRowsStack)
    keyboardRowsStack.excludedRegion = CGRect(
      x: pill.minX, y: pill.maxY, width: pill.width, height: Metrics.compactPillTouchOutset
    )
  }

  private func setupSuggestionBar() {
    suggestionBar.translatesAutoresizingMaskIntoConstraints = false
    suggestionBar.onPick = { [weak self] suggestion in self?.handleSuggestionPicked(suggestion) }
    candidateBar.frame = suggestionBar.bounds
    candidateBar.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    candidateBar.isHidden = true
    candidateBar.onPick = { [weak self] index in self?.handlePinyinCandidatePicked(index) }
    suggestionBar.addSubview(candidateBar)
    applySuggestionBarStyle()
  }

  private func clearSuggestionBarConstraints() {
    NSLayoutConstraint.deactivate(suggestionStripConstraints + suggestionRowConstraints)
    suggestionStripConstraints = []
    suggestionRowConstraints = []
    suggestionToolbarWithAgentConstraint?.isActive = false
    suggestionToolbarWithoutAgentConstraint?.isActive = false
    suggestionToolbarWithAgentConstraint = nil
    suggestionToolbarWithoutAgentConstraint = nil
  }

  private func applySuggestionBarStyle() {
    clearSuggestionBarConstraints()
    suggestionBar.removeFromSuperview()
    isSuggestionBarShown = false
    switch typingSettings.barStyle {
    case .strip:
      topBar.addSubview(suggestionBar)
      suggestionBar.isHidden = true
      let pillEdge: NSLayoutConstraint
      if typingSettings.leftHandedMode {
        suggestionToolbarWithAgentConstraint = suggestionBar.rightAnchor.constraint(
          equalTo: agentButton.leftAnchor,
          constant: -6
        )
        suggestionToolbarWithoutAgentConstraint = suggestionBar.rightAnchor.constraint(
          equalTo: optionsButton.leftAnchor,
          constant: -6
        )
        pillEdge = suggestionBar.leftAnchor.constraint(
          equalTo: stripGuide.leftAnchor,
          constant: Metrics.toolbarButtonInset + Metrics.compactPillWidth + 6
        )
      } else {
        suggestionToolbarWithAgentConstraint = suggestionBar.leftAnchor.constraint(
          equalTo: agentButton.rightAnchor,
          constant: 6
        )
        suggestionToolbarWithoutAgentConstraint = suggestionBar.leftAnchor.constraint(
          equalTo: optionsButton.rightAnchor,
          constant: 6
        )
        pillEdge = suggestionBar.rightAnchor.constraint(
          equalTo: stripGuide.rightAnchor,
          constant: -(Metrics.toolbarButtonInset + Metrics.compactPillWidth + 6)
        )
      }
      pillEdge.priority = UILayoutPriority(999)
      suggestionStripConstraints = [
        pillEdge,
        suggestionBar.topAnchor.constraint(equalTo: stripGuide.topAnchor),
        suggestionBar.bottomAnchor.constraint(equalTo: stripGuide.bottomAnchor),
      ]
      NSLayoutConstraint.activate(suggestionStripConstraints)
      syncToolbarClearanceConstraints()
    case .row:
      guard typingSettings.suggestionsEnabled || typingSettings.language.composesReadings else { break }
      suggestionBar.isHidden = false
      rootStack.insertArrangedSubview(suggestionBar, at: 0)
      rootStack.setCustomSpacing(0, after: suggestionBar)
      suggestionRowConstraints = [suggestionBar.heightAnchor.constraint(equalToConstant: Metrics.suggestionRowHeight)]
      NSLayoutConstraint.activate(suggestionRowConstraints)
    }
    applyRootPadding()
    applyPillCompactness()
    if isEmojiPanelShown { syncEmojiChromeVisibility() }
    rootHeightConstraint?.constant = contentHeight
    if isViewLoaded { view.setNeedsLayout() }
  }

  private func handleSuggestionPicked(_ suggestion: Suggestion) {
    guard !trackpadGesture.isTracking,
      let session = typing, session.policy.suggests,
      textDocumentProxy.selectedText?.isEmpty != false
    else { return }
    // When tapping an emoji suggestion mid-word while Space is pending ("Pizza" + Space + 🍕),
    // commit the space first so the emoji appends after the word instead of replacing it.
    // All other picks either replace the composing word/swipe or append after an existing space,
    // so an overlapping pending space is discarded rather than double-inserted.
    if suggestion.kind == .emoji && !session.composing.isEmpty {
      commitPendingSpace()
    } else if trackpadGesture.commitPendingSpace() != .none {
      stopTrackpadHoldTimer()
    }
    commitHeldLetters()
    playKeyClick()
    lastKeystrokeAt = CACurrentMediaTime()
    performEdit(session.accept(suggestion))
    syncShiftWithContextIfNeeded()
    refreshAfterEdit()
  }

  // MARK: - Chinese (pinyin)

  /// Whether pinyin composition is active for the current language and field (without
  /// eagerly loading the lexicon on checks like `shouldAutoCapitalize`).
  private var canComposePinyinHere: Bool {
    typingSettings.language.composesReadings
      && !isEmojiSearching
      && hasFullAccess
      && typingSettings.typingHelpEnabled
      && fieldTraits.allowsReadingComposition
  }

  /// The pinyin session, when the typing language is Chinese and the field accepts Chinese.
  /// Nil in a password, address, ASCII-only or number field, which gets the Latin letters as typed.
  private var pinyin: PinyinSession? {
    guard typingSettings.language.composesReadings, !isEmojiSearching, let engine = loadedPinyinEngine()
    else { return nil }
    if !engine.session.isComposing, !fieldTraits.allowsReadingComposition { return nil }
    return engine.session
  }

  private func loadedPinyinEngine() -> PinyinEngine? {
    guard typingSettings.language.composesReadings else { return nil }
    if !didLoadPinyinEngine {
      guard hasFullAccess, typingSettings.typingHelpEnabled else { return nil }
      didLoadPinyinEngine = true
      guard let resources = Self.typingResourcesOverride ?? Bundle.main.resourceURL else { return nil }
      pinyinEngine = PinyinEngine(layout: typingSettings.layout, resources: resources)
      pinyinEngine?.decoder.parameters.allowsSlips = typingSettings.autocorrectEnabled
      pinyinDocument = currentDocumentID
      pinyinContextAfter = textDocumentProxy.documentContextAfterInput
      pinyinEngine?.session.resync(before: textDocumentProxy.documentContextBeforeInput ?? "")
    }
    guard let engine = pinyinEngine else { return nil }
    if currentDocumentID != pinyinDocument {
      attachPinyinSession(engine.session)
    }
    // As `engineForCurrentLayout`: the keys as laid out, for slips, swipes and hit targets.
    let size = keyboardRowsStack.bounds.size
    if size != geometrySize, let geometry = laidOutKeyGeometry() {
      geometrySize = size
      engine.decoder.geometry = geometry
      engine.session.clearTapPoints()
      for index in heldLetters.indices { heldLetters[index].point = nil }
      hitTargets = HitTargetModel(lexicon: engine.lexicon, geometry: geometry)
      swipeDecoder = SwipeDecoder(lexicon: engine.lexicon, geometry: geometry)
    }
    return engine
  }

  private func attachPinyinSession(_ session: PinyinSession) {
    fieldSyncTimer?.invalidate()
    pinyinDocument = currentDocumentID
    pinyinContextAfter = textDocumentProxy.documentContextAfterInput
    session.cancel()
    shownPinyinCandidates = []
    candidateBar.show([], highlightsFirst: false)
    session.resync(before: textDocumentProxy.documentContextBeforeInput ?? "")
  }

  /// A key's text in Chinese: a letter joins the reading, the space bar takes the best
  /// candidate, return takes the letters as they are, and anything else takes the best
  /// candidate and then goes in itself, punctuation in its Chinese form.
  private func typePinyin(_ text: String, at tapPoint: CGPoint?, session: PinyinSession) {
    let proxy = textDocumentProxy
    // Long-pressing u → ü types v in pinyin (lü/nü).
    let normalized = text == "ü" ? "v" : text
    if PinyinSession.isReadingLetter(normalized), let letter = normalized.utf16.first {
      if !session.isComposing, proxy.selectedText?.isEmpty == false { proxy.deleteBackward() }
      if !session.insert(letter, at: tapPoint) {
        // The reading is as long as one may be: what it stands for goes in first.
        commitPinyinComposition()
        session.insert(letter, at: tapPoint)
      }
      showPinyinComposition(session)
      return
    }
    if session.isComposing {
      if text == "\n" {
        proxy.insertText(session.commitRaw())
        typedDocument = currentDocumentID
        return
      }
      commitPinyinComposition()
      if text == " " { return }
    }
    let context = session.recentContext.isEmpty ? (proxy.documentContextBeforeInput ?? "") : session.recentContext
    let isQuote = text == "\"" || text == "'"
    let insertion = (isQuote && proxy.smartQuotesType == .no)
      ? text
      : PinyinEngine.punctuation(for: text, before: context)
    proxy.insertText(insertion)
    typedDocument = currentDocumentID
    session.noteInserted(insertion)
  }

  /// Shows the reading being typed as marked text, which the field replaces when a
  /// candidate is taken.
  private func showPinyinComposition(_ session: PinyinSession) {
    let marked = session.markedText
    textDocumentProxy.setMarkedText(marked, selectedRange: NSRange(location: marked.utf16.count, length: 0))
    if marked.isEmpty { textDocumentProxy.unmarkText() }
    typedDocument = currentDocumentID
  }

  /// Puts a taken candidate into the field, and marks the letters it left over.
  private func insertPinyin(_ text: String, session: PinyinSession) {
    textDocumentProxy.insertText(text)
    typedDocument = currentDocumentID
    if session.isComposing { showPinyinComposition(session) }
  }

  /// Takes the best reading of everything typed. Before anything else goes into the field
  /// or the cursor moves. Returns the replaced marked text and committed text when any.
  @discardableResult
  private func commitPinyinComposition() -> (marked: String, committed: String)? {
    guard let session = pinyinEngine?.session, session.isComposing else { return nil }
    let marked = session.markedText
    var committed = ""
    while session.isComposing {
      guard let text = session.commitBest() else {
        let raw = session.commitRaw()
        textDocumentProxy.insertText(raw)
        committed += raw
        break
      }
      textDocumentProxy.insertText(text)
      committed += text
    }
    typedDocument = currentDocumentID
    return (marked, committed)
  }

  /// A character went from before the cursor: what comes next follows what is left.
  private func resyncPinyinAfterDelete(_ count: Int = 1) {
    guard let session = pinyinEngine?.session, !session.isComposing else { return }
    if !session.recentContext.isEmpty {
      session.noteDeletedBackward(count)
    } else if let before = textDocumentProxy.documentContextBeforeInput {
      session.resync(before: before)
    } else if !textDocumentProxy.hasText {
      session.resync(before: "")
    }
  }

  /// Forgets the reading and leaves its letters in the field.
  private func cancelPinyinComposition() {
    guard let session = pinyinEngine?.session else { return }
    if session.isComposing {
      session.cancel()
      textDocumentProxy.unmarkText()
    }
    shownPinyinCandidates = []
    candidateBar.show([], highlightsFirst: false)
  }

  private func handlePinyinCandidatePicked(_ index: Int) {
    guard !trackpadGesture.isTracking, shownPinyinCandidates.indices.contains(index),
      let session = pinyin
    else { return }
    guard session.isComposing || textDocumentProxy.selectedText?.isEmpty != false else { return }
    if trackpadGesture.commitPendingSpace() != .none { stopTrackpadHoldTimer() }
    let candidate = shownPinyinCandidates[index]
    let rawBefore = session.rawText
    commitHeldLetters()
    // If rollover typed additional letters that overflowed and committed the composition out
    // from under this candidate, do not re-insert the stale candidate.
    if candidate.consumed > 0,
      session.letters.count < candidate.consumed || !session.rawText.hasPrefix(rawBefore)
    {
      refreshAfterEdit()
      return
    }
    playKeyClick()
    lastKeystrokeAt = CACurrentMediaTime()
    if candidate.replaces > 0 {
      for _ in 0..<candidate.replaces { textDocumentProxy.deleteBackward() }
    }
    insertPinyin(session.pick(candidate), session: session)
    refreshAfterEdit()
  }

  /// A swipe in Chinese spells one word's pinyin: the likeliest word with that reading goes
  /// in, and homophone alternatives appear in the candidate bar. A reading being typed is
  /// taken first only when the swipe matches a word.
  private func commitPinyinSwipe(path: [CGPoint], session: PinyinSession) {
    guard let engine = pinyinEngine, let decoder = swipeDecoder else { return }
    var length: CGFloat = 0
    for (from, to) in zip(path, path.dropFirst()) { length += hypot(to.x - from.x, to.y - from.y) }
    let isShort = length < 1.5 * engine.decoder.geometry.pitch
    let contextID = session.isComposing
      ? (session.candidates().first?.lastID ?? session.previousID)
      : session.previousID
    let words = isShort ? [] : decoder.decode(path: path, previousID: contextID, limit: 8)
    guard let best = words.first else {
      if let start = path.first, let key = keyboardRowsStack.hitTest(start, with: nil) as? KeyButton,
        let code = key.output?.utf16.first, letterButtonsByCode[code] === key
      {
        typeCharacterKey(key, playsFeedback: false, tapPoint: start)
      }
      return
    }
    commitPinyinComposition()
    playKeyClick()
    lastKeystrokeAt = CACurrentMediaTime()
    textDocumentProxy.insertText(best)
    typedDocument = currentDocumentID
    session.noteSwiped(best, alternatives: Array(words.dropFirst()))
    if isShiftEnabled && !isCapsLocked {
      isShiftEnabled = false
      refreshShiftState()
    }
    refreshAfterEdit()
  }

  /// The field's text or cursor may have changed under the keyboard. A reading being typed
  /// keeps the context it started with unless the field changed, was cleared, or the cursor
  /// moved away from the marked text.
  private func syncPinyinSessionWithField() {
    guard didLoadPinyinEngine, let session = pinyinEngine?.session else { return }
    let proxy = textDocumentProxy
    if currentDocumentID != pinyinDocument {
      attachPinyinSession(session)
      syncShiftWithContextIfNeeded()
      scheduleSuggestionRefresh()
      return
    }
    let after = proxy.documentContextAfterInput
    let moved = after != pinyinContextAfter || proxy.selectedText?.isEmpty == false
    pinyinContextAfter = after
    let now = CACurrentMediaTime()
    let sinceKey = now - lastKeystrokeAt
    let clearedByHost = !proxy.hasText
      && (proxy.documentContextBeforeInput ?? "").isEmpty
      && reportingDocument != nil
      && reportingDocument == currentDocumentID
      && now - lastDeletedToEmptyAt >= Metrics.fieldReportSettleDelay
    if sinceKey < Metrics.fieldReportSettleDelay {
      // Wait for host reports to settle before cancelling composition or resyncing context,
      // and schedule one deferred recheck so clears/moves within the settle window aren't lost.
      fieldSyncTimer?.invalidate()
      let timer = Timer(timeInterval: Metrics.fieldReportSettleDelay - sinceKey + 0.02, repeats: false) { [weak self] _ in
        self?.syncPinyinSessionWithField()
      }
      RunLoop.main.add(timer, forMode: .common)
      fieldSyncTimer = timer
      return
    }
    if session.isComposing {
      let marked = session.markedText
      let droppedMarked: Bool
      if let before = proxy.documentContextBeforeInput {
        droppedMarked = !before.hasSuffix(marked)
      } else {
        droppedMarked = false
      }
      guard moved || clearedByHost || droppedMarked else { return }
      session.cancel()
      shownPinyinCandidates = []
      candidateBar.show([], highlightsFirst: false)
    }
    if proxy.documentContextBeforeInput != nil || !proxy.hasText {
      session.resync(before: proxy.documentContextBeforeInput ?? "")
    }
    scheduleSuggestionRefresh()
  }

  /// The field's identifier, or nil while iOS has none to give. Swift declares it
  /// non-optional, but before the keyboard is connected to a field (its first appearance,
  /// an early textDidChange) the proxy answers nil and the bridged read traps, so it is read
  /// through Objective-C.
  private var currentDocumentID: UUID? {
    (textDocumentProxy as? NSObject)?.value(forKey: "documentIdentifier") as? UUID
  }

  private func noteFieldReport() {
    let proxy = textDocumentProxy
    let before = proxy.documentContextBeforeInput
    let after = proxy.documentContextAfterInput
    if proxy.hasText || before?.isEmpty == false || after?.isEmpty == false {
      reportingDocument = currentDocumentID
    }
    if before == nil, after == nil, proxy.hasText || fieldHidesItsText {
      typingEngine?.session.policy = .none
    }
  }

  /// The field holds text it doesn't report: the keyboard typed into it and the host has
  /// reported no text in it since. Some hosts never report it, so shift and the return key
  /// can't go by it there.
  private var fieldHidesItsText: Bool {
    // No document yet: nothing was typed into it, so nothing is hidden.
    guard let document = currentDocumentID else { return false }
    return typedDocument == document && reportingDocument != document
  }

  // slider.horizontal.3 reads as "settings for this" on every iOS the extension supports (15.1+).
  private static let optionsIcon = UIImage(systemName: "slider.horizontal.3")

  private func refreshOptionsButton() {
    // isToneApplicable() fails open on a dead App Group — `guard let defaults`
    // then `!= "0"` reads a live-but-empty suite as applicable — so the
    // options gate needs its own check. Dim and lock rather than isEnabled = false:
    // a system-type button greys its own title and image when disabled, on top of the alpha.
    guard hasFullAccess else {
      optionsButton.menu = nil
      optionsButton.isUserInteractionEnabled = false
      optionsButton.alpha = 0.4
      showOptionsBadge(for: nil, languages: [], styleIndicator: false)
      return
    }
    // Built each time it opens: the app (or this keyboard in another app) can change the
    // languages, what's applicable or the target in the App Group while this one stays up.
    optionsButton.menu = UIMenu(children: [
      UIDeferredMenuElement.uncached { [weak self] completion in
        completion(self?.makeOptionsMenuElements() ?? [])
      },
    ])
    optionsButton.isUserInteractionEnabled = true
    // Keyboard Settings and Default/Off are always usable, so the button never dims here.
    optionsButton.alpha = 1.0
    let provider = KeyboardHandoffProvider.shared
    syncOptionsBadge(style: provider.styleSection(), translation: provider.translationSection())
  }

  private func syncOptionsBadge(
    style: KeyboardOptionsMenu.StyleSection,
    translation: KeyboardOptionsMenu.TranslateSection
  ) {
    let effectiveRule = style.effectiveActiveRule
    let effective = KeyboardOptionsMenu.effectiveTranslation(
      storedTarget: translation.selected,
      activeRule: effectiveRule,
      languages: translation.all,
      applicable: !translation.locked
    )
    let styleIndicator = KeyboardOptionsMenu.hasActiveStyleIndicator(
      activeRule: style.activeRule, tone: style.activeTone, toneApplicable: !style.toneLocked
    )
    let activeStyleName: String?
    if let rule = effectiveRule {
      activeStyleName = rule.name
    } else if !style.toneLocked && style.activeTone != "default" {
      activeStyleName = style.activeLabel
    } else {
      activeStyleName = nil
    }
    showOptionsBadge(
      for: effective?.code,
      labelOverride: effective?.label,
      languages: translation.all,
      styleIndicator: styleIndicator,
      activeStyleName: activeStyleName
    )
  }

  /// The options menu's rows, read from the App Group as the menu opens. The badge follows
  /// what they read, so the button never contradicts the menu it opens.
  private func makeOptionsMenuElements() -> [UIMenuElement] {
    let provider = KeyboardHandoffProvider.shared
    let translation = provider.translationSection()
    let style = provider.styleSection()
    syncOptionsBadge(style: style, translation: translation)
    let settings = UIAction(title: "Keyboard Settings…") { [weak self] _ in
      self?.openKeyboardSettings()
    }
    reloadTypingSettings()
    let typingChildren = typingSettings.language.composesReadings
      ? [makeTypingLanguageSubmenu()]
      : [makeTypingLanguageSubmenu(), makeTypingLayoutSubmenu()]
    let typingGroup = UIMenu(
      options: .displayInline,
      children: typingChildren
    )
    return [
      makeStyleMenu(style),
      makeTranslateMenu(translation, activeRule: style.effectiveActiveRule),
      typingGroup,
      settings,
    ]
  }

  private func makeStyleMenu(_ section: KeyboardOptionsMenu.StyleSection) -> UIMenu {
    let lockImage = section.toneLocked ? UIImage(systemName: "lock.fill") : nil
    let effectiveRule = section.effectiveActiveRule
    var children: [UIMenuElement] = []

    if !section.rules.isEmpty {
      let ruleActions: [UIAction] = section.rules.map { rule in
        let locked = section.toneLocked && rule.requiresCleanupTone
        let action = UIAction(
          title: rule.name,
          subtitle: rule.subtitle.isEmpty ? nil : rule.subtitle,
          image: locked ? lockImage : nil,
          state: effectiveRule?.id == rule.id ? .on : .off
        ) { [weak self] _ in
          KeyboardHandoffProvider.shared.setActiveStyleRule(rule.id)
          self?.optionsSelectionDidChange()
        }
        if locked { action.attributes = [.disabled] }
        return action
      }
      children.append(UIMenu(title: "Custom Rules", options: .displayInline, children: ruleActions))
    }

    // When tone isn't applicable (private mode, or cleanup off) the styled tones
    // live behind Cloud. Lock every tone but Balanced so it reads as gated rather
    // than broken, and say why in the submenu's title.
    let toneActions: [UIAction] = KeyboardOptionsMenu.toneItems.map { item in
      let locked = section.toneLocked && item.value != "default"
      let isSelectedTone =
        effectiveRule == nil
        && (section.toneLocked ? item.value == "default" : item.value == section.activeTone)
      let action = UIAction(
        title: item.title,
        image: locked ? lockImage : nil,
        state: isSelectedTone ? .on : .off
      ) { [weak self] _ in
        KeyboardHandoffProvider.shared.setTone(item.value)
        self?.optionsSelectionDidChange()
      }
      if locked { action.attributes = [.disabled] }
      return action
    }
    children.append(UIMenu(options: .displayInline, children: toneActions))

    let manageAction = UIAction(title: "Manage Styles…") { [weak self] _ in
      self?.openKeyboardSettings(screen: "style")
    }
    children.append(UIMenu(options: .displayInline, children: [manageAction]))

    let title = section.toneLocked ? "Styles require Cloud cleanup" : "Style"
    if #available(iOS 16.0, *) {
      return UIMenu(title: title, subtitle: section.activeLabel, children: children)
    }
    return UIMenu(title: title, children: children)
  }

  /// Selecting a style rule, tone, or translation target can change the badge and
  /// direct path eligibility, so refresh both the options button and the resting pill.
  private func optionsSelectionDidChange() {
    refreshOptionsButton()
    if isRecordButtonAtRest { refreshRecordButton() }
  }

  private func makeTranslateMenu(
    _ section: KeyboardOptionsMenu.TranslateSection,
    activeRule: KeyboardStyleRuleItem?
  ) -> UIMenu {
    let ruleOverride = activeRule?.translationTarget.flatMap { $0.isEmpty ? nil : $0 }
    let effectiveTarget: String? =
      ruleOverride == "off"
      ? nil
      : (ruleOverride != nil && !section.locked ? ruleOverride : section.selected)
    let overriddenByRule = !section.locked && ruleOverride != nil
    let disableManual = section.locked || overriddenByRule

    // Off stays enabled when locked (unless an active rule controls translation).
    let off = UIAction(title: "Off", state: effectiveTarget == nil ? .on : .off) { [weak self] _ in
      KeyboardHandoffProvider.shared.setTranslationTarget(nil)
      self?.optionsSelectionDidChange()
    }
    if overriddenByRule { off.attributes = [.disabled] }
    let languageAction = { [weak self] (language: TranslationLanguage) -> UIAction in
      let action = UIAction(
        title: language.label,
        image: section.locked ? UIImage(systemName: "lock.fill") : nil,
        state: language.code == effectiveTarget ? .on : .off
      ) { _ in
        KeyboardHandoffProvider.shared.setTranslationTarget(language.code)
        self?.optionsSelectionDidChange()
      }
      if disableManual { action.attributes = [.disabled] }
      return action
    }
    var children: [UIMenuElement] = [off]
    if !section.recents.isEmpty {
      children.append(UIMenu(options: .displayInline, children: section.recents.map(languageAction)))
    }
    // No list until the app has run since the update; an empty submenu would open onto nothing.
    if !section.all.isEmpty {
      children.append(UIMenu(title: "All languages", children: section.all.map(languageAction)))
    }
    let menuTitle = section.locked ? "Set up translation in OpenWhispr" : "Translate to"
    if #available(iOS 16.0, *), let activeRule, overriddenByRule {
      return UIMenu(title: menuTitle, subtitle: "Set by \(activeRule.name)", children: children)
    }
    return UIMenu(title: menuTitle, children: children)
  }

  private var isRecordButtonAtRest: Bool {
    !isDirectTakeActive && !isRemoteRecordingActive && !isDarwinStartPending
      && !isAgentRecordingActive && !isAgentGenerating && !isAgentReviewShown
      && issueResetTimer == nil && waitForTranscriptTimer == nil && !wantsProcessingCancel
  }

  /// A translation target replaces the icon with its badge ("ES"), so the button says what
  /// dictation will do before the user speaks. Off goes back to the icon.
  private func showOptionsBadge(
    for target: String?,
    labelOverride: String? = nil,
    languages: [TranslationLanguage],
    styleIndicator: Bool = false,
    activeStyleName: String? = nil
  ) {
    optionsIndicatorDot.isHidden = !styleIndicator
    var a11yParts: [String] = []
    if let activeStyleName, !activeStyleName.isEmpty {
      a11yParts.append("Style \(activeStyleName)")
    }
    if let badge = KeyboardOptionsMenu.badge(for: target) {
      optionsButton.setImage(nil, for: .normal)
      optionsButton.setTitle(badge, for: .normal)
      let label = labelOverride ?? languages.first { $0.code == target }?.label ?? badge
      a11yParts.append("Translating to \(label)")
    } else {
      optionsButton.setTitle(nil, for: .normal)
      optionsButton.setImage(Self.optionsIcon, for: .normal)
    }
    optionsButton.accessibilityValue = a11yParts.isEmpty ? nil : a11yParts.joined(separator: ", ")
  }

  private func openKeyboardSettings(screen: String? = nil) {
    let query = screen.map { "?screen=\($0)" } ?? ""
    guard let url = URL(string: "\(Self.appUrlScheme)://keyboard-settings\(query)") else { return }
    guard let openURLAction else {
      logRecordMarker("openKeyboardSettings.noOpener")
      showOpenAppToChangeSettings()
      return
    }
    openURLAction(url) { [weak self] accepted in
      guard !accepted, let self else { return }
      self.logRecordMarker("openKeyboardSettings.refused")
      self.showOpenAppToChangeSettings()
    }
  }

  /// The menu row did nothing, so the pill says where to go instead. Only at rest: a take, a
  /// processing pill or another issue owns the pill, and the issue's reset would tear it down.
  private func showOpenAppToChangeSettings() {
    if isDirectReview, validateReview() {
      flashAgentReviewNote("Open OpenWhispr")
      return
    }
    guard isRecordButtonAtRest else { return }
    showIssueState(title: "Open OpenWhispr")
  }

  private func setupAgentLink() {
    guard let url = makeKeyboardWakeURL(intent: "agent-recording") else { return }

    let hosting = UIHostingController(rootView: DictationLinkView(url: url))
    hosting.view.backgroundColor = .clear
    hosting.view.isOpaque = false
    hosting.view.translatesAutoresizingMaskIntoConstraints = false

    addChild(hosting)
    agentButton.addSubview(hosting.view)
    hosting.didMove(toParent: self)

    NSLayoutConstraint.activate([
      hosting.view.leadingAnchor.constraint(equalTo: agentButton.leadingAnchor),
      hosting.view.trailingAnchor.constraint(equalTo: agentButton.trailingAnchor),
      hosting.view.topAnchor.constraint(equalTo: agentButton.topAnchor),
      hosting.view.bottomAnchor.constraint(equalTo: agentButton.bottomAnchor),
    ])

    agentLinkHosting = hosting
  }

  /// Gating mirrors refreshOptionsButton: hidden when the agent is disabled, dimmed
  /// (with a transient upgrade pill on tap) when Cloud isn't on. When usable, the
  /// Link overlay is enabled only for the handoff path — an in-place tap goes
  /// through requestStart() in the press handler instead.
  private func refreshAgentButton() {
    // Check Full Access before reading the App Group so a pre-Full-Access draw never caches an
    // unshared UserDefaults suite or initializes DirectDictationRuntime without a container.
    guard hasFullAccess else {
      agentDrawnForMeeting = false
      agentDrawnInPlace = false
      agentDrawnDirect = false
      agentDrawnHadDocumentID = false
      agentButton.isHidden = true
      syncToolbarClearanceConstraints()
      agentLinkHosting?.view.isUserInteractionEnabled = false
      return
    }
    let meetingRecording = KeyboardHandoffProvider.shared.isMeetingRecording()
    agentDrawnForMeeting = meetingRecording
    let recordsInPlace = canRecordInPlace(logStale: false)
    agentDrawnInPlace = recordsInPlace
    let provider = KeyboardHandoffProvider.shared
    let enabled = provider.isAgentEnabled()
    agentButton.isHidden = !enabled
    syncToolbarClearanceConstraints()
    // The SwiftUI Link handles the tap independently of our gesture recognizer.
    agentButton.isUserInteractionEnabled = !isDirectTakeActive
    guard enabled, !isDirectTakeActive else {
      agentDrawnHadDocumentID = false
      agentLinkHosting?.view.isUserInteractionEnabled = false
      return
    }

    let applicable = provider.isAgentApplicable()
    agentButton.alpha = applicable ? 1.0 : 0.4

    // With the app gone, the keyboard can run the assistant itself for Cloud users, as it
    // dictates: the tap records here and nothing opens.
    let needsSetup = !recordsInPlace && (directDictation?.assistantNeedsSetup == true)
    agentDrawnDirect = !recordsInPlace && (directDictation?.canAssistHere ?? false)
    agentDrawnHadDocumentID = currentDocumentID != nil
    agentButton.accessibilityLabel = needsSetup ? "Open keyboard settings" : "Ask the voice assistant"
    // The Link fires only for a usable, applicable, hand-off tap. When it isn't
    // applicable the press handler shows the upgrade pill and swallows the tap;
    // during a meeting it shows the meeting hint, since the woken app would record.
    agentLinkHosting?.view.isUserInteractionEnabled =
      applicable && !recordsInPlace && !agentDrawnDirect && !meetingRecording && !needsSetup
  }


  private func setupDictationLink() {
    let provider = KeyboardHandoffProvider.shared
    if hasFullAccess {
      provider.storeHostReturnInfo(from: self)
    }

    guard let url = makeKeyboardWakeURL(intent: "dictation") else { return }
    dictationWakeURL = url

    let hosting = UIHostingController(rootView: DictationLinkView(url: url) { [weak self] openURL in
      self?.openURLAction = openURL
    })
    hosting.view.backgroundColor = .clear
    hosting.view.isOpaque = false
    hosting.view.translatesAutoresizingMaskIntoConstraints = false

    addChild(hosting)
    recordButton.addSubview(hosting.view)
    hosting.didMove(toParent: self)

    NSLayoutConstraint.activate([
      hosting.view.leadingAnchor.constraint(equalTo: recordButton.leadingAnchor),
      hosting.view.trailingAnchor.constraint(equalTo: recordButton.trailingAnchor),
      hosting.view.topAnchor.constraint(equalTo: recordButton.topAnchor),
      hosting.view.bottomAnchor.constraint(equalTo: recordButton.bottomAnchor),
    ])

    dictationLinkHosting = hosting
  }

  private func setupKeyboardArea() {
    keyboardRowsStack.axis = .vertical
    keyboardRowsStack.spacing = metrics.rowGap
    keyboardRowsStack.translatesAutoresizingMaskIntoConstraints = false
    rootStack.addArrangedSubview(keyboardRowsStack)

    [lettersRowsStack, numbersRowsStack, symbolsRowsStack, numberPadStack].forEach { stack in
      stack.axis = .vertical
      stack.distribution = .fillEqually
      stack.spacing = metrics.rowGap
      stack.translatesAutoresizingMaskIntoConstraints = false
    }

    keyboardRowsStack.addLayoutGuide(keyWidthGuide)
    let guideWidth = keyWidthGuide.widthAnchor.constraint(
      equalTo: keyboardRowsStack.widthAnchor,
      multiplier: 0.1,
      constant: -0.9 * metrics.keyGap
    )
    NSLayoutConstraint.activate([
      guideWidth,
      keyWidthGuide.leadingAnchor.constraint(equalTo: keyboardRowsStack.leadingAnchor),
      keyWidthGuide.topAnchor.constraint(equalTo: keyboardRowsStack.topAnchor),
      keyWidthGuide.heightAnchor.constraint(equalToConstant: 0),
    ])
    keyWidthGuideConstraint = guideWidth
    keyboardRowsStack.addLayoutGuide(letterWidthGuide)
    NSLayoutConstraint.activate([
      letterWidthGuide.leadingAnchor.constraint(equalTo: keyboardRowsStack.leadingAnchor),
      letterWidthGuide.topAnchor.constraint(equalTo: keyboardRowsStack.topAnchor),
      letterWidthGuide.heightAnchor.constraint(equalToConstant: 0),
    ])
    refreshLetterWidthGuide()

    // Above the bar and the keys, and inside rootStack so it fades and locks with them
    // whenever a canvas covers the keyboard.
    rootStack.addSubview(keyPopup)
    rootStack.addSubview(accentPopup)
    accentPopup.isHidden = true
    keyboardRowsStack.letterResolver = { [weak self] point, nearest in
      self?.resolveLetterKey(at: point, nearest: nearest)
    }

    swipeRecognizer.addTarget(self, action: #selector(handleSwipeTyping(_:)))
    swipeRecognizer.canStartSwipe = { [weak self] point in self?.swipePitch(forTouchAt: point) }
    keyboardRowsStack.addGestureRecognizer(swipeRecognizer)
    keyboardRowsStack.layer.addSublayer(swipeTrail)
  }

  // MARK: Swipe typing

  /// The key pitch when a touch here may start a swipe: on a letter key, on the letters
  /// page, in a field that gets typing help. Nil otherwise.
  private func swipePitch(forTouchAt point: CGPoint) -> CGFloat? {
    if let engine = loadedPinyinEngine() {
      guard !trackpadGesture.isTracking, typingSettings.swipeEnabled, pinyin != nil,
        layoutMode == .letters, !isNumberPadShown, !isShiftEnabled, swipeDecoder != nil, !isEmojiSearching,
        let key = keyboardRowsStack.hitTest(point, with: nil) as? KeyButton,
        let code = key.output?.utf16.first, letterButtonsByCode[code] === key
      else { return nil }
      return engine.decoder.geometry.pitch
    }
    guard !trackpadGesture.isTracking, typingSettings.swipeEnabled,
      layoutMode == .letters, !isNumberPadShown, let engine = loadedTypingEngine(),
      engine.session.policy.suggests, swipeDecoder != nil,
      let key = keyboardRowsStack.hitTest(point, with: nil) as? KeyButton,
      let code = key.output?.utf16.first, code != 0x27, letterButtonsByCode[code] === key
    else { return nil }
    return engine.corrector.geometry.pitch
  }

  @objc private func handleSwipeTyping(_ recognizer: SwipeTypingRecognizer) {
    switch recognizer.state {
    case .began:
      keyPopup.hide()
      accentPopup.hide()
      swipeTrail.show(recognizer.path, color: Palette.accent)
    case .changed:
      swipeTrail.show(recognizer.path, color: Palette.accent)
    case .ended:
      swipeTrail.show([], color: Palette.accent)
      commitSwipe(path: recognizer.path)
    case .cancelled, .failed:
      swipeTrail.show([], color: Palette.accent)
    default:
      break
    }
  }

  private func commitSwipe(path: [CGPoint]) {
    guard !trackpadGesture.isTracking else { return }
    if let session = pinyin {
      commitPinyinSwipe(path: path, session: session)
      return
    }
    guard let engine = loadedTypingEngine(), let decoder = swipeDecoder else { return }
    let session = engine.session
    let context = isEmojiSearching ? nil : session.nextLetterContext()
    // A fast tap that slid off its key reaches here as a very short swipe. It was a key
    // press, and the recogniser has already cancelled the key's own touch, so the key it
    // began on is typed here; the same goes for a path no word fits.
    var length: CGFloat = 0
    for (from, to) in zip(path, path.dropFirst()) { length += hypot(to.x - from.x, to.y - from.y) }
    let pitch = engine.corrector.geometry.pitch
    let isShort = length < 1.5 * pitch
    let words = isShort
      ? []
      : decoder.decode(path: path, previous: context?.previous, sentenceStart: context?.sentenceStart ?? false, limit: 4)
    guard let best = words.first else {
      if let start = path.first, let key = keyboardRowsStack.hitTest(start, with: nil) as? KeyButton,
        let code = key.output?.utf16.first, letterButtonsByCode[code] === key
      {
        // The touch that became this short swipe already played the feedback.
        typeCharacterKey(key, playsFeedback: false, tapPoint: start)
      }
      return
    }
    // Shift applies to a swiped word as to a typed one: a capital with shift on (the start
    // of a sentence included), capitals throughout under caps lock.
    func cased(_ word: String) -> String {
      if isCapsLocked { return word.uppercased() }
      return isShiftEnabled ? CaseShape.capitalisingFirst(word) : word
    }
    playKeyClick()
    if isEmojiSearching {
      endShiftDoubleTap()
      emojiPanel?.appendSearchWord(cased(best))
    } else {
      lastKeystrokeAt = CACurrentMediaTime()
      performEdit(session.insertSwiped(cased(best), alternatives: words.dropFirst().map(cased)))
    }
    if !isCapsLocked, isShiftEnabled {
      isShiftEnabled = fieldCapitalization == .allCharacters
      refreshShiftState()
    }
    refreshAfterEdit()
  }

  /// Dynamic hit targets, for touches whose nearest key is a letter, in fields that get
  /// typing help. Nil keeps the nearest key.
  private func resolveLetterKey(at point: CGPoint, nearest: KeyButton) -> KeyButton? {
    if typingSettings.language.composesReadings {
      guard typingSettings.smartTargetsEnabled, layoutMode == .letters, !isEmojiSearching, !isShiftEnabled,
        let session = pinyin, let model = hitTargets,
        let code = nearest.output?.utf16.first, letterButtonsByCode[code] === nearest
      else { return nil }
      let context = session.nextLetterContext()
      guard let letter = model.letter(at: point, prefix: context.prefix, previousID: context.previousID)
      else { return nil }
      return letterButtonsByCode[letter]
    }
    guard typingSettings.smartTargetsEnabled,
      layoutMode == .letters, let engine = engineForCurrentLayout(), let model = hitTargets,
      let code = nearest.output?.utf16.first, letterButtonsByCode[code] === nearest,
      engine.session.policy.suggests
    else { return nil }
    let context = engine.session.nextLetterContext()
    let previous = context.sentenceStart
      ? TypingLexicon.sentenceStart : context.previous.flatMap { engine.lexicon.id(of: $0) }
    guard let letter = model.letter(at: point, prefix: engine.lexicon.key(of: context.prefix), previousID: previous)
    else { return nil }
    return letterButtonsByCode[letter]
  }

  // MARK: Long-press accents

  private func letterAccents(for letter: Character) -> [Character] {
    KeyRows.accents(
      for: letter,
      hasDedicatedUmlauts: letterRows[0].contains("ü"),
      language: typingSettings.swissFrenchKeys ? nil : typingSettings.language
    )
  }

  /// What holding a symbol key offers: the marks Spanish opens a question or an exclamation
  /// with, and the quotation marks German, Spanish and French use.
  private func symbolAlternates(for output: String) -> [String] {
    switch (typingSettings.language, output) {
    case (.spanish, "?"): return ["\u{00BF}"]
    case (.spanish, "!"): return ["\u{00A1}"]
    case (.german, "\""), (.spanish, "\""), (.french, "\""):
      return [typingSettings.language.quotes.open, typingSettings.language.quotes.close]
    default: return []
    }
  }

  @objc private func handleAccentHold(_ gesture: UILongPressGestureRecognizer) {
    guard let key = gesture.view as? KeyButton, let letter = key.output?.first else { return }
    switch gesture.state {
    case .began:
      guard !trackpadGesture.isTracking else { return }
      beginAccentHold(on: key, letter: letter)
    case .changed:
      guard accentKey === key else { return }
      accentPopup.select(at: gesture.location(in: accentPopup))
    case .ended:
      guard accentKey === key else { return }
      let picked = accentPopup.selected
      accentPopup.hide()
      accentKey = nil
      if !trackpadGesture.isTracking, let picked { typeAccent(picked) }
    case .cancelled, .failed:
      guard accentKey === key else { return }
      accentPopup.hide()
      accentKey = nil
    default:
      break
    }
  }

  /// Opens the accent row over a held letter key.
  private func beginAccentHold(on key: KeyButton, letter: Character) {
    guard !trackpadGesture.isTracking else { return }
    // Already typed because another key went down while it was held.
    guard !heldLetters.contains(where: { $0.key === key && $0.committed }) else { return }
    let options: [String]
    if let alternates = key.alternates {
      options = [String(letter)] + alternates
    } else {
      let accents = letterAccents(for: letter)
      guard !accents.isEmpty else { return }
      // The key's own letter first, as on Apple's keyboard: holding and letting go types it.
      options = ([letter] + accents).map { character -> String in
        let text = String(character)
        let upper = text.uppercased()
        return isShiftEnabled && upper.count == 1 ? upper : text
      }
    }
    keyPopup.hide()
    accentKey = key
    keyFeedback.tick()
    accentPopup.show(
      options,
      font: metrics.keycaps.lowercase,
      keyFrame: key.convert(key.bounds, to: rootStack),
      container: rootStack.layoutMarginsGuide.layoutFrame,
      cornerRadius: metrics.keyCornerRadius
    )
  }

  private func typeAccent(_ text: String) {
    playKeyClick()
    typeText(text)
    if layoutMode != .letters {
      typedOnSymbolPage = true
    } else if !isCapsLocked, !isNumberPadShown {
      let shiftStaysOn = fieldCapitalization == .allCharacters && pinyin == nil
      if shiftStaysOn != isShiftEnabled {
        isShiftEnabled = shiftStaysOn
        refreshShiftState()
      }
    }
    refreshAfterEdit()
  }

  // MARK: Space-bar trackpad

  private func stopTrackpadHoldTimer() {
    trackpadHoldTimer?.invalidate()
    trackpadHoldTimer = nil
  }

  /// Cancels pending or active trackpad state without reading the proxy or scheduling refreshes
  /// (safe during teardown in `viewWillDisappear` and `rebuildKeyboard`).
  private func teardownTrackpad() {
    stopTrackpadHoldTimer()
    keyboardRowsStack.suppressesNewTouches = false
    if trackpadGesture.cancelled() == .ended {
      setKeyLabelsFaded(false)
    }
    trackpadLeftKnownText = false
    trackpadCursor = nil
  }

  /// Keyboard and Switch Control activations can arrive without a physical touch.
  @objc private func handleSpaceActivation(_ sender: KeyButton, forEvent event: UIEvent?) {
    guard !trackpadGesture.isTracking else { return }
    if event?.allTouches?.isEmpty != false { handleSpaceTapped() }
  }

  @objc private func handleSpaceTouch(_ sender: KeyButton, forEvent event: UIEvent?) {
    guard let event else { return }
    guard let touch = event.touches(for: sender)?.first
      ?? event.allTouches?.first(where: { $0.view === sender || $0.view?.isDescendant(of: sender) == true })
    else { return }
    let point = touch.location(in: view)
    let time = touch.timestamp
    switch touch.phase {
    case .began:
      commitHeldLetters()
      playKeyClick()
      stopTrackpadHoldTimer()
      applyTrackpad(trackpadGesture.began(at: point, time: time))
      // A still finger sends no events, so the hold is timed here.
      let timer = Timer(timeInterval: TrackpadGesture.holdThreshold, repeats: false) { [weak self] _ in
        guard let self else { return }
        self.applyTrackpad(self.trackpadGesture.holdTimerFired(time: ProcessInfo.processInfo.systemUptime))
      }
      RunLoop.main.add(timer, forMode: .common)
      trackpadHoldTimer = timer
    case .moved, .stationary:
      applyTrackpad(trackpadGesture.moved(to: point, time: time))
    case .ended:
      stopTrackpadHoldTimer()
      applyTrackpad(trackpadGesture.ended(at: point, time: time))
    default:
      stopTrackpadHoldTimer()
      applyTrackpad(trackpadGesture.cancelled())
    }
  }

  private func applyTrackpad(_ output: TrackpadOutput) {
    switch output {
    case .none:
      break
    case .typeSpace:
      // The touch played the feedback as it began.
      handleSpaceTapped(playsFeedback: false)
    case .began:
      keyboardRowsStack.suppressesNewTouches = true
      cancelDeleteLongPress()
      swipeRecognizer.isEnabled = false
      swipeRecognizer.isEnabled = true
      swipeTrail.show([], color: Palette.accent)
      clearTouchTrackingState()
      keyPopup.hide()
      accentPopup.hide()
      accentKey = nil
      keyFeedback.tick()
      setKeyLabelsFaded(true)
      trackpadLeftKnownText = false
      let committedPinyin = commitPinyinComposition()
      trackpadCursor = makeTrackpadCursor(replacingPinyin: committedPinyin)
    case let .move(steps, lines):
      let now = CACurrentMediaTime()
      if trackpadLeftKnownText {
        // The cursor stepped out of the text the model knew. The host reports the new
        // surroundings a moment later; until then a move would be a guess.
        guard now - trackpadLeftKnownTextAt >= Metrics.trackpadSnapshotDelay else { return }
        trackpadLeftKnownText = false
        trackpadCursor = makeTrackpadCursor()
      }
      guard var cursor = trackpadCursor else { return }
      var offset = cursor.move(steps: steps, lines: lines)
      trackpadCursor = cursor
      if offset == 0 {
        // Hosts hand over only the paragraph around the cursor. At its edge, one step
        // crosses the break into the next paragraph, whose text is then read afresh.
        let back = steps < 0 || lines < 0, forward = steps > 0 || lines > 0
        if back, cursor.isAtStart { offset = -1 } else if forward, cursor.isAtEnd { offset = 1 }
        if offset != 0 {
          trackpadLeftKnownText = true
          trackpadLeftKnownTextAt = now
        }
      }
      if offset != 0 {
        textDocumentProxy.adjustTextPosition(byCharacterOffset: offset)
      }
    case .ended:
      keyboardRowsStack.suppressesNewTouches = false
      setKeyLabelsFaded(false)
      // The host reports the new cursor late; the drag's own model says where it is unless
      // the drag crossed a paragraph boundary into text the model hasn't seen yet.
      if didLoadTypingEngine {
        if let cursor = trackpadCursor, !trackpadLeftKnownText {
          typingEngine?.session.resync(before: cursor.before, preservingTruncation: cursor.isAtStart)
        } else if let before = textDocumentProxy.documentContextBeforeInput {
          typingEngine?.session.resync(before: before)
        } else {
          typingEngine?.session.reset()
        }
      }
      if didLoadPinyinEngine {
        if let cursor = trackpadCursor, !trackpadLeftKnownText {
          pinyinEngine?.session.resync(before: cursor.before)
        } else {
          pinyinEngine?.session.resync(before: textDocumentProxy.documentContextBeforeInput ?? "")
        }
      }
      trackpadLeftKnownText = false
      trackpadCursor = nil
      syncShiftWithContextIfNeeded()
      refreshAfterEdit()
    }
  }

  private func makeTrackpadCursor(
    replacingPinyin: (marked: String, committed: String)? = nil
  ) -> TrackpadCursorModel {
    var before = textDocumentProxy.documentContextBeforeInput ?? ""
    // On async hosts, documentContextBeforeInput may still hold the old marked pinyin right
    // after commitPinyinComposition(); replace that suffix so cursor offsets match live text.
    if let replacing = replacingPinyin, !replacing.marked.isEmpty, before.hasSuffix(replacing.marked) {
      before.removeLast(replacing.marked.count)
      before.append(replacing.committed)
    }
    return TrackpadCursorModel(
      before: before,
      after: textDocumentProxy.documentContextAfterInput ?? "",
      // The field's width and font can't be read; body text in a full-width field
      // fits about a character per 10pt.
      wrapWidth: max(20, Int(view.bounds.width / 10))
    )
  }

  private func setKeyLabelsFaded(_ faded: Bool) {
    func visit(_ view: UIView) {
      if let key = view as? KeyButton {
        key.labelsFaded = faded
        return
      }
      view.subviews.forEach(visit)
    }
    visit(keyboardRowsStack)
  }

  // MARK: Emoji key and typing language

  /// Tap opens the emoji panel; a long press offers the typing language and layout, which
  /// keeps the space bar free for the trackpad.
  private func makeEmojiButton() -> KeyButton {
    let button = makeKeyButton(display: nil, imageSystemName: "face.smiling", role: .utility)
    button.accessibilityLabel = "Emoji"
    button.accessibilityHint = "Hold to change the typing language"
    button.addTarget(self, action: #selector(handleEmojiKeyTapped), for: .touchUpInside)
    // Built each time it opens, so the ticks are current.
    button.menu = UIMenu(children: [
      UIDeferredMenuElement.uncached { [weak self] completion in
        completion(self.map { [$0.typingLanguageMenu()] } ?? [])
      }
    ])
    return button
  }

  private var activeTypingLanguageTitle: String {
    if typingSettings.swissFrenchKeys { return "Français (Suisse)" }
    if !typingSettings.typingHelpEnabled { return "Other" }
    switch typingSettings.language {
    case .english: return "English"
    case .german: return "Deutsch"
    case .spanish: return "Español"
    case .french: return "Français"
    case .chinese: return "简体拼音"
    }
  }

  private var activeTypingLayoutTitle: String {
    switch typingSettings.layout {
    case .qwerty: return "QWERTY"
    case .qwertz: return "QWERTZ"
    case .qwertzWithoutUmlauts: return "QWERTZ (no umlaut keys)"
    case .azerty: return "AZERTY"
    }
  }

  private func makeTypingLanguageActions() -> [UIAction] {
    let hasHelp = typingSettings.typingHelpEnabled
    let isSwissFrench = typingSettings.swissFrenchKeys
    func languageAction(_ language: TypingLanguage, _ title: String) -> UIAction {
      UIAction(title: title, state: hasHelp && language == typingSettings.language ? .on : .off) { [weak self] _ in
        self?.pickTypingLanguage(language)
      }
    }
    return [
      languageAction(.english, "English"),
      languageAction(.german, "Deutsch"),
      languageAction(.spanish, "Español"),
      languageAction(.french, "Français"),
      UIAction(title: "Français (Suisse)", state: isSwissFrench ? .on : .off) { [weak self] _ in
        self?.pickSwissFrench()
      },
      languageAction(.chinese, "简体拼音"),
      UIAction(title: "Other (no typing help)", state: hasHelp || isSwissFrench ? .off : .on) { [weak self] _ in
        self?.pickOtherTypingLanguage()
      },
    ]
  }

  private func makeTypingLayoutActions() -> [UIAction] {
    var layouts: [(KeyLayoutKind, String)] = [(.qwerty, "QWERTY"), (.qwertz, "QWERTZ"), (.azerty, "AZERTY")]
    // Only German has umlaut keys to leave out.
    if typingSettings.language == .german || typingSettings.layout == .qwertzWithoutUmlauts {
      layouts.insert((.qwertzWithoutUmlauts, "QWERTZ (no umlaut keys)"), at: 2)
    }
    return layouts.map { layout, title in
      UIAction(title: title, state: layout == typingSettings.layout ? .on : .off) { [weak self] _ in
        self?.pickKeyLayout(layout)
      }
    }
  }

  private func makeTypingLanguageSubmenu() -> UIMenu {
    if #available(iOS 16.0, *) {
      return UIMenu(
        title: "Language",
        subtitle: activeTypingLanguageTitle,
        children: makeTypingLanguageActions()
      )
    }
    return UIMenu(title: "Language", children: makeTypingLanguageActions())
  }

  private func makeTypingLayoutSubmenu() -> UIMenu {
    if #available(iOS 16.0, *) {
      return UIMenu(
        title: "Keyboard Layout",
        subtitle: activeTypingLayoutTitle,
        children: makeTypingLayoutActions()
      )
    }
    return UIMenu(title: "Keyboard Layout", children: makeTypingLayoutActions())
  }

  func typingLanguageMenu() -> UIMenu {
    let hasHelp = typingSettings.typingHelpEnabled
    let aids: [(String, String, Bool)] = [
      ("Swipe typing", TypingSettings.swipeKey, typingSettings.swipeEnabled),
      ("Smart key targets", TypingSettings.smartTargetsKey, typingSettings.smartTargetsEnabled),
      ("Autocorrect", TypingSettings.autocorrectKey, typingSettings.autocorrectEnabled),
    ]
    let aidActions = aids.map { title, key, isOn in
      UIAction(title: title, state: isOn ? .on : .off) { [weak self] _ in
        self?.setTypingAid(key, enabled: !isOn)
      }
    }
    var sections: [UIMenu] = [
      UIMenu(title: "", options: .displayInline, children: makeTypingLanguageActions()),
    ]
    if !typingSettings.language.composesReadings {
      sections.append(UIMenu(title: "", options: .displayInline, children: makeTypingLayoutActions()))
    }
    // The switches have nothing to switch without typing help.
    sections.append(UIMenu(title: "", options: .displayInline, children: hasHelp ? aidActions : []))
    return UIMenu(title: "Typing", options: .displayInline, children: sections)
  }

  private func setTypingAid(_ key: String, enabled: Bool) {
    typingDefaults?.set(enabled ? "1" : "0", forKey: key)
    reloadTypingSettings()
    if didLoadTypingEngine { typingEngine?.session.policy = fieldPolicy }
    if didLoadPinyinEngine, let engine = pinyinEngine {
      engine.decoder.parameters.allowsSlips = typingSettings.autocorrectEnabled
      engine.session.invalidateCache()
      refreshSuggestions()
    }
  }

  private func pickTypingLanguage(_ language: TypingLanguage) {
    TypingSettings.store(language: language, in: typingDefaults)
    reloadTypingSettings()
  }

  private func pickSwissFrench() {
    TypingSettings.storeSwissFrench(in: typingDefaults)
    reloadTypingSettings()
  }

  private func pickOtherTypingLanguage() {
    TypingSettings.storeOtherLanguage(in: typingDefaults)
    reloadTypingSettings()
  }

  private func pickKeyLayout(_ layout: KeyLayoutKind) {
    TypingSettings.store(layout: layout, in: typingDefaults)
    reloadTypingSettings()
  }

  @objc private func handleEmojiKeyTapped() {
    guard !trackpadGesture.isTracking else { return }
    commitPendingRollover()
    playKeyClick()
    if isEmojiSearching {
      endEmojiSearch()
    } else {
      showEmojiPanel()
    }
  }

  private func loadedEmojiCatalog() -> EmojiCatalog? {
    if didLoadEmojiCatalog { return emojiCatalog }
    didLoadEmojiCatalog = true
    guard let resources = Self.typingResourcesOverride ?? Bundle.main.resourceURL else { return nil }
    emojiCatalog = EmojiCatalog(
      url: resources.appendingPathComponent("emoji.bin"), isDrawable: EmojiDrawability.canDraw
    )
    let storage = hasFullAccess ? KeyboardHandoffProvider.shared.containerURL() : nil
    emojiPreferences = EmojiPreferences(url: storage?.appendingPathComponent("keyboard-emoji.json"))
    return emojiCatalog
  }

  /// Extra keyboard height while the emoji panel or search strip is open.
  /// While searching, the keyboard grows by what the search strip needs beyond the toolbar;
  /// while browsing emoji in portrait on phones, it grows slightly to fit four spacious rows
  /// beneath the search bar and section header, matching native iOS (unless the suggestion
  /// row already adds that space to `contentHeight`).
  private var emojiExtraHeight: CGFloat {
    if isEmojiSearching {
      return max(0, EmojiPanelView.searchHeight - (contentHeight - keyboardRowsHeight - metrics.bottomPadding))
    }
    if isEmojiPanelShown, metrics.addsEmojiPortraitExtraHeight {
      return max(0, EmojiPanelView.portraitExtraHeight - (showsSuggestionRow ? Metrics.suggestionRowHeight : 0))
    }
    return 0
  }

  private var keyboardRowsHeight: CGFloat { 4 * metrics.keyHeight + 3 * metrics.rowGap }

  /// Tears down any in-flight key touch state (repeating delete, swipe, popups, trackpad)
  /// before hiding or dismissing the key rows so background timers or swipes never fire into
  /// the document.
  private func resetKeyInteractionState() {
    keyPopup.hide()
    accentPopup.hide()
    accentKey = nil
    swipeRecognizer.isEnabled = false
    swipeRecognizer.isEnabled = true
    swipeTrail.show([], color: Palette.accent)
    clearTouchTrackingState()
    cancelDeleteLongPress()
    teardownTrackpad()
  }

  private func syncEmojiChromeVisibility() {
    let hidesTopChrome = isEmojiPanelShown
    topBar.alpha = hidesTopChrome ? 0 : 1
    topBar.isUserInteractionEnabled = !hidesTopChrome
    topBar.accessibilityElementsHidden = hidesTopChrome
    suggestionBar.alpha = hidesTopChrome ? 0 : 1
    suggestionBar.isUserInteractionEnabled = !hidesTopChrome
    suggestionBar.accessibilityElementsHidden = hidesTopChrome

    let hidesKeys = isEmojiPanelShown && !isEmojiSearching
    keyboardRowsStack.alpha = hidesKeys ? 0 : 1
    keyboardRowsStack.isUserInteractionEnabled = !hidesKeys
    keyboardRowsStack.accessibilityElementsHidden = hidesKeys
    refreshMicKey()
  }

  private func showEmojiPanel() {
    guard !isEmojiPanelShown, let catalog = loadedEmojiCatalog(), let preferences = emojiPreferences else { return }
    let panel: EmojiPanelView
    if let existing = emojiPanel {
      panel = existing
      panel.language = typingSettings.language
    } else {
      panel = EmojiPanelView(catalog: catalog, preferences: preferences, language: typingSettings.language)
      panel.delegate = self
      panel.translatesAutoresizingMaskIntoConstraints = false
      emojiPanel = panel
    }
    resetKeyInteractionState()
    isEmojiPanelShown = true
    view.addSubview(panel)
    syncEmojiChromeVisibility()
    layoutEmojiPanel()
    applyKeyboardHeight()
    // Off-window (headless tests) didMoveToWindow() did not run; on-window it already reloaded.
    if panel.window == nil { panel.reloadRecents() }
  }

  /// While browsing, the panel takes over the full keyboard surface; while searching, it is
  /// a strip above the letter keys.
  private func layoutEmojiPanel() {
    guard let panel = emojiPanel, panel.superview != nil else { return }
    NSLayoutConstraint.deactivate(emojiPanelConstraints)
    if isEmojiSearching {
      emojiPanelConstraints = [
        panel.leadingAnchor.constraint(equalTo: view.leadingAnchor),
        panel.trailingAnchor.constraint(equalTo: view.trailingAnchor),
        panel.bottomAnchor.constraint(equalTo: keyboardRowsStack.topAnchor),
        panel.heightAnchor.constraint(equalToConstant: EmojiPanelView.searchHeight),
      ]
    } else {
      emojiPanelConstraints = [
        panel.leadingAnchor.constraint(equalTo: view.leadingAnchor),
        panel.trailingAnchor.constraint(equalTo: view.trailingAnchor),
        panel.topAnchor.constraint(equalTo: view.topAnchor),
        panel.bottomAnchor.constraint(equalTo: view.bottomAnchor),
      ]
    }
    NSLayoutConstraint.activate(emojiPanelConstraints)
  }

  private func hideEmojiPanel() {
    guard isEmojiPanelShown else { return }
    if isEmojiSearching {
      resetKeyInteractionState()
      isEmojiSearching = false
      emojiPanel?.endSearch()
    }
    isEmojiPanelShown = false
    emojiPanel?.removeFromSuperview()
    syncEmojiChromeVisibility()
    applyKeyboardHeight()
    if !didDisappear { refreshAfterEdit() }
  }

  private func beginEmojiSearch() {
    guard isEmojiPanelShown, !isEmojiSearching, let panel = emojiPanel else { return }
    isEmojiSearching = true
    panel.beginSearch()
    syncEmojiChromeVisibility()
    if layoutMode != .letters { returnToLetters() }
    refreshReturnKey()
    layoutEmojiPanel()
    applyKeyboardHeight()
    view.setNeedsLayout()
  }

  private func endEmojiSearch() {
    guard isEmojiSearching, let panel = emojiPanel else { return }
    resetKeyInteractionState()
    isEmojiSearching = false
    panel.endSearch()
    syncEmojiChromeVisibility()
    refreshReturnKey()
    layoutEmojiPanel()
    applyKeyboardHeight()
    view.setNeedsLayout()
  }

  // MARK: Number pad

  private var wantsNumberPad: Bool {
    switch textDocumentProxy.keyboardType ?? .default {
    case .numberPad, .decimalPad, .phonePad, .asciiCapableNumberPad: return true
    default: return false
    }
  }

  /// Apple's pad for number fields: 1–9, then the field's own key (decimal point, or + on
  /// the phone pad), 0 and delete. The globe key shares the bottom-left cell when iOS asks
  /// for one, since a pad has no other row to put it in.
  private func buildNumberPad() {
    numberPadStack.arrangedSubviews.forEach { view in
      numberPadStack.removeArrangedSubview(view)
      view.removeFromSuperview()
    }
    func padKey(_ title: String) -> KeyButton {
      let key = makeKeyButton(display: title, output: title, role: .utility)
      key.titleLabel?.font = UIFont.systemFont(ofSize: 25, weight: .regular)
      key.titleBaselineFromCenter = nil
      key.addTarget(self, action: #selector(handlePadKeyTapped(_:)), for: .touchUpInside)
      return key
    }
    func padRow(_ keys: [UIView]) {
      let row = UIStackView(arrangedSubviews: keys)
      row.axis = .horizontal
      row.spacing = metrics.keyGap
      row.distribution = .fillEqually
      row.translatesAutoresizingMaskIntoConstraints = false
      numberPadStack.addArrangedSubview(row)
    }
    for digits in ["123", "456", "789"] { padRow(digits.map { padKey(String($0)) }) }

    var corner: [UIView] = []
    if needsInputModeSwitchKey { corner.append(makeNextKeyboardButton()) }
    switch textDocumentProxy.keyboardType ?? .default {
    case .decimalPad:
      corner.append(padKey(Locale.current.decimalSeparator ?? "."))
    case .phonePad:
      let plus = padKey("+")
      plus.alternates = ["*", "#", ",", ";"]
      let hold = UILongPressGestureRecognizer(target: self, action: #selector(handleAccentHold(_:)))
      hold.minimumPressDuration = 0.4
      plus.addGestureRecognizer(hold)
      corner.append(plus)
    default:
      break
    }
    let cornerCell: UIView
    if corner.isEmpty {
      cornerCell = UIView()
    } else {
      let stack = UIStackView(arrangedSubviews: corner)
      stack.axis = .horizontal
      stack.spacing = metrics.keyGap
      stack.distribution = .fillEqually
      cornerCell = stack
    }
    padRow([cornerCell, padKey("0"), makeBackspaceButton()])
    builtNumberPadType = textDocumentProxy.keyboardType
  }

  @objc private func handlePadKeyTapped(_ sender: KeyButton) {
    guard !trackpadGesture.isTracking, let output = sender.output else { return }
    playKeyClick()
    typeText(output)
    refreshAfterEdit()
  }

  private func makeBackspaceButton() -> KeyButton {
    let backspace = makeKeyButton(display: nil, imageSystemName: "delete.left", role: .utility)
    backspace.imageOffsetY = metrics.keycaps.edgeGlyphOffset
    backspace.accessibilityLabel = "delete"
    backspace.addTarget(self, action: #selector(handleBackspaceTapped(_:forEvent:)), for: .touchUpInside)
    backspace.addTarget(self, action: #selector(handleBackspaceDown(_:)), for: .touchDown)
    backspace.addTarget(self, action: #selector(handleBackspaceReleased(_:)), for: [.touchUpOutside, .touchCancel])
    let longPress = UILongPressGestureRecognizer(
      target: self,
      action: #selector(handleBackspaceLongPress(_:))
    )
    longPress.minimumPressDuration = 0.42
    backspace.addGestureRecognizer(longPress)
    return backspace
  }
  private var builtNumberPadType: UIKeyboardType?

  /// (row width − (n − 1) gaps) / n for the n keys of the widest letter row.
  private func refreshLetterWidthGuide() {
    let columns = CGFloat(letterColumns)
    letterWidthGuideConstraint?.isActive = false
    let constraint = letterWidthGuide.widthAnchor.constraint(
      equalTo: keyboardRowsStack.widthAnchor,
      multiplier: 1 / columns,
      constant: -(columns - 1) / columns * metrics.keyGap
    )
    constraint.isActive = true
    letterWidthGuideConstraint = constraint
  }

  private func buildKeyboardIfNeeded() {
    guard !didBuildKeyboard else {
      refreshVisibleKeyboardMode()
      return
    }
    didBuildKeyboard = true
    rebuildKeyboard()
  }

  // (display, output): the quote keys show curly marks and insert straight ones, which
  // smartQuoteSubstitution turns into context-aware curly quotes.
  private static let numberRows: [[(display: String, output: String)]] = [
    "1234567890".map { (String($0), String($0)) },
    ["-", "/", ":", ";", "(", ")", "$", "&", "@"].map { ($0, $0) } + [("\u{201D}", "\"")],
  ]
  private static let symbolRows: [[(display: String, output: String)]] = [
    ["[", "]", "{", "}", "#", "%", "^", "*", "+", "="].map { ($0, $0) },
    ["_", "\\", "|", "~", "<", ">", "\u{20AC}", "\u{00A3}", "\u{00A5}", "\u{2022}"].map { ($0, $0) },
  ]
  private static let punctuationRow: [(display: String, output: String)] = [
    (".", "."), (",", ","), ("?", "?"), ("!", "!"), ("\u{2019}", "'"),
  ]

  private func rebuildKeyboard() {
    keyPopup.hide()
    accentPopup.hide()
    accentKey = nil
    cancelDeleteLongPress()
    teardownTrackpad()
    swipeTrail.show([], color: Palette.accent)
    clearTouchTrackingState()
    for stack in [keyboardRowsStack, lettersRowsStack, numbersRowsStack, symbolsRowsStack, numberPadStack] {
      stack.arrangedSubviews.forEach { view in
        stack.removeArrangedSubview(view)
        view.removeFromSuperview()
      }
    }

    characterButtons.removeAll()
    letterButtonsByCode.removeAll()
    hitTargets = nil
    swipeDecoder = nil
    geometrySize = .zero
    globeButton = nil
    emojiButton = nil
    micButton = nil
    shortcutButtons.removeAll()
    bottomRowConstraints = BottomRowConstraints()
    appliedBottomRowLayout = nil
    appliedReturnKeyState = nil
    keysBuiltWithGlobe = needsInputModeSwitchKey
    shiftButton = nil
    modeButton = nil
    spaceButton = nil
    returnButton = nil

    // Pages first: key widths are constraints on keyWidthGuide, which can only be
    // activated once a row shares an ancestor with it.
    keyboardRowsStack.addArrangedSubview(lettersRowsStack)
    keyboardRowsStack.addArrangedSubview(numbersRowsStack)
    keyboardRowsStack.addArrangedSubview(symbolsRowsStack)
    keyboardRowsStack.addArrangedSubview(numberPadStack)
    numberPadStack.isHidden = true

    refreshLetterWidthGuide()
    let letters = letterRows.map { row in row.map { (display: String($0), output: String($0)) } }
    addCharacterRow(letters[0], to: lettersRowsStack, isLetters: true)
    addCharacterRow(letters[1], to: lettersRowsStack, isLetters: true)
    addLettersThirdRow(letters[2], to: lettersRowsStack)
    addMainBottomRow(to: keyboardRowsStack)
    refreshVisibleKeyboardMode()
    refreshShiftState()
  }

  /// A width of `keys` letter keys plus `gaps` key gaps.
  private func widthOfKeys(
    _ view: UIView,
    keys: CGFloat,
    gaps: CGFloat = 0,
    priority: UILayoutPriority = .required,
    letters: Bool = false
  ) -> NSLayoutConstraint {
    let constraint = view.widthAnchor.constraint(
      equalTo: (letters ? letterWidthGuide : keyWidthGuide).widthAnchor,
      multiplier: keys,
      constant: gaps * metrics.keyGap
    )
    constraint.priority = priority
    return constraint
  }

  /// A letter key's width at the current keyboard width, before layout has run.
  private var estimatedKeyWidth: CGFloat {
    let width = lastMetricsWidth > 0 ? lastMetricsWidth : layoutWidth
    return max(0, (width - 2 * metrics.sideMargin - 9 * metrics.keyGap) / 10)
  }

  private func applyRootPadding() {
    // When the toolbar is first, its bounds must include the toolbar buttons' expanded targets.
    let suggestionsFirst = typingSettings.barStyle == .row
    stripTopConstraint?.constant = suggestionsFirst ? 0 : metrics.topPadding
    rootStack.directionalLayoutMargins = NSDirectionalEdgeInsets(
      top: suggestionsFirst ? metrics.topPadding : 0,
      leading: metrics.sideMargin, bottom: metrics.bottomPadding, trailing: metrics.sideMargin
    )
    rootStack.spacing = metrics.stripGapBelow
    // The rows take the padding at the keyboard's sides and bottom, and the half of the
    // gap below the toolbar that is nearer to them. The side margin is a half point, which
    // layout rounds to pixels; one more point reaches the screen edge whatever the scale.
    keyboardRowsStack.touchMargins = UIEdgeInsets(
      top: metrics.stripGapBelow / 2,
      left: metrics.sideMargin + 1,
      bottom: metrics.bottomPadding + 1,
      right: metrics.sideMargin + 1
    )
  }

  private func refreshMetricsIfNeeded() {
    let width = view.bounds.width
    guard width.isFinite, width > 0 else { return }
    // Orientation and the globe key count as well as width: a rotation can lay out at the
    // new width before the size class flips, and needsInputModeSwitchKey can settle late.
    let inputs = layoutInputs(width: width)
    if let appliedLayoutInputs, appliedLayoutInputs.matches(inputs) { return }
    appliedLayoutInputs = inputs
    let widthChanged = abs(width - lastMetricsWidth) > 1
    lastMetricsWidth = width

    let nextMetrics = KeyboardMetrics.current(for: inputs)
    let metricsChanged = nextMetrics != metrics
    if metricsChanged {
      metrics = nextMetrics
      applyRootPadding()
      rootHeightConstraint?.constant = contentHeight
      [keyboardRowsStack, lettersRowsStack, numbersRowsStack, symbolsRowsStack, numberPadStack].forEach {
        $0.spacing = metrics.rowGap
      }
      keyWidthGuideConstraint?.constant = -0.9 * metrics.keyGap
      stripLeadingConstraint?.constant = stripEdgeOffset
      stripTrailingConstraint?.constant = -stripEdgeOffset
    }

    fullAccessPanelGlobeButton?.isHidden = !inputs.homeButton

    guard didBuildKeyboard else { return }
    if metricsChanged || keysBuiltWithGlobe != inputs.homeButton {
      rebuildKeyboard()
    } else if widthChanged {
      // The keys were built against an estimated width (the screen's, before the first
      // layout); their touch targets reach a key's width across the gaps.
      refreshKeyTouchOutsets()
    }
  }

  private var keyTouchOutsets: UIEdgeInsets {
    UIEdgeInsets(top: metrics.rowGap, left: estimatedKeyWidth, bottom: metrics.rowGap, right: estimatedKeyWidth)
  }

  private func refreshKeyTouchOutsets() {
    func visit(_ view: UIView) {
      if let key = view as? KeyButton {
        key.hitTestOutsets = keyTouchOutsets
        return
      }
      view.subviews.forEach(visit)
    }
    visit(keyboardRowsStack)
  }

  private func refreshVisibleKeyboardMode() {
    keyPopup.hide()
    buildPageIfNeeded()
    isNumberPadShown = wantsNumberPad
    if isNumberPadShown, numberPadStack.arrangedSubviews.isEmpty || builtNumberPadType != textDocumentProxy.keyboardType {
      buildNumberPad()
    }
    numberPadStack.isHidden = !isNumberPadShown
    bottomRow?.isHidden = isNumberPadShown
    lettersRowsStack.isHidden = isNumberPadShown || layoutMode != .letters
    numbersRowsStack.isHidden = isNumberPadShown || layoutMode != .numbers
    symbolsRowsStack.isHidden = isNumberPadShown || layoutMode != .symbols
    let modeLabel = layoutMode == .letters ? metrics.keycaps.label123 : metrics.keycaps.labelABC
    modeButton?.setTitle(layoutMode == .letters ? "123" : "ABC", for: .normal)
    modeButton?.accessibilityLabel = layoutMode == .letters ? "numbers" : "letters"
    modeButton?.titleLabel?.font = modeLabel.font
    modeButton?.titleBaselineFromCenter = modeLabel.baseline
    refreshFieldAwareKeys()
  }

  /// The 123 and #+= pages are built the first time they show: built up front, they held
  /// about 2MB of the extension's memory while hidden.
  private func buildPageIfNeeded() {
    switch layoutMode {
    case .numbers where numbersRowsStack.arrangedSubviews.isEmpty:
      addCharacterRow(Self.numberRows[0], to: numbersRowsStack)
      addCharacterRow(Self.numberRows[1], to: numbersRowsStack)
      addPunctuationThirdRow(pageKeyTitle: "#+=", to: numbersRowsStack)
    case .symbols where symbolsRowsStack.arrangedSubviews.isEmpty:
      addCharacterRow(Self.symbolRows[0], to: symbolsRowsStack)
      addCharacterRow(Self.symbolRows[1], to: symbolsRowsStack)
      addPunctuationThirdRow(pageKeyTitle: "123", to: symbolsRowsStack)
    default:
      break
    }
  }

  /// Keyboard types that never expose an emoji key on any page.
  private var fieldDisallowsEmoji: Bool {
    if wantsNumberPad { return true }
    switch textDocumentProxy.keyboardType {
    case .URL?, .emailAddress?, .webSearch?: return true
    default: return false
    }
  }

  private func refreshFieldAwareKeys() {
    if isEmojiPanelShown, fieldDisallowsEmoji {
      hideEmojiPanel()
    }
    if wantsNumberPad != isNumberPadShown
      || (isNumberPadShown && builtNumberPadType != textDocumentProxy.keyboardType)
    {
      // The field changed between a number pad and a full keyboard.
      refreshVisibleKeyboardMode()
      return
    }
    refreshReturnKey()
    refreshBottomRow()
  }

  private var isReturnKeyDisabled: Bool {
    // During emoji search or active pinyin composition, Return always acts (closes search or
    // commits the raw Latin letters) even when a host reports `hasText == false`.
    if isEmojiSearching || pinyinEngine?.session.isComposing == true { return false }
    // A field that hides its text can't show it's empty, so its return key stays usable.
    // Check live `currentContextBeforeCursor` too so a rollover/rapid tap into Return sees text
    // already typed even before the host proxy updates `hasText`.
    return textDocumentProxy.enablesReturnKeyAutomatically == true
      && !textDocumentProxy.hasText
      && currentContextBeforeCursor?.isEmpty != false
      && !fieldHidesItsText
  }

  private func refreshReturnKey() {
    guard let returnButton else { return }
    let style = ReturnKeyStyle.forReturnKeyType(textDocumentProxy.returnKeyType)
    let isDisabled = isReturnKeyDisabled
    let state = ReturnKeyState(style: style, isDisabled: isDisabled)
    guard state != appliedReturnKeyState else { return }
    appliedReturnKeyState = state
    returnButton.setImage(UIImage(systemName: style.symbolName)?.withRenderingMode(.alwaysTemplate), for: .normal)
    returnButton.imageOffsetY = style.glyphOffsetY
    returnButton.accessibilityLabel = style.accessibilityLabel
    // Neither isEnabled (UIKit would dim the glyph on top of Apple's disabled colours) nor
    // isUserInteractionEnabled: KeyboardRowsStack would pass the key over and give its taps
    // to the space or ".com" key beside it. The key keeps its taps; handleReturnTapped
    // ignores them while it's greyed.
    returnButton.accessibilityTraits = isDisabled ? [.button, .notEnabled] : .button
    if isDisabled {
      returnButton.normalBackground = Palette.keyDisabledBackground
      returnButton.pressedBackground = nil
      returnButton.pressedTint = nil
      returnButton.tintColor = Palette.keyDisabledText
    } else if style.isProminent {
      returnButton.normalBackground = Palette.returnKeyProminent
      returnButton.pressedBackground = Palette.keyBackground
      returnButton.pressedTint = Palette.keyText
      returnButton.tintColor = .white
    } else {
      returnButton.normalBackground = Palette.keyBackground
      returnButton.pressedBackground = Palette.keyPressedBackground
      returnButton.pressedTint = nil
      returnButton.tintColor = Palette.keyText
    }
  }

  private func refreshBottomRow() {
    let layout = BottomRowLayout.forKeyboardType(textDocumentProxy.keyboardType, letters: layoutMode == .letters)
    guard layout != appliedBottomRowLayout, shortcutButtons.count == 3, let spaceButton, let returnButton
    else { return }
    appliedBottomRowLayout = layout

    let constraints = bottomRowConstraints
    NSLayoutConstraint.deactivate(constraints.halfWidth + constraints.letterWidth + constraints.sharedWidth)
    for (index, button) in shortcutButtons.enumerated() {
      let value = layout.shortcuts.indices.contains(index) ? layout.shortcuts[index] : nil
      button.output = value
      button.setTitle(value, for: .normal)
      button.isHidden = value == nil
      guard let value else { continue }
      let isDomain = value.count > 1
      button.titleLabel?.font = isDomain ? KeyFont.domainLabel : metrics.keycaps.uppercase
      button.titleBaselineFromCenter = isDomain
        ? metrics.keycaps.domainBaseline
        : KeyFont.shortcutBaseline(for: value, raisesPeriod: layout.raisesPeriod)
      switch layout.shortcutWidth {
      case .shared:
        if index > 0 { constraints.sharedWidth[index - 1].isActive = true }
      case .half:
        constraints.halfWidth[index].isActive = true
      case .letter:
        constraints.letterWidth[index].isActive = true
      }
    }
    let showsEmoji = layout.shortcuts.isEmpty
    emojiButton?.isHidden = !showsEmoji
    // Fields with their own bottom-row keys give them the mic key's room too.
    micButton?.isHidden = !showsEmoji
    NSLayoutConstraint.deactivate(showsEmoji ? emojiKeyConstraints.withoutEmoji : emojiKeyConstraints.withEmoji)
    NSLayoutConstraint.activate(showsEmoji ? emojiKeyConstraints.withEmoji : emojiKeyConstraints.withoutEmoji)
    spaceButton.isHidden = !layout.showsSpace
    returnButton.isHidden = !layout.showsReturn
    constraints.returnWidth?.isActive = !layout.narrowReturn
    constraints.narrowReturnWidth?.isActive = layout.narrowReturn
  }

  /// Every key: the system click (which follows the user's Keyboard Clicks setting) and a
  /// light tap, unless the user turned haptics off in the app.
  private func playKeyClick() {
    keyFeedback.click()
    if typingSettings.hapticsEnabled { keyFeedback.tap() }
  }

  /// A row container, already in `stack` so its keys can be sized against keyWidthGuide.
  private func addRowContainer(to stack: UIStackView) -> UIView {
    let rowContainer = UIView()
    rowContainer.translatesAutoresizingMaskIntoConstraints = false
    stack.addArrangedSubview(rowContainer)
    return rowContainer
  }

  /// One row of equal character keys. Rows shorter than ten keys are centred, which
  /// gives the A row Apple's half-key indent.
  private func addCharacterRow(
    _ keys: [(display: String, output: String)],
    to stack: UIStackView,
    isLetters: Bool = false
  ) {
    let rowContainer = addRowContainer(to: stack)
    let rowStack = makeKeyStack(keys, registersLetters: isLetters)
    rowContainer.addSubview(rowStack)
    NSLayoutConstraint.activate([
      rowStack.centerXAnchor.constraint(equalTo: rowContainer.centerXAnchor),
      widthOfKeys(rowStack, keys: CGFloat(keys.count), gaps: CGFloat(keys.count - 1), letters: isLetters),
      rowStack.topAnchor.constraint(equalTo: rowContainer.topAnchor),
      rowStack.bottomAnchor.constraint(equalTo: rowContainer.bottomAnchor),
    ])
  }

  private func makeKeyStack(
    _ keys: [(display: String, output: String)],
    registersLetters: Bool
  ) -> UIStackView {
    let stack = UIStackView()
    stack.axis = .horizontal
    stack.spacing = metrics.keyGap
    stack.distribution = .fillEqually
    stack.translatesAutoresizingMaskIntoConstraints = false
    for key in keys {
      let button = makeKeyButton(display: key.display, output: key.output, role: .character)
      // The face is a closing quote; what it types depends on the text before it.
      switch key.output {
      case "\"": button.accessibilityLabel = "quotation mark"
      case "'": button.accessibilityLabel = "apostrophe"
      default: break
      }
      button.addTarget(self, action: #selector(handleCharacterKeyTapped(_:forEvent:)), for: .touchUpInside)
      button.addTarget(self, action: #selector(handleCharacterKeyDown(_:forEvent:)), for: .touchDown)
      button.addTarget(self, action: #selector(handleCharacterKeyDragExit(_:)), for: .touchDragExit)
      button.addTarget(self, action: #selector(handleCharacterKeyDragEnter(_:)), for: .touchDragEnter)
      button.addTarget(
        self,
        action: #selector(handleCharacterKeyReleased(_:)),
        for: [.touchUpInside, .touchUpOutside, .touchCancel]
      )
      if registersLetters {
        characterButtons.append(button)
        if let code = key.output.utf16.first { letterButtonsByCode[code] = button }
        if let letter = key.output.first,
          !letterAccents(for: letter).isEmpty
        {
          let hold = UILongPressGestureRecognizer(target: self, action: #selector(handleAccentHold(_:)))
          hold.minimumPressDuration = 0.4
          button.addGestureRecognizer(hold)
        }
      } else {
        let alternates = symbolAlternates(for: key.output)
        if !alternates.isEmpty {
          button.alternates = alternates
          let hold = UILongPressGestureRecognizer(target: self, action: #selector(handleAccentHold(_:)))
          hold.minimumPressDuration = 0.4
          button.addGestureRecognizer(hold)
        }
      }
      stack.addArrangedSubview(button)
    }
    return stack
  }

  private func addLettersThirdRow(_ keys: [(display: String, output: String)], to stack: UIStackView) {
    let shift = makeKeyButton(display: nil, imageSystemName: "shift", role: .utility)
    shift.imageOffsetY = metrics.keycaps.edgeGlyphOffset
    shift.addTarget(self, action: #selector(handleShiftTapped(_:forEvent:)), for: .touchUpInside)
    shift.addTarget(self, action: #selector(handleShiftDown(_:)), for: .touchDown)
    shift.addTarget(self, action: #selector(handleShiftReleased(_:)), for: [.touchUpOutside, .touchCancel])
    shiftButton = shift
    addThirdRow(leadingKey: shift, keys: makeKeyStack(keys, registersLetters: true), to: stack, isLetters: true)
  }

  private func addPunctuationThirdRow(pageKeyTitle: String, to stack: UIStackView) {
    let pageKey = makeKeyButton(display: pageKeyTitle, role: .utility)
    pageKey.accessibilityLabel = pageKeyTitle == "#+=" ? "more symbols" : "numbers"
    if pageKeyTitle == "#+=" {
      pageKey.titleLabel?.font = KeyFont.moreSymbolsLabel
      pageKey.titleBaselineFromCenter = KeyFont.moreSymbolsBaseline
    } else {
      pageKey.titleLabel?.font = KeyFont.pageLabel
    }
    pageKey.addTarget(self, action: #selector(handlePageKeyTapped(_:forEvent:)), for: .touchUpInside)
    pageKey.addTarget(self, action: #selector(handlePageKeyDown(_:)), for: .touchDown)
    pageKey.addTarget(self, action: #selector(handlePageKeyReleased(_:)), for: [.touchUpOutside, .touchCancel])
    addThirdRow(
      leadingKey: pageKey, keys: makeKeyStack(Self.punctuationRow, registersLetters: false), to: stack
    )
  }

  /// Row 3 of every page: a function key at each edge and seven letter widths of keys
  /// centred between them, so Z sits under S and the five symbol keys span Z…M.
  private func addThirdRow(
    leadingKey: KeyButton, keys: UIStackView, to stack: UIStackView, isLetters: Bool = false
  ) {
    let rowContainer = addRowContainer(to: stack)

    let backspace = makeBackspaceButton()

    for item in [leadingKey, keys, backspace] {
      rowContainer.addSubview(item)
      item.topAnchor.constraint(equalTo: rowContainer.topAnchor).isActive = true
      item.bottomAnchor.constraint(equalTo: rowContainer.bottomAnchor).isActive = true
    }
    let span = isLetters ? CGFloat(keys.arrangedSubviews.count) : 7
    NSLayoutConstraint.activate([
      leadingKey.leadingAnchor.constraint(equalTo: rowContainer.leadingAnchor),
      widthOfKeys(leadingKey, keys: metrics.functionKeys, gaps: metrics.functionGaps),
      backspace.trailingAnchor.constraint(equalTo: rowContainer.trailingAnchor),
      widthOfKeys(backspace, keys: metrics.functionKeys, gaps: metrics.functionGaps),
      keys.centerXAnchor.constraint(equalTo: rowContainer.centerXAnchor),
      // The symbol pages' five keys span seven ten-key widths; letter rows match their key count.
      widthOfKeys(keys, keys: span, gaps: span - 1, letters: isLetters),
    ])
  }

  /// 123 · (globe) · space · field keys · return. Widths follow Apple's: 123 ends under Z
  /// and return starts under M; the field keys and return change with the keyboard type.
  private func addMainBottomRow(to stack: UIStackView) {
    let row = UIStackView()
    row.axis = .horizontal
    row.spacing = metrics.keyGap
    row.translatesAutoresizingMaskIntoConstraints = false
    stack.addArrangedSubview(row)
    // The shared bottom row sits outside the three-row page. All four split the height
    // left after the three gaps, including when the host limits the keyboard's height.
    let height = row.heightAnchor.constraint(
      equalTo: stack.heightAnchor, multiplier: 0.25, constant: -0.75 * metrics.rowGap
    )
    height.priority = UILayoutPriority(999) // The number pad hides this row.
    height.isActive = true
    bottomRow = row

    let modeButton = makeKeyButton(display: layoutMode == .letters ? "123" : "ABC", role: .utility)
    modeButton.addTarget(self, action: #selector(handleModeKeyTapped(_:forEvent:)), for: .touchUpInside)
    modeButton.addTarget(self, action: #selector(handleModeKeyDown(_:)), for: .touchDown)
    modeButton.addTarget(self, action: #selector(handleModeKeyReleased(_:)), for: [.touchUpOutside, .touchCancel])
    self.modeButton = modeButton

    // After 123, as Apple's; with it showing, 123 and the globe share one 123 width.
    let globeButton = makeNextKeyboardButton()
    self.globeButton = globeButton

    let emojiButton = makeEmojiButton()
    self.emojiButton = emojiButton

    let spaceButton = makeKeyButton(display: nil, role: .utility)
    // Tap, hold-for-trackpad and swipe are told apart by TrackpadGesture, so the space bar
    // reports every touch phase rather than a tap.
    spaceButton.addTarget(self, action: #selector(handleSpaceTouch(_:forEvent:)), for: .allTouchEvents)
    spaceButton.addTarget(self, action: #selector(handleSpaceActivation(_:forEvent:)), for: .touchUpInside)
    spaceButton.accessibilityAction = { [weak self] in
      guard let self, !self.trackpadGesture.isTracking else { return }
      self.handleSpaceTapped()
    }
    spaceButton.setContentHuggingPriority(UILayoutPriority(1), for: .horizontal)
    spaceButton.setContentCompressionResistancePriority(UILayoutPriority(1), for: .horizontal)
    // Blank, as Apple's is; the OpenWhispr logo sits in the dictation pill.
    spaceButton.accessibilityLabel = "space"
    self.spaceButton = spaceButton

    let shortcuts = (0..<3).map { _ in
      let button = makeKeyButton(display: nil, role: .utility)
      button.addTarget(self, action: #selector(handleShortcutTapped(_:forEvent:)), for: .touchUpInside)
      button.addTarget(self, action: #selector(handleOtherKeyDown(_:)), for: .touchDown)
      button.addTarget(self, action: #selector(handleOtherKeyReleased(_:)), for: [.touchUpOutside, .touchCancel])
      return button
    }
    shortcutButtons = shortcuts

    let returnButton = makeKeyButton(display: nil, imageSystemName: "return.left", role: .utility)
    returnButton.addTarget(self, action: #selector(handleReturnTapped(_:forEvent:)), for: .touchUpInside)
    returnButton.addTarget(self, action: #selector(handleOtherKeyDown(_:)), for: .touchDown)
    returnButton.addTarget(self, action: #selector(handleOtherKeyReleased(_:)), for: [.touchUpOutside, .touchCancel])
    self.returnButton = returnButton

    let micButton = metrics.micKey ? makeMicButton() : nil
    self.micButton = micButton

    ([modeButton, globeButton, emojiButton, spaceButton] + shortcuts + [micButton, returnButton].compactMap { $0 })
      .forEach(row.addArrangedSubview)

    // Keys that can hide in the stack get 999 widths, so the stack's own zero-width
    // hiding constraint wins without a conflict.
    let hideable = UILayoutPriority.required - 1
    let halfBottomKey = { (view: UIView) in
      self.widthOfKeys(
        view, keys: self.metrics.bottomKeys / 2, gaps: (self.metrics.bottomGaps - 1) / 2, priority: hideable
      )
    }
    bottomRowConstraints = BottomRowConstraints(
      halfWidth: shortcuts.map(halfBottomKey),
      letterWidth: shortcuts.map { widthOfKeys($0, keys: metrics.searchShortcutKeys, priority: hideable) },
      sharedWidth: shortcuts.dropFirst().map {
        let constraint = $0.widthAnchor.constraint(equalTo: shortcuts[0].widthAnchor)
        constraint.priority = hideable
        return constraint
      },
      returnWidth: widthOfKeys(
        returnButton, keys: metrics.returnKeys ?? metrics.bottomKeys,
        gaps: metrics.returnGaps ?? metrics.bottomGaps, priority: hideable
      ),
      narrowReturnWidth: widthOfKeys(
        returnButton, keys: metrics.narrowReturnKeys, gaps: metrics.narrowReturnGaps, priority: hideable
      )
    )
    // Apple's: 123 and emoji share the old 123 width (Face ID phones); with the globe the
    // three sit side by side, the emoji key one letter wide where Apple's mic is (SE).
    // Fields with their own bottom-row keys (URL, email, search) get no emoji key, and 123
    // takes the room back.
    let globe = needsInputModeSwitchKey
    emojiKeyConstraints = (
      withEmoji: [
        halfBottomKey(modeButton),
        globe ? widthOfKeys(emojiButton, keys: 1, priority: hideable) : halfBottomKey(emojiButton),
      ],
      withoutEmoji: [
        globe
          ? halfBottomKey(modeButton)
          : widthOfKeys(modeButton, keys: metrics.bottomKeys, gaps: metrics.bottomGaps, priority: hideable)
      ]
    )
    halfBottomKey(globeButton).isActive = true
    if let micButton {
      widthOfKeys(micButton, keys: 1, priority: hideable).isActive = true
      refreshMicKey()
    }
  }

  private var isMicKeyDisabled: Bool {
    if isEmojiSearching { return true }
    if dictationLinkHosting?.view.isUserInteractionEnabled == true { return false }
    return (recordButton.actions(forTarget: self, forControlEvent: .touchUpInside) ?? []).isEmpty
  }

  private func refreshMicKey() {
    guard let micButton else { return }
    let isDisabled = isMicKeyDisabled
    // Keep isEnabled/isUserInteractionEnabled true so KeyboardRowsStack never leaks taps on
    // a greyed mic key to Space or Return, matching refreshReturnKey().
    micButton.accessibilityTraits = isDisabled ? [.button, .notEnabled] : .button
    if isDisabled {
      micButton.normalBackground = Palette.keyDisabledBackground
      micButton.pressedBackground = nil
      micButton.tintColor = Palette.keyDisabledText
      micButton.accessibilityLabel = "Dictate"
      micButton.accessibilityHint = nil
    } else {
      micButton.normalBackground = Palette.keyBackground
      micButton.pressedBackground = Palette.keyPressedBackground
      micButton.tintColor = Palette.keyText
      switch pillTitle {
      case "Insert dictation", "Turn on Full Access":
        micButton.accessibilityLabel = pillTitle
      default:
        micButton.accessibilityLabel = "Dictate"
      }
      micButton.accessibilityHint = recordButton.accessibilityHint
    }
  }

  private func refreshRecordButtonIfMeetingChanged() {
    if hasFullAccess, isRecordButtonAtRest, KeyboardHandoffProvider.shared.isMeetingRecording() != micDrawnForMeeting {
      refreshRecordButton()
    }
  }

  private func makeMicButton() -> KeyButton {
    let button = makeKeyButton(display: nil, imageSystemName: "mic", role: .utility)
    button.accessibilityLabel = "Dictate"
    button.addTarget(self, action: #selector(handleMicKeyDown(_:)), for: .touchDown)
    button.addTarget(self, action: #selector(handleMicKeyDragExit(_:)), for: .touchDragExit)
    button.addTarget(self, action: #selector(handleMicKeyCancelled(_:)), for: [.touchUpOutside, .touchCancel])
    button.addTarget(self, action: #selector(handleMicKeyTapped(_:forEvent:)), for: .touchUpInside)
    return button
  }

  /// The mic key is the dictation pill under another finger: each touch goes to whatever the
  /// pill would do with it now (start, insert a held dictation, ask for Full Access).
  @objc private func handleMicKeyDown(_ sender: KeyButton) {
    guard !trackpadGesture.isTracking else { return }
    refreshRecordButtonIfMeetingChanged()
    guard !isMicKeyDisabled else { return }
    handleOtherKeyDown(sender)
    performPillActions(for: .touchDown)
  }

  /// What the pill has registered for `event` right now, dispatched directly without reflection.
  private func performPillActions(for event: UIControl.Event) {
    for action in recordButton.actions(forTarget: self, forControlEvent: event) ?? [] {
      switch action {
      case "handleFullAccessPillTapped": handleFullAccessPillTapped()
      case "handleInsertHeldTapped": handleInsertHeldTapped()
      case "handleMeetingRecordingTapped": handleMeetingRecordingTap(playsFeedback: false)
      case "handleDarwinRecordTapped": handleDarwinRecordTap(playsFeedback: false)
      case "handleDirectRecordTapped": handleDirectRecordTap(playsFeedback: false)
      case "handleDirectRecordTouchDown": handleDirectRecordTouchDown()
      case "handleDirectRecordTouchCancel": handleDirectRecordTouchCancel()
      default: assertionFailure("Unhandled recordButton action: \(action)")
      }
    }
  }

  @objc private func handleMicKeyDragExit(_ sender: KeyButton) {
    performPillActions(for: .touchCancel)
  }

  @objc private func handleMicKeyCancelled(_ sender: KeyButton) {
    handleOtherKeyReleased(sender)
    performPillActions(for: .touchCancel)
  }

  private func showMicOpenAppFallback() {
    if isRecordButtonAtRest || pillOpensApp {
      showIssueState(title: "Open OpenWhispr")
    }
  }

  @objc private func handleMicKeyTapped(_ sender: KeyButton, forEvent event: UIEvent? = nil) {
    let playedOnDown = keysPlayedOnTouch.remove(ObjectIdentifier(sender)) != nil
    guard !trackpadGesture.isTracking else { return }
    if !playedOnDown {
      // Allow touch-free (VoiceOver/Switch Control) activation; drop physical touches whose
      // down was suppressed by trackpad mode or a disabled mic key.
      guard event?.allTouches?.isEmpty != false else { return }
      refreshRecordButtonIfMeetingChanged()
      guard !isMicKeyDisabled else { return }
      commitPendingRollover()
      playKeyClick()
    } else {
      guard !isMicKeyDisabled else { return }
    }
    // The pill opens the app through the link laid over it, which a key can't press.
    guard dictationLinkHosting?.view.isUserInteractionEnabled == true else {
      performPillActions(for: .touchUpInside)
      return
    }
    if micBlockedByMeeting(playsFeedback: false) { return }
    guard let openURLAction, let url = dictationWakeURL ?? makeKeyboardWakeURL(intent: "dictation") else {
      logRecordMarker("handleMicKeyTapped.noOpener")
      showMicOpenAppFallback()
      return
    }
    isAgentRecordingActive = false
    KeyboardHandoffProvider.shared.markHandoffIntent(agent: false)
    openURLAction(url) { [weak self] accepted in
      guard !accepted, let self else { return }
      self.logRecordMarker("handleMicKeyTapped.refused")
      self.showMicOpenAppFallback()
    }
  }

  private func makeNextKeyboardButton() -> KeyButton {
    let button = makeKeyButton(display: nil, imageSystemName: "globe", role: .utility)
    button.accessibilityLabel = "Next keyboard"
    button.isHidden = !needsInputModeSwitchKey
    button.addTarget(self, action: #selector(handleNextKeyboardTapped), for: .touchUpInside)
    button.addTarget(
      self,
      action: #selector(handleInputModeListButton(_:forEvent:)),
      for: .allTouchEvents
    )
    return button
  }

  private func makeKeyButton(
    display: String?,
    output: String? = nil,
    imageSystemName: String? = nil,
    role: KeyRole
  ) -> KeyButton {
    let button = KeyButton(type: .custom)
    button.translatesAutoresizingMaskIntoConstraints = false
    button.output = output
    // Each key's target reaches across the gaps, Apple's half-key indent on the A row and
    // the keyboard's padding, so no gap or pixel-rounding sliver is dead;
    // KeyboardRowsStack gives every touch to the nearest key.
    button.hitTestOutsets = keyTouchOutsets
    button.layer.cornerRadius = metrics.keyCornerRadius
    button.layer.cornerCurve = .continuous

    // One colour for every key, as Apple's; no shadow. Character keys show a pop-up
    // instead of a pressed colour.
    button.normalBackground = Palette.keyBackground
    button.pressedBackground = role == .character ? nil : Palette.keyPressedBackground
    button.setTitleColor(Palette.keyText, for: .normal)

    if let display {
      button.setTitle(display, for: .normal)
      button.titleLabel?.font = role == .character ? metrics.keycaps.character(display) : metrics.keycaps.label123.font
      button.titleBaselineFromCenter =
        role == .character ? KeyFont.baseline(for: display) : metrics.keycaps.label123.baseline
    }

    if let imageSystemName {
      let image = UIImage(systemName: imageSystemName)?
        .withRenderingMode(.alwaysTemplate)
      button.setImage(image, for: .normal)
      button.tintColor = Palette.keyText
      button.imageView?.contentMode = .scaleAspectFit
      button.setPreferredSymbolConfiguration(KeyFont.glyph, forImageIn: .normal)
    }

    return button
  }

  private func refreshShiftState() {
    guard layoutMode == .letters else { return }

    for button in characterButtons {
      guard let output = button.output else { continue }
      let isLetter = output.first?.isLetter == true
      button.setTitle(isShiftEnabled && isLetter ? output.uppercased() : output, for: .normal)
      button.titleLabel?.font = (isShiftEnabled || !isLetter) ? metrics.keycaps.uppercase : metrics.keycaps.lowercase
      button.titleBaselineFromCenter =
        KeyFont.characterBaseline + (isShiftEnabled || !isLetter ? 0 : metrics.keycaps.lowercaseBaselineShift)
    }

    // Apple changes only the glyph; the key keeps its colour.
    let shiftImage = isCapsLocked
      ? CachedImages.capslockFill
      : (isShiftEnabled ? CachedImages.shiftFill : CachedImages.shift)
    shiftButton?.setImage(shiftImage, for: .normal)
    shiftButton?.imageOffsetY = isCapsLocked ? KeyFont.capsLockGlyphOffset : metrics.keycaps.edgeGlyphOffset
    shiftButton?.accessibilityLabel = isCapsLocked ? "caps lock" : "shift"
    shiftButton?.accessibilityTraits = isShiftEnabled ? [.button, .selected] : .button
  }

  private func syncShiftWithContextIfNeeded() {
    guard layoutMode == .letters && !isCapsLocked else { return }
    // A field with text that reports none around the cursor hides it: leave shift as it is
    // rather than capitalising mid-word.
    let proxy = textDocumentProxy
    if proxy.documentContextBeforeInput == nil && proxy.documentContextAfterInput == nil
      && (proxy.hasText || fieldHidesItsText)
    {
      return
    }

    let shouldEnableShift = shouldAutoCapitalize()
    if shouldEnableShift != isShiftEnabled {
      isShiftEnabled = shouldEnableShift
      refreshShiftState()
    }
  }

  /// Follows the field's autocapitalization type, as Apple's keyboard does (URL and email
  /// fields start lowercase).
  private func shouldAutoCapitalize() -> Bool {
    // Pinyin is typed in lower case; shift is for a Latin capital.
    if canComposePinyinHere { return false }
    return fieldCapitalization.capitalizesNext(after: currentContextBeforeCursor)
  }

  private var fieldCapitalization: AutoCapitalization {
    switch textDocumentProxy.autocapitalizationType ?? .sentences {
    case .none: return .none
    case .words: return .words
    case .allCharacters: return .allCharacters
    default: return .sentences
    }
  }

  /// Text before the cursor, preferring the loaded session's live buffer over the host proxy
  /// (which can lag behind rapid edits). Uses `typingEngine` directly so reading context in
  /// `viewWillAppear` never loads the engine early, and falls back to the proxy when the field
  /// changed, a long document's trimmed `tail` empties, or typing help is inactive.
  private var currentContextBeforeCursor: String? {
    if didLoadTypingEngine, currentDocumentID == typingDocument,
       let session = typingEngine?.session, session.policy != .none,
       !session.tail.isEmpty || !session.tailTruncated {
      return session.tail
    }
    return textDocumentProxy.documentContextBeforeInput
  }

  private func startDeleteRepeating() {
    stopDeleteRepeating()
    // Touch-down already deleted the first character; repeating continues from the second.
    deleteRepeatCount = 1
    performRepeatingDelete()
  }

  private func stopDeleteRepeating() {
    deleteRepeatTimer?.invalidate()
    deleteRepeatTimer = nil
    deleteRepeatCount = 0
    lastDeleteRepeatInterval = nil
  }

  private func cancelDeleteLongPress() {
    isDeleteLongPressActive = false
    activeDeleteLongPressButton?.isLongPressed = false
    activeDeleteLongPressButton = nil
    stopDeleteRepeating()
  }

  static func deleteRepeatInterval(
    forCount count: Int,
    pauseAtWordBoundary: Bool,
    didDeleteWordChunk: Bool
  ) -> TimeInterval {
    if pauseAtWordBoundary { return 0.22 }
    if didDeleteWordChunk { return 0.18 }
    if count < 6 { return 0.10 }
    return 0.06
  }

  private func performRepeatingDelete() {
    playKeyClick()
    var pauseAtWordBoundary = false
    var didDeleteWordChunk = false
    if isEmojiSearching {
      endShiftDoubleTap()
      emojiPanel?.deleteSearchBackward()
    } else {
      // Keep the settle window active during repeat so lagging host `textDidChange` reports
      // do not rewind `session.tail` while deleting.
      lastKeystrokeAt = CACurrentMediaTime()
      if let session = pinyinEngine?.session, session.isComposing {
        session.backspace()
        showPinyinComposition(session)
        refreshSuggestions()
      } else if deleteRepeatCount >= 18, !typingSettings.language.composesReadings,
        currentContextBeforeCursor?.last.map(PinyinSession.isChinese) != true
      {
        didDeleteWordChunk = deletePreviousWordChunk()
      } else {
        if let before = currentContextBeforeCursor,
          let deleted = before.last, !deleted.isWhitespace,
          let priorIndex = before.index(before.endIndex, offsetBy: -2, limitedBy: before.startIndex)
        {
          pauseAtWordBoundary = before[priorIndex].isWhitespace
        }
        textDocumentProxy.deleteBackward()
        typing?.noteDeletedBackward()
        resyncPinyinAfterDelete()
      }
      if typingEngine?.session.tail.isEmpty == true || pinyinEngine?.session.recentContext.isEmpty == true {
        lastDeletedToEmptyAt = lastKeystrokeAt
      }
    }
    deleteRepeatCount += 1
    scheduleNextDeleteRepeat(pauseAtWordBoundary: pauseAtWordBoundary, didDeleteWordChunk: didDeleteWordChunk)
  }

  private func scheduleNextDeleteRepeat(pauseAtWordBoundary: Bool, didDeleteWordChunk: Bool) {
    let interval = Self.deleteRepeatInterval(
      forCount: deleteRepeatCount,
      pauseAtWordBoundary: pauseAtWordBoundary,
      didDeleteWordChunk: didDeleteWordChunk
    )
    lastDeleteRepeatInterval = interval

    deleteRepeatTimer = Timer.scheduledTimer(withTimeInterval: interval, repeats: false) {
      [weak self] _ in
      self?.performRepeatingDelete()
    }
    if let deleteRepeatTimer {
      RunLoop.main.add(deleteRepeatTimer, forMode: .common)
    }
  }

  @discardableResult
  private func deletePreviousWordChunk() -> Bool {
    guard let context = currentContextBeforeCursor, !context.isEmpty else {
      textDocumentProxy.deleteBackward()
      typing?.noteDeletedBackward()
      return false
    }

    var deleteCount = 0
    var hasSeenWordCharacter = false

    for character in context.reversed() {
      if character.isWhitespace || character.isPunctuation {
        if hasSeenWordCharacter { break }
      } else {
        hasSeenWordCharacter = true
      }
      deleteCount += 1
    }

    for _ in 0..<max(1, deleteCount) {
      textDocumentProxy.deleteBackward()
    }
    typing?.noteDeletedBackward(max(1, deleteCount))
    return true
  }

  private func startRecordingPoll() {
    stopRecordingPoll()
    recordingPollTimer = Timer.scheduledTimer(withTimeInterval: Metrics.voiceMeterInterval, repeats: true) { [weak self] _ in
      self?.pollRecordingState()
    }
    if let recordingPollTimer {
      RunLoop.main.add(recordingPollTimer, forMode: .common)
    }
  }

  private func stopRecordingPoll() {
    recordingPollTimer?.invalidate()
    recordingPollTimer = nil
  }

  private func startHandoffObservers() {
    guard !isObservingHandoffNotifications else { return }
    let center = CFNotificationCenterGetDarwinNotifyCenter()
    let observer = Unmanaged.passUnretained(self).toOpaque()
    let callback: CFNotificationCallback = { _, observer, _, _, _ in
      guard let observer else { return }
      let controller = Unmanaged<KeyboardViewController>.fromOpaque(observer).takeUnretainedValue()
      DispatchQueue.main.async {
        controller.handleHandoffNotification()
      }
    }

    CFNotificationCenterAddObserver(
      center,
      observer,
      callback,
      Self.darwinStatusNotificationName as CFString,
      nil,
      .deliverImmediately
    )
    CFNotificationCenterAddObserver(
      center,
      observer,
      callback,
      Self.darwinTranscriptReadyNotificationName as CFString,
      nil,
      .deliverImmediately
    )
    isObservingHandoffNotifications = true
  }

  private func stopHandoffObservers() {
    guard isObservingHandoffNotifications else { return }
    let center = CFNotificationCenterGetDarwinNotifyCenter()
    let observer = Unmanaged.passUnretained(self).toOpaque()
    CFNotificationCenterRemoveObserver(
      center,
      observer,
      CFNotificationName(Self.darwinStatusNotificationName as CFString),
      nil
    )
    CFNotificationCenterRemoveObserver(
      center,
      observer,
      CFNotificationName(Self.darwinTranscriptReadyNotificationName as CFString),
      nil
    )
    isObservingHandoffNotifications = false
  }

  private func handleHandoffNotification() {
    // Once the review card is up or a direct keyboard take owns the pill, ignore app status
    // churn — only the user's tap should dismiss a card, and a late app notification must not
    // overwrite a direct dictation or assistant turn.
    if isAgentReviewShown || isDirectTakeActive { return }
    if consumePendingTranscriptIfAvailable(trigger: "darwinNotification") {
      waitForTranscriptTimer?.invalidate()
      waitForTranscriptTimer = nil
      return
    }
    applySharedHandoffStatus()
  }

  private func applySharedHandoffStatus() {
    guard !isDirectTakeActive else { return }
    let provider = KeyboardHandoffProvider.shared
    guard let status = provider.transcriptionStatus() else { return }
    switch status {
    case "transcribing", "cleaning":
      // The app flips the shared status to "transcribing" whenever it
      // finalizes a recording — including one the user just cancelled. Don't
      // let that Darwin echo resurrect the pill after cancel reset the button.
      if let cancelled = cancelledProcessingJobId,
         provider.currentRecordingJobId() == cancelled {
        logRecordMarker("handoffStatus.ignoredCancelledJob", extra: "job=\(cancelled)")
        return
      }
      showLongRunningRecordState(title: status == "cleaning" ? "Cleaning up" : "Transcribing")
      // A Darwin-driven pill needs the transcript poll running — it is the
      // pill's only exit path (transcript, failure status, or timeout).
      if waitForTranscriptTimer == nil {
        waitForTranscript()
      }
    case "ready":
      showLongRunningRecordState(title: "Inserting")
    case "idle":
      // Cancel/discard resets the shared status to idle. Clear a waiting pill
      // instead of letting it spin against a job that no longer exists.
      if !isRemoteRecordingActive, !isDarwinStartPending, waitForTranscriptTimer != nil {
        logRecordMarker("handoffStatus.idleReset")
        waitForTranscriptTimer?.invalidate()
        waitForTranscriptTimer = nil
        refreshRecordButton()
      }
    case "no_speech":
      surfaceHandoffFailure(title: "No speech")
    case "setup_required":
      surfaceHandoffFailure(title: "Set up in app")
    case "error":
      surfaceHandoffFailure(title: Self.handoffErrorTitle(detail: provider.transcriptionError()))
    case "agent_generating":
      // The Darwin notification for agent_generating can arrive before our own
      // exitRecordingMode has entered the state (or after returning from a
      // handoff). Show the "Writing" pill and start polling if we aren't already.
      if !isAgentGenerating {
        enterAgentGenerating()
      }
    case "agent_ready":
      // Respect an in-flight regenerate's freshness gate so a stale pre-action
      // result delivered on this Darwin poke can't close the action early, and
      // drop a result for a cancelled/timed-out generation the app raced to
      // finish (it would otherwise pop the card seconds after the user cancelled).
      if let result = KeyboardHandoffProvider.shared.readAgentResult() {
        if isAgentResultRejected(result) {
          logRecordMarker("applySharedHandoffStatus.rejected", extra: "job=\(result.jobId)")
          KeyboardHandoffProvider.shared.clearAgentResult()
          KeyboardHandoffProvider.shared.clearTranscriptionStatus()
        } else if agentResultSatisfiesAction(result) {
          handleAgentReady(result)
        }
      }
    case "agent_error":
      handleAgentError(detail: KeyboardHandoffProvider.shared.transcriptionError())
    default:
      break
    }
  }

  private static func handoffErrorTitle(detail: String?) -> String {
    detail == "recording_interrupted" ? "Recording interrupted" : "Try again"
  }

  /// Terminal failure: stop waiting for a transcript, clear the shared status
  /// so it can't resurface as stale state later, and show the issue pill. Also
  /// tears down an in-flight agent wait: a silent agent recording writes
  /// `no_speech` (not `agent_error`), which routes here — without this the agent
  /// poll would keep ticking for ~75s and re-flash a spurious "Try again". A
  /// mid-action follow-up keeps its retained card (existing versions stay
  /// insertable) with a note, matching the agent_error/cancel behaviour.
  private func surfaceHandoffFailure(title: String) {
    waitForTranscriptTimer?.invalidate()
    waitForTranscriptTimer = nil
    isDarwinStartPending = false
    darwinStartPendingTicks = 0
    darwinStartActiveTicks = 0
    if isRemoteRecordingActive {
      isRemoteRecordingActive = false
      didRequestStopForCurrentSession = false
      hideRecordingCanvas()
      resetVoiceMeterBars()
    }
    if isAgentGenerating || isAgentRecordingActive || isAgentActionInFlight {
      stopWaitingForAgentResult()
      isAgentGenerating = false
      isAgentRecordingActive = false
      agentRecordingHeaderText = nil
      agentRecordingHint = nil
      agentActionMinUpdatedAtMs = nil
      setProcessingCancelVisible(false)
      KeyboardHandoffProvider.shared.clearAgentRequest()
      KeyboardHandoffProvider.shared.clearTranscriptionStatus()
      if isAgentActionInFlight, !agentReviewVersions.isEmpty {
        isAgentActionInFlight = false
        restoreAgentReviewCard()
        flashAgentReviewNote(title)
        return
      }
      isAgentActionInFlight = false
      showIssueState(title: title)
      return
    }
    KeyboardHandoffProvider.shared.clearTranscriptionStatus()
    showIssueState(title: title)
  }

  /// When the keyboard reappears while the app is still working (the user
  /// switched fields or apps mid-transcription) or shortly after a failure it
  /// never saw, restore that state instead of silently resetting to idle.
  /// Returns false when there's nothing fresh to resume.
  private func resumeFreshHandoffState() -> Bool {
    guard !isDirectTakeActive else { return false }
    let provider = KeyboardHandoffProvider.shared
    guard let status = provider.transcriptionStatus(),
          let ageMs = provider.transcriptionStatusAgeMs() else { return false }
    switch status {
    case "transcribing", "cleaning":
      guard ageMs < 120_000 else { return false }
      isDarwinStartPending = false
      darwinStartPendingTicks = 0
      darwinStartActiveTicks = 0
      didRequestStopForCurrentSession = false
      logRecordMarker("viewDidAppear.resumedStatus", extra: "status=\(status) ageMs=\(ageMs)")
      showLongRunningRecordState(title: status == "cleaning" ? "Cleaning up" : "Transcribing")
      waitForTranscript()
      return true
    case "error":
      guard ageMs < 15_000 else { return false }
      logRecordMarker("viewDidAppear.resumedStatus", extra: "status=error ageMs=\(ageMs)")
      surfaceHandoffFailure(title: Self.handoffErrorTitle(detail: provider.transcriptionError()))
      return true
    case "setup_required":
      guard ageMs < 15_000 else { return false }
      logRecordMarker("viewDidAppear.resumedStatus", extra: "status=setup_required ageMs=\(ageMs)")
      surfaceHandoffFailure(title: "Set up in app")
      return true
    case "no_speech":
      guard ageMs < 15_000 else { return false }
      logRecordMarker("viewDidAppear.resumedStatus", extra: "status=no_speech ageMs=\(ageMs)")
      surfaceHandoffFailure(title: "No speech")
      return true
    case "agent_generating":
      // The app is still transcribing/generating — resume the "Writing" state and
      // its poll (which owns the app-death and timeout fallbacks).
      guard ageMs < 120_000 else { return false }
      logRecordMarker("viewDidAppear.resumedStatus", extra: "status=agent_generating ageMs=\(ageMs)")
      enterAgentGenerating()
      return true
    case "agent_ready":
      // Re-open into the review card only while the result is fresh (<10 min);
      // anything older — or a result for a generation cancelled/timed-out this
      // session — is discarded so a stale reply can't ambush a later field.
      if let result = provider.readAgentResult(),
         !isAgentResultRejected(result),
         let updatedAtMs = result.updatedAtMs,
         Date().timeIntervalSince1970 * 1000 - updatedAtMs < Double(DirectAssistantResult.restoreWindowMs) {
        logRecordMarker("viewDidAppear.resumedStatus", extra: "status=agent_ready")
        guard agentResultSatisfiesAction(result) else {
          enterAgentGenerating()
          return true
        }
        handleAgentReady(result)
        return true
      }
      provider.clearAgentResult()
      provider.clearTranscriptionStatus()
      return false
    case "agent_error":
      guard ageMs < 15_000 else { return false }
      logRecordMarker("viewDidAppear.resumedStatus", extra: "status=agent_error ageMs=\(ageMs)")
      handleAgentError(detail: provider.transcriptionError())
      return true
    default:
      return false
    }
  }

  private func logRecordMarker(_ marker: String, extra: String = "") {
    let sharedState = KeyboardHandoffProvider.shared.recordingStateSnapshot()
    let suffix = extra.isEmpty ? "" : " \(extra)"
    KeyboardLog.echo(
      "MARKER \(marker) localActive=\(isRemoteRecordingActive) pending=\(isDarwinStartPending) pendingTicks=\(darwinStartPendingTicks) activeTicks=\(darwinStartActiveTicks) requestedStop=\(didRequestStopForCurrentSession) sharedActive=\(sharedState.active) sharedReady=\(sharedState.ready) sharedWarm=\(sharedState.warmMic) stopReq=\(sharedState.stopRequested)\(suffix)"
    )
  }

  /// Every way a press on the direct pill ends without a tap. A finger that slides off counts
  /// before it lifts, so the microphone a touch-down opened doesn't wait for the lift.
  private static let directPrewarmCancelEvents: UIControl.Event = [.touchUpOutside, .touchCancel, .touchDragExit]

  private func clearRecordButtonTargets() {
    recordButton.removeTarget(self, action: #selector(handleDarwinRecordTapped), for: .touchUpInside)
    recordButton.removeTarget(self, action: #selector(handleStopRecordingTapped), for: .touchUpInside)
    recordButton.removeTarget(self, action: #selector(handleDirectRecordTouchDown), for: .touchDown)
    recordButton.removeTarget(self, action: #selector(handleDirectRecordTouchCancel), for: Self.directPrewarmCancelEvents)
    recordButton.removeTarget(self, action: #selector(handleDirectRecordTapped), for: .touchUpInside)
    recordButton.removeTarget(self, action: #selector(handleInsertHeldTapped), for: .touchUpInside)
    recordButton.removeTarget(self, action: #selector(handleMeetingRecordingTapped), for: .touchUpInside)
    recordButton.removeTarget(
      self, action: #selector(handleFullAccessPillTapped), for: .touchUpInside
    )
    refreshMicKey()
  }

  private func refreshRecordButton(prepareLocal: Bool = true) {
    issueResetTimer?.invalidate()
    issueResetTimer = nil

    isDarwinStartPending = false
    darwinStartPendingTicks = 0
    darwinStartActiveTicks = 0
    didRequestStopForCurrentSession = false
    isAgentRecordingActive = false
    agentRecordingHeaderText = nil
    agentRecordingHint = nil

    clearRecordButtonTargets()

    // Full Access is off: every UserDefaults(suiteName:) read no-ops, so
    // dictation is dead while typing keeps working — the keyboard looks healthy
    // and the pill silently does nothing. Convert the dead control into the fix.
    // The extension cannot report this to the app (reporting needs the shared
    // container the loss takes away), so the message has to be drawn here.
    //
    // Persistent, unlike showIssueState / showTransientRecordState: no timer
    // reverts it. The pill cannot link anywhere — an extension without Full
    // Access cannot open any URL — so it opens the explanatory panel instead,
    // which is local UI and therefore the one thing that still works. This must
    // precede the recordsInPlace computation — hostIsOwnApp comes from bundle
    // detection, not the App Group, so it can be true here and would otherwise
    // offer "Tap to speak" into a dead recorder.
    guard hasFullAccess else {
      micDrawnForMeeting = false
      micDrawnInPlace = false
      micDrawnDirect = false
      micDrawnHadDocumentID = false
      loadedDirectDictation?.cancelPreparedCapture()
      dictationLinkHosting?.view.isUserInteractionEnabled = false
      recordButton.addTarget(
        self, action: #selector(handleFullAccessPillTapped), for: .touchUpInside
      )
      applyRecordButtonStyle(
        title: "Turn on Full Access",
        systemImage: "exclamationmark.triangle.fill",
        solidBackground: Palette.issue,
        foreground: Palette.issueInk
      )
      // Unanimated before the window exists (viewDidLoad path): the panel should
      // be the first frame, not a flash of keys that then fade.
      if !didDismissFullAccessPanel {
        showFullAccessPanel(animated: view.window != nil)
      }
      resetVoiceMeterBars()
      // Neither control can reach the App Group either; refreshOptionsButton is
      // not part of the normal refresh path, so call it explicitly.
      refreshOptionsButton()
      refreshAgentButton()
      logRecordMarker("refreshRecordButton.noFullAccess")
      return
    }
    // Full Access is back (iOS relaunches the extension when it's granted, but
    // belt-and-braces for an in-place flip): the panel has nothing to say.
    hideFullAccessPanel(animated: false)

    // A take the keyboard is recording or transcribing itself owns the pill until it ends.
    if isDirectTakeActive, let direct = loadedDirectDictation {
      // The reset above cleared them; an instruction for the assistant keeps its canvas.
      if isDirectAssistantTurn {
        isAgentRecordingActive = true
        agentRecordingHeaderText = directAssistantCaption
        agentRecordingHint = directAssistantHint
      }
      renderDirectState(direct.state)
      return
    }

    // A dictation that ended while the keyboard was covered and could not be typed by itself
    // (iOS gave the field a new ID and the text before the cursor changed): the pill offers it,
    // and the X discards it.
    if Self.directOwner === self, let direct = loadedDirectDictation, direct.hasHeldDictation {
      direct.cancelPreparedCapture()
      dictationLinkHosting?.view.isUserInteractionEnabled = false
      recordButton.addTarget(self, action: #selector(handleInsertHeldTapped), for: .touchUpInside)
      applyRecordButtonStyle(
        title: "Insert dictation",
        systemImage: "text.insert",
        solidBackground: Palette.accent,
        showsProcessingCancel: true
      )
      resetVoiceMeterBars()
      refreshAgentButton()
      logRecordMarker("refreshRecordButton.heldDictation")
      return
    }

    // Inside OpenWhispr itself, tapping records in place (the app's URL handler
    // detects the self-hosted case and starts recording without switching apps),
    // so show "Tap to speak" with a mic. Elsewhere, a tap hands off to the app,
    // which the pill does through its link (opensApp).
    let backgroundReady = KeyboardHandoffProvider.shared.isBackgroundSessionReady()
    // Bundle-id detection (hostIsOwnApp) misses often; the app's foreground
    // heartbeat is the reliable "we're inside OpenWhispr" signal. Either one
    // means a tap records in place instead of bouncing to the handoff screen.
    let containingAppForeground = KeyboardHandoffProvider.shared.isContainingAppForeground()
    let selfHosted = hostIsOwnApp || containingAppForeground
    let recordsInPlace = backgroundReady || selfHosted
    // With the app gone, the keyboard can still record and transcribe itself.
    // An alive app keeps its own path, which runs the full pipeline.
    let canRecordDirect =
      prepareLocal
      ? (directDictation?.canRecordHere ?? false)
      : (directDictation?.canRecordHereWithoutPreparing ?? false)
    let recordsDirect = !recordsInPlace && canRecordDirect
    // A meeting the app is recording holds the microphone: every route below would take it (the
    // warm mic's start, a take of the keyboard's own, the app opened to record), so the tap
    // starts nothing and says why. The link stays off, since it opens the app with no callback.
    let meetingRecording = KeyboardHandoffProvider.shared.isMeetingRecording()
    micDrawnForMeeting = meetingRecording
    micDrawnInPlace = recordsInPlace
    micDrawnDirect = recordsDirect
    micDrawnHadDocumentID = currentDocumentID != nil
    lastDirectEligibilityCheck = ProcessInfo.processInfo.systemUptime
    let route = MeetingCaptureLease.micTapRoute(
      meetingRecording: meetingRecording, recordsInPlace: recordsInPlace, recordsDirect: recordsDirect
    )
    dictationLinkHosting?.view.isUserInteractionEnabled = route == .handoff
    if route != .direct {
      loadedDirectDictation?.cancelPreparedCapture()
    }

    switch route {
    case .meetingRecording:
      recordButton.addTarget(self, action: #selector(handleMeetingRecordingTapped), for: .touchUpInside)
    case .inPlace:
      recordButton.addTarget(self, action: #selector(handleDarwinRecordTapped), for: .touchUpInside)
    case .direct:
      recordButton.addTarget(self, action: #selector(handleDirectRecordTouchDown), for: .touchDown)
      recordButton.addTarget(self, action: #selector(handleDirectRecordTouchCancel), for: Self.directPrewarmCancelEvents)
      recordButton.addTarget(self, action: #selector(handleDirectRecordTapped), for: .touchUpInside)
    case .handoff:
      break
    }

    // The pill reads the same either way: when the keyboard can't record here (the on-device
    // model can't load locally, music is playing, a model or route only the app runs), the tap
    // opens OpenWhispr through the link over the pill and the app takes the dictation.
    applyRecordButtonStyle(
      title: "Tap to speak", image: CachedImages.brandLogoMark, opensApp: route == .handoff
    )
    resetVoiceMeterBars()
    if !isAgentButtonPressed {
      refreshAgentButton()
    }
    logRecordMarker(
      "refreshRecordButton",
      extra:
        "backgroundReady=\(backgroundReady) hostIsOwnApp=\(hostIsOwnApp) containingAppForeground=\(containingAppForeground) selfHosted=\(selfHosted) direct=\(recordsDirect) meeting=\(meetingRecording)"
    )
  }

  /// The resting pill's tap while the app records a meeting. The meeting may have ended since
  /// the pill was drawn; then the pill is redrawn for the route that is open again.
  @objc private func handleMeetingRecordingTapped() {
    handleMeetingRecordingTap(playsFeedback: true)
  }

  private func handleMeetingRecordingTap(playsFeedback: Bool) {
    guard !isDirectTakeActive, !isAgentGenerating else { return }
    logRecordMarker("handleMeetingRecordingTapped")
    guard KeyboardHandoffProvider.shared.isMeetingRecording() else {
      refreshRecordButton()
      return
    }
    if playsFeedback { playKeyClick() }
    showMeetingRecordingHint()
  }

  /// True, after showing the hint, when a meeting the app is recording holds the microphone.
  /// Every tap that would start audio asks this first, so none posts the start notification,
  /// starts a take of its own or leaves a pending start behind.
  private func micBlockedByMeeting(playsFeedback: Bool = true) -> Bool {
    guard KeyboardHandoffProvider.shared.isMeetingRecording() else { return false }
    if playsFeedback { playKeyClick() }
    showMeetingRecordingHint()
    return true
  }

  /// Redraws the pill for the meeting first, so the tap target and the link are the meeting's
  /// while the hint shows (showTransientRecordState keeps whatever target the pill had).
  private func showMeetingRecordingHint() {
    refreshRecordButton()
    showTransientRecordState(
      title: MeetingCaptureLease.unavailableHint,
      systemImage: "mic.slash.fill",
      background: Palette.issue,
      duration: 2.0
    )
  }

  private func canRecordInPlace(logStale: Bool = true) -> Bool {
    let provider = KeyboardHandoffProvider.shared
    return provider.isBackgroundSessionReady(logStale: logStale)
      || hostIsOwnApp
      || provider.isContainingAppForeground()
  }

  /// Called by the poll: a meeting started or ended, the app's warm background session came or
  /// went, or direct-capture eligibility changed (e.g. brief audio stopped, a capture/memory
  /// cooldown expired, or the direct snapshot finished syncing) while the keyboard sat open.
  /// Only a resting, unpressed control is redrawn; a take, a pending start, a press or a timed
  /// state redraws when it ends.
  private func syncMicWithMeetingLease() {
    guard hasFullAccess else { return }
    let provider = KeyboardHandoffProvider.shared
    let meetingRecording = provider.isMeetingRecording()
    let recordsInPlace = canRecordInPlace(logStale: false)
    let canRedrawRecord = isRecordButtonAtRest && !isRecordButtonPressed
    let canPollDirect =
      !recordsInPlace && !meetingRecording && !isDirectTakeActive
      && Self.directOwner === self
    let canCheckDirectRecord = canPollDirect && canRedrawRecord
    let canCheckDirectAssist =
      canPollDirect && !isAgentButtonPressed && !isAgentReviewShown && !agentButton.isHidden
    let now = ProcessInfo.processInfo.systemUptime
    let shouldCheckDirect =
      (canCheckDirectRecord || canCheckDirectAssist)
      && (now - lastDirectEligibilityCheck >= Self.directEligibilityPollInterval)
    if shouldCheckDirect {
      lastDirectEligibilityCheck = now
    }
    let meetingOrLeaseChangedForMic =
      meetingRecording != micDrawnForMeeting || recordsInPlace != micDrawnInPlace
    if canRedrawRecord,
      meetingOrLeaseChangedForMic
        || (shouldCheckDirect && canCheckDirectRecord
          && (directDictation?.canRecordHereWithoutPreparing ?? false) != micDrawnDirect)
    {
      let wasDirect = micDrawnDirect
      refreshRecordButton(prepareLocal: false)
      if !wasDirect, micDrawnDirect {
        directDictation?.attach(to: view)
      }
    } else if !isAgentButtonPressed,
      meetingRecording != agentDrawnForMeeting || recordsInPlace != agentDrawnInPlace
        || (shouldCheckDirect && canCheckDirectAssist
          && (directDictation?.canAssistHere ?? false) != agentDrawnDirect)
    {
      let wasDirect = agentDrawnDirect
      refreshAgentButton()
      if !wasDirect, agentDrawnDirect {
        directDictation?.attach(to: view)
      }
      // The review card's follow-up wake link opens the app to record, so it follows too.
      if isAgentReviewShown { refreshAgentReviewControls() }
    } else if isAgentReviewShown, !isDirectReview,
              let regenLink = agentReviewRegenerateWakeLink,
              regenLink.view.isUserInteractionEnabled == provider.isAppHeartbeatFresh() {
      // Regenerate tracks app heartbeat freshness even after ready=0 already dropped recordsInPlace.
      refreshAgentReviewControls()
    }
  }

  private func showTransientRecordState(
    title: String,
    systemImage: String,
    background: UIColor,
    duration: TimeInterval
  ) {
    issueResetTimer?.invalidate()
    issueResetTimer = nil
    dictationLinkHosting?.view.isUserInteractionEnabled = false
    applyRecordButtonStyle(
      title: title,
      systemImage: systemImage,
      solidBackground: background
    )
    issueResetTimer = Timer.scheduledTimer(withTimeInterval: duration, repeats: false) {
      [weak self] _ in
      self?.refreshRecordButton()
    }
    if let issueResetTimer {
      RunLoop.main.add(issueResetTimer, forMode: .common)
    }
  }

  private func showLongRunningRecordState(title: String) {
    issueResetTimer?.invalidate()
    issueResetTimer = nil
    clearRecordButtonTargets()
    loadedDirectDictation?.cancelPreparedCapture()
    dictationLinkHosting?.view.isUserInteractionEnabled = false
    // Cleanup uses the desktop accent purple to match the widget; the other
    // long-running states stay on the brand blue. "Inserting" is too brief and
    // effect-less to cancel; only the waiting states offer the X.
    applyRecordButtonStyle(
      title: title,
      systemImage: "ellipsis",
      solidBackground: title == "Cleaning up" ? Palette.cleanupAccent : Palette.accent,
      showsProcessingCancel: title == "Transcribing" || title == "Cleaning up"
    )
  }

  private func showIssueState(title: String, opensApp: Bool = false) {
    KeyboardLog.ui.error("Issue state shown: \(title, privacy: .public)")
    KeyboardLog.echo("Issue state shown: \(title)")
    dictationLinkHosting?.view.isUserInteractionEnabled = opensApp
    applyRecordButtonStyle(
      title: title,
      systemImage: "exclamationmark",
      solidBackground: Palette.issue,
      opensApp: opensApp
    )

    issueResetTimer?.invalidate()
    issueResetTimer = Timer.scheduledTimer(withTimeInterval: 1.2, repeats: false) { [weak self] _ in
      self?.refreshRecordButton()
    }
    if let issueResetTimer {
      RunLoop.main.add(issueResetTimer, forMode: .common)
    }
  }

  private func applyRecordButtonStyle(
    title: String,
    systemImage: String? = nil,
    image: UIImage? = nil,
    solidBackground: UIColor? = nil,
    gradient: [UIColor]? = nil,
    // Tints title and symbol together via baseForegroundColor. Defaults to
    // white so every existing call site is unchanged; only the persistent
    // Full Access state needs dark ink for contrast on amber.
    foreground: UIColor = .white,
    // "Tap to speak" hands off to the app instead of recording here.
    opensApp: Bool = false,
    // Shows the inboard cancel X (hidden automatically while compacted beside suggestions).
    showsProcessingCancel: Bool = false
  ) {
    pillOpensApp = opensApp
    // The "ellipsis" states (Processing/Starting/Stopping) use the animated dots
    // overlay instead of a static symbol; the image is then a transparent spacer
    // that reserves the dots' space in the layout.
    let useDots = systemImage == "ellipsis"

    // Plain config so the button draws no background of its own — the pill
    // background view behind the content provides it.
    var config = UIButton.Configuration.plain()
    config.title = title
    config.titleLineBreakMode = .byTruncatingTail
    if useDots {
      config.image = CachedImages.processingDotsSpacer
    } else if let image {
      config.image = image
    } else if let systemImage {
      config.image = UIImage(systemName: systemImage)
    }
    config.imagePadding = 7
    config.imagePlacement = .leading
    config.baseForegroundColor = foreground
    config.contentInsets = NSDirectionalEdgeInsets(top: 8, leading: Metrics.pillLeadingInset, bottom: 8, trailing: 18)
    config.preferredSymbolConfigurationForImage = UIImage.SymbolConfiguration(pointSize: 15, weight: .semibold)
    config.titleTextAttributesTransformer = UIConfigurationTextAttributesTransformer { incoming in
      var outgoing = incoming
      outgoing.font = UIFont.systemFont(ofSize: 16, weight: .semibold)
      return outgoing
    }
    recordButton.configuration = config
    pillTitle = title
    isPillIdle = title == "Tap to speak" || title == "Insert dictation"
    wantsProcessingCancel = showsProcessingCancel
    let wasSuggestionBarShown = isSuggestionBarShown
    updateSuggestionBarVisibility()
    if isSuggestionBarShown == wasSuggestionBarShown {
      applyPillCompactness()
    }

    // Transient/issue states pass a solid
    // colour; everything else (incl. "Tap to speak") uses the adaptive pill.
    let pillStyle: PillBackgroundView.Style
    if let gradient {
      pillStyle = .gradient(gradient)
    } else if let solidBackground {
      pillStyle = .solid(solidBackground)
    } else {
      pillStyle = .adaptive
    }
    recordButtonBackground.setStyle(pillStyle)

    // Run the animated dots only while an "ellipsis" state is showing.
    if useDots {
      processingDots.isHidden = false
      processingDots.startAnimating()
    } else {
      processingDots.stopAnimating()
      processingDots.isHidden = true
    }

    recordButton.accessibilityLabel = title
    switch title {
    case _ where opensApp:
      recordButton.accessibilityHint = "Opens OpenWhispr to dictate"
    case "Turn on Full Access":
      recordButton.accessibilityHint = "Shows how to turn on Full Access"
    default:
      recordButton.accessibilityHint = "Starts dictation"
    }
    refreshMicKey()
  }

  @objc private func handleRecordButtonPress(_ gesture: UILongPressGestureRecognizer) {
    switch gesture.state {
    case .began:
      isRecordButtonPressed = true
      setRecordButtonPressed(true)
      // At touch-down, before the link over the pill can open the app on touch-up: a meeting
      // that started since the pill was drawn turns the link off now rather than at the next poll.
      refreshRecordButtonIfMeetingChanged()
    case .ended:
      isRecordButtonPressed = false
      setRecordButtonPressed(false)
      // When the pill opens the app, the tap itself is handled by the SwiftUI link
      // overlay, which gives no callback. Stamp the tap in the App Group so
      // the app can recover the handoff when the deep link never reaches JS
      // (cold-launch getInitialURL races deliver null and the tap dies).
      if dictationLinkHosting?.view.isUserInteractionEnabled == true {
        commitPinyinComposition()
        isAgentRecordingActive = false
        KeyboardHandoffProvider.shared.markHandoffIntent(agent: false)
      }
    case .cancelled, .failed:
      isRecordButtonPressed = false
      setRecordButtonPressed(false)
      loadedDirectDictation?.cancelPreparedCapture()
    default:
      break
    }
  }

  // Pressed state: the pill lights up and scales down slightly for a tactile feel.
  private func setRecordButtonPressed(_ pressed: Bool) {
    recordButtonBackground.setPressed(pressed)
    UIView.animate(
      withDuration: 0.09,
      delay: 0,
      options: [.allowUserInteraction, .beginFromCurrentState]
    ) {
      let transform = pressed ? CGAffineTransform(scaleX: 0.97, y: 0.97) : .identity
      self.recordButton.transform = transform
      self.recordButtonBackground.transform = transform
    }
  }

  @objc private func handleAgentButtonPress(_ gesture: UILongPressGestureRecognizer) {
    switch gesture.state {
    case .began:
      isAgentButtonPressed = true
      UIView.animate(withDuration: 0.09, delay: 0, options: [.allowUserInteraction, .beginFromCurrentState]) {
        self.agentButton.transform = CGAffineTransform(scaleX: 0.9, y: 0.9)
      }
      // Only disarm on touch-down if a meeting started since the wand was drawn — never re-arm
      // the Link mid-touch, since UIKit already hit-tested on touchesBegan.
      if hasFullAccess, !agentDrawnForMeeting, KeyboardHandoffProvider.shared.isMeetingRecording() {
        agentDrawnForMeeting = true
        agentLinkHosting?.view.isUserInteractionEnabled = false
      }
    case .ended:
      isAgentButtonPressed = false
      UIView.animate(withDuration: 0.09, delay: 0, options: [.allowUserInteraction, .beginFromCurrentState]) {
        self.agentButton.transform = .identity
      }
      handleAgentButtonTapped()
    case .cancelled, .failed:
      isAgentButtonPressed = false
      UIView.animate(withDuration: 0.09, delay: 0, options: [.allowUserInteraction, .beginFromCurrentState]) {
        self.agentButton.transform = .identity
      }
    default:
      break
    }
  }

  /// Fired when the agent button is released. Captures the field selection (and,
  /// if opted in, the surrounding context), writes the one-shot compose request,
  /// then starts recording via the same two paths as the record button: an
  /// in-place requestStart when the background session is warm, else a deep-link
  /// handoff (the Link overlay opens the URL; here we only stamp intent).
  private func handleAgentButtonTapped() {
    guard hasFullAccess, !isDarwinStartPending, !isRemoteRecordingActive, !isAgentGenerating, !isDirectTakeActive else { return }
    let provider = KeyboardHandoffProvider.shared
    guard provider.isAgentEnabled() else { return }

    // Not applicable ⇒ the voice assistant can't run: it needs an account or its own provider key.
    // Point at it, swallow the tap.
    guard provider.isAgentApplicable() else {
      playKeyClick()
      showTransientRecordState(
        title: "Sign in to use",
        systemImage: "lock.fill",
        background: Palette.issue,
        duration: 1.6
      )
      return
    }

    // Before the compose request is written: either path would record over the meeting. The
    // hint goes on the pill only at rest; a pill showing a take's progress ("Transcribing",
    // "Insert dictation") keeps it, and the tap only clicks.
    if provider.isMeetingRecording() {
      playKeyClick()
      logRecordMarker("handleAgentButtonTapped.meetingRecording", extra: "pillAtRest=\(isRecordButtonAtRest)")
      if isRecordButtonAtRest { showMeetingRecordingHint() }
      return
    }

    playKeyClick()

    let recordsInPlace = canRecordInPlace()

    if !recordsInPlace, directDictation?.assistantNeedsSetup == true {
      openKeyboardSettings()
      return
    }

    // Commit any active pinyin composition before reading surrounding context for the assistant.
    let committedPinyin = commitPinyinComposition()

    // Capture from the live proxy before any handoff drops focus. selectedText is
    // usually nil outside our own app (degrade silently); context only on opt-in.
    let selectedText = textDocumentProxy.selectedText
    var contextBefore: String?
    var contextAfter: String?
    if provider.agentSharesContext() {
      var before = textDocumentProxy.documentContextBeforeInput
      if let committed = committedPinyin, !committed.marked.isEmpty,
        var current = before, current.hasSuffix(committed.marked)
      {
        current.removeLast(committed.marked.count)
        current.append(committed.committed)
        before = current
      }
      contextBefore = before
      contextAfter = textDocumentProxy.documentContextAfterInput
    }

    // When text is selected, cue the recording canvas with "Rewriting Selection"
    // so the user knows the instruction will rewrite that text. Degrade silently
    // when selectedText is nil (most third-party apps don't expose it).
    let selectionCaption: String? = (selectedText?.isEmpty == false) ? "Rewriting Selection" : nil

    // The keyboard's own route: the handoff link is off, so this tap is all there is. No request
    // is written for the app, or its next recording would be taken for this instruction.
    // Also recover directly if the warm session expired before the 120 ms poll refreshed the wand.
    let linkArmed = agentLinkHosting?.view.isUserInteractionEnabled == true
    if !recordsInPlace, agentDrawnDirect || (!linkArmed && directDictation?.canAssistHere == true) {
      guard let direct = directDictation, direct.canAssistHere else {
        // Other audio (when pausing isn't enabled) or a call started since the wand was drawn:
        // the next tap opens the app.
        logRecordMarker("handleAgentButtonTapped.directUnavailable")
        refreshAgentButton()
        return
      }
      logRecordMarker("handleAgentButtonTapped.direct")
      startDirectAssistant(
        field: DirectAssistantField(
          selectedText: selectedText, contextBefore: contextBefore, contextAfter: contextAfter
        ),
        followUpOf: nil,
        caption: selectionCaption,
        hint: agentHint(from: Self.agentComposeHints)
      )
      return
    }

    // When the app isn't alive, only write the handoff request if the SwiftUI Link was actually
    // enabled at touch-down; otherwise refresh so the next tap opens the app without poisoning
    // keyboard_agent_request or isAgentRecordingActive.
    guard recordsInPlace || linkArmed else {
      logRecordMarker("handleAgentButtonTapped.handoffLinkDisarmed")
      refreshAgentButton()
      return
    }

    dismissDirectAssistantIfPresent()
    provider.writeAgentComposeRequest(
      selectedText: selectedText,
      contextBefore: contextBefore,
      contextAfter: contextAfter
    )
    agentRecordingHint = agentHint(from: Self.agentComposeHints)

    if recordsInPlace {
      isAgentRecordingActive = true
      logRecordMarker("handleAgentButtonTapped.inPlace")
      startAgentRecordingInPlace(caption: selectionCaption)
    } else {
      // The Link overlay opens the dictation URL; stamp intent so the app can
      // recover the handoff if the deep link races to null on cold launch. The
      // recording that follows becomes an agent job because the request is set.
      isAgentRecordingActive = true
      logRecordMarker("handleAgentButtonTapped.handoff")
      provider.markHandoffIntent(agent: true)
    }
  }

  /// Starts an in-place agent recording. Mirrors handleDarwinRecordTapped's
  /// requestStart handshake and "Starting" pill; enterRecordingMode then swaps in
  /// the agent header because isAgentRecordingActive is set. `caption` overrides
  /// the recording-canvas header (a follow-up passes "Describe your changes").
  private func startAgentRecordingInPlace(caption: String? = nil) {
    isAgentRecordingActive = true
    agentRecordingHeaderText = caption
    clearRecordButtonTargets()
    loadedDirectDictation?.cancelPreparedCapture()

    cancelledProcessingJobId = nil
    isRemoteRecordingActive = false
    didRequestStopForCurrentSession = false
    KeyboardHandoffProvider.shared.requestStart()
    isDarwinStartPending = true
    darwinStartPendingTicks = 0
    darwinStartActiveTicks = 0

    showTransientRecordState(
      title: "Starting",
      systemImage: "ellipsis",
      background: Palette.cleanupAccent,
      duration: 3.0
    )
  }

  // Allow the press gesture to coexist with the link overlay's own recogniser.
  func gestureRecognizer(
    _ gestureRecognizer: UIGestureRecognizer,
    shouldRecognizeSimultaneouslyWith other: UIGestureRecognizer
  ) -> Bool {
    true
  }

  private func formatTranscription(_ text: String) -> String {
    text
      .replacingOccurrences(of: "[ \\t]+", with: " ", options: .regularExpression)
      .replacingOccurrences(of: "\\n{3,}", with: "\n\n", options: .regularExpression)
      .trimmingCharacters(in: .whitespacesAndNewlines)
  }

  private func insertSmartText(_ text: String) {
    guard !text.isEmpty else { return }

    let committedPinyin = commitPinyinComposition()
    var context = textDocumentProxy.documentContextBeforeInput ?? ""
    if let committed = committedPinyin, !committed.marked.isEmpty, context.hasSuffix(committed.marked) {
      context.removeLast(committed.marked.count)
      context.append(committed.committed)
    }
    let joinsChinese =
      text.first.map(PinyinSession.isChinese) == true
      || context.last.map(PinyinSession.isChinese) == true
    let needsLeadingSpace =
      !context.isEmpty
      && !joinsChinese
      && !context.hasSuffix(" ")
      && !context.hasSuffix("\n")
      && !text.hasPrefix("\n")
      && !text.hasPrefix(",")
      && !text.hasPrefix(".")

    let insertion = needsLeadingSpace ? " \(text)" : text
    insertUntracked(insertion)
    typing?.noteInserted(insertion)
    pinyinEngine?.session.noteInserted(insertion)
    // Shift follows the text (it was synced before the text arrived).
    syncShiftWithContextIfNeeded()
    refreshAfterEdit()
  }

  @discardableResult
  private func consumePendingTranscriptIfAvailable(trigger: String) -> Bool {
    // A transcript that lands for a cancelled job (the app raced past its cancel
    // checkpoint) must be dropped, never inserted into the field.
    if let cancelledProcessingJobId,
       KeyboardHandoffProvider.shared.discardPendingTranscriptIfMatches(jobId: cancelledProcessingJobId) {
      logRecordMarker("consumePending.discardedCancelled", extra: "job=\(cancelledProcessingJobId)")
      self.cancelledProcessingJobId = nil
      return false
    }

    guard let pending = KeyboardHandoffProvider.shared.consumePendingTranscript() else {
      return false
    }

    let text = formatTranscription(pending)
    guard !text.isEmpty else {
      return false
    }

    KeyboardLog.transcription.info(
      "Inserted pending transcript from app. trigger=\(trigger, privacy: .public) chars=\(text.count, privacy: .public)"
    )
    KeyboardLog.echo("Inserted pending transcript from app. chars=\(text.count)")
    insertSmartText(text)
    showTransientRecordState(
      title: "Inserted",
      systemImage: "checkmark",
      background: Palette.accent,
      duration: 1.1
    )
    // The keyboard stays up after inserting so the user can keep dictating or
    // editing; they dismiss it themselves when done.
    return true
  }

  private func pollRecordingState() {
    syncMicWithMeetingLease()
    if isAgentReviewShown {
      // An account can change while the keyboard stays up. Avoid a Keychain read per meter tick.
      let now = ProcessInfo.processInfo.systemUptime
      if isDirectReview, now - lastReviewOwnerCheck >= 1 {
        lastReviewOwnerCheck = now
        _ = validateReview()
      }
      return
    }
    let provider = KeyboardHandoffProvider.shared

    if isDarwinStartPending {
      darwinStartPendingTicks += 1
      if provider.isRecordingActive() {
        darwinStartActiveTicks += 1
        if darwinStartActiveTicks == 1 {
          logRecordMarker("poll.pendingActiveDetected")
        }
        if darwinStartActiveTicks < 2 {
          return
        }
        isDarwinStartPending = false
        darwinStartPendingTicks = 0
        darwinStartActiveTicks = 0
        isRemoteRecordingActive = true
        logRecordMarker("poll.pendingConfirmedActive")
        enterRecordingMode()
        return
      }
      darwinStartActiveTicks = 0
      // A dead app can't ack the start: after a force-quit the heartbeat
      // freezes and goes stale within seconds, and an interruption drops the
      // ready flag. Bail to the handoff fallback then, instead of stranding
      // the user on "Starting" for the full timeout. Use canRecordInPlace() so
      // a self-hosted foreground cold start (ready=0 while warming) gets the full wait.
      if darwinStartPendingTicks >= 4, !canRecordInPlace() {
        logRecordMarker("poll.pendingAbortNotReady", extra: "ticks=\(darwinStartPendingTicks)")
        handleDarwinStartFallback()
        return
      }
      if darwinStartPendingTicks >= 20 {
        logRecordMarker("poll.pendingTimeout")
        handleDarwinStartFallback()
        return
      }
      return
    }

    let active = provider.isRecordingActive()

    if active && !isRemoteRecordingActive {
      let activeJobId = provider.currentRecordingJobId()
      let isCancelledJob =
        cancelledProcessingJobId != nil && activeJobId == cancelledProcessingJobId
      if isDirectTakeActive || isCancelledJob {
        // A late Darwin start finished in the app after we already fell back or timed out:
        // cancel the runaway app recording rather than adopting it.
        logRecordMarker(
          isDirectTakeActive ? "poll.cancelRemoteDuringDirect" : "poll.cancelRemoteAfterFallback"
        )
        cancelledProcessingJobId = activeJobId
        provider.clearBackgroundSessionReady()
        provider.requestCancel()
        provider.forceClearActiveFlag()
        return
      }
      isRemoteRecordingActive = true
      // A recording we didn't start locally (handoff): recover whether it's an
      // agent job so the canvas and post-stop path match.
      if !isAgentRecordingActive {
        isAgentRecordingActive = provider.hasAgentJobForCurrentRecording()
      }
      logRecordMarker("poll.transitionToActive")
      enterRecordingMode()
    } else if !active && isRemoteRecordingActive {
      isRemoteRecordingActive = false
      if didRequestStopForCurrentSession {
        didRequestStopForCurrentSession = false
        logRecordMarker("poll.transitionToInactive.expected")
        exitRecordingMode()
      } else {
        logRecordMarker("poll.transitionToInactive.unexpected")
        // The recording is over: the canvas goes, or it stays up over the issue until the
        // keyboard is dismissed.
        hideRecordingCanvas()
        resetVoiceMeterBars()
        if !consumePendingTranscriptIfAvailable(trigger: "unexpectedInactive") {
          showIssueState(title: "Recording interrupted")
        }
      }
      return
    }

    if active {
      updateVoiceMeterBars(level: provider.currentAudioLevel())
    }
  }

  private func enterRecordingMode() {
    issueResetTimer?.invalidate()
    issueResetTimer = nil

    dictationLinkHosting?.view.isUserInteractionEnabled = false
    isDarwinStartPending = false
    darwinStartPendingTicks = 0
    darwinStartActiveTicks = 0
    didRequestStopForCurrentSession = false
    didRequestCancelForCurrentSession = false

    // The pill's targets go, so a press in progress would never report its end.
    clearRecordButtonTargets()
    loadedDirectDictation?.cancelPreparedCapture()

    showRecordingCanvas()
    logRecordMarker("enterRecordingMode")
  }

  private func exitRecordingMode() {
    isDarwinStartPending = false
    darwinStartPendingTicks = 0
    darwinStartActiveTicks = 0

    let wasCancel = didRequestCancelForCurrentSession
    didRequestCancelForCurrentSession = false

    recordButton.removeTarget(self, action: #selector(handleDarwinRecordTapped), for: .touchUpInside)
    recordButton.removeTarget(self, action: #selector(handleStopRecordingTapped), for: .touchUpInside)

    hideRecordingCanvas()
    resetVoiceMeterBars()

    if wasCancel {
      logRecordMarker("exitRecordingMode.canceled")
      // Cancelling an agent recording also drops the pending request so the app
      // won't produce a result for it. refreshRecordButton clears the flag.
      if isAgentRecordingActive {
        KeyboardHandoffProvider.shared.clearAgentRequest()
      }
      agentRecordingHeaderText = nil
      agentRecordingHint = nil
      // A cancelled follow-up returns to the card it came from (existing versions
      // stay insertable); a cancelled first-time recording returns to idle.
      if isAgentActionInFlight, !agentReviewVersions.isEmpty {
        isAgentActionInFlight = false
        isAgentRecordingActive = false
        restoreAgentReviewCard()
        return
      }
      isAgentActionInFlight = false
      refreshRecordButton()
      return
    }

    // Agent recordings transcribe → generate; enter the "Writing" state and poll
    // the agent result instead of the plain transcript.
    if isAgentRecordingActive {
      logRecordMarker("exitRecordingMode.agent")
      agentRecordingHeaderText = nil
      enterAgentGenerating()
      return
    }

    showLongRunningRecordState(title: "Transcribing")

    logRecordMarker("exitRecordingMode")
    waitForTranscript()
  }

  private func updateVoiceMeterBars(level: Float) {
    let clamped = min(max(CGFloat(level), 0), 1)
    // Gate out the ambient floor (~-37 dB and below) so the bars fall back to
    // baseline in silence, and keep the response near-linear so they track
    // loudness instead of slamming to full height on the faintest sound.
    // Mirrors the JS home-screen waveform (recordingWaveformPattern.ts).
    let gated = clamped < 0.26 ? 0 : clamped
    let emphasized = min(1, CGFloat(pow(Double(gated), 0.85)))
    let smoothing = emphasized > smoothedVoiceLevel ? CGFloat(0.78) : CGFloat(0.34)
    smoothedVoiceLevel += (emphasized - smoothedVoiceLevel) * smoothing

    voiceMeterHistory.append(smoothedVoiceLevel)
    let maxHistory = recordingWaveformBars.count
    if voiceMeterHistory.count > maxHistory {
      voiceMeterHistory.removeFirst(voiceMeterHistory.count - maxHistory)
    }

    let canvasLevels = meterLevelsForBars(from: voiceMeterHistory, barCount: recordingWaveformBars.count)
    for (index, bar) in recordingWaveformBars.enumerated() {
      let value = min(max(canvasLevels[index], 0), 1)
      let scale = CGFloat(0.08 + value * 0.92)
      let alpha = CGFloat(0.35 + value * 0.65)
      UIView.animate(withDuration: 0.08, delay: 0, options: .curveLinear) {
        bar.transform = CGAffineTransform(scaleX: 1, y: scale)
        bar.alpha = alpha
      }
    }
  }

  private func resetVoiceMeterBars() {
    voiceMeterHistory.removeAll(keepingCapacity: true)
    smoothedVoiceLevel = 0
  }

  private func meterLevelsForBars(from history: [CGFloat], barCount: Int) -> [CGFloat] {
    guard barCount > 0 else { return [] }
    guard !history.isEmpty else { return Array(repeating: 0, count: barCount) }

    let recent = Array(history.suffix(barCount))
    if recent.count <= barCount {
      return Array(repeating: 0, count: barCount - recent.count) + recent
    }
    return recent
  }

  @objc private func handleStopRecordingTapped() {
    if isDirectTakeActive {
      loadedDirectDictation?.confirm()
      return
    }
    didRequestStopForCurrentSession = true
    didRequestCancelForCurrentSession = false
    logRecordMarker("handleStopRecordingTapped.beforeRequest")
    KeyboardHandoffProvider.shared.requestStop()
    recordButton.removeTarget(self, action: #selector(handleStopRecordingTapped), for: .touchUpInside)

    setCanvasActionButtonsEnabled(false)
    recordingCaptionLabel.text = isAgentRecordingActive ? "Writing…" : "Transcribing…"

    showTransientRecordState(
      title: "Stopping",
      systemImage: "ellipsis",
      background: isAgentRecordingActive ? Palette.cleanupAccent : Palette.accent,
      duration: 5.0
    )
    logRecordMarker("handleStopRecordingTapped.afterRequest")
  }

  @objc private func handleCancelRecordingTapped() {
    if isDirectTakeActive {
      loadedDirectDictation?.cancel()
      return
    }
    didRequestStopForCurrentSession = true
    didRequestCancelForCurrentSession = true
    // Remember the job so the app's follow-up writes for it (the shared
    // "transcribing" status from its stopRecording, or a late transcript)
    // can't resurrect UI for a dictation the user just abandoned.
    cancelledProcessingJobId = KeyboardHandoffProvider.shared.currentRecordingJobId()
    logRecordMarker("handleCancelRecordingTapped")
    KeyboardHandoffProvider.shared.requestCancel()
    // Defensively flip the active flag locally — if the host app isn't
    // actually recording (e.g., a stale flag put us in the canvas), the
    // metering tick won't observe stop_requested, so nothing else would
    // clear this. Without this we'd be stuck on the canvas.
    KeyboardHandoffProvider.shared.forceClearActiveFlag()
    recordButton.removeTarget(self, action: #selector(handleStopRecordingTapped), for: .touchUpInside)

    setCanvasActionButtonsEnabled(false)
    recordingCaptionLabel.text = "Canceled"
  }

  /// Cancel from the processing pill (post-recording). The app honours the
  /// cancel flag at its transcription checkpoints; here we also stop waiting,
  /// remember the job so a late transcript can't slip in, and return to idle.
  @objc private func handleProcessingCancelTapped() {
    if isDirectTakeActive {
      loadedDirectDictation?.cancel()
      return
    }
    if let direct = loadedDirectDictation, direct.hasHeldDictation {
      direct.discardHeld()
      refreshRecordButton()
      return
    }
    let provider = KeyboardHandoffProvider.shared

    // During agent generation the same X aborts the compose. The app's currency
    // check / cancel flag drops any result for this job; we clear the local
    // expectation and the agent keys. An in-flight action (regenerate/follow-up)
    // returns to the card — its existing versions stay insertable — instead of
    // idle; a first-time compose has no card, so it returns to idle.
    if isAgentGenerating {
      logRecordMarker("handleProcessingCancelTapped.agent")
      stopWaitingForAgentResult()
      // Remember this generation so a result the app writes after racing past its
      // own cancel checkpoint is dropped, not shown, at any later adoption point.
      rememberRejectedAgentGeneration()
      isAgentGenerating = false
      agentActionMinUpdatedAtMs = nil
      provider.cancelProcessingJob()
      provider.clearAgentRequest()
      if isAgentActionInFlight, !agentReviewVersions.isEmpty {
        isAgentActionInFlight = false
        isAgentRecordingActive = false
        restoreAgentReviewCard()
        return
      }
      isAgentActionInFlight = false
      provider.clearAgentResult()
      refreshRecordButton()
      return
    }

    cancelledProcessingJobId = provider.currentRecordingJobId()
    logRecordMarker(
      "handleProcessingCancelTapped",
      extra: "job=\(cancelledProcessingJobId ?? "-")"
    )
    provider.cancelProcessingJob()
    waitForTranscriptTimer?.invalidate()
    waitForTranscriptTimer = nil
    refreshRecordButton()
  }

  // MARK: - Direct dictation

  // The controller the direct take reports to. iOS can recreate the keyboard within a process,
  // and the replaced controller's viewWillDisappear may arrive after the new one appeared.
  private static weak var directOwner: KeyboardViewController?

  private func directKeyboardWillDisappear() {
    guard Self.directOwner === self else {
      loadedDirectDictation?.cancelPreparedCapture()
      return
    }
    loadedDirectDictation?.keyboardWillDisappear()
  }

  private var isDirectTakeActive: Bool {
    switch loadedDirectDictation?.state {
    case .starting?, .recording?, .transcribing?, .writing?: return true
    default: return false
    }
  }

  /// Hands this controller's view and callbacks to the process-wide direct dictation. iOS
  /// recreates the controller within a process, so a take in progress shows up again here.
  private func attachDirectDictation() {
    guard let direct = directDictation else { return }
    Self.directOwner = self
    direct.readDocumentID = { [weak self] in self?.currentDocumentID }
    // Only while on screen: iOS detaches the field when the keyboard is covered.
    direct.readContextBefore = { [weak self] in
      guard let self, self.isKeyboardOnScreen else { return nil }
      return self.textDocumentProxy.documentContextBeforeInput
    }
    direct.onHeldChange = { [weak self] in self?.directHeldChanged() }
    direct.attach(to: view)
    direct.onLocalModelLog = { [weak self] line in self?.logRecordMarker("direct.local", extra: line) }
    direct.onCaptureLog = { [weak self] line in
      KeyboardLog.transcription.error("direct.capture: \(line, privacy: .public)")
      self?.logRecordMarker("direct.capture", extra: line)
    }
    direct.onLocalModelReadyChange = { [weak self] in self?.directLocalModelReadyChanged() }
    direct.onStateChange = { [weak self] state in self?.renderDirectState(state) }
    direct.onLevel = { [weak self] level in
      guard let self, self.loadedDirectDictation?.state == .recording else { return }
      // Levels arrive per audio chunk (about 47 a second). The bars move one step per
      // update and were paced for the app's 0.12 s poll, so the loudest level of each
      // such window drives one step.
      self.pendingDirectLevel = max(self.pendingDirectLevel, level)
      let now = ProcessInfo.processInfo.systemUptime
      guard now - self.lastDirectLevelUpdate >= Metrics.voiceMeterInterval else { return }
      self.lastDirectLevelUpdate = now
      self.updateVoiceMeterBars(level: self.pendingDirectLevel)
      self.pendingDirectLevel = 0
    }
    direct.onText = { [weak self] text in
      guard let self else { return }
      self.insertSmartText(self.formatTranscription(text))
    }
    direct.onAssistantResult = { [weak self] result in self?.handleDirectAssistantResult(result) }
    direct.onAssistantFailure = { [weak self] failure in self?.handleDirectAssistantFailure(failure) }
    if isDirectTakeActive {
      // A controller iOS made mid-request draws it as what it is.
      if direct.isAssistantTurn {
        isDirectAssistantTurn = true
        isAgentRecordingActive = true
        isAgentActionInFlight = direct.assistantResult != nil
      }
      renderDirectState(direct.state)
    }
  }

  /// A Local snapshot's model loads seconds after the keyboard appears, when the web view
  /// wasn't made (it is only made for an eligible keyboard), and it can be released or swapped
  /// while the keyboard shows. Attach now, and redraw a resting pill so it says what a tap does.
  private func directLocalModelReadyChanged() {
    guard Self.directOwner === self, hasFullAccess, !isDirectTakeActive, let direct = directDictation else { return }
    direct.attach(to: view)
    // A handoff or the review card owns the pill; a timed state redraws it when it ends.
    guard !isRemoteRecordingActive, !isDarwinStartPending, !isAgentReviewShown, !isRecordButtonPressed,
      issueResetTimer == nil, waitForTranscriptTimer == nil, waitForAgentResultTimer == nil
    else { return }
    refreshRecordButton()
  }

  private func renderDirectState(_ state: DirectDictationState) {
    logRecordMarker("direct.\(state)")
    refreshAgentButton()
    switch state {
    case .starting:
      // Built-in/wired mics spin up within ~150-250 ms, so enter the recording canvas immediately,
      // captioned "Starting…" until the mic is live, with no "Starting" pill flash; Bluetooth
      // routes take ~1.5-2 s to bring up HFP and keep the indicator so users don't speak before
      // the headset link is live.
      if loadedDirectDictation?.isStartingOverBluetooth == true {
        clearRecordButtonTargets()
        showTransientRecordState(
          title: "Starting", systemImage: "ellipsis",
          background: isDirectAssistantTurn ? Palette.cleanupAccent : Palette.accent, duration: 3.0
        )
      } else if !recordingCanvas.isUserInteractionEnabled {
        enterRecordingMode()
      }
    case .recording:
      if recordingCanvas.isUserInteractionEnabled {
        refreshRecordingCaption()
      } else {
        enterRecordingMode()
      }
    case .transcribing:
      hideRecordingCanvas()
      resetVoiceMeterBars()
      // The instruction is on its way to the assistant: one "Writing" from stop to the card.
      if isDirectAssistantTurn {
        showAgentWritingState()
      } else {
        showLongRunningRecordState(title: "Transcribing")
      }
    case .writing:
      hideRecordingCanvas()
      resetVoiceMeterBars()
      showAgentWritingState()
    case .failed(let failure):
      hideRecordingCanvas()
      resetVoiceMeterBars()
      setProcessingCancelVisible(false)
      if isDirectAssistantTurn {
        endDirectAssistantTurn(failure: failure)
      } else {
        let canOpenApp = (failure == .captureUnavailable || failure == .signInAgain)
          && !KeyboardHandoffProvider.shared.isMeetingRecording()
        showIssueState(title: Self.directFailureTitle(failure), opensApp: canOpenApp)
      }
    case .idle:
      resetVoiceMeterBars()
      setProcessingCancelVisible(false)
      // The assistant's card just went up (its result arrives before the state): it owns the
      // screen, and hiding the canvas would bring the keys back over it.
      if isAgentReviewShown, !isDirectAssistantTurn { return }
      hideRecordingCanvas()
      if isDirectAssistantTurn {
        // Cancelled: back to the card a change was asked from, or to the resting pill.
        endDirectAssistantTurn(failure: nil)
      } else {
        refreshRecordButton()
      }
    }
  }

  // MARK: - Direct assistant

  /// Records an instruction for the assistant with the keyboard's own microphone. A start that
  /// is refused ends the turn at once (the card comes back for a change asked from one).
  private func startDirectAssistant(
    field: DirectAssistantField, followUpOf sessionId: String?, caption: String?, hint: String?
  ) {
    guard let direct = directDictation else { return }
    // Idempotent; covers a web view never made at appearance. Capture waits for the page to load.
    direct.attach(to: view)
    isDirectAssistantTurn = true
    isAgentRecordingActive = true
    directAssistantCaption = caption
    directAssistantHint = hint
    agentRecordingHeaderText = caption
    agentRecordingHint = hint
    if let failure = direct.startAssistant(field: field, followUpOf: sessionId), isDirectAssistantTurn {
      logRecordMarker("startDirectAssistant.refused", extra: "\(failure)")
      endDirectAssistantTurn(failure: failure)
    }
  }

  /// The keyboard's own request ended without a new version. From a card (another version or a
  /// change was asked), the card comes back with its versions and a failure shows as its note;
  /// otherwise the pill says what happened, or rests after a cancel.
  private func endDirectAssistantTurn(failure: DirectFailure?) {
    if didDisappear {
      resetDirectAssistantTurn()
      return
    }
    if isAgentActionInFlight, let result = directDictation?.assistantResult {
      if isAgentReviewShown, isDirectReview, agentReviewSessionId == result.sessionId {
        resetDirectAssistantTurn()
      } else {
        handleDirectAssistantResult(result)
      }
      if let failure { flashAgentReviewNote(Self.directFailureTitle(failure)) }
      return
    }
    resetDirectAssistantTurn()
    if let failure {
      showIssueState(title: Self.directFailureTitle(failure))
    } else {
      refreshRecordButton()
    }
  }

  private func resetDirectAssistantTurn() {
    isDirectAssistantTurn = false
    isAgentRecordingActive = false
    isAgentActionInFlight = false
    directAssistantCaption = nil
    directAssistantHint = nil
    agentRecordingHeaderText = nil
    agentRecordingHint = nil
    setProcessingCancelVisible(false)
  }

  private func dismissDirectAssistantIfPresent() {
    if let sessionId = loadedDirectDictation?.assistantResult?.sessionId {
      loadedDirectDictation?.dismissAssistant(sessionId: sessionId)
    }
  }

  private func handleDirectAssistantResult(_ result: DirectAssistantResult) {
    guard hasFullAccess, directDictation?.assistantResult == result else { return }
    guard !isRemoteRecordingActive, !isDarwinStartPending, waitForTranscriptTimer == nil,
      !isAgentGenerating, !(isAgentReviewShown && !isDirectReview)
    else { return }
    logRecordMarker("direct.assistantResult", extra: "versions=\(result.versions.count)")
    resetDirectAssistantTurn()
    showAgentReviewCard(AgentResult(
      versions: result.versions, activeIndex: result.activeIndex, sessionId: result.sessionId, jobId: "",
      updatedAtMs: nil
    ), direct: true)
  }

  private func handleDirectAssistantFailure(_ failure: DirectFailure) {
    guard hasFullAccess, !isRemoteRecordingActive, !isDarwinStartPending, waitForTranscriptTimer == nil,
      !isAgentGenerating, !(isAgentReviewShown && !isDirectReview)
    else { return }
    let title = Self.directFailureTitle(failure)
    if isDirectReview, validateReview() {
      flashAgentReviewNote(title)
    } else if isRecordButtonAtRest {
      showIssueState(title: title)
    }
  }

  private static func directFailureTitle(_ failure: DirectFailure) -> String {
    switch failure {
    case .captureUnavailable, .signInAgain: return "Tap to open app"
    case .noSpeech: return "No speech"
    case .setUpInApp: return "Set up in app"
    case .limitReached: return "Limit reached"
    case .tryAgain: return "Try again"
    case .sessionExpired: return "Start over"
    case .responseTruncated: return "Reply too long"
    }
  }

  @objc private func handleInsertHeldTapped() {
    guard !isDirectTakeActive, !isAgentGenerating else { return }
    recordButton.removeTarget(self, action: #selector(handleInsertHeldTapped), for: .touchUpInside)
    logRecordMarker("handleInsertHeldTapped")
    directDictation?.insertHeld()
    // Finished text is typed at once; a take not yet sent shows Transcribing first.
    if !isDirectTakeActive { refreshRecordButton() }
  }

  /// A take started or stopped waiting to be inserted: redraw a resting pill.
  private func directHeldChanged() {
    guard Self.directOwner === self, hasFullAccess else { return }
    guard !isDirectTakeActive, !isRemoteRecordingActive, !isDarwinStartPending, !isAgentReviewShown,
      waitForTranscriptTimer == nil, waitForAgentResultTimer == nil
    else { return }
    refreshRecordButton()
  }

  @objc private func handleDirectRecordTouchDown() {
    guard !isDirectTakeActive, !isAgentGenerating,
      !KeyboardHandoffProvider.shared.isMeetingRecording(),
      let direct = directDictation, direct.canRecordHere
    else { return }
    direct.attach(to: view)
    direct.prepareCapture()
  }

  @objc private func handleDirectRecordTouchCancel() {
    loadedDirectDictation?.cancelPreparedCapture()
  }

  private func startDirectDictationIfEligible() -> Bool {
    guard let direct = directDictation, direct.canRecordHere else { return false }
    clearRecordButtonTargets()
    // Idempotent; covers a web view never made because the model wasn't ready at appearance.
    // Capture waits for the page to load.
    direct.attach(to: view)
    let before = direct.state
    KeyboardHandoffProvider.shared.clearAgentRequest()
    isAgentRecordingActive = false
    direct.start()
    // A start that changed nothing (the snapshot changed since the pill was drawn, or it failed
    // the same way again) sends no state change: caller puts the pill back rather than leave it dead.
    if direct.state == before && !isDirectTakeActive {
      direct.cancelPreparedCapture()
      return false
    }
    return true
  }

  @objc private func handleDirectRecordTapped() {
    handleDirectRecordTap(playsFeedback: true)
  }

  private func handleDirectRecordTap(playsFeedback: Bool) {
    guard !isDirectTakeActive, !isAgentGenerating else {
      loadedDirectDictation?.cancelPreparedCapture()
      return
    }
    logRecordMarker("handleDirectRecordTapped")
    // A meeting may have started since the pill was drawn.
    if micBlockedByMeeting(playsFeedback: playsFeedback) {
      loadedDirectDictation?.cancelPreparedCapture()
      return
    }
    // Other audio (when pausing isn't enabled) or a call may have started since the pill was
    // drawn, so eligibility is rechecked at the tap.
    commitPinyinComposition()
    if !startDirectDictationIfEligible() {
      loadedDirectDictation?.cancelPreparedCapture()
      refreshRecordButton()
    }
  }

  @objc private func handleDarwinRecordTapped() {
    handleDarwinRecordTap(playsFeedback: true)
  }

  private func handleDarwinRecordTap(playsFeedback: Bool) {
    guard !isDarwinStartPending, !isRemoteRecordingActive, !isDirectTakeActive, !isAgentGenerating else { return }
    // A meeting may have started since the pill was drawn: no start notification, no pending start.
    if micBlockedByMeeting(playsFeedback: playsFeedback) {
      logRecordMarker("handleDarwinRecordTapped.meetingRecording")
      return
    }

    let provider = KeyboardHandoffProvider.shared
    if !canRecordInPlace() {
      logRecordMarker("handleDarwinRecordTapped.notInPlace")
      if !startDirectDictationIfEligible() {
        refreshRecordButton()
        clearRecordButtonTargets()
        showIssueState(title: "Tap to open app", opensApp: true)
      }
      return
    }

    clearRecordButtonTargets()
    commitPinyinComposition()

    provider.clearAgentRequest()
    isAgentRecordingActive = false
    cancelledProcessingJobId = nil
    isRemoteRecordingActive = false
    didRequestStopForCurrentSession = false
    logRecordMarker("handleDarwinRecordTapped.beforeRequest")
    provider.requestStart()
    isDarwinStartPending = true
    darwinStartPendingTicks = 0
    darwinStartActiveTicks = 0
    logRecordMarker("handleDarwinRecordTapped.afterRequest")

    showTransientRecordState(
      title: "Starting",
      systemImage: "ellipsis",
      background: Palette.accent,
      duration: 3.0
    )
  }

  private func handleDarwinStartFallback() {
    issueResetTimer?.invalidate()
    issueResetTimer = nil
    isDarwinStartPending = false
    darwinStartPendingTicks = 0
    darwinStartActiveTicks = 0
    didRequestStopForCurrentSession = false

    // Invalidate a native start still waiting for local startup, so it cannot record after this timeout.
    let provider = KeyboardHandoffProvider.shared
    let wasAgentSession = isAgentRecordingActive || isAgentActionInFlight
    cancelledProcessingJobId = provider.currentRecordingJobId()
    provider.cancelProcessingJob()
    provider.clearBackgroundSessionReady()
    provider.clearAgentRequest()
    if wasAgentSession {
      agentRecordingHeaderText = nil
      agentRecordingHint = nil
    }
    let selfHosted = hostIsOwnApp || provider.isContainingAppForeground()
    let meetingRecording = provider.isMeetingRecording()

    // A follow-up recording failed to start: the existing card versions are still
    // insertable, so restore the card instead of abandoning them to idle.
    if isAgentActionInFlight, !agentReviewVersions.isEmpty {
      isAgentActionInFlight = false
      isAgentRecordingActive = false
      restoreAgentReviewCard()
      flashAgentReviewNote(
        meetingRecording
          ? MeetingCaptureLease.unavailableHint
          : (selfHosted ? "Try again" : "Tap to open app")
      )
      logRecordMarker("handleDarwinStartFallback.restoreCard")
      return
    }
    let wasAgentRecording = isAgentRecordingActive
    isAgentActionInFlight = false
    isAgentRecordingActive = false
    agentReviewVersions = []
    agentReviewAnswers = []
    if meetingRecording {
      showMeetingRecordingHint()
      logRecordMarker("handleDarwinStartFallback.meetingRecording")
      return
    }
    if !wasAgentRecording, !selfHosted, startDirectDictationIfEligible() {
      logRecordMarker("handleDarwinStartFallback.directFallback")
      return
    }
    refreshRecordButton()
    // For a failed dictation start outside OpenWhispr, make the issue pill open the app for dictation.
    // For a failed agent start, keep the dictation wake link off (the wand button's own agent wake
    // link is already armed by refreshRecordButton() above) so tapping the pill does not silently
    // convert an Agent request into plain Dictation.
    let canOpenApp = !selfHosted && !wasAgentRecording
    if canOpenApp || wasAgentRecording { clearRecordButtonTargets() }
    showIssueState(title: canOpenApp ? "Tap to open app" : "Try again", opensApp: canOpenApp)
    logRecordMarker("handleDarwinStartFallback")
  }

  private func waitForTranscript() {
    var attempts = 0
    logRecordMarker("waitForTranscript.start")
    waitForTranscriptTimer?.invalidate()
    waitForTranscriptTimer = Timer.scheduledTimer(withTimeInterval: 0.75, repeats: true) { [weak self] t in
      guard let self else {
        t.invalidate()
        return
      }
      attempts += 1
      if self.consumePendingTranscriptIfAvailable(trigger: "waitForTranscript") {
        self.logRecordMarker("waitForTranscript.consumed", extra: "attempts=\(attempts)")
        t.invalidate()
        self.waitForTranscriptTimer = nil
        return
      }
      // The app reports failures through the shared status, but Darwin
      // delivery isn't guaranteed — poll it here rather than spinning on
      // "Transcribing" until the timeout.
      let status = KeyboardHandoffProvider.shared.transcriptionStatus()
      if status == "error" || status == "no_speech" || status == "setup_required" {
        self.logRecordMarker(
          "waitForTranscript.failedStatus",
          extra: "status=\(status ?? "-") attempts=\(attempts)"
        )
        let failureTitle: String
        switch status {
        case "no_speech": failureTitle = "No speech"
        case "setup_required": failureTitle = "Set up in app"
        default: failureTitle = Self.handoffErrorTitle(detail: KeyboardHandoffProvider.shared.transcriptionError())
        }
        self.surfaceHandoffFailure(title: failureTitle)
      } else if status == "idle", attempts > 4 {
        // Cancel/discard ended the job without a transcript; stop waiting
        // instead of spinning until the two-minute timeout. Grace ticks cover
        // the moment before the app stamps "transcribing" on a normal stop.
        self.logRecordMarker("waitForTranscript.idleReset", extra: "attempts=\(attempts)")
        t.invalidate()
        self.waitForTranscriptTimer = nil
        self.refreshRecordButton()
      } else if attempts > 160 {
        self.logRecordMarker("waitForTranscript.timeout")
        self.surfaceHandoffFailure(title: "Try again")
      }
    }
    if let waitForTranscriptTimer {
      RunLoop.main.add(waitForTranscriptTimer, forMode: .common)
    }
  }

  // MARK: - Agent generating + review

  /// Post-recording state for an agent job: the app is transcribing the spoken
  /// instruction and generating a reply. Shows the purple "Writing" pill with a
  /// cancel X and polls for the result.
  private func enterAgentGenerating() {
    // Reappearing mid-regeneration must retain the action's rejection threshold.
    if !isAgentGenerating { agentActionMinUpdatedAtMs = nil }
    isAgentGenerating = true
    showAgentWritingState()
    waitForAgentResult()
  }

  /// Regenerate path: the card's session is unchanged and no new recording runs,
  /// so the pre-action result is still readable. Fade the card out to the Phase 2
  /// "Writing" pill (keeping the local versions so error/cancel can restore it),
  /// then wait for a result the app wrote no earlier than the action's timestamp
  /// (agentActionMinUpdatedAtMs gates both the poll and the Darwin ready path).
  private func enterAgentRegenerating(minUpdatedAtMs: Int64) {
    isAgentGenerating = true
    isAgentActionInFlight = true
    agentActionMinUpdatedAtMs = minUpdatedAtMs
    hideAgentReviewCard(clearState: false)
    showAgentWritingState()
    waitForAgentResult()
  }

  private func showAgentWritingState() {
    issueResetTimer?.invalidate()
    issueResetTimer = nil
    clearRecordButtonTargets()
    loadedDirectDictation?.cancelPreparedCapture()
    dictationLinkHosting?.view.isUserInteractionEnabled = false
    applyRecordButtonStyle(
      title: "Writing",
      systemImage: "ellipsis",
      solidBackground: Palette.cleanupAccent,
      showsProcessingCancel: true
    )
  }

  /// Belt-and-suspenders poll (Darwin delivery of agent_ready/agent_error isn't
  /// guaranteed). Clone of waitForTranscript: 0.75s ticks, resolves on the shared
  /// status, additionally detects app death via a stale heartbeat and caps at ~75s.
  /// Adoption is gated by agentActionMinUpdatedAtMs: for a regenerate (session /
  /// recording-job unchanged, so the pre-action result is still readable) a result
  /// is accepted only once the app rewrites it at/after the action timestamp; for
  /// compose/follow-up it's nil and the first readable, non-superseded result wins.
  private func waitForAgentResult() {
    var attempts = 0
    logRecordMarker("waitForAgentResult.start")
    waitForAgentResultTimer?.invalidate()
    waitForAgentResultTimer = Timer.scheduledTimer(withTimeInterval: 0.75, repeats: true) { [weak self] t in
      guard let self else {
        t.invalidate()
        return
      }
      guard self.isAgentGenerating else {
        t.invalidate()
        self.waitForAgentResultTimer = nil
        return
      }
      attempts += 1

      let provider = KeyboardHandoffProvider.shared
      let status = provider.transcriptionStatus()

      if status == "agent_ready" {
        if let result = provider.readAgentResult() {
          if self.isAgentResultRejected(result) {
            // A cancelled/timed-out generation the app finished anyway. Drop the
            // stale result + status so it can't open a card; keep polling in case
            // a newer, legitimate result for this wait is still coming.
            self.logRecordMarker("waitForAgentResult.rejected", extra: "job=\(result.jobId)")
            provider.clearAgentResult()
            provider.clearTranscriptionStatus()
            return
          }
          if self.agentResultSatisfiesAction(result) {
            self.logRecordMarker("waitForAgentResult.ready", extra: "attempts=\(attempts)")
            self.handleAgentReady(result)
            return
          }
          // A pre-action result must still reach the timeout check below.
        } else {
          // Allow a few ticks for the result write to catch up with the status.
          if attempts > 8 { self.handleAgentError(detail: nil) }
          return
        }
      }

      if status == "agent_error" {
        self.logRecordMarker("waitForAgentResult.error", extra: "attempts=\(attempts)")
        self.handleAgentError(detail: provider.transcriptionError())
        return
      }

      // App-death detection: still generating but no fresh heartbeat ⇒ the app
      // process was jetsam'd mid-job; no result will ever land.
      if status == "agent_generating", !provider.isAppHeartbeatFresh() {
        self.logRecordMarker("waitForAgentResult.appDied", extra: "attempts=\(attempts)")
        self.surfaceAgentFailure(title: "Open OpenWhispr")
        return
      }

      // ~75s hard timeout (0.75s × 100). JS worst case (transcribe + 55s stream +
      // retry + 55s retry) can exceed this, so remember the job/action first: a
      // slow-but-successful result that lands later must be dropped, not shown.
      if attempts > 100 {
        self.logRecordMarker("waitForAgentResult.timeout")
        self.rememberRejectedAgentGeneration()
        self.surfaceAgentFailure(title: "Try again")
      }
    }
    if let waitForAgentResultTimer {
      RunLoop.main.add(waitForAgentResultTimer, forMode: .common)
    }
  }

  private func stopWaitingForAgentResult() {
    waitForAgentResultTimer?.invalidate()
    waitForAgentResultTimer = nil
  }

  /// Result landed: stop polling, clear the "generating" flags, and show the card
  /// on the newest result (its activeIndex). The new result supersedes any
  /// versions retained for an in-flight action.
  private func handleAgentReady(_ result: AgentResult) {
    stopWaitingForAgentResult()
    isAgentGenerating = false
    isAgentActionInFlight = false
    agentActionMinUpdatedAtMs = nil
    setProcessingCancelVisible(false)
    dismissDirectAssistantIfPresent()
    showAgentReviewCard(result)
  }

  /// agent_error routing. Mid-action (regenerate/follow-up) the existing versions
  /// stay insertable: restore the card and flash a transient note instead of
  /// dropping to idle; usage_limit still reads "Limit reached", others "Try
  /// again". With no card to keep, fall back to the Phase 2 issue pill.
  private func handleAgentError(detail: String?) {
    stopWaitingForAgentResult()
    isAgentGenerating = false
    agentActionMinUpdatedAtMs = nil
    setProcessingCancelVisible(false)
    KeyboardHandoffProvider.shared.clearTranscriptionStatus()
    KeyboardHandoffProvider.shared.clearAgentRequest()
    // session_expired means the session TTL lapsed — retrying the same session
    // can't succeed, so prompt a fresh start instead of the retryable "Try again".
    let title: String
    switch detail {
    case "usage_limit": title = "Limit reached"
    case "session_expired": title = "Start over"
    // An anonymous onboarding session; only creating an account clears it.
    case "account_required": title = "Create an account"
    // No agent provider is chosen for the Providers mode; retrying can't help.
    case "agent_setup_required": title = "Set up in app"
    // The model hit its output limit before finishing; retrying the same selection won't help.
    case "response_truncated": title = "Reply too long"
    default: title = "Try again"
    }
    if isAgentActionInFlight, !agentReviewVersions.isEmpty {
      isAgentActionInFlight = false
      restoreAgentReviewCard()
      flashAgentReviewNote(title)
      return
    }
    isAgentActionInFlight = false
    showIssueState(title: title)
  }

  /// Terminal agent failure that isn't a plain retry (app died, missing result).
  /// Mid-action, keep the card (existing versions insertable) with a note; else
  /// stop the shared status resurfacing, clear the request, and show the pill.
  private func surfaceAgentFailure(title: String) {
    stopWaitingForAgentResult()
    isAgentGenerating = false
    agentActionMinUpdatedAtMs = nil
    setProcessingCancelVisible(false)
    KeyboardHandoffProvider.shared.clearTranscriptionStatus()
    KeyboardHandoffProvider.shared.clearAgentRequest()
    if isAgentActionInFlight, !agentReviewVersions.isEmpty {
      isAgentActionInFlight = false
      restoreAgentReviewCard()
      flashAgentReviewNote(title)
      return
    }
    isAgentActionInFlight = false
    showIssueState(title: title)
  }

  /// Briefly flashes a transient note (an action error) in the top-centre slot,
  /// hiding the follow-up capsule while it shows, then restores the capsule. The
  /// card's versions stay insertable throughout — this is the card-scoped
  /// analogue of showTransientRecordState.
  private func flashAgentReviewNote(_ text: String) {
    agentReviewNoteResetTimer?.invalidate()
    agentReviewHeaderLabel.text = text
    agentReviewHeaderLabel.isHidden = false
    agentReviewFollowUpButton.isHidden = true
    UIAccessibility.post(notification: .announcement, argument: text)
    agentReviewNoteResetTimer = Timer.scheduledTimer(withTimeInterval: 1.6, repeats: false) { [weak self] _ in
      guard let self, self.isAgentReviewShown else { return }
      self.agentReviewHeaderLabel.isHidden = true
      self.agentReviewFollowUpButton.isHidden = false
    }
    if let agentReviewNoteResetTimer {
      RunLoop.main.add(agentReviewNoteResetTimer, forMode: .common)
    }
  }

  /// Ends a transient note at once, putting the "Ask for changes" capsule back in its slot.
  private func clearAgentReviewNote() {
    agentReviewNoteResetTimer?.invalidate()
    agentReviewHeaderLabel.isHidden = true
    agentReviewFollowUpButton.isHidden = false
  }

  /// Shows the card on the given result, adopting its versions and (newest)
  /// active index. Seeds the local pager/session state the middle controls act on.
  private func showAgentReviewCard(_ result: AgentResult, direct: Bool = false) {
    hideEmojiPanel()
    isAgentReviewShown = true
    isDirectReview = direct
    applyKeyboardHeight()
    agentReviewVersions = result.versions
    agentReviewAnswers = result.dispositions.map { $0 == "answer" }
    agentReviewActiveIndex = result.activeIndex
    agentReviewSessionId = result.sessionId
    // The capsule (not a stale header note) shows on a fresh card.
    clearAgentReviewNote()
    displayActiveAgentVersion()
    refreshAgentReviewControls()
    // Reset any lingering transient state on the (now hidden) record button.
    issueResetTimer?.invalidate()
    issueResetTimer = nil
    setProcessingCancelVisible(false)

    agentReviewCanvas.isUserInteractionEnabled = true
    UIView.animate(withDuration: 0.18, delay: 0, options: .curveEaseOut, animations: {
      self.agentReviewCanvas.alpha = 1
      self.rootStack.alpha = 0
    })
  }

  /// Loads the currently-paged version into the read-only text view, scrolled to
  /// the top. Pure UI — no App Group writes.
  private func displayActiveAgentVersion() {
    guard agentReviewVersions.indices.contains(agentReviewActiveIndex) else { return }
    agentReviewTextView.text = agentReviewVersions[agentReviewActiveIndex]
    agentReviewTextView.setContentOffset(.zero, animated: false)
  }

  /// Updates the 1/N pager (hidden when a single version) and gates the
  /// regenerate/follow-up controls on app-heartbeat freshness: fresh ⇒ the button
  /// handlers run; stale ⇒ the "Open OpenWhispr" wake-link overlay takes the tap.
  private func refreshAgentReviewControls() {
    let count = agentReviewVersions.count
    let showPager = count > 1
    // An answer is read, not sent: its main action copies it, and Insert moves to the bottom bar.
    let isAnswer = isActiveAgentVersionAnswer
    agentReviewInsertButton.setImage(UIImage(systemName: isAnswer ? "doc.on.doc" : "checkmark"), for: .normal)
    agentReviewInsertButton.accessibilityLabel = isAnswer ? "Copy" : "Insert"
    agentReviewAnswerInsertButton.isHidden = !isAnswer
    agentReviewPagerPrevButton.isHidden = !showPager
    agentReviewPagerNextButton.isHidden = !showPager
    agentReviewPagerLabel.isHidden = !showPager
    if showPager {
      agentReviewPagerLabel.text = "\(agentReviewActiveIndex + 1)/\(count)"
      agentReviewPagerPrevButton.isEnabled = agentReviewActiveIndex > 0
      agentReviewPagerNextButton.isEnabled = agentReviewActiveIndex < count - 1
      agentReviewPagerPrevButton.alpha = agentReviewPagerPrevButton.isEnabled ? 1.0 : 0.35
      agentReviewPagerNextButton.alpha = agentReviewPagerNextButton.isEnabled ? 1.0 : 0.35
    }

    // Regenerate/follow-up need the app alive. When its heartbeat is stale the
    // wake-link overlays each button (like the entry button's handoff link) so a
    // tap opens OpenWhispr instead of writing an action the dead app can't serve.
    // A card the keyboard wrote itself asks for its changes here too: the app never saw that
    // session, so neither link opens it.
    let appAlive = isDirectReview || KeyboardHandoffProvider.shared.isAppHeartbeatFresh()
    let canRecordFollowUp = isDirectReview || canRecordInPlace(logStale: false)
    agentReviewRegenerateWakeLink?.view.isUserInteractionEnabled = !appAlive
    // The follow-up wake opens the app to record; never over a meeting (the regenerate wake
    // records nothing). The app's heartbeat reads stale for the whole meeting (holding the
    // capture lease stops it), so without this the wake link would take the tap; with it off,
    // the button's own handler shows the meeting hint.
    agentReviewFollowUpWakeLink?.view.isUserInteractionEnabled =
      !canRecordFollowUp && !KeyboardHandoffProvider.shared.isMeetingRecording()
  }

  /// Fades the card out. Fully dismisses (clearState: true) after insert/dismiss;
  /// a regenerate keeps the local versions/session so error or cancel can restore
  /// the card without a re-read (clearState: false).
  private func hideAgentReviewCard(clearState: Bool = true) {
    isAgentReviewShown = false
    applyKeyboardHeight()
    agentReviewCanvas.isUserInteractionEnabled = false
    if clearState {
      isDirectReview = false
      agentReviewTextView.text = ""
      agentReviewVersions = []
      agentReviewAnswers = []
      agentReviewActiveIndex = 0
      agentReviewSessionId = ""
    }
    UIView.animate(withDuration: 0.18, delay: 0, options: .curveEaseOut, animations: {
      self.agentReviewCanvas.alpha = 0
      self.rootStack.alpha = self.recordingCanvas.isUserInteractionEnabled ? 0 : 1
    })
  }

  /// Restores the card from the retained local versions (used when a regenerate
  /// is cancelled or errors — the existing versions stay viewable/insertable).
  private func restoreAgentReviewCard() {
    guard !agentReviewVersions.isEmpty else { return }
    hideEmojiPanel()
    isAgentReviewShown = true
    applyKeyboardHeight()
    // A note flashed just before the card was hidden never reset itself (its timer only acts on a
    // shown card), so the capsule comes back here.
    clearAgentReviewNote()
    displayActiveAgentVersion()
    refreshAgentReviewControls()
    setProcessingCancelVisible(false)
    agentReviewCanvas.isUserInteractionEnabled = true
    UIView.animate(withDuration: 0.18, delay: 0, options: .curveEaseOut, animations: {
      self.agentReviewCanvas.alpha = 1
      self.rootStack.alpha = 0
    })
  }

  /// A revoked draft must never fall through to the app's handoff actions.
  private func validateReview() -> Bool {
    guard isAgentReviewShown else { return false }
    guard isDirectReview else { return true }
    guard hasFullAccess, let result = directDictation?.assistantResult,
      result.sessionId == agentReviewSessionId, result.versions == agentReviewVersions
    else {
      hideAgentReviewCard()
      refreshRecordButton()
      return false
    }
    return true
  }

  private func finishAgentReview() {
    if isDirectReview {
      loadedDirectDictation?.dismissAssistant(sessionId: agentReviewSessionId)
    } else {
      KeyboardHandoffProvider.shared.clearAgentResult()
      KeyboardHandoffProvider.shared.clearTranscriptionStatus()
    }
    hideAgentReviewCard()
  }

  /// The card's main action. A draft is inserted. An answer is copied and the card stays, so it
  /// can still be read, changed or inserted.
  @objc private func handleAgentReviewInsertTapped() {
    guard isActiveAgentVersionAnswer else {
      insertActiveAgentVersion()
      return
    }
    guard validateReview() else { return }
    playKeyClick()
    UIPasteboard.general.string = agentReviewTextView.text ?? ""
    logRecordMarker("handleAgentReviewInsertTapped.copy")
    flashAgentReviewNote("Copied")
  }

  @objc private func handleAgentReviewAnswerInsertTapped() {
    insertActiveAgentVersion()
  }

  /// Insert: drop the generated text into the field (natively replacing a
  /// still-live selection), flash "Inserted", clear the result, return to idle.
  private func insertActiveAgentVersion() {
    guard validateReview() else { return }
    let text = agentReviewTextView.text ?? ""
    playKeyClick()
    finishAgentReview()
    insertSmartText(text)
    logRecordMarker("handleAgentReviewInsertTapped", extra: "chars=\(text.count)")
    showTransientRecordState(
      title: "Inserted",
      systemImage: "checkmark",
      background: Palette.accent,
      duration: 1.1
    )
  }

  /// ✕ dismiss: discard the result and return to idle without inserting.
  @objc private func handleAgentReviewDismissTapped() {
    guard isAgentReviewShown else { return }
    playKeyClick()
    finishAgentReview()
    logRecordMarker("handleAgentReviewDismissTapped")
    refreshRecordButton()
  }

  /// ↻ regenerate: ask the app for a fresh version of the same session. The wake
  /// link handles the app-dead case, but re-check freshness here (the button may
  /// have been tapped in the same tick the app died). Writes the action, pokes
  /// the app, and transitions to "Writing" waiting for a result newer than now.
  @objc private func handleAgentReviewRegenerateTapped() {
    guard validateReview(), !isAgentGenerating, !isDirectTakeActive else { return }
    let provider = KeyboardHandoffProvider.shared
    // The keyboard's own session: it asks the server itself, with nothing recorded.
    if isDirectReview, let direct = directDictation {
      playKeyClick()
      if direct.assistantNeedsSetup || direct.assistantNeedsSignIn { openKeyboardSettings(); return }
      logRecordMarker("handleAgentReviewRegenerateTapped.direct")
      let sessionId = agentReviewSessionId
      isAgentActionInFlight = true
      isDirectAssistantTurn = true
      if let failure = direct.regenerateAssistant(sessionId: sessionId) {
        if isDirectAssistantTurn { endDirectAssistantTurn(failure: failure) }
        return
      }
      if isDirectTakeActive {
        hideAgentReviewCard()
        showAgentWritingState()
      }
      return
    }
    guard provider.isAppHeartbeatFresh() else {
      // App went stale between the layout refresh and this tap; re-gate so the
      // wake link takes over on the next interaction.
      refreshAgentReviewControls()
      return
    }
    playKeyClick()
    let atMs = provider.writeAgentRegenerateAction(sessionId: agentReviewSessionId)
    logRecordMarker("handleAgentReviewRegenerateTapped", extra: "session=\(agentReviewSessionId)")
    enterAgentRegenerating(minUpdatedAtMs: atMs)
  }

  /// Follow-up mic: refine the last reply by voice. Writes a follow-up request
  /// (reusing the session; no context re-capture) and starts recording in place
  /// with the "Describe your changes" caption. The normal pipeline then runs
  /// (transcribe → generate) and the card returns with the updated version.
  @objc private func handleAgentReviewFollowUpTapped() {
    guard validateReview(), !isAgentGenerating, !isDarwinStartPending, !isRemoteRecordingActive else { return }
    let provider = KeyboardHandoffProvider.shared
    // The follow-up records; the card stays up and says why instead. Checked before the app's
    // liveness: holding the capture lease stops the app's keep-alive heartbeat, so the app reads
    // as stale for the whole meeting and that guard would swallow the tap with no word.
    if provider.isMeetingRecording() {
      playKeyClick()
      logRecordMarker("handleAgentReviewFollowUpTapped.meetingRecording")
      flashAgentReviewNote(MeetingCaptureLease.unavailableHint)
      return
    }
    // The keyboard's own session: the change is recorded and asked for here.
    if isDirectReview, let direct = directDictation {
      guard !isDirectTakeActive else { return }
      playKeyClick()
      if direct.assistantNeedsSetup || direct.assistantNeedsSignIn { openKeyboardSettings(); return }
      // Other audio (when pausing isn't enabled) or a call blocks direct capture.
      guard direct.canAssistHere else {
        logRecordMarker("handleAgentReviewFollowUpTapped.directUnavailable")
        flashAgentReviewNote(Self.directFailureTitle(.tryAgain))
        return
      }
      logRecordMarker("handleAgentReviewFollowUpTapped.direct")
      let sessionId = agentReviewSessionId
      isAgentActionInFlight = true
      startDirectAssistant(
        field: .empty, followUpOf: sessionId, caption: "Describe your changes",
        hint: agentHint(from: Self.agentFollowUpHints)
      )
      if isDirectTakeActive { hideAgentReviewCard() }
      return
    }
    guard canRecordInPlace() else {
      refreshAgentReviewControls()
      return
    }
    playKeyClick()
    provider.writeAgentFollowUpRequest(sessionId: agentReviewSessionId)
    logRecordMarker("handleAgentReviewFollowUpTapped", extra: "session=\(agentReviewSessionId)")
    // Keep the versions so an error/cancel during the follow-up restores the card.
    isAgentActionInFlight = true
    isAgentRecordingActive = true
    hideAgentReviewCard(clearState: false)
    agentRecordingHint = agentHint(from: Self.agentFollowUpHints)
    startAgentRecordingInPlace(caption: "Describe your changes")
  }

  @objc private func handleAgentReviewPagerPrevTapped() {
    selectAgentVersion(agentReviewActiveIndex - 1)
  }

  @objc private func handleAgentReviewPagerNextTapped() {
    selectAgentVersion(agentReviewActiveIndex + 1)
  }

  private func selectAgentVersion(_ index: Int) {
    guard validateReview(), agentReviewVersions.indices.contains(index) else { return }
    playKeyClick()
    agentReviewActiveIndex = index
    if isDirectReview { directDictation?.selectAssistantVersion(index, sessionId: agentReviewSessionId) }
    displayActiveAgentVersion()
    refreshAgentReviewControls()
  }

  /// Whether a readable result may be adopted for the current wait. A regenerate
  /// (agentActionMinUpdatedAtMs set) requires the app to have rewritten the result
  /// at/after the action timestamp; compose/follow-up accept the first readable,
  /// non-superseded result. Gates both the poll and the Darwin agent_ready path.
  private func agentResultSatisfiesAction(_ result: AgentResult) -> Bool {
    guard let minUpdatedAtMs = agentActionMinUpdatedAtMs else { return true }
    guard let updatedAtMs = result.updatedAtMs else { return false }
    return Int64(updatedAtMs) >= minUpdatedAtMs
  }

  /// Records the in-flight generation as rejected so a late agent_ready/result
  /// the app writes after we stopped waiting (cancel or timeout) can never open a
  /// card. A regenerate is keyed by its action timestamp (the result jobId is
  /// "<atMs>-<uuid>"); a compose/follow-up by the current recording jobId.
  private func rememberRejectedAgentGeneration() {
    if let atMs = agentActionMinUpdatedAtMs {
      rejectedAgentActionAtMs.insert(atMs)
    }
    if let jobId = KeyboardHandoffProvider.shared.currentRecordingJobId(),
       !jobId.isEmpty {
      rejectedAgentJobIds.insert(jobId)
    }
  }

  /// True when the result belongs to a generation the user cancelled or that the
  /// keyboard timed out on. Consulted at every adoption point (poll, Darwin
  /// agent_ready, resume-on-reopen) so a stale result is dropped, not shown.
  private func isAgentResultRejected(_ result: AgentResult) -> Bool {
    if rejectedAgentJobIds.contains(result.jobId) { return true }
    if let dash = result.jobId.firstIndex(of: "-"),
       let atMs = Int64(result.jobId[..<dash]),
       rejectedAgentActionAtMs.contains(atMs) {
      return true
    }
    return false
  }
}

/// A validated snapshot of `keyboard_agent_result`: every generated version and
/// the app's chosen active index (for the 1/N pager), the session the reply
/// belongs to (for follow-up/regenerate actions), the recording job it belongs
/// to (for currency checks), and when the app wrote it (for the resume-on-reopen
/// freshness window and action-driven result waits).
private struct AgentResult {
  let versions: [String]
  let activeIndex: Int
  let sessionId: String
  let jobId: String
  let updatedAtMs: Double?
  /// "draft" or "answer" per version, as the app wrote them. Empty when it wrote none (an older
  /// app, or a card the keyboard wrote itself): every version is then a draft.
  var dispositions: [String] = []
}

/// What a dictation the keyboard sends itself translates into (`DirectDictationRuntime`'s
/// `readTranslation`): the effective target and its English label, nil when either is missing.
func directDictationTranslation() -> (code: String, label: String)? {
  let provider = KeyboardHandoffProvider.shared
  let translation = provider.translationSection()
  let style = provider.styleSection()
  return KeyboardOptionsMenu.effectiveTranslation(
    storedTarget: translation.selected,
    activeRule: style.effectiveActiveRule,
    languages: translation.all,
    applicable: !translation.locked
  )
}

/// Active custom style rule for `DirectDictationRuntime`'s `readStyleRule`.
func directDictationStyleRule() -> DirectStyleRule? {
  guard let rule = KeyboardHandoffProvider.shared.styleSection().effectiveActiveRule else {
    return nil
  }
  return DirectStyleRule(
    id: rule.id,
    mode: rule.mode,
    tone: rule.tone,
    customStyle: rule.customStyle,
    language: rule.language,
    translationTarget: rule.translationTarget,
    translationLabel: rule.translationLabel
  )
}

private struct KeyboardHandoffProvider {
  static let shared = KeyboardHandoffProvider()

  private static func infoString(_ key: String) -> String? {
    guard let value = Bundle.main.object(forInfoDictionaryKey: key) as? String else { return nil }
    let trimmed = value.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
  }

  private static var resolvedContainingAppBundleID: String {
    if let configured = infoString("OpenWhisprContainingAppBundleIdentifier") {
      return configured
    }
    let bundleID = Bundle.main.bundleIdentifier ?? "com.gizmolabs.openwhispr.keyboard"
    let suffix = ".keyboard"
    return bundleID.hasSuffix(suffix) ? String(bundleID.dropLast(suffix.count)) : bundleID
  }

  // Matches the app-side probe's identity exactly (nativeApplicationVersion +
  // nativeBuildVersion). A TestFlight rebuild bumps only CFBundleVersion, and
  // that alone must break equality — iOS can reset Full Access on any native
  // install, not just marketing releases.
  private static let bundleVersionIdentity: String = {
    let short = infoString("CFBundleShortVersionString") ?? "unknown"
    let build = infoString("CFBundleVersion") ?? "unknown"
    return "\(short)+\(build)"
  }()

  private var appGroupId: String {
    "group.\(Self.resolvedContainingAppBundleID)"
  }
  private let pendingTranscriptKey = "keyboard_pending_transcript"
  private let pendingTranscriptJobIdKey = "keyboard_pending_transcript_job_id"
  private let orphanedRawTranscriptKey = "keyboard_orphaned_raw_transcript"
  private let orphanedRawTranscriptJobIdKey = "keyboard_orphaned_raw_transcript_job_id"
  private let recordingJobIdKey = "keyboard_recording_job_id"
  private let recordingActiveKey = "keyboard_recording_active"
  private let audioLevelKey = "keyboard_audio_level"
  private let stopRequestedKey = "keyboard_stop_requested"
  private let stopRequestedAtMsKey = "keyboard_stop_requested_at_ms"
  private let startRequestedAtMsKey = "keyboard_start_requested_at_ms"
  private let cancelRequestedKey = "keyboard_cancel_requested"
  private let shownAtMsKey = "keyboard_shown_at_ms"
  private let shownAtVersionKey = "keyboard_shown_version"
  private let handoffIntentAtMsKey = "keyboard_handoff_intent_at_ms"
  private let backgroundSessionReadyKey = "background_session_ready"
  private let backgroundSessionWarmMicKey = "background_session_warm_mic"
  private let backgroundSessionHeartbeatKey = "background_session_heartbeat"
  private let transcriptionStatusKey = "keyboard_transcription_status"
  private let transcriptionErrorKey = "keyboard_transcription_error"
  private let transcriptionStatusUpdatedAtMsKey = "keyboard_transcription_status_updated_at_ms"
  private let dictationToneKey = "keyboard_dictation_tone"
  private let toneApplicableKey = "keyboard_tone_applicable"
  private let styleRulesKey = "keyboard_style_rules"
  private let activeStyleRuleIdKey = "keyboard_active_style_rule_id"
  // Translation: the app writes the language list and whether translation is available; the
  // target is shared (Off is the key's absence); only the keyboard writes its recents.
  private let translationTargetKey = "keyboard_translation_target"
  private let translationLanguagesKey = "keyboard_translation_languages"
  private let translationApplicableKey = "keyboard_translation_applicable"
  private let translationRecentsKey = "keyboard_translation_recents"
  // Dictation-agent mirror keys (app-written, persist across launches) and the
  // one-shot request / result channels shared with the main app.
  private let agentEnabledKey = "keyboard_agent_enabled"
  private let agentApplicableKey = "keyboard_agent_applicable"
  private let agentShareContextKey = "keyboard_agent_share_context"
  private let agentNameKey = "keyboard_agent_name"
  private let agentRequestKey = "keyboard_agent_request"
  private let agentJobKey = "keyboard_agent_job"
  private let agentResultKey = "keyboard_agent_result"
  private let agentActionKey = "keyboard_agent_action"
  private let agentActionAtMsKey = "keyboard_agent_action_at_ms"
  private let agentHintsHiddenUntilMsKey = "keyboard_agent_hints_hidden_until_ms"
  static let toneValues = ["default", "formal", "casual", "very_casual", "excited"]
  private static var darwinStartNotificationName: String {
    "\(resolvedContainingAppBundleID).startRecording"
  }
  private static var darwinStopNotificationName: String {
    "\(resolvedContainingAppBundleID).stopRecording"
  }
  private static var darwinAgentActionNotificationName: String {
    "\(resolvedContainingAppBundleID).agentAction"
  }

  private static let bundleToScheme: [String: String] = [
    "com.whatsapp.WhatsApp": "whatsapp://send",
    "net.whatsapp.WhatsApp": "whatsapp://send",
    "net.whatsapp.WhatsAppSMB": "whatsapp-business://",
    "com.burbn.instagram": "instagram://",
    "com.atebits.Tweetie2": "twitter://",
    "com.facebook.Facebook": "fb://",
    "com.facebook.Messenger": "fb-messenger://",
    "com.tinyspeck.chatlyio": "slack://",
    "com.skype.skype": "skype://",
    "ph.telegra.Telegraph": "tg://",
    "org.whispersystems.signal": "sgnl://",
    "com.viber": "viber://",
    "jp.naver.line": "line://",
    "com.google.Gmail": "googlegmail://",
    "com.google.Docs": "googledocs://",
    "com.microsoft.Office.Outlook": "ms-outlook://",
    "com.microsoft.skype.teams": "msteams://",
    "com.apple.mobilemail": "message://",
    "com.apple.MobileSMS": "sms://",
    "com.apple.mobilenotes": "mobilenotes://",
    "com.microsoft.teams": "msteams://",
    "notion.id": "notion://",
    "com.discord.Discord": "discord://",
    "com.linkedin.LinkedIn": "linkedin://",
    "com.reddit.Reddit": "reddit://",
    "com.hammerandchisel.discord": "discord://",
    "us.zoom.videomeetings": "zoomus://",
    "com.openai.chat": "chatgpt://",
    "com.google.chrome.ios": "googlechrome://",
    "com.apple.mobilesafari": "x-web-search://",
    "com.zhiliaoapp.musically": "snssdk1128://",
    "com.snapchat.snapchat": "snapchat://",
    "com.toyopagroup.picaboo": "snapchat://",
  ]

  private static let normalizedBundleToScheme: [String: String] = {
    var normalized: [String: String] = [:]
    for (bundle, scheme) in bundleToScheme {
      normalized[bundle.lowercased()] = scheme
    }
    return normalized
  }()

  func consumePendingTranscript() -> String? {
    guard let sharedDefaults = UserDefaults(suiteName: appGroupId) else {
      KeyboardLog.storage.error("Unable to open app-group defaults for keyboard handoff.")
      KeyboardLog.echo("Unable to open app-group defaults for keyboard handoff.")
      return nil
    }

    guard let raw = sharedDefaults.string(forKey: pendingTranscriptKey) else {
      return nil
    }

    let pendingJobId = sharedDefaults.string(forKey: pendingTranscriptJobIdKey)
    let activeJobId = sharedDefaults.string(forKey: recordingJobIdKey)
    if let pendingJobId,
       let activeJobId,
       !pendingJobId.isEmpty,
       !activeJobId.isEmpty,
       pendingJobId != activeJobId,
       isPendingSuperseded(pendingJobId: pendingJobId, activeJobId: activeJobId) {
      sharedDefaults.removeObject(forKey: pendingTranscriptKey)
      sharedDefaults.removeObject(forKey: pendingTranscriptJobIdKey)
      KeyboardLog.echo("MARKER consumePendingTranscript.stale pendingJob=\(pendingJobId) activeJob=\(activeJobId)")
      return nil
    }

    sharedDefaults.removeObject(forKey: pendingTranscriptKey)
    sharedDefaults.removeObject(forKey: pendingTranscriptJobIdKey)
    sharedDefaults.removeObject(forKey: recordingJobIdKey)
    resetTranscriptionStatus(in: sharedDefaults)
    sharedDefaults.synchronize()
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? nil : trimmed
  }

  fileprivate static var cachedSharedDefaults: UserDefaults?

  /// The App Group's defaults; nil without Full Access.
  func sharedDefaults() -> UserDefaults? {
    if let cached = Self.cachedSharedDefaults { return cached }
    guard let suite = UserDefaults(suiteName: appGroupId) else { return nil }
    Self.cachedSharedDefaults = suite
    return suite
  }

  /// The app is recording a meeting: its capture-lease heartbeat is fresh. Nothing in the
  /// keyboard may start audio then (see MeetingCaptureLease).
  func isMeetingRecording() -> Bool {
    MeetingCaptureLease.isMeetingRecording(
      defaults: sharedDefaults(), nowMs: Int64(Date().timeIntervalSince1970 * 1000)
    )
  }

  /// The App Group container, where learned words and emoji recents are kept.
  func containerURL() -> URL? {
    FileManager.default.containerURL(forSecurityApplicationGroupIdentifier: appGroupId)
  }

  func currentTone() -> String {
    guard let defaults = UserDefaults(suiteName: appGroupId),
          let raw = defaults.string(forKey: dictationToneKey),
          Self.toneValues.contains(raw) else {
      return "default"
    }
    return raw
  }

  func setTone(_ tone: String) {
    guard Self.toneValues.contains(tone),
          let defaults = UserDefaults(suiteName: appGroupId) else { return }
    defaults.set(tone, forKey: dictationToneKey)
    defaults.removeObject(forKey: activeStyleRuleIdKey)
    defaults.synchronize()
  }

  func styleRules() -> [KeyboardStyleRuleItem] {
    KeyboardOptionsMenu.decodeStyleRules(sharedDefaults()?.string(forKey: styleRulesKey))
  }

  func activeStyleRule() -> KeyboardStyleRuleItem? {
    KeyboardOptionsMenu.activeStyleRule(
      storedRuleId: sharedDefaults()?.string(forKey: activeStyleRuleIdKey),
      rules: styleRules()
    )
  }

  func setActiveStyleRule(_ ruleId: String?) {
    guard let defaults = sharedDefaults() else { return }
    if let ruleId, !ruleId.isEmpty {
      defaults.set(ruleId, forKey: activeStyleRuleIdKey)
    } else {
      defaults.removeObject(forKey: activeStyleRuleIdKey)
    }
    defaults.synchronize()
  }

  func styleSection() -> KeyboardOptionsMenu.StyleSection {
    let defaults = sharedDefaults()
    let rules = KeyboardOptionsMenu.decodeStyleRules(defaults?.string(forKey: styleRulesKey))
    return KeyboardOptionsMenu.styleSection(
      storedRuleId: defaults?.string(forKey: activeStyleRuleIdKey),
      storedTone: currentTone(),
      rules: rules,
      toneApplicable: isToneApplicable()
    )
  }

  func isToneApplicable() -> Bool {
    guard let defaults = UserDefaults(suiteName: appGroupId) else { return false }
    return defaults.string(forKey: toneApplicableKey) != "0"
  }

  // MARK: Translation

  /// The language dictation is translated into; nil (Off) when translation isn't available or the
  /// stored code is no longer listed.
  func translationTarget() -> String? {
    KeyboardOptionsMenu.effectiveTarget(
      stored: UserDefaults(suiteName: appGroupId)?.string(forKey: translationTargetKey),
      languages: translationLanguages(),
      applicable: isTranslationApplicable())
  }

  /// nil removes the key (Off); a code also moves to the front of the recents.
  func setTranslationTarget(_ code: String?) {
    guard let defaults = UserDefaults(suiteName: appGroupId) else { return }
    if let code {
      defaults.set(code, forKey: translationTargetKey)
      let recents = KeyboardOptionsMenu.recentsAfterSelecting(
        code, current: KeyboardOptionsMenu.decodeRecents(defaults.string(forKey: translationRecentsKey)))
      if let data = try? JSONEncoder().encode(recents), let json = String(data: data, encoding: .utf8) {
        defaults.set(json, forKey: translationRecentsKey)
      }
    } else {
      defaults.removeObject(forKey: translationTargetKey)
    }
    defaults.synchronize()
  }

  func translationLanguages() -> [TranslationLanguage] {
    KeyboardOptionsMenu.decodeLanguages(UserDefaults(suiteName: appGroupId)?.string(forKey: translationLanguagesKey))
  }

  /// Fails closed, unlike tone: without the app saying so, translation is locked.
  func isTranslationApplicable() -> Bool {
    UserDefaults(suiteName: appGroupId)?.string(forKey: translationApplicableKey) == "1"
  }

  /// Everything the options menu's Translate to submenu shows, read in one pass.
  func translationSection() -> KeyboardOptionsMenu.TranslateSection {
    let defaults = UserDefaults(suiteName: appGroupId)
    return KeyboardOptionsMenu.translateSection(
      stored: defaults?.string(forKey: translationTargetKey),
      languages: translationLanguages(),
      recents: KeyboardOptionsMenu.decodeRecents(defaults?.string(forKey: translationRecentsKey)),
      applicable: isTranslationApplicable())
  }

  // MARK: Dictation agent

  /// The dictation agent is off entirely unless the app has mirrored enabled=1.
  func isAgentEnabled() -> Bool {
    sharedDefaults()?.string(forKey: agentEnabledKey) == "1"
  }

  /// Applicable = the voice assistant can run: an account for Cloud, or its own
  /// provider. Not applicable ⇒ the entry button is dimmed and points the user at
  /// the app.
  func isAgentApplicable() -> Bool {
    UserDefaults(suiteName: appGroupId)?.string(forKey: agentApplicableKey) == "1"
  }

  /// Only when the user has opted in do we share the surrounding field text.
  func agentSharesContext() -> Bool {
    UserDefaults(suiteName: appGroupId)?.string(forKey: agentShareContextKey) == "1"
  }

  /// Display name shown in the recording/review headers ("Tell {name}…").
  func agentName() -> String {
    guard let raw = UserDefaults(suiteName: appGroupId)?.string(forKey: agentNameKey) else {
      return "your agent"
    }
    let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    return trimmed.isEmpty ? "your agent" : trimmed
  }

  /// The app hides the example instructions until this deadline while its own walkthrough says
  /// what to dictate (onboarding's voice assistant step). A deadline, so a step the app never left
  /// (killed mid-onboarding) stops hiding them on its own.
  func agentHintsHidden() -> Bool {
    guard let raw = UserDefaults(suiteName: appGroupId)?.string(forKey: agentHintsHiddenUntilMsKey),
          let untilMs = Double(raw) else { return false }
    return Date().timeIntervalSince1970 * 1000 < untilMs
  }

  /// True when the app has written its heartbeat within the last 5s (same rule
  /// used for recording-active). While the agent is generating, a stale/missing
  /// heartbeat means the app process died mid-job and no result is coming.
  func isAppHeartbeatFresh() -> Bool {
    guard let defaults = sharedDefaults(),
          let raw = defaults.string(forKey: backgroundSessionHeartbeatKey),
          let heartbeatMs = Double(raw) else { return false }
    return Date().timeIntervalSince1970 * 1000 - heartbeatMs <= 5_000
  }

  /// Writes the one-shot compose request the app consumes at recording start.
  /// selectedText is always captured; the before/after context only when the
  /// user opted in. Mirrors keyboardAgentSync's KeyboardAgentRequest shape.
  func writeAgentComposeRequest(
    selectedText: String?,
    contextBefore: String?,
    contextAfter: String?
  ) {
    guard let defaults = UserDefaults(suiteName: appGroupId) else { return }
    var payload: [String: Any] = [
      "kind": "compose",
      "requestedAtMs": Int(Date().timeIntervalSince1970 * 1000),
    ]
    if let selectedText, !selectedText.isEmpty { payload["selectedText"] = selectedText }
    if let contextBefore, !contextBefore.isEmpty { payload["contextBefore"] = contextBefore }
    if let contextAfter, !contextAfter.isEmpty { payload["contextAfter"] = contextAfter }
    guard let data = try? JSONSerialization.data(withJSONObject: payload),
          let json = String(data: data, encoding: .utf8) else { return }
    defaults.set(json, forKey: agentRequestKey)
    defaults.synchronize()
    KeyboardLog.echo("MARKER provider.writeAgentComposeRequest chars=\(json.count)")
  }

  func clearAgentRequest() {
    guard let defaults = UserDefaults(suiteName: appGroupId) else { return }
    defaults.removeObject(forKey: agentRequestKey)
    defaults.synchronize()
  }

  /// Writes a follow-up compose request that rides the existing recording flow:
  /// the app reuses `sessionId` so the reply threads onto the same session. No
  /// selectedText/context is re-captured — the follow-up refines the last reply.
  func writeAgentFollowUpRequest(sessionId: String) {
    guard let defaults = UserDefaults(suiteName: appGroupId) else { return }
    let payload: [String: Any] = [
      "kind": "follow_up",
      "sessionId": sessionId,
      "requestedAtMs": Int(Date().timeIntervalSince1970 * 1000),
    ]
    guard let data = try? JSONSerialization.data(withJSONObject: payload),
          let json = String(data: data, encoding: .utf8) else { return }
    defaults.set(json, forKey: agentRequestKey)
    defaults.synchronize()
    KeyboardLog.echo("MARKER provider.writeAgentFollowUpRequest session=\(sessionId)")
  }

  /// Writes the one-shot regenerate action + its epoch-ms twin, then pokes the
  /// app via the `.agentAction` Darwin notification. `requestId` uses the job-id
  /// timestamp-prefix style so the app can apply its timestamp-supersede rule;
  /// returns `atMs` so the caller can wait for a result written no earlier.
  @discardableResult
  func writeAgentRegenerateAction(sessionId: String) -> Int64 {
    let atMs = Int64(Date().timeIntervalSince1970 * 1000)
    guard let defaults = UserDefaults(suiteName: appGroupId) else { return atMs }
    let requestId = "\(atMs)-\(UUID().uuidString)"
    let payload: [String: Any] = [
      "type": "regenerate",
      "sessionId": sessionId,
      "requestId": requestId,
      "atMs": atMs,
    ]
    guard let data = try? JSONSerialization.data(withJSONObject: payload),
          let json = String(data: data, encoding: .utf8) else { return atMs }
    defaults.set(json, forKey: agentActionKey)
    defaults.set(String(atMs), forKey: agentActionAtMsKey)
    defaults.synchronize()
    postDarwinNotification(Self.darwinAgentActionNotificationName)
    KeyboardLog.echo("MARKER provider.writeAgentRegenerateAction session=\(sessionId) requestId=\(requestId)")
    return atMs
  }

  /// True when the app has snapshotted an agent job whose id matches the current
  /// recording. Lets the keyboard recover "this recording is an agent one" after
  /// it was rebuilt mid-recording (a common jetsam case on the handoff path).
  func hasAgentJobForCurrentRecording() -> Bool {
    guard let defaults = UserDefaults(suiteName: appGroupId),
          let activeJobId = defaults.string(forKey: recordingJobIdKey),
          !activeJobId.isEmpty,
          let raw = defaults.string(forKey: agentJobKey),
          let data = raw.data(using: .utf8),
          let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let jobId = object["jobId"] as? String else {
      return false
    }
    return jobId == activeJobId
  }

  /// Reads (without clearing) the agent result. Returns nil on absence/invalid
  /// JSON, or when the result's job is superseded by a newer recording — reusing
  /// the same timestamp-prefix staleness rule as pending transcripts.
  func readAgentResult() -> AgentResult? {
    guard let defaults = UserDefaults(suiteName: appGroupId),
          let raw = defaults.string(forKey: agentResultKey),
          let data = raw.data(using: .utf8),
          let object = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
          let versions = object["versions"] as? [String],
          !versions.isEmpty,
          let jobId = object["jobId"] as? String else {
      return nil
    }
    let activeIndex = object["activeIndex"] as? Int ?? 0
    let clampedIndex = min(max(activeIndex, 0), versions.count - 1)
    let updatedAtMs = (object["updatedAtMs"] as? NSNumber)?.doubleValue
    // Session identity drives follow-up/regenerate; fall back to the job id for
    // legacy writes that predate the session field.
    let sessionId = (object["sessionId"] as? String) ?? jobId
    // Used only when it lines up with the versions.
    let written = object["dispositions"] as? [String] ?? []
    let dispositions = written.count == versions.count ? written : []

    let activeJobId = defaults.string(forKey: recordingJobIdKey)
    if let activeJobId, !activeJobId.isEmpty, !jobId.isEmpty, activeJobId != jobId,
       isPendingSuperseded(pendingJobId: jobId, activeJobId: activeJobId) {
      KeyboardLog.echo("MARKER provider.readAgentResult.stale resultJob=\(jobId) activeJob=\(activeJobId)")
      return nil
    }

    return AgentResult(
      versions: versions,
      activeIndex: clampedIndex,
      sessionId: sessionId,
      jobId: jobId,
      updatedAtMs: updatedAtMs,
      dispositions: dispositions
    )
  }

  func clearAgentResult() {
    guard let defaults = UserDefaults(suiteName: appGroupId) else { return }
    defaults.removeObject(forKey: agentResultKey)
    defaults.synchronize()
  }

  /// Job IDs embed their creation time ("<ms>-<rand>") in every generator, so
  /// staleness is decided by age: a pending transcript is superseded only when
  /// the active job is strictly newer. A bookkeeping mismatch caused by the
  /// cross-process write race over the shared job-id key must not throw away
  /// the transcript the user is waiting on.
  private func isPendingSuperseded(pendingJobId: String, activeJobId: String) -> Bool {
    guard let pendingMs = jobCreationMs(pendingJobId),
          let activeMs = jobCreationMs(activeJobId) else {
      return true  // unparsable → keep the old strict-mismatch behaviour
    }
    return activeMs > pendingMs
  }

  private func jobCreationMs(_ jobId: String) -> Double? {
    guard let prefix = jobId.split(separator: "-").first else { return nil }
    return Double(prefix)
  }

  /// Stamps the App Group with the moment the keyboard came on screen so the
  /// main app can detect a successful keyboard switch during onboarding.
  func markShown() {
    guard let defaults = UserDefaults(suiteName: appGroupId) else { return }
    defaults.set(String(Int(Date().timeIntervalSince1970 * 1000)), forKey: shownAtMsKey)
    defaults.set(Self.bundleVersionIdentity, forKey: shownAtVersionKey)
    defaults.synchronize()
  }

  func isRecordingActive() -> Bool {
    guard let defaults = sharedDefaults() else { return false }
    guard defaults.string(forKey: recordingActiveKey) == "1" else { return false }

    // The host app writes a heartbeat every 1s while alive. If it's missing
    // or stale (>5s), the flag is a leftover from a crashed or killed session;
    // clear it so the keyboard doesn't get stuck showing the recording canvas.
    if let rawHeartbeat = defaults.string(forKey: backgroundSessionHeartbeatKey),
       let heartbeatMs = Double(rawHeartbeat) {
      let ageMs = Date().timeIntervalSince1970 * 1000 - heartbeatMs
      if ageMs <= 5_000 {
        return true
      }
      KeyboardLog.echo("MARKER isRecordingActive.staleHeartbeat clearing ageMs=\(Int(ageMs))")
    } else {
      KeyboardLog.echo("MARKER isRecordingActive.noHeartbeat clearing")
    }
    defaults.set("0", forKey: recordingActiveKey)
    defaults.synchronize()
    return false
  }

  func forceClearActiveFlag() {
    guard let defaults = sharedDefaults() else { return }
    defaults.set("0", forKey: recordingActiveKey)
    defaults.synchronize()
  }

  func clearBackgroundSessionReady() {
    guard let defaults = sharedDefaults() else { return }
    defaults.set("0", forKey: backgroundSessionReadyKey)
    defaults.synchronize()
  }

  func currentAudioLevel() -> Float {
    guard let defaults = UserDefaults(suiteName: appGroupId),
          let raw = defaults.string(forKey: audioLevelKey),
          let value = Float(raw) else { return 0 }
    return min(max(value, 0), 1)
  }

  func requestStop() {
    guard let defaults = UserDefaults(suiteName: appGroupId) else { return }
    let stoppedAt = String(Int64(Date().timeIntervalSince1970 * 1000))
    defaults.set(stoppedAt, forKey: stopRequestedAtMsKey)
    defaults.set("1", forKey: stopRequestedKey)
    defaults.set("transcribing", forKey: transcriptionStatusKey)
    defaults.set(stoppedAt, forKey: transcriptionStatusUpdatedAtMsKey)
    // The app stops on the Darwin post only for the stop request above, so flush it first.
    defaults.synchronize()
    postDarwinNotification(Self.darwinStopNotificationName)
    let state = recordingStateSnapshot()
    KeyboardLog.echo(
      "MARKER provider.requestStop sharedActive=\(state.active) sharedReady=\(state.ready) sharedWarm=\(state.warmMic) stopReq=\(state.stopRequested)"
    )
  }

  func requestCancel() {
    guard let defaults = sharedDefaults() else { return }
    let stoppedAt = String(Int64(Date().timeIntervalSince1970 * 1000))
    defaults.removeObject(forKey: startRequestedAtMsKey)
    defaults.set("1", forKey: cancelRequestedKey)
    defaults.set(stoppedAt, forKey: stopRequestedAtMsKey)
    defaults.set("1", forKey: stopRequestedKey)
    defaults.synchronize()
    postDarwinNotification(Self.darwinStopNotificationName)
    KeyboardLog.echo("MARKER provider.requestCancel")
  }

  func currentRecordingJobId() -> String? {
    sharedDefaults()?.string(forKey: recordingJobIdKey)
  }

  /// Cancel during the transcription phase (recording already stopped). Raises
  /// the cancel flag the app polls at its checkpoints and clears any transcript
  /// already written for this job, leaving the status idle.
  func cancelProcessingJob() {
    guard let defaults = sharedDefaults() else { return }
    defaults.removeObject(forKey: startRequestedAtMsKey)
    defaults.set("1", forKey: cancelRequestedKey)
    defaults.removeObject(forKey: pendingTranscriptKey)
    defaults.removeObject(forKey: pendingTranscriptJobIdKey)
    defaults.removeObject(forKey: orphanedRawTranscriptKey)
    defaults.removeObject(forKey: orphanedRawTranscriptJobIdKey)
    resetTranscriptionStatus(in: defaults)
    defaults.synchronize()
    KeyboardLog.echo("MARKER provider.cancelProcessingJob")
  }

  /// Drops a pending transcript that belongs to a cancelled job. Returns true
  /// when it discarded one, so the caller knows not to insert anything.
  func discardPendingTranscriptIfMatches(jobId: String) -> Bool {
    guard let defaults = UserDefaults(suiteName: appGroupId),
          defaults.string(forKey: pendingTranscriptKey) != nil,
          defaults.string(forKey: pendingTranscriptJobIdKey) == jobId else { return false }
    defaults.removeObject(forKey: pendingTranscriptKey)
    defaults.removeObject(forKey: pendingTranscriptJobIdKey)
    resetTranscriptionStatus(in: defaults)
    defaults.synchronize()
    KeyboardLog.echo("MARKER provider.discardPendingTranscriptIfMatches job=\(jobId)")
    return true
  }

  /// The bundle identifier of the app that contains this keyboard extension
  /// (the extension's own bundle id minus the ".keyboard" suffix).
  private var containingAppBundleID: String {
    Self.resolvedContainingAppBundleID
  }

  /// True when `bundle` is OpenWhispr itself (or one of its extensions), meaning
  /// the keyboard is running inside the app and a tap records in place rather
  /// than handing off. Mirrors the JS `isSelfHosted` check in useKeyboardHandoff.
  func isContainingAppBundle(_ bundle: String) -> Bool {
    let host = bundle.lowercased()
    let appBundle = containingAppBundleID.lowercased()
    guard !appBundle.isEmpty else { return false }
    return host == appBundle || host.hasPrefix(appBundle + ".")
  }

  func detectHostBundleID(from controller: UIInputViewController) -> String? {
    if let bundleId = controller.parent?.value(forKey: "_hostBundleID") as? String,
       bundleId != "<null>", !bundleId.isEmpty {
      KeyboardLog.echo("Host detected via KVC: \(bundleId)")
      return bundleId
    }
    KeyboardLog.echo("KVC host detection failed, parent=\(controller.parent != nil ? "present" : "nil")")

    guard let pid = controller.parent?.value(forKey: "_hostPID") else {
      KeyboardLog.echo("XPC host detection failed: no _hostPID")
      return nil
    }
    let selector = NSSelectorFromString("defaultService")
    guard let anyClass: AnyObject = NSClassFromString("PKService"),
          let pkService = anyClass as? NSObjectProtocol,
          pkService.responds(to: selector),
          let serverInis = pkService.perform(selector)?.takeUnretainedValue() as? NSObjectProtocol
    else { return nil }
    let personalities = serverInis.perform(NSSelectorFromString("personalities"))?.takeUnretainedValue()
    let bundleId = Bundle.main.bundleIdentifier ?? ""
    guard let dict = personalities as? NSDictionary,
          let infos = dict[bundleId] as? NSDictionary,
          let info = infos[pid] as? AnyObject,
          let con = info.perform(NSSelectorFromString("connection"))?.takeUnretainedValue() as? NSObjectProtocol
    else { return nil }
    let xpcCon = con.perform(NSSelectorFromString("_xpcConnection"))?.takeUnretainedValue()
    guard let xpcCon = xpcCon else { return nil }
    guard let handle = dlopen("/usr/lib/libc.dylib", RTLD_NOW) else { return nil }
    defer { dlclose(handle) }
    guard let sym = dlsym(handle, "xpc_connection_copy_bundle_id") else { return nil }
    typealias XPCFunc = @convention(c) (AnyObject) -> UnsafePointer<CChar>?
    let cFunc = unsafeBitCast(sym, to: XPCFunc.self)
    guard let response = cFunc(xpcCon) else { return nil }
    return String(cString: response)
  }

  func hostUrlScheme(from controller: UIInputViewController) -> String? {
    guard let bundleId = detectHostBundleID(from: controller) else { return nil }
    return Self.bundleToScheme[bundleId] ?? Self.normalizedBundleToScheme[bundleId.lowercased()]
  }

  func storeHostReturnInfo(from controller: UIInputViewController) {
    guard let defaults = UserDefaults(suiteName: appGroupId) else { return }
    if let scheme = hostUrlScheme(from: controller) {
      defaults.set(scheme, forKey: "keyboard_return_url")
      KeyboardLog.echo("Stored return URL: \(scheme)")
    } else {
      KeyboardLog.echo("No return URL scheme found for host")
    }
    if let bundle = detectHostBundleID(from: controller) {
      defaults.set(bundle, forKey: "keyboard_return_bundle")
    }
    defaults.synchronize()
  }

  func isBackgroundSessionReady(logStale: Bool = true) -> Bool {
    guard let defaults = sharedDefaults() else { return false }
    guard defaults.string(forKey: backgroundSessionReadyKey) == "1" else { return false }

    guard let rawHeartbeat = defaults.string(forKey: backgroundSessionHeartbeatKey),
          let heartbeatMs = Double(rawHeartbeat) else {
      if logStale {
        KeyboardLog.echo("MARKER provider.backgroundReady.noHeartbeat appAssumedDead")
      }
      return false
    }

    let ageMs = Date().timeIntervalSince1970 * 1000 - heartbeatMs
    if ageMs <= 5_000 {
      return true
    }
    if logStale {
      KeyboardLog.echo("MARKER provider.backgroundReady.heartbeatStale ageMs=\(Int(ageMs))")
    }
    return false
  }

  /// True when the containing app (OpenWhispr) is itself in the foreground, so
  /// the keyboard is running inside our own app and a tap should record in place
  /// rather than hand off. The app refreshes this timestamp every couple seconds
  /// while foreground and clears it on background; a stale value (app killed)
  /// fails the freshness check, so another host app never reads a false positive.
  /// Private-API host bundle-id detection is unreliable, so this is the signal.
  func isContainingAppForeground() -> Bool {
    guard let defaults = sharedDefaults() else { return false }
    guard let raw = defaults.string(forKey: "containing_app_foreground_at_ms"),
          let atMs = Double(raw) else { return false }
    let ageMs = Date().timeIntervalSince1970 * 1000 - atMs
    return ageMs <= 5_000
  }

  func requestStart() {
    if let defaults = UserDefaults(suiteName: appGroupId) {
      let nowMs = Int64(Date().timeIntervalSince1970 * 1000)
      let nowMsString = String(nowMs)
      let jobId = "\(nowMs)-\(UUID().uuidString)"
      defaults.set("0", forKey: stopRequestedKey)
      defaults.removeObject(forKey: cancelRequestedKey)
      defaults.removeObject(forKey: stopRequestedAtMsKey)
      defaults.set("0", forKey: recordingActiveKey)
      defaults.removeObject(forKey: audioLevelKey)
      defaults.removeObject(forKey: pendingTranscriptKey)
      defaults.removeObject(forKey: pendingTranscriptJobIdKey)
      defaults.removeObject(forKey: orphanedRawTranscriptKey)
      defaults.removeObject(forKey: orphanedRawTranscriptJobIdKey)
      defaults.set(jobId, forKey: recordingJobIdKey)
      // The app starts on the Darwin post only for this stamp: any app can
      // post the name, only our own targets can write the App Group.
      defaults.set(nowMsString, forKey: startRequestedAtMsKey)
      defaults.set("recording", forKey: transcriptionStatusKey)
      defaults.set(nowMsString, forKey: transcriptionStatusUpdatedAtMsKey)
      defaults.removeObject(forKey: transcriptionErrorKey)
      // Flush before the Darwin post: the app's start handler records under
      // whatever job id it reads, and a stale snapshot here is how recordings
      // end up keyed to the previous session's id (see resolveRecordingJobId's
      // echo-write for the other half of this handshake).
      defaults.synchronize()
      let state = recordingStateSnapshot()
      KeyboardLog.echo(
        "MARKER provider.requestStart.reset jobId=\(jobId) sharedActive=\(state.active) sharedReady=\(state.ready) sharedWarm=\(state.warmMic) stopReq=\(state.stopRequested)"
      )
    }

    postDarwinNotification(Self.darwinStartNotificationName)
    let state = recordingStateSnapshot()
    KeyboardLog.echo(
      "MARKER provider.requestStart.posted sharedActive=\(state.active) sharedReady=\(state.ready) sharedWarm=\(state.warmMic) stopReq=\(state.stopRequested)"
    )
  }

  func recordingStateSnapshot() -> (active: String, ready: String, stopRequested: String, warmMic: String) {
    guard let defaults = UserDefaults(suiteName: appGroupId) else {
      return ("?", "?", "?", "?")
    }
    return (
      defaults.string(forKey: recordingActiveKey) ?? "-",
      defaults.string(forKey: backgroundSessionReadyKey) ?? "-",
      defaults.string(forKey: stopRequestedKey) ?? "-",
      defaults.string(forKey: backgroundSessionWarmMicKey) ?? "-"
    )
  }

  func transcriptionStatus() -> String? {
    guard let defaults = UserDefaults(suiteName: appGroupId) else { return nil }
    return defaults.string(forKey: transcriptionStatusKey)
  }

  /// The error detail riding alongside an error status: `usage_limit`,
  /// `session_expired`, or a free-form message.
  func transcriptionError() -> String? {
    UserDefaults(suiteName: appGroupId)?.string(forKey: transcriptionErrorKey)
  }

  /// Milliseconds since the shared transcription status last changed, or nil
  /// when no writer has stamped it (e.g. right after the app reset state).
  func transcriptionStatusAgeMs() -> Int? {
    guard let defaults = UserDefaults(suiteName: appGroupId),
          let raw = defaults.string(forKey: transcriptionStatusUpdatedAtMsKey),
          let updatedAtMs = Double(raw) else { return nil }
    return Int(Date().timeIntervalSince1970 * 1000 - updatedAtMs)
  }

  func clearTranscriptionStatus() {
    guard let defaults = UserDefaults(suiteName: appGroupId) else { return }
    resetTranscriptionStatus(in: defaults)
    defaults.synchronize()
  }

  private func resetTranscriptionStatus(in defaults: UserDefaults) {
    defaults.set("idle", forKey: transcriptionStatusKey)
    defaults.removeObject(forKey: transcriptionErrorKey)
    defaults.removeObject(forKey: transcriptionStatusUpdatedAtMsKey)
  }

  /// Stamped on every Activate tap so the main app can recover the handoff if
  /// the deep link itself never arrives (cold-launch getInitialURL race).
  func markHandoffIntent(agent: Bool) {
    guard let defaults = UserDefaults(suiteName: appGroupId) else { return }
    defaults.removeObject(forKey: cancelRequestedKey)
    if !agent { defaults.removeObject(forKey: agentRequestKey) }
    // Keep the tap kind and timestamp together even if launch cleanup drops the request.
    let stamp = String(Int(Date().timeIntervalSince1970 * 1000))
    defaults.set(agent ? "agent:" + stamp : stamp, forKey: handoffIntentAtMsKey)
    defaults.synchronize()
    KeyboardLog.echo("MARKER provider.markHandoffIntent")
  }

  private func postDarwinNotification(_ name: String) {
    let center = CFNotificationCenterGetDarwinNotifyCenter()
    CFNotificationCenterPostNotification(
      center,
      CFNotificationName(name as CFString),
      nil,
      nil,
      true
    )
  }
}

extension KeyboardViewController: UIInputViewAudioFeedback {
  var enableInputClicksWhenVisible: Bool { true }
}

extension KeyboardViewController: EmojiPanelDelegate {
  func emojiPanel(_ panel: EmojiPanelView, didPick emoji: String) {
    playKeyClick()
    // Past the search routing: a picked emoji always goes into the document.
    let searching = isEmojiSearching
    isEmojiSearching = false
    typeText(emoji)
    isEmojiSearching = searching
    refreshAfterEdit()
  }

  func emojiPanelDidTapDelete(_ panel: EmojiPanelView) {
    playKeyClick()
    deleteBackwardOnce()
    refreshAfterEdit()
  }

  func emojiPanelDidTapLetters(_ panel: EmojiPanelView) {
    playKeyClick()
    if layoutMode != .letters { returnToLetters() }
    hideEmojiPanel()
  }

  func emojiPanelDidTapSearch(_ panel: EmojiPanelView) { beginEmojiSearch() }

  func emojiPanelDidCancelSearch(_ panel: EmojiPanelView) { endEmojiSearch() }

  func emojiPanelDidTriggerFeedback(_ panel: EmojiPanelView) {
    if typingSettings.hapticsEnabled { keyFeedback.tick() }
  }
}
