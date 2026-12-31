import Cocoa
import Carbon.HIToolbox

let targetBundleIdentifierOptionKey = "AXTrustedCheckOptionTargetBundleIdentifier"

func isTrustedForTarget(_ app: NSRunningApplication?) -> Bool {
    guard #available(macOS 27.3, *),
          let bundleId = app?.bundleIdentifier,
          !bundleId.isEmpty else {
        return false
    }
    let options: [String: Any] = [
        targetBundleIdentifierOptionKey: bundleId,
        kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: false,
    ]
    return AXIsProcessTrustedWithOptions(options as CFDictionary)
}

let frontmostApp = NSWorkspace.shared.frontmostApplication
let hasGlobalTrust: Bool = {
    if AXIsProcessTrusted() { return true }
    if #available(macOS 27.3, *), CGPreflightPostEventAccess() { return true }
    return false
}()
let hasPerAppTrust = !hasGlobalTrust && isTrustedForTarget(frontmostApp)

func sanitizeSingleLine(_ value: String) -> String {
    value
        .replacingOccurrences(of: "\t", with: " ")
        .replacingOccurrences(of: "\r", with: " ")
        .replacingOccurrences(of: "\n", with: " ")
}

func isOwnOrSettingsBundle(_ bundleId: String) -> Bool {
    if bundleId.isEmpty || bundleId == "com.apple.systempreferences" { return true }
    if let ownId = Bundle.main.bundleIdentifier, bundleId == ownId { return true }
    if let parentId = NSRunningApplication(processIdentifier: getppid())?.bundleIdentifier,
       bundleId == parentId {
        return true
    }
    return false
}

if !hasGlobalTrust && !hasPerAppTrust {
    if #available(macOS 27.3, *), let app = frontmostApp {
        let bundleId = sanitizeSingleLine(app.bundleIdentifier ?? "")
        let name = sanitizeSingleLine(app.localizedName ?? "")
        FileHandle.standardError.write(Data("TARGET_NOT_TRUSTED \(bundleId)\t\(name)\n".utf8))
    }
    exit(2)
}

// Under a global grant, post to the session tap as before. Under a macOS 27.3
// per-app ("Choose Apps") grant, target the authorized frontmost process directly.
func postKeyEvent(_ event: CGEvent) {
    if hasGlobalTrust {
        event.post(tap: .cgSessionEventTap)
    } else if let pid = frontmostApp?.processIdentifier {
        event.postToPid(pid)
    }
}

func reportPerAppTargetIfNeeded() {
    if hasPerAppTrust,
       let bundleId = frontmostApp?.bundleIdentifier,
       !isOwnOrSettingsBundle(bundleId) {
        print("PASTE_TARGET \(bundleId)")
        fflush(stdout)
    }
}

// Locale-independent lookup for an app's top-level Edit → Paste (⌘V) menu item
// under a macOS 27.3 per-app grant. Only inspects depth-1 items of non-Apple
// menus so lazy submenus (Services, Open Recent, History) are never expanded.
func findPasteMenuItem(pid: pid_t) -> AXUIElement? {
    AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 0.4)
    let appElement = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(appElement, 0.4)
    var menuBarRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(appElement, kAXMenuBarAttribute as CFString, &menuBarRef) == .success,
          let menuBarRef = menuBarRef,
          CFGetTypeID(menuBarRef) == AXUIElementGetTypeID() else {
        return nil
    }
    let menuBar = menuBarRef as! AXUIElement
    var barItemsRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(menuBar, kAXChildrenAttribute as CFString, &barItemsRef) == .success,
          let barItems = barItemsRef as? [AXUIElement] else {
        return nil
    }

    for barItem in barItems.dropFirst() {
        var menusRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(barItem, kAXChildrenAttribute as CFString, &menusRef) == .success,
              let menus = menusRef as? [AXUIElement],
              let menu = menus.first else {
            continue
        }
        var itemsRef: CFTypeRef?
        guard AXUIElementCopyAttributeValue(menu, kAXChildrenAttribute as CFString, &itemsRef) == .success,
              let items = itemsRef as? [AXUIElement] else {
            continue
        }
        for item in items {
            var cmdCharRef: CFTypeRef?
            guard AXUIElementCopyAttributeValue(item, kAXMenuItemCmdCharAttribute as CFString, &cmdCharRef) == .success,
                  let cmdChar = cmdCharRef as? String,
                  cmdChar.caseInsensitiveCompare("V") == .orderedSame else {
                continue
            }
            var modifiersRef: CFTypeRef?
            guard AXUIElementCopyAttributeValue(item, kAXMenuItemCmdModifiersAttribute as CFString, &modifiersRef) == .success,
                  let modifiers = modifiersRef as? Int,
                  modifiers == 0 else {
                continue
            }
            var enabledRef: CFTypeRef?
            let enabled = AXUIElementCopyAttributeValue(
                item,
                kAXEnabledAttribute as CFString,
                &enabledRef
            ) == .success && (enabledRef as? Bool == true)
            // Stop at the first plain ⌘V item: if Edit → Paste is disabled,
            // do not wander into other menus.
            return enabled ? item : nil
        }
    }
    return nil
}

