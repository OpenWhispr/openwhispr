import CoreText
import UIKit
import WebKit

/// Whether the running system can draw an emoji. The catalog lists every emoji Unicode has,
/// and one the system's font doesn't know would show as a box or as its parts side by side.
enum EmojiDrawability {
  private static let fontName = "AppleColorEmoji"
  private static let font = CTFontCreateWithName(fontName as CFString, 16, nil)

  /// True when the string shapes to one glyph of Apple Color Emoji: no missing glyph, no other
  /// font standing in, and a joined sequence (a family, a flag, a skin tone) not falling apart.
  static func canDraw(_ string: String) -> Bool {
    let attributes = [NSAttributedString.Key(kCTFontAttributeName as String): font]
    let line = CTLineCreateWithAttributedString(NSAttributedString(string: string, attributes: attributes))
    guard let runs = CTLineGetGlyphRuns(line) as? [CTRun], runs.count == 1, CTRunGetGlyphCount(runs[0]) == 1 else {
      return false
    }
    var glyph = CGGlyph(0)
    CTRunGetGlyphs(runs[0], CFRange(location: 0, length: 1), &glyph)
    let runAttributes = CTRunGetAttributes(runs[0]) as NSDictionary
    guard glyph != 0, let runFont = runAttributes[kCTFontAttributeName as String] else { return false }
    // A CoreFoundation type: the cast can't fail.
    return CTFontCopyPostScriptName(runFont as! CTFont) as String == fontName
  }
}

protocol EmojiPanelDelegate: AnyObject {
  /// Insert this emoji. The panel has already recorded it in Recents.
  func emojiPanel(_ panel: EmojiPanelView, didPick emoji: String)
  /// Delete backward in the document; repeats while the key is held.
  func emojiPanelDidTapDelete(_ panel: EmojiPanelView)
  /// Back to the letter keys.
  func emojiPanelDidTapLetters(_ panel: EmojiPanelView)
  /// The search field was tapped: show the letter keys, route them to the panel and call
  /// `beginSearch()`.
  func emojiPanelDidTapSearch(_ panel: EmojiPanelView)
  /// The search field's ✕ was tapped: call `endSearch()` and bring the panel back.
  func emojiPanelDidCancelSearch(_ panel: EmojiPanelView)
  /// Light haptic tick for category scrubbing and skin-tone popovers.
  func emojiPanelDidTriggerFeedback(_ panel: EmojiPanelView)
}

/// The emoji keyboard: a capsule search field, a native category header above horizontally
/// scrolling emoji columns, and a bottom navigation bar with ABC, scrubbable category icons,
/// and delete. In browsing mode it takes over the full keyboard surface; while searching it
/// collapses to the search field and a single strip of results (`searchHeight`) above the
/// letter keys.
///
/// Every emoji is drawn as HTML text in one web view, never by UIKit: CoreText keeps a bitmap
/// of each colour glyph it rasterises in a cache that is never emptied, about 60–100 MB for
/// the whole catalog, charged to this process, which iOS ends at roughly 40 MB. In a web view
/// the glyphs are drawn, and cached, in WebKit's own process. The field, section header,
/// category bar and "no results" label stay native.
final class EmojiPanelView: UIView, WKNavigationDelegate {
  struct GridMetrics: Equatable {
    let cellWidth: CGFloat
    let cellHeight: CGFloat
    let rows: Int
    let fontSize: CGFloat
  }

  /// The height to give the panel while `isSearching`.
  static let searchHeight: CGFloat = 94
  /// Extra height added to phone portrait keyboards while browsing emoji so four generous
  /// rows fit beneath the search capsule and section header (three on 320pt compact), matching
  /// native iOS.
  static let portraitExtraHeight: CGFloat = 16

  weak var delegate: EmojiPanelDelegate?

  /// The typing language: what search matches against and what the labels are written in.
  var language: TypingLanguage {
    didSet {
      guard language != oldValue else { return }
      updateLabels()
      // The page carries each emoji's name in the typing language, so it is built again.
      if webView != nil { loadPage() }
      updateSearchResults()
    }
  }

  private(set) var isSearching = false

  /// The query in the search field. The controller sends typed keys here while `isSearching`.
  var searchText = "" {
    didSet {
      guard searchText != oldValue else { return }
      updateSearchField()
      updateSearchResults()
    }
  }

  private let catalog: EmojiCatalog
  private let preferences: EmojiPreferences
  private var recents: [String] = []
  private var hadRecents = false
  private var results: [Emoji] = []

  /// Made when the panel first comes on screen: the web view and its page of every emoji.
  private var webView: WKWebView?
  private let messages = EmojiMessageHandler()
  /// Whether the page has loaded and shows the panel's current state. Until then the grid
  /// is empty; the tests and the simulator harness wait for it.
  private(set) var isContentReady = false
  private var pageMetrics: GridMetrics?

  /// For screenshot tests: the emoji as WebKit draws them, and where in the panel. A layer
  /// render of the panel shows none of it, since the page is drawn in another process.
  func snapshotContent(_ completion: @escaping (UIImage?, CGRect) -> Void) {
    guard let webView else { return completion(nil, .zero) }
    webView.takeSnapshot(with: nil) { image, _ in completion(image, webView.frame) }
  }

  private let searchField = UIControl()
  private let searchIcon = UIImageView()
  private let searchLabel = UILabel()
  private let caret = UIView()
  private let cancelSearchButton = UIButton(type: .system)
  private let sectionHeaderLabel = UILabel()
  private let emptyLabel = UILabel()
  private let tabBar = UIView()
  private let categoryStrip = CategoryScrubStrip()
  private let tabSelectionPill = UIView()
  private let lettersButton = EmojiActionButton(type: .custom)
  private let deleteButton = EmojiActionButton(type: .custom)
  private var tabButtons: [CategoryTabButton] = []
  private(set) var selectedSection = 0
  private var deleteTimer: Timer?

  /// Exposed for tests inspecting the active category title.
  var currentSectionTitle: String? { sectionHeaderLabel.text }

  private static let horizontalPad: CGFloat = 10

  private static func dynamicColor(light: UIColor, dark: UIColor) -> UIColor {
    UIColor { traits in traits.userInterfaceStyle == .dark ? dark : light }
  }

