import AppKit
import Combine
import ImageIO
import GPTNiangCore
import Darwin
import os

// Compatibility comparison for quota-worker handoff, independent of app updates.
private struct WorkerProtocolVersion: Comparable {
    private let parts: [String]
    init?(_ text: String) {
        let value = text.hasPrefix("v") ? String(text.dropFirst()) : text
        let parts = value.split(separator: ".", omittingEmptySubsequences: false).map(String.init)
        guard parts.count == 3, parts.allSatisfy({ !$0.isEmpty && $0.utf8.allSatisfy { 48...57 ~= $0 } && ($0 == "0" || !$0.hasPrefix("0")) }) else { return nil }
        self.parts = parts
    }
    static func < (lhs: Self, rhs: Self) -> Bool {
        for (a, b) in zip(lhs.parts, rhs.parts) where a != b { return a.count == b.count ? a < b : a.count < b.count }
        return false
    }
}

private struct QuotaWorkerRecord: Decodable {
    let token: String
    let pid: Int32
    let parentPid: Int32
    let at: Double?
    let version: String?
    let busy: Bool?
    let handoffProtocol: Int?
    var validIdentity: Bool { !token.isEmpty && pid > 0 && parentPid >= 0 }
}

private struct WorkerStopRequest: Equatable {
    let seconds: Int
    let nanoseconds: Int
    let contents: Data
}

private enum CharacterReaction: Equatable {
    case smile, completionSmile, dsExpression(String)
    case clickExpression(file: String, skin: String)
}

enum BubbleScene: Equatable {
    case quota, usage, quote
}

@MainActor
final class WidgetModel: ObservableObject {
    @Published var snapshot = UsageSnapshot()
    @Published var usageStats: AntigravityUsageStats?
    @Published var usageStatsBusy = false
    @Published var usageStatsError: String?
    @Published var bubbleScene: BubbleScene = .quota
    @Published var message: String?
    @Published var bubble = false
    @Published var sceneStarted = Date()
    @Published var colorMode: ColorMode
    @Published var fullChance: Double
    @Published var textChance: Double
    @Published var colorPaused: Bool
    @Published var colorScope: ColorScope = .none
    @Published var specialQuotes: String
    @Published var language: InterfaceLanguage
    @Published var bubbleTapAdvance: Bool
    @Published var displayScale = 1.0
    @Published var scale: Double
    @Published var volume: Double
    @Published var loginRequested: Bool
    @Published var followCodex: Bool
    @Published var desktopTopmost: Bool
    @Published var desktopLeft: Double?
    @Published var desktopBottom: Double?
    @Published var soundOn: Bool
    @Published var hideMenu: Bool
    @Published var completionEnabled = false
    @Published var isCompletionMessage = false {
        didSet {
            if oldValue != isCompletionMessage { blinkStartsAt = 0; refreshDisplayedCharacter() }
        }
    }
    @Published var completionConversationTitle: String?
    @Published var completionCost: Double?
    @Published var characterHovered = false
    var onManualBubble: (() -> Void)?
    var onCompletionClick: (() -> Void)?
    @Published var facingLeft = false
    var desktopNeedsMigration = false
    @Published var x: Double
    @Published var y: Double
    @Published var quoteText = ""
    @Published var settingsError: String?
    @Published var refreshing = false
    @Published var trackingNote: String?
    var interactionActive = false
    let profile: CompanionProfile
    let dataDirectory: URL
    let resources: URL
    private let backendVersion: String?
    @Published private(set) var characterImage: NSImage?
    @Published var selectedSkin: String
    @Published var dsUseOriginalArtwork: Bool
    @Published var dsAutoBlink: Bool
    @Published var moodExpressionLink: Bool
    @Published var showBubbleSticker: Bool
    @Published private(set) var randomExpressionStartTap: Int
    private var artworkCache: [String: NSImage] = [:]
    private var thumbnailCache: [String: NSImage] = [:]
    private var expressionPressed = false
    private var isPointerDown = false
    private var pointerDragged = false
    private var didLongPressPet = false
    private var petHoldGeneration = 0
    private var blinkStartsAt: TimeInterval = 0
    private var reaction: CharacterReaction?
    private var reactionUntil: TimeInterval = 0
    private var reactionHeldWithBubble = false
    private var reactionGeneration = 0
    private var needsBaseRestore = false
    private var lastDSClickAt = -Double.infinity
    private var dsClickCount = 0
    private var lastRandomDSExpression: String?
    private var lastCharacterClickAt = -Double.infinity
    private var characterClickCount = 0
    private var lastClickExpression: String?
    private var clickSequenceSkin: String?
    static let dsRapidExpressions = CompanionProfile.dsExpressions.map { $0.id } + ["smile-gentle", "smile-playful"]
    let defaults: UserDefaults
    private var worker: Process?
    private var workerInput: Pipe?
    private var workerOutput: Pipe?
    private let workerInbox = BackendPipeInbox()
    private var lastPipeHeartbeat: TimeInterval?
    private var lastPipePresence: String?
    private var lastWorkerStart = -Double.infinity
    private var lastWorkerCheck: TimeInterval?
    private var workerUnhealthySince: TimeInterval?
    private var workerReportedHeartbeat = false
    private var workerRecoveryPending = false
    private var workerRecoveryAvailable = true
    private var initialStopRequest: WorkerStopRequest?
    private var workerHandoff: (pid: Int32, token: String, legacyRequest: WorkerStopRequest?)?
    var workerRunning: Bool { worker?.isRunning == true }
    private var stderr: FileHandle?
    private var timer: Timer?
    private var quotes: [Quote] = []
    lazy var audio = WidgetAudio(data: dataDirectory, resources: resources,
        node: { [weak self] in self?.findNode() }, enabled: { [weak self] in self?.soundOn == true },
        volume: { [weak self] in self?.volume ?? 0 }, text: { [weak self] in self?.text($0) ?? $0 })
    private var lastQuote: String?
    private var quoteGeneration = 0
    private var refreshUntil = Date.distantPast
    private var lastStatusData: Data?
    private var lastUsageStatsData: Data?
    private var lastChecked: Double?
    private let logger = Logger(subsystem: "io.github.t7moris.GPTNiangMac", category: "worker")

