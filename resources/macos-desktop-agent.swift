import AppKit
import ApplicationServices
import Carbon
import CoreGraphics
import CoreMedia
import CoreVideo
import Darwin
import Foundation
import ImageIO
@preconcurrency import ScreenCaptureKit

private let PROTOCOL_VERSION = "desktop-agent-v1"
private let SYNTHETIC_EVENT_TAG: Int64 = 0x4F574650
private let ESCAPE_KEY_CODE: CGKeyCode = 53
private let TAKEOVER_MOVE_THRESHOLD_PT: CGFloat = 14.0
private let LUMA_COLS = 16
private let LUMA_ROWS = 10
private let TILE_COLS = 4
private let TILE_ROWS = 4
private let MAX_AX_VISITED_NODES = 4000
private let MAX_AX_DEPTH = 28
private let MAX_EMITTED_ELEMENTS = 150

// MARK: - Output Serialization

private let stdoutLock = NSLock()

func writeJsonLine(_ dict: [String: Any]) {
    guard JSONSerialization.isValidJSONObject(dict),
          let data = try? JSONSerialization.data(withJSONObject: dict, options: []),
          let line = String(data: data, encoding: .utf8) else {
        return
    }
    stdoutLock.lock()
    defer { stdoutLock.unlock() }
    print(line)
    fflush(stdout)
}

// MARK: - Process Start-Time Verification (TOCTOU Guard)

func processStartTimeKey(pid: pid_t) -> String? {
    guard pid > 0 else { return nil }
    var info = kinfo_proc()
    var size = MemoryLayout<kinfo_proc>.stride
    var mib: [Int32] = [CTL_KERN, KERN_PROC, KERN_PROC_PID, pid]
    let status = sysctl(&mib, 4, &info, &size, nil, 0)
    guard status == 0, size > 0 else { return nil }
    let tv = info.kp_proc.p_starttime
    if tv.tv_sec == 0 && tv.tv_usec == 0 { return nil }
    return "\(tv.tv_sec):\(tv.tv_usec)"
}

// MARK: - Unicode Format Spoofing Strip

func stripZeroWidthFormatChars(_ raw: String) -> String {
    var scalars = String.UnicodeScalarView()
    scalars.reserveCapacity(raw.unicodeScalars.count)
    for scalar in raw.unicodeScalars {
        let v = scalar.value
        let isInvisibleFormat =
            v == 0x00AD ||
            v == 0x034F ||
            v == 0x061C ||
            (v >= 0x200B && v <= 0x200F) ||
            (v >= 0x202A && v <= 0x202E) ||
            (v >= 0x2060 && v <= 0x206F) ||
            v == 0xFEFF
        if !isInvisibleFormat {
            scalars.append(scalar)
        }
    }
    return String(scalars)
        .replacingOccurrences(of: "\\s+", with: " ", options: .regularExpression)
        .trimmingCharacters(in: .whitespacesAndNewlines)
}

// MARK: - Crash-Safe AXManualAccessibility Ledger

final class ManualAccessibilityLedger {
    let filePath: String
    private var optedIn = [pid_t: String]()
    private let lock = NSLock()

    init(customPath: String? = nil) {
        if let customPath = customPath {
            self.filePath = customPath
        } else {
            let uid = getuid()
            self.filePath = (NSTemporaryDirectory() as NSString)
                .appendingPathComponent("openwhispr-ax-manual-\(uid).ledger")
        }
        recoverStaleEntries()
    }

    func recoverStaleEntries() {
        lock.lock()
        defer { lock.unlock() }
        guard let content = try? String(contentsOfFile: filePath, encoding: .utf8) else { return }
        for line in content.split(separator: "\n") {
            let parts = line.split(separator: "=", maxSplits: 1)
            guard parts.count == 2, let pid = Int32(parts[0]) else { continue }
            let savedKey = String(parts[1])
            if processStartTimeKey(pid: pid) == savedKey {
                let appEl = AXUIElementCreateApplication(pid)
                AXUIElementSetAttributeValue(appEl, "AXManualAccessibility" as CFString, kCFBooleanFalse)
            }
        }
        try? FileManager.default.removeItem(atPath: filePath)
    }

    @discardableResult
    func ensureEnabled(for pid: pid_t) -> Bool {
        guard pid > 0, AXIsProcessTrusted() else { return false }
        lock.lock()
        defer { lock.unlock() }
        if optedIn[pid] != nil { return false }
        guard let startKey = processStartTimeKey(pid: pid) else { return false }

        let appEl = AXUIElementCreateApplication(pid)
        var existing: CFTypeRef?
        let readErr = AXUIElementCopyAttributeValue(appEl, "AXManualAccessibility" as CFString, &existing)
        if readErr == .success, let boolVal = existing as? Bool, boolVal == true {
            return false
        }

        if AXUIElementSetAttributeValue(appEl, "AXManualAccessibility" as CFString, kCFBooleanTrue) == .success {
            optedIn[pid] = startKey
            persistLocked()
            return true
        }
        return false
    }

    func restoreAll() {
        lock.lock()
        defer { lock.unlock() }
        for (pid, startKey) in optedIn {
            if processStartTimeKey(pid: pid) == startKey {
                let appEl = AXUIElementCreateApplication(pid)
                AXUIElementSetAttributeValue(appEl, "AXManualAccessibility" as CFString, kCFBooleanFalse)
            }
        }
        optedIn.removeAll()
        try? FileManager.default.removeItem(atPath: filePath)
    }

    private func persistLocked() {
        if optedIn.isEmpty {
            try? FileManager.default.removeItem(atPath: filePath)
            return
        }
        let body = optedIn.map { "\($0.key)=\($0.value)" }.joined(separator: "\n")
        try? body.write(toFile: filePath, atomically: true, encoding: .utf8)
    }
}

// MARK: - Accessibility Helpers & Element Collection

struct AccessibilitySnapshotResult {
    let frontmostPid: pid_t?
    let frontmostApp: String?
    let frontmostBundleId: String?
    let windowTitle: String?
    let focusedElementId: Int?
    let elements: [[String: Any]]
    let liveElementsById: [Int: AXUIElement]
    let liveScreenRectsById: [Int: CGRect]
    let passwordScreenRects: [CGRect]
    let holdReason: String?
    var maskingAvailable = false
    var soleWindow: AXUIElement? = nil
}

private let INTERACTIVE_AX_ROLES: Set<String> = [
    "AXButton",
    "AXLink",
    "AXTextField",
    "AXSearchField",
    "AXTextArea",
    "AXCheckBox",
    "AXRadioButton",
    "AXPopUpButton",
    "AXComboBox",
    "AXMenuItem",
    "AXMenuButton",
    "AXTab",
    "AXRow",
    "AXCell",
    "AXSlider",
    "AXIncrementor",
    "AXDisclosureTriangle",
    "AXColorWell",
]

private let TRANSIENT_CONTAINER_ROLES: Set<String> = [
    "AXMenu",
    "AXPopover",
    "AXSheet",
]

func axString(_ el: AXUIElement, _ attr: String) -> String? {
    var val: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr as CFString, &val) == .success,
          let str = val as? String else {
        return nil
    }
    let clean = stripZeroWidthFormatChars(str)
    return clean.isEmpty ? nil : clean
}

func axBool(_ el: AXUIElement, _ attr: String, default defaultVal: Bool = true) -> Bool {
    var val: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, attr as CFString, &val) == .success,
          let b = val as? Bool else {
        return defaultVal
    }
    return b
}

func axChildren(
    _ el: AXUIElement,
    _ attr: String = kAXChildrenAttribute as String,
    onReadFailure: (() -> Void)? = nil
) -> [AXUIElement] {
    var val: CFTypeRef?
    let status = AXUIElementCopyAttributeValue(el, attr as CFString, &val)
    if status != .success && status != .attributeUnsupported && status != .noValue {
        onReadFailure?()
    }
    guard status == .success,
          let arr = val as? [AXUIElement] else {
        return []
    }
    return arr
}

func axScreenRect(_ el: AXUIElement) -> CGRect? {
    var posRef: CFTypeRef?
    var sizeRef: CFTypeRef?
    guard AXUIElementCopyAttributeValue(el, kAXPositionAttribute as CFString, &posRef) == .success,
          AXUIElementCopyAttributeValue(el, kAXSizeAttribute as CFString, &sizeRef) == .success,
          let posVal = posRef,
          let sizeVal = sizeRef,
          CFGetTypeID(posVal) == AXValueGetTypeID(),
          CFGetTypeID(sizeVal) == AXValueGetTypeID() else {
        return nil
    }
    var pt = CGPoint.zero
    var sz = CGSize.zero
    guard AXValueGetValue(posVal as! AXValue, .cgPoint, &pt),
          AXValueGetValue(sizeVal as! AXValue, .cgSize, &sz),
          sz.width > 1, sz.height > 1 else {
        return nil
    }
    return CGRect(origin: pt, size: sz)
}

func isPasswordAxElement(role: String, subrole: String?, roleDesc: String?) -> Bool {
    if role == "AXSecureTextField" || subrole == "AXSecureTextField" {
        return true
    }
    if let desc = roleDesc?.lowercased(), desc.contains("secure") || desc.contains("password") {
        return true
    }
    return false
}

func mapScreenRectToFrame(
    _ screenRect: CGRect,
    displayOrigin: CGPoint,
    displaySizePt: CGSize,
    frameWidth: Int,
    frameHeight: Int
) -> CGRect? {
    guard displaySizePt.width > 0, displaySizePt.height > 0 else { return nil }
    let scaleX = CGFloat(frameWidth) / displaySizePt.width
    let scaleY = CGFloat(frameHeight) / displaySizePt.height
    let fx = (screenRect.origin.x - displayOrigin.x) * scaleX
    let fy = (screenRect.origin.y - displayOrigin.y) * scaleY
    let fw = screenRect.size.width * scaleX
    let fh = screenRect.size.height * scaleY
    let frameBounds = CGRect(x: 0, y: 0, width: CGFloat(frameWidth), height: CGFloat(frameHeight))
    let clipped = CGRect(x: fx, y: fy, width: fw, height: fh).intersection(frameBounds)
    if clipped.isNull || clipped.width < 1 || clipped.height < 1 {
        return nil
    }
    return clipped
}

private let SECURE_INPUT_FIELD_ROLES: Set<String> = [
    "AXTextField",
    "AXSecureTextField",
    "AXSearchField",
    "AXTextArea",
    "AXComboBox",
]

private let CHILD_LABEL_FALLBACK_ROLES: Set<String> = [
    "AXButton",
    "AXLink",
    "AXTab",
    "AXMenuItem",
    "AXRow",
    "AXCell",
    "AXRadioButton",
]

func isOwnOpenWhisprApp(_ app: NSRunningApplication, excludedPids: Set<pid_t>) -> Bool {
    if excludedPids.contains(app.processIdentifier) {
        return true
    }
    if let bundleId = app.bundleIdentifier?.lowercased(),
       bundleId.contains("openwhispr") {
        return true
    }
    if let name = app.localizedName?.lowercased(),
       name == "openwhispr" || name == "open-whispr" {
        return true
    }
    return false
}

func queryRawLiveFrontmostApplication(excludedPids: Set<pid_t> = []) -> NSRunningApplication? {
    var appRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(
        AXUIElementCreateSystemWide(),
        kAXFocusedApplicationAttribute as CFString,
        &appRef
    ) == .success,
       let val = appRef,
       CFGetTypeID(val) == AXUIElementGetTypeID() {
        var pid: pid_t = 0
        if AXUIElementGetPid(val as! AXUIElement, &pid) == .success,
           pid > 0,
           let running = NSRunningApplication(processIdentifier: pid),
           !running.isTerminated,
           isOwnOpenWhisprApp(running, excludedPids: excludedPids) || running.activationPolicy == .regular {
            return running
        }
    }
    if let infoList = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
        for entry in infoList {
            let layer = (entry[kCGWindowLayer as String] as? Int) ?? 0
            if layer != 0 { continue }
            let alpha = (entry[kCGWindowAlpha as String] as? Double) ?? 1.0
            if alpha <= 0.01 { continue }
            guard let ownerPid = entry[kCGWindowOwnerPID as String] as? Int32,
                  ownerPid > 0,
                  let boundsDict = entry[kCGWindowBounds as String] as? NSDictionary,
                  let winRect = CGRect(dictionaryRepresentation: boundsDict),
                  winRect.width >= 80, winRect.height >= 80,
                  let running = NSRunningApplication(processIdentifier: ownerPid),
                  !running.isTerminated,
                  isOwnOpenWhisprApp(running, excludedPids: excludedPids) || running.activationPolicy == .regular else {
                continue
            }
            return running
        }
    }
    return NSWorkspace.shared.frontmostApplication
}

func resolveActiveTargetApplication(
    explicitTarget: NSRunningApplication?,
    excludedPids: Set<pid_t>
) -> NSRunningApplication? {
    if let explicitTarget = explicitTarget {
        return explicitTarget
    }
    let frontmost = queryRawLiveFrontmostApplication(excludedPids: excludedPids)
    if let front = frontmost, !isOwnOpenWhisprApp(front, excludedPids: excludedPids) {
        return front
    }
    if let infoList = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
        for entry in infoList {
            let layer = (entry[kCGWindowLayer as String] as? Int) ?? 0
            if layer != 0 { continue }
            let alpha = (entry[kCGWindowAlpha as String] as? Double) ?? 1.0
            if alpha <= 0.01 { continue }
            guard let ownerPid = entry[kCGWindowOwnerPID as String] as? Int32,
                  !excludedPids.contains(ownerPid),
                  let boundsDict = entry[kCGWindowBounds as String] as? NSDictionary,
                  let winRect = CGRect(dictionaryRepresentation: boundsDict),
                  winRect.width >= 80, winRect.height >= 80,
                  let running = NSRunningApplication(processIdentifier: ownerPid),
                  !running.isTerminated,
                  running.activationPolicy == .regular,
                  !isOwnOpenWhisprApp(running, excludedPids: excludedPids) else {
                continue
            }
            return running
        }
    }
    return frontmost
}

func axFallbackChildText(_ node: AXUIElement) -> String {
    var parts: [String] = []
    for child in axChildren(node).prefix(6) {
        let cRole = axString(child, kAXRoleAttribute as String) ?? ""
        let cSub = axString(child, kAXSubroleAttribute as String)
        let cDesc = axString(child, kAXRoleDescriptionAttribute as String)
        if isPasswordAxElement(role: cRole, subrole: cSub, roleDesc: cDesc) { continue }
        if cRole == "AXStaticText" {
            if let text = axString(child, kAXValueAttribute as String) ?? axString(child, kAXTitleAttribute as String) {
                parts.append(text)
            }
        } else {
            if let direct = axString(child, kAXTitleAttribute as String) ?? axString(child, kAXDescriptionAttribute as String) {
                parts.append(direct)
            } else {
                for grand in axChildren(child).prefix(4) {
                    let gRole = axString(grand, kAXRoleAttribute as String) ?? ""
                    if gRole == "AXStaticText",
                       let gText = axString(grand, kAXValueAttribute as String) ?? axString(grand, kAXTitleAttribute as String) {
                        parts.append(gText)
                    }
                }
            }
        }
        if parts.count >= 3 { break }
    }
    let joined = parts.joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
    return joined.count > 80 ? String(joined.prefix(80)) : joined
}

// A window on another Space can be focused but absent from AXWindows.
// Observation and dispatch must agree on which windows are available.
private func accessibilityWindows(_ appEl: AXUIElement) -> [AXUIElement] {
    var windows: [AXUIElement] = []
    var focused: CFTypeRef?
    if AXUIElementCopyAttributeValue(appEl, kAXFocusedWindowAttribute as CFString, &focused) == .success,
       let value = focused, CFGetTypeID(value) == AXUIElementGetTypeID() {
        windows.append(value as! AXUIElement)
    }
    for win in axChildren(appEl, kAXWindowsAttribute as String) where !windows.contains(where: { CFEqual($0, win) }) {
        windows.append(win)
    }
    return windows
}

