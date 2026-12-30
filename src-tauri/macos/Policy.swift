import Foundation

/// Project a proposal on an isolated deck. Rust publishes it only after first output.
func queueTarget(_ args: [String: Any]) -> [String: Any] {
    let items = (args["items"] as? [[String: String]] ?? []).compactMap { row in
        row["id"].map { ShuffleItem(id: $0, artist: row["artist"] ?? "", bvid: row["bvid"] ?? "") }
    }
    let current = args["current"] as? String ?? ""
    let direction = args["direction"] as? Int ?? 1
    var id = args["priority"] as? String
    if args["shuffled"] as? Bool == true {
        let deck = ShuffleDeck()
        if let snapshot = args["shuffleState"] as? [String: Any] {
            deck.restore(
                snapshot["remaining"] as? [String] ?? [],
                snapshot["played"] as? [String] ?? [],
                snapshot["history"] as? [String] ?? [],
                snapshot["cursor"] as? Int ?? -1
            )
        }
        if id == nil { id = deck.target(items, current, direction) }
        guard let id else { return [:] }
        deck.observe(items, id)
        return ["id": id, "deck": deck.snapshot()]
    }
    if id == nil {
        id = orderedQueueTarget(
            args["order"] as? [String] ?? [],
            items.map(\.id),
            current,
            direction,
            args["wrap"] as? Bool ?? false
        )
    }
    return id.map { ["id": $0] } ?? [:]
}
