import Carbon
import Cocoa
import Foundation
import Darwin

let TIMEOUT_SECONDS: Double = 30.0
let MAX_OUTPUT_BYTES = 10240
let MAX_BASE64_SOURCE_CHARS = 7000

var monitoredElement: AXUIElement?
var observer: AXObserver?
var monitoredPid: pid_t = 0

func writeOutput(_ message: String) {
    FileHandle.standardOutput.write((message + "\n").data(using: .utf8)!)
    fflush(stdout)
}

func writeError(_ message: String) {
    FileHandle.standardError.write((message + "\n").data(using: .utf8)!)
}

func writeTextOutput(_ prefix: String, _ value: String) {
    let truncated = String(value.prefix(MAX_OUTPUT_BYTES))
    if truncated.contains("\n") || truncated.contains("\r") {
        let capped = String(truncated.prefix(MAX_BASE64_SOURCE_CHARS))
        let encoded = Data(capped.utf8).base64EncodedString()
        writeOutput("\(prefix)_B64:\(encoded)")
        return
    }

    writeOutput("\(prefix):\(truncated)")
}

func elementRole(_ element: AXUIElement) -> String? {
    var roleValue: AnyObject?
    guard AXUIElementCopyAttributeValue(
        element,
        kAXRoleAttribute as CFString,
        &roleValue
    ) == .success else { return nil }
    return roleValue as? String
}

func elementSubrole(_ element: AXUIElement) -> String? {
    var subroleValue: AnyObject?
    guard AXUIElementCopyAttributeValue(
        element,
        kAXSubroleAttribute as CFString,
        &subroleValue
    ) == .success else { return nil }
    return subroleValue as? String
}

// An app and window can contain several writable fields. Prefer a stable AX
// identifier when present so layout shifts or composer auto-growth do not
// invalidate the field; fall back to AX geometry only when absent.
func fieldKey(_ element: AXUIElement, role: String? = nil, subrole: String? = nil) -> String? {
    func attribute(_ name: String) -> AnyObject? {
        var value: AnyObject?
        return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success
            ? value : nil
    }
    let resolvedRole = role ?? elementRole(element) ?? ""
    let resolvedSubrole = subrole ?? elementSubrole(element) ?? ""
    if let identifier = attribute(kAXIdentifierAttribute) as? String, !identifier.isEmpty {
        let fields = ["id", resolvedRole, resolvedSubrole, identifier]
        return Data(fields.joined(separator: "\u{0}").utf8).base64EncodedString()
    }
    var point = CGPoint.zero
    var size = CGSize.zero
    guard let position = attribute(kAXPositionAttribute),
          let dimensions = attribute(kAXSizeAttribute),
          CFGetTypeID(position) == AXValueGetTypeID(),
          CFGetTypeID(dimensions) == AXValueGetTypeID(),
          AXValueGetValue(position as! AXValue, .cgPoint, &point),
          AXValueGetValue(dimensions as! AXValue, .cgSize, &size)
    else { return nil }
    let fields = [
        "geom", resolvedRole, resolvedSubrole, NSStringFromPoint(point), NSStringFromSize(size),
    ]
    return Data(fields.joined(separator: "\u{0}").utf8).base64EncodedString()
}

// Apps whose custom rendering engines frequently report empty or unsupported
// AXSelectedText even while document or slide text is visibly highlighted.
let unreliableEmptySelectionBundleIds: Set<String> = [
    "com.microsoft.word",
    "com.microsoft.powerpoint",
    "com.microsoft.onenote.mac",
]

// Document and text canvas roles inside unreliable Office apps. Keeping UI
// chrome/lists (AXButton, AXOutline, AXRow, AXTable, AXToolbar, menus) out
// avoids sending synthetic Cmd+C to sidebars or slide thumbnails.
let officeDocumentRoles: Set<String> = [
    "AXTextArea",
    "AXTextField",
    "AXComboBox",
    "AXLayoutArea",
    "AXGroup",
    "AXScrollArea",
    "AXUnknown",
    "AXWebArea",
    "AXWindow",
    "AXStaticText",
]