// Window metadata is available without screen pixels. If visibility is
// unknown, never allow a scoped action to fall back to positional input.
private func hasVisibleAppWindow(_ pid: pid_t) -> Bool {
    guard let windows = CGWindowListCopyWindowInfo(
        [.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID
    ) as? [[String: Any]] else { return false }
    return windows.contains { isVisibleAppWindow($0, pid: pid) }
}

private func isVisibleAppWindow(_ entry: [String: Any], pid: pid_t) -> Bool {
    guard entry[kCGWindowOwnerPID as String] as? Int32 == pid,
          entry[kCGWindowLayer as String] as? Int == 0,
          (entry[kCGWindowAlpha as String] as? Double ?? 1) > 0.01,
          let bounds = entry[kCGWindowBounds as String] as? NSDictionary,
          let rect = CGRect(dictionaryRepresentation: bounds) else { return false }
    return rect.width > 1 && rect.height > 1
}

func collectAccessibilitySnapshot(
    targetApp: NSRunningApplication?,
    offscreen: Bool = false,
    excludedPids: Set<pid_t> = [],
    displayOrigin: CGPoint,
    displaySizePt: CGSize,
    frameWidth: Int,
    frameHeight: Int,
    includeElements: Bool,
    ledger: ManualAccessibilityLedger
) -> AccessibilitySnapshotResult {
    let secureInputOn = IsSecureEventInputEnabled()
    let frontmost = queryRawLiveFrontmostApplication(excludedPids: excludedPids)
    let app = resolveActiveTargetApplication(explicitTarget: targetApp, excludedPids: excludedPids)

    guard let activeApp = app else {
        return AccessibilitySnapshotResult(
            frontmostPid: nil,
            frontmostApp: nil,
            frontmostBundleId: nil,
            windowTitle: nil,
            focusedElementId: nil,
            elements: [],
            liveElementsById: [:],
            liveScreenRectsById: [:],
            passwordScreenRects: [],
            holdReason: secureInputOn ? "secure_input" : nil
        )
    }

    let pid = activeApp.processIdentifier
    let appName = activeApp.localizedName
    let bundleId = activeApp.bundleIdentifier

    // Secure Event Input is system-wide; if another app holds foreground focus while inspecting `activeApp`, hold immediately.
    if secureInputOn, activeApp.processIdentifier != frontmost?.processIdentifier {
        return AccessibilitySnapshotResult(
            frontmostPid: pid,
            frontmostApp: appName,
            frontmostBundleId: bundleId,
            windowTitle: nil,
            focusedElementId: nil,
            elements: [],
            liveElementsById: [:],
            liveScreenRectsById: [:],
            passwordScreenRects: [],
            holdReason: "secure_input"
        )
    }

    if !AXIsProcessTrusted() {
        return AccessibilitySnapshotResult(
            frontmostPid: pid,
            frontmostApp: appName,
            frontmostBundleId: bundleId,
            windowTitle: nil,
            focusedElementId: nil,
            elements: [],
            liveElementsById: [:],
            liveScreenRectsById: [:],
            passwordScreenRects: [],
            holdReason: secureInputOn ? "secure_input" : nil
        )
    }

    let newlyOptedIn = ledger.ensureEnabled(for: pid)
    if newlyOptedIn {
        usleep(180_000)
    }
    let appEl = AXUIElementCreateApplication(pid)

    var passwordRects: [CGRect] = []
    var focusedRef: CFTypeRef?
    var focusedEl: AXUIElement?
    if AXUIElementCopyAttributeValue(appEl, kAXFocusedUIElementAttribute as CFString, &focusedRef) == .success,
       let fVal = focusedRef,
       CFGetTypeID(fVal) == AXUIElementGetTypeID() {
        focusedEl = (fVal as! AXUIElement)
    }

    if secureInputOn {
        guard let fEl = focusedEl,
              let fRole = axString(fEl, kAXRoleAttribute as String),
              SECURE_INPUT_FIELD_ROLES.contains(fRole),
              let rect = axScreenRect(fEl) else {
            // Secure Event Input is active on macOS and the focused field bounds cannot be localized -> fail closed!
            return AccessibilitySnapshotResult(
                frontmostPid: pid,
                frontmostApp: appName,
                frontmostBundleId: bundleId,
                windowTitle: nil,
                focusedElementId: nil,
                elements: [],
                liveElementsById: [:],
                liveScreenRectsById: [:],
                passwordScreenRects: [],
                holdReason: "secure_input"
            )
        }
        passwordRects.append(rect.insetBy(dx: -4, dy: -4))
    }

    var rootWindows = accessibilityWindows(appEl)
    if rootWindows.isEmpty && !newlyOptedIn {
        usleep(80_000)
        rootWindows = accessibilityWindows(appEl)
    }
    let windowTitle = rootWindows.first.flatMap { axString($0, kAXTitleAttribute as String) }

    var maskingAvailable = !rootWindows.isEmpty
    var visited = 0
    var rawCandidates: [(priority: Int, axElement: AXUIElement, role: String, subrole: String?, name: String, desc: String, placeholder: String, value: String, container: String, dialog: String, layer: String, enabled: Bool, isFocused: Bool, frameRect: CGRect, screenRect: CGRect)] = []

    func walk(
        _ node: AXUIElement,
        depth: Int,
        layer: String,
        containerName: String,
        dialogText: String
    ) {
        if visited >= MAX_AX_VISITED_NODES || depth > MAX_AX_DEPTH {
            maskingAvailable = false
            return
        }
        visited += 1

        let role = axString(node, kAXRoleAttribute as String) ?? ""
        if role.isEmpty { maskingAvailable = false }
        let subrole = axString(node, kAXSubroleAttribute as String)
        let roleDesc = axString(node, kAXRoleDescriptionAttribute as String)

        let isSecureFocusedField = secureInputOn && (focusedEl.map { CFEqual($0, node) } ?? false)
        if isSecureFocusedField || isPasswordAxElement(role: role, subrole: subrole, roleDesc: roleDesc) {
            if let sRect = axScreenRect(node) {
                passwordRects.append(sRect.insetBy(dx: -4, dy: -4))
            } else {
                maskingAvailable = false
            }
            // Never read AXValue or descend into password / secure-input fields.
            return
        }

        var nextLayer = layer
        var nextDialog = dialogText
        var nextContainer = containerName

        if TRANSIENT_CONTAINER_ROLES.contains(role) {
            nextLayer = role.replacingOccurrences(of: "AX", with: "").lowercased()
        } else if subrole == "AXDialog" || subrole == "AXSystemDialog" {
            nextLayer = "dialog"
            if nextDialog.isEmpty {
                nextDialog = axString(node, kAXTitleAttribute as String)
                    ?? axString(node, kAXDescriptionAttribute as String)
                    ?? "Dialog"
            }
        }

        let title = axString(node, kAXTitleAttribute as String) ?? ""
        let desc = axString(node, kAXDescriptionAttribute as String) ?? ""
        if role == "AXGroup" || role == "AXToolbar" || role == "AXWindow" {
            let groupLabel = !title.isEmpty ? title : desc
            if !groupLabel.isEmpty {
                nextContainer = groupLabel
            }
        }

        let isReadoutStaticText =
            role == "AXStaticText"
            && !desc.isEmpty
            && (desc.localizedCaseInsensitiveContains("field")
                || desc.localizedCaseInsensitiveContains("display")
                || desc.localizedCaseInsensitiveContains("result")
                || desc.localizedCaseInsensitiveContains("status"))

        if includeElements && (INTERACTIVE_AX_ROLES.contains(role) || isReadoutStaticText),
           let sRect = axScreenRect(node),
           let fRect = offscreen ? sRect : mapScreenRectToFrame(
               sRect,
               displayOrigin: displayOrigin,
               displaySizePt: displaySizePt,
               frameWidth: frameWidth,
               frameHeight: frameHeight
           ) {
            let placeholder = axString(node, kAXPlaceholderValueAttribute as String) ?? ""
            var valText = ""
            if isReadoutStaticText || role == "AXTextField" || role == "AXSearchField" || role == "AXComboBox" || role == "AXTextArea" {
                valText = (axString(node, kAXValueAttribute as String) ?? "")
                if valText.count > 280 {
                    valText = String(valText.prefix(280))
                }
            }
            let enabled = axBool(node, kAXEnabledAttribute as String, default: true)
            let isFocused = focusedEl.map { CFEqual($0, node) } ?? false
            var primaryName = !title.isEmpty ? title : desc
            if primaryName.isEmpty && CHILD_LABEL_FALLBACK_ROLES.contains(role) {
                primaryName = axFallbackChildText(node)
            }
            let isRowRole = (role == "AXRow" || role == "AXCell")
            let eligibleRow = !isRowRole || (!primaryName.isEmpty && sRect.height <= 120)

            if eligibleRow && (!primaryName.isEmpty || !placeholder.isEmpty || role == "AXTextField" || role == "AXSearchField" || role == "AXTextArea" || isFocused) {
                let priority = isFocused ? 0 : (nextLayer != "window" ? 1 : 2)
                rawCandidates.append((
                    priority: priority,
                    axElement: node,
                    role: role,
                    subrole: subrole,
                    name: primaryName,
                    desc: desc,
                    placeholder: placeholder,
                    value: valText,
                    container: nextContainer,
                    dialog: nextDialog,
                    layer: nextLayer,
                    enabled: enabled,
                    isFocused: isFocused,
                    frameRect: fRect,
                    screenRect: sRect
                ))
            }
        }

        let children = axChildren(node, onReadFailure: { maskingAvailable = false })
        // Visit transient child containers first so open menus/sheets/dialogs always win node budget
        var transientKids: [AXUIElement] = []
        var normalKids: [AXUIElement] = []
        for child in children {
            let cRole = axString(child, kAXRoleAttribute as String) ?? ""
            let cSub = axString(child, kAXSubroleAttribute as String)
            if TRANSIENT_CONTAINER_ROLES.contains(cRole) || cSub == "AXDialog" || cSub == "AXSystemDialog" {
                transientKids.append(child)
            } else {
                normalKids.append(child)
            }
        }
        for child in transientKids {
            walk(child, depth: depth + 1, layer: nextLayer, containerName: nextContainer, dialogText: nextDialog)
        }
        for child in normalKids {
            walk(child, depth: depth + 1, layer: nextLayer, containerName: nextContainer, dialogText: nextDialog)
        }
    }

    // Walk application menu bar extras / open menus if any
    if let menuBar = axChildren(appEl, kAXMenuBarAttribute as String).first {
        for item in axChildren(menuBar) {
            for openMenu in axChildren(item) {
                walk(openMenu, depth: 1, layer: "menu", containerName: "Menu Bar", dialogText: "")
            }
        }
    }

    for win in rootWindows {
        walk(win, depth: 0, layer: "window", containerName: windowTitle ?? "", dialogText: "")
    }

    rawCandidates.sort { a, b in
        if a.priority != b.priority { return a.priority < b.priority }
        if abs(a.frameRect.origin.y - b.frameRect.origin.y) > 8 {
            return a.frameRect.origin.y < b.frameRect.origin.y
        }
        return a.frameRect.origin.x < b.frameRect.origin.x
    }

    var serializedElements: [[String: Any]] = []
    var liveElementsById: [Int: AXUIElement] = [:]
    var liveScreenRectsById: [Int: CGRect] = [:]
    var focusedId: Int?
    for (idx, item) in rawCandidates.prefix(MAX_EMITTED_ELEMENTS).enumerated() {
        let elId = idx + 1
        if item.isFocused { focusedId = elId }
        liveElementsById[elId] = item.axElement
        if !offscreen { liveScreenRectsById[elId] = item.screenRect }
        var dict: [String: Any] = [
            "id": elId,
            "role": item.role,
            "enabled": item.enabled,
            "focused": item.isFocused,
            "layer": item.layer,
        ]
        if !offscreen {
            dict["bounds"] = [
                "x": Int(item.frameRect.origin.x.rounded()),
                "y": Int(item.frameRect.origin.y.rounded()),
                "width": Int(item.frameRect.size.width.rounded()),
                "height": Int(item.frameRect.size.height.rounded()),
            ]
            dict["screenBounds"] = [
                "x": Int(item.screenRect.origin.x.rounded()),
                "y": Int(item.screenRect.origin.y.rounded()),
                "width": Int(item.screenRect.size.width.rounded()),
                "height": Int(item.screenRect.size.height.rounded()),
            ]
        }
        if let identifier = axString(item.axElement, kAXIdentifierAttribute as String), !identifier.isEmpty {
            dict["nativeId"] = identifier
        }
        if let sub = item.subrole { dict["subrole"] = sub }
        if !item.name.isEmpty { dict["name"] = item.name }
        if !item.desc.isEmpty && item.desc != item.name { dict["description"] = item.desc }
        if !item.placeholder.isEmpty { dict["placeholder"] = item.placeholder }
        if !item.value.isEmpty { dict["value"] = item.value }
        if !item.container.isEmpty { dict["containerName"] = item.container }
        if !item.dialog.isEmpty { dict["dialogText"] = item.dialog }
        serializedElements.append(dict)
    }

    return AccessibilitySnapshotResult(
        frontmostPid: pid,
        frontmostApp: appName,
        frontmostBundleId: bundleId,
        windowTitle: windowTitle,
        focusedElementId: focusedId,
        elements: serializedElements,
        liveElementsById: liveElementsById,
        liveScreenRectsById: liveScreenRectsById,
        passwordScreenRects: passwordRects,
        holdReason: nil,
        maskingAvailable: maskingAvailable,
        soleWindow: offscreen && rootWindows.count == 1 ? rootWindows.first : nil
    )
}

// MARK: - Bitmap Password Redaction, Luma Grid & JPEG Encoding

struct ProcessedFrame {
    let width: Int
    let height: Int
    let jpegBase64: String
    let lumaSamples: [Int]
    let maskedFrameRects: [[String: Int]]
}

func processAndEncodeFrame(
    cgImage: CGImage,
    maskedFrameRects: [CGRect],
    jpegQuality: CGFloat = 0.72
) -> ProcessedFrame? {
    let width = cgImage.width
    let height = cgImage.height
    guard width > 0, height > 0 else { return nil }

    let bytesPerRow = width * 4
    var pixelBuffer = [UInt8](repeating: 0, count: height * bytesPerRow)
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let bitmapInfo = CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue

    let maskedMetadata: [[String: Int]] = maskedFrameRects.map { r in
        [
            "x": Int(r.origin.x.rounded()),
            "y": Int(r.origin.y.rounded()),
            "width": Int(r.size.width.rounded()),
            "height": Int(r.size.height.rounded()),
        ]
    }

    let finalImage: CGImage? = pixelBuffer.withUnsafeMutableBytes { rawPtr in
        guard let baseAddr = rawPtr.baseAddress,
              let ctx = CGContext(
                  data: baseAddr,
                  width: width,
                  height: height,
                  bitsPerComponent: 8,
                  bytesPerRow: bytesPerRow,
                  space: colorSpace,
                  bitmapInfo: bitmapInfo
              ) else {
            return nil
        }

        ctx.draw(cgImage, in: CGRect(x: 0, y: 0, width: width, height: height))

        // CoreGraphics context origin is bottom-left; convert top-left frame rects to CGContext coordinates
        if !maskedFrameRects.isEmpty {
            ctx.setFillColor(red: 0, green: 0, blue: 0, alpha: 1)
            for rect in maskedFrameRects {
                let flippedY = CGFloat(height) - rect.origin.y - rect.size.height
                ctx.fill(CGRect(x: rect.origin.x, y: flippedY, width: rect.size.width, height: rect.size.height))
            }
        }

        return ctx.makeImage()
    }

    guard let outImage = finalImage else { return nil }

    // Sample 16x10 Rec.601 luma grid (byteOrder32Little + premultipliedFirst => BGRA in memory)
    var lumaSamples = [Int](repeating: 0, count: LUMA_COLS * LUMA_ROWS)
    for row in 0..<LUMA_ROWS {
        let py = min(height - 1, max(0, Int(((Double(row) + 0.5) / Double(LUMA_ROWS)) * Double(height))))
        for col in 0..<LUMA_COLS {
            let px = min(width - 1, max(0, Int(((Double(col) + 0.5) / Double(LUMA_COLS)) * Double(width))))
            let offset = py * bytesPerRow + px * 4
            let b = Int(pixelBuffer[offset])
            let g = Int(pixelBuffer[offset + 1])
            let r = Int(pixelBuffer[offset + 2])
            let luma = (77 * r + 150 * g + 29 * b) >> 8
            lumaSamples[row * LUMA_COLS + col] = luma
        }
    }

    let jpegData = NSMutableData()
    guard let dest = CGImageDestinationCreateWithData(jpegData as CFMutableData, "public.jpeg" as CFString, 1, nil) else {
        return nil
    }
    let options: [CFString: Any] = [kCGImageDestinationLossyCompressionQuality: jpegQuality]
    CGImageDestinationAddImage(dest, outImage, options as CFDictionary)
    guard CGImageDestinationFinalize(dest) else { return nil }

    return ProcessedFrame(
        width: width,
        height: height,
        jpegBase64: (jpegData as Data).base64EncodedString(),
        lumaSamples: lumaSamples,
        maskedFrameRects: maskedMetadata
    )
}

func computeChangedTiles(previousLuma: [Int]?, currentLuma: [Int], threshold: Int = 8) -> [Int] {
    guard let prev = previousLuma, prev.count == currentLuma.count else {
        return Array(0..<(TILE_COLS * TILE_ROWS))
    }
    var changedSet = Set<Int>()
    for row in 0..<LUMA_ROWS {
        let tileRow = min(TILE_ROWS - 1, (row * TILE_ROWS) / LUMA_ROWS)
        for col in 0..<LUMA_COLS {
            let idx = row * LUMA_COLS + col
            if abs(currentLuma[idx] - prev[idx]) >= threshold {
                let tileCol = min(TILE_COLS - 1, (col * TILE_COLS) / LUMA_COLS)
                changedSet.insert(tileRow * TILE_COLS + tileCol)
            }
        }
    }
    return changedSet.sorted()
}

// MARK: - Keyboard Layout Translation (UCKeyTranslate), Passive CGEventTap & Action Executor

private let STATIC_MAC_KEYCODES: [String: CGKeyCode] = [
    "enter": 36,
    "return": 36,
    "tab": 48,
    "space": 49,
    "backspace": 51,
    "delete": 117,
    "forwarddelete": 117,
    "escape": 53,
    "esc": 53,
    "meta": 55,
    "shift": 56,
    "capslock": 57,
    "alt": 58,
    "ctrl": 59,
    "fn": 63,
    "volumeup": 72,
    "volumedown": 73,
    "mute": 74,
    "f1": 122,
    "f2": 120,
    "f3": 99,
    "f4": 118,
    "f5": 96,
    "f6": 97,
    "f7": 98,
    "f8": 100,
    "f9": 101,
    "f10": 109,
    "f11": 103,
    "f12": 111,
    "home": 115,
    "insert": 114,
    "pageup": 116,
    "end": 119,
    "pagedown": 121,
    "left": 123,
    "right": 124,
    "down": 125,
    "up": 126,
]

private let US_ANSI_CHAR_FALLBACK: [Character: (CGKeyCode, Bool)] = [
    "a": (0, false), "s": (1, false), "d": (2, false), "f": (3, false), "h": (4, false),
    "g": (5, false), "z": (6, false), "x": (7, false), "c": (8, false), "v": (9, false),
    "b": (11, false), "q": (12, false), "w": (13, false), "e": (14, false), "r": (15, false),
    "y": (16, false), "t": (17, false), "1": (18, false), "2": (19, false), "3": (20, false),
    "4": (21, false), "6": (22, false), "5": (23, false), "=": (24, false), "9": (25, false),
    "7": (26, false), "-": (27, false), "8": (28, false), "0": (29, false), "]": (30, false),
    "o": (31, false), "u": (32, false), "[": (33, false), "i": (34, false), "p": (35, false),
    "l": (37, false), "j": (38, false), "'": (39, false), "k": (40, false), ";": (41, false),
    "\\": (42, false), ",": (43, false), "/": (44, false), "n": (45, false), "m": (46, false),
    ".": (47, false), "`": (50, false), "+": (24, true),
]

private func translateCharacterOnMainThread(
    _ targetChar: Character,
    hasCommandModifier: Bool
) -> (keyCode: CGKeyCode, needsShift: Bool)? {
    let candidates: [TISInputSource] = [
        TISCopyCurrentKeyboardLayoutInputSource()?.takeRetainedValue(),
        TISCopyCurrentASCIICapableKeyboardLayoutInputSource()?.takeRetainedValue(),
    ].compactMap { $0 }

    let kbdType = UInt32(LMGetKbdType())
    let targetStr = String(targetChar)
    let targetLower = targetStr.lowercased()
    let cmdBits: UInt32 = hasCommandModifier ? UInt32((cmdKey >> 8) & 0xFF) : 0

    for sourceRef in candidates {
        guard let rawLayoutPtr = TISGetInputSourceProperty(sourceRef, kTISPropertyUnicodeKeyLayoutData) else {
            continue
        }
        let layoutData = unsafeBitCast(rawLayoutPtr, to: CFData.self)
        guard let bytePtr = CFDataGetBytePtr(layoutData) else { continue }
        let keyboardLayout = UnsafeRawPointer(bytePtr).assumingMemoryBound(to: UCKeyboardLayout.self)

        let planes: [(UInt32, Bool)] = hasCommandModifier
            ? [(cmdBits, false), (0, false), (UInt32((shiftKey >> 8) & 0xFF), true)]
            : [(0, false), (UInt32((shiftKey >> 8) & 0xFF), true)]

        for (modifierKeyState, shiftPass) in planes {
            for code in UInt16(0)..<UInt16(128) {
                var deadKeyState: UInt32 = 0
                var chars = [UniChar](repeating: 0, count: 4)
                var actualLength: Int = 0
                let status = UCKeyTranslate(
                    keyboardLayout,
                    code,
                    UInt16(kUCKeyActionDisplay),
                    modifierKeyState,
                    kbdType,
                    OptionBits(kUCKeyTranslateNoDeadKeysBit),
                    &deadKeyState,
                    chars.count,
                    &actualLength,
                    &chars
                )
                if status == noErr && actualLength > 0 {
                    let produced = String(utf16CodeUnits: chars, count: actualLength)
                    if produced == targetStr || (!shiftPass && produced.lowercased() == targetLower) {
                        return (CGKeyCode(code), shiftPass)
                    }
                }
            }
        }
    }
    return US_ANSI_CHAR_FALLBACK[targetChar]
}

func translateCharacterViaCurrentLayout(
    _ targetChar: Character,
    hasCommandModifier: Bool = false
) -> (keyCode: CGKeyCode, needsShift: Bool)? {
    if Thread.isMainThread {
        return translateCharacterOnMainThread(targetChar, hasCommandModifier: hasCommandModifier)
    }
    return DispatchQueue.main.sync {
        translateCharacterOnMainThread(targetChar, hasCommandModifier: hasCommandModifier)
    }
}

func resolveMacKey(_ rawKey: String, hasCommandModifier: Bool = false) -> (keyCode: CGKeyCode, needsShift: Bool)? {
    let normalized = rawKey.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
    if let special = STATIC_MAC_KEYCODES[normalized] {
        return (special, false)
    }
    if normalized.count == 1, let ch = normalized.first {
        return translateCharacterViaCurrentLayout(ch, hasCommandModifier: hasCommandModifier)
    }
    return nil
}

func cgEventFlagsForModifiers(_ modifiers: [String], includeImplicitShift: Bool = false) -> CGEventFlags {
    var flags: CGEventFlags = []
    if includeImplicitShift {
        flags.insert(.maskShift)
    }
    for mod in modifiers {
        switch mod.lowercased() {
        case "meta", "cmd", "command":
            flags.insert(.maskCommand)
        case "ctrl", "control":
            flags.insert(.maskControl)
        case "alt", "opt", "option":
            flags.insert(.maskAlternate)
        case "shift":
            flags.insert(.maskShift)
        case "fn":
            flags.insert(.maskSecondaryFn)
        default:
            break
        }
    }
    return flags
}

func modifierFlagForKeyCode(_ keyCode: CGKeyCode) -> CGEventFlags? {
    switch keyCode {
    case 54, 55:
        return .maskCommand
    case 56, 60:
        return .maskShift
    case 57:
        return .maskAlphaShift
    case 58, 61:
        return .maskAlternate
    case 59, 62:
        return .maskControl
    case 63:
        return .maskSecondaryFn
    default:
        return nil
    }
}

func stampSyntheticEvent(_ event: CGEvent) {
    event.setIntegerValueField(.eventSourceUserData, value: SYNTHETIC_EVENT_TAG)
}

final class PassiveInputMonitor: @unchecked Sendable {
    private let lock = NSLock()
    private var tapPort: CFMachPort?
    private var runLoopSource: CFRunLoopSource?
    private var controlStepDepth: Int = 0
    private var takeoverArmed = false
    private var takeoverEmittedForCurrentStep = false
    private var lastSyntheticCursor: CGPoint?
    private var lastEscapeTime: TimeInterval = 0
    private var abortReasonValue: String?
    private var abortGeneration: UInt64 = 0

    func generation() -> UInt64 {
        lock.lock()
        defer { lock.unlock() }
        return abortGeneration
    }

    // Called once on the serial executor before any potentially blocking lookup.
    func beginStep(queuedAt generation: UInt64) -> Bool {
        lock.lock()
        defer { lock.unlock() }
        guard generation == abortGeneration else { return false }
        abortReasonValue = nil
        return true
    }

    private func installOnMainLocked() {
        if tapPort != nil { return }
        guard AXIsProcessTrusted() else { return }

        let eventMask: CGEventMask =
            (1 << CGEventType.keyDown.rawValue) |
            (1 << CGEventType.leftMouseDown.rawValue) |
            (1 << CGEventType.rightMouseDown.rawValue) |
            (1 << CGEventType.otherMouseDown.rawValue) |
            (1 << CGEventType.mouseMoved.rawValue) |
            (1 << CGEventType.leftMouseDragged.rawValue) |
            (1 << CGEventType.rightMouseDragged.rawValue) |
            (1 << CGEventType.scrollWheel.rawValue)

        let selfPtr = Unmanaged.passUnretained(self).toOpaque()
        guard let tap = CGEvent.tapCreate(
            tap: .cgSessionEventTap,
            place: .headInsertEventTap,
            options: .listenOnly,
            eventsOfInterest: eventMask,
            callback: { _, type, event, userInfo in
                guard let userInfo = userInfo else {
                    return Unmanaged.passUnretained(event)
                }
                let monitor = Unmanaged<PassiveInputMonitor>.fromOpaque(userInfo).takeUnretainedValue()
                monitor.handleTappedEvent(type: type, event: event)
                return Unmanaged.passUnretained(event)
            },
            userInfo: selfPtr
        ) else {
            return
        }

        let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
        self.tapPort = tap
        self.runLoopSource = source
        if let source = source {
            CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
            CGEvent.tapEnable(tap: tap, enable: true)
        }
    }

    func installIfTrusted() {
        let alreadyInstalled: Bool = {
            lock.lock()
            defer { lock.unlock() }
            return tapPort != nil
        }()
        if alreadyInstalled { return }
        let block = {
            self.lock.lock()
            defer { self.lock.unlock() }
            self.installOnMainLocked()
        }
        if Thread.isMainThread {
            block()
        } else {
            DispatchQueue.main.sync(execute: block)
        }
    }

    func teardown() {
        let cleanup = {
            self.lock.lock()
            let port = self.tapPort
            let source = self.runLoopSource
            self.tapPort = nil
            self.runLoopSource = nil
            self.lock.unlock()

            if let port = port {
                CGEvent.tapEnable(tap: port, enable: false)
            }
            if let source = source {
                CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes)
            }
            if let port = port {
                CFMachPortInvalidate(port)
            }
        }
        if Thread.isMainThread {
            cleanup()
        } else {
            DispatchQueue.main.async(execute: cleanup)
        }
    }

    func setTakeoverArmed(_ armed: Bool) {
        if armed {
            installIfTrusted()
        }
        let liveCursor = armed ? CGEvent(source: nil)?.location : nil
        lock.lock()
        takeoverArmed = armed
        if armed {
            takeoverEmittedForCurrentStep = false
            if let loc = liveCursor {
                lastSyntheticCursor = loc
            }
        }
        lock.unlock()
    }

    func beginControlStep() {
        installIfTrusted()
        let liveCursor = CGEvent(source: nil)?.location
        lock.lock()
        controlStepDepth += 1
        takeoverEmittedForCurrentStep = false
        if let loc = liveCursor {
            lastSyntheticCursor = loc
        }
        lock.unlock()
    }

    func endControlStep() {
        lock.lock()
        controlStepDepth = max(0, controlStepDepth - 1)
        if controlStepDepth == 0 {
            takeoverEmittedForCurrentStep = false
        }
        lock.unlock()
    }

    func recordSyntheticCursor(_ point: CGPoint) {
        lock.lock()
        lastSyntheticCursor = point
        lock.unlock()
    }

    func requestAbort(reason: String) {
        lock.lock()
        abortGeneration &+= 1
        abortReasonValue = reason
        lock.unlock()
    }

    func currentAbortReason() -> String? {
        lock.lock()
        defer { lock.unlock() }
        return abortReasonValue
    }

    private func handleTappedEvent(type: CGEventType, event: CGEvent) {
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            lock.lock()
            let port = tapPort
            lock.unlock()
            if let port = port {
                CGEvent.tapEnable(tap: port, enable: true)
            }
            return
        }

        // Ignore OpenWhispr's own synthetic CGEvents
        if event.getIntegerValueField(.eventSourceUserData) == SYNTHETIC_EVENT_TAG {
            return
        }

        if type == .keyDown {
            let keyCode = CGKeyCode(event.getIntegerValueField(.keyboardEventKeycode))
            let isRepeat = event.getIntegerValueField(.keyboardEventAutorepeat) != 0
            let hasDisqualifyingMods = !event.flags.intersection([.maskCommand, .maskAlternate, .maskControl]).isEmpty
            if keyCode == ESCAPE_KEY_CODE && !isRepeat && !hasDisqualifyingMods {
                let nowTs = ProcessInfo.processInfo.systemUptime
                lock.lock()
                let delta = nowTs - lastEscapeTime
                if delta < 0.05 && lastEscapeTime > 0 {
                    lock.unlock()
                    return
                }
                let isDouble = delta >= 0.05 && delta <= 1.0
                lastEscapeTime = nowTs
                if isDouble {
                    abortGeneration &+= 1
                    abortReasonValue = "emergency_stopped"
                }
                lock.unlock()
                writeJsonLine(["type": "user_event", "kind": "escape_down"])
                if isDouble { return }
            }
        }

        var takeoverDetail: String?
        lock.lock()
        let active = (controlStepDepth > 0 || takeoverArmed) && !takeoverEmittedForCurrentStep
        let synCursor = lastSyntheticCursor
        if active {
            switch type {
            case .keyDown:
                takeoverDetail = "key_down"
            case .leftMouseDown, .rightMouseDown, .otherMouseDown:
                takeoverDetail = "mouse_button"
            case .scrollWheel:
                takeoverDetail = "scroll"
            case .mouseMoved, .leftMouseDragged, .rightMouseDragged:
                if let syn = synCursor {
                    let loc = event.location
                    if hypot(loc.x - syn.x, loc.y - syn.y) >= TAKEOVER_MOVE_THRESHOLD_PT {
                        takeoverDetail = "mouse_move"
                    }
                }
            default:
                break
            }
            if takeoverDetail != nil {
                takeoverEmittedForCurrentStep = true
                if controlStepDepth == 0 {
                    takeoverArmed = false
                }
                abortGeneration &+= 1
                abortReasonValue = "human_takeover"
            }
        }
        lock.unlock()

        if let detail = takeoverDetail {
            writeJsonLine([
                "type": "user_event",
                "kind": "human_takeover",
                "detail": detail,
            ])
        }
    }
}

