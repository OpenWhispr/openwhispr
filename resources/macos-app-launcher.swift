import AppKit
import ApplicationServices
import Foundation

struct CatalogEntry: Encodable {
    let path: String
    let filename: String
    let stem: String
    let bundleId: String?
    let displayName: String?
    let bundleName: String?
    let localizedNames: [String]
}

struct LaunchResponse: Encodable {
    let ok: Bool
    let error: String?
    let pid: Int32?
    let localizedName: String?
    let bundleId: String?
}

func emitJSON<T: Encodable>(_ value: T, exitCode: Int32 = 0) -> Never {
    let encoder = JSONEncoder()
    if let data = try? encoder.encode(value), let text = String(data: data, encoding: .utf8) {
        print(text)
    } else {
        print("{\"ok\":false,\"error\":\"json_encode_failed\"}")
    }
    fflush(stdout)
    exit(exitCode)
}

func standardAppDirectories() -> [String] {
    let home = FileManager.default.homeDirectoryForCurrentUser.path
    return [
        "/Applications",
        "/Applications/Utilities",
        "/System/Applications",
        "/System/Applications/Utilities",
        "/System/Cryptexes/App/System/Applications",
        "/System/Library/CoreServices/Applications",
        home + "/Applications",
    ]
}

func collectBundleURLs() -> [URL] {
    let fm = FileManager.default
    var seen = Set<String>()
    var results: [URL] = []

    func addIfApp(_ url: URL) {
        guard url.pathExtension.lowercased() == "app" else { return }
        let standardized = url.standardizedFileURL.path
        if seen.insert(standardized).inserted {
            results.append(URL(fileURLWithPath: standardized))
        }
    }

    let finderURL = URL(fileURLWithPath: "/System/Library/CoreServices/Finder.app")
    if fm.fileExists(atPath: finderURL.path) {
        addIfApp(finderURL)
    }

    for dir in standardAppDirectories() {
        let dirURL = URL(fileURLWithPath: dir, isDirectory: true)
        guard let children = try? fm.contentsOfDirectory(
            at: dirURL,
            includingPropertiesForKeys: [.isDirectoryKey, .isPackageKey],
            options: [.skipsHiddenFiles]
        ) else { continue }

        for child in children {
            if child.pathExtension.lowercased() == "app" {
                addIfApp(child)
                continue
            }
            let values = try? child.resourceValues(forKeys: [.isDirectoryKey, .isPackageKey])
            if values?.isDirectory == true && values?.isPackage != true {
                if let grandchildren = try? fm.contentsOfDirectory(
                    at: child,
                    includingPropertiesForKeys: nil,
                    options: [.skipsHiddenFiles]
                ) {
                    for nested in grandchildren where nested.pathExtension.lowercased() == "app" {
                        addIfApp(nested)
                    }
                }
            }
        }
    }

    for running in NSWorkspace.shared.runningApplications where running.activationPolicy == .regular {
        if let bundleURL = running.bundleURL {
            addIfApp(bundleURL)
        }
    }

    return results
}

func readCatalogEntry(_ url: URL) -> CatalogEntry {
    let fm = FileManager.default
    let filename = url.lastPathComponent
    let stem = url.deletingPathExtension().lastPathComponent
    let contentsURL = url.appendingPathComponent("Contents", isDirectory: true)
    let infoPlistURL = contentsURL.appendingPathComponent("Info.plist")

    guard let info = NSDictionary(contentsOf: infoPlistURL) else {
        return CatalogEntry(
            path: url.path,
            filename: filename,
            stem: stem,
            bundleId: nil,
            displayName: nil,
            bundleName: nil,
            localizedNames: []
        )
    }

    let bundleId = info["CFBundleIdentifier"] as? String
    let displayName = info["CFBundleDisplayName"] as? String
    let bundleName = info["CFBundleName"] as? String

    var identityLower = Set<String>([filename.lowercased(), stem.lowercased()])
    if let d = displayName?.trimmingCharacters(in: .whitespacesAndNewlines), !d.isEmpty {
        identityLower.insert(d.lowercased())
    }
    if let b = bundleName?.trimmingCharacters(in: .whitespacesAndNewlines), !b.isEmpty {
        identityLower.insert(b.lowercased())
    }

    var localizedSet = Set<String>()
    var localizedList: [String] = []
    let resourcesURL = contentsURL.appendingPathComponent("Resources", isDirectory: true)
    if let resourceItems = try? fm.contentsOfDirectory(
        at: resourcesURL,
        includingPropertiesForKeys: nil,
        options: [.skipsHiddenFiles]
    ) {
        let keys = ["CFBundleDisplayName", "CFBundleName"]
        for item in resourceItems where item.pathExtension == "lproj" {
            let stringsURL = item.appendingPathComponent("InfoPlist.strings")
            guard let dict = NSDictionary(contentsOf: stringsURL) else { continue }
            for key in keys {
                guard let raw = dict[key] as? String else { continue }
                let val = raw.trimmingCharacters(in: .whitespacesAndNewlines)
                if !val.isEmpty && val != key {
                    let low = val.lowercased()
                    if !identityLower.contains(low) && localizedSet.insert(low).inserted {
                        localizedList.append(val)
                    }
                }
            }
        }
    }

    return CatalogEntry(
        path: url.path,
        filename: filename,
        stem: stem,
        bundleId: bundleId,
        displayName: displayName,
        bundleName: bundleName,
        localizedNames: localizedList
    )
}

