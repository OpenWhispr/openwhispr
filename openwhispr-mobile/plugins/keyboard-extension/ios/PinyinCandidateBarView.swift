import UIKit

/// The Chinese candidate bar: what the pinyin typed so far may stand for, best first, in a
/// row that scrolls. It takes the suggestion bar's place while the typing language is
/// Chinese. It only draws and reports taps; `PinyinSession` decides what it holds.
final class PinyinCandidateBarView: UIView {
  private enum Look {
    static let font = UIFont.systemFont(ofSize: 19, weight: .regular)
    static let sidePadding: CGFloat = 13
    static let minimumWidth: CGFloat = 40
    static let pendingInset = UIEdgeInsets(top: 4, left: 2, bottom: 4, right: 2)
    static let pendingCornerRadius: CGFloat = 7
  }

  /// Cancels button tracking on horizontal drags so users can scroll across candidates even
  /// when every pixel of the bar is covered by UIButton subviews.
  private final class CandidateScrollView: UIScrollView {
    override func touchesShouldCancel(in view: UIView) -> Bool { true }
  }

  /// The index of the candidate tapped, in what `show` was last given.
  var onPick: ((Int) -> Void)?
  private(set) var titles: [String] = []
  private var highlightsFirst = false

  private let scrollView = CandidateScrollView()
  private let highlight = UIView()
  private var buttons: [UIButton] = []

  override init(frame: CGRect) {
    super.init(frame: frame)
    scrollView.showsHorizontalScrollIndicator = false
    scrollView.showsVerticalScrollIndicator = false
    scrollView.alwaysBounceHorizontal = true
    scrollView.canCancelContentTouches = true
    scrollView.delaysContentTouches = false
    scrollView.autoresizingMask = [.flexibleWidth, .flexibleHeight]
    scrollView.frame = bounds
    addSubview(scrollView)
    highlight.isUserInteractionEnabled = false
    highlight.layer.cornerRadius = Look.pendingCornerRadius
    highlight.layer.cornerCurve = .continuous
    highlight.backgroundColor = UIColor { traits in
      traits.userInterfaceStyle == .dark ? UIColor(white: 1, alpha: 0.16) : UIColor(white: 1, alpha: 0.75)
    }
    highlight.isHidden = true
    scrollView.addSubview(highlight)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

  /// `highlightsFirst`: the first is what the space bar takes.
  func show(_ titles: [String], highlightsFirst: Bool) {
    guard titles != self.titles || highlightsFirst != self.highlightsFirst else { return }
    self.titles = titles
    self.highlightsFirst = highlightsFirst
    while buttons.count < titles.count {
      let button = UIButton(type: .custom)
      button.setTitleColor(.label, for: .normal)
      button.setTitleColor(UIColor.label.withAlphaComponent(0.4), for: .highlighted)
      button.titleLabel?.font = Look.font
      button.tag = buttons.count
      button.addTarget(self, action: #selector(handleTapped(_:)), for: .touchUpInside)
      scrollView.addSubview(button)
      buttons.append(button)
    }
    for (index, button) in buttons.enumerated() {
      if index < titles.count {
        let title = titles[index]
        button.isHidden = false
        button.setTitle(title, for: .normal)
        button.accessibilityLabel = title
        button.accessibilityTraits = (highlightsFirst && index == 0) ? [.button, .selected] : .button
      } else {
        button.isHidden = true
      }
    }
    scrollView.setContentOffset(.zero, animated: false)
    setNeedsLayout()
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    var x: CGFloat = 0
    for (index, title) in titles.enumerated() {
      let button = buttons[index]
      let text = (title as NSString).size(withAttributes: [.font: Look.font]).width
      let width = max(Look.minimumWidth, ceil(text) + 2 * Look.sidePadding)
      button.frame = CGRect(x: x, y: 0, width: width, height: bounds.height)
      x += width
    }
    scrollView.contentSize = CGSize(width: x, height: bounds.height)
    if highlightsFirst, !titles.isEmpty, let first = buttons.first {
      highlight.frame = first.frame.inset(by: Look.pendingInset)
      highlight.isHidden = false
    } else {
      highlight.isHidden = true
    }
  }

  @objc private func handleTapped(_ sender: UIButton) {
    guard titles.indices.contains(sender.tag) else { return }
    onPick?(sender.tag)
  }
}