final class MacActionExecutor: @unchecked Sendable {
    private let monitor: PassiveInputMonitor
    private let stateLock = NSLock()
    private var heldKeys = Set<CGKeyCode>()
    private var activeDragRelease: (() -> Void)?

    init(monitor: PassiveInputMonitor) {
        self.monitor = monitor
    }

    func releaseHeldInput() {
        stateLock.lock()
        let dragRelease = activeDragRelease
        activeDragRelease = nil
        let keysToRelease = Array(heldKeys)
        heldKeys.removeAll()
        stateLock.unlock()

        dragRelease?()
        if let src = CGEventSource(stateID: .hidSystemState) {
            for code in keysToRelease {
                if let upEv = CGEvent(keyboardEventSource: src, virtualKey: code, keyDown: false) {
                    if modifierFlagForKeyCode(code) != nil {
                        upEv.type = .flagsChanged
                        upEv.flags = []
                    }
                    stampSyntheticEvent(upEv)
                    upEv.post(tap: .cghidEventTap)
                }
            }
        }
    }

    private func mapFramePointToScreen(
        x: Double,
        y: Double,
        frameWidth: Int,
        frameHeight: Int,
        displayOrigin: CGPoint,
        displaySizePt: CGSize
    ) -> CGPoint {
        let fw = max(1.0, Double(frameWidth))
        let fh = max(1.0, Double(frameHeight))
        let sx = Double(displayOrigin.x) + (x / fw) * Double(displaySizePt.width)
        let sy = Double(displayOrigin.y) + (y / fh) * Double(displaySizePt.height)
        return CGPoint(x: sx, y: sy)
    }

    private func resolveTargetScreenPoint(
        dict: [String: Any],
        resolvedInfo: [String: Any]?,
        liveRects: [Int: CGRect],
        frameWidth: Int,
        frameHeight: Int,
        displayOrigin: CGPoint,
        displaySizePt: CGSize
    ) -> CGPoint? {
        if let elId = dict["elementId"] as? Int {
            if let liveRc = liveRects[elId] {
                return CGPoint(x: liveRc.midX, y: liveRc.midY)
            }
            if let sb = resolvedInfo?["screenBounds"] as? [String: Any],
               let x = sb["x"] as? Double ?? (sb["x"] as? Int).map(Double.init),
               let y = sb["y"] as? Double ?? (sb["y"] as? Int).map(Double.init),
               let w = sb["width"] as? Double ?? (sb["width"] as? Int).map(Double.init),
               let h = sb["height"] as? Double ?? (sb["height"] as? Int).map(Double.init) {
                return CGPoint(x: x + w / 2.0, y: y + h / 2.0)
            }
            if let fb = resolvedInfo?["bounds"] as? [String: Any],
               let x = fb["x"] as? Double ?? (fb["x"] as? Int).map(Double.init),
               let y = fb["y"] as? Double ?? (fb["y"] as? Int).map(Double.init),
               let w = fb["width"] as? Double ?? (fb["width"] as? Int).map(Double.init),
               let h = fb["height"] as? Double ?? (fb["height"] as? Int).map(Double.init) {
                return mapFramePointToScreen(
                    x: x + w / 2.0,
                    y: y + h / 2.0,
                    frameWidth: frameWidth,
                    frameHeight: frameHeight,
                    displayOrigin: displayOrigin,
                    displaySizePt: displaySizePt
                )
            }
            return nil
        }

        let xVal = dict["x"] as? Double ?? (dict["x"] as? Int).map(Double.init)
        let yVal = dict["y"] as? Double ?? (dict["y"] as? Int).map(Double.init)
        if let x = xVal, let y = yVal {
            return mapFramePointToScreen(
                x: x,
                y: y,
                frameWidth: frameWidth,
                frameHeight: frameHeight,
                displayOrigin: displayOrigin,
                displaySizePt: displaySizePt
            )
        }
        return nil
    }

    private func verifyLiveElementIdentity(axEl: AXUIElement, expected: [String: Any]?) -> Bool {
        guard let expected = expected else { return true }
        if let identifier = expected["nativeId"] as? String, !identifier.isEmpty,
           axString(axEl, kAXIdentifierAttribute as String) != identifier { return false }
        if let placeholder = expected["placeholder"] as? String, !placeholder.isEmpty,
           axString(axEl, kAXPlaceholderValueAttribute as String) != placeholder { return false }
        if let expRole = expected["role"] as? String, !expRole.isEmpty {
            let liveRole = axString(axEl, kAXRoleAttribute as String) ?? ""
            if liveRole != expRole {
                return false
            }
        }
        if let expName = expected["name"] as? String, !expName.isEmpty {
            let liveRole = axString(axEl, kAXRoleAttribute as String) ?? ""
            let liveTitle = axString(axEl, kAXTitleAttribute as String) ?? ""
            let liveDesc = axString(axEl, kAXDescriptionAttribute as String) ?? ""
            var livePrimary = !liveTitle.isEmpty ? liveTitle : liveDesc
            if livePrimary.isEmpty && CHILD_LABEL_FALLBACK_ROLES.contains(liveRole) {
                livePrimary = axFallbackChildText(axEl)
            }
            if livePrimary != expName {
                return false
            }
        }
        return true
    }

    func activateForControl(activate: () -> Void, isActive: () -> Bool) -> Bool {
        guard monitor.currentAbortReason() == nil else { return false }
        activate()
        for _ in 0..<8 {
            guard monitor.currentAbortReason() == nil else { return false }
            if isActive() { return monitor.currentAbortReason() == nil }
            usleep(20_000)
        }
        return false
    }

