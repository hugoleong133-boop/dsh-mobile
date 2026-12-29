import SwiftUI
import AVFoundation
import UIKit
import WebKit

/// 应用入口。DSH Mobile 是个 WKWebView 壳：
/// 真正的程序跑在电脑上，这里只负责「选软件 → 选通道 → 显示延迟」。
@main
struct DSHMobileApp: App {
    @UIApplicationDelegateAdaptor(AppDelegate.self) private var appDelegate
    @StateObject private var store = EndpointStore()

    init() {
        // 每次启动清掉 WebView 的「内存缓存 + 磁盘缓存」。
        // 原因：手机端一直命中缓存的旧 /__m/mobile.js，导致页面脚本更新不生效。
        // 只清缓存类数据，不动 Cookie / localStorage —— 不会掉登录、不会丢配对。
        let cacheTypes: Set<String> = [WKWebsiteDataTypeMemoryCache, WKWebsiteDataTypeDiskCache]
        WKWebsiteDataStore.default().removeData(ofTypes: cacheTypes, modifiedSince: .distantPast) {}

        AudioSessionManager.shared.start()
    }

    var body: some Scene {
        WindowGroup {
            RootView()
                .environmentObject(store)
                .preferredColorScheme(.dark)
        }
    }
}


// MARK: - 屏幕方向（每个软件独立设置）

/// 全局方向锁：App 的 supportedInterfaceOrientationsFor 只读这里，
/// 切换软件 / 改设置时由 EndpointStore.applyActiveOrientation() 更新它。
final class OrientationManager {
    static let shared = OrientationManager()
    private(set) var mask: UIInterfaceOrientationMask = .allButUpsideDown

    func apply(_ m: UIInterfaceOrientationMask) {
        mask = m
        DispatchQueue.main.async {
            guard #available(iOS 16.0, *) else { return }
            let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
            for scene in scenes {
                scene.requestGeometryUpdate(.iOS(interfaceOrientations: m)) { _ in }
                scene.keyWindow?.rootViewController?.setNeedsUpdateOfSupportedInterfaceOrientations()
            }
        }
    }

    static func mask(for value: String) -> UIInterfaceOrientationMask {
        switch value {
        case "portrait": return .portrait
        case "landscape": return .landscape
        default: return .allButUpsideDown
        }
    }
}

final class AppDelegate: NSObject, UIApplicationDelegate {
    private var dshmBgTask: UIBackgroundTaskIdentifier = .invalid

    private func dshmEndBg() {
        if dshmBgTask != .invalid {
            UIApplication.shared.endBackgroundTask(dshmBgTask)
            dshmBgTask = .invalid
        }
    }

    // 切到桌面后的 ~30s 内让 App 继续活着（WebSocket 不断），回来就不用「重新连接」
    func applicationDidEnterBackground(_ application: UIApplication) {
        dshmEndBg()
        dshmBgTask = application.beginBackgroundTask(withName: "dshm-keepalive") { [weak self] in
            self?.dshmEndBg()
        }
    }

    func applicationWillEnterForeground(_ application: UIApplication) {
        dshmEndBg()
    }

    func application(_ application: UIApplication,
                     supportedInterfaceOrientationsFor window: UIWindow?) -> UIInterfaceOrientationMask {
        OrientationManager.shared.mask
    }
}

// MARK: - 音频会话
//
// 目标：
//   1. 蓝牙/车载播放 TTS 不炸音 —— 需要 .allowBluetoothA2DP（高质量音乐通道），
//      只用 .allowBluetooth 会走 HFP 窄带（8–16 kHz），必然爆音。
//   2. 打开 App 时蓝牙还在握手也不炸 —— 需要锁定 48k 采样率，
//      否则 WebKit 的 AudioContext 按 8k/16k 初始化，之后重采样出杂音。
//   3. 不能影响语音输入（需要 .playAndRecord + 麦克风）与自动朗读
//      （需要 .playAndRecord，静音键打开时也要出声）。
//
// 重要教训：
//   上一版在 routeChange 回调里又调 setCategory / setActive，而这两者本身
//   会再次触发 routeChange —— 形成高频死循环，CPU 打满，整个 App 卡死
//   （表现就是「打字都打不动」）。
//   所以这里严格约束：
//     - setCategory 全程只在启动时调用一次；
//     - routeChange 回调里**只**重新声明采样率，绝不 setCategory / setActive；
//     - 回调用时间戳防抖，2 秒内重复事件直接忽略。
final class AudioSessionManager {
    static let shared = AudioSessionManager()
    private var routeObserver: NSObjectProtocol?
    private var lastHandled = Date.distantPast
    private var recording = false

