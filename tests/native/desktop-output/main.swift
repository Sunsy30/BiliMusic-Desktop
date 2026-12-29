import CoreAudio

// Pass an 11-second PCM speech fixture on start Mac with start default output device.
import Foundation

func call(_ args: [String: Any]) -> [String: Any] {
    guard let data = try? JSONSerialization.data(withJSONObject: args),
          let text = String(data: data, encoding: .utf8), let result = text.withCString({ dispatchOutput($0) })
    else { fatalError("dispatch failed") }
    defer { free(result) }
    guard let response = try? JSONSerialization.jsonObject(with: Data(
        bytes: result,
        count: strlen(result)
    )) as? [String: Any] else { fatalError("invalid state") }
    return response
}

func position() -> Double {
    guard let seconds = call(["action": "sample"])["position"] as? Double else { fatalError("no timestamp") }
    return seconds
}

func spin(_ interval: Double) { RunLoop.main.run(until: Date(timeIntervalSinceNow: interval)) }
let local = URL(fileURLWithPath: CommandLine.arguments[1]).absoluteString
_ = call(["action": "play", "url": local, "volume": 0.05])
_ = call(["action": "analysis", "value": 1])
spin(0.7)
let first = call(["action": "sample"])
precondition((first["meter"] as? [Double])?.count == 18)
for speed in [0.75, 2.0] {
    _ = call(["action": "rate", "value": speed])
    spin(0.45)
    let start = position()
    spin(0.5)
    let end = position()
    print("speed", speed, (end - start) * 2)
    precondition(abs((end - start) * 2 - speed) < 0.2)
}

_ = call(["action": "pause"])
for offset in [5, 8, 1] { _ = call(["action": "seek", "value": offset]) }
spin(0.3)
precondition(call(["action": "sample"])["position"] as? Double == 1)
for target in [local, local + "-missing"] {
    _ = call(["action": "upgrade", "url": target])
    spin(0.65)
    let state = call(["action": "sample"])
    precondition(state["status"] as? String == "paused")
    precondition((state["exchange"] as? String == "accepted") == (target == local))
}

_ = call(["action": "resume"])
spin(0.4)
precondition((call(["action": "sample"])["position"] as? Double ?? 0) > 1)
_ = call(["action": "stop"])

var route = OutputRoute()
route.sleeping = true
precondition(!route.allows(true))
route.connected = false
route.sleeping = false
precondition(!route.allows(true))
route.connected = true
precondition(!route.allows(false) && route.allows(true))
let rows = [["id": "a"], ["id": "b"], ["id": "c"]]
let order: [String: Any] = ["items": rows, "current": "a", "wrap": true, "direction": 1]
precondition(queueTarget(order)["id"] as? String == "b")
let back = order.merging(["direction": -1]) { _, new in new }
precondition(queueTarget(back)["id"] as? String == "c")