  private enum Look {
    static let searchBackground = dynamicColor(
      light: UIColor(white: 0, alpha: 0.08),
      dark: UIColor(white: 1, alpha: 0.14)
    )
    static let tabPillBackground = dynamicColor(
      light: UIColor(white: 0, alpha: 0.11),
      dark: UIColor(white: 1, alpha: 0.22)
    )
    static let actionPressedBackground = dynamicColor(
      light: UIColor(white: 0, alpha: 0.09),
      dark: UIColor(white: 1, alpha: 0.18)
    )
    static let activeTabTint = dynamicColor(
      light: UIColor(white: 0, alpha: 0.88),
      dark: .white
    )
    static let inactiveTabTint = dynamicColor(
      light: UIColor(white: 0, alpha: 0.40),
      dark: UIColor(white: 1, alpha: 0.45)
    )
    static let disabledTabTint = dynamicColor(
      light: UIColor(white: 0, alpha: 0.20),
      dark: UIColor(white: 1, alpha: 0.22)
    )
  }

  init(catalog: EmojiCatalog, preferences: EmojiPreferences, language: TypingLanguage) {
    self.catalog = catalog
    self.preferences = preferences
    self.language = language
    super.init(frame: .zero)
    backgroundColor = .clear
    messages.target = self
    setUpEmptyLabel()
    setUpSearchField()
    setUpSectionHeader()
    setUpTabBar()
    updateLabels()
    reloadRecents()
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

  deinit {
    deleteTimer?.invalidate()
  }

  // MARK: Search

  func beginSearch() {
    guard !isSearching else { return }
    isSearching = true
    searchText = ""
    modeChanged()
  }

  func endSearch() {
    guard isSearching else { return }
    isSearching = false
    searchText = ""
    // JS `mode(false)` scrolls back to the start; match the native header and pill upfront.
    selectedSection = recents.isEmpty ? 1 : 0
    modeChanged()
    updateTabs(animated: false)
  }

  func appendSearch(_ text: String) { searchText += text }

  func appendSearchWord(_ word: String) {
    let needsSpace = searchText.last.map { !$0.isWhitespace } ?? false
    appendSearch((needsSpace ? " " : "") + word + " ")
  }

  func deleteSearchBackward() {
    if !searchText.isEmpty { searchText.removeLast() }
  }

  /// Takes the Recents list from the preferences again. The panel does this itself each time
  /// it comes on screen, never while it is showing: emoji jumping to the front under the
  /// finger would make the next tap land on the wrong one.
  func reloadRecents() {
    recents = preferences.recents.filter(catalog.canDraw)
    if recents.isEmpty, selectedSection == 0, !isSearching {
      selectedSection = 1
    } else if !recents.isEmpty, !hadRecents, !isContentReady, selectedSection == 1, !isSearching {
      // Before the page loads, scroll is guaranteed 0 so newly populated Recents sits at x = 0.
      // Once loaded, JS `recents(html)` reports the visible section at the real scroll offset.
      selectedSection = 0
    }
    hadRecents = !recents.isEmpty
    showRecents()
    if isSearching, searchText.isEmpty { showStrip() }
    updateTabs(animated: false)
  }

  /// Selects a category section and scrolls the grid to it. Exposed for scrubbing and tests.
  func selectSection(_ section: Int, animated: Bool = false, haptic: Bool = false) {
    guard !isSearching, tabButtons.indices.contains(section), itemCount(in: section) > 0 else { return }
    let changed = section != selectedSection
    selectedSection = section
    updateTabs(animated: animated)
    run("go", section)
    if haptic, changed { delegate?.emojiPanelDidTriggerFeedback(self) }
  }

  private func modeChanged() {
    stopDeleting()
    tabBar.isHidden = isSearching
    sectionHeaderLabel.isHidden = isSearching
    updateSearchField()
    updateCaretAnimation()
    run("mode", isSearching)
    updateSearchResults()
    setNeedsLayout()
  }

  private func updateSearchResults() {
    results = isSearching ? catalog.search(searchText, language: language, limit: 60) : []
    emptyLabel.isHidden = !(isSearching && !searchText.isEmpty && results.isEmpty)
    if isSearching { showStrip() }
  }

  /// The search strip: the results, or Recents for an empty query, as Apple's search does.
  private func showStrip() {
    guard isContentReady else { return }
    run("results", searchText.isEmpty ? recents.map(recentCell).joined() : results.map(cell).joined())
  }

  private func showRecents() {
    // Not before the page can take it: building the cells looks every recent emoji up.
    guard isContentReady else { return }
    run("recents", recents.map(recentCell).joined())
  }

  private func itemCount(in section: Int) -> Int {
    section == 0 ? recents.count : catalog.categories[section - 1].emoji.count
  }

  private func pick(_ string: String) {
    preferences.recordUse(of: string)
    delegate?.emojiPanel(self, didPick: string)
  }

  private func setUpEmptyLabel() {
    emptyLabel.font = .systemFont(ofSize: 15)
    emptyLabel.textColor = .secondaryLabel
    emptyLabel.textAlignment = .center
    emptyLabel.isHidden = true
    addSubview(emptyLabel)
  }

  private func setUpSectionHeader() {
    sectionHeaderLabel.font = .systemFont(ofSize: 12.5, weight: .semibold)
    sectionHeaderLabel.textColor = .secondaryLabel
    sectionHeaderLabel.lineBreakMode = .byTruncatingTail
    sectionHeaderLabel.isAccessibilityElement = false
    addSubview(sectionHeaderLabel)
  }

  private func updateSectionHeader(animated: Bool) {
    guard tabButtons.indices.contains(selectedSection) else { return }
    let title = sectionTitle(for: selectedSection).uppercased(with: Locale(identifier: language.rawValue))
    guard sectionHeaderLabel.text != title else { return }
    if animated, sectionHeaderLabel.text != nil {
      let transition = CATransition()
      transition.type = .fade
      transition.duration = 0.12
      sectionHeaderLabel.layer.add(transition, forKey: "title")
    }
    sectionHeaderLabel.text = title
  }

  // MARK: The page

  /// One emoji of the page. `b` names the emoji a long press offers skin tones for; the text
  /// is what a tap inserts: the emoji in the tone the user picked for it.
  private func cell(_ emoji: Emoji) -> String {
    var shown = emoji.string
    if let tone = preferences.skinTone(for: emoji), catalog.canDraw(tone) { shown = tone }
    let tones = emoji.hasSkinTones ? " b=\"\(EmojiPanelView.escaped(emoji.string))\"" : ""
    let name = EmojiPanelView.escaped(catalog.name(of: emoji, language: language))
    return "<button class=emoji type=button aria-label=\"\(name)\"\(tones)>\(EmojiPanelView.escaped(shown))</button>"
  }

  /// A recently used emoji, shown as it was inserted. `r` keeps a later tone pick from
  /// changing it.
  private func recentCell(_ string: String) -> String {
    let base = catalog.emoji(matching: string)
    let tones = base?.hasSkinTones == true ? " b=\"\(EmojiPanelView.escaped(base?.string ?? ""))\"" : ""
    let name = EmojiPanelView.escaped(base.map { catalog.name(of: $0, language: language) } ?? string)
    return "<button class=emoji type=button r aria-label=\"\(name)\"\(tones)>\(EmojiPanelView.escaped(string))</button>"
  }

  private static func escaped(_ text: String) -> String {
    text.replacingOccurrences(of: "&", with: "&amp;").replacingOccurrences(of: "<", with: "&lt;")
      .replacingOccurrences(of: ">", with: "&gt;").replacingOccurrences(of: "\"", with: "&quot;")
  }

  private func sectionTitle(for section: Int) -> String {
    section == 0
      ? text("Frequently Used", "Häufig benutzt", "Usados con frecuencia", "Fréquemment utilisés")
      : EmojiCategoryID.allCases[section - 1].title(language: language)
  }

  private func makeWebView() -> WKWebView {
    let configuration = WKWebViewConfiguration()
    configuration.websiteDataStore = .nonPersistent()
    configuration.dataDetectorTypes = []
    configuration.userContentController.add(messages, name: "emoji")
    let webView = WKWebView(frame: .zero, configuration: configuration)
    webView.navigationDelegate = self
    webView.allowsLinkPreview = false
    // Transparent, so the system keyboard's backdrop shows through as it does between keys.
    webView.isOpaque = false
    webView.backgroundColor = .clear
    webView.underPageBackgroundColor = .clear
    webView.scrollView.backgroundColor = .clear
    webView.scrollView.showsHorizontalScrollIndicator = false
    webView.scrollView.showsVerticalScrollIndicator = false
    webView.scrollView.alwaysBounceVertical = false
    webView.scrollView.alwaysBounceHorizontal = true
    webView.scrollView.isDirectionalLockEnabled = true
    webView.scrollView.contentInsetAdjustmentBehavior = .never
    #if compiler(>=6.2)
    if #available(iOS 26.0, *) {
      webView.scrollView.topEdgeEffect.isHidden = true
      webView.scrollView.bottomEdgeEffect.isHidden = true
      webView.scrollView.leftEdgeEffect.isHidden = true
      webView.scrollView.rightEdgeEffect.isHidden = true
    }
    #endif
    return webView
  }

