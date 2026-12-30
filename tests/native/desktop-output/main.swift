import Foundation

// Audio and device callbacks are exercised in desktop_output::device::tests.
// The Apple adapter has no playback state. Verify its shared policy projections.
let items = [["id": "a"], ["id": "b"], ["id": "c"]]
let forward: [String: Any] = ["items": items, "current": "a", "wrap": true, "direction": 1]
precondition(queueTarget(forward)["id"] as? String == "b")
let back = forward.merging(["direction": -1]) { _, new in new }
precondition(queueTarget(back)["id"] as? String == "c")
let policy = AutomaticResumePolicy(enabled: true, thresholdSeconds: 20, collection: false,
                                   durationSeconds: 60, introSeconds: 3)
let start = try playbackStartPosition(1, duration: 60, policy: policy)
precondition(start == 3)
