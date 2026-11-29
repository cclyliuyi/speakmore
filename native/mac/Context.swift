// 光标周围的上下文：前台应用名、窗口标题、光标前后文字和选区。
// 用辅助功能（AX）在专用队列上读，不挡住主线程的按键 tap（同 Selection.swift）。
// 和 Windows 版（native/windows/context*.go）的回执一字不差：
//   {"event":"context","id":7,"app":"…","title":"…","window":123,"before":"…","selected":"…","after":"…","editable":true,"via":"ax","ms":12}
//   拦截或失败时带 reason（password / terminal / not_trusted / self / none / failed）

import AppKit

let defaultBeforeUnits = 1500
let defaultAfterUnits = 500
let maxTitleUnits = 300
let maxSelectedContextUnits = 2000

private let axContextTimeout: Float = 0.5
private let contextQueue = DispatchQueue(label: "speakmore.context")

private let terminalBundleIds: Set<String> = [
    "com.apple.Terminal",
    "com.googlecode.iterm2",
    "net.kovidgoyal.kitty",
    "co.zeit.hyper",
    "org.alacritty",
    "dev.warp.Warp-Stable",
    "com.github.wez.wezterm",
]

// MARK: - 纯逻辑（tests/main.swift 测）

/// 从末尾截取 limit 个 UTF-16 单元以内，不把一个字符（含代理对、组合字符）劈开
func clipTail(_ text: String, limit: Int) -> String {
    if limit <= 0 || text.isEmpty { return "" }
    if text.utf16.count <= limit { return text }
    var kept: [Character] = []
    var units = 0
    for character in text.reversed() {
        let size = String(character).utf16.count
        if units + size > limit { break }
        kept.append(character)
        units += size
    }
    return String(kept.reversed())
}

/// 按 UTF-16 偏移（AXSelectedTextRange 的 location / length）把整框文字拆成光标前、选中、光标后
func splitContextText(_ value: String, location: Int, length: Int, maxBefore: Int, maxAfter: Int)
    -> (before: String, selected: String, after: String)
{
    let utf16 = value.utf16
    let startOffset = max(0, min(location, utf16.count))
    let endOffset = max(startOffset, min(startOffset + max(0, length), utf16.count))
    let startIdx = String.Index(utf16Offset: startOffset, in: value)
    let endIdx = String.Index(utf16Offset: endOffset, in: value)
    let before = clipTail(String(value[..<startIdx]), limit: maxBefore)
    let selected = clipSelection(String(value[startIdx..<endIdx]), limit: maxSelectedContextUnits)
    let after = clipSelection(String(value[endIdx...]), limit: maxAfter)
    return (before, selected, after)
}

func contextEvent(
    id: Int,
    app: String,
    title: String,
    window: Int,
    before: String,
    selected: String,
    after: String,
    editable: Bool,
    via: String,
    reason: String?,
    ms: Int
) -> [String: Any] {
    var event: [String: Any] = [
        "event": "context",
        "id": id,
        "app": app,
        "title": clipSelection(title, limit: maxTitleUnits),
        "window": window,
        "before": reason == nil ? clipTail(before, limit: maxSelectionUnits) : "",
        "selected": reason == nil ? clipSelection(selected, limit: maxSelectedContextUnits) : "",
        "after": reason == nil ? clipSelection(after, limit: maxSelectionUnits) : "",
        "editable": editable,
        "via": via,
        "ms": ms,
    ]
    if let reason { event["reason"] = reason }
    return event
}

// MARK: - 辅助功能读取

private func axAttr(_ element: AXUIElement, _ name: String) -> CFTypeRef? {
    var value: CFTypeRef?
    guard AXUIElementCopyAttributeValue(element, name as CFString, &value) == .success else { return nil }
    return value
}

private func isSettable(_ element: AXUIElement, _ name: String) -> Bool {
    var settable = DarwinBoolean(false)
    guard AXUIElementIsAttributeSettable(element, name as CFString, &settable) == .success else { return false }
    return settable.boolValue
}