  private func loadPage() {
    isContentReady = false
    pageMetrics = nil
    let sections = catalog.categories.map { "<section>\($0.emoji.map(cell).joined())</section>" }.joined()
    webView?.loadHTMLString(
      EmojiPanelView.pageHead + "<div id=g><section class=empty></section>\(sections)</div><div id=s></div><div id=t></div>"
        + "<script>\(EmojiPanelView.pageScript)</script>",
      baseURL: nil
    )
  }

  /// The page is this panel's own text: nothing in it may go anywhere else.
  func webView(
    _ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction,
    decisionHandler: @escaping (WKNavigationActionPolicy) -> Void
  ) {
    decisionHandler(navigationAction.request.url?.absoluteString == "about:blank" ? .allow : .cancel)
  }

  /// WebKit's process was ended (memory pressure): the page is gone, so build it again.
  func webViewWebContentProcessDidTerminate(_ webView: WKWebView) { loadPage() }

  /// Calls one of the page's functions. Before the page has loaded nothing is sent: once it
  /// has, `pageLoaded` gives it the panel's whole state.
  private func run(_ function: String, _ arguments: Any...) {
    guard isContentReady, let data = try? JSONSerialization.data(withJSONObject: arguments),
      let json = String(data: data, encoding: .utf8)
    else { return }
    webView?.evaluateJavaScript("\(function).apply(null,\(json))", completionHandler: nil)
  }

  private func pageLoaded() {
    isContentReady = true
    let metrics = webView.flatMap { EmojiPanelView.gridMetrics(for: $0.bounds.size, isSearching: isSearching) }
    pageMetrics = metrics
    let recentsHTML = recents.map(recentCell).joined()
    let stripHTML = isSearching
      ? (searchText.isEmpty ? recentsHTML : results.map(cell).joined())
      : ""
    let targetSection = (!isSearching && itemCount(in: selectedSection) > 0) ? selectedSection : -1
    run(
      "hydrate",
      metrics?.cellWidth ?? 50,
      metrics?.cellHeight ?? 43,
      metrics?.rows ?? 4,
      metrics?.fontSize ?? 34,
      recentsHTML,
      isSearching,
      stripHTML,
      targetSection
    )
  }

  fileprivate func handle(_ body: Any) {
    guard let message = body as? [String: Any], let kind = message["t"] as? String else { return }
    switch kind {
    case "ready":
      pageLoaded()
    case "tap":
      if let string = message["s"] as? String, !string.isEmpty { pick(string) }
    case "section":
      if let section = message["i"] as? Int, tabButtons.indices.contains(section), !isSearching {
        selectedSection = section
        updateTabs(animated: true)
      }
    case "hold":
      // A long press on an emoji with skin tones: the page shows the choices.
      guard let string = message["b"] as? String, let base = catalog.emoji(matching: string) else {
        run("closeTones")
        return
      }
      let tones = catalog.variants(of: base)
      if !tones.isEmpty {
        delegate?.emojiPanelDidTriggerFeedback(self)
        run("showTones", [base.string] + tones, message["s"] as? String ?? "")
      } else {
        run("closeTones")
      }
    case "tone":
      guard let string = message["b"] as? String, let base = catalog.emoji(matching: string),
        let tone = message["s"] as? String, tone == base.string || catalog.variants(of: base).contains(tone)
      else { return }
      preferences.setSkinTone(tone, for: base)
      run("setTone", base.string, tone)
      pick(tone)
    default:
      break
    }
  }

