package app.bilimusic.player

import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class VisiblePlayersTest {
    @Test
    fun replacementAndDuplicateStop() {
        repeat(20) {
            val first = Any()
            val second = Any()
            VisiblePlayers.enter(first)
            VisiblePlayers.enter(second)
            assertFalse(VisiblePlayers.leave(first))
            assertFalse(VisiblePlayers.leave(first))
            assertTrue(VisiblePlayers.leave(second))
            assertFalse(VisiblePlayers.leave(second))
        }
    }
}