func context(id: Int, before maxBefore: Int, after maxAfter: Int) {
    let started = Date()
    let elapsed = { Int(Date().timeIntervalSince(started) * 1000) }
    let front = NSWorkspace.shared.frontmostApplication
    let appName = front?.localizedName ?? ""
    let pid = front?.processIdentifier ?? 0
    let bundleId = front?.bundleIdentifier ?? ""

    if pid == getpid() || pid == getppid() {
        emit(contextEvent(id: id, app: appName, title: "", window: Int(pid), before: "", selected: "", after: "",
                          editable: false, via: "ax", reason: "self", ms: elapsed()))
        return
    }
    if terminalBundleIds.contains(bundleId) {
        emit(contextEvent(id: id, app: appName, title: "", window: Int(pid), before: "", selected: "", after: "",
                          editable: false, via: "ax", reason: "terminal", ms: elapsed()))
        return
    }
    guard AXIsProcessTrusted() else {
        emit(contextEvent(id: id, app: appName, title: "", window: Int(pid), before: "", selected: "", after: "",
                          editable: false, via: "ax", reason: "not_trusted", ms: elapsed()))
        return
    }

    let clampedBefore = max(0, min(maxBefore, maxSelectionUnits))
    let clampedAfter = max(0, min(maxAfter, maxSelectionUnits))

    contextQueue.async {
        let appEl = AXUIElementCreateApplication(pid)
        AXUIElementSetMessagingTimeout(appEl, axContextTimeout)
        let focusedWin = axAttr(appEl, kAXFocusedWindowAttribute)
        let title = focusedWin.flatMap { axAttr($0 as! AXUIElement, kAXTitleAttribute) as? String } ?? ""

        let system = AXUIElementCreateSystemWide()
        AXUIElementSetMessagingTimeout(system, axContextTimeout)
        guard let rawEl = axAttr(system, kAXFocusedUIElementAttribute),
              CFGetTypeID(rawEl) == AXUIElementGetTypeID() else {
            emit(contextEvent(id: id, app: appName, title: title, window: Int(pid), before: "", selected: "", after: "",
                              editable: false, via: "ax", reason: "none", ms: elapsed()))
            return
        }
        let element = rawEl as! AXUIElement
        AXUIElementSetMessagingTimeout(element, axContextTimeout)

        let role = axAttr(element, kAXRoleAttribute) as? String ?? ""
        let subrole = axAttr(element, kAXSubroleAttribute) as? String ?? ""
        if role == "AXSecureTextField" || subrole == kAXSecureTextFieldSubrole {
            emit(contextEvent(id: id, app: appName, title: title, window: Int(pid), before: "", selected: "", after: "",
                              editable: false, via: "ax", reason: "password", ms: elapsed()))
            return
        }

        let editable = isSettable(element, kAXValueAttribute) || role == kAXTextFieldRole || role == kAXTextAreaRole
        if let value = axAttr(element, kAXValueAttribute) as? String {
            var location = value.utf16.count
            var length = 0
            if let rangeVal = axAttr(element, kAXSelectedTextRangeAttribute),
               CFGetTypeID(rangeVal) == AXValueGetTypeID() {
                var range = CFRange(location: 0, length: 0)
                if AXValueGetValue(rangeVal as! AXValue, .cfRange, &range) {
                    location = range.location
                    length = range.length
                }
            }
            let split = splitContextText(value, location: location, length: length,
                                         maxBefore: clampedBefore, maxAfter: clampedAfter)
            emit(contextEvent(id: id, app: appName, title: title, window: Int(pid), before: split.before,
                              selected: split.selected, after: split.after, editable: editable, via: "ax",
                              reason: nil, ms: elapsed()))
            return
        }

        let selected = axAttr(element, kAXSelectedTextAttribute) as? String ?? ""
        emit(contextEvent(id: id, app: appName, title: title, window: Int(pid), before: "", selected: selected,
                          after: "", editable: editable, via: "ax", reason: nil, ms: elapsed()))
    }
}