// Selection capture sends ⌘C and reports which app received it, so the caller
// can tell a copied selection from a target that changed underneath it. With no
// arguments this stays what the paste path expects: ⌘V, no output.
let copyMode = CommandLine.arguments.contains("--copy")
// Image pastes must always dispatch Cmd+V instead of Chromium unicode typing.
let forcePasteShortcut = CommandLine.arguments.contains("--force-paste-shortcut")
let pressEnterMode = CommandLine.arguments.contains("--press-enter")
let customShortcutChar: String? = {
    guard let raw = argument(after: "--shortcut")?.lowercased(),
          raw.count == 1,
          let scalar = raw.unicodeScalars.first,
          scalar.value >= 97 && scalar.value <= 122 else { return nil }
    return raw
}()
let shiftModifier = CommandLine.arguments.contains("--shift")
let shortcutCharacter = customShortcutChar ?? (copyMode ? "c" : "v")

func argument(after flag: String) -> String? {
    guard let index = CommandLine.arguments.firstIndex(of: flag),
          index + 1 < CommandLine.arguments.count else { return nil }
    return CommandLine.arguments[index + 1]
}

// `--await-read <ms> --session <id>` pastes the transcript given on stdin and
// reports when the target reads it, so the caller restores the user's clipboard
// after the paste has landed instead of on a timer that a late reader outlasts
// (#1740). Prints PASTE_POSTED as soon as the transcript starts going out, then
// PASTE_READ <ms after ⌘V>, PASTE_REPLACED (something else was copied first) or
// PASTE_NOT_READ; a typed transcript prints PASTE_TYPED, having never touched
// the pasteboard.
let pasteSession: (budgetMs: Int, id: String, transcript: String)? = {
    guard !copyMode,
          let budgetMs = argument(after: "--await-read").flatMap({ Int($0) }),
          let id = argument(after: "--session") else { return nil }
    let transcript = String(decoding: FileHandle.standardInput.readDataToEndOfFile(), as: UTF8.self)
    return (budgetMs, id, transcript)
}()

// From here on the caller must never paste again, whatever happens next.
func reportPosted(typed: Bool) {
    print(typed ? "PASTE_POSTED typed" : "PASTE_POSTED")
    fflush(stdout)
}

// Chromium browsers drop a synthetic ⌘V's insert at random, in waves (Chrome 155:
// the paste and beforeinput events fire with the right text, nothing is inserted,
// focus never moves), with this helper and the osascript fallback alike. Typing
// the transcript as keyboard unicode events never dropped, so those browsers get
// it typed whenever typing inserts exactly what ⌘V would; otherwise ⌘V.
let typedBrowsers: Set<String> = [
    "com.google.Chrome", "org.chromium.Chromium", "com.brave.Browser", "com.microsoft.edgemac",
    "company.thebrowser.Browser", "company.thebrowser.dia", "com.vivaldi.Vivaldi",
    "com.operasoftware.Opera", "ai.perplexity.comet",
]

// Channels (com.google.Chrome.canary) and installed web apps (com.google.Chrome.app.<id>)
// run as their own apps under the browser's identifier.
func isTypedBrowser(_ bundleId: String) -> Bool {
    typedBrowsers.contains(bundleId) || typedBrowsers.contains { bundleId.hasPrefix($0 + ".") }
}

