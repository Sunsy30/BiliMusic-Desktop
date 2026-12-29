import Foundation

@_cdecl("bm_output_dispatch")
public func dispatchOutput(_ raw: UnsafePointer<CChar>) -> UnsafeMutablePointer<CChar>? {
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
