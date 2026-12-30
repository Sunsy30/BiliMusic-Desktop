import AppKit
import CoreAudio
import Foundation

@_silgen_name("bm_endpoint")
private func endpointChanged(_ sleeping: Bool)

/// No playback intent or resume timer on the platform side.
private final class EndpointObserver {
    var sleeping = false
    private var observers: [NSObjectProtocol] = []
    init() {
        for name in [NSWorkspace.willSleepNotification, NSWorkspace.didWakeNotification] {
            observers.append(NSWorkspace.shared.notificationCenter.addObserver(
                forName: name, object: nil, queue: .main
            ) { [weak self] event in
                self?.sleeping = event.name == NSWorkspace.willSleepNotification
                endpointChanged(self?.sleeping ?? true)
            })
        }
        var address = AudioObjectPropertyAddress(
            mSelector: kAudioHardwarePropertyDefaultOutputDevice,
            mScope: kAudioObjectPropertyScopeGlobal,
            mElement: kAudioObjectPropertyElementMain
        )
        AudioObjectAddPropertyListenerBlock(AudioObjectID(kAudioObjectSystemObject), &address,
                                            .main) { [weak self] _, _ in endpointChanged(self?.sleeping ?? true) }
    }
}

private let observer = EndpointObserver()

@_cdecl("bm_output_dispatch")
public func dispatchOutput(_ raw: UnsafePointer<CChar>) -> UnsafeMutablePointer<CChar>? {
    _ = observer
    return autoreleasepool {
        guard let args = try? JSONSerialization.jsonObject(with: Data(
            bytes: raw, count: strlen(raw)
        )) as? [String: Any] else { return nil }
        var response: [String: Any] = [:]
        if args["action"] as? String == "target" {
            response = queueTarget(args)
        } else {
            var policy: AutomaticResumePolicy?
            if let raw = args["automaticResume"] as? [String: Any],
               let bytes = try? JSONSerialization.data(withJSONObject: raw) {
                policy = try? JSONDecoder().decode(AutomaticResumePolicy.self, from: bytes)
            }
            guard let start = try? playbackStartPosition(args["position"] as? Double ?? 0,
                                                         duration: policy?.durationSeconds ?? 0, policy: policy)
            else { return nil }
            response["position"] = start
        }
        guard let data = try? JSONSerialization.data(withJSONObject: response),
              let result = String(data: data, encoding: .utf8) else { return nil }
        return strdup(result)
    }
}