    private func ensureTargetAppActiveForControl(
        targetPid: pid_t?,
        excludedPids: Set<pid_t>
    ) -> pid_t? {
        let currentFront = queryRawLiveFrontmostApplication(excludedPids: excludedPids)
        var desiredApp: NSRunningApplication?
        if let pid = targetPid,
           pid > 0,
           !excludedPids.contains(pid),
           let candidate = NSRunningApplication(processIdentifier: pid),
           !candidate.isTerminated,
           !isOwnOpenWhisprApp(candidate, excludedPids: excludedPids) {
            desiredApp = candidate
        } else if let front = currentFront, !isOwnOpenWhisprApp(front, excludedPids: excludedPids) {
            return front.processIdentifier
        } else {
            desiredApp = resolveActiveTargetApplication(explicitTarget: nil, excludedPids: excludedPids)
        }

        guard let app = desiredApp else {
            return currentFront?.processIdentifier
        }
        let desiredPid = app.processIdentifier
        if currentFront?.processIdentifier == desiredPid {
            return desiredPid
        }
        if currentFront.map({ isOwnOpenWhisprApp($0, excludedPids: excludedPids) }) ?? true {
            let activated = activateForControl(
                activate: { _ = app.activate(options: [.activateIgnoringOtherApps]) },
                isActive: { queryRawLiveFrontmostApplication(excludedPids: excludedPids)?.processIdentifier == desiredPid }
            )
            return activated ? desiredPid : nil
        }
        return currentFront?.processIdentifier
    }

    static func permitsOffscreenStep(mode: String, step: [String: Any]) -> Bool {
        guard mode == "background", let id = step["elementId"] as? Int, id > 0 else { return false }
        switch step["type"] as? String {
        case "click":
            return (step["button"] as? String ?? "left") == "left" && step["modifiers"] == nil
        case "type":
            return step["submit"] as? Bool != true
        default:
            return false
        }
    }

    // An intervening stream frame must never promote an AX-only command to
    // normal coordinate or keyboard dispatch, even if element numbers agree.
    static func matchesOffscreenSnapshot(_ requested: String?, scope: String?, counter: Int) -> Bool {
        if scope == nil { return requested == nil }
        return requested == "e\(counter)"
    }

    func execute(
        envelope: [String: Any],
        offscreenWindow: AXUIElement?,
        targetPid: pid_t?,
        excludedPids: Set<pid_t> = [],
        liveAxElements: [Int: AXUIElement],
        liveScreenRects: [Int: CGRect],
        displayOrigin: CGPoint,
        displaySizePt: CGSize
    ) -> [String: Any] {
        guard AXIsProcessTrusted() else {
            return ["ok": false, "reason": "accessibility_permission_required"]
        }
        guard let step = envelope["step"] as? [String: Any],
              let stepType = step["type"] as? String else {
            return ["ok": false, "reason": "invalid_step"]
        }

        let mode = (envelope["mode"] as? String) ?? "control"
        let frameWidth = (envelope["frameWidth"] as? Int) ?? 1280
        let frameHeight = (envelope["frameHeight"] as? Int) ?? 800
        let resolvedEl = envelope["resolvedElement"] as? [String: Any]
        let resolvedFrom = envelope["resolvedFrom"] as? [String: Any]
        let resolvedTo = envelope["resolvedTo"] as? [String: Any]

        let offscreen = offscreenWindow != nil
        if let window = offscreenWindow {
            var owner: pid_t = 0
            guard Self.permitsOffscreenStep(mode: mode, step: step),
                  let pid = targetPid, let id = step["elementId"] as? Int,
                  let el = liveAxElements[id], resolvedEl != nil,
                  !IsSecureEventInputEnabled() else {
                return ["ok": false, "reason": "scoped_app_no_visible_windows"]
            }
            guard AXUIElementGetPid(el, &owner) == .success, owner == pid else {
                return ["ok": false, "reason": "element_identity_changed"]
            }
            let windows = accessibilityWindows(AXUIElementCreateApplication(pid))
            guard windows.count == 1, CFEqual(windows[0], window) else {
                return ["ok": false, "reason": "scoped_app_ambiguous"]
            }
        }

        if let elId = step["elementId"] as? Int {
            guard let liveEl = liveAxElements[elId],
                  verifyLiveElementIdentity(axEl: liveEl, expected: resolvedEl) else {
                return ["ok": false, "reason": "element_identity_changed"]
            }
        }
        if stepType == "drag" {
            for (key, expected) in [("from", resolvedFrom), ("to", resolvedTo)] {
                if let point = step[key] as? [String: Any], let id = point["elementId"] as? Int {
                    guard let live = liveAxElements[id], verifyLiveElementIdentity(axEl: live, expected: expected) else {
                        return ["ok": false, "reason": "element_identity_changed"]
                    }
                }
            }
        }

        if mode == "background" {
            let resolvedBgPid =
                targetPid ??
                resolveActiveTargetApplication(explicitTarget: nil, excludedPids: excludedPids)?.processIdentifier
            return executeBackground(
                step: step,
                offscreen: offscreen,
                stepType: stepType,
                targetPid: resolvedBgPid,
                liveAxElements: liveAxElements,
                liveScreenRects: liveScreenRects,
                resolvedEl: resolvedEl,
                frameWidth: frameWidth,
                frameHeight: frameHeight,
                displayOrigin: displayOrigin,
                displaySizePt: displaySizePt
            )
        }

        return executeControl(
            step: step,
            stepType: stepType,
            targetPid: targetPid,
            excludedPids: excludedPids,
            liveAxElements: liveAxElements,
            liveScreenRects: liveScreenRects,
            resolvedEl: resolvedEl,
            resolvedFrom: resolvedFrom,
            resolvedTo: resolvedTo,
            frameWidth: frameWidth,
            frameHeight: frameHeight,
            displayOrigin: displayOrigin,
            displaySizePt: displaySizePt
        )
    }

    private func lookupBackgroundElement(
        step: [String: Any],
        targetPid: pid_t,
        liveAxElements: [Int: AXUIElement],
        screenPoint: CGPoint?
    ) -> AXUIElement? {
        if let elId = step["elementId"] as? Int, let cached = liveAxElements[elId] {
            return cached
        }
        if let pt = screenPoint {
            var hitRef: AXUIElement?
            let sys = AXUIElementCreateSystemWide()
            if AXUIElementCopyElementAtPosition(sys, Float(pt.x), Float(pt.y), &hitRef) == .success,
               let hit = hitRef {
                var hitPid: pid_t = 0
                AXUIElementGetPid(hit, &hitPid)
                if hitPid == targetPid {
                    return hit
                }
            }
        }
        return nil
    }

    private func executeBackground(
        step: [String: Any],
        offscreen: Bool,
        stepType: String,
        targetPid: pid_t?,
        liveAxElements: [Int: AXUIElement],
        liveScreenRects: [Int: CGRect],
        resolvedEl: [String: Any]?,
        frameWidth: Int,
        frameHeight: Int,
        displayOrigin: CGPoint,
        displaySizePt: CGSize
    ) -> [String: Any] {
        guard let pid = targetPid, pid > 0 else {
            return ["ok": false, "reason": "target_process_unavailable"]
        }

        switch stepType {
        case "drag":
            return ["ok": false, "reason": "drag_requires_control_mode"]

        case "click", "doubleClick":
            let button = (step["button"] as? String) ?? "left"
            let pt = resolveTargetScreenPoint(
                dict: step,
                resolvedInfo: resolvedEl,
                liveRects: liveScreenRects,
                frameWidth: frameWidth,
                frameHeight: frameHeight,
                displayOrigin: displayOrigin,
                displaySizePt: displaySizePt
            )
            if let axEl = lookupBackgroundElement(step: step, targetPid: pid, liveAxElements: liveAxElements, screenPoint: pt) {
                let actionName = (button == "right") ? (kAXShowMenuAction as String) : (kAXPressAction as String)
                if let abort = monitor.currentAbortReason() { return ["ok": false, "reason": abort] }
                let err = AXUIElementPerformAction(axEl, actionName as CFString)
                if err == .success {
                    if stepType == "doubleClick" {
                        if let abort = monitor.currentAbortReason() { return ["ok": false, "reason": abort] }
                        _ = AXUIElementPerformAction(axEl, actionName as CFString)
                    }
                    return ["ok": true, "mechanism": "ax_action"]
                }
                // Focus alone cannot confirm a button press. An offscreen action
                // must never fall through to a synthetic click by position.
                if offscreen || axString(axEl, kAXRoleAttribute as String) == "AXButton" {
                    return ["ok": false, "reason": "ax_action_failed"]
                }
                if let abort = monitor.currentAbortReason() { return ["ok": false, "reason": abort] }
                if AXUIElementSetAttributeValue(axEl, kAXFocusedAttribute as CFString, kCFBooleanTrue) == .success {
                    return ["ok": true, "mechanism": "ax_focus"]
                }
            }

            guard !offscreen, let targetPt = pt, let src = CGEventSource(stateID: .hidSystemState) else {
                return ["ok": false, "reason": "target_point_unresolved"]
            }
            let downType: CGEventType = (button == "right") ? .rightMouseDown : (button == "middle" ? .otherMouseDown : .leftMouseDown)
            let upType: CGEventType = (button == "right") ? .rightMouseUp : (button == "middle" ? .otherMouseUp : .leftMouseUp)
            let mouseBtn: CGMouseButton = (button == "right") ? .right : (button == "middle" ? .center : .left)
            let mods = (step["modifiers"] as? [String]) ?? []
            let flags = cgEventFlagsForModifiers(mods)

            let clicks = (stepType == "doubleClick") ? 2 : 1
            for clickIdx in 1...clicks {
                guard let down = CGEvent(mouseEventSource: src, mouseType: downType, mouseCursorPosition: targetPt, mouseButton: mouseBtn),
                      let up = CGEvent(mouseEventSource: src, mouseType: upType, mouseCursorPosition: targetPt, mouseButton: mouseBtn) else {
                    return ["ok": false, "reason": "cgevent_create_failed"]
                }
                down.setIntegerValueField(.mouseEventClickState, value: Int64(clickIdx))
                up.setIntegerValueField(.mouseEventClickState, value: Int64(clickIdx))
                if !flags.isEmpty {
                    down.flags = flags
                    up.flags = flags
                }
                stampSyntheticEvent(down)
                stampSyntheticEvent(up)
                if let abort = monitor.currentAbortReason() { return ["ok": false, "reason": abort] }
                down.postToPid(pid)
                up.postToPid(pid)
            }
            return ["ok": true, "mechanism": "post_to_pid"]

        case "type":
            if IsSecureEventInputEnabled() {
                return ["ok": false, "held": true, "reason": "secure_input"]
            }
            guard let text = step["text"] as? String, !text.isEmpty else {
                return ["ok": false, "reason": "empty_text"]
            }
            let submit = (step["submit"] as? Bool) ?? false
            let appEl = AXUIElementCreateApplication(pid)

            var targetEl: AXUIElement?
            if let elId = step["elementId"] as? Int {
                targetEl = liveAxElements[elId]
            }
            if targetEl == nil {
                var fRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(appEl, kAXFocusedUIElementAttribute as CFString, &fRef) == .success,
                   let fVal = fRef,
                   CFGetTypeID(fVal) == AXUIElementGetTypeID() {
                    targetEl = (fVal as! AXUIElement)
                }
            }

            if let axEl = targetEl {
                let role = axString(axEl, kAXRoleAttribute as String) ?? ""
                let subrole = axString(axEl, kAXSubroleAttribute as String)
                let roleDesc = axString(axEl, kAXRoleDescriptionAttribute as String)
                if isPasswordAxElement(role: role, subrole: subrole, roleDesc: roleDesc) {
                    return ["ok": false, "reason": "password_field_blocked"]
                }

                func ownsFocus() -> Bool {
                    var focused: CFTypeRef?
                    return AXUIElementCopyAttributeValue(appEl, kAXFocusedUIElementAttribute as CFString, &focused) == .success
                        && focused.map { CFEqual($0, axEl) } == true
                }

                if let abort = monitor.currentAbortReason() { return ["ok": false, "reason": abort] }
                if !ownsFocus() {
                    if let abort = monitor.currentAbortReason() { return ["ok": false, "reason": abort] }
                    _ = AXUIElementSetAttributeValue(axEl, kAXFocusedAttribute as CFString, kCFBooleanTrue)
                }
                return insertBackgroundText(
                    submit: submit,
                    ownsFocus: ownsFocus,
                    insertSelection: {
                        AXUIElementSetAttributeValue(axEl, kAXSelectedTextAttribute as CFString, text as CFTypeRef) == .success
                    },
                    typeText: {
                        if offscreen { return (false, false) }
                        return self.postUnicodeTextToPid(pid: pid, text: text, ownsFocus: ownsFocus)
                    },
                    pressReturn: { self.postKeyToPid(pid: pid, keyCode: 36, flags: []) }
                )
            }
            return ["ok": false, "reason": "insertion_requires_control"]

        case "key":
            if IsSecureEventInputEnabled() {
                return ["ok": false, "held": true, "reason": "secure_input"]
            }
            let mods = (step["modifiers"] as? [String]) ?? []
            let hasCmd = mods.contains { ["meta", "cmd", "command"].contains($0.lowercased()) }
            guard let keyName = step["key"] as? String,
                  let mapped = resolveMacKey(keyName, hasCommandModifier: hasCmd) else {
                return ["ok": false, "reason": "unsupported_key"]
            }
            let phase = (step["phase"] as? String) ?? "tap"
            let flags = cgEventFlagsForModifiers(mods, includeImplicitShift: mapped.needsShift)
            guard postKeyToPid(pid: pid, keyCode: mapped.keyCode, flags: flags, phase: phase) else {
                return ["ok": false, "reason": "key_post_failed"]
            }
            return ["ok": true, "mechanism": "post_to_pid"]

        case "scroll":
            let deltaX = (step["deltaX"] as? Int) ?? 0
            let deltaY = (step["deltaY"] as? Int) ?? 0
            guard let src = CGEventSource(stateID: .hidSystemState),
                  let ev = CGEvent(
                      scrollWheelEvent2Source: src,
                      units: .pixel,
                      wheelCount: 2,
                      wheel1: Int32(-deltaY),
                      wheel2: Int32(-deltaX),
                      wheel3: 0
                  ) else {
                return ["ok": false, "reason": "scroll_create_failed"]
            }
            stampSyntheticEvent(ev)
            if let abort = monitor.currentAbortReason() { return ["ok": false, "reason": abort] }
            ev.postToPid(pid)
            return ["ok": true, "mechanism": "post_to_pid"]

        default:
            return ["ok": false, "reason": "unsupported_step_type"]
        }
    }

    func insertBackgroundText(
        submit: Bool,
        ownsFocus: () -> Bool,
        insertSelection: () -> Bool,
        typeText: () -> (complete: Bool, inserted: Bool),
        pressReturn: () -> Bool
    ) -> [String: Any] {
        guard ownsFocus() else { return ["ok": false, "reason": "insertion_requires_control"] }
        if let abort = monitor.currentAbortReason() { return ["ok": false, "reason": abort] }
        let selected = insertSelection()
        if !selected {
            // AXValue replaces the entire draft. Only type into the verified focused field.
            if let abort = monitor.currentAbortReason() { return ["ok": false, "reason": abort] }
            let result = typeText()
            guard result.complete else {
                return ["ok": false, "textInserted": result.inserted,
                        "reason": monitor.currentAbortReason() ?? "unicode_post_failed"]
            }
        }
        if submit {
            let focused = ownsFocus()
            if monitor.currentAbortReason() != nil {
                return ["ok": false, "textInserted": true, "reason": "text_inserted_aborted"]
            }
            guard focused, !IsSecureEventInputEnabled(), pressReturn() else {
                return ["ok": false, "textInserted": true, "reason": "text_inserted_submit_failed"]
            }
        }
        return ["ok": true, "mechanism": selected ? "ax_selected_text" : "post_to_pid_unicode"]
    }