func isTargetPidFrontmost(_ targetPid: pid_t) -> Bool {
    var appRef: CFTypeRef?
    if AXUIElementCopyAttributeValue(
        AXUIElementCreateSystemWide(),
        kAXFocusedApplicationAttribute as CFString,
        &appRef
    ) == .success,
       let val = appRef,
       CFGetTypeID(val) == AXUIElementGetTypeID() {
        var pid: pid_t = 0
        if AXUIElementGetPid(val as! AXUIElement, &pid) == .success, pid > 0 {
            return pid == targetPid
        }
    }
    if let infoList = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
        for entry in infoList {
            let layer = (entry[kCGWindowLayer as String] as? Int) ?? 0
            if layer != 0 { continue }
            let alpha = (entry[kCGWindowAlpha as String] as? Double) ?? 1.0
            if alpha <= 0.01 { continue }
            if let ownerPid = entry[kCGWindowOwnerPID as String] as? Int32, ownerPid > 0 {
                return ownerPid == targetPid
            }
        }
    }
    return NSWorkspace.shared.frontmostApplication?.processIdentifier == targetPid
}

func waitForForegroundActivation(_ app: NSRunningApplication?, activate: Bool, maxWaitSec: TimeInterval = 0.45) {
    guard activate, let app = app else { return }
    let targetPid = app.processIdentifier
    guard targetPid > 0 else { return }
    _ = app.activate(options: [.activateIgnoringOtherApps])
    let deadline = Date().addingTimeInterval(maxWaitSec)
    while Date() < deadline {
        if isTargetPidFrontmost(targetPid) {
            return
        }
        _ = RunLoop.current.run(mode: .default, before: Date(timeIntervalSinceNow: 0.025))
    }
}

func openViaUsrBinOpen(args: [String], timeoutSec: TimeInterval = 5.0) -> Bool {
    let proc = Process()
    proc.executableURL = URL(fileURLWithPath: "/usr/bin/open")
    proc.arguments = args
    proc.standardOutput = FileHandle.nullDevice
    proc.standardError = FileHandle.nullDevice
    do {
        try proc.run()
    } catch {
        return false
    }
    let deadline = Date().addingTimeInterval(timeoutSec)
    while proc.isRunning && Date() < deadline {
        usleep(25_000)
    }
    if proc.isRunning {
        proc.terminate()
        return false
    }
    return proc.terminationStatus == 0
}

