import AppKit
import ApplicationServices

// Notification-only adapter. Optional user-approved inbox window management; no orders/credentials/private DB.
let sourceBundle = "com.apple.Safari.WebApp.8D132675-9FF2-49C8-82AD-7A1B26F8187F"
var attributeFailures: [String: Int] = [:]
func emit(_ object: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: object, options: [.sortedKeys]),
          let line = String(data: data, encoding: .utf8) else { return }
    print(line)
    fflush(stdout)
}
func attribute(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    let result = AXUIElementCopyAttributeValue(element, name as CFString, &value)
    if result != .success && result != .attributeUnsupported && result != .noValue {
        attributeFailures["\(name):\(result.rawValue)", default: 0] += 1
    }
    return value
}
func textAttribute(_ element: AXUIElement, _ name: String) -> String? {
    guard let value = attribute(element, name) else { return nil }
    if let string = value as? String { return string }
    if CFGetTypeID(value) == CFAttributedStringGetTypeID() {
        return CFAttributedStringGetString((value as! CFAttributedString)) as String
    }
    return nil
}

func cleanDescription(_ raw: String) -> String {
    return String(String.UnicodeScalarView(raw.unicodeScalars.filter { !$0.properties.isDefaultIgnorableCodePoint }))
        .trimmingCharacters(in: .whitespacesAndNewlines)
}

func isLazyBannerDescription(_ raw: String) -> Bool {
    let clean = cleanDescription(raw)
    return clean.hasPrefix("Lazy Alpha ") || clean.hasPrefix("Lazy Alpha,")
}

// A notification's body mentioning Lazy Alpha is NOT proof it came from Lazy Alpha.
func lazyPayload(subrole: String, description: String, fields: [String: String]) -> String? {
    guard ["AXNotificationCenterBanner", "AXNotificationCenterAlert"].contains(subrole) else { return nil }
    let clean = cleanDescription(description)
    let parts = clean.components(separatedBy: ", ")
    let legacyLabel = parts.first?.trimmingCharacters(in: .whitespacesAndNewlines) == "Lazy Alpha"
    // Verified on this Mac: OS description joins app name + title without a comma.
    let labeledTitle = fields["title"].map { !$0.isEmpty && clean.hasPrefix("Lazy Alpha " + $0 + ", ") } ?? false
    guard legacyLabel || labeledTitle else { return nil }
    // AX can briefly expose a historical card's title without its body or ID.
    if !fields.isEmpty && (fields["body"] ?? "").trimmingCharacters(in: .whitespacesAndNewlines).isEmpty { return nil }
    let lines = ["title", "subtitle", "body"].compactMap { fields[$0] }.filter { !$0.isEmpty }
    let payload = lines.isEmpty ? parts.dropFirst().joined(separator: ", ") : lines.joined(separator: "\n")
    guard !payload.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty, payload.utf8.count <= 16000 else { return nil }
    return "Lazy Alpha\n" + payload
}

func observationKind(_ reason: String) -> String {
    return reason == "baseline" ? "baseline" : (reason == "reconcile" ? "reconcile" : "observed")
}

func appURL(_ element: AXUIElement) -> URL? {
    if let value = attribute(element, kAXURLAttribute) as? URL { return value }
    if let value = textAttribute(element, kAXURLAttribute) { return URL(string: value) }
    return nil
}