    private func postKeyToPid(pid: pid_t, keyCode: CGKeyCode, flags: CGEventFlags, phase: String = "tap") -> Bool {
        guard let src = CGEventSource(stateID: .hidSystemState) else { return false }
        let modFlag = modifierFlagForKeyCode(keyCode)
        if phase == "down" || phase == "tap" {
            guard let down = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: true) else {
                return false
            }
            if let modFlag = modFlag {
                down.type = .flagsChanged
                down.flags = flags.union(modFlag)
            } else {
                down.flags = flags
            }
            stampSyntheticEvent(down)
            guard monitor.currentAbortReason() == nil else { return false }
            down.postToPid(pid)
        }
        if phase == "up" || phase == "tap" {
            guard let up = CGEvent(keyboardEventSource: src, virtualKey: keyCode, keyDown: false) else {
                return false
            }
            if let modFlag = modFlag {
                up.type = .flagsChanged
                up.flags = flags.subtracting(modFlag)
            } else {
                up.flags = flags
            }
            stampSyntheticEvent(up)
            up.postToPid(pid)
        }
        return true
    }

    private static func chunkUtf16OnCharacterBoundaries(_ text: String, maxUnits: Int = 20) -> [[UniChar]] {
        var chunks: [[UniChar]] = []
        var current: [UniChar] = []
        for ch in text {
            let chUnits = Array(String(ch).utf16)
            if !current.isEmpty && current.count + chUnits.count > maxUnits {
                chunks.append(current)
                current = []
            }
            current.append(contentsOf: chUnits)
        }
        if !current.isEmpty {
            chunks.append(current)
        }
        return chunks
    }

    private func postUnicodeTextToPid(
        pid: pid_t, text: String, ownsFocus: () -> Bool
    ) -> (complete: Bool, inserted: Bool) {
        guard let src = CGEventSource(stateID: .hidSystemState) else { return (false, false) }
        var inserted = false
        for var slice in Self.chunkUtf16OnCharacterBoundaries(text) {
            guard let down = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true),
                  let up = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false) else {
                return (false, inserted)
            }
            down.flags = []
            up.flags = []
            down.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: &slice)
            up.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: &slice)
            stampSyntheticEvent(down)
            stampSyntheticEvent(up)
            guard ownsFocus(), !IsSecureEventInputEnabled(), monitor.currentAbortReason() == nil else {
                return (false, inserted)
            }
            down.postToPid(pid)
            up.postToPid(pid)
            inserted = true
        }
        return (true, inserted)
    }

    private func executeControl(
        step: [String: Any],
        stepType: String,
        targetPid: pid_t?,
        excludedPids: Set<pid_t>,
        liveAxElements: [Int: AXUIElement],
        liveScreenRects: [Int: CGRect],
        resolvedEl: [String: Any]?,
        resolvedFrom: [String: Any]?,
        resolvedTo: [String: Any]?,
        frameWidth: Int,
        frameHeight: Int,
        displayOrigin: CGPoint,
        displaySizePt: CGSize
    ) -> [String: Any] {
        monitor.beginControlStep()
        defer { monitor.endControlStep() }

        let activeFgPid = ensureTargetAppActiveForControl(
            targetPid: targetPid,
            excludedPids: excludedPids
        )
        if let abort = monitor.currentAbortReason() { return ["ok": false, "reason": abort] }
        if let pid = targetPid, activeFgPid != pid {
            return ["ok": false, "reason": "scoped_app_not_frontmost"]
        }

        guard let src = CGEventSource(stateID: .hidSystemState) else {
            return ["ok": false, "reason": "event_source_unavailable"]
        }

        switch stepType {
        case "click", "doubleClick":
            guard let pt = resolveTargetScreenPoint(
                dict: step,
                resolvedInfo: resolvedEl,
                liveRects: liveScreenRects,
                frameWidth: frameWidth,
                frameHeight: frameHeight,
                displayOrigin: displayOrigin,
                displaySizePt: displaySizePt
            ) else {
                return ["ok": false, "reason": "target_point_unresolved"]
            }

            let button = (step["button"] as? String) ?? "left"
            let downType: CGEventType = (button == "right") ? .rightMouseDown : (button == "middle" ? .otherMouseDown : .leftMouseDown)
            let upType: CGEventType = (button == "right") ? .rightMouseUp : (button == "middle" ? .otherMouseUp : .leftMouseUp)
            let mouseBtn: CGMouseButton = (button == "right") ? .right : (button == "middle" ? .center : .left)
            let mods = (step["modifiers"] as? [String]) ?? []
            let flags = cgEventFlagsForModifiers(mods)

            monitor.recordSyntheticCursor(pt)
            if let move = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: pt, mouseButton: .left) {
                stampSyntheticEvent(move)
                if let abort = monitor.currentAbortReason() { return ["ok": false, "reason": abort] }
                move.post(tap: .cghidEventTap)
            }
            usleep(6_000)

            if let abort = monitor.currentAbortReason() {
                return ["ok": false, "reason": abort]
            }

            let clicks = (stepType == "doubleClick") ? 2 : 1
            for clickIdx in 1...clicks {
                guard let down = CGEvent(mouseEventSource: src, mouseType: downType, mouseCursorPosition: pt, mouseButton: mouseBtn),
                      let up = CGEvent(mouseEventSource: src, mouseType: upType, mouseCursorPosition: pt, mouseButton: mouseBtn) else {
                    return ["ok": false, "reason": "cgevent_create_failed"]
                }
                down.setIntegerValueField(.mouseEventClickState, value: Int64(clickIdx))
                up.setIntegerValueField(.mouseEventClickState, value: Int64(clickIdx))
                if !flags.isEmpty {
                    down.flags = flags
                    up.flags = flags
                }
                stampSyntheticEvent(down)
                stampSyntheticEvent(up)
                if let abort = monitor.currentAbortReason() { return ["ok": false, "reason": abort] }
                down.post(tap: .cghidEventTap)
                usleep(10_000)
                up.post(tap: .cghidEventTap)
                if clickIdx < clicks {
                    usleep(25_000)
                }
            }
            return ["ok": true, "mechanism": "cgevent_hid"]

        case "drag":
            guard let fromDict = step["from"] as? [String: Any],
                  let toDict = step["to"] as? [String: Any],
                  let fromPt = resolveTargetScreenPoint(
                      dict: fromDict,
                      resolvedInfo: resolvedFrom,
                      liveRects: liveScreenRects,
                      frameWidth: frameWidth,
                      frameHeight: frameHeight,
                      displayOrigin: displayOrigin,
                      displaySizePt: displaySizePt
                  ),
                  let toPt = resolveTargetScreenPoint(
                      dict: toDict,
                      resolvedInfo: resolvedTo,
                      liveRects: liveScreenRects,
                      frameWidth: frameWidth,
                      frameHeight: frameHeight,
                      displayOrigin: displayOrigin,
                      displaySizePt: displaySizePt
                  ) else {
                return ["ok": false, "reason": "drag_endpoints_unresolved"]
            }

            let button = (step["button"] as? String) ?? "left"
            let downType: CGEventType = (button == "right") ? .rightMouseDown : (button == "middle" ? .otherMouseDown : .leftMouseDown)
            let dragType: CGEventType = (button == "right") ? .rightMouseDragged : (button == "middle" ? .otherMouseDragged : .leftMouseDragged)
            let upType: CGEventType = (button == "right") ? .rightMouseUp : (button == "middle" ? .otherMouseUp : .leftMouseUp)
            let mouseBtn: CGMouseButton = (button == "right") ? .right : (button == "middle" ? .center : .left)

            monitor.recordSyntheticCursor(fromPt)
            if let move = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: fromPt, mouseButton: .left) {
                stampSyntheticEvent(move)
                if let abort = monitor.currentAbortReason() { return ["ok": false, "reason": abort] }
                move.post(tap: .cghidEventTap)
            }
            usleep(10_000)

            if let abort = monitor.currentAbortReason() {
                return ["ok": false, "reason": abort]
            }

            guard let down = CGEvent(mouseEventSource: src, mouseType: downType, mouseCursorPosition: fromPt, mouseButton: mouseBtn) else {
                return ["ok": false, "reason": "cgevent_create_failed"]
            }
            stampSyntheticEvent(down)
            if let abort = monitor.currentAbortReason() { return ["ok": false, "reason": abort] }
            down.post(tap: .cghidEventTap)

            var currentPos = fromPt
            var released = false
            let releaseButton = {
                if released { return }
                released = true
                if let upSrc = CGEventSource(stateID: .hidSystemState),
                   let up = CGEvent(mouseEventSource: upSrc, mouseType: upType, mouseCursorPosition: currentPos, mouseButton: mouseBtn) {
                    stampSyntheticEvent(up)
                    up.post(tap: .cghidEventTap)
                }
            }

            stateLock.lock()
            activeDragRelease = releaseButton
            stateLock.unlock()

            defer {
                stateLock.lock()
                activeDragRelease = nil
                stateLock.unlock()
                releaseButton()
            }

            let segments = 12
            for seg in 1...segments {
                if let abort = monitor.currentAbortReason() {
                    return ["ok": false, "reason": abort]
                }
                let t = CGFloat(seg) / CGFloat(segments)
                currentPos = CGPoint(
                    x: fromPt.x + (toPt.x - fromPt.x) * t,
                    y: fromPt.y + (toPt.y - fromPt.y) * t
                )
                monitor.recordSyntheticCursor(currentPos)
                if let dragEv = CGEvent(mouseEventSource: src, mouseType: dragType, mouseCursorPosition: currentPos, mouseButton: mouseBtn) {
                    stampSyntheticEvent(dragEv)
                    dragEv.post(tap: .cghidEventTap)
                }
                usleep(10_000)
            }

            releaseButton()
            return ["ok": true, "mechanism": "cgevent_hid"]

        case "type":
            if IsSecureEventInputEnabled() {
                return ["ok": false, "held": true, "reason": "secure_input"]
            }
            guard let text = step["text"] as? String, !text.isEmpty else {
                return ["ok": false, "reason": "empty_text"]
            }

            if let elId = step["elementId"] as? Int {
                if let axEl = liveAxElements[elId] {
                    let role = axString(axEl, kAXRoleAttribute as String) ?? ""
                    let subrole = axString(axEl, kAXSubroleAttribute as String)
                    let roleDesc = axString(axEl, kAXRoleDescriptionAttribute as String)
                    if isPasswordAxElement(role: role, subrole: subrole, roleDesc: roleDesc) {
                        return ["ok": false, "reason": "password_field_blocked"]
                    }
                    if let abort = monitor.currentAbortReason() { return ["ok": false, "reason": abort] }
                    _ = AXUIElementSetAttributeValue(axEl, kAXFocusedAttribute as CFString, kCFBooleanTrue)
                }
                if let focusPt = resolveTargetScreenPoint(
                    dict: step,
                    resolvedInfo: resolvedEl,
                    liveRects: liveScreenRects,
                    frameWidth: frameWidth,
                    frameHeight: frameHeight,
                    displayOrigin: displayOrigin,
                    displaySizePt: displaySizePt
                ) {
                    monitor.recordSyntheticCursor(focusPt)
                    if let mv = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: focusPt, mouseButton: .left),
                       let dn = CGEvent(mouseEventSource: src, mouseType: .leftMouseDown, mouseCursorPosition: focusPt, mouseButton: .left),
                       let up = CGEvent(mouseEventSource: src, mouseType: .leftMouseUp, mouseCursorPosition: focusPt, mouseButton: .left) {
                        dn.setIntegerValueField(.mouseEventClickState, value: 1)
                        up.setIntegerValueField(.mouseEventClickState, value: 1)
                        stampSyntheticEvent(mv)
                        stampSyntheticEvent(dn)
                        stampSyntheticEvent(up)
                        if let abort = monitor.currentAbortReason() { return ["ok": false, "reason": abort] }
                        mv.post(tap: .cghidEventTap)
                        dn.post(tap: .cghidEventTap)
                        up.post(tap: .cghidEventTap)
                        usleep(45_000)
                    }
                }
            } else if let fgPid = activeFgPid ?? queryRawLiveFrontmostApplication(excludedPids: excludedPids)?.processIdentifier {
                let appEl = AXUIElementCreateApplication(fgPid)
                var fRef: CFTypeRef?
                if AXUIElementCopyAttributeValue(appEl, kAXFocusedUIElementAttribute as CFString, &fRef) == .success,
                   let fVal = fRef,
                   CFGetTypeID(fVal) == AXUIElementGetTypeID() {
                    let fEl = fVal as! AXUIElement
                    let role = axString(fEl, kAXRoleAttribute as String) ?? ""
                    let subrole = axString(fEl, kAXSubroleAttribute as String)
                    let roleDesc = axString(fEl, kAXRoleDescriptionAttribute as String)
                    if isPasswordAxElement(role: role, subrole: subrole, roleDesc: roleDesc) {
                        return ["ok": false, "reason": "password_field_blocked"]
                    }
                }
            }

            let perCharacter = text.count <= 24
            let chunks = Self.chunkUtf16OnCharacterBoundaries(text, maxUnits: perCharacter ? 1 : 20)
            for (chunkIdx, var slice) in chunks.enumerated() {
                if let abort = monitor.currentAbortReason() {
                    return ["ok": false, "reason": abort]
                }
                if IsSecureEventInputEnabled() {
                    return ["ok": false, "held": true, "reason": "secure_input"]
                }
                guard let down = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: true),
                      let up = CGEvent(keyboardEventSource: src, virtualKey: 0, keyDown: false) else {
                    return ["ok": false, "reason": "cgevent_create_failed"]
                }
                down.flags = []
                up.flags = []
                down.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: &slice)
                up.keyboardSetUnicodeString(stringLength: slice.count, unicodeString: &slice)
                stampSyntheticEvent(down)
                stampSyntheticEvent(up)
                if let abort = monitor.currentAbortReason() { return ["ok": false, "reason": abort] }
                down.post(tap: .cghidEventTap)
                up.post(tap: .cghidEventTap)
                if chunkIdx + 1 < chunks.count {
                    usleep(perCharacter ? 4_000 : 8_000)
                }
            }

            if (step["submit"] as? Bool) == true {
                usleep(35_000)
                if let abort = monitor.currentAbortReason() {
                    return ["ok": false, "reason": abort]
                }
                if let dn = CGEvent(keyboardEventSource: src, virtualKey: 36, keyDown: true),
                   let up = CGEvent(keyboardEventSource: src, virtualKey: 36, keyDown: false) {
                    dn.flags = []
                    up.flags = []
                    stampSyntheticEvent(dn)
                    stampSyntheticEvent(up)
                    dn.post(tap: .cghidEventTap)
                    usleep(8_000)
                    up.post(tap: .cghidEventTap)
                }
            }

            return ["ok": true, "mechanism": "cgevent_unicode"]

        case "key":
            if IsSecureEventInputEnabled() {
                return ["ok": false, "held": true, "reason": "secure_input"]
            }
            let mods = (step["modifiers"] as? [String]) ?? []
            let hasCmd = mods.contains { ["meta", "cmd", "command"].contains($0.lowercased()) }
            guard let keyName = step["key"] as? String,
                  let mapped = resolveMacKey(keyName, hasCommandModifier: hasCmd) else {
                return ["ok": false, "reason": "unsupported_key"]
            }
            let phase = (step["phase"] as? String) ?? "tap"
            let flags = cgEventFlagsForModifiers(mods, includeImplicitShift: mapped.needsShift)
            let modFlag = modifierFlagForKeyCode(mapped.keyCode)

            if phase == "down" || phase == "tap" {
                guard let down = CGEvent(keyboardEventSource: src, virtualKey: mapped.keyCode, keyDown: true) else {
                    return ["ok": false, "reason": "cgevent_create_failed"]
                }
                if let modFlag = modFlag {
                    down.type = .flagsChanged
                    down.flags = flags.union(modFlag)
                } else {
                    down.flags = flags
                }
                stampSyntheticEvent(down)
                if let abort = monitor.currentAbortReason() { return ["ok": false, "reason": abort] }
                if phase == "down" {
                    stateLock.lock()
                    heldKeys.insert(mapped.keyCode)
                    stateLock.unlock()
                }
                down.post(tap: .cghidEventTap)
            }

            if phase == "tap" {
                usleep(8_000)
            }

            if phase == "up" || phase == "tap" {
                guard let up = CGEvent(keyboardEventSource: src, virtualKey: mapped.keyCode, keyDown: false) else {
                    return ["ok": false, "reason": "cgevent_create_failed"]
                }
                if let modFlag = modFlag {
                    up.type = .flagsChanged
                    up.flags = flags.subtracting(modFlag)
                } else {
                    up.flags = flags
                }
                stampSyntheticEvent(up)
                stateLock.lock()
                heldKeys.remove(mapped.keyCode)
                stateLock.unlock()
                up.post(tap: .cghidEventTap)
            }
            let hasShortcutModifier = mods.contains {
                ["meta", "cmd", "command", "ctrl", "control", "alt", "option"].contains($0.lowercased())
            }
            if phase == "tap" && hasShortcutModifier {
                usleep(240_000)
            }

            return ["ok": true, "mechanism": "cgevent_hid"]

        case "scroll":
            if step["elementId"] != nil || step["x"] != nil {
                if let anchorPt = resolveTargetScreenPoint(
                    dict: step,
                    resolvedInfo: resolvedEl,
                    liveRects: liveScreenRects,
                    frameWidth: frameWidth,
                    frameHeight: frameHeight,
                    displayOrigin: displayOrigin,
                    displaySizePt: displaySizePt
                ) {
                    monitor.recordSyntheticCursor(anchorPt)
                    if let mv = CGEvent(mouseEventSource: src, mouseType: .mouseMoved, mouseCursorPosition: anchorPt, mouseButton: .left) {
                        stampSyntheticEvent(mv)
                        if let abort = monitor.currentAbortReason() { return ["ok": false, "reason": abort] }
                        mv.post(tap: .cghidEventTap)
                        usleep(6_000)
                    }
                }
            }
            let deltaX = (step["deltaX"] as? Int) ?? 0
            let deltaY = (step["deltaY"] as? Int) ?? 0
            guard let ev = CGEvent(
                scrollWheelEvent2Source: src,
                units: .pixel,
                wheelCount: 2,
                wheel1: Int32(-deltaY),
                wheel2: Int32(-deltaX),
                wheel3: 0
            ) else {
                return ["ok": false, "reason": "scroll_create_failed"]
            }
            stampSyntheticEvent(ev)
            if let abort = monitor.currentAbortReason() { return ["ok": false, "reason": abort] }
            ev.post(tap: .cghidEventTap)
            return ["ok": true, "mechanism": "cgevent_hid"]

        default:
            return ["ok": false, "reason": "unsupported_step_type"]
        }
    }
}

// MARK: - Daemon Session (ScreenCaptureKit + Snapshot + AX + Executor)

private final class OneShotStreamSink: NSObject, SCStreamOutput, @unchecked Sendable {
    private let lock = NSLock()
    private var continuation: CheckedContinuation<CGImage?, Never>?

    init(continuation: CheckedContinuation<CGImage?, Never>) {
        self.continuation = continuation
    }

    func finish(_ image: CGImage?) {
        lock.lock()
        let cont = continuation
        continuation = nil
        lock.unlock()
        cont?.resume(returning: image)
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen,
              let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
        var cgImageOut: CGImage?
        CVPixelBufferLockBaseAddress(pixelBuffer, .readOnly)
        let width = CVPixelBufferGetWidth(pixelBuffer)
        let height = CVPixelBufferGetHeight(pixelBuffer)
        let bytesPerRow = CVPixelBufferGetBytesPerRow(pixelBuffer)
        if let baseAddress = CVPixelBufferGetBaseAddress(pixelBuffer) {
            let colorSpace = CGColorSpaceCreateDeviceRGB()
            let bitmapInfo = CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
            if let ctx = CGContext(
                data: baseAddress,
                width: width,
                height: height,
                bitsPerComponent: 8,
                bytesPerRow: bytesPerRow,
                space: colorSpace,
                bitmapInfo: bitmapInfo
            ) {
                cgImageOut = ctx.makeImage()
            }
        }
        CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly)
        if cgImageOut != nil {
            finish(cgImageOut)
        }
    }
}