let textControlRoles: Set<String> = [
    "AXTextField",
    "AXTextArea",
    "AXComboBox",
]

enum ParameterizedSelectionRead: Equatable {
    case selected(String)
    case confirmedEmpty
    case nonEmptyUnreadable
    case unsupported
}

// Read-only fallback for text views that expose selection ranges or WebKit
// text markers even when AXSelectedText is empty or unsupported.
func readParameterizedSelection(_ element: AXUIElement) -> ParameterizedSelectionRead {
    var hasNonEmptyRange = false
    var rangeValue: AnyObject?
    if AXUIElementCopyAttributeValue(
        element,
        kAXSelectedTextRangeAttribute as CFString,
        &rangeValue
    ) == .success, let axRange = rangeValue, CFGetTypeID(axRange) == AXValueGetTypeID() {
        var range = CFRange(location: 0, length: 0)
        if AXValueGetValue(axRange as! AXValue, .cfRange, &range), range.location >= 0 {
            if range.length == 0 {
                return .confirmedEmpty
            }
            if range.length > 0 {
                hasNonEmptyRange = true
                var bounded = CFRange(
                    location: range.location,
                    length: min(range.length, MAX_OUTPUT_BYTES + 1)
                )
                let queryRange: CFTypeRef =
                    AXValueCreate(.cfRange, &bounded) ?? axRange
                var textValue: AnyObject?
                if AXUIElementCopyParameterizedAttributeValue(
                    element,
                    kAXStringForRangeParameterizedAttribute as CFString,
                    queryRange,
                    &textValue
                ) == .success, let text = textValue as? String, !text.isEmpty {
                    return .selected(text)
                }
            }
        }
    }

    var markerRangeValue: AnyObject?
    if AXUIElementCopyAttributeValue(
        element,
        "AXSelectedTextMarkerRange" as CFString,
        &markerRangeValue
    ) == .success, let markerRange = markerRangeValue {
        var textValue: AnyObject?
        if AXUIElementCopyParameterizedAttributeValue(
            element,
            "AXStringForTextMarkerRange" as CFString,
            markerRange,
            &textValue
        ) == .success, let text = textValue as? String {
            return text.isEmpty ? .confirmedEmpty : .selected(text)
        }
    }

    return hasNonEmptyRange ? .nonEmptyUnreadable : .unsupported
}

func isEditableTextElement(
    _ element: AXUIElement,
    role: String? = nil,
    subrole: String? = nil,
    checkSelection: Bool = true
) -> Bool {
    if checkSelection {
        // A live selection means an editable verdict would let generated text
        // paste over the user's highlighted text (--editable-target mode probes
        // an element whose selection state the caller could not read itself).
        var selectedTextValue: AnyObject?
        if AXUIElementCopyAttributeValue(
            element,
            kAXSelectedTextAttribute as CFString,
            &selectedTextValue
        ) == .success, let selectedText = selectedTextValue as? String, !selectedText.isEmpty {
            return false
        }
        switch readParameterizedSelection(element) {
        case .selected, .nonEmptyUnreadable:
            return false
        case .confirmedEmpty, .unsupported:
            break
        }
    }

    var enabledValue: AnyObject?
    if AXUIElementCopyAttributeValue(
        element,
        kAXEnabledAttribute as CFString,
        &enabledValue
    ) == .success, let enabled = enabledValue as? Bool, !enabled {
        return false
    }

    let resolvedSubrole = subrole ?? elementSubrole(element)
    if resolvedSubrole == "AXSecureTextField" {
        return false
    }

    guard let resolvedRole = role ?? elementRole(element),
          textControlRoles.contains(resolvedRole)
    else {
        return false
    }

    var settable = DarwinBoolean(false)
    if AXUIElementIsAttributeSettable(
        element,
        kAXValueAttribute as CFString,
        &settable
    ) == .success, settable.boolValue {
        return true
    }

    settable = DarwinBoolean(false)
    return AXUIElementIsAttributeSettable(
        element,
        kAXSelectedTextAttribute as CFString,
        &settable
    ) == .success && settable.boolValue
}