// About a quarter of a second of typing, well inside the caller's timeout.
let maxTypedLength = 2000
let maxChunkLength = 20

// The keystrokes for `text`, or nil when it is too long to type or typing could do
// something ⌘V wouldn't: a typed line break or tab is a key press (Return submits
// forms, runs notebook cells and terminal commands), and a lone character reaches
// the page as a plain keypress (a single-key site shortcut), while a longer chunk
// arrives as one text input.
// Chunks of whole characters, at most 20 UTF-16 units unless one character alone is
// longer; a lone character left at the end joins the chunk before it.
func typingChunks(for text: String) -> [[UniChar]]? {
    guard text.count > 1, text.utf16.count <= maxTypedLength,
          !text.contains(where: \.isNewline),
          !text.unicodeScalars.contains(where: { $0.properties.generalCategory == .control }) else {
        return nil
    }
    var chunks: [[Character]] = []
    var chunkLength = 0
    for character in text {
        if chunks.isEmpty || chunkLength + character.utf16.count > maxChunkLength {
            chunks.append([])
            chunkLength = 0
        }
        chunks[chunks.count - 1].append(character)
        chunkLength += character.utf16.count
    }
    if chunks.count > 1, chunks[chunks.count - 1].count == 1, chunks[chunks.count - 2].count > 1 {
        chunks[chunks.count - 1].insert(chunks[chunks.count - 2].removeLast(), at: 0)
    }
    return chunks.map { Array(String($0).utf16) }
}
// End of typingChunks.

// An input method (Pinyin, Kotoeri, Korean, Telex) composes typed keystrokes
// instead of inserting them, so typing needs a plain keyboard layout.
func keyboardIsPlainLayout() -> Bool {
    guard let source = TISCopyCurrentKeyboardInputSource()?.takeRetainedValue(),
          let type = TISGetInputSourceProperty(source, kTISPropertyInputSourceType) else { return false }
    return Unmanaged<CFString>.fromOpaque(type).takeUnretainedValue() == kTISTypeKeyboardLayout
}

// Sent to the browser itself, so switching apps mid-way can't redirect the rest and
// keyboard monitors (text expanders) never see the transcript.
func type(_ chunks: [[UniChar]], into pid: pid_t) -> Bool {
    for chunk in chunks {
        for keyDown in [true, false] {
            guard let event = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: keyDown) else {
                return false
            }
            event.flags = []
            event.keyboardSetUnicodeString(stringLength: chunk.count, unicodeString: chunk)
            event.postToPid(pid)
        }
        usleep(2000)
    }
    return true
}

// Standalone Return press (used when the user opts into auto-submit after paste).
if pressEnterMode {
    guard let keyDown = CGEvent(keyboardEventSource: nil, virtualKey: CGKeyCode(kVK_Return), keyDown: true),
          let keyUp = CGEvent(keyboardEventSource: nil, virtualKey: CGKeyCode(kVK_Return), keyDown: false) else {
        exit(1)
    }
    keyDown.flags = []
    keyUp.flags = []
    postKeyEvent(keyDown)
    usleep(8000)
    postKeyEvent(keyUp)
    usleep(20000)
    exit(0)
}

// With a paste session the transcript comes on stdin and the pasteboard still holds
// the user's clipboard; without one the caller has already put it on the pasteboard.
if hasGlobalTrust && customShortcutChar == nil && !copyMode && !forcePasteShortcut,
   let browser = frontmostApp,
   let bundleId = browser.bundleIdentifier, isTypedBrowser(bundleId),
   keyboardIsPlainLayout(),
   let text = pasteSession?.transcript ?? NSPasteboard.general.string(forType: .string),
   let chunks = typingChunks(for: text) {
    reportPosted(typed: true)
    guard type(chunks, into: browser.processIdentifier) else {
        exit(1)
    }
    usleep(20000)
    print("PASTE_TYPED")
    exit(0)
}

let commandModifierState = UInt32(cmdKey) >> 8