private func captureConfiguration(
    displaySize: CGSize, width: Int, height: Int, scoped: Bool
) -> SCStreamConfiguration {
    let cfg = SCStreamConfiguration()
    cfg.width = width
    cfg.height = height
    cfg.pixelFormat = kCVPixelFormatType_32BGRA
    cfg.showsCursor = false
    cfg.backgroundColor = .black
    if scoped {
        // An app filter can otherwise crop to the window and place its backing pixels at (0,0).
        // AX targets, password masks and the leak guard all use display-relative coordinates.
        cfg.sourceRect = CGRect(origin: .zero, size: displaySize)
        cfg.destinationRect = CGRect(x: 0, y: 0, width: width, height: height)
    }
    return cfg
}

private func captureOneShotStreamImage(filter: SCContentFilter, configuration: SCStreamConfiguration) async -> CGImage? {
    let oneShotQueue = DispatchQueue(label: "com.openwhispr.desktop-agent.oneshot")
    let tempStream = SCStream(filter: filter, configuration: configuration, delegate: nil)
    let image: CGImage? = await withCheckedContinuation { (cont: CheckedContinuation<CGImage?, Never>) in
        let sink = OneShotStreamSink(continuation: cont)
        do {
            try tempStream.addStreamOutput(sink, type: .screen, sampleHandlerQueue: oneShotQueue)
        } catch {
            sink.finish(nil)
            return
        }
        Task {
            do {
                try await tempStream.startCapture()
                try? await Task.sleep(nanoseconds: 450_000_000)
                sink.finish(nil)
            } catch {
                sink.finish(nil)
            }
        }
    }
    try? await tempStream.stopCapture()
    return image
}

private func computeDynamicAllowedRects(
    pid: pid_t,
    displayOrigin: CGPoint,
    displaySizePt: CGSize,
    targetW: Int,
    targetH: Int
) -> [[String: Int]] {
    guard let infoList = CGWindowListCopyWindowInfo([.optionOnScreenOnly], kCGNullWindowID) as? [[String: Any]] else {
        return []
    }
    var rects: [[String: Int]] = []
    for entry in infoList {
        guard let ownerPid = entry[kCGWindowOwnerPID as String] as? Int32, ownerPid == pid,
              let boundsDict = entry[kCGWindowBounds as String] as? NSDictionary,
              let winRect = CGRect(dictionaryRepresentation: boundsDict),
              winRect.width > 1, winRect.height > 1,
              let mapped = mapScreenRectToFrame(
                  winRect,
                  displayOrigin: displayOrigin,
                  displaySizePt: displaySizePt,
                  frameWidth: targetW,
                  frameHeight: targetH
              ) else {
            continue
        }
        rects.append([
            "x": max(0, Int(mapped.origin.x.floor) - 2),
            "y": max(0, Int(mapped.origin.y.floor) - 2),
            "width": Int(mapped.size.width.ceil) + 4,
            "height": Int(mapped.size.height.ceil) + 4,
        ])
    }
    return rects
}

final class MacDesktopAgentDaemon: NSObject, SCStreamOutput, SCStreamDelegate, @unchecked Sendable {
    private struct ConfigSnapshot {
        let fps: Double
        let maxEdge: Int
        let scopedAppName: String?
        let includeElements: Bool
        let displayId: UInt32
        let displayOrigin: CGPoint
        let displaySizePt: CGSize
        let pinnedScopedPid: pid_t?
        let pinnedScopedStartKey: String?
        let streamGeneration: UInt64
    }

    private let parentPid: pid_t
    private let ledger = ManualAccessibilityLedger()
    private let inputMonitor = PassiveInputMonitor()
    private let actionExecutor: MacActionExecutor
    private let captureQueue = DispatchQueue(label: "com.openwhispr.desktop-agent.capture")
    private let axQueue = DispatchQueue(label: "com.openwhispr.desktop-agent.ax", qos: .userInitiated)
    private let execQueue = DispatchQueue(label: "com.openwhispr.desktop-agent.exec", qos: .userInitiated)
    private let stateLock = NSLock()
    private var latestAxElementsById: [Int: AXUIElement] = [:]
    private var latestOffscreenScope: String?
    private var latestOffscreenWindow: AXUIElement?
    private var offscreenWindowId = 0
    private var latestScreenRectsById: [Int: CGRect] = [:]
    private var latestFrontmostPid: pid_t?
    private var stream: SCStream?
    private var streamGeneration: UInt64 = 0
    private var activeStreamGeneration: UInt64 = 0
    private var didShutdown = false
    private var fps: Double = 2.0
    private var maxEdge: Int = 1280
    private var scopedAppName: String?
    private var includeElements: Bool = true
    private var previousLuma: [Int]?
    private var frameCounter: Int = 0
    private var elementCounter: Int = 0
    private var activeDisplayOrigin: CGPoint
    private var activeDisplaySizePt: CGSize
    private var activeDisplayId: UInt32
    private var pinnedScopedPid: pid_t?
    private var pinnedScopedStartKey: String?