    init(dataDirectory: URL, resources: URL, profile: CompanionProfile = .gpt) {
        self.profile = profile
        self.dataDirectory = dataDirectory; self.resources = resources
        let manifest = resources.appendingPathComponent("Backend/.codex-plugin/plugin.json")
        let metadata = (try? Data(contentsOf: manifest)).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
        backendVersion = metadata?["version"] as? String
        // Keep preferences together with quota state; no shared Codex config edits.
        let prefs = dataDirectory.appendingPathComponent("preferences.json")
        let values = (try? Data(contentsOf: prefs)).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
        let storedSkin = values["skin"] as? String ?? profile.defaultSkin
        let migrateDS = profile == .deepseek && (storedSkin == "ds-desktop-shy" || (storedSkin == "default" && values["dsUseOriginalArtwork"] == nil))
        let initialSkin = migrateDS ? "ds-desktop-auto" : storedSkin
        selectedSkin = initialSkin
        let useOriginalDS = values["dsUseOriginalArtwork"] as? Bool ?? false
        dsUseOriginalArtwork = useOriginalDS
        dsAutoBlink = values["dsAutoBlink"] as? Bool ?? false
        moodExpressionLink = values["moodExpressionLink"] as? Bool ?? true
        showBubbleSticker = values["showBubbleSticker"] as? Bool ?? true
        randomExpressionStartTap = min(10, max(1, values["randomExpressionStartTap"] as? Int ?? 3))
        let initialKey = (profile == .deepseek ? (useOriginalDS ? "original:" : "repaired:") : "") + initialSkin
        let initialImg = NSImage(contentsOf: profile.artworkURL(skin: initialSkin, resources: resources, data: dataDirectory, originalDS: useOriginalDS))
        if let initialImg { artworkCache[initialKey] = initialImg }
        characterImage = initialImg
        language = InterfaceLanguage(rawValue: values["language"] as? String ?? "system") ?? .system
        defaults = .standard
        colorMode = ColorMode(rawValue: values["colorMode"] as? String ?? "mixed") ?? .mixed
        fullChance = min(100, max(0, values["fullChance"] as? Double ?? 0.5))
        textChance = min(100, max(0, values["textChance"] as? Double ?? 3))
        colorPaused = values["colorPaused"] as? Bool ?? false
        specialQuotes = values["specialQuotes"] as? String ?? "Token来，Token来"
        bubbleTapAdvance = values["bubbleTapAdvance"] as? Bool ?? false
        scale = min(2.5, max(0.6, values["scale"] as? Double ?? 1))
        volume = min(1, max(0, values["volume"] as? Double ?? 0.9))
        loginRequested = UnifiedStartup.enabled
        followCodex = values["followCodex"] as? Bool ?? true
        desktopTopmost = values["desktopTopmost"] as? Bool ?? false
        desktopLeft = values["desktopLeft"] as? Double
        desktopBottom = values["desktopBottom"] as? Double
        soundOn = values["soundOn"] as? Bool ?? true
        hideMenu = values["hideMenu"] as? Bool ?? false
        completionEnabled = values["taskCompletionBubble"] as? Bool ?? false
        x = min(1, max(0, values["x"] as? Double ?? 1))
        y = min(1, max(0, values["y"] as? Double ?? 0))
        desktopNeedsMigration = !followCodex && desktopLeft == nil && values["layoutVersion"] == nil && !values.isEmpty
        do {
            try FileManager.default.createDirectory(at: dataDirectory, withIntermediateDirectories: true, attributes: [.posixPermissions: 0o700])
            try FileManager.default.setAttributes([.posixPermissions: 0o700], ofItemAtPath: dataDirectory.path)
        } catch { settingsError = text("無法建立本機資料目錄：%@", String(describing: error.localizedDescription)) }
        initialStopRequest = readStopRequest()
        loadQuotes()
        snapshot = UsageSnapshot(error: text("正在讀取目前帳戶的額度…"))
        if profile.usageStatsEnabled {
            loadSavedUsageStatsFromDisk()
        }
    }

    func text(_ key: String, _ args: String...) -> String { language.text(key, arguments: args) }