func readCurrentValue() -> String? {
    guard let element = monitoredElement else { return nil }
    var value: AnyObject?
    let result = AXUIElementCopyAttributeValue(element, kAXValueAttribute as CFString, &value)
    guard result == .success, let str = value as? String else { return nil }
    return str
}

func observerCallback(
    _ observer: AXObserver,
    _ element: AXUIElement,
    _ notification: CFString,
    _ refcon: UnsafeMutableRawPointer?
) {
    if let value = readCurrentValue() {
        writeTextOutput("CHANGED", value)
    }
}

// Usage: macos-text-monitor <pid>
//        macos-text-monitor --selected-text <pid>
//        macos-text-monitor --editable-target <pid> [--once]
//        macos-text-monitor --window-bounds <pid>
//        macos-text-monitor --app-context <pid>
//        macos-text-monitor --list-windows
//        macos-text-monitor --raise-window <pid> <title>
func normalizeTitleForMatch(_ raw: String) -> String {
    var value = raw.trimmingCharacters(in: .whitespacesAndNewlines)
    if let range = value.range(of: #"^\(\d+\)\s*"#, options: .regularExpression) {
        value.removeSubrange(range)
    }
    if let first = value.unicodeScalars.first, !CharacterSet.alphanumerics.contains(first),
       value.count > 2 {
        let rest = value.dropFirst().trimmingCharacters(in: .whitespaces)
        if !rest.isEmpty { value = rest }
    }
    return value
}

if CommandLine.arguments.count >= 4 && CommandLine.arguments[1] == "--raise-window" {
    guard let pid = Int32(CommandLine.arguments[2]), pid > 0 else {
        exit(1)
    }
    guard let runningApp = NSRunningApplication(processIdentifier: pid) else {
        exit(1)
    }
    let trustedForPid: Bool = {
        if AXIsProcessTrusted() { return true }
        if #available(macOS 27.3, *),
           let bundleId = runningApp.bundleIdentifier,
           !bundleId.isEmpty {
            let options: [String: Any] = [
                "AXTrustedCheckOptionTargetBundleIdentifier": bundleId,
                kAXTrustedCheckOptionPrompt.takeUnretainedValue() as String: false,
            ]
            return AXIsProcessTrustedWithOptions(options as CFDictionary)
        }
        return false
    }()
    if !trustedForPid {
        exit(2)
    }
    let targetTitle = CommandLine.arguments[3]
    let normalizedTarget = normalizeTitleForMatch(targetTitle)
    AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 0.5)
    let appElement = AXUIElementCreateApplication(pid)
    AXUIElementSetMessagingTimeout(appElement, 0.5)
    var windowsValue: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(appElement, kAXWindowsAttribute as CFString, &windowsValue)
    if err == .apiDisabled {
        exit(2)
    }
    if err == .success, let axWindows = windowsValue as? [AXUIElement] {
        var matchedWindow: AXUIElement?
        var fuzzyWindow: AXUIElement?
        for axWin in axWindows {
            var titleValue: CFTypeRef?
            if AXUIElementCopyAttributeValue(axWin, kAXTitleAttribute as CFString, &titleValue) == .success,
               let title = titleValue as? String {
                if title == targetTitle {
                    matchedWindow = axWin
                    break
                }
                if fuzzyWindow == nil && !normalizedTarget.isEmpty &&
                    normalizeTitleForMatch(title) == normalizedTarget {
                    fuzzyWindow = axWin
                }
            }
        }
        if let axWin = matchedWindow ?? fuzzyWindow {
            var minimizedValue: CFTypeRef?
            if AXUIElementCopyAttributeValue(axWin, kAXMinimizedAttribute as CFString, &minimizedValue) == .success,
               let minimized = minimizedValue as? Bool, minimized {
                AXUIElementSetAttributeValue(axWin, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
            }
            AXUIElementSetAttributeValue(axWin, kAXMainAttribute as CFString, kCFBooleanTrue)
            let raised = AXUIElementPerformAction(axWin, kAXRaiseAction as CFString)
            exit(raised == .success ? 0 : 1)
        }
    }
    exit(1)
}