    init(parentPid: pid_t) {
        self.parentPid = parentPid
        self.actionExecutor = MacActionExecutor(monitor: inputMonitor)
        let mainId = CGMainDisplayID()
        let mainBounds = CGDisplayBounds(mainId)
        self.activeDisplayId = mainId
        self.activeDisplayOrigin = mainBounds.origin
        self.activeDisplaySizePt =
            (mainBounds.size.width > 0 && mainBounds.size.height > 0)
            ? mainBounds.size
            : CGSize(width: 1440, height: 900)
        super.init()
        AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 0.25)
        DispatchQueue.main.async { [weak self] in
            self?.inputMonitor.installIfTrusted()
        }
    }

    private func snapshotConfig() -> ConfigSnapshot {
        stateLock.lock()
        defer { stateLock.unlock() }
        return ConfigSnapshot(
            fps: fps,
            maxEdge: maxEdge,
            scopedAppName: scopedAppName,
            includeElements: includeElements,
            displayId: activeDisplayId,
            displayOrigin: activeDisplayOrigin,
            displaySizePt: activeDisplaySizePt,
            pinnedScopedPid: pinnedScopedPid,
            pinnedScopedStartKey: pinnedScopedStartKey,
            streamGeneration: streamGeneration
        )
    }

    func shutdown() {
        var activeStream: SCStream?
        stateLock.lock()
        if didShutdown {
            stateLock.unlock()
            return
        }
        didShutdown = true
        streamGeneration &+= 1
        activeStream = stream
        stream = nil
        stateLock.unlock()

        inputMonitor.requestAbort(reason: "shutdown")
        actionExecutor.releaseHeldInput()
        inputMonitor.teardown()

        if let s = activeStream {
            let sema = DispatchSemaphore(value: 0)
            s.stopCapture { _ in sema.signal() }
            _ = sema.wait(timeout: .now() + 0.15)
        }
        AXUIElementSetMessagingTimeout(AXUIElementCreateSystemWide(), 0.05)
        ledger.restoreAll()
    }

    private func resolveScopedRunningApp(_ query: String, requireUnique: Bool = false) -> NSRunningApplication? {
        let low = query.trimmingCharacters(in: .whitespacesAndNewlines).lowercased()
        guard !low.isEmpty else { return nil }
        let matchesQuery: (NSRunningApplication) -> Bool = { app in
            guard !app.isTerminated, app.activationPolicy == .regular else { return false }
            if app.localizedName?.lowercased() == low { return true }
            if app.bundleIdentifier?.lowercased() == low { return true }
            if app.bundleURL?.deletingPathExtension().lastPathComponent.lowercased() == low {
                return true
            }
            return false
        }
        if requireUnique {
            let matches = NSWorkspace.shared.runningApplications.filter(matchesQuery)
            return matches.count == 1 ? matches.first : nil
        }
        var checkedPids = Set<pid_t>()
        if let infoList = CGWindowListCopyWindowInfo([.excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
            for entry in infoList {
                guard let ownerPid = entry[kCGWindowOwnerPID as String] as? Int32,
                      ownerPid > 0,
                      checkedPids.insert(ownerPid).inserted,
                      let app = NSRunningApplication(processIdentifier: ownerPid) else {
                    continue
                }
                if matchesQuery(app) { return app }
            }
        }
        for app in NSWorkspace.shared.runningApplications where checkedPids.insert(app.processIdentifier).inserted {
            if matchesQuery(app) { return app }
        }
        return nil
    }

    private func selectTargetDisplay(content: SCShareableContent, targetPid: pid_t?) -> SCDisplay? {
        guard !content.displays.isEmpty else { return nil }
        let ownPids: Set<pid_t> = [getpid(), parentPid]
        let focusPid =
            targetPid ??
            resolveActiveTargetApplication(explicitTarget: nil, excludedPids: ownPids)?.processIdentifier
        if let pid = focusPid {
            let candidateWindows = content.windows.filter {
                $0.owningApplication?.processID == pid && $0.isOnScreen && $0.frame.width > 1 && $0.frame.height > 1
            }
            var bestDisplay: SCDisplay?
            var bestArea: CGFloat = 0
            for disp in content.displays {
                let dBounds = CGDisplayBounds(disp.displayID)
                var overlap: CGFloat = 0
                for win in candidateWindows {
                    let inter = dBounds.intersection(win.frame)
                    if !inter.isNull {
                        overlap += inter.width * inter.height
                    }
                }
                if overlap > bestArea {
                    bestArea = overlap
                    bestDisplay = disp
                }
            }
            if let chosen = bestDisplay {
                return chosen
            }
        }
        let mainId = CGMainDisplayID()
        return content.displays.first(where: { $0.displayID == mainId }) ?? content.displays.first
    }

    func configure(dict: [String: Any], reqId: String?) {
        var myGen: UInt64 = 0
        stateLock.lock()
        if let f = dict["fps"] as? Double { fps = max(0.0, min(8.0, f)) }
        else if let fInt = dict["fps"] as? Int { fps = max(0.0, min(8.0, Double(fInt))) }
        if let edge = dict["maxEdge"] as? Int, edge >= 320, edge <= 2560 { maxEdge = edge }
        if let inc = dict["includeElements"] as? Bool { includeElements = inc }
        let takeoverArmedUpdate = dict["takeoverArmed"] as? Bool
        if dict.keys.contains("scopedApp") {
            let nextScope = (dict["scopedApp"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let normalizedScope = (nextScope?.isEmpty == false) ? nextScope : nil
            if normalizedScope != scopedAppName {
                scopedAppName = normalizedScope
                pinnedScopedPid = nil
                pinnedScopedStartKey = nil
                previousLuma = nil
                latestAxElementsById.removeAll()
                latestOffscreenScope = nil
                latestOffscreenWindow = nil
                latestScreenRectsById.removeAll()
                latestFrontmostPid = nil
            }
        }
        streamGeneration &+= 1
        myGen = streamGeneration
        stateLock.unlock()

        if let armed = takeoverArmedUpdate {
            inputMonitor.setTakeoverArmed(armed)
        }

        Task {
            let result = await restartStreamIfNeeded(expectedGen: myGen)
            if let reqId = reqId {
                var reply = result
                reply["reqId"] = reqId
                writeJsonLine(reply)
            }
        }
    }

    private func restartStreamIfNeeded(expectedGen: UInt64) async -> [String: Any] {
        let (existingStream, targetFps, targetMaxEdge, currentScope, abortedEarly) =
            stateLock.withLock { () -> (SCStream?, Double, Int, String?, Bool) in
                let obsolete = didShutdown || streamGeneration != expectedGen
                let prev = obsolete ? nil : stream
                if !obsolete { stream = nil }
                return (prev, fps, maxEdge, scopedAppName, obsolete)
            }

        if let existing = existingStream {
            try? await existing.stopCapture()
        }
        if abortedEarly {
            return ["ok": true, "streaming": false, "superseded": true]
        }
        guard targetFps > 0 else {
            return ["ok": true, "streaming": false]
        }

        guard CGPreflightScreenCaptureAccess() else {
            return ["ok": false, "reason": "screen_recording_permission_required"]
        }

        do {
            let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
            let targetRunning = currentScope.flatMap { resolveScopedRunningApp($0) }
            guard let display = selectTargetDisplay(content: content, targetPid: targetRunning?.processIdentifier) else {
                return ["ok": false, "reason": "no_display_found"]
            }

            let filterResult = buildContentFilter(content: content, display: display, scopeOverride: currentScope)
            guard let filter = filterResult.filter else {
                let pendingReason = filterResult.errorReason ?? "scoped_app_not_running"
                if pendingReason == "scoped_app_not_running" || pendingReason == "scoped_app_no_visible_windows" {
                    scheduleScopedStreamRetry(expectedGen: expectedGen)
                    return [
                        "ok": true,
                        "streaming": false,
                        "pendingScope": currentScope ?? "",
                        "reason": pendingReason,
                    ]
                }
                return ["ok": false, "reason": pendingReason]
            }

            let scale = min(1.0, Double(targetMaxEdge) / Double(max(display.width, display.height)))
            let targetW = max(2, Int((Double(display.width) * scale).rounded()))
            let targetH = max(2, Int((Double(display.height) * scale).rounded()))
            let bounds = CGDisplayBounds(display.displayID)

            let cfg = captureConfiguration(
                displaySize: bounds.size, width: targetW, height: targetH, scoped: currentScope != nil
            )
            cfg.minimumFrameInterval = CMTime(seconds: 1.0 / targetFps, preferredTimescale: 600)

            let newStream = SCStream(filter: filter, configuration: cfg, delegate: self)
            try newStream.addStreamOutput(self, type: .screen, sampleHandlerQueue: captureQueue)
            try await newStream.startCapture()

            let shouldDiscard: Bool = stateLock.withLock {
                if didShutdown || streamGeneration != expectedGen {
                    return true
                }
                activeDisplayId = display.displayID
                activeDisplayOrigin = bounds.origin
                activeDisplaySizePt = bounds.size
                stream = newStream
                activeStreamGeneration = expectedGen
                return false
            }

            if shouldDiscard {
                try? await newStream.stopCapture()
                return ["ok": true, "streaming": false, "superseded": true]
            }

            // Quiet-stream startup kick on macOS 14+ so static desktops immediately populate FrameRing
            if #available(macOS 14.0, *) {
                captureQueue.asyncAfter(deadline: .now() + 0.5) { [weak self] in
                    guard let self = self else { return }
                    self.stateLock.lock()
                    let needsKick = !self.didShutdown && self.streamGeneration == expectedGen && self.frameCounter == 0 && self.stream != nil
                    self.stateLock.unlock()
                    guard needsKick else { return }
                    Task {
                        if let image = try? await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg) {
                            self.captureQueue.async {
                                self.handleCapturedCGImage(image, expectedGen: expectedGen)
                            }
                        }
                    }
                }
            }

            return ["ok": true, "streaming": true, "width": targetW, "height": targetH]
        } catch {
            return ["ok": false, "reason": "stream_start_failed", "message": error.localizedDescription]
        }
    }

    private func scheduleScopedStreamRetry(expectedGen: UInt64) {
        captureQueue.asyncAfter(deadline: .now() + 1.5) { [weak self] in
            guard let self = self else { return }
            let shouldRetry: Bool = self.stateLock.withLock {
                !self.didShutdown &&
                    self.streamGeneration == expectedGen &&
                    self.fps > 0 &&
                    self.stream == nil &&
                    self.scopedAppName != nil
            }
            guard shouldRetry else { return }
            Task {
                _ = await self.restartStreamIfNeeded(expectedGen: expectedGen)
            }
        }
    }

    private struct FilterSelection {
        let filter: SCContentFilter?
        let scopedPid: pid_t?
        let errorReason: String?
    }

    private func buildContentFilter(
        content: SCShareableContent,
        display: SCDisplay,
        scopeOverride: String?
    ) -> FilterSelection {
        let ownPids: Set<pid_t> = [getpid(), parentPid]

        if let scope = scopeOverride {
            guard let running = resolveScopedRunningApp(scope) else {
                return FilterSelection(filter: nil, scopedPid: nil, errorReason: "scoped_app_not_running")
            }
            let pid = running.processIdentifier
            guard let startKey = processStartTimeKey(pid: pid) else {
                return FilterSelection(filter: nil, scopedPid: nil, errorReason: "scoped_app_exited")
            }

            stateLock.lock()
            guard scope == scopedAppName else {
                stateLock.unlock()
                return FilterSelection(filter: nil, scopedPid: nil, errorReason: "scope_changed")
            }
            if let pinnedPid = pinnedScopedPid, pinnedPid != pid || pinnedScopedStartKey != startKey {
                stateLock.unlock()
                return FilterSelection(filter: nil, scopedPid: nil, errorReason: "scoped_pid_reused")
            }
            pinnedScopedPid = pid
            pinnedScopedStartKey = startKey
            stateLock.unlock()

            let appWindows = content.windows.filter { win in
                win.owningApplication?.processID == pid && win.isOnScreen && win.frame.width > 1 && win.frame.height > 1
            }
            guard !appWindows.isEmpty else {
                return FilterSelection(filter: nil, scopedPid: pid, errorReason: "scoped_app_no_visible_windows")
            }
            if let scApp = content.applications.first(where: { $0.processID == pid }) {
                let filter = SCContentFilter(display: display, including: [scApp], exceptingWindows: [])
                return FilterSelection(filter: filter, scopedPid: pid, errorReason: nil)
            }
            let filter = SCContentFilter(display: display, including: appWindows)
            return FilterSelection(filter: filter, scopedPid: pid, errorReason: nil)
        }

        let excludedWindows = content.windows.filter { win in
            guard let ownerPid = win.owningApplication?.processID else { return false }
            return ownPids.contains(ownerPid)
        }
        let filter = SCContentFilter(display: display, excludingWindows: excludedWindows)
        return FilterSelection(filter: filter, scopedPid: nil, errorReason: nil)
    }

    func captureImmediateSnapshot(options: [String: Any] = [:], reqId: String) {
        guard CGPreflightScreenCaptureAccess() else {
            writeJsonLine(["ok": false, "reqId": reqId, "reason": "screen_recording_permission_required"])
            return
        }

        let cfgSnap = snapshotConfig()
        let reqMaxEdge: Int = {
            if let edge = options["maxEdge"] as? Int, edge >= 320, edge <= 2560 { return edge }
            return cfgSnap.maxEdge
        }()
        let reqIncludeElements: Bool = (options["includeElements"] as? Bool) ?? cfgSnap.includeElements
        let reqScope: String? = {
            if options.keys.contains("scopedApp") {
                let raw = (options["scopedApp"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
                return (raw?.isEmpty == false) ? raw : nil
            }
            return cfgSnap.scopedAppName
        }()
        guard reqScope == cfgSnap.scopedAppName else {
            writeJsonLine(["ok": false, "reqId": reqId, "reason": "scope_changed"])
            return
        }

        Task {
            do {
                let content = try await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true)
                let targetRunning = reqScope.flatMap { resolveScopedRunningApp($0) }
                guard let display = selectTargetDisplay(content: content, targetPid: targetRunning?.processIdentifier) else {
                    writeJsonLine(["ok": false, "reqId": reqId, "reason": "no_display_found"])
                    return
                }

                let filterRes = buildContentFilter(content: content, display: display, scopeOverride: reqScope)
                guard let filter = filterRes.filter else {
                    writeJsonLine([
                        "ok": false,
                        "reqId": reqId,
                        "reason": filterRes.errorReason ?? "scoped_app_not_running",
                    ])
                    return
                }

                let scale = min(1.0, Double(reqMaxEdge) / Double(max(display.width, display.height)))
                let targetW = max(2, Int((Double(display.width) * scale).rounded()))
                let targetH = max(2, Int((Double(display.height) * scale).rounded()))
                let bounds = CGDisplayBounds(display.displayID)

                let (pinnedPid, pinnedKey) = stateLock.withLock { () -> (pid_t?, String?) in
                    activeDisplayId = display.displayID
                    activeDisplayOrigin = bounds.origin
                    activeDisplaySizePt = bounds.size
                    return (pinnedScopedPid, pinnedScopedStartKey)
                }

                let cfg = captureConfiguration(
                    displaySize: bounds.size, width: targetW, height: targetH, scoped: reqScope != nil
                )

                var cgImg: CGImage?
                if #available(macOS 14.0, *) {
                    cgImg = try await SCScreenshotManager.captureImage(contentFilter: filter, configuration: cfg)
                } else {
                    cgImg = await captureOneShotStreamImage(filter: filter, configuration: cfg)
                }

                guard let capturedImage = cgImg else {
                    writeJsonLine(["ok": false, "reqId": reqId, "reason": "capture_failed"])
                    return
                }

                // Post-capture TOCTOU check for scoped process identity
                if reqScope != nil,
                   let pid = pinnedPid,
                   let expectedKey = pinnedKey,
                   processStartTimeKey(pid: pid) != expectedKey {
                    writeJsonLine(["ok": false, "reqId": reqId, "held": true, "reason": "scoped_pid_reused"])
                    return
                }

                let built = buildFrameEnvelope(
                    from: capturedImage,
                    forceEmitEvenIfUnchanged: true,
                    expectedGen: cfgSnap.streamGeneration,
                    includeElementsOverride: reqIncludeElements
                )
                if let holdReason = built.holdReason {
                    writeJsonLine(["ok": false, "reqId": reqId, "held": true, "reason": holdReason])
                } else if let frameDict = built.frame {
                    writeJsonLine(["ok": true, "reqId": reqId, "frame": frameDict])
                } else {
                    writeJsonLine(["ok": false, "reqId": reqId, "reason": "encode_failed"])
                }
            } catch {
                writeJsonLine([
                    "ok": false,
                    "reqId": reqId,
                    "reason": "snapshot_failed",
                    "message": error.localizedDescription,
                ])
            }
        }
    }

    func collectElementsOnly(reqId: String, offscreenScope requested: String?, backgroundScope: String?) {
        axQueue.async { [weak self] in
            guard let self = self else { return }
            let cfg = self.snapshotConfig()
            if let scope = requested {
                guard cfg.scopedAppName == scope, cfg.pinnedScopedPid != nil else {
                    writeJsonLine(["ok": false, "reqId": reqId, "reason": "scoped_app_no_visible_windows"])
                    return
                }
            }
            let targetRunningApp = cfg.scopedAppName.flatMap { self.resolveScopedRunningApp($0) }
            if cfg.scopedAppName != nil && targetRunningApp == nil {
                writeJsonLine(["ok": false, "reqId": reqId, "held": true, "reason": "scoped_app_not_running"])
                return
            }
            // A denied screen capture skips buildContentFilter. Apply the same
            // offscreen restrictions during the very first AX-only observation.
            var offscreenScope = requested
            if let target = targetRunningApp, let scope = cfg.scopedAppName,
               requested != nil || !hasVisibleAppWindow(target.processIdentifier) {
                guard (requested ?? backgroundScope) == scope, cfg.includeElements,
                      AXIsProcessTrusted(), !IsSecureEventInputEnabled() else {
                    writeJsonLine(["ok": false, "reqId": reqId, "reason": "scoped_app_no_visible_windows"])
                    return
                }
                guard self.resolveScopedRunningApp(scope, requireUnique: true)?.processIdentifier == target.processIdentifier else {
                    writeJsonLine(["ok": false, "reqId": reqId, "reason": "scoped_app_ambiguous"])
                    return
                }
                offscreenScope = scope
            }
            let startKey = targetRunningApp.flatMap { processStartTimeKey(pid: $0.processIdentifier) }
            if let target = targetRunningApp,
               startKey == nil || (cfg.pinnedScopedPid != nil &&
                (target.processIdentifier != cfg.pinnedScopedPid || startKey != cfg.pinnedScopedStartKey)) {
                writeJsonLine(["ok": false, "reqId": reqId, "held": true, "reason": "scoped_pid_reused"])
                return
            }
            let dispW = max(2.0, Double(cfg.displaySizePt.width))
            let dispH = max(2.0, Double(cfg.displaySizePt.height))
            let scale = min(1.0, Double(cfg.maxEdge) / max(dispW, dispH))
            let targetW = max(2, Int((dispW * scale).rounded()))
            let targetH = max(2, Int((dispH * scale).rounded()))

            let snap = collectAccessibilitySnapshot(
                targetApp: targetRunningApp,
                offscreen: offscreenScope != nil,
                excludedPids: [getpid(), self.parentPid],
                displayOrigin: cfg.displayOrigin,
                displaySizePt: cfg.displaySizePt,
                frameWidth: targetW,
                frameHeight: targetH,
                includeElements: true,
                ledger: self.ledger
            )
            if let hold = snap.holdReason {
                writeJsonLine(["ok": false, "reqId": reqId, "held": true, "reason": hold])
                return
            }

            if offscreenScope != nil && (snap.soleWindow == nil || !snap.maskingAvailable) {
                writeJsonLine(["ok": false, "reqId": reqId, "reason": "scoped_app_no_visible_windows"])
                return
            }
            if let target = targetRunningApp,
               target.isTerminated || processStartTimeKey(pid: target.processIdentifier) != startKey {
                writeJsonLine(["ok": false, "reqId": reqId, "held": true, "reason": "scoped_app_exited"])
                return
            }
            self.stateLock.lock()
            guard cfg.streamGeneration == self.streamGeneration && !self.didShutdown else {
                self.stateLock.unlock()
                writeJsonLine(["ok": false, "reqId": reqId, "reason": "scope_changed"])
                return
            }
            self.pinnedScopedPid = targetRunningApp?.processIdentifier
            self.pinnedScopedStartKey = startKey
            self.latestAxElementsById = snap.liveElementsById
            self.latestOffscreenScope = offscreenScope
            // Same title, process and numbered controls can belong to a new
            // document. Keep an opaque window identity across AX refreshes.
            if let window = snap.soleWindow, self.latestOffscreenWindow.map({ CFEqual($0, window) }) != true {
                self.offscreenWindowId += 1
            }
            self.latestOffscreenWindow = snap.soleWindow
            let windowId = self.offscreenWindowId
            self.latestScreenRectsById = snap.liveScreenRectsById
            self.latestFrontmostPid = snap.frontmostPid
            self.elementCounter += 1
            let elCounter = self.elementCounter
            self.stateLock.unlock()

            var reply: [String: Any] = [
                "ok": true,
                "reqId": reqId,
                "snapshotId": "e\(elCounter)",
                "axPermissionGranted": AXIsProcessTrusted(),
                "elements": snap.elements,
            ]
            if let scope = offscreenScope {
                reply["offscreenScope"] = scope
                reply["offscreenWindowId"] = windowId
            }
            if let scope = cfg.scopedAppName, let target = targetRunningApp, let startKey = startKey {
                reply["scopedApp"] = scope
                reply["scopedPid"] = Int(target.processIdentifier)
                reply["scopedProcessStart"] = startKey
            }
            if let fPid = snap.frontmostPid { reply["frontmostPid"] = Int(fPid) }
            if let fApp = snap.frontmostApp { reply["frontmostApp"] = fApp }
            if let fBundle = snap.frontmostBundleId { reply["frontmostBundleId"] = fBundle }
            if let wTitle = snap.windowTitle { reply["windowTitle"] = wTitle }
            if let focusId = snap.focusedElementId { reply["focusedElementId"] = focusId }
            writeJsonLine(reply)
        }
    }

    func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
        guard type == .screen,
              let pixelBuffer = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }

        var cgImageOut: CGImage?
        CVPixelBufferLockBaseAddress(pixelBuffer, .readOnly)
        let width = CVPixelBufferGetWidth(pixelBuffer)
        let height = CVPixelBufferGetHeight(pixelBuffer)
        let bytesPerRow = CVPixelBufferGetBytesPerRow(pixelBuffer)
        if let baseAddress = CVPixelBufferGetBaseAddress(pixelBuffer) {
            let colorSpace = CGColorSpaceCreateDeviceRGB()
            let bitmapInfo = CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
            if let ctx = CGContext(
                data: baseAddress,
                width: width,
                height: height,
                bitsPerComponent: 8,
                bytesPerRow: bytesPerRow,
                space: colorSpace,
                bitmapInfo: bitmapInfo
            ) {
                cgImageOut = ctx.makeImage()
            }
        }
        CVPixelBufferUnlockBaseAddress(pixelBuffer, .readOnly)

        let generation = stateLock.withLock { self.stream === stream ? activeStreamGeneration : nil }
        if let cgImage = cgImageOut, let generation = generation {
            handleCapturedCGImage(cgImage, expectedGen: generation)
        }
    }

    private func handleCapturedCGImage(_ cgImage: CGImage, expectedGen: UInt64) {
        let cfg = snapshotConfig()
        guard cfg.streamGeneration == expectedGen else { return }
        if cfg.scopedAppName != nil,
           let pid = cfg.pinnedScopedPid,
           let expectedKey = cfg.pinnedScopedStartKey,
           processStartTimeKey(pid: pid) != expectedKey {
            writeJsonLine(["type": "frames_held", "reason": "scoped_pid_reused"])
            return
        }

        let built = buildFrameEnvelope(from: cgImage, forceEmitEvenIfUnchanged: false, expectedGen: expectedGen)
        guard snapshotConfig().streamGeneration == expectedGen else { return }
        if let holdReason = built.holdReason {
            writeJsonLine(["type": "frames_held", "reason": holdReason])
        } else if let frameDict = built.frame {
            writeJsonLine(frameDict)
        }
    }

    private func buildFrameEnvelope(
        from cgImage: CGImage,
        forceEmitEvenIfUnchanged: Bool,
        expectedGen: UInt64,
        includeElementsOverride: Bool? = nil
    ) -> (frame: [String: Any]?, holdReason: String?) {
        let cfg = snapshotConfig()
        guard cfg.streamGeneration == expectedGen else { return (nil, "scope_changed") }
        let effectiveScope = cfg.scopedAppName
        let effectiveIncludeElements = includeElementsOverride ?? cfg.includeElements
        let targetRunningApp = effectiveScope.flatMap { resolveScopedRunningApp($0) }
        if effectiveScope != nil {
            guard let target = targetRunningApp, target.processIdentifier == cfg.pinnedScopedPid,
                  let startKey = cfg.pinnedScopedStartKey,
                  processStartTimeKey(pid: target.processIdentifier) == startKey else {
                return (nil, "scoped_app_not_running")
            }
        }

        let axSnap = collectAccessibilitySnapshot(
            targetApp: targetRunningApp,
            excludedPids: [getpid(), parentPid],
            displayOrigin: cfg.displayOrigin,
            displaySizePt: cfg.displaySizePt,
            frameWidth: cgImage.width,
            frameHeight: cgImage.height,
            includeElements: effectiveIncludeElements,
            ledger: ledger
        )

        if let hold = axSnap.holdReason {
            return (nil, hold)
        }

        guard axSnap.maskingAvailable, AXIsProcessTrusted() else {
            return (nil, "password_check_unavailable")
        }

        let maskedFrameRects: [CGRect] = axSnap.passwordScreenRects.compactMap { sRect in
            mapScreenRectToFrame(
                sRect,
                displayOrigin: cfg.displayOrigin,
                displaySizePt: cfg.displaySizePt,
                frameWidth: cgImage.width,
                frameHeight: cgImage.height
            )
        }

        guard let encoded = processAndEncodeFrame(cgImage: cgImage, maskedFrameRects: maskedFrameRects) else {
            return (nil, nil)
        }

        stateLock.lock()
        guard streamGeneration == expectedGen && !didShutdown else {
            stateLock.unlock()
            return (nil, "scope_changed")
        }
        let changedTiles = computeChangedTiles(previousLuma: previousLuma, currentLuma: encoded.lumaSamples)
        if !forceEmitEvenIfUnchanged && previousLuma != nil && changedTiles.isEmpty {
            stateLock.unlock()
            return (nil, nil)
        }
        latestAxElementsById = axSnap.liveElementsById
        latestOffscreenScope = nil
        latestOffscreenWindow = nil
        latestScreenRectsById = axSnap.liveScreenRectsById
        latestFrontmostPid = axSnap.frontmostPid
        previousLuma = encoded.lumaSamples
        frameCounter += 1
        elementCounter += 1
        let fNum = frameCounter
        let eNum = elementCounter
        let pinnedPid = pinnedScopedPid
        let pinnedKey = pinnedScopedStartKey
        stateLock.unlock()

        let nowMs = Int64((Date().timeIntervalSince1970 * 1000.0).rounded())
        let elId = "e\(eNum)"

        let backingScale: Double = {
            for screen in NSScreen.screens {
                if let num = screen.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? UInt32,
                   num == cfg.displayId {
                    return Double(screen.backingScaleFactor)
                }
            }
            return Double(NSScreen.main?.backingScaleFactor ?? 1.0)
        }()

        var dict: [String: Any] = [
            "type": "frame",
            "frameId": "f\(fNum)",
            "elementSnapshotId": elId,
            "capturedAt": nowMs,
            "width": encoded.width,
            "height": encoded.height,
            "displayId": Int(cfg.displayId),
            "scaleFactor": backingScale,
            "axPermissionGranted": AXIsProcessTrusted(),
            "monitorBounds": [
                "x": Int(cfg.displayOrigin.x.rounded()),
                "y": Int(cfg.displayOrigin.y.rounded()),
                "width": Int(cfg.displaySizePt.width.rounded()),
                "height": Int(cfg.displaySizePt.height.rounded()),
            ],
            "jpegBase64": encoded.jpegBase64,
            "maskingAvailable": true,
            "maskedRects": encoded.maskedFrameRects,
            "changedTiles": changedTiles,
            "lumaGrid": [
                "cols": LUMA_COLS,
                "rows": LUMA_ROWS,
                "samples": encoded.lumaSamples,
            ],
            "elements": axSnap.elements,
        ]
        if let fPid = axSnap.frontmostPid { dict["frontmostPid"] = Int(fPid) }
        if let fApp = axSnap.frontmostApp { dict["frontmostApp"] = fApp }
        if let fBundle = axSnap.frontmostBundleId { dict["frontmostBundleId"] = fBundle }
        if let wTitle = axSnap.windowTitle { dict["windowTitle"] = wTitle }
        if let focusId = axSnap.focusedElementId { dict["focusedElementId"] = focusId }
        if let scope = effectiveScope {
            dict["scopedApp"] = scope
            let resolvedPid = pinnedPid ?? targetRunningApp?.processIdentifier
            if let sPid = resolvedPid {
                dict["scopedPid"] = Int(sPid)
                dict["allowedRects"] = computeDynamicAllowedRects(
                    pid: sPid,
                    displayOrigin: cfg.displayOrigin,
                    displaySizePt: cfg.displaySizePt,
                    targetW: encoded.width,
                    targetH: encoded.height
                )
            } else {
                dict["allowedRects"] = [[String: Int]]()
            }
            if let sKey = pinnedKey { dict["scopedProcessStart"] = sKey }
        }

        return (dict, nil)
    }
    func executeStepCommand(envelope: [String: Any], reqId: String) {
        let generation = inputMonitor.generation()
        execQueue.async { [weak self] in
            guard let self = self else { return }
            guard self.inputMonitor.beginStep(queuedAt: generation) else {
                writeJsonLine(["ok": false, "reqId": reqId, "reason": "aborted"])
                return
            }
            let cfg = self.snapshotConfig()
            let rawEnvelopeScope = (envelope["scopedApp"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let requestedScope = (rawEnvelopeScope?.isEmpty == false) ? rawEnvelopeScope : cfg.scopedAppName

            let ownPids: Set<pid_t> = [getpid(), self.parentPid]
            var scopedTargetPid: pid_t?
            if let scope = requestedScope {
                guard let running = self.resolveScopedRunningApp(scope) else {
                    writeJsonLine(["ok": false, "reqId": reqId, "reason": "scoped_app_not_running"])
                    return
                }
                let pid = running.processIdentifier
                if let pinnedPid = cfg.pinnedScopedPid,
                   pinnedPid != pid || processStartTimeKey(pid: pid) != cfg.pinnedScopedStartKey {
                    writeJsonLine(["ok": false, "reqId": reqId, "held": true, "reason": "scoped_pid_reused"])
                    return
                }
                scopedTargetPid = pid
            }

            self.stateLock.lock()
            let axMap = self.latestAxElementsById
            let offscreenScope = self.latestOffscreenScope
            let offscreenWindow = self.latestOffscreenWindow
            let snapshotCounter = self.elementCounter
            let rectMap = self.latestScreenRectsById
            let fallbackPid = self.latestFrontmostPid
            var dispOrigin = self.activeDisplayOrigin
            var dispSize = self.activeDisplaySizePt
            self.stateLock.unlock()

            guard MacActionExecutor.matchesOffscreenSnapshot(
                envelope["offscreenSnapshotId"] as? String, scope: offscreenScope, counter: snapshotCounter
            ) else {
                writeJsonLine(["ok": false, "reqId": reqId, "reason": "element_identity_changed"])
                return
            }
            if let scope = offscreenScope {
                guard offscreenWindow != nil, scope == requestedScope, let pid = scopedTargetPid,
                      self.resolveScopedRunningApp(scope, requireUnique: true)?.processIdentifier == pid else {
                    writeJsonLine(["ok": false, "reqId": reqId, "reason": "scoped_app_ambiguous"])
                    return
                }
            } else if let pid = scopedTargetPid, envelope["mode"] as? String == "background",
                      !hasVisibleAppWindow(pid) {
                writeJsonLine(["ok": false, "reqId": reqId, "reason": "scoped_app_no_visible_windows"])
                return
            }

            if let mb = envelope["monitorBounds"] as? [String: Any],
               let bx = mb["x"] as? Double ?? (mb["x"] as? Int).map(Double.init),
               let by = mb["y"] as? Double ?? (mb["y"] as? Int).map(Double.init),
               let bw = mb["width"] as? Double ?? (mb["width"] as? Int).map(Double.init),
               let bh = mb["height"] as? Double ?? (mb["height"] as? Int).map(Double.init),
               bw > 0, bh > 0 {
                dispOrigin = CGPoint(x: bx, y: by)
                dispSize = CGSize(width: bw, height: bh)
            } else if let reqDispId = (envelope["displayId"] as? Int).map(UInt32.init) ?? (envelope["displayId"] as? UInt32),
                      reqDispId > 0 {
                let bounds = CGDisplayBounds(reqDispId)
                if bounds.size.width > 0 && bounds.size.height > 0 {
                    dispOrigin = bounds.origin
                    dispSize = bounds.size
                }
            }

            let targetPid = (requestedScope != nil) ? scopedTargetPid : fallbackPid
            var res = self.actionExecutor.execute(
                envelope: envelope,
                offscreenWindow: offscreenWindow,
                targetPid: targetPid,
                excludedPids: ownPids,
                liveAxElements: axMap,
                liveScreenRects: rectMap,
                displayOrigin: dispOrigin,
                displaySizePt: dispSize
            )
            res["reqId"] = reqId
            writeJsonLine(res)
        }
    }

    func abortExecutionCommand(reason: String, reqId: String?) {
        inputMonitor.requestAbort(reason: reason)
        // The worker owns all input until its current step unwinds, including mouse-up.
        execQueue.async { [self] in
            actionExecutor.releaseHeldInput()
            if let reqId = reqId {
                writeJsonLine(["ok": true, "reqId": reqId])
            }
        }
    }
}

private extension CGFloat {
    var floor: CGFloat { Foundation.floor(self) }
    var ceil: CGFloat { Foundation.ceil(self) }
}

// MARK: - Deterministic CI Self-Test (--selftest)

func runSelfTest() -> Never {
    var passed = 0

    let display = CGRect(x: -1800, y: 100, width: 1800, height: 1169)
    let scoped = captureConfiguration(displaySize: display.size, width: 1280, height: 831, scoped: true)
    guard scoped.sourceRect == CGRect(origin: .zero, size: display.size),
          scoped.destinationRect == CGRect(x: 0, y: 0, width: 1280, height: 831),
          let mapped = mapScreenRectToFrame(
              CGRect(x: -1650, y: 837, width: 480, height: 212),
              displayOrigin: display.origin, displaySizePt: scoped.sourceRect.size,
              frameWidth: scoped.width, frameHeight: scoped.height
          ),
          mapped.contains(CGPoint(x: 200, y: 590)), !mapped.contains(CGPoint(x: 40, y: 40)) else {
        writeJsonLine(["ok": false, "failedTest": "scoped_display_alignment"])
        exit(1)
    }
    passed += 1

    let monitor = PassiveInputMonitor()
    let executor = MacActionExecutor(monitor: monitor)
    let windowInfo: [String: Any] = [
        kCGWindowOwnerPID as String: pid_t(42),
        kCGWindowLayer as String: 0,
        kCGWindowBounds as String: display.dictionaryRepresentation
    ]
    var transparent = windowInfo
    transparent[kCGWindowAlpha as String] = 0.0
    guard isVisibleAppWindow(windowInfo, pid: 42),
          !isVisibleAppWindow(windowInfo, pid: 43),
          !isVisibleAppWindow(transparent, pid: 42),
          !isVisibleAppWindow([:], pid: 42) else {
        writeJsonLine(["ok": false, "failedTest": "scoped_window_visibility"])
        exit(1)
    }
    passed += 1
    guard MacActionExecutor.matchesOffscreenSnapshot("e4", scope: "Editor", counter: 4),
          MacActionExecutor.matchesOffscreenSnapshot(nil, scope: nil, counter: 5),
          !MacActionExecutor.matchesOffscreenSnapshot("e4", scope: nil, counter: 5),
          !MacActionExecutor.matchesOffscreenSnapshot("e4", scope: "Editor", counter: 5),
          !MacActionExecutor.matchesOffscreenSnapshot(nil, scope: "Editor", counter: 4) else {
        writeJsonLine(["ok": false, "failedTest": "offscreen_snapshot_identity"])
        exit(1)
    }
    passed += 1
    let click: [String: Any] = ["type": "click", "elementId": 1]
    guard MacActionExecutor.permitsOffscreenStep(mode: "background", step: click),
          !MacActionExecutor.permitsOffscreenStep(mode: "control", step: click),
          MacActionExecutor.permitsOffscreenStep(mode: "background", step: ["type": "type", "elementId": 1]),
          !MacActionExecutor.permitsOffscreenStep(mode: "background", step: ["type": "type", "elementId": 1, "submit": true]),
          !MacActionExecutor.permitsOffscreenStep(mode: "background", step: ["type": "click", "x": 42, "y": 8]),
          !MacActionExecutor.permitsOffscreenStep(mode: "background", step: ["type": "key", "key": "return"]) else {
        writeJsonLine(["ok": false, "failedTest": "offscreen_actions_require_ax_target"])
        exit(1)
    }
    passed += 1
    let queued = monitor.generation()
    monitor.requestAbort(reason: "aborted")
    guard !monitor.beginStep(queuedAt: queued), monitor.beginStep(queuedAt: monitor.generation()) else {
        writeJsonLine(["ok": false, "failedTest": "queued_abort"])
        exit(1)
    }
    let unverified = AccessibilitySnapshotResult(
        frontmostPid: nil, frontmostApp: nil, frontmostBundleId: nil, windowTitle: nil,
        focusedElementId: nil, elements: [], liveElementsById: [:], liveScreenRectsById: [:],
        passwordScreenRects: [], holdReason: nil
    )
    guard !unverified.maskingAvailable else {
        writeJsonLine(["ok": false, "failedTest": "unverified_password_scan"])
        exit(1)
    }
    passed += 1

    var checkedForeground = false
    let activated = executor.activateForControl(
        activate: { monitor.requestAbort(reason: "aborted") },
        isActive: { checkedForeground = true; return true }
    )
    guard !activated, !checkedForeground, monitor.currentAbortReason() == "aborted",
          monitor.beginStep(queuedAt: monitor.generation()) else {
        writeJsonLine(["ok": false, "failedTest": "abort_during_activation"])
        exit(1)
    }
    passed += 1

    var draft = "existing"
    var submits = 0
    func tryInsert(focused: Bool, cancel: Bool) -> [String: Any] {
        executor.insertBackgroundText(
            submit: true,
            ownsFocus: { focused && draft == "existing" },
            insertSelection: {
                draft += " text"
                if cancel { monitor.requestAbort(reason: "aborted") }
                return true
            },
            typeText: { (false, false) },
            pressReturn: { submits += 1; return true }
        )
    }
    guard tryInsert(focused: false, cancel: false)["ok"] as? Bool == false,
          draft == "existing",
          tryInsert(focused: true, cancel: false)["reason"] as? String == "text_inserted_submit_failed",
          draft == "existing text" else {
        writeJsonLine(["ok": false, "failedTest": "background_focus"])
        exit(1)
    }
    draft = "existing"
    guard tryInsert(focused: true, cancel: true)["reason"] as? String == "text_inserted_aborted",
          submits == 0 else {
        writeJsonLine(["ok": false, "failedTest": "background_submit_abort"])
        exit(1)
    }
    passed += 3

    // 1. Format-character sanitization
    let spoofed = "Pay\u{200B}ment\u{202E} Button\u{FEFF}"
    guard stripZeroWidthFormatChars(spoofed) == "Payment Button" else {
        writeJsonLine(["ok": false, "failedTest": "format_char_strip"])
        exit(1)
    }
    passed += 1

    // 2. sysctl process start-time verification
    guard let ownStart = processStartTimeKey(pid: getpid()), !ownStart.isEmpty,
          processStartTimeKey(pid: -1) == nil else {
        writeJsonLine(["ok": false, "failedTest": "process_start_time"])
        exit(1)
    }
    passed += 1

    // 3. Password rect solid-black pixel masking BEFORE JPEG encoding + luma grid diff
    let testW = 320
    let testH = 200
    let colorSpace = CGColorSpaceCreateDeviceRGB()
    let bmpInfo = CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue
    guard let srcCtx = CGContext(
        data: nil,
        width: testW,
        height: testH,
        bitsPerComponent: 8,
        bytesPerRow: testW * 4,
        space: colorSpace,
        bitmapInfo: bmpInfo
    ) else {
        writeJsonLine(["ok": false, "failedTest": "cgcontext_init"])
        exit(1)
    }
    srcCtx.setFillColor(red: 0.85, green: 0.85, blue: 0.9, alpha: 1.0)
    srcCtx.fill(CGRect(x: 0, y: 0, width: testW, height: testH))
    guard let syntheticImage = srcCtx.makeImage() else {
        writeJsonLine(["ok": false, "failedTest": "cgimage_create"])
        exit(1)
    }

    let secretRect = CGRect(x: 0, y: 0, width: 160, height: 100)
    guard let encoded = processAndEncodeFrame(cgImage: syntheticImage, maskedFrameRects: [secretRect]),
          !encoded.jpegBase64.isEmpty,
          encoded.lumaSamples.count == LUMA_COLS * LUMA_ROWS else {
        writeJsonLine(["ok": false, "failedTest": "frame_encode"])
        exit(1)
    }

    // Top-left quadrant (cols 0..7, rows 0..4) was masked black -> luma must be 0, unmasked bottom-right > 180
    let maskedSample = encoded.lumaSamples[1 * LUMA_COLS + 2]
    let unmaskedSample = encoded.lumaSamples[8 * LUMA_COLS + 12]
    guard maskedSample == 0 && unmaskedSample > 180 else {
        writeJsonLine([
            "ok": false,
            "failedTest": "password_mask_luma",
            "maskedSample": maskedSample,
            "unmaskedSample": unmaskedSample,
        ])
        exit(1)
    }
    let diffSame = computeChangedTiles(previousLuma: encoded.lumaSamples, currentLuma: encoded.lumaSamples)
    guard diffSame.isEmpty else {
        writeJsonLine(["ok": false, "failedTest": "luma_diff_gate"])
        exit(1)
    }
    passed += 1

    // 4. Crash-safe ledger lifecycle
    let tempLedger = (NSTemporaryDirectory() as NSString)
        .appendingPathComponent("openwhispr-selftest-\(getpid()).ledger")
    let ledger = ManualAccessibilityLedger(customPath: tempLedger)
    ledger.restoreAll()
    guard !FileManager.default.fileExists(atPath: tempLedger) else {
        writeJsonLine(["ok": false, "failedTest": "ledger_cleanup"])
        exit(1)
    }
    passed += 1

    // 5. UCKeyTranslate key mapping & 0x4F574650 synthetic CGEvent tagging
    guard let enterMap = resolveMacKey("enter"), enterMap.keyCode == 36,
          let escMap = resolveMacKey("escape"), escMap.keyCode == 53,
          let insertMap = resolveMacKey("insert"), insertMap.keyCode == 114,
          modifierFlagForKeyCode(56) == .maskShift,
          resolveMacKey("a") != nil,
          let evSrc = CGEventSource(stateID: .privateState),
          let syntheticEv = CGEvent(keyboardEventSource: evSrc, virtualKey: 36, keyDown: true) else {
        writeJsonLine(["ok": false, "failedTest": "key_map_or_event_init"])
        exit(1)
    }
    stampSyntheticEvent(syntheticEv)
    guard syntheticEv.getIntegerValueField(.eventSourceUserData) == SYNTHETIC_EVENT_TAG else {
        writeJsonLine(["ok": false, "failedTest": "synthetic_event_tag"])
        exit(1)
    }
    passed += 1

    writeJsonLine([
        "ok": true,
        "protocol": PROTOCOL_VERSION,
        "platform": "macos",
        "testsPassed": passed,
    ])
    exit(0)
}

// MARK: - CLI Entry Point

// Retain DispatchSources across RunLoop.main.run() under `swiftc -O` ARC optimization
private var retainedSignalSources: [DispatchSourceSignal] = []
private var retainedParentExitSource: DispatchSourceProcess?

let cliArgs = Array(CommandLine.arguments.dropFirst())
let modeArg = cliArgs.first ?? "--capabilities"

if modeArg == "--capabilities" {
    writeJsonLine([
        "protocol": PROTOCOL_VERSION,
        "platform": "macos",
        "features": [
            "screen_capture",
            "password_mask",
            "ax_elements",
            "scoped_app",
            "background_exec",
            "control_exec",
            "takeover_tap",
        ],
    ])
    exit(0)
}

if modeArg == "--selftest" {
    runSelfTest()
}

if modeArg == "--daemon" {
    var parentPid: pid_t = getppid()
    if let pIdx = cliArgs.firstIndex(of: "--parent-pid"),
       pIdx + 1 < cliArgs.count,
       let parsedPid = Int32(cliArgs[pIdx + 1]) {
        parentPid = parsedPid
    }

    let daemon = MacDesktopAgentDaemon(parentPid: parentPid)

    signal(SIGTERM, SIG_IGN)
    signal(SIGINT, SIG_IGN)
    let termSource = DispatchSource.makeSignalSource(signal: SIGTERM, queue: .main)
    termSource.setEventHandler {
        daemon.shutdown()
        exit(0)
    }
    termSource.resume()

    let intSource = DispatchSource.makeSignalSource(signal: SIGINT, queue: .main)
    intSource.setEventHandler {
        daemon.shutdown()
        exit(0)
    }
    intSource.resume()
    retainedSignalSources = [termSource, intSource]

    if parentPid > 1 {
        if kill(parentPid, 0) != 0 && errno == ESRCH {
            daemon.shutdown()
            exit(0)
        }
        let parentSource = DispatchSource.makeProcessSource(
            identifier: parentPid,
            eventMask: .exit,
            queue: .main
        )
        parentSource.setEventHandler {
            daemon.shutdown()
            exit(0)
        }
        parentSource.resume()
        retainedParentExitSource = parentSource
    }

    writeJsonLine([
        "type": "hello",
        "protocol": PROTOCOL_VERSION,
        "platform": "macos",
        "pid": Int(getpid()),
    ])

    DispatchQueue.global(qos: .userInitiated).async {
        while let line = readLine(strippingNewline: true) {
            let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
            if trimmed.isEmpty { continue }
            guard let data = trimmed.data(using: .utf8),
                  let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                  let msgType = json["type"] as? String else {
                writeJsonLine(["type": "error", "reason": "invalid_json"])
                continue
            }
            let reqId = json["reqId"] as? String

            switch msgType {
            case "ping":
                var pong: [String: Any] = ["ok": true, "type": "pong"]
                if let reqId = reqId { pong["reqId"] = reqId }
                writeJsonLine(pong)
            case "configure":
                let cfg = (json["config"] as? [String: Any]) ?? json
                daemon.configure(dict: cfg, reqId: reqId)
            case "snapshot":
                if let reqId = reqId {
                    daemon.captureImmediateSnapshot(options: json, reqId: reqId)
                }
            case "collect_elements":
                if let reqId = reqId {
                    daemon.collectElementsOnly(
                        reqId: reqId, offscreenScope: json["offscreenScope"] as? String,
                        backgroundScope: json["backgroundScope"] as? String
                    )
                }
            case "execute_step":
                if let reqId = reqId {
                    daemon.executeStepCommand(envelope: json, reqId: reqId)
                }
            case "abort_execution":
                let reason = (json["reason"] as? String) ?? "aborted"
                daemon.abortExecutionCommand(reason: reason, reqId: reqId)
            case "shutdown":
                daemon.shutdown()
                if let reqId = reqId {
                    writeJsonLine(["ok": true, "reqId": reqId])
                }
                exit(0)
            default:
                if let reqId = reqId {
                    writeJsonLine(["ok": false, "reqId": reqId, "reason": "unsupported_command"])
                }
            }
        }

        // stdin EOF reached: clean up immediately within < 50 ms
        daemon.shutdown()
        exit(0)
    }

    RunLoop.main.run()
}

writeJsonLine(["ok": false, "error": "unknown_argument"])
exit(2)