    func start() {
        applyPlayback()
        routeObserver = NotificationCenter.default.addObserver(
            forName: AVAudioSession.routeChangeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            self?.handleRouteChange()
        }
    }

    /// 播放态：.playback + A2DP。
    /// 关键点：**不用 .playAndRecord**。playAndRecord 为了同时要麦克风，
    /// 会强迫蓝牙走 HFP（8–16 kHz 窄带），播放 TTS 就是「炸音」——
    /// 这正是加了 A2DP 仍无效的原因。playback 是纯输出，稳定走 A2DP。
    /// 另外 .playback 不受静音键影响，TTS 静音键下照样出声。
    func applyPlayback() {
        recording = false
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setCategory(.playback, mode: .default,
                                    options: [.allowBluetoothA2DP, .mixWithOthers])
        } catch {
            try? session.setCategory(.playback, mode: .default, options: [.mixWithOthers])
        }
        try? session.setPreferredSampleRate(48000)
        try? session.setPreferredIOBufferDuration(0.01)
        try? session.setActive(true)
    }

    /// 录音态：只有在网页真正请求麦克风时才切到 playAndRecord。
    /// 此时允许 HFP（蓝牙麦克风可用），录制结束立刻切回 playback。
    func beginRecording() {
        guard !recording else { return }
        recording = true
        let session = AVAudioSession.sharedInstance()
        let preferred: AVAudioSession.CategoryOptions = [
            .allowBluetooth, .allowBluetoothA2DP, .defaultToSpeaker, .mixWithOthers
        ]
        let fallback: AVAudioSession.CategoryOptions = [
            .allowBluetooth, .defaultToSpeaker, .mixWithOthers
        ]
        do {
            try session.setCategory(.playAndRecord, mode: .default, options: preferred)
        } catch {
            try? session.setCategory(.playAndRecord, mode: .default, options: fallback)
        }
        try? session.setPreferredSampleRate(48000)
        try? session.setPreferredIOBufferDuration(0.01)
        try? session.setActive(true)

        // 兜底：180 秒内未收到结束信号，自动恢复播放配置，避免一直停在窄带
        DispatchQueue.main.asyncAfter(deadline: .now() + 180) { [weak self] in
            guard let self, self.recording else { return }
            self.applyPlayback()
        }
    }

    func endRecording() {
        guard recording else { return }
        applyPlayback()
    }

    /// 路由变化只重新声明采样率，绝不改 category / setActive（会自触发死循环）
    private func handleRouteChange() {
        let now = Date()
        guard now.timeIntervalSince(lastHandled) >= 2.0 else { return }
        lastHandled = now
        try? AVAudioSession.sharedInstance().setPreferredSampleRate(48000)
        // 播放态下路由变了（插入耳机/连车载），重新激活一次是安全的：
        // 这里不用 setCategory，所以不会触发回调风暴。
        if !recording {
            try? AVAudioSession.sharedInstance().setActive(true)
        }
    }
}

// MARK: - 通道

enum DSHChannel: String, CaseIterable, Identifiable, Codable {
    case lan
    case funnel
    case tailnet

    var id: String { rawValue }

    var title: String {
        switch self {
        case .lan: return "局域网"
        case .funnel: return "Funnel"
        case .tailnet: return "tailnet"
        }
    }

    var caption: String {
        switch self {
        case .lan: return "同一 WiFi 下最快"
        case .funnel: return "公网 HTTPS，不需要 Tailscale"
        case .tailnet: return "需要 Tailscale 在线"
        }
    }