func findRunningApp(forBundleURL appURL: URL, bundleId: String?) -> NSRunningApplication? {
    if let bid = bundleId, !bid.isEmpty,
       let match = NSRunningApplication.runningApplications(withBundleIdentifier: bid).first(where: { !$0.isTerminated }) {
        return match
    }
    let targetPath = appURL.standardizedFileURL.path
    if let infoList = CGWindowListCopyWindowInfo([.excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] {
        var seen = Set<pid_t>()
        for entry in infoList {
            guard let pid = entry[kCGWindowOwnerPID as String] as? Int32,
                  pid > 0,
                  seen.insert(pid).inserted,
                  let app = NSRunningApplication(processIdentifier: pid),
                  !app.isTerminated,
                  app.bundleURL?.standardizedFileURL.path == targetPath else {
                continue
            }
            return app
        }
    }
    return NSWorkspace.shared.runningApplications.first(where: {
        !$0.isTerminated && $0.bundleURL?.standardizedFileURL.path == targetPath
    })
}

func openApp(path: String, activate: Bool) -> Never {
    let fm = FileManager.default
    let appURL = URL(fileURLWithPath: path)
    guard appURL.pathExtension.lowercased() == "app", fm.fileExists(atPath: path) else {
        emitJSON(LaunchResponse(ok: false, error: "target_not_found", pid: nil, localizedName: nil, bundleId: nil), exitCode: 1)
    }

    let infoPlistURL = appURL.appendingPathComponent("Contents/Info.plist")
    let expectedBundleId = (NSDictionary(contentsOf: infoPlistURL)?["CFBundleIdentifier"] as? String)
    let expectedDisplayName =
        (NSDictionary(contentsOf: infoPlistURL)?["CFBundleDisplayName"] as? String)
        ?? (NSDictionary(contentsOf: infoPlistURL)?["CFBundleName"] as? String)
        ?? appURL.deletingPathExtension().lastPathComponent

    let ws = NSWorkspace.shared
    let cfg = NSWorkspace.OpenConfiguration()
    cfg.activates = activate
    cfg.promptsUserIfNeeded = false
    let done = DispatchSemaphore(value: 0)
    var openedApp: NSRunningApplication?
    var openError: Error?

    ws.openApplication(at: appURL, configuration: cfg) { app, err in
        openedApp = app
        openError = err
        done.signal()
    }

    if done.wait(timeout: .now() + 5.0) == .timedOut {
        emitJSON(LaunchResponse(ok: false, error: "launch_timeout", pid: nil, localizedName: nil, bundleId: nil), exitCode: 1)
    }
    if openError != nil {
        let cliArgs = activate ? ["-a", path] : ["-g", "-a", path]
        guard openViaUsrBinOpen(args: cliArgs) else {
            emitJSON(LaunchResponse(ok: false, error: "launch_failed", pid: nil, localizedName: nil, bundleId: nil), exitCode: 1)
        }
        openedApp = findRunningApp(forBundleURL: appURL, bundleId: expectedBundleId)
    }

    waitForForegroundActivation(openedApp, activate: activate)

    emitJSON(
        LaunchResponse(
            ok: true,
            error: nil,
            pid: openedApp?.processIdentifier,
            localizedName: openedApp?.localizedName ?? expectedDisplayName,
            bundleId: openedApp?.bundleIdentifier ?? expectedBundleId
        )
    )
}

func isInsideFilePackage(_ url: URL, workspace: NSWorkspace) -> Bool {
    var cursor = url.standardizedFileURL
    while cursor.path != "/" && !cursor.path.isEmpty {
        if workspace.isFilePackage(atPath: cursor.path) {
            return true
        }
        let parent = cursor.deletingLastPathComponent()
        if parent.path == cursor.path {
            break
        }
        cursor = parent
    }
    return false
}

func openFolder(path: String, activate: Bool) -> Never {
    let fm = FileManager.default
    let resolvedURL = URL(fileURLWithPath: path).resolvingSymlinksInPath()
    let resolvedPath = resolvedURL.path
    var isDir: ObjCBool = false
    guard fm.fileExists(atPath: resolvedPath, isDirectory: &isDir), isDir.boolValue else {
        emitJSON(LaunchResponse(ok: false, error: "target_not_found", pid: nil, localizedName: nil, bundleId: nil), exitCode: 1)
    }

    let ws = NSWorkspace.shared
    if isInsideFilePackage(URL(fileURLWithPath: path), workspace: ws) || isInsideFilePackage(resolvedURL, workspace: ws) {
        emitJSON(LaunchResponse(ok: false, error: "package_not_folder", pid: nil, localizedName: nil, bundleId: nil), exitCode: 1)
    }
    guard let finderURL = ws.urlForApplication(withBundleIdentifier: "com.apple.finder") else {
        emitJSON(LaunchResponse(ok: false, error: "launch_failed", pid: nil, localizedName: nil, bundleId: nil), exitCode: 1)
    }

    let cfg = NSWorkspace.OpenConfiguration()
    cfg.activates = activate
    cfg.promptsUserIfNeeded = false
    let done = DispatchSemaphore(value: 0)
    var openedApp: NSRunningApplication?
    var openError: Error?

    ws.open([URL(fileURLWithPath: resolvedPath, isDirectory: true)], withApplicationAt: finderURL, configuration: cfg) { app, err in
        openedApp = app
        openError = err
        done.signal()
    }

    if done.wait(timeout: .now() + 5.0) == .timedOut {
        emitJSON(LaunchResponse(ok: false, error: "launch_timeout", pid: nil, localizedName: nil, bundleId: nil), exitCode: 1)
    }
    if openError != nil {
        emitJSON(LaunchResponse(ok: false, error: "launch_failed", pid: nil, localizedName: nil, bundleId: nil), exitCode: 1)
    }

    waitForForegroundActivation(openedApp, activate: activate)

    emitJSON(
        LaunchResponse(
            ok: true,
            error: nil,
            pid: openedApp?.processIdentifier,
            localizedName: openedApp?.localizedName ?? "Finder",
            bundleId: "com.apple.finder"
        )
    )
}

func openURLTarget(urlString: String, browserPath: String?, activate: Bool) -> Never {
    guard let url = URL(string: urlString),
          let scheme = url.scheme?.lowercased(),
          scheme == "http" || scheme == "https" || scheme == "mailto" else {
        emitJSON(LaunchResponse(ok: false, error: "unsupported_url_scheme", pid: nil, localizedName: nil, bundleId: nil), exitCode: 1)
    }

    let ws = NSWorkspace.shared
    let cfg = NSWorkspace.OpenConfiguration()
    cfg.activates = activate
    cfg.promptsUserIfNeeded = false
    let done = DispatchSemaphore(value: 0)
    var openedApp: NSRunningApplication?
    var openError: Error?

    if let browserPath = browserPath, !browserPath.isEmpty {
        let browserURL = URL(fileURLWithPath: browserPath)
        guard browserURL.pathExtension.lowercased() == "app",
              FileManager.default.fileExists(atPath: browserPath) else {
            emitJSON(LaunchResponse(ok: false, error: "target_not_found", pid: nil, localizedName: nil, bundleId: nil), exitCode: 1)
        }
        ws.open([url], withApplicationAt: browserURL, configuration: cfg) { app, err in
            openedApp = app
            openError = err
            done.signal()
        }
    } else {
        ws.open(url, configuration: cfg) { app, err in
            openedApp = app
            openError = err
            done.signal()
        }
    }

    if done.wait(timeout: .now() + 5.0) == .timedOut {
        emitJSON(LaunchResponse(ok: false, error: "launch_timeout", pid: nil, localizedName: nil, bundleId: nil), exitCode: 1)
    }
    if openError != nil {
        emitJSON(LaunchResponse(ok: false, error: "launch_failed", pid: nil, localizedName: nil, bundleId: nil), exitCode: 1)
    }

    waitForForegroundActivation(openedApp, activate: activate)

    emitJSON(
        LaunchResponse(
            ok: true,
            error: nil,
            pid: openedApp?.processIdentifier,
            localizedName: openedApp?.localizedName,
            bundleId: openedApp?.bundleIdentifier
        )
    )
}

let args = Array(CommandLine.arguments.dropFirst())
guard let subcommand = args.first else {
    emitJSON(LaunchResponse(ok: false, error: "missing_subcommand", pid: nil, localizedName: nil, bundleId: nil), exitCode: 2)
}

let background = args.contains("--background")

switch subcommand {
case "--capabilities":
    print("app-launcher-v1")
    exit(0)
case "--catalog":
    let entries = collectBundleURLs().map(readCatalogEntry)
    emitJSON(entries)
case "--open-app":
    guard args.count >= 2 else {
        emitJSON(LaunchResponse(ok: false, error: "missing_target", pid: nil, localizedName: nil, bundleId: nil), exitCode: 2)
    }
    openApp(path: args[1], activate: !background)
case "--open-folder":
    guard args.count >= 2 else {
        emitJSON(LaunchResponse(ok: false, error: "missing_target", pid: nil, localizedName: nil, bundleId: nil), exitCode: 2)
    }
    openFolder(path: args[1], activate: !background)
case "--open-url":
    guard args.count >= 2 else {
        emitJSON(LaunchResponse(ok: false, error: "missing_target", pid: nil, localizedName: nil, bundleId: nil), exitCode: 2)
    }
    var browserPath: String?
    if let idx = args.firstIndex(of: "--browser"), idx + 1 < args.count {
        browserPath = args[idx + 1]
    }
    openURLTarget(urlString: args[1], browserPath: browserPath, activate: !background)
default:
    emitJSON(LaunchResponse(ok: false, error: "unknown_subcommand", pid: nil, localizedName: nil, bundleId: nil), exitCode: 2)
}
