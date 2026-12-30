package app.bilimusic.player

import android.graphics.Bitmap
import android.graphics.Rect
import android.view.View
import android.widget.FrameLayout
import android.widget.RemoteViews
import android.widget.TextView
import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35], qualifiers = "xhdpi")
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class VivoWidgetLayoutTest {
    @Test fun controlsFitAtMinimumHeightWithLyrics() {
        checkWide(320, 110, lyrics = true)
    }

    @Test fun controlsFitOnShortFourColumnHost() {
        checkWide(350, 134, lyrics = true)
    }

    @Test fun controlsFitWithoutLyricsOrRing() {
        checkWide(320, 110, lyrics = false)
    }

    @Test
    @Config(qualifiers = "night-440dpi")
    fun tallHostPreservesFullSizeArtwork() {
        val cover = checkWide(350, 180, lyrics = true)
        assertEquals(context.resources.getDimensionPixelSize(R.dimen.widget_cover_size_vivo), cover.width())
    }

    @Test fun compactWidgetKeepsItsOwnCoverSize() {
        val root = measure(RemoteViews(context.packageName, R.layout.widget_music_2x2_vivo), 170, 180)
        val cover = bounds(root, R.id.widget_cover)
        assertEquals(context.resources.getDimensionPixelSize(R.dimen.widget_cover_size_2x2_vivo), cover.width())
        assertEquals(cover.width(), cover.height())
    }

    @Test fun wideMeasureHintStaysAtFourColumnWidth() {
        val density = context.resources.displayMetrics.density
        assertEquals(
            320 * density,
            context.resources.getDimensionPixelSize(R.dimen.widget_card_width_2x4_vivo).toFloat(),
            1f,
        )
    }

    private val context get() = RuntimeEnvironment.getApplication()

    private fun checkWide(
        widthDp: Int,
        heightDp: Int,
        lyrics: Boolean,
    ): Rect {
        val views = RemoteViews(context.packageName, R.layout.widget_music_2x4_vivo)
        views.setTextViewText(R.id.widget_title, "A long title that must not push the controls down")
        views.setTextViewText(R.id.widget_artist, "Artist")
        views.setTextViewText(R.id.widget_lyric, "Current lyric")
        views.setViewVisibility(R.id.widget_lyric, if (lyrics) View.VISIBLE else View.GONE)
        if (lyrics) {
            views.setImageViewBitmap(R.id.widget_cover, Bitmap.createBitmap(480, 270, Bitmap.Config.ARGB_8888))
            val size = context.resources.getDimensionPixelSize(R.dimen.widget_cover_size_vivo)
            views.setImageViewBitmap(R.id.widget_cover_ring, WidgetProgressRing.draw(context, size, 30.0, 100.0))
            views.setViewVisibility(R.id.widget_cover_ring, View.VISIBLE)
        }
        val root = measure(views, widthDp, heightDp)
        val buttons = listOf(R.id.widget_previous, R.id.widget_toggle, R.id.widget_next, R.id.widget_mode, R.id.widget_heart)
        val controlsTop = buttons.minOf { bounds(root, it).top }
        val lastId = if (lyrics) R.id.widget_lyric else R.id.widget_artist
        val lastLine = bounds(root, lastId)
        assertTrue(root.findViewById<TextView>(lastId).layout.getLineBottom(0) <= lastLine.height())
        assertTrue(lastLine.bottom <= controlsTop)
        val cover = bounds(root, R.id.widget_cover)
        assertTrue(cover.bottom <= controlsTop)
        assertEquals(cover.width(), cover.height())
        if (lyrics) assertEquals(cover, bounds(root, R.id.widget_cover_ring))
        return cover
    }

    private fun measure(
        views: RemoteViews,
        widthDp: Int,
        heightDp: Int,
    ): View {
        val root = views.apply(context, FrameLayout(context))
        val density = context.resources.displayMetrics.density

        fun exact(dp: Int) = View.MeasureSpec.makeMeasureSpec((dp * density).toInt(), View.MeasureSpec.EXACTLY)

        root.measure(exact(widthDp), exact(heightDp))
        root.layout(0, 0, root.measuredWidth, root.measuredHeight)
        return root
    }

    private fun bounds(
        root: View,
        id: Int,
    ): Rect {
        val view = root.findViewById<View>(id)
        val rect = Rect()
        val name = context.resources.getResourceEntryName(id)
        assertTrue("$name is hidden", view.getGlobalVisibleRect(rect))
        // Fractional translations on the side buttons round outwards by up to one pixel.
        assertTrue("$name clipped to $rect from ${view.width}x${view.height}", rect.width() >= view.width && rect.height() >= view.height)
        assertTrue(Rect(0, 0, root.width, root.height).contains(rect))
        return rect
    }
}