if CommandLine.arguments.count >= 2 && CommandLine.arguments[1] == "--list-windows" {
    let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    let windows = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] ?? []
    var titlesByPid: [pid_t: [String]] = [:]
    var orderedPids: [pid_t] = []
    var seenPids: Set<pid_t> = []
    for window in windows {
        guard let ownerPid = window[kCGWindowOwnerPID as String] as? pid_t,
              let layer = window[kCGWindowLayer as String] as? Int, layer == 0
        else { continue }
        if !seenPids.contains(ownerPid) {
            seenPids.insert(ownerPid)
            orderedPids.append(ownerPid)
        }
        if let title = window[kCGWindowName as String] as? String, !title.isEmpty {
            var titles = titlesByPid[ownerPid] ?? []
            if !titles.contains(title) && titles.count < 8 {
                titles.append(title)
                titlesByPid[ownerPid] = titles
            }
        }
    }

    var ranked: [(order: Int, payload: [String: Any])] = []
    for app in NSWorkspace.shared.runningApplications where app.activationPolicy == .regular {
        let pid = app.processIdentifier
        let orderIndex = orderedPids.firstIndex(of: pid) ?? Int.max
        ranked.append((
            order: orderIndex,
            payload: [
                "pid": Int(pid),
                "appName": app.localizedName ?? "",
                "bundleId": app.bundleIdentifier ?? "",
                "isActive": app.isActive,
                "windowTitles": titlesByPid[pid] ?? [],
            ]
        ))
    }
    ranked.sort { $0.order < $1.order }
    let results = ranked.map { $0.payload }
    if let data = try? JSONSerialization.data(withJSONObject: results),
       let json = String(data: data, encoding: .utf8) {
        writeOutput(json)
        exit(0)
    }
    writeOutput("[]")
    exit(0)
}

let selectionReadMode = CommandLine.arguments.count >= 3 &&
    CommandLine.arguments[1] == "--selected-text"
let editableTargetMode = CommandLine.arguments.count >= 3 &&
    CommandLine.arguments[1] == "--editable-target"
let windowBoundsMode = CommandLine.arguments.count >= 3 &&
    CommandLine.arguments[1] == "--window-bounds"
let appContextMode = CommandLine.arguments.count >= 3 &&
    CommandLine.arguments[1] == "--app-context"
let singleAttempt = CommandLine.arguments.contains("--once")
let pidArgumentIndex =
    selectionReadMode || editableTargetMode || windowBoundsMode || appContextMode ? 2 : 1

guard CommandLine.arguments.count > pidArgumentIndex,
      let targetPid = Int32(CommandLine.arguments[pidArgumentIndex]),
      targetPid > 0 else {
    writeError(
        "Usage: macos-text-monitor [--selected-text|--editable-target|--window-bounds|--app-context] <pid> [--once] | --list-windows | --raise-window <pid> <title>"
    )
    writeOutput("NO_ELEMENT")
    exit(1)
}

monitoredPid = targetPid