  /// Computes native iOS-proportioned grid metrics: 4 spacious rows in portrait (2 in
  /// landscape), ~50–52pt columns so 7–8 emoji fit across with a gentle peek of the next
  /// column as a scroll cue, and large flex-centred glyphs that never clip.
  static func gridMetrics(for size: CGSize, isSearching: Bool) -> GridMetrics? {
    guard size.width > 0, size.height > 0 else { return nil }
    if isSearching {
      let cellHeight = max(38, size.height.rounded(.down))
      let cellWidth: CGFloat = 52
      let fontSize = min(35, max(28, (min(cellWidth, cellHeight) * 0.74).rounded()))
      return GridMetrics(cellWidth: cellWidth, cellHeight: cellHeight, rows: 1, fontSize: fontSize)
    }
    let bottomGap: CGFloat = size.height < 120 ? 2 : 4
    let gridHeight = max(36, size.height - bottomGap)
    let rows = max(1, min(4, Int((gridHeight + 6) / 40)))
    let cellHeight = (gridHeight / CGFloat(rows)).rounded(.down)
    // Target ~51pt columns so phones show ~7–8 columns with a slight edge peek like iOS.
    let cellWidth: CGFloat
    if size.width < 360 {
      cellWidth = 48
    } else if size.width < 420 {
      cellWidth = 50
    } else {
      cellWidth = 52
    }
    let fontSize = min(35, max(28, (min(cellWidth, cellHeight) * 0.79).rounded()))
    return GridMetrics(cellWidth: cellWidth, cellHeight: cellHeight, rows: rows, fontSize: fontSize)
  }

  private func updatePageMetrics() {
    guard let size = webView?.bounds.size,
      let metrics = EmojiPanelView.gridMetrics(for: size, isSearching: isSearching),
      metrics != pageMetrics, isContentReady
    else { return }
    pageMetrics = metrics
    run("layout", metrics.cellWidth, metrics.cellHeight, metrics.rows, metrics.fontSize)
  }

  private static let pageHead = """
    <!doctype html><meta charset=utf-8>
    <meta name=viewport content="width=device-width,initial-scale=1,maximum-scale=1,user-scalable=no">
    <meta http-equiv=Content-Security-Policy content="default-src 'none';style-src 'unsafe-inline';script-src 'unsafe-inline'">
    <meta name=color-scheme content="light dark">
    <style>
    :root{color-scheme:light dark;--cw:50px;--ch:43px;--rows:4;--fs:34px;--pad:10px;--press:rgba(118,118,128,.14);--bubble:#fff;--bubble-border:rgba(0,0,0,.06);--sep:rgba(60,60,67,.18);--blue:#007aff}
    @media(prefers-color-scheme:dark){:root{--press:rgba(118,118,128,.28);--bubble:#3a3a3c;--bubble-border:rgba(255,255,255,.12);--sep:rgba(235,235,245,.2);--blue:#0a84ff}}
    *{box-sizing:border-box}
    html,body{margin:0;height:100%;background:transparent;overflow-y:hidden;touch-action:pan-x;
    -webkit-user-select:none;user-select:none;-webkit-touch-callout:none;-webkit-text-size-adjust:none;
    -webkit-tap-highlight-color:transparent;font-family:"Apple Color Emoji"}
    body{padding:0 var(--pad);width:max-content;min-width:100%}
    #g{display:flex;width:max-content;height:100%}
    section,#s{display:grid;grid-auto-flow:column;grid-template-rows:repeat(var(--rows),var(--ch));grid-auto-columns:var(--cw)}
    section{margin-right:20px}
    section.empty{display:none}
    section:last-child{margin-right:0}
    #s,body.q #g{display:none}body.q #s{display:grid;align-content:center;height:100%}
    button{appearance:none;border:0;background:transparent;color:inherit;font:inherit;padding:0;margin:0}
    .emoji{display:flex;align-items:center;justify-content:center;width:var(--cw);height:var(--ch);
    font-size:var(--fs);line-height:1;overflow:visible;border-radius:10px;transition:transform .08s ease-out}
    .emoji.p{background:var(--press);transform:scale(.92)}
    #t{display:none;position:fixed;align-items:center;padding:5px;border-radius:14px;background:var(--bubble);
    box-shadow:0 4px 16px rgba(0,0,0,.22),0 1px 3px rgba(0,0,0,.12),0 0 0 .5px var(--bubble-border)}
    #t button{display:flex;align-items:center;justify-content:center;font-weight:normal;font-size:32px;line-height:1;
    width:42px;height:min(44px,calc(100vh - 12px));border-radius:10px}
    #t button.on{background:var(--blue)}
    #t .sep{width:1px;height:26px;margin:0 4px;background:var(--sep);flex-shrink:0}
    </style>
    """

