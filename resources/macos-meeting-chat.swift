// macOS Meeting Chat Helper (Zoom & Microsoft Teams)
//
// Probes joined Zoom / Microsoft Teams meeting windows and posts a single
// participant notice into the meeting's public chat via Accessibility (AXUIElement),
// verifying a genuinely new outgoing sent message appears before reporting success.
//
// Usage:
//   macos-meeting-chat --capabilities
//   macos-meeting-chat --probe --client <zoom|teams> [--meeting-id <id>] [--title <title>]
//   macos-meeting-chat --post --client <zoom|teams> [--meeting-id <id>] [--title <title>] [--timeout-ms <ms>]
//     (reads UTF-8 notice text from stdin)
//
// Output: single JSON object on stdout. Never emits private chat contents.

import AppKit
import ApplicationServices
import Carbon
import Foundation

// MARK: - Protocol & CLI Parsing

enum Mode {
    case capabilities
    case probe
    case post
}

enum ClientKind: String {
    case zoom
    case teams

    var bundleIds: [String] {
        switch self {
        case .zoom:
            return ["us.zoom.xos"]
        case .teams:
            return ["com.microsoft.teams2", "com.microsoft.teams"]
        }
    }
}

struct Options {
    let mode: Mode
    let client: ClientKind?
    var meetingId: String?
    var title: String?
    let timeoutMs: Int
    let stdinJson: Bool
}

var focusRestoreApp: NSRunningApplication?
var touchedFocus = false

func restoreFocusIfNeeded() {
    guard touchedFocus, let prev = focusRestoreApp, !prev.isTerminated else { return }
    touchedFocus = false
    prev.activate(options: [.activateIgnoringOtherApps])
}

func isWindowMinimized(_ window: AXUIElement) -> Bool {
    var value: CFTypeRef?
    let err = AXUIElementCopyAttributeValue(window, kAXMinimizedAttribute as CFString, &value)
    if err == .success, let flag = value as? Bool {
        return flag
    }
    return false
}

