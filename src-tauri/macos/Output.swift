import AVFoundation
import CoreAudio
import Foundation

// Only the main run loop touches the player. AVFoundation owns asynchronous
// network reads, decoder queues and the real-time Core Audio render callback.
private final class Output {
    let player = AVPlayer()
    var end: NSObjectProtocol?
    var ended = false
    var desired = false
    var positioned = false
    var revision = 0
    var rate: Float = 1
    var stalls = 0
    var stall: NSObjectProtocol?
    var failure = false

    func clear() {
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
        if desired && positioned && !ended && !failure {
            if player.rate != rate { player.rate = rate }
        } else { player.pause() }
    }

    func seek(_ seconds: Double) {
        guard let item = player.currentItem else { return }
        revision += 1
        let ticket = revision
        ended = false
        player.pause()
        positioned = false
        item.cancelPendingSeeks()
        let time = CMTime(seconds: max(0, seconds), preferredTimescale: 600)
        player.seek(to: time, toleranceBefore: .zero, toleranceAfter: .zero) { [weak self] ok in
            DispatchQueue.main.async {
                guard let self, self.revision == ticket else { return }
                self.positioned = ok
                self.failure = !ok
                self.update()
            }
        }
    }

    func start(_ args: [String: Any]) {
        guard let text = args["url"] as? String, let url = URL(string: text) else { return }
        clear()
        let item = AVPlayerItem(url: url)
        item.preferredForwardBufferDuration = (args["bufferMs"] as? Double ?? 500) / 1000
        item.canUseNetworkResourcesForLiveStreamingWhilePaused = false
        player.automaticallyWaitsToMinimizeStalling = false
        player.actionAtItemEnd = .pause
        player.volume = args["volume"] as? Float ?? 1
        rate = args["rate"] as? Float ?? 1
        end = NotificationCenter.default.addObserver(forName: .AVPlayerItemDidPlayToEndTime, object: item, queue: .main) { [weak self, weak item] _ in
            guard let self, self.player.currentItem === item, self.positioned else { return }
            self.ended = true
        }
        stall = NotificationCenter.default.addObserver(forName: .AVPlayerItemPlaybackStalled, object: item, queue: .main) { [weak self] _ in
            self?.stalls += 1
        }
        player.replaceCurrentItem(with: item)
        let position = args["position"] as? Double ?? 0
        desired = true
        if position > 0 { seek(position) } else { positioned = true; update() }
    }

    func handle(_ args: [String: Any]) -> [String: Any] {
        let value = args["value"] as? Double ?? 0
        switch args["action"] as? String {
        case "play": start(args)
        case "pause": desired = false; update()
        case "resume", "resume-user": desired = true; update()
        case "seek": seek(value)
        case "stop": clear()
        case "volume": player.volume = Float(max(0, min(1, value)))
        case "rate": rate = Float(min(2, max(0.75, value))); update()
        default: break
        }
        guard let item = player.currentItem else { return ["stopped": true] }
        let time = player.currentTime().seconds
        let duration = item.duration.seconds
        let failed = failure || item.status == .failed || player.status == .failed
        let running = player.timeControlStatus == .playing && positioned
        let status = failed ? "error" : ended || !desired ? "paused" : running ? "playing" : "buffering"
        return ["status": status, "position": time.isFinite ? time : 0,
                "duration": duration.isFinite ? duration : 0, "rate": rate, "ended": ended,
                "stalls": stalls, "advancing": running, "ready": item.status == .readyToPlay]
    }
}

private let output = Output()

@_cdecl("bm_output_dispatch")
public func dispatchOutput(_ raw: UnsafePointer<CChar>) -> UnsafeMutablePointer<CChar>? {
    autoreleasepool {
        guard let args = try? JSONSerialization.jsonObject(with: Data(bytes: raw, count: strlen(raw))) as? [String: Any],
              let data = try? JSONSerialization.data(withJSONObject: output.handle(args)),
              let result = String(data: data, encoding: .utf8) else { return nil }
        return strdup(result)
    }
}

@_cdecl("bm_output_available")
public func outputAvailable() -> Bool {
    var address = AudioObjectPropertyAddress(mSelector: kAudioHardwarePropertyDefaultOutputDevice,
        mScope: kAudioObjectPropertyScopeGlobal, mElement: kAudioObjectPropertyElementMain)
    var device = AudioDeviceID(0)
    var size = UInt32(MemoryLayout.size(ofValue: device))
    return AudioObjectGetPropertyData(AudioObjectID(kAudioObjectSystemObject), &address, 0, nil, &size, &device) == noErr && device != kAudioObjectUnknown
}
