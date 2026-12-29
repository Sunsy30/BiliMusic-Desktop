import CoreAudio

// Pass an 11-second PCM speech fixture on a Mac with a default output device.
import Foundation

func call(_ args: [String: Any]) -> [String: Any] {
    let data = try! JSONSerialization.data(withJSONObject: args)
    let result = String(data: data, encoding: .utf8)!.withCString { dispatchOutput($0) }!
    defer { free(result) }
    return try! JSONSerialization.jsonObject(with: Data(bytes: result, count: strlen(result))) as! [String: Any]
}

func spin(_ t: Double) { RunLoop.main.run(until: Date(timeIntervalSinceNow: t)) }
let local = URL(fileURLWithPath: CommandLine.arguments[1]).absoluteString
_ = call(["action": "play", "url": local, "volume": 0.05])
_ = call(["action": "analysis", "value": 1])
spin(0.7)
let s = call(["action": "sample"])
precondition((s["meter"] as? [Double])?.count == 18)
for speed in [0.75, 2.0] {
    _ = call(["action": "rate", "value": speed])
    spin(0.45)
    let a = call(["action": "sample"])["position"] as! Double
    spin(0.5)
    let b = call(["action": "sample"])["position"] as! Double
    print("speed", speed, (b - a) * 2)
    precondition(abs((b - a) * 2 - speed) < 0.2)
}

_ = call(["action": "pause"])
for x in [5, 8, 1] { _ = call(["action": "seek", "value": x]) }
spin(0.3)
precondition(call(["action": "sample"])["position"] as? Double == 1)
for target in [local, local + "-missing"] {
    _ = call(["action": "upgrade", "url": target])
    spin(0.65)
    let state = call(["action": "sample"])
    precondition(state["status"] as? String == "paused")
    if target == local { precondition(state["exchange"] as? String == "accepted") }
    else { precondition(state["exchange"] as? String != "accepted") }
}

_ = call(["action": "resume"])
spin(0.4)
precondition((call(["action": "sample"])["position"] as? Double ?? 0) > 1)
_ = call(["action": "stop"])