    func start() {
        guard profile.workerEnabled else { return }
        startWorker()
        timer = Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { [weak self] _ in
            MainActor.assumeIsolated { self?.tick() }
        }
        timer?.tolerance = 0.2
    }
    func stop() {
        timer?.invalidate(); timer = nil; audio.stop()
        writePresence(visible: false)
        closeWorkerPipes()
        if let worker, worker.isRunning { worker.terminate() }; worker = nil
        try? stderr?.close(); stderr = nil
    }
    func tick(now: TimeInterval = ProcessInfo.processInfo.systemUptime) {
        guard profile.workerEnabled else { return }
        if workerInput != nil {
            for bytes in workerInbox.drain() {
                guard let value = try? JSONSerialization.jsonObject(with: bytes) as? [String: Any] else { continue }
                if value["type"] as? String == "health", let pid = value["pid"] as? Int32, pid == worker?.processIdentifier { lastPipeHeartbeat = now }
                else if value["type"] as? String == "snapshot", let next = value["snapshot"] as? [String: Any], let data = try? JSONSerialization.data(withJSONObject: next, options: [.sortedKeys]) { readSnapshot(data) }
                else if value["type"] as? String == "usageStats", let next = value["stats"] as? [String: Any], let data = try? JSONSerialization.data(withJSONObject: next, options: [.sortedKeys]) { readUsageStats(data) }
                else if value["type"] as? String == "usageStatus" { usageStatsBusy = value["busy"] as? Bool ?? false }
                else if value["type"] as? String == "usageError" { usageStatsBusy = false; usageStatsError = value["error"] as? String }
                else if value["type"] as? String == "error" { refreshing = false }
            }
        } else {
            let file = dataDirectory.appendingPathComponent("status.json")
            if let data = try? Data(contentsOf: file) { readSnapshot(data) }
            else if lastStatusData != nil { lastStatusData = nil; snapshot = UsageSnapshot(error: text("正在讀取目前帳戶的額度…")) }
            if profile.usageStatsEnabled { loadSavedUsageStatsFromDisk() }
        }
        if Date() > refreshUntil { refreshing = false }
        guard settleWorkerHandoff() else { return }
        if (workerInput == nil || worker?.isRunning != true), let request = readStopRequest(), request != initialStopRequest {
            if let worker, worker.isRunning { worker.terminate() }
            return
        }
        if worker?.isRunning == true { checkOwnedWorker(now: now) }
        else { startWorker(now: now) }
    }
    func readSnapshot(_ data: Data) {
            if data != lastStatusData {
                lastStatusData = data
                snapshot = (try? JSONDecoder().decode(UsageSnapshot.self, from: data)) ?? UsageSnapshot(error: text("额度数据无法读取，请刷新。"))
                let checked = (try? JSONSerialization.jsonObject(with: data) as? [String: Any])?["checkedAt"] as? Double
                if checked != lastChecked { lastChecked = checked; refreshing = false }
            }
    }
    func readUsageStats(_ data: Data) {
        if data != lastUsageStatsData {
            lastUsageStatsData = data
            if let decoded = try? JSONDecoder().decode(AntigravityUsageStats.self, from: data) {
                usageStats = decoded
                usageStatsError = nil
            }
        }
    }
    private func loadSavedUsageStatsFromDisk() {
        let file = dataDirectory.appendingPathComponent("usage-stats.json")
        if let data = try? Data(contentsOf: file) { readUsageStats(data) }
    }
    private func workerRecord(_ name: String) throws -> QuotaWorkerRecord? {
        do {
            let data = try Data(contentsOf: dataDirectory.appendingPathComponent(name))
            return try JSONDecoder().decode(QuotaWorkerRecord.self, from: data)
        } catch let error as NSError {
            if error.domain == NSCocoaErrorDomain && error.code == NSFileReadNoSuchFileError { return nil }
            throw error
        }
    }
    private func liveWorker(owner: QuotaWorkerRecord?, status: QuotaWorkerRecord?,
                            isAlive: (Int32) -> Bool) -> QuotaWorkerRecord? {
        guard let owner, let status, owner.validIdentity, status.validIdentity,
              status.token == owner.token, status.pid == owner.pid, status.parentPid == owner.parentPid,
              isAlive(owner.pid), owner.parentPid == 0 || isAlive(owner.parentPid) else { return nil }
        return status
    }
    private func freshWorker(_ status: QuotaWorkerRecord, now: Date) -> Bool {
        guard let at = status.at, at.isFinite else { return false }
        let age = now.timeIntervalSince1970 * 1000 - at
        return age >= 0 && age < 5000
    }
    func workerHealthy(version: String, now: Date = Date(),
                       isAlive: (Int32) -> Bool = { kill($0, 0) == 0 || errno == EPERM }) -> Bool {
        guard !version.isEmpty, backendVersion == version,
              let status = liveWorker(owner: try? workerRecord("worker.lock"),
                                      status: try? workerRecord("worker-status.json"), isAlive: isAlive),
              status.version == version else { return false }
        return freshWorker(status, now: now)
    }
    private func checkOwnedWorker(now: TimeInterval) {
        guard let worker, worker.isRunning, !workerRecoveryPending else { return }
        // A pause of the GUI/timer (including sleep) is not a continuous outage.
        let gap = lastWorkerCheck.map { now - $0 }
        lastWorkerCheck = now.isFinite ? now : nil
        if !(gap.map { $0 >= 0 && $0 <= 3 } ?? false) { workerUnhealthySince = nil }
        guard now.isFinite else { return }
        let pipeHealthy = workerInput != nil && lastPipeHeartbeat.map { now >= $0 && now - $0 < 5 } == true
        let fileHealthy = workerInput == nil && liveWorker(owner: try? workerRecord("worker.lock"),
                                   status: try? workerRecord("worker-status.json"),
                                   isAlive: { kill($0, 0) == 0 || errno == EPERM }).map { $0.pid == worker.processIdentifier && $0.parentPid == getpid() && freshWorker($0, now: Date()) } == true
        if pipeHealthy || fileHealthy {
            // Query success, busy state and bundle version do not define liveness.
            workerReportedHeartbeat = true; workerUnhealthySince = nil
            workerRecoveryAvailable = true
            return
        }
        if workerUnhealthySince == nil { workerUnhealthySince = now }
        let grace: TimeInterval = workerReportedHeartbeat ? 10 : 30
        // Compare deadlines directly to avoid cancellation rounding just below
        // the boundary when fractional uptime crosses a floating-point range.
        guard workerRecoveryAvailable, now >= (workerUnhealthySince ?? now) + grace else { return }
        // Only the Process created by this GUI is signalled. Wait for its exit;
        // no foreign PID, lock removal or SIGKILL fallback is used.
        workerRecoveryPending = true; workerRecoveryAvailable = false
        lastWorkerStart = now
        worker.terminate()
        logger.error("Owned quota worker lost its heartbeat; requested one recovery")
    }
    private func readStopRequest(_ source: URL? = nil) -> WorkerStopRequest? {
        let file = source ?? dataDirectory.appendingPathComponent("stop.flag")
        guard let handle = try? FileHandle(forReadingFrom: file) else { return nil }
        defer { try? handle.close() }
        var before = stat(), after = stat()
        guard fstat(handle.fileDescriptor, &before) == 0,
              before.st_mode & S_IFMT == S_IFREG, before.st_size > 0, before.st_size <= 4096,
              let data = try? handle.read(upToCount: 4097), data.count == Int(before.st_size),
              fstat(handle.fileDescriptor, &after) == 0, before.st_size == after.st_size,
              before.st_mtimespec.tv_sec == after.st_mtimespec.tv_sec,
              before.st_mtimespec.tv_nsec == after.st_mtimespec.tv_nsec else { return nil }
        return WorkerStopRequest(seconds: Int(before.st_mtimespec.tv_sec),
                                 nanoseconds: Int(before.st_mtimespec.tv_nsec), contents: data)
    }
    private func settleWorkerHandoff() -> Bool {
        guard let handoff = workerHandoff else { return true }
        let current = readStopRequest()
        if let legacy = handoff.legacyRequest {
            guard current == legacy else { workerHandoff = nil; return true }
        } else if let current, current != initialStopRequest {
            workerHandoff = nil; return true
        }
        let owner: QuotaWorkerRecord?
        do { owner = try workerRecord("worker.lock") } catch { return false }
        if let owner {
            guard owner.validIdentity else { return false }
            if owner.token == handoff.token {
                guard owner.pid == handoff.pid else { return false }
                if kill(handoff.pid, 0) == 0 || errno == EPERM { return false }
            }
        }
        if let legacy = handoff.legacyRequest { initialStopRequest = legacy }
        workerHandoff = nil; return true
    }
    private func waitForSharedWorker(now: TimeInterval) -> Bool {
        guard let owner = try? workerRecord("worker.lock"), owner.validIdentity,
              kill(owner.pid, 0) == 0 || errno == EPERM else { return false }
        guard UUID(uuidString: owner.token) != nil else { return false }
        // A live GUI keeps its writer. Busy, stale or unknown state waits without contenders.
        guard owner.parentPid == 0, let backendVersion, !backendVersion.isEmpty,
              let status = try? workerRecord("worker-status.json"),
              let record = liveWorker(owner: owner, status: status, isAlive: { kill($0, 0) == 0 || errno == EPERM }),
              record.busy == false, freshWorker(record, now: Date()),
              now >= lastWorkerStart + 5 else { return true }
        guard let installed = WorkerProtocolVersion(backendVersion), record.handoffProtocol == nil || record.handoffProtocol == 1 else { return true }
        if let version = record.version {
            guard let previous = WorkerProtocolVersion(version), previous < installed else { return true }
        } else if record.handoffProtocol != nil { return true }
        let modern = record.handoffProtocol == 1
        let file = dataDirectory.appendingPathComponent(modern ? "worker-handoff-" + owner.token + ".flag" : "stop.flag")
        // Never replace another stop request. A private request already targets this same owner.
        if FileManager.default.fileExists(atPath: file.path) {
            if modern, readStopRequest(file) != nil {
                lastWorkerStart = now; workerHandoff = (owner.pid, owner.token, nil)
            }
            return true
        }
        guard let latest = try? workerRecord("worker.lock"), latest.token == owner.token,
              latest.pid == owner.pid, latest.parentPid == 0 else { return true }
        let descriptor = Darwin.open(file.path, O_WRONLY | O_CREAT | O_EXCL | O_NOFOLLOW | O_CLOEXEC, 0o600)
        guard descriptor >= 0 else { return true }
        let handle = FileHandle(fileDescriptor: descriptor, closeOnDealloc: true)
        defer { try? handle.close() }
        lastWorkerStart = now
        let data = Data(("worker-handoff:" + owner.token + ":" + UUID().uuidString).utf8)
        do {
            try handle.write(contentsOf: data)
            if modern { workerHandoff = (owner.pid, owner.token, nil) }
            else if let request = readStopRequest(file), request.contents == data { workerHandoff = (owner.pid, owner.token, request) }
        } catch { logger.error("Quota worker handoff request could not be written") }
        return true
    }
    private func startWorker(now: TimeInterval = ProcessInfo.processInfo.systemUptime) {
        guard worker?.isRunning != true, settleWorkerHandoff() else { return }
        // Preserve requests from this GUI session; reopening the app can resume.
        if let request = readStopRequest(), request != initialStopRequest { return }
        // Reuse an initialized writer of this bundle version instead of spawning contenders.
        if let backendVersion, workerHealthy(version: backendVersion) {
            workerRecoveryPending = false
            return
        }
        if waitForSharedWorker(now: now) { return }
        // Keep per-second state reads; only failed process starts receive a cooldown.
        guard now >= lastWorkerStart + 5 else { return }
        lastWorkerStart = now
        worker = nil
        closeWorkerPipes()
        lastWorkerCheck = nil; workerUnhealthySince = nil; workerReportedHeartbeat = false
        workerRecoveryPending = false
        try? stderr?.close(); stderr = nil
        guard let node = findNode() else {
            snapshot = UsageSnapshot(error: text("找不到 Node.js 20+。請先安裝 Node.js，再重新開啟 GPT 娘。"))
            return
        }
        let backend = resources.appendingPathComponent("Backend")
        let configURL = dataDirectory.appendingPathComponent("installation.json")
        do {
            let saved = (try? Data(contentsOf: configURL))
                .flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] }
            let configured = saved?["codexPath"] as? String ?? "codex"
            let codexPath = configured.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty ? "codex" : configured
            try writeJSON(["dataDir": dataDirectory.path, "nodePath": node.path, "codexPath": codexPath], to: configURL)
            let log = dataDirectory.appendingPathComponent("worker.log")
            // Only the last worker startup's sanitized errors are useful.
            try Data().write(to: log, options: .atomic)
            stderr = try FileHandle(forWritingTo: log)
            let process = Process()
            let stdio = FileManager.default.fileExists(atPath: backend.appendingPathComponent("runtime/gui-worker.mjs").path)
            process.executableURL = node
            process.arguments = [backend.appendingPathComponent("runtime/" + profile.workerScript).path, configURL.path, String(ProcessInfo.processInfo.processIdentifier), "--inherit-stop"]
            let input = Pipe(), output = Pipe(), inbox = workerInbox, token = inbox.reset()
            process.standardInput = stdio ? input : FileHandle.nullDevice
            process.standardOutput = stdio ? output : FileHandle.nullDevice
            if stdio { output.fileHandleForReading.readabilityHandler = { handle in
                let data = handle.availableData
                if data.isEmpty { handle.readabilityHandler = nil; return }
                inbox.append(data, token: token)
            } }
            process.standardError = stderr
            var env = ProcessInfo.processInfo.environment
            env["PATH"] = [node.deletingLastPathComponent().path, "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin", env["PATH"] ?? ""].joined(separator: ":")
            if stdio { env["AI_PETS_GUI_STDIO"] = "1" }
            process.environment = env
            try process.run(); worker = process
            if stdio { workerInput = input; workerOutput = output; lastPipeHeartbeat = nil; lastPipePresence = nil }
            lastWorkerCheck = now; workerUnhealthySince = now
            logger.info("Quota worker started")
        } catch { snapshot = UsageSnapshot(error: text("額度背景程序無法啟動：%@", String(describing: error.localizedDescription))) }
    }
    func findNode() -> URL? {
        let env = ProcessInfo.processInfo.environment
        let candidates = [env["GPT_NIANG_NODE"], resources.appendingPathComponent("node").path,
                          "/opt/homebrew/opt/node@22/bin/node", "/opt/homebrew/bin/node", "/usr/local/bin/node"]
            .compactMap { $0 } + (env["PATH"] ?? "").split(separator: ":").map { String($0) + "/node" }
        return candidates.first(where: { FileManager.default.isExecutableFile(atPath: $0) }).map { URL(fileURLWithPath: $0) }
    }
    func refresh(renewBubble: Bool = false, includeUsage: Bool = false) {
        if profile.quotaEnabled {
            refreshing = true; refreshUntil = Date().addingTimeInterval(22)
            if renewBubble && bubble && bubbleScene == .quota && message == nil { restartTTL(delay: 0) }
            requestRefreshFlag()
        }
        if includeUsage && profile.usageStatsEnabled { refreshUsageStats() }
    }
    func refreshUsageStats() {
        guard profile.usageStatsEnabled else { return }
        usageStatsError = nil
        if workerInput != nil, sendWorker(["type": "refreshUsage"]) {
            usageStatsBusy = true
        }
    }
    func hideBubble() {
        onManualBubble?(); isCompletionMessage = false; quoteGeneration += 1; bubble = false; updateAppearance()
        clearBubbleHeldReaction()
    }
    func toggleQuota() {
        if bubble && bubbleScene == .quota && message == nil { hideBubble() } else { showQuota() }
    }
    func toggleUsage() {
        if bubble && bubbleScene == .usage && message == nil { hideBubble() } else { showUsage() }
    }
    func resetPosition() {
        if followCodex { x = 1; y = 0 } else { desktopLeft = nil; desktopBottom = nil }
        hideBubble(); savePreferences()
    }
    func writePresence(visible: Bool) {
        guard profile.quotaEnabled else { return }
        if workerInput != nil {
            let quotaVisible = visible && bubble && bubbleScene == .quota && message == nil && !isCompletionMessage
            let key = "\(visible):\(quotaVisible)"
            if lastPipePresence != key, sendWorker(["type": "presence", "visible": visible, "quotaVisible": quotaVisible]) { lastPipePresence = key }
            return
        }
        try? writeJSON(["visible": visible, "at": Date().timeIntervalSince1970 * 1000,
                        "pid": ProcessInfo.processInfo.processIdentifier], to: dataDirectory.appendingPathComponent("presence.json"))
    }
    func savePreferences() {
        let file = dataDirectory.appendingPathComponent("preferences.json")
        var values = (try? Data(contentsOf: file)).flatMap { try? JSONSerialization.jsonObject(with: $0) as? [String: Any] } ?? [:]
        let current: [String: Any] = ["layoutVersion": 2, "scale": scale, "volume": volume, "followCodex": followCodex, "loginRequested": loginRequested, "x": x, "y": y,
            "colorMode": colorMode.rawValue, "fullChance": fullChance, "textChance": textChance, "colorPaused": colorPaused,
            "specialQuotes": specialQuotes, "bubbleTapAdvance": bubbleTapAdvance, "language": language.rawValue,
            "desktopTopmost": desktopTopmost, "soundOn": soundOn, "hideMenu": hideMenu, "taskCompletionBubble": completionEnabled]
        values.merge(current) { _, new in new }
        values["skin"] = selectedSkin
        values["moodExpressionLink"] = moodExpressionLink
        values["showBubbleSticker"] = showBubbleSticker
        if profile == .deepseek {
            values["dsUseOriginalArtwork"] = dsUseOriginalArtwork
            values["dsAutoBlink"] = dsAutoBlink
        }
        values["randomExpressionStartTap"] = randomExpressionStartTap
        values["desktopLeft"] = desktopLeft; values["desktopBottom"] = desktopBottom
        try? writeJSON(values, to: file)
    }
    func reloadCharacter() {
        expressionPressed = false; isPointerDown = false; pointerDragged = false; didLongPressPet = false
        petHoldGeneration += 1; blinkStartsAt = 0
        resetCharacterClickSequence()
        // A skin switch must never leave a stale expression on the newly selected look.
        // Completion smiles stay active and resolve through the newly chosen skin.
        switch reaction {
        case .clickExpression?, .dsExpression?, .smile?:
            reaction = nil; reactionUntil = 0; reactionHeldWithBubble = false; reactionGeneration += 1
        default:
            break
        }
        refreshDisplayedCharacter()
        savePreferences()
    }
    var bubbleStickerImage: NSImage? {
        let key = "sticker:" + profile.rawValue
        if let image = artworkCache[key] { return image }
        let url = profile.expressionURL(for: profile.bubbleStickerRelativePath, resources: resources, data: dataDirectory)
        let image = NSImage(contentsOf: url)
        if let image { artworkCache[key] = image }
        return image
    }
    private func completionArtwork() -> NSImage? {
        let relative = profile.completionImageRelativePath(skin: selectedSkin)
        let key = "completion:" + relative
        if let image = artworkCache[key] { return image }
        let url = profile.expressionURL(for: relative, resources: resources, data: dataDirectory)
        let image = NSImage(contentsOf: url)
        if let image { artworkCache[key] = image }; return image
    }
    private func pettingArtwork() -> NSImage? {
        if profile == .deepseek {
            guard selectedSkin == "ds-desktop-auto" else { return nil }
            return artwork(for: "ds-desktop-stroking")
        }
        guard let relative = profile.pettingImageRelativePath(skin: selectedSkin) else { return nil }
        let key = "petting:" + profile.rawValue + ":" + relative
        if let image = artworkCache[key] { return image }
        let url = profile.expressionURL(for: relative, resources: resources, data: dataDirectory)
        let image = NSImage(contentsOf: url)
        if let image { artworkCache[key] = image }
        return image
    }
    private func refreshDisplayedCharacter(now: TimeInterval = ProcessInfo.processInfo.systemUptime) {
        needsBaseRestore = true
        updateCharacterExpression(now: now)
    }
    private func showCharacterImage(_ image: NSImage?) {
        if characterImage !== image { characterImage = image }
    }
    private func clearBubbleHeldReaction(now: TimeInterval = ProcessInfo.processInfo.systemUptime) {
        guard reactionHeldWithBubble, reaction != .completionSmile else { return }
        reaction = nil; reactionUntil = 0; reactionHeldWithBubble = false; reactionGeneration += 1
        refreshDisplayedCharacter(now: now)
    }
    private func showReaction(_ next: CharacterReaction, now: TimeInterval, duration: Double = 1.5, holdWithBubble: Bool = false) {
        reaction = next
        reactionHeldWithBubble = holdWithBubble && next != .completionSmile
        reactionUntil = reactionHeldWithBubble ? .infinity : now + duration
        reactionGeneration += 1
        let generation = reactionGeneration
        refreshDisplayedCharacter(now: now)
        if !reactionHeldWithBubble {
            DispatchQueue.main.asyncAfter(deadline: .now() + duration) { [weak self] in
                guard let self, self.reactionGeneration == generation else { return }
                self.reaction = nil; self.reactionUntil = 0; self.reactionHeldWithBubble = false
                self.refreshDisplayedCharacter()
            }
        }
    }
    private func dsReactionArtwork(_ key: String) -> NSImage? {
        if key == "smile-gentle" { return completionArtwork() }
        if key == "smile-playful" {
            let cacheKey = "completion:deepseek-smile-playful.png"
            if let image = artworkCache[cacheKey] { return image }
            let image = NSImage(contentsOf: resources.appendingPathComponent("completion-smiles/deepseek-smile-playful.png"))
            if let image { artworkCache[cacheKey] = image }; return image
        }
        let cacheKey = "repaired:ds-desktop-" + key
        if let image = artworkCache[cacheKey] { return image }
        let image = NSImage(contentsOf: profile.artworkURL(skin: "ds-desktop-" + key, resources: resources, data: dataDirectory, originalDS: false))
        if let image { artworkCache[cacheKey] = image }; return image
    }
    private func clickReactionArtwork(_ file: String, skin: String) -> NSImage? {
        guard skin == selectedSkin, profile.clickExpressionFiles(skin: skin).contains(file) else { return nil }
        let key = "click:" + profile.rawValue + ":" + skin + ":" + file
        if let image = artworkCache[key] { return image }
        let url = profile.expressionURL(for: file, resources: resources, data: dataDirectory)
        let image = NSImage(contentsOf: url)
        if let image { artworkCache[key] = image }; return image
    }
    func artwork(for skin: String) -> NSImage? {
        let key = (profile == .deepseek ? (dsUseOriginalArtwork ? "original:" : "repaired:") : "") + skin
        if let image = artworkCache[key] { return image }
        let image = NSImage(contentsOf: profile.artworkURL(skin: skin, resources: resources, data: dataDirectory, originalDS: dsUseOriginalArtwork))
        if let image { artworkCache[key] = image }; return image
    }
    /// Lightweight 160px thumbnail for Settings gallery tiles so opening Settings
    /// does not decode dozens of full 1254px RGBA bitmaps into permanent RAM.
    func galleryThumbnail(for skin: String) -> NSImage? {
        let key = (profile == .deepseek ? (dsUseOriginalArtwork ? "original:" : "repaired:") : "") + skin
        if let cached = thumbnailCache[key] { return cached }
        let url = profile.artworkURL(skin: skin, resources: resources, data: dataDirectory, originalDS: dsUseOriginalArtwork)
        guard let source = CGImageSourceCreateWithURL(url as CFURL, nil) else { return artwork(for: skin) }
        let options: [CFString: Any] = [
            kCGImageSourceCreateThumbnailFromImageAlways: true,
            kCGImageSourceThumbnailMaxPixelSize: 160,
            kCGImageSourceCreateThumbnailWithTransform: true,
            kCGImageSourceShouldCacheImmediately: true
        ]
        guard let cg = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary) else { return artwork(for: skin) }
        let thumb = NSImage(cgImage: cg, size: NSSize(width: cg.width, height: cg.height))
        thumbnailCache[key] = thumb
        return thumb
    }
    func characterDragMoved(now: TimeInterval = ProcessInfo.processInfo.systemUptime) {
        pointerDragged = true
        petHoldGeneration += 1
        if expressionPressed {
            expressionPressed = false
            updateCharacterExpression(now: now)
        }
    }
    func activateLongPressPet(now: TimeInterval = ProcessInfo.processInfo.systemUptime) {
        guard isPointerDown, !pointerDragged, pettingArtwork() != nil else { return }
        expressionPressed = true
        didLongPressPet = true
        if profile == .deepseek && dsAutoBlink { blinkStartsAt = now + 5 }
        updateCharacterExpression(now: now)
    }
    func characterPressChanged(_ down: Bool, now: TimeInterval = ProcessInfo.processInfo.systemUptime) {
        if down {
            isPointerDown = true
            pointerDragged = false
            didLongPressPet = false
            petHoldGeneration += 1
            guard pettingArtwork() != nil else { return }
            let generation = petHoldGeneration
            // Only enter petting face on a deliberate hold (>= 0.25s) so quick clicks never flash the petting sprite.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self] in
                guard let self, self.petHoldGeneration == generation else { return }
                self.activateLongPressPet()
            }
        } else {
            isPointerDown = false
            petHoldGeneration += 1
            guard expressionPressed else { return }
            let generation = petHoldGeneration
            // Gently keep the cozy petting face for 0.55s after lifting a headpat hold, then restore cleanly.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.55) { [weak self] in
                guard let self, self.petHoldGeneration == generation, !self.isPointerDown else { return }
                self.expressionPressed = false
                self.refreshDisplayedCharacter()
            }
        }
    }
    func updateCharacterExpression(now: TimeInterval = ProcessInfo.processInfo.systemUptime) {
        if reaction != nil && now >= reactionUntil {
            reaction = nil; reactionUntil = 0; reactionHeldWithBubble = false; reactionGeneration += 1; needsBaseRestore = true
        }
        if isCompletionMessage || reaction == .completionSmile, let image = completionArtwork() {
            showCharacterImage(image); needsBaseRestore = true; return
        }
        if expressionPressed, let image = pettingArtwork() {
            showCharacterImage(image); needsBaseRestore = true; return
        }
        if reaction == .smile, let image = completionArtwork() {
            showCharacterImage(image); needsBaseRestore = true; return
        }
        if profile == .deepseek, case let .dsExpression(key)? = reaction, let image = dsReactionArtwork(key) {
            showCharacterImage(image); needsBaseRestore = true; return
        }
        if case let .clickExpression(file, skin)? = reaction, let image = clickReactionArtwork(file, skin: skin) {
            showCharacterImage(image); needsBaseRestore = true; return
        }
        guard profile == .deepseek, selectedSkin == "ds-desktop-auto", dsAutoBlink else {
            if needsBaseRestore { showCharacterImage(artwork(for: selectedSkin)); needsBaseRestore = false }
            return
        }
        let expression: String
        if expressionPressed { expression = "stroking" }
        else if isCompletionMessage { expression = "main" }
        else {
            if blinkStartsAt == 0 { blinkStartsAt = now + 5 }
            let elapsed = now - blinkStartsAt
            if elapsed < 0 { expression = "main" }
            else if elapsed < 0.08 { expression = "half_closed_eyes" }
            else if elapsed < 0.18 { expression = "close_eyes" }
            else if elapsed < 0.27 { expression = "half_open_eyes" }
            else { expression = "main"; blinkStartsAt = now + 5 }
        }
        showCharacterImage(artwork(for: "ds-desktop-" + expression)); needsBaseRestore = false
    }
    func migrateDesktopPosition(area: CGRect, size: CGSize) {
        guard desktopNeedsMigration else { return }
        let frame = WidgetPlacement.frame(host: area, visibleScreen: area, size: size, x: x, y: y)
        desktopLeft = frame.minX; desktopBottom = frame.minY
        desktopNeedsMigration = false; savePreferences()
    }
    func showQuota() {
        guard profile.quotaEnabled else { showQuote(); return }
        onManualBubble?(); isCompletionMessage = false
        let opening = !bubble
        let switching = bubbleScene != .quota || message != nil
        bubbleScene = .quota
        message = nil; bubble = true
        updateAppearance()
        restartTTL(delay: opening ? 0.52 : switching ? 0.28 : 0)
        if opening { requestRefreshFlag() }
    }
    func showUsage() {
        guard profile.usageStatsEnabled else { showQuota(); return }
        onManualBubble?(); isCompletionMessage = false
        let opening = !bubble
        let switching = bubbleScene != .usage || message != nil
        bubbleScene = .usage
        message = nil; bubble = true
        updateAppearance()
        restartTTL(delay: opening ? 0.52 : switching ? 0.28 : 0, ttl: 6.5)
    }
    private func resetCharacterClickSequence() {
        lastCharacterClickAt = -Double.infinity; characterClickCount = 0
        lastClickExpression = nil; clickSequenceSkin = nil
    }
    func setRandomExpressionStartTap(_ value: Int) {
        let selected = min(10, max(1, value))
        guard randomExpressionStartTap != selected else { return }
        randomExpressionStartTap = selected
        resetCharacterClickSequence()
        dsClickCount = 0; lastDSClickAt = -Double.infinity; lastRandomDSExpression = nil
        savePreferences()
    }
    private func showCharacterClickReaction(now: TimeInterval, scene: BubbleScene, choosing: (([String]) -> String)?) {
        if clickSequenceSkin != selectedSkin { resetCharacterClickSequence(); clickSequenceSkin = selectedSkin }
        characterClickCount = now >= lastCharacterClickAt && now - lastCharacterClickAt <= 1 ? characterClickCount + 1 : 1
        lastCharacterClickAt = now
        let files = profile.clickExpressionFiles(skin: selectedSkin).filter { clickReactionArtwork($0, skin: selectedSkin) != nil }
        if characterClickCount >= randomExpressionStartTap, !files.isEmpty {
            let available = (completionArtwork() == nil ? [] : ["smile"]) + files
            let alternatives = available.filter { $0 != lastClickExpression }
            let pool = alternatives.isEmpty ? available : alternatives
            guard let fallback = pool.randomElement() else { showReaction(.smile, now: now, holdWithBubble: bubble); return }
            let requested = choosing?(pool) ?? fallback
            let selected = pool.contains(requested) ? requested : fallback
            lastClickExpression = selected
            showReaction(selected == "smile" ? .smile : .clickExpression(file: selected, skin: selectedSkin), now: now, holdWithBubble: bubble)
            return
        }
        if moodExpressionLink {
            let mood: String?
            switch scene {
            case .quote:
                mood = PetMoodMatcher.expressionForQuote(message ?? "", profile: profile, skin: selectedSkin)
            case .usage:
                mood = PetMoodMatcher.expressionForUsage(usageStats, profile: profile, skin: selectedSkin)
            case .quota:
                mood = PetMoodMatcher.expressionForQuota(snapshot, profile: profile, skin: selectedSkin)
            }
            if let mood, mood != "smile", clickReactionArtwork(mood, skin: selectedSkin) != nil {
                lastClickExpression = mood
                showReaction(.clickExpression(file: mood, skin: selectedSkin), now: now, holdWithBubble: bubble)
                return
            }
        }
        if let defaultFile = profile.defaultClickExpressionFile(skin: selectedSkin),
           clickReactionArtwork(defaultFile, skin: selectedSkin) != nil {
            lastClickExpression = defaultFile
            showReaction(.clickExpression(file: defaultFile, skin: selectedSkin), now: now, holdWithBubble: bubble)
            return
        }
        lastClickExpression = "smile"; showReaction(.smile, now: now, holdWithBubble: bubble)
    }
    func characterClick(now: TimeInterval = ProcessInfo.processInfo.systemUptime,
                        choosingDSExpression: (([String]) -> String)? = nil,
                        choosingExpression: (([String]) -> String)? = nil) {
        if didLongPressPet {
            // Releasing a deliberate headpat hold finishes the headpat cleanly without triggering an accidental click.
            didLongPressPet = false
            return
        }
        if isCompletionMessage {
            dsClickCount = 0; lastDSClickAt = -Double.infinity
            resetCharacterClickSequence()
            showReaction(.completionSmile, now: now)
            if let onCompletionClick { onCompletionClick() } else { hideCompletion() }
            return
        }
        let holdingReturnSmile = reaction == .completionSmile && now < reactionUntil
        let hasUsableQuota = snapshot.ok && !snapshot.displayWindows.isEmpty
        let nextScene: BubbleScene
        if !profile.quotaEnabled {
            nextScene = (profile.usageStatsEnabled && !bubble) ? .usage : .quote
        } else if !bubble {
            nextScene = (profile.usageStatsEnabled && !hasUsableQuota) ? .usage : .quota
        } else if profile.usageStatsEnabled && bubbleScene == .quota {
            nextScene = .usage
        } else {
            nextScene = .quote
        }
        switch nextScene {
        case .quota: showQuota()
        case .usage: showUsage()
        case .quote: showQuote()
        }
        if holdingReturnSmile {
            // Ordinary taps still operate the bubble, but cannot replace the
            // promised 1.5-second smile immediately after completion navigation.
        } else if profile == .deepseek {
            dsClickCount = now >= lastDSClickAt && now - lastDSClickAt <= 1 ? dsClickCount + 1 : 1
            lastDSClickAt = now
            if dsClickCount >= randomExpressionStartTap {
                let pool = Self.dsRapidExpressions.filter { $0 != lastRandomDSExpression }
                let selected = choosingDSExpression?(pool) ?? pool.randomElement()!
                lastRandomDSExpression = selected
                showReaction(.dsExpression(selected), now: now, holdWithBubble: bubble)
            } else if moodExpressionLink {
                let mood = nextScene == .quote
                    ? PetMoodMatcher.expressionForQuote(message ?? "", profile: .deepseek, skin: selectedSkin)
                    : PetMoodMatcher.expressionForQuota(snapshot, profile: .deepseek, skin: selectedSkin)
                if let mood, dsReactionArtwork(mood) != nil {
                    lastRandomDSExpression = mood
                    showReaction(.dsExpression(mood), now: now, holdWithBubble: bubble)
                }
            }
        } else { showCharacterClickReaction(now: now, scene: nextScene, choosing: choosingExpression) }
    }
    private func requestRefreshFlag() {
        if workerInput != nil, sendWorker(["type": "refresh"]) { return }
        try? Data(UUID().uuidString.utf8).write(to: dataDirectory.appendingPathComponent("refresh.flag"), options: .atomic)
    }
    private func sendWorker(_ message: [String: Any]) -> Bool {
        guard worker?.isRunning == true, let handle = workerInput?.fileHandleForWriting,
              var bytes = try? JSONSerialization.data(withJSONObject: message) else { return false }
        bytes.append(10)
        do { try handle.write(contentsOf: bytes); return true } catch { return false }
    }
    private func closeWorkerPipes() {
        _ = workerInbox.reset(); workerOutput?.fileHandleForReading.readabilityHandler = nil
        try? workerInput?.fileHandleForWriting.close(); try? workerOutput?.fileHandleForReading.close()
        workerInput = nil; workerOutput = nil; lastPipeHeartbeat = nil; lastPipePresence = nil
    }
    func showQuote() {
        onManualBubble?(); isCompletionMessage = false
        let opening = !bubble
        loadQuotes()
        bubbleScene = .quote
        message = QuoteFile.choose(quotes, excluding: lastQuote) ?? "我在這裡，慢慢來就好。"
        lastQuote = message; bubble = true
        updateAppearance()
        restartTTL(delay: opening ? 0.52 : 0.28)
    }
    func showCompletion(title: String? = nil, cost: Double? = nil) {
        quoteGeneration += 1; isCompletionMessage = true
        completionConversationTitle = title?.trimmingCharacters(in: .whitespacesAndNewlines)
        completionCost = profile == .deepseek ? cost.flatMap { $0.isFinite && $0 >= 0 ? $0 : nil } : nil
        bubbleScene = .quote
        message = profile.hostName + "\n" + text("有回复已结束"); bubble = true
        colorScope = .none; sceneStarted = Date().addingTimeInterval(0.52)
    }
    func hideCompletion() {
        guard isCompletionMessage else { return }
        quoteGeneration += 1; bubble = false; isCompletionMessage = false; updateAppearance()
        completionConversationTitle = nil
        completionCost = nil
    }
    func updateAppearance() {
        colorScope = Appearance.scope(mode: colorMode, quote: bubble ? message : nil,
                                      special: specialQuotes.components(separatedBy: "\n"),
                                      fullChance: fullChance, textChance: textChance, draw: Double.random(in: 0..<1))
    }
    private func restartTTL(delay: Double, ttl: Double = 5) {
        quoteGeneration += 1
        sceneStarted = Date().addingTimeInterval(delay)
        let generation = quoteGeneration
        DispatchQueue.main.asyncAfter(deadline: .now() + delay + ttl) { [weak self] in
            guard let self, self.quoteGeneration == generation else { return }
            self.bubble = false; self.updateAppearance()
            self.clearBubbleHeldReaction()
        }
    }
    // Bubbles are display-only in every mode; all actions use the pet body.
    func clickBubble() {}
    func loadQuotes() {
        let builtin = (try? Data(contentsOf: resources.appendingPathComponent(profile.quotesFile))).flatMap { try? QuoteFile.decode($0) } ?? []
        let file = dataDirectory.appendingPathComponent("quotes.json")
        if FileManager.default.fileExists(atPath: file.path) {
            if let data = try? Data(contentsOf: file), let custom = try? QuoteFile.decode(data), !custom.isEmpty { quotes = custom }
            else { quotes = builtin; settingsError = text("自訂語錄無法讀取，暫時使用內建語錄。") }
        } else { quotes = builtin }
        quoteText = QuoteFile.editorText(quotes)
    }
    func saveQuotes() {
        let rows = QuoteFile.editorQuotes(quoteText)
        guard !rows.isEmpty, rows.allSatisfy(\.valid) else { settingsError = text("每行一則語錄，每則最多 200 字，至少保留一則。"); return }
        do {
            try backupQuotes()
            try writeJSON(["version": 1, "quotes": rows.map { ["text": $0.text, "weight": $0.weight] as [String: Any] }],
                          to: dataDirectory.appendingPathComponent("quotes.json"))
            quotes = rows; settingsError = nil
        } catch { settingsError = error.localizedDescription }
    }
    private func backupQuotes() throws {
        let file = dataDirectory.appendingPathComponent("quotes.json")
        if FileManager.default.fileExists(atPath: file.path) {
            try Data(contentsOf: file).write(to: dataDirectory.appendingPathComponent("quotes.json.bak"), options: .atomic)
        }
    }
    func resetQuotes() {
        do {
            try backupQuotes()
            let file = dataDirectory.appendingPathComponent("quotes.json")
            if FileManager.default.fileExists(atPath: file.path) { try FileManager.default.removeItem(at: file) }
            loadQuotes()
        } catch { settingsError = error.localizedDescription }
    }
    func play(_ name: String) {
        audio.play(name)
    }
    private func writeJSON(_ values: [String: Any], to file: URL) throws {
        let data = try JSONSerialization.data(withJSONObject: values, options: [.prettyPrinted, .sortedKeys])
        try data.write(to: file, options: .atomic)
    }
}
