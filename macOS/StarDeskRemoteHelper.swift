import AppKit
import ApplicationServices
import Carbon
import CoreGraphics
import Foundation
import IOKit
import IOKit.hidsystem

@_silgen_name("_AXUIElementGetWindow")
func _AXUIElementGetWindow(_ element: AXUIElement, _ windowID: UnsafeMutablePointer<CGWindowID>) -> AXError

@_silgen_name("CoreDockSendNotification")
func CoreDockSendNotification(_ notification: CFString, _ unknown: Int32) -> Int32

private let kCapsLockKeyCode: Int64 = 57
private let kOwnEventTag: Int64 = 0x4F43_5344

private struct WindowEntry {
    let windowID: CGWindowID
    let pid: pid_t
    let appName: String
    let title: String
    let onCurrentSpace: Bool
    let isHiddenApp: Bool
    let icon: NSImage?
}

private final class FloatingNavigatorPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

private final class WindowRowButton: NSButton {
    var windowEntry: WindowEntry?
}

final class StarDeskRemoteController: NSObject, NSApplicationDelegate, NSWindowDelegate {
    private var remoteActive = false
    private var windowNavigatorEnabled = true
    private var capsLockSwitchEnabled = true
    private var expanded = false

    private var panel: FloatingNavigatorPanel!
    private var headerCountButton: NSButton!
    private var listScrollView: NSScrollView!
    private var listStackView: NSStackView!
    private var axWarningLabel: NSTextField!

    private var refreshTimer: Timer?
    private var windows: [WindowEntry] = []

    private var eventTap: CFMachPort?
    private var runLoopSource: CFRunLoopSource?
    private var lastCapsLockHandledAt: TimeInterval = 0
    private var lastNonAbcSourceID: String?

    private let panelWidth: CGFloat = 336
    private let headerHeight: CGFloat = 38
    private let maxListHeight: CGFloat = 360
    private let positionDefaultsKey = "OnlyChatStarDeskNavigatorOrigin"

    func applicationDidFinishLaunching(_ notification: Notification) {
        setupPanel()
        startStdinReader()
        emitStatus()
    }

    func applicationWillTerminate(_ notification: Notification) {
        stopEventTap()
        refreshTimer?.invalidate()
        refreshTimer = nil
    }

    // MARK: - Stdin / Stdout JSON Protocol