// Reports the target's frontmost window rect so the caller can tell which
// display the user is working on. Asks the window server rather than
// accessibility on purpose: AXFocusedWindow is unavailable in exactly the apps
// whose accessibility tree stays dormant (Chromium), and window bounds need no
// Screen Recording permission — only window *titles* do.
if windowBoundsMode {
    let minimumContentWindowSide = 120.0
    let minimumVisibleAlpha = 0.01
    let options: CGWindowListOption = [.optionOnScreenOnly, .excludeDesktopElements]
    let windows = CGWindowListCopyWindowInfo(options, kCGNullWindowID) as? [[String: Any]] ?? []
    // CGWindowListCopyWindowInfo is front-to-back; pick the frontmost visible
    // content window (>= 120pt) and skip invisible helper or toolbar strips.
    var frontmostContent: (x: Int, y: Int, width: Int, height: Int)?
    var fallbackLargest: (x: Int, y: Int, width: Int, height: Int, area: Double)?
    for window in windows {
        guard let ownerPid = window[kCGWindowOwnerPID as String] as? pid_t, ownerPid == targetPid,
              let layer = window[kCGWindowLayer as String] as? Int, layer == 0,
              let bounds = window[kCGWindowBounds as String] as? [String: Any],
              let x = bounds["X"] as? Double, let y = bounds["Y"] as? Double,
              let width = bounds["Width"] as? Double, let height = bounds["Height"] as? Double,
              x.isFinite, y.isFinite, width.isFinite, height.isFinite, width >= 1, height >= 1
        else { continue }
        let alpha = window[kCGWindowAlpha as String] as? Double ?? 1.0
        guard alpha > minimumVisibleAlpha else { continue }

        let candidate = (Int(x), Int(y), Int(width), Int(height))
        if width >= minimumContentWindowSide && height >= minimumContentWindowSide {
            frontmostContent = candidate
            break
        }
        let area = width * height
        if area > (fallbackLargest?.area ?? 0) {
            fallbackLargest = (candidate.0, candidate.1, candidate.2, candidate.3, area)
        }
    }

    guard let window = frontmostContent ?? fallbackLargest.map({ ($0.x, $0.y, $0.width, $0.height) }) else {
        writeOutput("NO_WINDOW")
        exit(1)
    }
    writeOutput("BOUNDS:\(window.x),\(window.y),\(window.width),\(window.height)")
    exit(0)
}

// Names the target app and the page a browser shows, so dictation cleanup can
// match the tone to where the text goes. The window title comes from
// accessibility, which needs no Screen Recording permission (only window
// server titles do). The page URL comes from the window, which Chromium names
// even while its tree is dormant, else from the focused element's web area.
// Only the URL's host is printed. Anything unreadable is left out.
if appContextMode {
    let runningApp = NSRunningApplication(processIdentifier: targetPid)
    if let name = runningApp?.localizedName { writeTextOutput("APP_NAME", name) }
    if let bundleId = runningApp?.bundleIdentifier { writeTextOutput("BUNDLE_ID", bundleId) }

    // Set on the system-wide element, the timeout covers every element read
    // below, so a busy app can't hold the dictation for the 6 s default.
    AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 0.5)
    let app = AXUIElementCreateApplication(targetPid)
    func attribute(_ element: AXUIElement, _ name: String) -> AnyObject? {
        var value: AnyObject?
        return AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success
            ? value : nil
    }

    let window = attribute(app, kAXFocusedWindowAttribute).map { $0 as! AXUIElement }
    if let title = window.flatMap({ attribute($0, kAXTitleAttribute) }) as? String,
       !title.isEmpty {
        writeTextOutput("WINDOW_TITLE", title)
    }

    // Document apps put a file URL here.
    if let document = window.flatMap({ attribute($0, kAXDocumentAttribute) }) as? String,
       let url = URL(string: document), url.scheme == "http" || url.scheme == "https",
       let host = url.host {
        writeOutput("URL_HOST:\(host)")
        exit(0)
    }

    // The first read after Safari opens gets no answer but wakes it. Other apps
    // may never answer, and waiting on them would hold up the dictation.
    var focused = attribute(app, kAXFocusedUIElementAttribute)
    if runningApp?.bundleIdentifier?.hasPrefix("com.apple.Safari") == true {
        for _ in 0..<5 where focused == nil {
            usleep(30_000)
            focused = attribute(app, kAXFocusedUIElementAttribute)
        }
    }

    var element = focused.map { $0 as! AXUIElement }
    for _ in 0..<40 {
        guard let current = element else { break }
        if elementRole(current) == "AXWebArea" {
            if let host = (attribute(current, "AXURL") as? URL)?.host {
                writeOutput("URL_HOST:\(host)")
            }
            break
        }
        element = attribute(current, kAXParentAttribute).map { $0 as! AXUIElement }
    }
    exit(0)
}

// Read original text from stdin (monitoring mode only). Selection reads are
// spawned via execFile, which keeps stdin open without writing — blocking on
// readLine there would hang until the caller's timeout kills the process.
var originalText = ""
if !selectionReadMode && !editableTargetMode, let line = readLine(strippingNewline: true) {
    originalText = line
}