  /// Touch handling and the calls the panel makes. A tap is a touch that neither moved nor
  /// scrolled the page; a hold on an emoji with tones asks the panel for them, and the same
  /// finger can slide onto one, as on Apple's keyboard.
  private static let pageScript = """
    var grid=document.getElementById('g'),strip=document.getElementById('s'),tones=document.getElementById('t');
    var secs=grid.children,cur=-1,locked=false,lockX=0,held=null,touch=null,timer=0,frame=0,pad=10,cw=50,ch=43;
    function post(m){webkit.messageHandlers.emoji.postMessage(m)}
    function cellOf(e){return e&&e.closest?e.closest('button.emoji'):null}
    function touchOf(list,id){for(var k=0;k<list.length;k++)if(list[k].identifier===id)return list[k];return null}
    function closeTones(){tones.style.display='none';tones.textContent='';held=null}
    function toneButtons(){return tones.querySelectorAll('button')}
    function optionAt(x,y){
      var opts=toneButtons();
      if(!held||!opts.length)return null;
      var r=tones.getBoundingClientRect();
      if(x<r.left||x>r.right||y<r.top-28||y>r.bottom+28)return null;
      var best=null,bestD=1e9;
      for(var k=0;k<opts.length;k++){
        var q=opts[k].getBoundingClientRect();
        if(x>=q.left&&x<q.right)return opts[k];
        var d=Math.abs(x-(q.left+q.right)/2);
        if(d<bestD){bestD=d;best=opts[k]}}
      return best}
    function mark(o){var opts=toneButtons();for(var k=0;k<opts.length;k++)opts[k].classList.toggle('on',opts[k]===o)}
    function choose(o){post({t:'tone',b:held.getAttribute('b'),s:o.textContent});closeTones()}
    function far(t,u){return Math.abs(t.clientX-u.x)>8||Math.abs(t.clientY-u.y)>8}
    function drop(){clearTimeout(timer);if(touch){if(touch.c)touch.c.classList.remove('p');touch.dead=true}}
    document.addEventListener('touchstart',function(e){
      locked=false;
      if(touch)return;
      var t=e.changedTouches[0],c=cellOf(e.target);
      if(held){
        var o=optionAt(t.clientX,t.clientY);
        if(o){mark(o);touch={id:t.identifier,pick:true}}else{closeTones();touch={id:t.identifier,dead:true}}
        return}
      if(!c)return;
      touch={id:t.identifier,c:c,x:t.clientX,y:t.clientY,sx:window.scrollX};
      c.classList.add('p');
      if(c.hasAttribute('b'))timer=setTimeout(function(){
        if(!touch||touch.c!==c||touch.dead)return;
        touch.hold=true;held=c;post({t:'hold',b:c.getAttribute('b'),s:c.textContent})},380);
    },{passive:true});
    document.addEventListener('touchmove',function(e){
      if(!touch||touch.dead)return;
      var t=touchOf(e.changedTouches,touch.id);if(!t)return;
      if(touch.pick){e.preventDefault();mark(optionAt(t.clientX,t.clientY));return}
      if(touch.hold){
        e.preventDefault();
        // The bubble can open under the finger; only a finger that then moves is choosing.
        if(far(t,touch))touch.slid=true;
        if(touch.slid)mark(optionAt(t.clientX,t.clientY));
        return}
      if(far(t,touch)||Math.abs(window.scrollX-touch.sx)>2)drop();
    },{passive:false});
    document.addEventListener('touchend',function(e){
      if(!touch)return;
      var t=touchOf(e.changedTouches,touch.id);if(!t)return;
      var u=touch;touch=null;clearTimeout(timer);
      if(u.c)u.c.classList.remove('p');
      // A plain tap uses the button's click, as do VoiceOver and keyboard activation.
      // Suppress its compatibility click when scrolling or choosing a tone consumed the touch.
      if(u.dead||u.pick||u.hold||Math.abs(window.scrollX-u.sx)>2)e.preventDefault();
      if(!u.dead&&(u.pick||u.hold)){var o=u.pick||u.slid?optionAt(t.clientX,t.clientY):null;if(o)choose(o)}
    },{passive:false});
    document.addEventListener('click',function(e){
      var option=e.target.closest('#t button');
      if(held&&option){choose(option);return}
      var c=cellOf(e.target);
      if(c){closeTones();post({t:'tap',s:c.textContent})}
    });
    document.addEventListener('touchcancel',function(){drop();touch=null},{passive:true});
    function report(){
      if(document.body.className)return;
      if(locked){if(Math.abs(window.scrollX-lockX)<=2)return;locked=false}
      var x=window.scrollX+pad+cw/2,s=-1;
      for(var k=0;k<secs.length;k++)if(!secs[k].classList.contains('empty')&&secs[k].offsetWidth&&secs[k].offsetLeft<=x)s=k;
      if(s>=0&&s!==cur){cur=s;post({t:'section',i:s})}}
    window.addEventListener('scroll',function(){
      if(held&&!touch)closeTones();
      if(!frame)frame=requestAnimationFrame(function(){frame=0;report()})},{passive:true});
    window.addEventListener('wheel',function(){locked=false},{passive:true});
    function layout(w,h,rows,fs){
      var a=cellOf(document.elementFromPoint(pad+cw/2,ch/2))||cellOf(document.elementFromPoint(pad+cw/2+24,ch/2));
      var st=document.documentElement.style;
      cw=w;ch=h;
      st.setProperty('--cw',w+'px');st.setProperty('--ch',h+'px');
      st.setProperty('--rows',rows);st.setProperty('--fs',fs+'px');
      closeTones();
      locked=false;
      // Back to the emoji the user was at: a new cell size moves every column.
      if(a&&!document.body.className)window.scrollTo(Math.max(0,a.offsetLeft-pad),0);
      report()}
    function recents(html){
      closeTones();
      locked=false;
      var prevLeft=secs.length>1?secs[1].offsetLeft:0;
      secs[0].classList.toggle('empty',!html);
      secs[0].innerHTML=html;
      var nextLeft=secs.length>1?secs[1].offsetLeft:0;
      if(window.scrollX>0&&nextLeft!==prevLeft)window.scrollTo(Math.max(0,window.scrollX+(nextLeft-prevLeft)),0);
      report()}
    function hydrate(w,h,rows,fs,recentsHtml,searching,stripHtml,target){
      var st=document.documentElement.style;
      cw=w;ch=h;
      st.setProperty('--cw',w+'px');st.setProperty('--ch',h+'px');
      st.setProperty('--rows',rows);st.setProperty('--fs',fs+'px');
      closeTones();
      secs[0].classList.toggle('empty',!recentsHtml);
      secs[0].innerHTML=recentsHtml;
      document.body.className=searching?'q':'';
      if(searching){locked=false;cur=-1;strip.innerHTML=stripHtml;window.scrollTo(0,0);return}
      if(target>=0&&secs[target]&&!secs[target].classList.contains('empty')&&secs[target].offsetWidth){
        go(target);return}
      locked=false;cur=-1;window.scrollTo(0,0);report()}
    function mode(searching){closeTones();locked=false;document.body.className=searching?'q':'';window.scrollTo(0,0);cur=-1;report()}
    function results(html){closeTones();strip.innerHTML=html;window.scrollTo(0,0)}
    function go(i){
      var s=secs[i];
      if(s&&!s.classList.contains('empty')&&s.offsetWidth){
        closeTones();cur=i;window.scrollTo(Math.max(0,s.offsetLeft-pad),0);lockX=window.scrollX;locked=true}}
    function setTone(b,s){
      var all=document.querySelectorAll('button.emoji[b]:not([r])');
      for(var k=0;k<all.length;k++)if(all[k].getAttribute('b')===b)all[k].textContent=s}
    function showTones(options,selected){
      if(!held)return;
      tones.textContent='';
      options.forEach(function(s,idx){
        if(idx===1){var sep=document.createElement('span');sep.className='sep';tones.appendChild(sep)}
        var e=document.createElement('button');e.type='button';e.textContent=s;
        if(s===selected)e.className='on';
        tones.appendChild(e)});
      tones.style.display='flex';
      var r=held.getBoundingClientRect(),w=tones.offsetWidth,h=tones.offsetHeight;
      // Above the emoji when there is room, else below it, else centred in the search strip.
      var y=r.top-h-6;if(y<4)y=r.bottom+6;if(y+h>innerHeight-4)y=Math.max(1,(innerHeight-h)/2);
      tones.style.left=Math.min(Math.max(6,r.left+r.width/2-w/2),Math.max(6,innerWidth-w-6))+'px';
      tones.style.top=y+'px'}
    post({t:'ready'});
    """

