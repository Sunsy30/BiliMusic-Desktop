import AppKit
import AVFoundation
import CoreAudio
import Foundation

/// Only the main run loop touches the player. AVFoundation owns asynchronous
/// network reads, decoder queues and the real-time Core Audio render callback.
struct OutputRoute {
    var sleeping = false
    var connected = true
    var ready: Bool { !sleeping && connected }
    func allows(_ desired: Bool) -> Bool { ready && desired }
}

private final class Output {
    var route = OutputRoute()
    var routeGeneration = 0
    private var systemObservers: [NSObjectProtocol] = []
    init() {
        let center = NSWorkspace.shared.notificationCenter
        for name in [NSWorkspace.willSleepNotification, NSWorkspace.didWakeNotification] {
            systemObservers.append(center.addObserver(forName: name, object: nil, queue: .main) { [weak self] note in
                self?.route.sleeping = note.name == NSWorkspace.willSleepNotification
                self?.routeChanged()
            })
        }
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultOutputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        AudioObjectAddPropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &address,
                                            .main) { [weak self] _, _ in self?.routeChanged() }
    }

    /// AVPlayer follows the default endpoint. Never construct another player for
    /// a route notification. Invalidate any in-flight quality exchange instead.
    func routeChanged() {
        routeGeneration += 1
        let serial = routeGeneration
        if candidate != nil { discard()
            exchange = "failed"
        }
        player.pause()
        route.connected = false
        guard !route.sleeping else { return }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15) { [weak self] in
            guard let self, serial == self.routeGeneration else { return }
            self.route.connected = outputAvailable()
            self.update()
        }
    }

    var player = AVPlayer()
    var volume: Float = 1
    var gain = OutputGain()
    var transition: Timer?
    var candidate: AVPlayer?
    var readiness: NSKeyValueObservation?
    var exchange: String?
    var analysis = false
    var now: Double { ProcessInfo.processInfo.systemUptime * 1000 }
    func level(_ smooth: Bool) {
        gain.transition(now, smooth: smooth)
        transition?.invalidate()
        player.volume = gain.level(volume, now)
        if smooth {
            transition = Timer.scheduledTimer(withTimeInterval: 0.02, repeats: true) { [weak self] timer in
                guard let self else { timer.invalidate()
                    return
                }
                self.player.volume = self.gain.level(self.volume, self.now)
                if !self.gain.active(self.now) { timer.invalidate() }
            }
        }
    }

    func meter() {
        BMResetMeter()
        guard let item = player.currentItem else { return }
        item.audioMix = nil
        guard #available(macOS 12.0, *), analysis else { return }
        item.asset.loadTracks(withMediaType: .audio) { [weak self, weak item] tracks, _ in
            DispatchQueue.main.async {
                guard let self, self.analysis, let item, self.player.currentItem === item,
                      let track = tracks?.first else { return }
                BMInstallMeter(item, track)
            }
        }
    }

    func discard() {
        readiness = nil
        candidate?.cancelPendingPrerolls()
        candidate?.replaceCurrentItem(with: nil)
        candidate = nil
        exchange = nil
    }

    func upgrade(_ args: [String: Any]) {
        discard()
        guard let text = args["url"] as? String, let url = URL(string: text), positioned, !ended else {
            exchange = "failed"
            return
        }
        let item = AVPlayerItem(url: url)
        item.audioTimePitchAlgorithm = .timeDomain
        item.preferredForwardBufferDuration = 0.5
        let next = AVPlayer(playerItem: item)
        candidate = next
        next.isMuted = true
        let deadline = DispatchTime.now() + 10
        DispatchQueue.main.asyncAfter(deadline: deadline) { [weak self, weak next] in
            guard let self, let next, self.candidate === next else { return }
            self.discard()
            self.exchange = "failed"
        }
        readiness = next.observe(\.status, options: [.initial, .new]) { [weak self] player, _ in
            DispatchQueue.main.async {
                guard let self, self.candidate === player, self.readiness != nil,
                      player.status != .unknown else { return }
                self.readiness = nil
                if player.status == .readyToPlay {
                    self.align(player, args, 2)
                } else {
                    self.discard()
                    self.exchange = "failed"
                }
            }
        }
    }

    func align(_ next: AVPlayer, _ args: [String: Any], _ retries: Int) {
        let time = player.currentTime()
        next.seek(to: time, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self, weak next] done in
            DispatchQueue.main.async {
                guard let self, let next, self.candidate === next else { return }
                guard done, next.status == .readyToPlay, !self.ended else {
                    self.discard()
                    self.exchange = "failed"
                    return
                }
                next.preroll(atRate: 1) { [weak self, weak next] ready in
                    DispatchQueue.main.async {
                        guard let self, let next, self.candidate === next else { return }
                        let delta = abs(self.player.currentTime().seconds - next.currentTime().seconds)
                        if ready, delta > 0.12, retries > 0 { self.align(next, args, retries - 1)
                            return
                        }
                        guard ready, delta <= 0.12, !self.ended, let item = next.currentItem else {
                            self.discard()
                            self.exchange = "failed"
                            return
                        }
                        self.player.pause()
                        self.player.replaceCurrentItem(with: nil)
                        self.player = next
                        self.candidate = nil
                        self.player.actionAtItemEnd = .pause
                        self.observe(item)
                        self.meter()
                        if let decibels = args["loudnessGainDb"] as? Double { self.gain.plan(decibels) }
                        self.level(true)
                        next.isMuted = false
                        self.update()
                        self.exchange = "accepted"
                    }
                }
            }
        }
    }

    var end: NSObjectProtocol?
    var ended = false
    var desired = false
    var positioned = false
    var revision = 0
    var rate: Float = 1
    var stalls = 0
    var stall: NSObjectProtocol?
    var failure = false

    func observe(_ item: AVPlayerItem) {
        if let end { NotificationCenter.default.removeObserver(end) }
        if let stall { NotificationCenter.default.removeObserver(stall) }
        end = NotificationCenter.default.addObserver(
            forName: AVPlayerItem.didPlayToEndTimeNotification,
            object: item,
            queue: .main
        ) { [weak self, weak item] _ in
            guard let self, self.player.currentItem === item, self.positioned else { return }
            self.ended = true
        }
        stall = NotificationCenter.default.addObserver(
            forName: AVPlayerItem.playbackStalledNotification,
            object: item,
            queue: .main
        ) { [weak self] _ in
            self?.stalls += 1
        }
    }

    func clear() {
        transition?.invalidate()
        discard()
        BMResetMeter()
        revision += 1
        player.pause()
        if let end { NotificationCenter.default.removeObserver(end) }
        if let stall { NotificationCenter.default.removeObserver(stall) }
        player.replaceCurrentItem(with: nil)
        end = nil
        stall = nil
        ended = false
        failure = false
        positioned = false
        desired = false
        stalls = 0
    }

    func update() {
        if route.allows(desired), positioned, !ended, !failure {
            if player.rate != rate { player.rate = rate }
        } else { player.pause() }
    }

    func seek(_ seconds: Double) {
        guard let item = player.currentItem else { return }
        revision += 1
        discard()
        let ticket = revision
        ended = false
        player.pause()
        positioned = false
        item.cancelPendingSeeks()
        let time = CMTime(seconds: max(0, seconds), preferredTimescale: 600)
        player.seek(to: time, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] success in
            DispatchQueue.main.async {
                guard let self, self.revision == ticket else { return }
                self.positioned = success
                self.failure = !success
                self.update()
            }
        }
    }

    func start(_ args: [String: Any]) {
        guard let text = args["url"] as? String, let url = URL(string: text) else { return }
        clear()
        route.connected = outputAvailable()
        let item = AVPlayerItem(url: url)
        item.preferredForwardBufferDuration = (args["bufferMs"] as? Double ?? 500) / 1000
        item.canUseNetworkResourcesForLiveStreamingWhilePaused = false
        player.automaticallyWaitsToMinimizeStalling = false
        player.actionAtItemEnd = .pause
        volume = args["volume"] as? Float ?? 1
        gain.plan(args["loudnessGainDb"] as? Double ?? 0)
        level(false)
        rate = args["rate"] as? Float ?? 1
        item.audioTimePitchAlgorithm = .timeDomain
        observe(item)
        player.replaceCurrentItem(with: item)
        meter()
        let position = args["position"] as? Double ?? 0
        desired = args["playing"] as? Bool ?? true
        var policy: AutomaticResumePolicy?
        if let raw = args["automaticResume"] as? [String: Any],
           let bytes = try? JSONSerialization.data(withJSONObject: raw) {
            policy = try? JSONDecoder().decode(AutomaticResumePolicy.self, from: bytes)
        }
        guard let start = try? playbackStartPosition(position, duration: item.duration.seconds, policy: policy)
        else { failure = true
            return
        }
        if start > 0 { seek(start) } else { positioned = true
            update()
        }
    }

    func handle(_ args: [String: Any]) -> [String: Any] {
        let value = args["value"] as? Double ?? 0
        switch args["action"] as? String {
        case "target": return queueTarget(args)
        case "play": start(args)
        case "pause": desired = false
            update()
        case "resume", "resume-user": desired = true
            update()
        case "seek": seek(value)
        case "stop": clear()
        case "volume": volume = Float(max(0, min(1, value)))
            player.volume = gain.level(volume, now)
        case "upgrade": upgrade(args)
        case "analysis": analysis = value > 0
            meter()
        case "loudness-gain":
            if gain.plan(value, version: args["settingsRevision"] as? Double) { level(true) }
        case "loudness":
            if gain.configure(value > 0, args["settingsRevision"] as? Double ?? 0) { level(true) }
        case "rate": rate = Float(min(2, max(0.75, value)))
            update()
        default: break
        }
        guard let item = player.currentItem else { return ["stopped": true] }
        let time = player.currentTime().seconds
        let duration = item.duration.seconds
        let failed = failure || item.status == .failed || player.status == .failed
        let running = player.timeControlStatus == .playing && positioned
        let status = failed ? "error" : ended || !desired ? "paused" : running ? "playing" : "buffering"
        var result: [String: Any] = ["status": status, "position": time.isFinite ? time : 0,
                                     "duration": duration.isFinite ? duration : 0, "rate": rate, "ended": ended,
                                     "stalls": stalls, "advancing": running, "ready": item.status == .readyToPlay]
        result["deviceUnavailable"] = !route.ready
        result["routeGeneration"] = routeGeneration
        result["bufferSeconds"] = item.loadedTimeRanges.first.map { max(
            0,
            CMTimeRangeGetEnd($0.timeRangeValue).seconds - (time.isFinite ? time : 0)
        ) }.flatMap { $0.isFinite ? $0 : nil } ?? 0
        if analysis { result["meter"] = BMLevels() }
        if let exchange { result["exchange"] = exchange
            self.exchange = nil
        }
        return result
    }
}

private let output = Output()

@_cdecl("bm_output_dispatch")
public func dispatchOutput(_ raw: UnsafePointer<CChar>) -> UnsafeMutablePointer<CChar>? {
    autoreleasepool {
        guard let args = try? JSONSerialization.jsonObject(with: Data(
                  bytes: raw,
                  count: strlen(raw)
              )) as? [String: Any],
              let data = try? JSONSerialization.data(withJSONObject: output.handle(args)),
              let result = String(data: data, encoding: .utf8) else { return nil }
        return strdup(result)
    }
}

@_cdecl("bm_output_available")
public func outputAvailable() -> Bool {
    var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultOutputDevice,
                                             mScope: kAudioObjectPropertyScopeGlobal,
                                             mElement: kAudioObjectPropertyElementMain)
    var device = AudioDeviceID(0)
    var size = UInt32(MemoryLayout.size(ofValue: device))
    return AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &device) ==
        noErr && device != kAudioObjectUnknown
}
