package app.bilimusic.player

import android.view.LayoutInflater
import android.view.View
import android.view.ViewGroup
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class WidgetLongLyricsLayoutTest {
    @Test fun lyricRowGrowsWithContentAndKeepsMinimumHeight() {
        val context = RuntimeEnvironment.getApplication()
        val inflater = LayoutInflater.from(context)
        val layouts =
            listOf(
                R.layout.widget_music_2x4_long_lyrics to R.dimen.widget_lyric_area_height,
                R.layout.widget_music_2x4_long_lyrics_standard to R.dimen.widget_lyric_area_height_standard,
                R.layout.widget_music_2x4_long_lyrics_roomy to R.dimen.widget_lyric_area_height_roomy,
            )
        for ((layout, heightDimen) in layouts) {
            val root = inflater.inflate(layout, null)
            val row = root.findViewById<View>(R.id.widget_lyric_row)
            assertNotNull(row)
            assertNotNull(row.layoutParams)
            assertEquals(ViewGroup.LayoutParams.WRAP_CONTENT, row.layoutParams.height)
            assertEquals(context.resources.getDimensionPixelSize(heightDimen), row.minimumHeight)
        }
    }
}