  // MARK: Search field

  private func setUpSearchField() {
    searchField.backgroundColor = Look.searchBackground
    searchField.layer.cornerCurve = .continuous
    searchField.addTarget(self, action: #selector(searchFieldTapped), for: .touchUpInside)
    searchField.isAccessibilityElement = true
    searchField.accessibilityTraits = .searchField
    addSubview(searchField)

    searchIcon.image = EmojiPanelView.symbol(["magnifyingglass"], pointSize: 15, weight: .medium)
    searchIcon.tintColor = .secondaryLabel
    searchIcon.contentMode = .center
    searchIcon.isUserInteractionEnabled = false
    searchField.addSubview(searchIcon)

    searchLabel.font = .systemFont(ofSize: 16)
    searchLabel.lineBreakMode = .byTruncatingHead
    searchLabel.isUserInteractionEnabled = false
    searchField.addSubview(searchLabel)

    caret.backgroundColor = .systemBlue
    caret.layer.cornerRadius = 1
    caret.isUserInteractionEnabled = false
    searchField.addSubview(caret)

    // Added as a sibling of searchField (not a subview) so searchField's isAccessibilityElement
    // never hides the cancel button from VoiceOver while searching.
    cancelSearchButton.setImage(EmojiPanelView.symbol(["xmark.circle.fill"], pointSize: 16), for: .normal)
    cancelSearchButton.tintColor = .secondaryLabel
    cancelSearchButton.addTarget(self, action: #selector(cancelSearchTapped), for: .touchUpInside)
    addSubview(cancelSearchButton)
    updateSearchField()
  }

  private func updateSearchField() {
    let showsQuery = isSearching && !searchText.isEmpty
    searchLabel.text = showsQuery ? searchText : text("Search Emoji", "Emoji suchen", "Buscar emoji", "Rechercher un emoji")
    searchLabel.textColor = showsQuery ? .label : .secondaryLabel
    searchField.accessibilityLabel = text("Search Emoji", "Emoji suchen", "Buscar emoji", "Rechercher un emoji")
    searchField.accessibilityValue = showsQuery ? searchText : nil
    caret.isHidden = !isSearching
    cancelSearchButton.isHidden = !isSearching
    setNeedsLayout()
  }

  private func updateCaretAnimation() {
    caret.layer.removeAnimation(forKey: "blink")
    guard isSearching, window != nil, !UIAccessibility.isReduceMotionEnabled else { return }
    let blink = CABasicAnimation(keyPath: "opacity")
    blink.fromValue = 1
    blink.toValue = 0
    blink.duration = 0.52
    blink.autoreverses = true
    blink.repeatCount = .infinity
    blink.isRemovedOnCompletion = false
    blink.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
    caret.layer.add(blink, forKey: "blink")
  }

  @objc private func searchFieldTapped() {
    if !isSearching { delegate?.emojiPanelDidTapSearch(self) }
  }

  @objc private func cancelSearchTapped() { delegate?.emojiPanelDidCancelSearch(self) }

  // MARK: Category navigation bar

  private func setUpTabBar() {
    addSubview(tabBar)

    lettersButton.setTitle("ABC", for: .normal)
    lettersButton.setTitleColor(.label, for: .normal)
    lettersButton.titleLabel?.font = .systemFont(ofSize: 15, weight: .medium)
    lettersButton.pressedBackgroundColor = Look.actionPressedBackground
    lettersButton.addTarget(self, action: #selector(lettersTapped), for: .touchUpInside)
    tabBar.addSubview(lettersButton)

    deleteButton.setImage(EmojiPanelView.symbol(["delete.left", "delete.backward"], pointSize: 19), for: .normal)
    deleteButton.setImage(
      EmojiPanelView.symbol(["delete.left.fill", "delete.backward.fill", "delete.left"], pointSize: 19),
      for: .highlighted
    )
    deleteButton.tintColor = .label
    deleteButton.pressedBackgroundColor = Look.actionPressedBackground
    deleteButton.accessibilityAction = { [weak self] in
      guard let self else { return }
      self.delegate?.emojiPanelDidTapDelete(self)
    }
    deleteButton.addTarget(self, action: #selector(deleteDown), for: .touchDown)
    deleteButton.addTarget(
      self, action: #selector(stopDeleting),
      for: [.touchUpInside, .touchUpOutside, .touchDragExit, .touchCancel]
    )
    tabBar.addSubview(deleteButton)

    tabBar.addSubview(categoryStrip)
    categoryStrip.isAccessibilityElement = false
    categoryStrip.onSelectIndex = { [weak self] index, isScrub in
      self?.selectSection(index, animated: !isScrub, haptic: isScrub)
    }

    tabSelectionPill.backgroundColor = Look.tabPillBackground
    tabSelectionPill.isUserInteractionEnabled = false
    categoryStrip.addSubview(tabSelectionPill)

    // Filled glyphs in Apple's order, with fallback names for older symbol sets.
    let symbols: [[String]] = [
      ["clock.fill", "clock"],
      ["face.smiling.inverse", "face.smiling"],
      ["pawprint.fill", "pawprint", "leaf.fill"],
      ["fork.knife", "cup.and.saucer.fill"],
      ["soccerball", "sportscourt.fill", "figure.walk"],
      ["car.fill", "car", "airplane"],
      ["lightbulb.fill", "lightbulb"],
      ["number", "textformat.123"],
      ["flag.fill", "flag"],
    ]
    for (section, names) in symbols.enumerated() {
      let button = CategoryTabButton(type: .custom)
      let image = EmojiPanelView.symbol(names, pointSize: 14, weight: .medium)
      button.setImage(image, for: .normal)
      button.setImage(image, for: .disabled)
      button.tag = section
      button.isAccessibilityElement = true
      button.onActivate = { [weak self] in self?.selectSection(section, animated: true, haptic: false) }
      categoryStrip.addSubview(button)
      tabButtons.append(button)
    }
    categoryStrip.itemCount = tabButtons.count
    categoryStrip.accessibilityElements = tabButtons
    updateTabs(animated: false)
  }

  private static func symbol(
    _ names: [String], pointSize: CGFloat, weight: UIImage.SymbolWeight = .regular
  ) -> UIImage? {
    let configuration = UIImage.SymbolConfiguration(pointSize: pointSize, weight: weight)
    for name in names {
      if let image = UIImage(systemName: name, withConfiguration: configuration) {
        return image.withRenderingMode(.alwaysTemplate)
      }
    }
    return nil
  }

  private func updateTabs(animated: Bool) {
    for button in tabButtons {
      let isSelected = button.tag == selectedSection
      let hasItems = itemCount(in: button.tag) > 0
      button.isEnabled = hasItems
      if !hasItems {
        button.tintColor = Look.disabledTabTint
      } else {
        button.tintColor = isSelected ? Look.activeTabTint : Look.inactiveTabTint
      }
      var traits: UIAccessibilityTraits = .button
      if isSelected { traits.insert(.selected) }
      if !hasItems { traits.insert(.notEnabled) }
      button.accessibilityTraits = traits
    }
    updateSectionHeader(animated: animated)
    positionSelectionPill(animated: animated)
  }

  private func positionSelectionPill(animated: Bool) {
    guard tabButtons.indices.contains(selectedSection) else { return }
    let target = tabButtons[selectedSection].frame
    guard target.width > 0, target.height > 0 else { return }
    let side = min(30, min(target.width, max(0, target.height - 4)))
    let pillFrame = CGRect(
      x: target.midX - side / 2,
      y: target.midY - side / 2,
      width: side,
      height: side
    )
    let apply = {
      self.tabSelectionPill.frame = pillFrame
      self.tabSelectionPill.layer.cornerRadius = side / 2
    }
    if animated, tabSelectionPill.frame.width > 0 {
      UIView.animate(withDuration: 0.18, delay: 0, options: [.beginFromCurrentState, .curveEaseOut], animations: apply)
    } else {
      tabSelectionPill.layer.removeAllAnimations()
      apply()
    }
  }

  private func updateLabels() {
    for button in tabButtons {
      button.accessibilityLabel = sectionTitle(for: button.tag)
    }
    cancelSearchButton.accessibilityLabel = text("Cancel", "Abbrechen", "Cancelar", "Annuler")
    lettersButton.accessibilityLabel = text("Letters", "Buchstaben", "Letras", "Lettres")
    deleteButton.accessibilityLabel = text("Delete", "Löschen", "Eliminar", "Supprimer")
    emptyLabel.text = text("No Emoji Found", "Keine Emojis gefunden", "No se han encontrado emojis", "Aucun emoji trouvé")
    updateSectionHeader(animated: false)
    updateSearchField()
  }

  private func text(_ english: String, _ german: String, _ spanish: String, _ french: String) -> String {
    switch language {
    case .english: return english
    case .german: return german
    case .spanish: return spanish
    case .french: return french
    case .chinese: return EmojiPanelView.chinese[english] ?? english
    }
  }

  private static let chinese = [
    "Frequently Used": "常用", "Search Emoji": "搜索表情符号", "Cancel": "取消", "Letters": "字母",
    "Delete": "删除", "No Emoji Found": "未找到表情符号",
  ]

  @objc private func lettersTapped() { delegate?.emojiPanelDidTapLetters(self) }

  @objc private func deleteDown() {
    delegate?.emojiPanelDidTapDelete(self)
    stopDeleting()
    // Hold to keep deleting, at the system keyboard's pace: a pause, then steadily.
    deleteTimer = Timer.scheduledTimer(withTimeInterval: 0.5, repeats: false) { [weak self] _ in
      self?.deleteTimer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in
        guard let self else { return }
        self.delegate?.emojiPanelDidTapDelete(self)
      }
    }
  }

  @objc private func stopDeleting() {
    deleteTimer?.invalidate()
    deleteTimer = nil
  }

  // MARK: Layout

  override func didMoveToWindow() {
    super.didMoveToWindow()
    guard window != nil else {
      stopDeleting()
      updateCaretAnimation()
      run("closeTones")
      return
    }
    reloadRecents()
    updateCaretAnimation()
    if webView == nil {
      // Only now: a keyboard that never opens the panel never starts a web view for it.
      let webView = makeWebView()
      insertSubview(webView, belowSubview: emptyLabel)
      self.webView = webView
      setNeedsLayout()
      loadPage()
    }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    let isCompactHeight = !isSearching && bounds.height < 215
    let searchTop: CGFloat = isSearching ? 6 : 4
    let fieldHeight: CGFloat = isCompactHeight ? 30 : 36
    let searchBottomGap: CGFloat = isCompactHeight ? 3 : 6
    let searchRowHeight = searchTop + fieldHeight + searchBottomGap
    let sideInset: CGFloat = isCompactHeight ? 12 : EmojiPanelView.horizontalPad

    searchField.frame = CGRect(x: sideInset, y: searchTop, width: max(0, bounds.width - sideInset * 2), height: fieldHeight)
    searchField.layer.cornerRadius = fieldHeight / 2
    searchIcon.frame = CGRect(x: 11, y: 0, width: 20, height: fieldHeight)
    cancelSearchButton.frame = CGRect(
      x: max(searchField.frame.minX, searchField.frame.maxX - 38),
      y: searchField.frame.minY,
      width: 36,
      height: fieldHeight
    )
    let searchFontSize: CGFloat = isCompactHeight ? 15 : 16
    if searchLabel.font.pointSize != searchFontSize {
      searchLabel.font = .systemFont(ofSize: searchFontSize)
    }
    let labelX: CGFloat = 35
    let labelWidth = min(
      searchLabel.intrinsicContentSize.width,
      searchField.bounds.width - labelX - (isSearching ? 40 : 12)
    )
    searchLabel.frame = CGRect(x: labelX, y: 0, width: max(0, labelWidth), height: fieldHeight)
    let showsQuery = isSearching && !searchText.isEmpty
    let caretHeight: CGFloat = isCompactHeight ? 16 : 19
    caret.frame = CGRect(
      x: showsQuery ? searchLabel.frame.maxX + 1 : labelX - 1,
      y: (fieldHeight - caretHeight) / 2,
      width: 2,
      height: caretHeight
    )

    let headerHeight: CGFloat = isSearching ? 0 : (isCompactHeight ? 18 : 22)
    let headerFontSize: CGFloat = isCompactHeight ? 11.5 : 12.5
    if sectionHeaderLabel.font.pointSize != headerFontSize {
      sectionHeaderLabel.font = .systemFont(ofSize: headerFontSize, weight: .semibold)
    }
    sectionHeaderLabel.frame = CGRect(
      x: sideInset + 4,
      y: searchRowHeight,
      width: max(0, bounds.width - (sideInset + 4) * 2),
      height: headerHeight
    )

    let barHeight: CGFloat = isSearching ? 0 : (isCompactHeight ? 36 : 42)
    tabBar.frame = CGRect(x: 0, y: bounds.height - barHeight, width: bounds.width, height: barHeight)
    let actionWidth: CGFloat = 46
    lettersButton.frame = CGRect(x: sideInset - 2, y: 0, width: actionWidth, height: barHeight)
    deleteButton.frame = CGRect(x: bounds.width - sideInset - actionWidth + 2, y: 0, width: actionWidth, height: barHeight)

    let availableStripWidth = max(0, deleteButton.frame.minX - lettersButton.frame.maxX - 8)
    let stripWidth = bounds.width > 500 ? min(availableStripWidth, 360) : availableStripWidth
    let stripX = lettersButton.frame.maxX + 4 + (availableStripWidth - stripWidth) / 2
    categoryStrip.frame = CGRect(x: stripX, y: 0, width: stripWidth, height: barHeight)

    let tabWidth = stripWidth / CGFloat(max(1, tabButtons.count))
    for (index, button) in tabButtons.enumerated() {
      button.frame = CGRect(x: CGFloat(index) * tabWidth, y: 0, width: tabWidth, height: barHeight)
    }
    positionSelectionPill(animated: false)

    let contentTop = searchRowHeight + headerHeight
    let content = CGRect(
      x: 0, y: contentTop, width: bounds.width, height: max(0, bounds.height - contentTop - barHeight)
    )
    webView?.frame = content
    emptyLabel.frame = content
    updatePageMetrics()
  }
}

/// Category tab icon rendered inside `CategoryScrubStrip`; preserves VoiceOver focus and
/// activation while letting the strip own sighted touch-and-drag scrubbing.
private final class CategoryTabButton: UIButton {
  var onActivate: (() -> Void)?

  override func accessibilityActivate() -> Bool {
    guard isEnabled else { return false }
    onActivate?()
    return true
  }
}

/// Touch-and-drag category scrubber: tapping selects a category and sliding horizontally
/// scrubs continuously across all categories, matching native iOS.
private final class CategoryScrubStrip: UIControl {
  var itemCount = 0
  var onSelectIndex: ((Int, Bool) -> Void)?
  private var lastScrubIndex: Int?

  override func hitTest(_ point: CGPoint, with event: UIEvent?) -> UIView? {
    guard isUserInteractionEnabled, !isHidden, alpha >= 0.01 else { return nil }
    return self.point(inside: point, with: event) ? self : nil
  }

  private func index(for touch: UITouch) -> Int? {
    guard itemCount > 0, bounds.width > 0 else { return nil }
    let x = touch.location(in: self).x
    let raw = Int((x / bounds.width) * CGFloat(itemCount))
    return max(0, min(itemCount - 1, raw))
  }

  override func beginTracking(_ touch: UITouch, with event: UIEvent?) -> Bool {
    guard let idx = index(for: touch) else { return false }
    lastScrubIndex = idx
    onSelectIndex?(idx, false)
    return true
  }

  override func continueTracking(_ touch: UITouch, with event: UIEvent?) -> Bool {
    guard let idx = index(for: touch) else { return true }
    if idx != lastScrubIndex {
      lastScrubIndex = idx
      onSelectIndex?(idx, true)
    }
    return true
  }

  override func endTracking(_ touch: UITouch?, with event: UIEvent?) {
    lastScrubIndex = nil
  }

  override func cancelTracking(with event: UIEvent?) {
    lastScrubIndex = nil
  }
}

/// Action button in the emoji bar (ABC, Delete) with a soft pill highlight while pressed.
private final class EmojiActionButton: UIButton {
  var pressedBackgroundColor: UIColor? {
    didSet { highlightPill.backgroundColor = pressedBackgroundColor }
  }
  var accessibilityAction: (() -> Void)?
  private let highlightPill = UIView()

  override init(frame: CGRect) {
    super.init(frame: frame)
    highlightPill.isUserInteractionEnabled = false
    highlightPill.alpha = 0
    insertSubview(highlightPill, at: 0)
  }

  @available(*, unavailable)
  required init?(coder: NSCoder) { fatalError("init(coder:) is not used") }

  override func accessibilityActivate() -> Bool {
    guard let accessibilityAction else { return super.accessibilityActivate() }
    accessibilityAction()
    return true
  }

  override var isHighlighted: Bool {
    didSet {
      guard isHighlighted != oldValue else { return }
      highlightPill.alpha = isHighlighted ? 1 : 0
    }
  }

  override func layoutSubviews() {
    super.layoutSubviews()
    sendSubviewToBack(highlightPill)
    guard bounds.width > 4, bounds.height > 8 else {
      highlightPill.frame = .zero
      return
    }
    let pillHeight = min(32, max(24, bounds.height - 8))
    let pillWidth = min(42, bounds.width - 4)
    highlightPill.frame = CGRect(
      x: (bounds.width - pillWidth) / 2,
      y: (bounds.height - pillHeight) / 2,
      width: pillWidth,
      height: pillHeight
    )
    highlightPill.layer.cornerRadius = pillHeight / 2
  }
}

/// Hands the page's messages to the panel without the web view's configuration keeping the
/// panel alive (a user content controller retains its handlers).
private final class EmojiMessageHandler: NSObject, WKScriptMessageHandler {
  weak var target: EmojiPanelView?

  func userContentController(_ controller: WKUserContentController, didReceive message: WKScriptMessage) {
    MainActor.assumeIsolated { target?.handle(message.body) }
  }
}