    private func startStdinReader() {
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            while let line = readLine(strippingNewline: true) {
                let trimmed = line.trimmingCharacters(in: .whitespacesAndNewlines)
                if trimmed.isEmpty { continue }
                guard let data = trimmed.data(using: .utf8),
                      let json = try? JSONSerialization.jsonObject(with: data) as? [String: Any],
                      let type = json["type"] as? String else { continue }
                DispatchQueue.main.async {
                    self?.handleCommand(type: type, payload: json)
                }
            }
            DispatchQueue.main.async {
                NSApp.terminate(nil)
            }
        }
    }

    private func handleCommand(type: String, payload: [String: Any]) {
        switch type {
        case "config":
            remoteActive = (payload["remoteActive"] as? Bool) ?? false
            windowNavigatorEnabled = (payload["windowNavigator"] as? Bool) ?? true
            capsLockSwitchEnabled = (payload["capsLockLanguageSwitch"] as? Bool) ?? true
            reconcile()
        case "refresh":
            refreshWindowList()
            emitStatus()
        case "quit":
            NSApp.terminate(nil)
        default:
            break
        }
    }

    private func emitStatus() {
        let payload: [String: Any] = [
            "type": "status",
            "axTrusted": AXIsProcessTrusted(),
            "eventTapActive": eventTap != nil && CGEvent.tapIsEnabled(tap: eventTap!),
            "windowNavigatorVisible": panel?.isVisible ?? false,
            "windowCount": windows.count,
            "currentInputSource": currentKeyboardInputSourceID() ?? ""
        ]
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let text = String(data: data, encoding: .utf8) else { return }
        FileHandle.standardOutput.write(Data((text + "\n").utf8))
    }

    private func reconcile() {
        if remoteActive && capsLockSwitchEnabled {
            startEventTapIfNeeded()
        } else {
            stopEventTap()
        }

        if remoteActive && windowNavigatorEnabled {
            showPanel()
        } else {
            hidePanel()
        }
        emitStatus()
    }

    // MARK: - Floating Window Navigator

    private func setupPanel() {
        let frame = NSRect(x: 0, y: 0, width: panelWidth, height: headerHeight)
        panel = FloatingNavigatorPanel(
            contentRect: frame,
            styleMask: [.nonactivatingPanel, .borderless],
            backing: .buffered,
            defer: false
        )
        panel.level = .floating
        panel.isFloatingPanel = true
        panel.hidesOnDeactivate = false
        panel.isOpaque = false
        panel.backgroundColor = .clear
        panel.hasShadow = true
        panel.isMovableByWindowBackground = true
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
        panel.delegate = self

        let container = NSVisualEffectView(frame: frame)
        container.autoresizingMask = [.width, .height]
        container.material = .hudWindow
        container.state = .active
        container.blendingMode = .behindWindow
        container.wantsLayer = true
        container.layer?.cornerRadius = 12
        container.layer?.borderWidth = 1
        container.layer?.borderColor = NSColor.white.withAlphaComponent(0.18).cgColor

        let rootStack = NSStackView()
        rootStack.orientation = .vertical
        rootStack.alignment = .leading
        rootStack.spacing = 0
        rootStack.translatesAutoresizingMaskIntoConstraints = false

        let headerBar = NSView()
        headerBar.translatesAutoresizingMaskIntoConstraints = false

        let dragHint = NSTextField(labelWithString: "⋮⋮")
        dragHint.font = .systemFont(ofSize: 12, weight: .semibold)
        dragHint.textColor = .secondaryLabelColor
        dragHint.translatesAutoresizingMaskIntoConstraints = false

        headerCountButton = NSButton(title: "창 전환 (0)", target: self, action: #selector(toggleExpanded))
        headerCountButton.bezelStyle = .rounded
        headerCountButton.controlSize = .small
        headerCountButton.font = .systemFont(ofSize: 12, weight: .semibold)
        headerCountButton.translatesAutoresizingMaskIntoConstraints = false

        let missionBtn = NSButton(title: "전체 보기", target: self, action: #selector(triggerMissionControl))
        missionBtn.bezelStyle = .rounded
        missionBtn.controlSize = .small
        missionBtn.font = .systemFont(ofSize: 11, weight: .medium)
        missionBtn.translatesAutoresizingMaskIntoConstraints = false

        let exposeBtn = NSButton(title: "앱 창", target: self, action: #selector(triggerAppExpose))
        exposeBtn.bezelStyle = .rounded
        exposeBtn.controlSize = .small
        exposeBtn.font = .systemFont(ofSize: 11, weight: .medium)
        exposeBtn.translatesAutoresizingMaskIntoConstraints = false

        let refreshBtn = NSButton(title: "↻", target: self, action: #selector(handleManualRefresh))
        refreshBtn.bezelStyle = .rounded
        refreshBtn.controlSize = .small
        refreshBtn.font = .systemFont(ofSize: 12, weight: .medium)
        refreshBtn.translatesAutoresizingMaskIntoConstraints = false

        headerBar.addSubview(dragHint)
        headerBar.addSubview(headerCountButton)
        headerBar.addSubview(missionBtn)
        headerBar.addSubview(exposeBtn)
        headerBar.addSubview(refreshBtn)

        NSLayoutConstraint.activate([
            headerBar.heightAnchor.constraint(equalToConstant: headerHeight),
            headerBar.widthAnchor.constraint(equalToConstant: panelWidth),

            dragHint.leadingAnchor.constraint(equalTo: headerBar.leadingAnchor, constant: 10),
            dragHint.centerYAnchor.constraint(equalTo: headerBar.centerYAnchor),

            headerCountButton.leadingAnchor.constraint(equalTo: dragHint.trailingAnchor, constant: 6),
            headerCountButton.centerYAnchor.constraint(equalTo: headerBar.centerYAnchor),

            missionBtn.leadingAnchor.constraint(equalTo: headerCountButton.trailingAnchor, constant: 6),
            missionBtn.centerYAnchor.constraint(equalTo: headerBar.centerYAnchor),

            exposeBtn.leadingAnchor.constraint(equalTo: missionBtn.trailingAnchor, constant: 4),
            exposeBtn.centerYAnchor.constraint(equalTo: headerBar.centerYAnchor),

            refreshBtn.trailingAnchor.constraint(equalTo: headerBar.trailingAnchor, constant: -8),
            refreshBtn.centerYAnchor.constraint(equalTo: headerBar.centerYAnchor)
        ])

        axWarningLabel = NSTextField(wrappingLabelWithString: "다른 공간 창 이동·Caps Lock 전환을 위해 손쉬운 사용 권한이 필요합니다.")
        axWarningLabel.font = .systemFont(ofSize: 11)
        axWarningLabel.textColor = .systemOrange
        axWarningLabel.isHidden = true
        axWarningLabel.translatesAutoresizingMaskIntoConstraints = false

        listStackView = NSStackView()
        listStackView.orientation = .vertical
        listStackView.alignment = .leading
        listStackView.spacing = 4
        listStackView.edgeInsets = NSEdgeInsets(top: 6, left: 8, bottom: 8, right: 8)
        listStackView.translatesAutoresizingMaskIntoConstraints = false

        listScrollView = NSScrollView()
        listScrollView.hasVerticalScroller = true
        listScrollView.drawsBackground = false
        listScrollView.borderType = .noBorder
        listScrollView.documentView = listStackView
        listScrollView.isHidden = true
        listScrollView.translatesAutoresizingMaskIntoConstraints = false

        rootStack.addArrangedSubview(headerBar)
        rootStack.addArrangedSubview(axWarningLabel)
        rootStack.addArrangedSubview(listScrollView)

        container.addSubview(rootStack)
        NSLayoutConstraint.activate([
            rootStack.topAnchor.constraint(equalTo: container.topAnchor),
            rootStack.leadingAnchor.constraint(equalTo: container.leadingAnchor),
            rootStack.trailingAnchor.constraint(equalTo: container.trailingAnchor),
            rootStack.bottomAnchor.constraint(equalTo: container.bottomAnchor),

            listScrollView.widthAnchor.constraint(equalToConstant: panelWidth),
            listStackView.widthAnchor.constraint(equalToConstant: panelWidth - 16)
        ])

        panel.contentView = container
        restorePanelOrigin()
    }

    private func restorePanelOrigin() {
        guard let screenFrame = (NSScreen.main ?? NSScreen.screens.first)?.visibleFrame else { return }
        if let saved = UserDefaults.standard.dictionary(forKey: positionDefaultsKey),
           let x = saved["x"] as? CGFloat,
           let y = saved["y"] as? CGFloat {
            let clampedX = min(max(x, screenFrame.minX + 8), screenFrame.maxX - panelWidth - 8)
            let clampedTopY = min(max(y, screenFrame.minY + headerHeight + 8), screenFrame.maxY - 8)
            panel.setFrameOrigin(NSPoint(x: clampedX, y: clampedTopY - panel.frame.height))
            return
        }
        let originX = screenFrame.maxX - panelWidth - 20
        let originY = screenFrame.maxY - panel.frame.height - 14
        panel.setFrameOrigin(NSPoint(x: originX, y: originY))
    }

    func windowDidMove(_ notification: Notification) {
        guard panel.isVisible else { return }
        let topY = panel.frame.origin.y + panel.frame.height
        UserDefaults.standard.set(["x": panel.frame.origin.x, "y": topY], forKey: positionDefaultsKey)
    }

    private func showPanel() {
        refreshWindowList()
        if !panel.isVisible {
            restorePanelOrigin()
            panel.orderFrontRegardless()
        }
        startRefreshTimer()
    }

    private func hidePanel() {
        refreshTimer?.invalidate()
        refreshTimer = nil
        if panel.isVisible {
            panel.orderOut(nil)
        }
    }

    private func startRefreshTimer() {
        refreshTimer?.invalidate()
        let interval: TimeInterval = expanded ? 2.0 : 4.0
        refreshTimer = Timer.scheduledTimer(withTimeInterval: interval, repeats: true) { [weak self] _ in
            self?.refreshWindowList()
        }
    }

    @objc private func toggleExpanded() {
        expanded.toggle()
        refreshWindowList()
        startRefreshTimer()
    }

    @objc private func handleManualRefresh() {
        refreshWindowList()
        emitStatus()
    }

    @objc private func triggerMissionControl() {
        let rc = CoreDockSendNotification("com.apple.expose.awake" as CFString, 0)
        if rc != 0 {
            let url = URL(fileURLWithPath: "/System/Applications/Mission Control.app")
            NSWorkspace.shared.openApplication(at: url, configuration: NSWorkspace.OpenConfiguration())
        }
    }

    @objc private func triggerAppExpose() {
        _ = CoreDockSendNotification("com.apple.expose.front.awake" as CFString, 0)
    }

    private func collectOpenWindows() -> [WindowEntry] {
        let allInfos = CGWindowListCopyWindowInfo([.excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        let onScreenInfos = CGWindowListCopyWindowInfo([.optionOnScreenOnly, .excludeDesktopElements], kCGNullWindowID) as? [[String: Any]] ?? []
        let onScreenIDs = Set(onScreenInfos.compactMap { ($0[kCGWindowNumber as String] as? NSNumber)?.uint32Value })
        let ownPid = ProcessInfo.processInfo.processIdentifier
        let excludedOwners: Set<String> = [
            "Window Server", "WindowServer", "Dock", "Control Center", "Notification Center",
            "AutoFill", "Spotlight", "loginwindow", "SystemUIServer"
        ]

        var rawEntries: [WindowEntry] = []
        var appHasTitledWindow: Set<pid_t> = []
        var seenWindowIDs: Set<CGWindowID> = []

        for info in allInfos {
            let layer = (info[kCGWindowLayer as String] as? NSNumber)?.intValue ?? 0
            guard layer == 0 else { continue }
            guard let pid = (info[kCGWindowOwnerPID as String] as? NSNumber)?.int32Value,
                  pid != ownPid,
                  let windowNumber = (info[kCGWindowNumber as String] as? NSNumber)?.uint32Value else { continue }
            let windowID = CGWindowID(windowNumber)
            guard !seenWindowIDs.contains(windowID) else { continue }
            seenWindowIDs.insert(windowID)

            let ownerName = (info[kCGWindowOwnerName as String] as? String) ?? ""
            if excludedOwners.contains(ownerName) { continue }
            let bounds = info[kCGWindowBounds as String] as? [String: Any] ?? [:]
            let width = (bounds["Width"] as? NSNumber)?.doubleValue ?? 0
            let height = (bounds["Height"] as? NSNumber)?.doubleValue ?? 0
            guard width >= 150 && height >= 100 else { continue }

            let title = ((info[kCGWindowName as String] as? String) ?? "").trimmingCharacters(in: .whitespacesAndNewlines)
            if !title.isEmpty { appHasTitledWindow.insert(pid) }
            let running = NSRunningApplication(processIdentifier: pid)
            if running == nil || running?.activationPolicy == .prohibited { continue }

            rawEntries.append(WindowEntry(
                windowID: windowID,
                pid: pid,
                appName: running?.localizedName ?? ownerName,
                title: title,
                onCurrentSpace: onScreenIDs.contains(windowID),
                isHiddenApp: running?.isHidden ?? false,
                icon: running?.icon
            ))
        }

        let filtered = rawEntries.filter { entry in
            if !entry.title.isEmpty { return true }
            return !appHasTitledWindow.contains(entry.pid)
        }

        return filtered.sorted { lhs, rhs in
            if lhs.onCurrentSpace != rhs.onCurrentSpace { return lhs.onCurrentSpace && !rhs.onCurrentSpace }
            let appCompare = lhs.appName.localizedCaseInsensitiveCompare(rhs.appName)
            if appCompare != .orderedSame { return appCompare == .orderedAscending }
            return lhs.title.localizedCaseInsensitiveCompare(rhs.title) == .orderedAscending
        }
    }

    private func refreshWindowList() {
        windows = collectOpenWindows()
        headerCountButton.title = expanded ? "창 닫기 (\(windows.count))" : "창 전환 (\(windows.count))"

        let trusted = AXIsProcessTrusted()
        axWarningLabel.isHidden = !expanded || trusted

        for view in listStackView.arrangedSubviews {
            listStackView.removeArrangedSubview(view)
            view.removeFromSuperview()
        }

        if expanded {
            for entry in windows {
                let row = makeWindowRowButton(entry)
                listStackView.addArrangedSubview(row)
                row.widthAnchor.constraint(equalTo: listStackView.widthAnchor).isActive = true
            }
            if windows.isEmpty {
                let empty = NSTextField(labelWithString: "열려 있는 앱 창이 없습니다.")
                empty.font = .systemFont(ofSize: 12)
                empty.textColor = .secondaryLabelColor
                listStackView.addArrangedSubview(empty)
            }
        }

        listScrollView.isHidden = !expanded
        updatePanelHeight()
    }

    private func makeWindowRowButton(_ entry: WindowEntry) -> WindowRowButton {
        let button = WindowRowButton(frame: NSRect(x: 0, y: 0, width: panelWidth - 16, height: 34))
        button.windowEntry = entry
        button.target = self
        button.action = #selector(activateWindowRow(_:))
        button.isBordered = false
        button.wantsLayer = true
        button.layer?.cornerRadius = 7
        button.layer?.backgroundColor = NSColor.white.withAlphaComponent(entry.onCurrentSpace ? 0.08 : 0.04).cgColor
        button.translatesAutoresizingMaskIntoConstraints = false
        button.heightAnchor.constraint(equalToConstant: 34).isActive = true

        let rowStack = NSStackView()
        rowStack.orientation = .horizontal
        rowStack.alignment = .centerY
        rowStack.spacing = 8
        rowStack.edgeInsets = NSEdgeInsets(top: 4, left: 8, bottom: 4, right: 8)
        rowStack.translatesAutoresizingMaskIntoConstraints = false

        let iconView = NSImageView()
        iconView.image = entry.icon
        iconView.imageScaling = .scaleProportionallyUpOrDown
        iconView.translatesAutoresizingMaskIntoConstraints = false
        iconView.widthAnchor.constraint(equalToConstant: 18).isActive = true
        iconView.heightAnchor.constraint(equalToConstant: 18).isActive = true

        let displayTitle = entry.title.isEmpty ? entry.appName : "\(entry.appName) — \(entry.title)"
        let titleLabel = NSTextField(labelWithString: displayTitle)
        titleLabel.font = .systemFont(ofSize: 12, weight: .medium)
        titleLabel.textColor = .labelColor
        titleLabel.lineBreakMode = .byTruncatingTail
        titleLabel.setContentCompressionResistancePriority(.defaultLow, for: .horizontal)

        let badgeText = entry.isHiddenApp ? "숨김" : (entry.onCurrentSpace ? "현재" : "다른 공간")
        let badge = NSTextField(labelWithString: badgeText)
        badge.font = .systemFont(ofSize: 10, weight: .semibold)
        badge.textColor = entry.onCurrentSpace ? .systemGreen : .systemOrange
        badge.setContentHuggingPriority(.required, for: .horizontal)

        rowStack.addArrangedSubview(iconView)
        rowStack.addArrangedSubview(titleLabel)
        rowStack.addArrangedSubview(badge)
        button.addSubview(rowStack)
        NSLayoutConstraint.activate([
            rowStack.topAnchor.constraint(equalTo: button.topAnchor),
            rowStack.leadingAnchor.constraint(equalTo: button.leadingAnchor),
            rowStack.trailingAnchor.constraint(equalTo: button.trailingAnchor),
            rowStack.bottomAnchor.constraint(equalTo: button.bottomAnchor)
        ])
        return button
    }

    private func updatePanelHeight() {
        let currentTop = panel.frame.origin.y + panel.frame.height
        var totalHeight = headerHeight
        if expanded {
            if !axWarningLabel.isHidden {
                totalHeight += 34
            }
            let contentRowsHeight = CGFloat(max(windows.count, 1)) * 38 + 14
            let listHeight = min(maxListHeight, contentRowsHeight)
            totalHeight += listHeight
        }
        let newFrame = NSRect(x: panel.frame.origin.x, y: currentTop - totalHeight, width: panelWidth, height: totalHeight)
        panel.setFrame(newFrame, display: true)
    }

    @objc private func activateWindowRow(_ sender: WindowRowButton) {
        guard let entry = sender.windowEntry,
              let app = NSRunningApplication(processIdentifier: entry.pid) else { return }

        if app.isHidden {
            app.unhide()
        }
        _ = app.activate(options: [])

        if AXIsProcessTrusted() {
            let axApp = AXUIElementCreateApplication(entry.pid)
            var windowsRef: CFTypeRef?
            if AXUIElementCopyAttributeValue(axApp, kAXWindowsAttribute as CFString, &windowsRef) == .success,
               let axWindows = windowsRef as? [AXUIElement] {
                var matchedWindow: AXUIElement?
                for axWindow in axWindows {
                    var wid: CGWindowID = 0
                    if _AXUIElementGetWindow(axWindow, &wid) == .success, wid == entry.windowID {
                        matchedWindow = axWindow
                        break
                    }
                }
                if matchedWindow == nil && !entry.title.isEmpty {
                    matchedWindow = axWindows.first { axWindow in
                        var titleRef: CFTypeRef?
                        return AXUIElementCopyAttributeValue(axWindow, kAXTitleAttribute as CFString, &titleRef) == .success
                            && (titleRef as? String) == entry.title
                    }
                }
                if let target = matchedWindow {
                    var minimizedRef: CFTypeRef?
                    if AXUIElementCopyAttributeValue(target, kAXMinimizedAttribute as CFString, &minimizedRef) == .success,
                       let minimized = minimizedRef as? Bool, minimized {
                        AXUIElementSetAttributeValue(target, kAXMinimizedAttribute as CFString, kCFBooleanFalse)
                    }
                    AXUIElementPerformAction(target, kAXRaiseAction as CFString)
                    AXUIElementSetAttributeValue(target, kAXMainAttribute as CFString, kCFBooleanTrue)
                    _ = app.activate(options: [])
                }
            }
        }

        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { [weak self] in
            self?.refreshWindowList()
        }
    }

    // MARK: - Remote Caps Lock -> Input Source Language Switch

    private func startEventTapIfNeeded() {
        if let tap = eventTap {
            if !CGEvent.tapIsEnabled(tap: tap) {
                CGEvent.tapEnable(tap: tap, enable: true)
            }
            return
        }
        let mask = (1 << CGEventType.flagsChanged.rawValue) | (1 << CGEventType.keyDown.rawValue)
        let refcon = Unmanaged.passUnretained(self).toOpaque()
        let callback: CGEventTapCallBack = { _, type, event, refcon in
            guard let refcon else { return Unmanaged.passUnretained(event) }
            let controller = Unmanaged<StarDeskRemoteController>.fromOpaque(refcon).takeUnretainedValue()
            return controller.handleEventTap(type: type, event: event)
        }
        let tap = CGEvent.tapCreate(
            tap: .cghidEventTap,
            place: .headInsertEventTap,
            options: .defaultTap,
            eventsOfInterest: CGEventMask(mask),
            callback: callback,
            userInfo: refcon
        ) ?? CGEvent.tapCreate(
            tap: .cgSessionEventTap,
            place: .headInsertEventTap,
            options: .defaultTap,
            eventsOfInterest: CGEventMask(mask),
            callback: callback,
            userInfo: refcon
        )
        guard let tap else { return }
        let source = CFMachPortCreateRunLoopSource(kCFAllocatorDefault, tap, 0)
        CFRunLoopAddSource(CFRunLoopGetMain(), source, .commonModes)
        CGEvent.tapEnable(tap: tap, enable: true)
        eventTap = tap
        runLoopSource = source
    }

    private func stopEventTap() {
        if let tap = eventTap {
            CGEvent.tapEnable(tap: tap, enable: false)
        }
        if let source = runLoopSource {
            CFRunLoopRemoveSource(CFRunLoopGetMain(), source, .commonModes)
            runLoopSource = nil
        }
        eventTap = nil
    }

    private func handleEventTap(type: CGEventType, event: CGEvent) -> Unmanaged<CGEvent>? {
        if type == .tapDisabledByTimeout || type == .tapDisabledByUserInput {
            if let tap = eventTap {
                CGEvent.tapEnable(tap: tap, enable: true)
            }
            return Unmanaged.passUnretained(event)
        }
        guard remoteActive && capsLockSwitchEnabled else {
            return Unmanaged.passUnretained(event)
        }
        guard event.getIntegerValueField(.eventSourceUserData) != kOwnEventTag else {
            return Unmanaged.passUnretained(event)
        }
        let keyCode = event.getIntegerValueField(.keyboardEventKeycode)
        guard keyCode == kCapsLockKeyCode else {
            return Unmanaged.passUnretained(event)
        }
        if type == .keyDown && event.getIntegerValueField(.keyboardEventAutorepeat) != 0 {
            return nil
        }

        let now = ProcessInfo.processInfo.systemUptime
        if now - lastCapsLockHandledAt < 0.18 {
            return Unmanaged.passUnretained(event)
        }
        lastCapsLockHandledAt = now

        let beforeSourceID = currentKeyboardInputSourceID()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.025) { [weak self] in
            guard let self, self.remoteActive && self.capsLockSwitchEnabled else { return }
            let afterSourceID = self.currentKeyboardInputSourceID()
            // If macOS already switched the input source natively (physical Mac keyboard), do nothing.
            if beforeSourceID != nil && afterSourceID != nil && beforeSourceID != afterSourceID {
                return
            }
            self.clearHardwareCapsLockIfNeeded()
            self.toggleAbcAndNonAbcInputSource()
        }
        return Unmanaged.passUnretained(event)
    }

    private func clearHardwareCapsLockIfNeeded() {
        let service = IOServiceGetMatchingService(kIOMainPortDefault, IOServiceMatching(kIOHIDSystemClass))
        guard service != 0 else { return }
        defer { IOObjectRelease(service) }
        var connect: io_connect_t = 0
        guard IOServiceOpen(service, mach_task_self_, UInt32(kIOHIDParamConnectType), &connect) == KERN_SUCCESS else { return }
        defer { IOServiceClose(connect) }
        var currentState = false
        if IOHIDGetModifierLockState(connect, Int32(kIOHIDCapsLockState), &currentState) == KERN_SUCCESS, currentState {
            _ = IOHIDSetModifierLockState(connect, Int32(kIOHIDCapsLockState), false)
        }
    }

    private func currentKeyboardInputSourceID() -> String? {
        guard let source = TISCopyCurrentKeyboardInputSource()?.takeRetainedValue(),
              let idPtr = TISGetInputSourceProperty(source, kTISPropertyInputSourceID) else { return nil }
        return Unmanaged<CFString>.fromOpaque(idPtr).takeUnretainedValue() as String
    }

    private func selectableKeyboardInputSources() -> [(id: String, source: TISInputSource)] {
        guard let list = TISCreateInputSourceList(nil, false)?.takeRetainedValue() as? [TISInputSource] else { return [] }
        var items: [(id: String, source: TISInputSource)] = []
        for src in list {
            guard let catPtr = TISGetInputSourceProperty(src, kTISPropertyInputSourceCategory),
                  (Unmanaged<CFString>.fromOpaque(catPtr).takeUnretainedValue() as String) == (kTISCategoryKeyboardInputSource as String),
                  let selPtr = TISGetInputSourceProperty(src, kTISPropertyInputSourceIsSelectCapable),
                  CFBooleanGetValue(Unmanaged<CFBoolean>.fromOpaque(selPtr).takeUnretainedValue()),
                  let idPtr = TISGetInputSourceProperty(src, kTISPropertyInputSourceID) else { continue }
            let id = Unmanaged<CFString>.fromOpaque(idPtr).takeUnretainedValue() as String
            items.append((id, src))
        }
        return items
    }

    private func toggleAbcAndNonAbcInputSource() {
        let sources = selectableKeyboardInputSources()
        guard let currentID = currentKeyboardInputSourceID() else { return }
        let isAbc = currentID == "com.apple.keylayout.ABC" || currentID == "com.apple.keylayout.US"

        if !isAbc {
            lastNonAbcSourceID = currentID
            if let abc = sources.first(where: { $0.id == "com.apple.keylayout.ABC" || $0.id == "com.apple.keylayout.US" }) {
                TISSelectInputSource(abc.source)
            }
            return
        }

        let target = sources.first(where: { $0.id == lastNonAbcSourceID })
            ?? sources.first(where: { $0.id.contains("Korean") })
            ?? sources.first(where: { $0.id != currentID })
        if let target {
            TISSelectInputSource(target.source)
        }
    }
}

@main
enum StarDeskRemoteHelperMain {
    static func main() {
        let app = NSApplication.shared
        let delegate = StarDeskRemoteController()
        app.delegate = delegate
        app.setActivationPolicy(.accessory)
        app.run()
    }
}