func keyboardLayoutData(from inputSource: TISInputSource?) -> Data? {
    guard let inputSource = inputSource,
          let layoutDataPointer = TISGetInputSourceProperty(inputSource, kTISPropertyUnicodeKeyLayoutData) else {
        return nil
    }

    return Unmanaged<CFData>.fromOpaque(layoutDataPointer).takeUnretainedValue() as Data
}

func lookupVirtualKey(for character: String) -> CGKeyCode? {
    // Non-ASCII layouts can define their own Command shortcuts. Use the last
    // ASCII layout only when the active input method provides no layout data.
    guard let layoutData = keyboardLayoutData(from: TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue())
        ?? keyboardLayoutData(from: TISCopyCurrentASCIICapableKeyboardLayoutInputSource()?.takeRetainedValue()) else {
        return nil
    }

    return layoutData.withUnsafeBytes { rawBuffer in
        guard let baseAddress = rawBuffer.baseAddress else { return nil }
        let keyboardLayout = baseAddress.assumingMemoryBound(to: UCKeyboardLayout.self)
        var deadKeyState: UInt32 = 0
        var actualStringLength = 0
        var unicodeString = [UniChar](repeating: 0, count: 4)

        for keyCode in 0..<128 {
            deadKeyState = 0
            let status = UCKeyTranslate(
                keyboardLayout,
                UInt16(keyCode),
                UInt16(kUCKeyActionDisplay),
                commandModifierState,
                UInt32(LMGetKbdType()),
                OptionBits(kUCKeyTranslateNoDeadKeysBit),
                &deadKeyState,
                unicodeString.count,
                &actualStringLength,
                &unicodeString
            )
            if status == noErr,
               String(utf16CodeUnits: unicodeString, count: actualStringLength) == character {
                return CGKeyCode(keyCode)
            }
        }

        return nil
    }
}

// Do not post the old US-ANSI fallback key code: on a non-QWERTY layout it
// can invoke a different shortcut while still reporting a successful paste.
guard let virtualKey = lookupVirtualKey(for: shortcutCharacter) else {
    exit(3)
}

// Standalone Cmd+<letter> (or Cmd+Shift+<letter>) shortcut for focusing or starting a chat.
if customShortcutChar != nil {
    guard let keyDown = CGEvent(keyboardEventSource: nil, virtualKey: virtualKey, keyDown: true),
          let keyUp = CGEvent(keyboardEventSource: nil, virtualKey: virtualKey, keyDown: false) else {
        exit(1)
    }
    let flags: CGEventFlags = shiftModifier ? [.maskCommand, .maskShift] : [.maskCommand]
    keyDown.flags = flags
    keyUp.flags = flags
    postKeyEvent(keyDown)
    usleep(8000)
    postKeyEvent(keyUp)
    usleep(20000)
    exit(0)
}

// Keep in sync with PASTE_SESSION_TYPE in src/helpers/clipboard.js.
let pasteSessionType = NSPasteboard.PasteboardType("com.openwhispr.paste-session")
let transientType = NSPasteboard.PasteboardType("org.nspasteboard.TransientType")

// Hands the transcript over only when a reader asks for it, which is how the
// paste is seen to land in every app, Electron apps and terminals included. Marked
// transient (nspasteboard.org) so clipboard managers neither record nor read it,
// and kept off Universal Clipboard. The session tag lets the caller tell its own
// item from a later copy without reading, and so requesting, the transcript.
final class TranscriptPromise: NSObject, NSPasteboardItemDataProvider {
    let pasteboard: NSPasteboard
    let transcript: String
    let session: String
    let item = NSPasteboardItem()
    private var changeCount = 0
    private var readAt: TimeInterval?

    init(pasteboard: NSPasteboard, transcript: String, session: String) {
        self.pasteboard = pasteboard
        self.transcript = transcript
        self.session = session
    }

    func write() -> Bool {
        changeCount = pasteboard.prepareForNewContents(with: .currentHostOnly)
        item.setData(Data(), forType: transientType)
        item.setData(Data(session.utf8), forType: pasteSessionType)
        item.setDataProvider(self, forTypes: [.string])
        return pasteboard.writeObjects([item])
    }