    var placeholder: String {
        switch self {
        case .lan: return "192.168.1.124:8765/?k=338599"
        case .funnel: return "https://xxx.ts.net/?k=338599"
        case .tailnet: return "http://xxx.ts.net:8765/?k=338599"
        }
    }

    var symbol: String {
        switch self {
        case .lan: return "wifi"
        case .funnel: return "globe.asia.australia"
        case .tailnet: return "network"
        }
    }
}

// MARK: - 软件（一个软件 = 一组通道地址）

struct AppTarget: Codable, Identifiable, Hashable {
    var id: UUID
    var name: String
    /// channel.rawValue -> 地址字符串
    var channels: [String: String]
    var accent: Int

    init(id: UUID = UUID(), name: String, channels: [String: String] = [:], accent: Int = 0) {
        self.id = id
        self.name = name
        self.channels = channels
        self.accent = accent
    }

    var configuredCount: Int {
        channels.values.filter { !$0.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }.count
    }

    var initial: String {
        String(name.trimmingCharacters(in: .whitespaces).prefix(1)).uppercased()
    }
}

// MARK: - 配色

enum Palette {
    static let accents: [Color] = [
        Color(red: 0.36, green: 0.47, blue: 1.00),   // 蓝
        Color(red: 0.28, green: 0.78, blue: 0.68),   // 青绿
        Color(red: 0.98, green: 0.60, blue: 0.30),   // 橙
        Color(red: 0.93, green: 0.42, blue: 0.62),   // 粉
        Color(red: 0.95, green: 0.78, blue: 0.30),   // 黄
        Color(red: 0.62, green: 0.46, blue: 0.96),   // 靛
    ]

    static func accent(_ index: Int) -> Color {
        accents[((index % accents.count) + accents.count) % accents.count]
    }

    /// 比纯黑亮一档，卡片才有层次
    static let background = LinearGradient(
        colors: [
            Color(red: 0.105, green: 0.105, blue: 0.135),
            Color(red: 0.055, green: 0.055, blue: 0.075),
        ],
        startPoint: .top,
        endPoint: .bottom
    )

    static let cardFill = Color.white.opacity(0.10)
    static let cardStroke = Color.white.opacity(0.14)
    static let cardFillDim = Color.white.opacity(0.045)
    static let cardStrokeDim = Color.white.opacity(0.09)
}

// MARK: - 存储

final class EndpointStore: ObservableObject {
    @Published private(set) var targets: [AppTarget] = []
    @Published private(set) var activeTargetId: UUID?
    @Published private(set) var activeChannel: DSHChannel?
    @Published var latency: Int?
    /// targetId(uuidString) -> auto|portrait|landscape
    @Published private(set) var orientations: [String: String] = [:]

    private static let targetsKey = "dshm.targets.v2"
    private static let orientKey = "dshm.orient.v1"
    private static let legacyChannelPrefix = "dshm.ch.channel."
    private static let legacyMultiKey = "dshm.endpoints"

    init() {
        load()
    }

    // MARK: 计算属性

    var activeTarget: AppTarget? {
        guard let activeTargetId else { return nil }
        return targets.first { $0.id == activeTargetId }
    }

    var activeURL: URL? {
        guard let activeTargetId, let activeChannel else { return nil }
        return url(in: activeTargetId, channel: activeChannel)
    }

    func target(_ id: UUID) -> AppTarget? {
        targets.first { $0.id == id }
    }

    func url(in targetId: UUID, channel: DSHChannel) -> URL? {
        guard let target = target(targetId),
              let raw = target.channels[channel.rawValue] else { return nil }
        return Self.parse(raw)
    }

    // MARK: 软件增删改

    @discardableResult
    func addTarget(name: String) -> UUID {
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        let target = AppTarget(
            name: trimmed.isEmpty ? "未命名" : trimmed,
            accent: targets.count
        )
        targets.append(target)
        persist()
        return target.id
    }

    func rename(_ id: UUID, to name: String) {
        guard let index = targets.firstIndex(where: { $0.id == id }) else { return }
        let trimmed = name.trimmingCharacters(in: .whitespacesAndNewlines)
        targets[index].name = trimmed.isEmpty ? "未命名" : trimmed
        persist()
    }

