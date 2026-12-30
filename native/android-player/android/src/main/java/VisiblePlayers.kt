package app.bilimusic.player

// Activity callbacks run on the main thread. An old destroy must not remove its successor.
internal object VisiblePlayers {
    private val started = java.util.Collections.newSetFromMap(java.util.IdentityHashMap<Any, Boolean>())

    fun enter(owner: Any) {
        started.add(owner)
    }

    fun leave(owner: Any): Boolean = started.remove(owner) && started.isEmpty()
}