// Secure input is a session-global flag set while a password field holds
// keyboard focus, covering fields a dormant tree hides from AXSecureTextField.
// Check it before the AX retry ladder so password fields fail closed at once.
if IsSecureEventInputEnabled() {
    if editableTargetMode {
        writeOutput("NOT_EDITABLE")
        exit(0)
    }
    if selectionReadMode {
        writeOutput("SECURE_NONE:")
        exit(0)
    }
}

// Target the specific application by PID (passed from the Electron host
// which captures it BEFORE the overlay steals focus).
let appElement = AXUIElementCreateApplication(monitoredPid)
if selectionReadMode || editableTargetMode {
    AXUIElementSetMessagingTimeout(appElement, 0.5)
}
let maxRetries = singleAttempt ? 1 : 5
var focusedElement: AXUIElement? = nil

for attempt in 1...maxRetries {
    var elementValue: AnyObject?
    let elementResult = AXUIElementCopyAttributeValue(
        appElement,
        kAXFocusedUIElementAttribute as CFString,
        &elementValue
    )

    if elementResult == .success, let element = elementValue {
        focusedElement = (element as! AXUIElement)
        if attempt > 1 {
            writeError("Got focused element on attempt \(attempt)")
        }
        break
    } else {
        writeError("Attempt \(attempt)/\(maxRetries): Cannot get focused element for PID \(monitoredPid) (error: \(elementResult.rawValue))")
        if elementResult == .apiDisabled {
            break
        }
    }

    if attempt < maxRetries {
        Thread.sleep(forTimeInterval: selectionReadMode || editableTargetMode ? 0.2 : 0.3)
    }
}

if let element = focusedElement, selectionReadMode || editableTargetMode {
    AXUIElementSetMessagingTimeout(element, 0.5)
}

// The editable probe answers in three states: UNKNOWN is the dormant-tree
// signature (Chromium-family apps never resolve a focused element, or resolve
// only the bare window), telling the caller accessibility cannot see the field
// — distinct from a resolved non-text element, a confirmed NOT_EDITABLE.
if editableTargetMode {
    // Re-check after the retry ladder in case focus moved to a password field.
    if !singleAttempt && IsSecureEventInputEnabled() {
        writeOutput("NOT_EDITABLE")
        exit(0)
    }
    guard let element = focusedElement else {
        writeOutput("UNKNOWN")
        exit(0)
    }
    let role = elementRole(element)
    let subrole = elementSubrole(element)
    if isEditableTextElement(element, role: role, subrole: subrole),
       let key = fieldKey(element, role: role, subrole: subrole) {
        writeOutput("EDITABLE:\(key)")
    } else {
        writeOutput(role == "AXWindow" ? "UNKNOWN" : "NOT_EDITABLE")
    }
    exit(0)
}

if selectionReadMode && IsSecureEventInputEnabled() {
    writeOutput("SECURE_NONE:")
    exit(0)
}

guard let resolvedElement = focusedElement else {
    writeOutput("NO_ELEMENT")
    exit(1)
}