    func delete(_ id: UUID) {
        targets.removeAll { $0.id == id }
        if activeTargetId == id { disconnect() }
        persist()
    }

    // MARK: 地址

    static func parse(_ raw: String) -> URL? {
        var text = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        let lower = text.lowercased()
        if !lower.hasPrefix("http://") && !lower.hasPrefix("https://") {
            text = "http://" + text
        }
        guard var components = URLComponents(string: text), components.host != nil else { return nil }
        if components.path.isEmpty { components.path = "/" }
        return components.url
    }

    /// 保存即持久化 —— 这就是「自动锁定」
    func save(_ raw: String, in targetId: UUID, channel: DSHChannel) throws {
        guard let index = targets.firstIndex(where: { $0.id == targetId }) else { return }
        let trimmed = raw.trimmingCharacters(in: .whitespacesAndNewlines)
        if trimmed.isEmpty {
            targets[index].channels.removeValue(forKey: channel.rawValue)
        } else {
            guard let url = Self.parse(trimmed) else { throw StoreError.malformed }
            targets[index].channels[channel.rawValue] = url.absoluteString
        }
        persist()
    }

    // MARK: 连接

    func connect(targetId: UUID, channel: DSHChannel) {
        guard url(in: targetId, channel: channel) != nil else { return }
        activeTargetId = targetId
        activeChannel = channel
        latency = nil
        applyActiveOrientation()   // 打开该软件立即按它的设置转屏
    }

    func disconnect() {
        activeTargetId = nil
        activeChannel = nil
        latency = nil
        applyActiveOrientation()   // 回软件列表 → 纵向
    }

    // MARK: 屏幕方向

    func orientation(for id: UUID) -> String {
        orientations[id.uuidString] ?? "auto"
    }

    func setOrientation(_ value: String, for id: UUID) {
        orientations[id.uuidString] = value
        UserDefaults.standard.set(orientations, forKey: Self.orientKey)
        if activeTargetId == id { applyActiveOrientation() }
    }

    /// 把当前软件设置的方向应用到系统。
    /// 没有连接任何软件（在软件列表页）时，默认纵向。
    func applyActiveOrientation() {
        if let id = activeTargetId {
            OrientationManager.shared.apply(OrientationManager.mask(for: orientation(for: id)))
        } else {
            OrientationManager.shared.apply(.portrait)
        }
    }

    // MARK: 持久化

    private func persist() {
        if let data = try? JSONEncoder().encode(targets) {
            UserDefaults.standard.set(data, forKey: Self.targetsKey)
        }
    }

    private func load() {
        // 读回每个软件保存的屏幕方向（否则冷启动会全部退回“自动”）
        if let d = UserDefaults.standard.dictionary(forKey: Self.orientKey) as? [String: String] {
            orientations = d
        }
        if let data = UserDefaults.standard.data(forKey: Self.targetsKey),
           let decoded = try? JSONDecoder().decode([AppTarget].self, from: data) {
            targets = decoded
            return
        }

        // 从旧版本迁移成一个「DSH」条目
        var legacy: [String: String] = [:]
        for channel in DSHChannel.allCases {
            if let raw = UserDefaults.standard.string(forKey: Self.legacyChannelPrefix + channel.rawValue),
               !raw.isEmpty {
                legacy[channel.rawValue] = raw
            }
        }
        if legacy.isEmpty, let multi = UserDefaults.standard.string(forKey: Self.legacyMultiKey) {
            let parts = multi.split(whereSeparator: { $0 == "\n" || $0 == "," })
            for (index, part) in parts.enumerated() where index < DSHChannel.allCases.count {
                legacy[DSHChannel.allCases[index].rawValue] = String(part)
            }
        }
        if !legacy.isEmpty {
            targets = [AppTarget(name: "DSH", channels: legacy, accent: 0)]
            persist()
        }
    }

    enum StoreError: LocalizedError {
        case malformed

        var errorDescription: String? {
            "地址格式不对，形如 192.168.1.124:8765/?k=338599"
        }
    }
}