func activateAndVerifyForeground(app: NSRunningApplication, window: AXUIElement) -> Bool {
    if isWindowMinimized(window) {
        AXUIElementSetAttributeValue(window, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
    }
    touchedFocus = true
    app.activate(options: [.activateIgnoringOtherApps])
    AXUIElementPerformAction(window, kAXRaiseAction as CFString)
    let deadline = Date().addingTimeInterval(0.35)
    while Date() < deadline {
        if app.isActive && !isWindowMinimized(window) {
            return true
        }
        usleep(25_000)
    }
    return app.isActive && !isWindowMinimized(window)
}

func emitJson(_ payload: [String: Any]) -> Never {
    restoreFocusIfNeeded()
    if let data = try? JSONSerialization.data(withJSONObject: payload, options: []),
       let line = String(data: data, encoding: .utf8) {
        print(line)
        fflush(stdout)
    } else {
        print("{\"status\":\"fallback\",\"reason\":\"chat_unavailable\"}")
        fflush(stdout)
    }
    exit(0)
}

func emitFallback(client: ClientKind, reason: String, detail: String? = nil) -> Never {
    var payload: [String: Any] = [
        "status": "fallback",
        "client": client.rawValue,
        "reason": reason,
    ]
    if let detail = detail, !detail.isEmpty {
        payload["detail"] = detail
    }
    emitJson(payload)
}

func emitProbe(client: ClientKind, state: String, windowCount: Int = 0) -> Never {
    emitJson([
        "status": "probe",
        "client": client.rawValue,
        "state": state,
        "windowCount": windowCount,
    ])
}

func parseArgs() -> Options {
    let args = Array(CommandLine.arguments.dropFirst())
    if args.contains("--capabilities") {
        return Options(
            mode: .capabilities,
            client: nil,
            meetingId: nil,
            title: nil,
            timeoutMs: 5000,
            stdinJson: false
        )
    }

    var mode: Mode?
    var client: ClientKind?
    var meetingId: String?
    var title: String?
    var timeoutMs = 5000
    var stdinJson = false

    var i = 0
    while i < args.count {
        let arg = args[i]
        switch arg {
        case "--probe":
            mode = .probe
        case "--post":
            mode = .post
        case "--stdin-json":
            stdinJson = true
        case "--client":
            if i + 1 < args.count {
                client = ClientKind(rawValue: args[i + 1].lowercased())
                i += 1
            }
        case "--meeting-id":
            if i + 1 < args.count {
                meetingId = args[i + 1]
                i += 1
            }
        case "--title":
            if i + 1 < args.count {
                title = args[i + 1]
                i += 1
            }
        case "--timeout-ms":
            if i + 1 < args.count, let parsed = Int(args[i + 1]), parsed > 0 {
                timeoutMs = min(max(parsed, 1000), 15000)
                i += 1
            }
        default:
            break
        }
        i += 1
    }

    guard let resolvedMode = mode, let resolvedClient = client else {
        fputs("Usage: macos-meeting-chat --capabilities | (--probe|--post) --client <zoom|teams>\n", stderr)
        exit(2)
    }
    return Options(
        mode: resolvedMode,
        client: resolvedClient,
        meetingId: meetingId,
        title: title,
        timeoutMs: timeoutMs,
        stdinJson: stdinJson
    )
}

struct StdinPayload {
    let notice: String
    let meetingId: String?
    let title: String?
}

func readStdinPayload(asJson: Bool) -> StdinPayload {
    let data = FileHandle.standardInput.readDataToEndOfFile()
    if asJson {
        if let obj = try? JSONSerialization.jsonObject(with: data, options: []) as? [String: Any] {
            let notice = (obj["notice"] as? String ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            let meetingId = (obj["meetingId"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            let title = (obj["title"] as? String)?.trimmingCharacters(in: .whitespacesAndNewlines)
            return StdinPayload(
                notice: notice,
                meetingId: (meetingId?.isEmpty == false) ? meetingId : nil,
                title: (title?.isEmpty == false) ? title : nil
            )
        }
        return StdinPayload(notice: "", meetingId: nil, title: nil)
    }
    let raw = String(data: data, encoding: .utf8) ?? ""
    return StdinPayload(
        notice: raw.trimmingCharacters(in: .whitespacesAndNewlines),
        meetingId: nil,
        title: nil
    )
}

// MARK: - String Normalization Helpers

func normalizeText(_ input: String) -> String {
    let folded = input
        .replacingOccurrences(of: "\u{2018}", with: "'")
        .replacingOccurrences(of: "\u{2019}", with: "'")
        .replacingOccurrences(of: "\u{201C}", with: "\"")
        .replacingOccurrences(of: "\u{201D}", with: "\"")
        .replacingOccurrences(of: "\u{00A0}", with: " ")
        .replacingOccurrences(of: "\u{200B}", with: "")
        .replacingOccurrences(of: "\u{FEFF}", with: "")
        .lowercased()
    let parts = folded.components(separatedBy: .whitespacesAndNewlines).filter { !$0.isEmpty }
    return parts.joined(separator: " ")
}

func digitsOnly(_ input: String) -> String {
    return String(input.unicodeScalars.filter { CharacterSet.decimalDigits.contains($0) })
}

func containsAny(_ haystack: String, _ needles: [String]) -> Bool {
    return needles.contains { haystack.contains($0) }
}

// MARK: - AXUIElement Helpers

func axCopyValue(_ element: AXUIElement, _ attribute: String) -> AnyObject? {
    var value: AnyObject?
    let err = AXUIElementCopyAttributeValue(element, attribute as CFString, &value)
    return err == .success ? value : nil
}

func axString(_ element: AXUIElement, _ attribute: String) -> String {
    guard let raw = axCopyValue(element, attribute) else { return "" }
    if let s = raw as? String { return s }
    if let attr = raw as? NSAttributedString { return attr.string }
    return ""
}

func axBool(_ element: AXUIElement, _ attribute: String, defaultValue: Bool = false) -> Bool {
    guard let raw = axCopyValue(element, attribute) else { return defaultValue }
    if let b = raw as? Bool { return b }
    if let n = raw as? NSNumber { return n.boolValue }
    return defaultValue
}

func axChildren(_ element: AXUIElement) -> [AXUIElement] {
    if let children = axCopyValue(element, kAXChildrenAttribute) as? [AXUIElement] {
        return children
    }
    return []
}

func axRole(_ element: AXUIElement) -> String {
    return axString(element, kAXRoleAttribute)
}

func axSubrole(_ element: AXUIElement) -> String {
    return axString(element, kAXSubroleAttribute)
}

func axIdentifier(_ element: AXUIElement) -> String {
    return axString(element, "AXIdentifier")
}

func axPlaceholder(_ element: AXUIElement) -> String {
    return axString(element, "AXPlaceholderValue")
}

func axLabelBlob(_ element: AXUIElement) -> String {
    let parts = [
        axString(element, kAXTitleAttribute),
        axString(element, kAXDescriptionAttribute),
        axString(element, kAXHelpAttribute),
        axPlaceholder(element),
        axIdentifier(element),
    ].filter { !$0.isEmpty }
    return normalizeText(parts.joined(separator: " "))
}

func axValueText(_ element: AXUIElement) -> String {
    let direct = axString(element, kAXValueAttribute)
    if !direct.isEmpty { return direct }
    if let countNum = axCopyValue(element, kAXNumberOfCharactersAttribute) as? NSNumber {
        let length = min(countNum.intValue, 4096)
        if length > 0 {
            var range = CFRange(location: 0, length: length)
            if let rangeVal = AXValueCreate(.cfRange, &range) {
                var result: AnyObject?
                if AXUIElementCopyParameterizedAttributeValue(
                    element,
                    kAXStringForRangeParameterizedAttribute as CFString,
                    rangeVal,
                    &result
                ) == .success, let str = result as? String {
                    return str
                }
            }
        }
    }
    return ""
}

func axFrame(_ element: AXUIElement) -> CGRect? {
    guard let posObj = axCopyValue(element, kAXPositionAttribute),
          let sizeObj = axCopyValue(element, kAXSizeAttribute),
          CFGetTypeID(posObj) == AXValueGetTypeID(),
          CFGetTypeID(sizeObj) == AXValueGetTypeID() else {
        return nil
    }
    var point = CGPoint.zero
    var size = CGSize.zero
    guard AXValueGetValue(posObj as! AXValue, .cgPoint, &point),
          AXValueGetValue(sizeObj as! AXValue, .cgSize, &size),
          size.width > 0, size.height > 0 else {
        return nil
    }
    return CGRect(origin: point, size: size)
}

func axEqual(_ a: AXUIElement, _ b: AXUIElement) -> Bool {
    return CFEqual(a, b)
}

struct AXNode {
    let element: AXUIElement
    let role: String
    let subrole: String
    let label: String
    let title: String
    let value: String
    let placeholder: String
    let enabled: Bool
    let depth: Int
    let inChatSubtree: Bool
    let isComposerDescendant: Bool
}

func isChatContainerLabel(_ label: String) -> Bool {
    return containsAny(label, [
        "meeting chat",
        "in-meeting chat",
        "chat pane",
        "chat panel",
        "chat messages",
        "message list",
        "chat list",
        "conversation",
    ]) || label == "chat"
}

func collectNodes(
    from root: AXUIElement,
    excludingSubtree excluded: AXUIElement? = nil,
    maxNodes: Int = 3500,
    maxDepth: Int = 28
) -> [AXNode] {
    var result: [AXNode] = []
    result.reserveCapacity(256)

    struct StackEntry {
        let element: AXUIElement
        let depth: Int
        let inChat: Bool
        let inExcluded: Bool
    }

    var queue: [StackEntry] = [StackEntry(element: root, depth: 0, inChat: false, inExcluded: false)]
    var head = 0

    while head < queue.count && result.count < maxNodes {
        let current = queue[head]
        head += 1

        let isExcluded = current.inExcluded || (excluded != nil && axEqual(current.element, excluded!))
        let role = axRole(current.element)
        let subrole = axSubrole(current.element)
        let title = axString(current.element, kAXTitleAttribute)
        let placeholder = axPlaceholder(current.element)
        let label = axLabelBlob(current.element)
        let enabled = axBool(current.element, kAXEnabledAttribute, defaultValue: true)

        // Only read value on text/button/menu controls to keep traversal fast.
        let shouldReadValue = [
            "AXStaticText", "AXTextArea", "AXTextField", "AXPopUpButton", "AXMenuButton", "AXComboBox",
        ].contains(role)
        let value = shouldReadValue ? axValueText(current.element) : ""
        let inChat = current.inChat || isChatContainerLabel(label)

        result.append(AXNode(
            element: current.element,
            role: role,
            subrole: subrole,
            label: label,
            title: title,
            value: value,
            placeholder: placeholder,
            enabled: enabled,
            depth: current.depth,
            inChatSubtree: inChat,
            isComposerDescendant: isExcluded
        ))

        if current.depth < maxDepth {
            let children = axChildren(current.element)
            for child in children {
                if queue.count >= maxNodes * 2 { break }
                queue.append(StackEntry(
                    element: child,
                    depth: current.depth + 1,
                    inChat: inChat,
                    inExcluded: isExcluded
                ))
            }
        }
    }

    return result
}

// MARK: - Window Classification (Zoom & Teams)

struct RunningTarget {
    let app: NSRunningApplication
    let axApp: AXUIElement
}

func findRunningTargets(for client: ClientKind) -> [RunningTarget] {
    var targets: [RunningTarget] = []
    var seenPids = Set<pid_t>()
    for bundleId in client.bundleIds {
        for app in NSRunningApplication.runningApplications(withBundleIdentifier: bundleId) {
            if app.isTerminated || seenPids.contains(app.processIdentifier) { continue }
            seenPids.insert(app.processIdentifier)
            let axApp = AXUIElementCreateApplication(app.processIdentifier)
            targets.append(RunningTarget(app: app, axApp: axApp))
        }
    }
    return targets
}

func appWindows(for target: RunningTarget, client: ClientKind) -> [AXUIElement] {
    // Wake Chromium/CEF accessibility trees for Teams and Zoom Workplace 6.x chat webviews.
    AXUIElementSetAttributeValue(target.axApp, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    var windows = (axCopyValue(target.axApp, kAXWindowsAttribute) as? [AXUIElement]) ?? []
    if windows.isEmpty || windows.allSatisfy({ axChildren($0).isEmpty }) {
        usleep(250_000)
        windows = (axCopyValue(target.axApp, kAXWindowsAttribute) as? [AXUIElement]) ?? windows
    }
    return windows
}

func wakeEmbeddedWebViewsIfNeeded(_ target: RunningTarget, window: AXUIElement, nodes: [AXNode], client: ClientKind) -> [AXNode] {
    let hasEmptyWebArea = nodes.contains { $0.role == "AXWebArea" && axChildren($0.element).isEmpty }
    // New Microsoft Teams on macOS embeds WebKit/WebView2 whose DOM stays hidden
    // behind ~11 AppKit shell nodes until AXEnhancedUserInterface is enabled.
    let teamsShellOnly = client == .teams && nodes.count <= 25
    guard hasEmptyWebArea || teamsShellOnly else { return nodes }
    AXUIElementSetAttributeValue(target.axApp, "AXManualAccessibility" as CFString, kCFBooleanTrue)
    AXUIElementSetAttributeValue(target.axApp, "AXEnhancedUserInterface" as CFString, kCFBooleanTrue)
    usleep(350_000)
    return collectNodes(from: window)
}

enum WindowState {
    case joined
    case lobby
    case chatPopout
    case other
}

struct ClassifiedWindow {
    let target: RunningTarget
    let window: AXUIElement
    let title: String
    let state: WindowState
    let nodes: [AXNode]
}

func isInteractiveButton(_ node: AXNode) -> Bool {
    return ["AXButton", "AXCheckBox", "AXRadioButton", "AXMenuButton", "AXPopUpButton"].contains(node.role)
}

func classifyZoomWindow(_ title: String, nodes: [AXNode]) -> WindowState {
    let normTitle = normalizeText(title)

    // Popped-out Zoom Meeting Chat window
    if (normTitle == "chat" || normTitle == "meeting chat" || normTitle.hasPrefix("zoom chat") || normTitle.contains("meeting chat")) {
        let hasComposer = nodes.contains { isChatComposerNode($0, client: .zoom) }
        if hasComposer { return .chatPopout }
    }

    // Main Zoom launcher / settings windows are never an active call.
    if ["zoom", "zoom workplace", "zoom.us", "settings", "preferences", "sign in"].contains(normTitle) {
        return .other
    }

    let allText = nodes.map { normalizeText($0.label + " " + $0.value) }.joined(separator: " ")

    let hasLeaveOrEnd = nodes.contains { node in
        isInteractiveButton(node) && containsAny(node.label, [
            "leave meeting", "end meeting", "leave", "end call",
        ]) && !containsAny(node.label, ["leave waiting room", "leave computer audio"])
    }

    let isWaitingRoom = containsAny(allText, [
        "waiting for the host",
        "waiting room",
        "please wait, the meeting host will let you in",
        "host will let you in soon",
        "wait for the host to start",
        "join a meeting",
    ]) || nodes.contains { isInteractiveButton($0) && $0.label.contains("leave waiting room") }

    if isWaitingRoom && !hasLeaveOrEnd {
        return .lobby
    }

    var callControlSignals = 0
    if nodes.contains(where: { isInteractiveButton($0) && containsAny($0.label, ["mute", "unmute", "audio"]) }) {
        callControlSignals += 1
    }
    if nodes.contains(where: { isInteractiveButton($0) && containsAny($0.label, ["participants", "security", "meeting info"]) }) {
        callControlSignals += 1
    }
    if nodes.contains(where: { isInteractiveButton($0) && containsAny($0.label, ["chat", "share", "share screen", "reactions", "more"]) }) {
        callControlSignals += 1
    }

    if hasLeaveOrEnd && callControlSignals >= 1 {
        return .joined
    }
    if normTitle.contains("zoom meeting") && callControlSignals >= 2 {
        return .joined
    }
    // Zoom Workplace 6.x auto-hides the bottom toolbar after a few seconds of
    // inactivity, removing Mute/End/Participants from the AX tree while keeping
    // the "Zoom Meeting" title, disabled window Close button, and in-meeting chrome.
    let hasDisabledCloseButton = nodes.contains { $0.subrole == "AXCloseButton" && !$0.enabled }
    let hasInMeetingChrome = nodes.contains {
        containsAny($0.label, [
            "meeting chat tab control",
            "chat list",
            "message everyone",
            "who can see your messages",
            "upgrade to zoom pro",
            "meetingtopbarinfobutton",
            "open meeting security",
        ])
    }
    if (normTitle == "zoom meeting" || normTitle.contains("zoom meeting"))
        && !isWaitingRoom
        && (hasDisabledCloseButton || hasInMeetingChrome) {
        return .joined
    }
    return .other
}

func classifyTeamsWindow(_ title: String, nodes: [AXNode]) -> WindowState {
    let allText = nodes.map { normalizeText($0.label + " " + $0.value) }.joined(separator: " ")

    let hasLeaveButton = nodes.contains { node in
        isInteractiveButton(node) && containsAny(node.label, [
            "leave", "hang up", "leave call", "end call", "leave meeting",
        ]) && !containsAny(node.label, ["leave chat", "leave team", "leave channel"])
    }

    let isPreJoinOrLobby = containsAny(allText, [
        "choose your video and audio",
        "someone in the meeting should let you in",
        "waiting in the lobby",
        "waiting in lobby",
        "we've let people in the meeting know",
        "when the meeting starts, we'll let people know",
    ]) || nodes.contains { isInteractiveButton($0) && $0.label == "join now" }

    if isPreJoinOrLobby && !hasLeaveButton {
        return .lobby
    }

    // Exclude the main Teams hub window (which has the left app rail: Activity, Calendar,
    // Calls, Teams) even if it shows a compact PiP call banner with Mute/Leave, so we never
    // confuse standalone 1:1 DMs or channels with the joined meeting conversation.
    var railSignals = 0
    for railKey in ["activity", "calendar", "calls", "teams"] {
        if nodes.contains(where: {
            isInteractiveButton($0) && ($0.label == railKey || $0.label.hasPrefix("\(railKey) ") || $0.label.hasPrefix("\(railKey),"))
        }) {
            railSignals += 1
        }
    }
    let hasMeetingChatHeading = nodes.contains {
        ($0.role == "AXHeading" || $0.role == "AXStaticText") && $0.label.contains("meeting chat")
    }
    if railSignals >= 3 && !hasMeetingChatHeading {
        return .other
    }

    var callControls = 0
    if nodes.contains(where: { isInteractiveButton($0) && containsAny($0.label, ["mute", "unmute", "mic", "microphone"]) }) {
        callControls += 1
    }
    if nodes.contains(where: { isInteractiveButton($0) && containsAny($0.label, ["camera", "video", "turn camera"]) }) {
        callControls += 1
    }
    if nodes.contains(where: { isInteractiveButton($0) && containsAny($0.label, ["people", "participants", "chat", "conversation", "share", "raise"]) }) {
        callControls += 1
    }

    if hasLeaveButton && callControls >= 1 {
        return .joined
    }
    return .other
}

func inspectClient(_ client: ClientKind, meetingId: String?, title: String?) -> (
    joined: [ClassifiedWindow],
    lobby: [ClassifiedWindow],
    chatPopouts: [ClassifiedWindow]
) {
    let targets = findRunningTargets(for: client)
    var joined: [ClassifiedWindow] = []
    var lobby: [ClassifiedWindow] = []
    var popouts: [ClassifiedWindow] = []

    for target in targets {
        for window in appWindows(for: target, client: client) {
            let winTitle = axString(window, kAXTitleAttribute)
            var nodes = collectNodes(from: window)
            if client == .teams {
                nodes = wakeEmbeddedWebViewsIfNeeded(target, window: window, nodes: nodes, client: .teams)
            }
            let state: WindowState = (client == .zoom)
                ? classifyZoomWindow(winTitle, nodes: nodes)
                : classifyTeamsWindow(winTitle, nodes: nodes)
            let classified = ClassifiedWindow(
                target: target,
                window: window,
                title: winTitle,
                state: state,
                nodes: nodes
            )
            switch state {
            case .joined:
                joined.append(classified)
            case .lobby:
                lobby.append(classified)
            case .chatPopout:
                popouts.append(classified)
            case .other:
                break
            }
        }
    }

    // Disambiguate multiple joined windows using calendar meeting ID or title when available.
    if joined.count > 1 {
        let idDigits = meetingId.map(digitsOnly) ?? ""
        let normTitle = title.map(normalizeText) ?? ""
        let filtered = joined.filter { cw in
            let winNorm = normalizeText(cw.title)
            if !idDigits.isEmpty && idDigits.count >= 6 {
                if digitsOnly(cw.title).contains(idDigits) { return true }
                if cw.nodes.contains(where: { digitsOnly($0.label + " " + $0.value).contains(idDigits) }) {
                    return true
                }
            }
            if !normTitle.isEmpty && normTitle.count >= 3 && winNorm.contains(normTitle) {
                return true
            }
            return false
        }
        if filtered.count == 1 {
            joined = filtered
        }
    }

    return (joined, lobby, popouts)
}

// MARK: - Chat Controls, Public Target Verification, Draft Check, & Send Verification

func isSearchField(_ node: AXNode) -> Bool {
    return containsAny(node.label, ["search", "find", "filter", "look up", "participant"])
        || node.subrole == "AXSearchField"
}

func isChatComposerNode(_ node: AXNode, client: ClientKind) -> Bool {
    guard ["AXTextArea", "AXTextField"].contains(node.role) else { return false }
    if isSearchField(node) { return false }

    let combined = normalizeText(node.label + " " + node.placeholder)
    let explicitComposerPhrases = [
        "type message here",
        "type a message",
        "type a new message",
        "send a message",
        "message everyone",
        "write a message",
        "enter message",
        "chat message",
        "message to",
        "message host",
    ]
    if containsAny(combined, explicitComposerPhrases) { return true }
    if node.inChatSubtree && node.role == "AXTextArea" { return true }
    if client == .zoom && node.role == "AXTextArea" && containsAny(combined, ["message", "chat", "everyone"]) {
        return true
    }
    if client == .teams && containsAny(combined, ["message", "chat", "reply"]) && !combined.contains("search") {
        return true
    }
    return false
}

func findChatComposer(in nodes: [AXNode], client: ClientKind) -> AXNode? {
    // Prefer enabled text areas inside chat subtree first.
    let candidates = nodes.filter { isChatComposerNode($0, client: client) }
    if let best = candidates.first(where: { $0.enabled && $0.inChatSubtree }) { return best }
    if let best = candidates.first(where: { $0.enabled }) { return best }
    return candidates.first
}

func findChatToggleButton(in nodes: [AXNode], client: ClientKind) -> AXNode? {
    return nodes.first { node in
        guard isInteractiveButton(node) else { return false }
        let label = node.label
        if containsAny(label, [
            "save chat", "more chat", "chat settings", "chat options",
            "close chat", "hide chat", "pop out", "leave chat", "ai chat",
        ]) {
            return false
        }
        if label == "chat" || label == "meeting chat" || label == "open chat" || label == "show chat"
            || label == "show conversation" || label == "open meeting chat"
            || label.contains("open chat panel")
            || label.hasPrefix("chat,") || label.hasPrefix("chat ") {
            return true
        }
        if client == .teams && containsAny(label, ["show conversation", "meeting chat", "chat"])
            && !containsAny(label, ["new chat", "copilot", "unread", "team chat"]) {
            return true
        }
        return false
    }
}

func detectChatDisabled(in nodes: [AXNode]) -> Bool {
    for node in nodes {
        let text = normalizeText(node.label + " " + node.value)
        if containsAny(text, [
            "chat is disabled",
            "chat has been disabled",
            "chat is turned off",
            "chat is off for this meeting",
            "only host can chat",
            "chat is not available",
            "chat isn't available",
            "host disabled chat",
            "meeting chat is muted",
        ]) {
            return true
        }
    }
    return false
}

func isPublicEveryoneLabel(_ text: String) -> Bool {
    let norm = normalizeText(text)
    guard norm.contains("everyone") else { return false }
    if containsAny(norm, ["waiting room", "host", "panelist", "direct", "private"]) {
        return false
    }
    return true
}

func isPrivateOrRestrictedRecipient(_ text: String) -> Bool {
    let norm = normalizeText(text)
    if norm.isEmpty { return false }
    if isPublicEveryoneLabel(norm) { return false }
    if norm.hasPrefix("message ") && !norm.hasPrefix("message everyone") && !norm.hasPrefix("message here") {
        return true
    }
    return containsAny(norm, [
        "direct message",
        "private",
        "waiting room",
        "host and panelists",
        "hosts and panelists",
        "host only",
        "to: host",
        "message host",
    ])
}

func findZoomRecipientSelector(in nodes: [AXNode]) -> AXNode? {
    return nodes.first { node in
        guard ["AXPopUpButton", "AXMenuButton", "AXButton", "AXComboBox"].contains(node.role) else {
            return false
        }
        let text = normalizeText(node.label + " " + node.value)
        if containsAny(text, ["mute", "allow", "admit", "remove", "who can see your messages"]) {
            return false
        }
        if node.inChatSubtree && containsAny(text, ["everyone", "to:", "send to", "chat with"]) {
            return true
        }
        return containsAny(text, [
            "direct message",
            "waiting room",
            "host and panelists",
            "hosts and panelists",
            "send to",
            "to:",
        ])
    }
}

func findZoomEveryoneTab(in nodes: [AXNode]) -> AXNode? {
    return nodes.first { node in
        guard node.inChatSubtree,
              ["AXUnknown", "AXRadioButton", "AXButton"].contains(node.role) else {
            return false
        }
        let text = normalizeText(node.label + " " + node.value)
        return (text == "everyone" || text.hasPrefix("everyone,") || text.hasPrefix("everyone "))
            && isPublicEveryoneLabel(text)
    }
}

func ensureZoomPublicDestination(
    root: AXUIElement,
    axApp: AXUIElement,
    nodes: [AXNode],
    composer: AXNode
) -> (ok: Bool, reason: String?) {
    let composerHint = normalizeText(composer.label + " " + composer.placeholder)

    // Zoom Workplace 6.x uses tabs in the meeting chat panel ("everyone, selected, 1 of 2"
    // vs DM tabs where composer says "message <person>").
    if let everyoneTab = findZoomEveryoneTab(in: nodes) {
        let tabText = normalizeText(everyoneTab.label + " " + everyoneTab.value)
        if tabText.contains("selected") && isPublicEveryoneLabel(composerHint) {
            return (true, nil)
        }
        if everyoneTab.enabled {
            AXUIElementPerformAction(everyoneTab.element, kAXPressAction as CFString)
            usleep(250_000)
            let updatedNodes = collectNodes(from: root, maxNodes: 3500, maxDepth: 28)
            if let refreshedComposer = findChatComposer(in: updatedNodes, client: .zoom) {
                let refreshedHint = normalizeText(refreshedComposer.label + " " + refreshedComposer.placeholder)
                if isPublicEveryoneLabel(refreshedHint) {
                    return (true, nil)
                }
            }
        }
        return (false, "private_chat_only")
    }

    guard let selector = findZoomRecipientSelector(in: nodes) else {
        if isPrivateOrRestrictedRecipient(composerHint) {
            return (false, "private_chat_only")
        }
        if isPublicEveryoneLabel(composerHint) {
            return (true, nil)
        }
        return (false, "private_chat_only")
    }

    let selectorText = normalizeText(selector.label + " " + selector.value)
    if isPublicEveryoneLabel(selectorText) && !isPrivateOrRestrictedRecipient(composerHint) {
        return (true, nil)
    }

    // Selector exists but isn't set to public Everyone — try switching to Everyone cleanly.
    guard selector.enabled else {
        return (false, "private_chat_only")
    }

    AXUIElementPerformAction(selector.element, kAXPressAction as CFString)
    usleep(250_000)

    var scanRoots: [AXUIElement] = [selector.element, root]
    if let appWindows = axCopyValue(axApp, kAXWindowsAttribute) as? [AXUIElement] {
        scanRoots.append(contentsOf: appWindows)
    }
    var everyoneItem: AXNode?
    for scanRoot in scanRoots {
        let menuNodes = collectNodes(from: scanRoot, maxNodes: 3500, maxDepth: 28)
        if let found = menuNodes.first(where: { node in
            guard ["AXMenuItem", "AXButton", "AXCell", "AXRow"].contains(node.role), node.enabled else {
                return false
            }
            let text = normalizeText(node.label + " " + node.value)
            return isPublicEveryoneLabel(text)
        }) {
            everyoneItem = found
            break
        }
    }

    guard let item = everyoneItem else {
        // Close menu cleanly with Escape if CGEvent is allowed.
        if CGPreflightPostEventAccess() {
            sendKey(keyCode: CGKeyCode(kVK_Escape), flags: [])
        }
        return (false, "private_chat_only")
    }

    AXUIElementPerformAction(item.element, kAXPressAction as CFString)
    usleep(250_000)

    // Re-verify selector now reads public Everyone.
    let updatedNodes = collectNodes(from: root, maxNodes: 3500, maxDepth: 28)
    if let refreshed = findZoomRecipientSelector(in: updatedNodes) {
        let refreshedText = normalizeText(refreshed.label + " " + refreshed.value)
        if isPublicEveryoneLabel(refreshedText) {
            return (true, nil)
        }
    }
    return (false, "private_chat_only")
}

func collectSubtreeText(_ element: AXUIElement, maxDepth: Int = 10, maxNodes: Int = 120) -> String {
    var parts: [String] = []
    var queue: [(AXUIElement, Int)] = [(element, 0)]
    var head = 0
    while head < queue.count && head < maxNodes {
        let (el, depth) = queue[head]
        head += 1
        if depth > 0 {
            let role = axRole(el)
            if role == "AXStaticText" || role == "AXTextArea" || role == "AXTextField" {
                let text = axValueText(el).trimmingCharacters(in: .whitespacesAndNewlines)
                if !text.isEmpty { parts.append(text) }
            }
        }
        if depth < maxDepth {
            for child in axChildren(el) {
                if queue.count >= maxNodes { break }
                queue.append((child, depth + 1))
            }
        }
    }
    return parts.joined(separator: " ").trimmingCharacters(in: .whitespacesAndNewlines)
}

func composerDraftText(_ composer: AXUIElement) -> String {
    var raw = axValueText(composer).trimmingCharacters(in: .whitespacesAndNewlines)
    if raw.isEmpty {
        // Chromium/WebView contenteditable textboxes can expose text on nested AXStaticText nodes.
        raw = collectSubtreeText(composer)
    }
    if raw.isEmpty { return "" }
    let placeholder = axPlaceholder(composer).trimmingCharacters(in: .whitespacesAndNewlines)
    if !placeholder.isEmpty && normalizeText(raw) == normalizeText(placeholder) {
        return ""
    }
    let cleaned = raw
        .replacingOccurrences(of: "\u{200B}", with: "")
        .replacingOccurrences(of: "\u{FEFF}", with: "")
        .trimmingCharacters(in: .whitespacesAndNewlines)
    return cleaned
}

func countNoticeOccurrences(
    in root: AXUIElement,
    excludingComposer composer: AXUIElement,
    normalizedNotice: String
) -> (count: Int, failureCount: Int) {
    let nodes = collectNodes(from: root, excludingSubtree: composer, maxNodes: 3500, maxDepth: 28)
    var count = 0
    var failureCount = 0

    for node in nodes {
        if node.isComposerDescendant { continue }
        // Never count editable text areas/fields so a re-mounted composer cannot false-positive.
        if node.role == "AXButton" {
            if node.inChatSubtree && containsAny(node.label, ["retry sending", "resend", "try again"]) {
                failureCount += 1
            }
            continue
        }
        guard ["AXStaticText", "AXCell", "AXGroup"].contains(node.role) else {
            continue
        }
        if node.role == "AXGroup" && !axChildren(node.element).isEmpty {
            continue
        }
        let text = normalizeText(node.value.isEmpty ? node.label : node.value)
        if text.isEmpty { continue }
        if text.contains(normalizedNotice) {
            count += 1
        }
        if containsAny(text, [
            "failed to send",
            "not sent",
            "couldn't send",
            "could not send",
            "message failed",
            "sending...",
            "retry sending",
        ]) {
            failureCount += 1
        }
    }

    return (count, failureCount)
}

func findSendButton(in nodes: [AXNode]) -> AXNode? {
    let candidates = nodes.filter { node in
        guard node.role == "AXButton", node.enabled else { return false }
        let label = node.label
        if containsAny(label, [
            "send to",
            "send chat",
            "send invitation",
            "send report",
            "file",
            "emoji",
            "reaction",
            "gif",
            "sticker",
            "attachment",
            "feedback",
        ]) {
            return false
        }
        return label == "send"
            || label == "send message"
            || label == "send now"
            || label.hasPrefix("send (")
            || label.hasPrefix("send,")
    }
    return candidates.first(where: { $0.inChatSubtree }) ?? candidates.first
}

// MARK: - Input & Clipboard Preservation

struct SavedPasteboardItem {
    let types: [(NSPasteboard.PasteboardType, Data)]
}

func savePasteboard() -> [SavedPasteboardItem] {
    let pb = NSPasteboard.general
    guard let items = pb.pasteboardItems else { return [] }
    return items.map { item in
        var entries: [(NSPasteboard.PasteboardType, Data)] = []
        for type in item.types {
            if let data = item.data(forType: type) {
                entries.append((type, data))
            }
        }
        return SavedPasteboardItem(types: entries)
    }
}

func restorePasteboard(_ saved: [SavedPasteboardItem]) {
    let pb = NSPasteboard.general
    pb.clearContents()
    guard !saved.isEmpty else { return }
    var newItems: [NSPasteboardItem] = []
    for entry in saved {
        let item = NSPasteboardItem()
        for (type, data) in entry.types {
            item.setData(data, forType: type)
        }
        newItems.append(item)
    }
    pb.writeObjects(newItems)
}

func sendKey(keyCode: CGKeyCode, flags: CGEventFlags) {
    guard let source = CGEventSource(stateID: .hidSystemState),
          let keyDown = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: true),
          let keyUp = CGEvent(keyboardEventSource: source, virtualKey: keyCode, keyDown: false) else {
        return
    }
    keyDown.flags = flags
    keyUp.flags = flags
    keyDown.post(tap: .cghidEventTap)
    usleep(30_000)
    keyUp.post(tap: .cghidEventTap)
}

func clickCenter(of element: AXUIElement) {
    guard let rect = axFrame(element),
          let source = CGEventSource(stateID: .hidSystemState) else { return }
    let point = CGPoint(x: rect.midX, y: rect.midY)
    if let down = CGEvent(mouseEventSource: source, mouseType: .leftMouseDown, mouseCursorPosition: point, mouseButton: .left),
       let up = CGEvent(mouseEventSource: source, mouseType: .leftMouseUp, mouseCursorPosition: point, mouseButton: .left) {
        down.post(tap: .cghidEventTap)
        usleep(25_000)
        up.post(tap: .cghidEventTap)
    }
}

func insertNoticeIntoComposer(
    _ composer: AXUIElement,
    chatRoot: AXUIElement,
    notice: String,
    targetApp: NSRunningApplication,
    normalizedNotice: String
) -> Bool {
    // 1. Prefer direct AXValue insertion without stealing focus or touching clipboard.
    AXUIElementSetAttributeValue(composer, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    let setErr = AXUIElementSetAttributeValue(composer, kAXValueAttribute as CFString, notice as CFTypeRef)
    if setErr == .success {
        usleep(120_000)
        if normalizeText(composerDraftText(composer)).contains(normalizedNotice) {
            return true
        }
        // Clear any partial write before falling back to paste.
        AXUIElementSetAttributeValue(composer, kAXValueAttribute as CFString, "" as CFTypeRef)
    }

    // 2. Fallback: activate target app, raise the chat window, focus composer, paste via saved/restored clipboard.
    guard CGPreflightPostEventAccess() else {
        return false
    }

    let savedClipboard = savePasteboard()
    defer {
        restorePasteboard(savedClipboard)
    }

    guard activateAndVerifyForeground(app: targetApp, window: chatRoot) else {
        return false
    }
    AXUIElementSetAttributeValue(composer, kAXFocusedAttribute as CFString, kCFBooleanTrue)
    clickCenter(of: composer)
    usleep(100_000)

    guard targetApp.isActive else {
        return false
    }

    // Re-check right before pasting so we never overwrite a draft that appeared.
    if !composerDraftText(composer).isEmpty {
        return false
    }

    let pb = NSPasteboard.general
    pb.clearContents()
    pb.setString(notice, forType: .string)

    sendKey(keyCode: CGKeyCode(kVK_ANSI_V), flags: .maskCommand)
    usleep(200_000)

    return normalizeText(composerDraftText(composer)).contains(normalizedNotice)
}

// MARK: - Main Entrypoint

var options = parseArgs()

if options.mode == .capabilities {
    print("meeting-chat-v1")
    fflush(stdout)
    exit(0)
}

guard let client = options.client else {
    exit(2)
}

if !AXIsProcessTrusted() {
    if options.mode == .probe {
        emitProbe(client: client, state: "permission_denied", windowCount: 0)
    } else {
        emitFallback(client: client, reason: "permission_denied")
    }
}

let stdinPayload = (options.stdinJson || options.mode == .post)
    ? readStdinPayload(asJson: options.stdinJson)
    : StdinPayload(notice: "", meetingId: nil, title: nil)
if options.meetingId == nil { options.meetingId = stdinPayload.meetingId }
if options.title == nil { options.title = stdinPayload.title }

// Probe mode is strictly read-only and never changes window focus.
if options.mode == .probe {
    let inspection = inspectClient(client, meetingId: options.meetingId, title: options.title)
    if inspection.joined.count > 1 {
        emitProbe(client: client, state: "ambiguous", windowCount: inspection.joined.count)
    }
    if inspection.joined.count == 1 {
        emitProbe(client: client, state: "joined", windowCount: 1)
    }
    if !inspection.lobby.isEmpty {
        emitProbe(client: client, state: "lobby", windowCount: inspection.lobby.count)
    }
    emitProbe(client: client, state: "not_in_meeting", windowCount: 0)
}

// Post mode
let notice = stdinPayload.notice
let normalizedNotice = normalizeText(notice)
if normalizedNotice.isEmpty {
    emitFallback(client: client, reason: "chat_unavailable", detail: "empty_notice")
}

focusRestoreApp = NSWorkspace.shared.frontmostApplication

let inspection = inspectClient(client, meetingId: options.meetingId, title: options.title)
if inspection.joined.count > 1 {
    emitFallback(client: client, reason: "ambiguous_meeting")
}
guard let meeting = inspection.joined.first else {
    if !inspection.lobby.isEmpty {
        emitFallback(client: client, reason: "lobby_waiting")
    }
    emitFallback(client: client, reason: "no_active_meeting")
}

// Resolve chat container (in-window chat pane or Zoom's popped-out chat window).
var chatRoot: AXUIElement = meeting.window
var chatNodes: [AXNode] = wakeEmbeddedWebViewsIfNeeded(meeting.target, window: meeting.window, nodes: meeting.nodes, client: client)
var composer: AXNode? = findChatComposer(in: chatNodes, client: client)

if composer == nil, client == .zoom, inspection.chatPopouts.count == 1 {
    let popout = inspection.chatPopouts[0]
    if let popoutComposer = findChatComposer(in: popout.nodes, client: .zoom) {
        chatRoot = popout.window
        chatNodes = popout.nodes
        composer = popoutComposer
    }
}

// If chat pane isn't open yet, press the in-call Chat toggle button.
if composer == nil {
    if detectChatDisabled(in: chatNodes) {
        emitFallback(client: client, reason: "chat_disabled")
    }
    var chatButton = findChatToggleButton(in: chatNodes, client: client)
    if chatButton == nil {
        // Zoom hides its bottom toolbar until the meeting window is brought forward.
        touchedFocus = true
        meeting.target.app.activate(options: [.activateIgnoringOtherApps])
        usleep(200_000)
        chatNodes = collectNodes(from: meeting.window)
        composer = findChatComposer(in: chatNodes, client: client)
        chatButton = findChatToggleButton(in: chatNodes, client: client)
    }

    if composer == nil {
        if let button = chatButton {
            if !button.enabled {
                emitFallback(client: client, reason: "chat_disabled")
            }
            AXUIElementPerformAction(button.element, kAXPressAction as CFString)
        } else if client == .zoom && CGPreflightPostEventAccess() {
            // Zoom's bottom toolbar can stay auto-hidden when inactive; Shift+Cmd+H opens chat.
            if activateAndVerifyForeground(app: meeting.target.app, window: meeting.window) {
                sendKey(keyCode: CGKeyCode(kVK_ANSI_H), flags: [.maskCommand, .maskShift])
            } else {
                emitFallback(client: client, reason: "chat_unavailable", detail: "window_activation_failed")
            }
        } else {
            emitFallback(client: client, reason: "chat_unavailable", detail: "chat_button_not_found")
        }

        let openDeadline = Date().addingTimeInterval(2.0)
        while Date() < openDeadline {
            usleep(180_000)
            chatNodes = wakeEmbeddedWebViewsIfNeeded(
                meeting.target,
                window: meeting.window,
                nodes: collectNodes(from: meeting.window),
                client: client
            )
            if let found = findChatComposer(in: chatNodes, client: client) {
                chatRoot = meeting.window
                composer = found
                break
            }
            if client == .zoom {
                let recheck = inspectClient(.zoom, meetingId: options.meetingId, title: options.title)
                if recheck.chatPopouts.count == 1,
                   let found = findChatComposer(in: recheck.chatPopouts[0].nodes, client: .zoom) {
                    chatRoot = recheck.chatPopouts[0].window
                    chatNodes = recheck.chatPopouts[0].nodes
                    composer = found
                    break
                }
            }
            if detectChatDisabled(in: chatNodes) {
                emitFallback(client: client, reason: "chat_disabled")
            }
        }
    }
}

guard var resolvedComposer = composer else {
    if detectChatDisabled(in: chatNodes) {
        emitFallback(client: client, reason: "chat_disabled")
    }
    emitFallback(client: client, reason: "chat_unavailable", detail: "composer_not_found")
}

if !resolvedComposer.enabled || detectChatDisabled(in: chatNodes) {
    emitFallback(client: client, reason: "chat_disabled")
}

// Verify Zoom public "Everyone" target before touching the composer.
if client == .zoom {
    let destCheck = ensureZoomPublicDestination(
        root: chatRoot,
        axApp: meeting.target.axApp,
        nodes: chatNodes,
        composer: resolvedComposer
    )
    if !destCheck.ok {
        emitFallback(client: client, reason: destCheck.reason ?? "private_chat_only")
    }
    chatNodes = collectNodes(from: chatRoot)
    if let refreshed = findChatComposer(in: chatNodes, client: .zoom) {
        resolvedComposer = refreshed
    }
}

// Never clobber an unsent user draft.
if !composerDraftText(resolvedComposer.element).isEmpty {
    emitFallback(client: client, reason: "draft_present")
}

// Snapshot baseline matching messages BEFORE posting so old identical messages never count.
let baseline = countNoticeOccurrences(
    in: chatRoot,
    excludingComposer: resolvedComposer.element,
    normalizedNotice: normalizedNotice
)

let inserted = insertNoticeIntoComposer(
    resolvedComposer.element,
    chatRoot: chatRoot,
    notice: notice,
    targetApp: meeting.target.app,
    normalizedNotice: normalizedNotice
)
if !inserted {
    // If a draft was found right before paste, report draft_present.
    if !composerDraftText(resolvedComposer.element).isEmpty {
        emitFallback(client: client, reason: "draft_present")
    }
    emitFallback(client: client, reason: "chat_unavailable", detail: "insert_failed")
}

// Submit the message via Send button or Return key.
let preSendNodes = collectNodes(from: chatRoot)
var submitted = false
if let sendBtn = findSendButton(in: preSendNodes) {
    submitted = AXUIElementPerformAction(sendBtn.element, kAXPressAction as CFString) == .success
}
if !submitted && CGPreflightPostEventAccess() {
    if activateAndVerifyForeground(app: meeting.target.app, window: chatRoot) {
        AXUIElementSetAttributeValue(resolvedComposer.element, kAXFocusedAttribute as CFString, kCFBooleanTrue)
        sendKey(keyCode: CGKeyCode(kVK_Return), flags: [])
        submitted = true
    }
}
if !submitted {
    // Clean up inserted text since we couldn't submit.
    AXUIElementSetAttributeValue(resolvedComposer.element, kAXValueAttribute as CFString, "" as CFTypeRef)
    emitFallback(client: client, reason: "chat_unavailable", detail: "send_unavailable")
}

// Verify a NEW outgoing sent message appears in the chat list with no new failure indicator.
let verifyWindowSec = max(2.0, min(Double(options.timeoutMs) / 1000.0, 5.0))
let verifyDeadline = Date().addingTimeInterval(verifyWindowSec)

while Date() < verifyDeadline {
    usleep(220_000)
    let after = countNoticeOccurrences(
        in: chatRoot,
        excludingComposer: resolvedComposer.element,
        normalizedNotice: normalizedNotice
    )
    let composerCleared = composerDraftText(resolvedComposer.element).isEmpty
    if after.count > baseline.count && after.failureCount <= baseline.failureCount && composerCleared {
        emitJson([
            "status": "posted",
            "client": client.rawValue,
        ])
    }
}

// We submitted the message but couldn't confirm it appeared as sent — tell user to check chat first.
emitFallback(client: client, reason: "delivery_uncertain")