    func pasteboard(_ pasteboard: NSPasteboard?, item: NSPasteboardItem, provideDataForType type: NSPasteboard.PasteboardType) {
        item.setString(transcript, forType: type)
        if readAt == nil {
            readAt = ProcessInfo.processInfo.systemUptime
        }
    }

    // Read requests arrive through the run loop, so it runs until one does.
    func waitForRead(postedAt: TimeInterval, budgetMs: Int) -> String {
        let deadline = postedAt + Double(budgetMs) / 1000
        while readAt == nil, pasteboard.changeCount == changeCount,
              ProcessInfo.processInfo.systemUptime < deadline {
            RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.01))
        }
        if let readAt = readAt {
            return "PASTE_READ \(Int(max(0, readAt - postedAt) * 1000))"
        }
        if pasteboard.changeCount != changeCount {
            return "PASTE_REPLACED"
        }
        // A promise dies with this process, so leave the transcript itself.
        item.setString(transcript, forType: .string)
        return "PASTE_NOT_READ"
    }
}
// End of TranscriptPromise.

// Never post synthetic ⌘C into a password field, and briefly wait out extra
// hotkey modifiers (Shift/Option/Control) so multi-modifier Rewrite shortcuts
// do not turn ⌘C into ⌘⇧C (Copy Formatting in Word/PowerPoint) or ⌘⌥C.
if copyMode {
    if IsSecureEventInputEnabled() {
        print("COPY_SECURE")
        exit(0)
    }
    let conflictingModifiers: CGEventFlags = [.maskShift, .maskAlternate, .maskControl]
    let modifierDeadline = ProcessInfo.processInfo.systemUptime + 0.45
    while !CGEventSource.flagsState(.combinedSessionState).intersection(conflictingModifiers).isEmpty,
          ProcessInfo.processInfo.systemUptime < modifierDeadline {
        usleep(15000)
    }
    if IsSecureEventInputEnabled() {
        print("COPY_SECURE")
        exit(0)
    }
}

// Resolved before the keystroke is posted: this is the app that will receive it.
let target = copyMode ? frontmostApp : nil
if copyMode && target == nil {
    exit(1)
}

// Under a per-app ("Choose Apps") grant, resolve the enabled Edit → Paste menu
// item up front so we use exactly one delivery mechanism (zero double-paste) and
// run AXPress off the main RunLoop when serving a TranscriptPromise (zero deadlock).
let axPasteItem: AXUIElement? = (!copyMode && hasPerAppTrust)
    ? frontmostApp.flatMap { findPasteMenuItem(pid: $0.processIdentifier) }
    : nil

// Written right before paste delivery, so nothing else lands on the pasteboard in between.
let promise = pasteSession.map {
    TranscriptPromise(pasteboard: .general, transcript: $0.transcript, session: $0.id)
}
if let promise = promise, !promise.write() {
    exit(1)
}

let postedAt: TimeInterval
if let axPasteItem = axPasteItem {
    postedAt = ProcessInfo.processInfo.systemUptime
    reportPerAppTargetIfNeeded()
    reportPosted(typed: false)
    if promise != nil {
        DispatchQueue.global(qos: .userInteractive).async {
            _ = AXUIElementPerformAction(axPasteItem, kAXPressAction as CFString)
        }
    } else {
        _ = AXUIElementPerformAction(axPasteItem, kAXPressAction as CFString)
        usleep(20000)
    }
} else {
    guard let keyDown = CGEvent(keyboardEventSource: nil, virtualKey: virtualKey, keyDown: true),
          let keyUp = CGEvent(keyboardEventSource: nil, virtualKey: virtualKey, keyDown: false) else {
        exit(1)
    }
    keyDown.flags = .maskCommand
    keyUp.flags = .maskCommand
    postKeyEvent(keyDown)
    postedAt = ProcessInfo.processInfo.systemUptime
    if !copyMode {
        reportPerAppTargetIfNeeded()
        reportPosted(typed: false)
    }
    usleep(8000)
    postKeyEvent(keyUp)
    usleep(20000)
}

if let target = target {
    print("COPY_OK \(target.processIdentifier) \(target.localizedName ?? "")")
}

if let pasteSession = pasteSession, let promise = promise {
    print(promise.waitForRead(postedAt: postedAt, budgetMs: pasteSession.budgetMs))
}