// Selection capture is a short-lived, read-only mode used before an AI edit.
// It deliberately uses the same AX client as the monitor so a packaged app's
// trusted native helper does not need to rely on System Events automation.
if selectionReadMode {
    let subrole = elementSubrole(resolvedElement)
    if IsSecureEventInputEnabled() || subrole == "AXSecureTextField" {
        writeOutput("SECURE_NONE:")
        exit(0)
    }

    let role = elementRole(resolvedElement)
    var selectionValue: AnyObject?
    let selectionResult = AXUIElementCopyAttributeValue(
        resolvedElement,
        kAXSelectedTextAttribute as CFString,
        &selectionValue
    )

    if selectionResult == .success, let selection = selectionValue as? String, !selection.isEmpty {
        if let key = fieldKey(resolvedElement, role: role, subrole: subrole) {
            writeOutput("FIELD:\(key)")
        }
        writeTextOutput("SELECTED", selection)
        exit(0)
    }

    let emptySelectedText =
        selectionResult == .success && (selectionValue as? String)?.isEmpty == true
    if emptySelectedText || selectionResult == .noValue || selectionResult == .attributeUnsupported {
        let parameterized = readParameterizedSelection(resolvedElement)
        switch parameterized {
        case .selected(let text):
            if let key = fieldKey(resolvedElement, role: role, subrole: subrole) {
                writeOutput("FIELD:\(key)")
            }
            writeTextOutput("SELECTED", text)
            exit(0)
        case .nonEmptyUnreadable:
            writeOutput("UNKNOWN:")
            exit(0)
        case .confirmedEmpty, .unsupported:
            break
        }

        let bundleId = NSRunningApplication(processIdentifier: monitoredPid)?
            .bundleIdentifier?
            .lowercased()
        let inOfficeDocument =
            (bundleId.map { unreliableEmptySelectionBundleIds.contains($0) } ?? false) &&
            (role.map { officeDocumentRoles.contains($0) } ?? false)
        if inOfficeDocument {
            writeOutput("UNKNOWN:")
            exit(0)
        }

        if emptySelectedText {
            if IsSecureEventInputEnabled() {
                writeOutput("SECURE_NONE:")
                exit(0)
            }
            if isEditableTextElement(
                resolvedElement,
                role: role,
                subrole: subrole,
                checkSelection: false
            ), let key = fieldKey(resolvedElement, role: role, subrole: subrole) {
                writeOutput("FIELD:\(key)")
                writeOutput("EDITABLE_NONE:")
            } else {
                writeOutput("NONE:")
            }
            exit(0)
        }

        // Dormant Chromium trees report the bare window as the focused element,
        // and some custom text controls leave AXSelectedText unimplemented
        // without confirming an empty range. Surface only those as UNKNOWN so
        // Safari/WebKit, Finder, and native non-text widgets stay on fast NONE.
        let isUnknown = bundleId != "com.apple.finder" && (
            role == "AXWindow" ||
            (selectionResult == .attributeUnsupported &&
             parameterized == .unsupported &&
             (role.map { textControlRoles.contains($0) } ?? false))
        )
        writeOutput(isUnknown ? "UNKNOWN:" : "NONE:")
        exit(0)
    }

    writeError("Cannot read selected text for PID \(monitoredPid) (error: \(selectionResult.rawValue))")
    writeOutput("UNAVAILABLE:")
    exit(1)
}

monitoredElement = resolvedElement
writeError("Monitoring element in PID \(monitoredPid)")

// Read initial value
guard let initialValue = readCurrentValue() else {
    writeError("Focused element has no text value")
    writeOutput("NO_VALUE")
    exit(0)
}

writeTextOutput("INITIAL_VALUE", initialValue)

// Create AXObserver for the target application's PID
var createdObserver: AXObserver?
let observerResult = AXObserverCreate(monitoredPid, observerCallback, &createdObserver)

guard observerResult == .success, let obs = createdObserver else {
    writeError("Failed to create AXObserver (error: \(observerResult.rawValue))")
    exit(1)
}

observer = obs

// Watch for value changes
let addResult = AXObserverAddNotification(
    obs,
    monitoredElement!,
    kAXValueChangedNotification as CFString,
    nil
)

if addResult != .success {
    writeError("Failed to add notification (error: \(addResult.rawValue))")
    exit(1)
}

// Add observer to run loop
CFRunLoopAddSource(
    CFRunLoopGetCurrent(),
    AXObserverGetRunLoopSource(obs),
    .commonModes
)

// Schedule auto-exit after timeout
DispatchQueue.main.asyncAfter(deadline: .now() + TIMEOUT_SECONDS) {
    CFRunLoopStop(CFRunLoopGetCurrent())
}

// Handle SIGTERM for clean exit
let signalSource = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
signal(SIGTERM, SIG_IGN)
signalSource.setEventHandler {
    CFRunLoopStop(CFRunLoopGetCurrent())
}
signalSource.resume()

CFRunLoopRun()