func allowedInboxURL(_ url: URL, page: Bool = false) -> Bool {
    guard url.scheme == "https", url.host == "app.lazyalpha.io", url.port == nil,
          url.user == nil, url.password == nil, url.fragment == nil else { return false }
    if page { return url.path == "/notifications" || url.path == "/notifications/" }
    let items = URLComponents(url: url, resolvingAgainstBaseURL: false)?.queryItems ?? []
    let names = items.map(\.name).sorted()
    func matches(_ name: String, _ pattern: String) -> Bool {
        guard let value = items.first(where: { $0.name == name })?.value else { return false }
        return value.range(of: pattern, options: .regularExpression) != nil
    }
    if url.path == "/notices" { return names == ["id"] && matches("id", #"^\d+$"#) }
    return url.path.range(of: #"^/s/[A-Z]+-[A-Z0-9.]+$"#, options: .regularExpression) != nil
        && names == ["at", "tf"] && matches("tf", #"^(5M|15M|30M|1H|4H|1D|1W|1M)$"#)
        && matches("at", #"^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2})?$"#)
}

func managedPage(_ url: URL?) -> String {
    guard let url, url.scheme == "https", url.host == "app.lazyalpha.io", url.port == nil,
          url.user == nil, url.password == nil, url.fragment == nil else { return "other" }
    if url.path == "/notifications" || url.path == "/notifications/" { return "inbox" }
    return url.path == "/" && url.query == nil ? "home" : "other"
}

// Only retained AX window references are controlled. Navigating one away relinquishes it.
final class InboxWindowManager {
    var state = "starting"
    var owned: AXUIElement?
    var beforeCreation: [AXUIElement] = []
    var creating = false
    var busySince = Date.distantPast
    var nextAttempt = Date.distantPast
    var nextRefresh = Date.distantPast
    var reloadingUntil = Date.distantPast
    var lastCreatedAt = Date.distantPast
    var missingTicks = 0
    var lastRefresh = ""
    var previousApp: NSRunningApplication?
    var previousWindow: AXUIElement?
    var phase = "idle"
    var restores = 0
    var refreshes = 0
    let refreshInterval: TimeInterval = 180
    let createCooldown: TimeInterval = 300

    func find(_ root: AXUIElement, depth: Int = 0, budget: inout Int,
              matching: (AXUIElement, String) -> Bool) -> AXUIElement? {
        guard depth < 15, budget > 0 else { return nil }
        budget -= 1
        let role = textAttribute(root, kAXRoleAttribute) ?? ""
        if matching(root, role) { return root }
        if role == "AXWebArea" { return nil }
        for child in attribute(root, kAXChildrenAttribute) as? [AXUIElement] ?? [] {
            if let hit = find(child, depth: depth + 1, budget: &budget, matching: matching) { return hit }
        }
        return nil
    }

    func webArea(_ window: AXUIElement) -> AXUIElement? {
        var budget = 100
        return find(window, budget: &budget) { _, role in role == "AXWebArea" }
    }

    func pageControl(_ web: AXUIElement, matching: (AXUIElement, String) -> Bool) -> AXUIElement? {
        var budget = 1000
        for child in attribute(web, kAXChildrenAttribute) as? [AXUIElement] ?? [] {
            if let hit = find(child, budget: &budget, matching: matching) { return hit }
        }
        return nil
    }

    func menu(_ root: AXUIElement, titles: [String]) -> Bool {
        guard let bar = attribute(root, kAXMenuBarAttribute) else { return false }
        var budget = 500
        guard let item = find(bar as! AXUIElement, budget: &budget, matching: { element, role in
            role == "AXMenuItem" && titles.contains(textAttribute(element, kAXTitleAttribute) ?? "")
        }), (attribute(item, kAXEnabledAttribute) as? Bool) == true else { return false }
        return AXUIElementPerformAction(item, kAXPressAction as CFString) == .success
    }

    func rememberFocus(_ root: AXUIElement) {
        previousApp = NSWorkspace.shared.frontmostApplication
        previousWindow = attribute(root, kAXFocusedWindowAttribute).map { $0 as! AXUIElement }
    }

    func restoreFocus(_ app: NSRunningApplication, root: AXUIElement) {
        // Do not steal focus back if the user switched applications while recovery ran.
        if NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier {
            if let previousWindow, let owned, !CFEqual(previousWindow, owned) {
                AXUIElementPerformAction(previousWindow, kAXRaiseAction as CFString)
            }
            if let previousApp, previousApp.processIdentifier != app.processIdentifier {
                previousApp.activate(options: [])
            }
        }
        previousApp = nil
        previousWindow = nil
    }

    func allSpacesWindowCount(_ pid: pid_t) -> Int {
        let list = CGWindowListCopyWindowInfo([.optionAll], kCGNullWindowID) as? [[String: Any]] ?? []
        return list.filter { info in
            guard (info[kCGWindowOwnerPID as String] as? Int32) == pid,
                  (info[kCGWindowLayer as String] as? Int) == 0,
                  let bounds = info[kCGWindowBounds as String] as? [String: Any],
                  let height = bounds["Height"] as? Double else { return false }
            return height >= 200
        }.count
    }

    func windowAlive(_ window: AXUIElement, in currentWindows: [AXUIElement]) -> Bool {
        if currentWindows.contains(where: { CFEqual($0, window) }) { return true }
        // macOS kAXWindowsAttribute omits windows on other Spaces, while a retained AXUIElement stays valid.
        return textAttribute(window, kAXSubroleAttribute) == kAXStandardWindowSubrole
    }

    func tick() {
        guard AXIsProcessTrusted() else { state = "accessibility-denied"; return }
        guard Date() >= nextAttempt else { return }
        guard let app = NSWorkspace.shared.runningApplications.first(where: { $0.bundleIdentifier == sourceBundle }) else {
            state = "launching"
            nextAttempt = Date().addingTimeInterval(60)
            guard let url = NSWorkspace.shared.urlForApplication(withBundleIdentifier: sourceBundle) else { state = "app-not-installed"; return }
            let config = NSWorkspace.OpenConfiguration()
            config.activates = false
            NSWorkspace.shared.openApplication(at: url, configuration: config) { _, error in
                self.state = error == nil ? "starting" : "launch-failed"
                if error == nil { self.nextAttempt = Date().addingTimeInterval(5) }
            }
            owned = nil
            creating = false
            phase = "idle"
            return
        }
        let root = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 0.1)
        let windows = (attribute(root, kAXWindowsAttribute) as? [AXUIElement] ?? []).filter {
            textAttribute($0, kAXSubroleAttribute) == kAXStandardWindowSubrole
        }
        if let current = owned {
            if windowAlive(current, in: windows) {
                missingTicks = 0
            } else {
                // Transient AX hiccups during reload or Space switch must not spawn new windows.
                missingTicks += 1
                if missingTicks < 3 { state = "waiting-page"; return }
                owned = nil; phase = "idle"; missingTicks = 0
            }
        }
        if creating {
            let fresh = windows.filter { candidate in !beforeCreation.contains(where: { CFEqual($0, candidate) }) }
            let main = fresh.filter { (attribute($0, kAXMainAttribute) as? Bool) == true }
            if let window = fresh.count == 1 ? fresh.first : (main.count == 1 ? main.first : nil) {
                owned = window
                creating = false
                phase = "opening"
                missingTicks = 0
            } else if Date().timeIntervalSince(busySince) > 20 {
                state = "window-create-unconfirmed"
                nextAttempt = .distantFuture // No endless duplicate windows on uncertain creation.
                restoreFocus(app, root: root)
                return
            } else { state = "creating-window"; return }
        }
        if owned == nil {
            // An existing notifications-only window can be reused after collector restart.
            owned = windows.first { managedPage(webArea($0).flatMap(appURL)) == "inbox" }
            if owned == nil {
                let totalWindows = max(windows.count, allSpacesWindowCount(app.processIdentifier))
                guard Date().timeIntervalSince(lastCreatedAt) >= createCooldown, totalWindows < 3 else {
                    state = "window-create-unconfirmed"; nextAttempt = Date().addingTimeInterval(60); return
                }
                rememberFocus(root)
                beforeCreation = windows
                app.activate(options: [])
                guard menu(root, titles: ["새로운 윈도우", "New Window"]) else {
                    state = "new-window-unavailable"; nextAttempt = Date().addingTimeInterval(60)
                    restoreFocus(app, root: root); return
                }
                creating = true
                busySince = Date()
                lastCreatedAt = Date()
                state = "creating-window"
                return
            }
        }
        guard let window = owned else { return }
        guard let web = webArea(window) else {
            state = "waiting-page"
            // Keep ownership on temporary AX/loading failures instead of spawning windows.
            return
        }
        let page = managedPage(appURL(web))
        if phase == "opening" {
            if page == "inbox" {
                phase = "idle"; restores += 1; nextRefresh = Date().addingTimeInterval(refreshInterval)
                state = "ready"; restoreFocus(app, root: root); return
            }
            guard page == "home" else {
                state = "navigation-required"; phase = "idle"; nextAttempt = Date().addingTimeInterval(60)
                restoreFocus(app, root: root); owned = nil; return
            }
            if Date().timeIntervalSince(busySince) > 20 {
                state = "navigation-failed"; nextAttempt = .distantFuture
                restoreFocus(app, root: root); return
            }
            if let link = pageControl(web, matching: { element, role in
                role == "AXLink" && managedPage(appURL(element)) == "inbox"
            }) {
                AXUIElementPerformAction(link, kAXPressAction as CFString)
            } else if let bell = pageControl(web, matching: { element, role in
                role == "AXButton" && [textAttribute(element, kAXDescriptionAttribute), textAttribute(element, kAXTitleAttribute)].contains("알림")
            }) {
                AXUIElementPerformAction(bell, kAXPressAction as CFString)
            }
            state = "opening-inbox"
            return
        }
        guard page == "inbox" else {
            // During a self-initiated reload, URL can momentarily read nil or "/". Never release/respawn.
            if Date() < reloadingUntil { state = "waiting-page"; return }
            // User took this window for other work. Never redirect or reload that page.
            owned = nil; phase = "idle"; state = "window-released"
            nextAttempt = Date().addingTimeInterval(60); return
        }
        guard Date() >= nextRefresh else {
            if state != "refresh-failed" { state = "ready" }
            return
        }
        // If the user is actively working in another Lazy Alpha window, defer reload to avoid stealing focus.
        if NSWorkspace.shared.frontmostApplication?.processIdentifier == app.processIdentifier,
           let focused = attribute(root, kAXFocusedWindowAttribute), !CFEqual(focused, window) {
            nextRefresh = Date().addingTimeInterval(30); state = "ready"; return
        }
        rememberFocus(root)
        app.activate(options: [])
        AXUIElementPerformAction(window, kAXRaiseAction as CFString)
        // Recheck the selected window immediately before invoking an application-wide menu.
        if let focused = attribute(root, kAXFocusedWindowAttribute), CFEqual(focused, window),
           managedPage(webArea(window).flatMap(appURL)) == "inbox",
           menu(root, titles: ["페이지 다시 로드", "Reload Page"]) {
            lastRefresh = ISO8601DateFormatter().string(from: Date())
            reloadingUntil = Date().addingTimeInterval(15)
            refreshes += 1; state = "refresh-requested"
        } else { state = "refresh-failed" }
        nextRefresh = Date().addingTimeInterval(refreshInterval)
        restoreFocus(app, root: root)
    }
}

if CommandLine.arguments.contains("--self-test") {
    precondition(lazyPayload(subrole: "AXNotificationCenterBanner", description: "Lazy Alpha, test", fields: ["title": "테스트", "body": "알림 도착"]) == "Lazy Alpha\n테스트\n알림 도착")
    precondition(lazyPayload(subrole: "AXNotificationCenterAlert", description: "Lazy Alpha, SNOW, 최종청산", fields: [:]) == "Lazy Alpha\nSNOW, 최종청산")
    precondition(lazyPayload(subrole: "AXNotificationCenterBanner", description: "Other App, Lazy Alpha", fields: ["body": "private"]) == nil)
    precondition(lazyPayload(subrole: "AXWindow", description: "Lazy Alpha, mixed apps", fields: [:]) == nil)
    precondition(lazyPayload(subrole: "AXNotificationCenterBannerStack", description: "Lazy Alpha, mixed apps", fields: [:]) == nil)
    precondition(lazyPayload(subrole: "AXNotificationCenterBanner", description: "Lazy Alpha", fields: [:]) == nil)
    precondition(lazyPayload(subrole: "AXNotificationCenterBanner", description: "Lazy Alpha Lazy Alpha, Lazy Alpha, 테스트 알림이에요.", fields: ["title": "Lazy Alpha", "subtitle": "Lazy Alpha", "body": "테스트 알림이에요."]) == "Lazy Alpha\nLazy Alpha\nLazy Alpha\n테스트 알림이에요.")
    precondition(lazyPayload(subrole: "AXNotificationCenterBanner", description: "Other App Lazy Alpha, secret", fields: ["title": "Lazy Alpha", "body": "secret"]) == nil)
    precondition(lazyPayload(subrole: "AXNotificationCenterBanner", description: "Lazy Alpha 피에스케이홀딩스 (031980) · 4H, Lazy Alpha, ", fields: ["title": "피에스케이홀딩스 (031980) · 4H", "subtitle": "Lazy Alpha"]) == nil)
    for (title, body) in [("오이솔루션 (138080) · 1D", "🏗 셋업 형성 중"), ("한화솔루션 (009830) · 1D", "🏗 셋업 형성 중"), ("피에스케이홀딩스 (031980) · 4H", "🔪 1차 분할청산")] {
        precondition(lazyPayload(subrole: "AXNotificationCenterBanner", description: "Lazy Alpha \(title), Lazy Alpha, \(body)", fields: ["title": title, "subtitle": "Lazy Alpha", "body": body]) == "Lazy Alpha\n\(title)\nLazy Alpha\n\(body)")
    }
    precondition(observationKind("AXLayoutChanged") == "observed")
    precondition(observationKind("AXCreated") == "observed")
    precondition(observationKind("baseline") == "baseline")
    precondition(observationKind("reconcile") == "reconcile")
    precondition(isLazyBannerDescription("\u{200E}Lazy Alpha 테스트, Lazy Alpha, 본문"))
    precondition(!isLazyBannerDescription("Other App, Lazy Alpha"))
    precondition(allowedInboxURL(URL(string: "https://app.lazyalpha.io/notifications")!, page: true))
    precondition(allowedInboxURL(URL(string: "https://app.lazyalpha.io/notifications/?tab=all")!, page: true))
    precondition(!allowedInboxURL(URL(string: "https://app.lazyalpha.io/settings")!, page: true))
    precondition(allowedInboxURL(URL(string: "https://app.lazyalpha.io/s/KRX-138080?tf=1D&at=2026-10-19")!))
    precondition(allowedInboxURL(URL(string: "https://app.lazyalpha.io/s/KRX-138080?tf=15M&at=2026-10-19T10:15")!))
    precondition(!allowedInboxURL(URL(string: "https://other.app/s/KRX-138080?tf=1D&at=2026-10-19")!))
    precondition(!allowedInboxURL(URL(string: "https://app.lazyalpha.io/s/KRX-138080?tf=1D&at=2026-10-19&token=private")!))
    precondition(managedPage(URL(string: "https://app.lazyalpha.io/notifications")) == "inbox")
    precondition(managedPage(URL(string: "https://app.lazyalpha.io/notifications?tab=all")) == "inbox")
    precondition(managedPage(URL(string: "https://app.lazyalpha.io/")) == "home")
    for value in ["https://app.lazyalpha.io/s/NASDAQ-TSLA", "https://app.lazyalpha.io/settings", "https://other.app/notifications"] {
        precondition(managedPage(URL(string: value)) == "other")
    }
    emit(["kind": "self-test", "passed": true, "ordersConnected": false])
    exit(0)
}

final class AppInbox {
    var state = "disabled"
    var lastScan = ""
    var items = 0
    var truncated = false
    var deadline = Date()
    var roles: [String: Int] = [:]
    var limitReason = ""
    var windows = 0
    var maxDepth = 0
    var retainedInbox: AXUIElement?
    var retainedPid: pid_t = 0

    func scan(extraWindows: [AXUIElement] = []) {
        items = 0
        windows = 0
        roles = [:]
        limitReason = ""
        maxDepth = 0
        truncated = false
        attributeFailures = [:]
        lastScan = ISO8601DateFormatter().string(from: Date())
        guard AXIsProcessTrusted() else { state = "accessibility-denied"; return }
        guard let app = NSWorkspace.shared.runningApplications.first(where: { $0.bundleIdentifier == sourceBundle }) else {
            retainedInbox = nil; retainedPid = 0
            state = "app-not-running"; return
        }
        if retainedPid != app.processIdentifier { retainedInbox = nil; retainedPid = app.processIdentifier }
        let root = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(root, 0.1)
        var appWindows = attribute(root, kAXWindowsAttribute) as? [AXUIElement] ?? []
        for candidate in ([retainedInbox].compactMap { $0 } + extraWindows) {
            if !appWindows.contains(where: { CFEqual($0, candidate) }),
               textAttribute(candidate, kAXSubroleAttribute) == kAXStandardWindowSubrole {
                appWindows.append(candidate)
            }
        }
        windows = appWindows.count
        state = "inbox-not-open"
        // AXChildren on the application includes menu trees. Enumerate actual windows
        // instead, with a fresh allowance per window so a chart cannot starve the inbox.
        for window in appWindows {
            deadline = Date().addingTimeInterval(3)
            var budget = 5000
            let before = state
            inspect(window, insideInbox: false, depth: 0, budget: &budget)
            if before != "reading-inbox" && state == "reading-inbox" { retainedInbox = window }
        }
        if state != "reading-inbox" { retainedInbox = nil }
        lastScan = ISO8601DateFormatter().string(from: Date())
        if !attributeFailures.isEmpty {
            truncated = true
            if limitReason.isEmpty { limitReason = "accessibility-error" }
        }
        if truncated { state = "scan-incomplete" }
    }

    func inspect(_ element: AXUIElement, insideInbox: Bool, depth: Int, budget: inout Int) {
        guard depth < 30, budget > 0, Date() < deadline else {
            truncated = true
            if limitReason.isEmpty { limitReason = depth >= 30 ? "depth" : (budget <= 0 ? "nodes" : "time") }
            return
        }
        budget -= 1
        maxDepth = max(maxDepth, depth)
        let role = textAttribute(element, kAXRoleAttribute) ?? ""
        roles[role, default: 0] += 1
        var inInbox = insideInbox
        if role == "AXWebArea" {
            guard let url = appURL(element), allowedInboxURL(url, page: true) else { return }
            inInbox = true
            state = "reading-inbox"
        }
        if inInbox, role == "AXLink", let url = appURL(element), allowedInboxURL(url) {
            let description = textAttribute(element, kAXDescriptionAttribute) ?? ""
            let title = textAttribute(element, kAXTitleAttribute) ?? ""
            var text = !description.isEmpty ? description : title
            if text.isEmpty {
                let children = attribute(element, kAXChildrenAttribute) as? [AXUIElement] ?? []
                text = children.compactMap { textAttribute($0, kAXValueAttribute) }.joined(separator: " ")
            }
            if !text.isEmpty, text.utf8.count <= 16000 {
                items += 1
                emit(["kind": "app-notification", "source": sourceBundle, "url": url.absoluteString, "text": text])
            }
            return
        }
        let children = attribute(element, kAXChildrenAttribute) as? [AXUIElement] ?? []
        for child in children { inspect(child, insideInbox: inInbox, depth: depth + 1, budget: &budget) }
    }
}

let inboxEnabled = CommandLine.arguments.contains("--app-list")
let inbox = AppInbox()
let windowManager = InboxWindowManager()
let manageInbox = CommandLine.arguments.contains("--manage-inbox")
if CommandLine.arguments.contains("--manage-inbox-once") {
    let end = Date().addingTimeInterval(25)
    repeat {
        windowManager.tick()
        emit(["kind": "manager-status", "state": windowManager.state, "restores": windowManager.restores,
              "refreshes": windowManager.refreshes, "ordersConnected": false])
        if ["ready", "refresh-requested"].contains(windowManager.state) {
            // A successful menu action is not proof that the refreshed page has loaded.
            RunLoop.current.run(until: Date().addingTimeInterval(2))
            break
        }
        RunLoop.current.run(until: Date().addingTimeInterval(1))
    } while Date() < end
    inbox.scan(extraWindows: [windowManager.owned].compactMap { $0 })
    emit(["kind": "app-status", "state": inbox.state, "items": inbox.items, "ordersConnected": false])
    exit(inbox.state == "reading-inbox" && ["ready", "refresh-requested"].contains(windowManager.state) ? 0 : 3)
}
if CommandLine.arguments.contains("--app-list-once") {
    inbox.scan()
    emit(["kind": "app-status", "state": inbox.state, "items": inbox.items, "ordersConnected": false,
          "windows": inbox.windows, "roles": inbox.roles, "limitReason": inbox.limitReason,
          "maxDepth": inbox.maxDepth, "attributeFailures": attributeFailures])
    exit(inbox.state == "reading-inbox" && inbox.items > 0 ? 0 : 3)
}

final class Capture {
    var observer: AXObserver?
    var application: AXUIElement?
    var pid: pid_t = 0
    var subscriptions: [String: Int32] = [:]
    var callbacks = 0
    var scans = 0
    var lastScan: String?
    var visibleWindows = 0
    var visiblePayloads = Set<String>()
    var captured = 0
    var lastCapture: String?
    var retryPending = false
    var connectionState = "starting"
    var windowReadError: Int32 = 0

    func bind() {
        guard AXIsProcessTrusted() else {
            connectionState = "accessibility-denied"
            emit(["kind": "status", "state": "accessibility-denied", "ordersConnected": false])
            return
        }
        guard let app = NSWorkspace.shared.runningApplications.first(where: { $0.bundleIdentifier == "com.apple.notificationcenterui" }) else {
            connectionState = "notification-center-unavailable"
            pid = 0
            emit(["kind": "status", "state": "notification-center-unavailable", "ordersConnected": false])
            return
        }
        guard app.processIdentifier != pid else { return }
        if let old = observer { CFRunLoopRemoveSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(old), .commonModes) }
        observer = nil
        application = nil
        subscriptions = [:]
        let element = AXUIElementCreateApplication(app.processIdentifier)
        AXUIElementSetMessagingTimeout(element, 0.25)
        var created: AXObserver?
        let error = AXObserverCreate(app.processIdentifier, { _, changedElement, notification, context in
            guard let context else { return }
            let capture = Unmanaged<Capture>.fromOpaque(context).takeUnretainedValue()
            capture.callbacks += 1
            // A transient banner may not yet be listed in AXWindows.
            capture.scan(reason: notification as String, changedElement: changedElement)
            if !capture.retryPending {
                capture.retryPending = true
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) {
                    capture.retryPending = false
                    capture.scan(reason: "arrival-retry")
                }
            }
        }, &created)
        guard error == .success, let created else {
            connectionState = "observer-failed"
            emit(["kind": "status", "state": "observer-failed", "code": error.rawValue, "ordersConnected": false])
            return
        }
        for event in [kAXWindowCreatedNotification, kAXCreatedNotification, kAXLayoutChangedNotification, kAXValueChangedNotification, kAXUIElementDestroyedNotification] {
            let result = AXObserverAddNotification(created, element, event as CFString, Unmanaged.passUnretained(self).toOpaque())
            subscriptions[event] = result.rawValue
        }
        pid = app.processIdentifier
        application = element
        observer = created
        connectionState = subscriptions[kAXLayoutChangedNotification] == 0 ? "listening" : "polling-only"
        CFRunLoopAddSource(CFRunLoopGetMain(), AXObserverGetRunLoopSource(created), .commonModes)
        scan(reason: "baseline")
        health()
    }

    func scan(reason: String, changedElement: AXUIElement? = nil) {
        guard let application, AXIsProcessTrusted() else { return }
        scans += 1
        lastScan = ISO8601DateFormatter().string(from: Date())
        var windowValue: CFTypeRef?
        let result = AXUIElementCopyAttributeValue(application, kAXWindowsAttribute as CFString, &windowValue)
        windowReadError = result.rawValue
        let windows = windowValue as? [AXUIElement] ?? []
        visibleWindows = windows.count
        var payloads: [String: String] = [:]
        var budget = 500
        if let changedElement { inspect(changedElement, depth: 0, budget: &budget, payloads: &payloads) }
        for window in windows { inspect(window, depth: 0, budget: &budget, payloads: &payloads) }
        for (key, payload) in payloads where !visiblePayloads.contains(key) {
            captured += 1
            lastCapture = lastScan
            emit(["kind": "notification", "source": sourceBundle, "text": payload,
                  // The same OS event fires when historical cards become visible.
                  "observation": observationKind(reason),
                  "detectedAt": lastScan ?? "", "notificationId": key.components(separatedBy: "\n").first ?? "",
                  "sourceEvidence": "notification-center-app-name"])
        }
        visiblePayloads = Set(payloads.keys)
    }

    func extractBannerFields(_ element: AXUIElement, depth: Int, budget: inout Int, fields: inout [String: String]) {
        guard depth < 6, budget > 0 else { return }
        budget -= 1
        if let id = textAttribute(element, kAXIdentifierAttribute), ["title", "subtitle", "body"].contains(id),
           let value = textAttribute(element, kAXValueAttribute), !value.isEmpty, fields[id] == nil {
            fields[id] = value
        }
        for child in attribute(element, kAXChildrenAttribute) as? [AXUIElement] ?? [] {
            extractBannerFields(child, depth: depth + 1, budget: &budget, fields: &fields)
        }
    }

    func inspect(_ element: AXUIElement, depth: Int, budget: inout Int, payloads: inout [String: String]) {
        guard depth < 16, budget > 0 else { return }
        budget -= 1
        let subrole = textAttribute(element, kAXSubroleAttribute) ?? ""
        let children = attribute(element, kAXChildrenAttribute) as? [AXUIElement] ?? []
        if ["AXNotificationCenterBanner", "AXNotificationCenterAlert"].contains(subrole) {
            let description = textAttribute(element, "AXAttributedDescription") ?? textAttribute(element, kAXDescriptionAttribute) ?? ""
            // Strip OS bidi markers before matching app label; extract nested banner text fields.
            if isLazyBannerDescription(description) {
                var fields: [String: String] = [:]
                var fieldBudget = 60
                for child in children { extractBannerFields(child, depth: 0, budget: &fieldBudget, fields: &fields) }
                if let text = lazyPayload(subrole: subrole, description: description, fields: fields) {
                    let id = textAttribute(element, kAXIdentifierAttribute).flatMap { UUID(uuidString: $0)?.uuidString } ?? ""
                    payloads[id + "\n" + text] = text
                }
            }
            return // Never capture siblings, aggregate windows, or another app's card.
        }
        for child in children { inspect(child, depth: depth + 1, budget: &budget, payloads: &payloads) }
    }

    func health() {
        emit(["kind": "status", "state": AXIsProcessTrusted() ? connectionState : "accessibility-denied",
              "subscriptions": subscriptions, "callbacks": callbacks, "scans": scans,
              "lastScan": lastScan ?? "", "visibleWindows": visibleWindows, "captured": captured,
              "windowReadError": windowReadError,
              "appListState": inbox.state, "appListItems": inbox.items, "lastAppListScan": inbox.lastScan,
              "appListWindows": inbox.windows, "appListLimitReason": inbox.limitReason,
              "inboxManagerState": manageInbox ? windowManager.state : "disabled",
              "inboxRefreshes": windowManager.refreshes, "inboxRestores": windowManager.restores,
              "lastInboxRefreshRequestedAt": windowManager.lastRefresh,
              "lastCapture": lastCapture ?? "", "ordersConnected": false])
    }
}

let capture = Capture()
signal(SIGPIPE, SIG_DFL)
capture.bind()
if !AXIsProcessTrusted() { exit(2) }
if inboxEnabled { if manageInbox { windowManager.tick() }; inbox.scan(extraWindows: [windowManager.owned].compactMap { $0 }); capture.health() }
let inboxTimer = Timer.scheduledTimer(withTimeInterval: 10, repeats: true) { _ in
    if inboxEnabled { if manageInbox { windowManager.tick() }; inbox.scan(extraWindows: [windowManager.owned].compactMap { $0 }) }
}
let scanTimer = Timer.scheduledTimer(withTimeInterval: 3, repeats: true) { _ in capture.bind(); capture.scan(reason: "reconcile") }
let healthTimer = Timer.scheduledTimer(withTimeInterval: 15, repeats: true) { _ in capture.health() }
RunLoop.current.run()
