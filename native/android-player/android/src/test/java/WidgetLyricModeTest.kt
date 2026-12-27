package app.bilimusic.player

import android.graphics.Color
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNull
import org.junit.Assert.assertTrue
import org.junit.Test
import org.junit.runner.RunWith
import org.robolectric.RobolectricTestRunner
import org.robolectric.RuntimeEnvironment
import org.robolectric.annotation.Config
import org.robolectric.annotation.GraphicsMode

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class WidgetLyricModeTest {
    @Test fun modeDefaultsNormalizesAndPersists() {
        val context = RuntimeEnvironment.getApplication()
        assertEquals(WidgetLyricMode.ORIGINAL, WidgetLyricMode.mode(context))
        WidgetLyricMode.set(context, WidgetLyricMode.BILINGUAL)
        assertEquals(WidgetLyricMode.BILINGUAL, WidgetLyricMode.mode(context))
        WidgetLyricMode.set(context, "bogus")
        assertEquals(WidgetLyricMode.ORIGINAL, WidgetLyricMode.mode(context))
    }

    @Test fun repeatedOriginalRefreshesOnChangedTranslationAndFallsBackForJsonNull() {
        SystemTitleLyrics.update(
            org.json.JSONObject(
                """{"id":"t","lines":[{"timeMs":0,"text":"A","translation":"一"},{"timeMs":500,"text":"A","translation":"二"},{"timeMs":900,"text":"A","translation":null}]}""",
            ),
        )
        val displayed = DisplayedLyric()
        assertTrue(displayed.update(SystemTitleLyrics.currentLine("t", 0.0)))
        assertTrue(!displayed.update(SystemTitleLyrics.currentLine("t", 0.1)))
        assertTrue(displayed.update(SystemTitleLyrics.currentLine("t", 0.5)))
        assertEquals(SystemTitleLyric("A", "二"), displayed.line)
        assertTrue(displayed.update(SystemTitleLyrics.currentLine("t", 0.9)))
        val playback = state(artist = "歌手", line = displayed.line)
        for (mode in listOf(WidgetLyricMode.TRANSLATION, WidgetLyricMode.BILINGUAL)) {
            assertEquals(WidgetSubtitleRows("歌手", "A"), widgetSubtitleRows(playback, mode, "未在播放", "未知歌手"))
        }
        assertTrue(displayed.update(SystemTitleLyrics.currentLine("other", 1.0)))
        assertNull(displayed.line)
    }

    @Test fun originalShowsArtistAndLine() {
        val state = state(artist = "歌手", line = SystemTitleLyric("原文", "译文"))
        assertEquals(WidgetSubtitleRows("歌手", "原文"), widgetSubtitleRows(state, WidgetLyricMode.ORIGINAL, "未在播放", "未知歌手"))
        assertEquals(WidgetSubtitleRows("未在播放", null), widgetSubtitleRows(null, WidgetLyricMode.ORIGINAL, "未在播放", "未知歌手"))
    }

    @Test fun translationFallsBackToOriginalThenHidesRow() {
        val context = RuntimeEnvironment.getApplication()
        SystemTitleLyrics.configure(context, false)
        SystemTitleLyrics.update(
            org.json.JSONObject(
                """{"id":"t","subtitles":true,"lines":[{"timeMs":1000,"text":"原文","translation":"译文"},{"timeMs":3000,"text":"没有译文"}]}""",
            ),
        )
        val translated = state(artist = "歌手", line = SystemTitleLyrics.currentLine("t", 1.5))
        assertEquals(
            WidgetSubtitleRows("歌手", "译文"),
            widgetSubtitleRows(translated, WidgetLyricMode.TRANSLATION, "未在播放", "未知歌手"),
        )
        val plain = state(artist = "歌手", line = SystemTitleLyrics.currentLine("t", 3.5))
        assertEquals(
            WidgetSubtitleRows("歌手", "没有译文"),
            widgetSubtitleRows(plain, WidgetLyricMode.TRANSLATION, "未在播放", "未知歌手"),
        )
        assertEquals(
            WidgetSubtitleRows("歌手", null),
            widgetSubtitleRows(state(artist = "歌手", line = null), WidgetLyricMode.TRANSLATION, "未在播放", "未知歌手"),
        )
    }

    @Test fun bilingualUsesTwoRowsAndFallsBackToArtist() {
        val translated = state(artist = "歌手", line = SystemTitleLyric("原文", "译文"))
        assertEquals(
            WidgetSubtitleRows("原文", "译文"),
            widgetSubtitleRows(translated, WidgetLyricMode.BILINGUAL, "未在播放", "未知歌手"),
        )
        val plain = state(artist = "歌手", line = SystemTitleLyric("原文", ""))
        assertEquals(
            WidgetSubtitleRows("歌手", "原文"),
            widgetSubtitleRows(plain, WidgetLyricMode.BILINGUAL, "未在播放", "未知歌手"),
        )
        assertEquals(
            WidgetSubtitleRows("歌手", null),
            widgetSubtitleRows(state(artist = "歌手", line = null), WidgetLyricMode.BILINGUAL, "未在播放", "未知歌手"),
        )
        assertEquals(
            WidgetSubtitleRows("未知歌手", "原文"),
            widgetSubtitleRows(state(artist = "", line = SystemTitleLyric("原文", "")), WidgetLyricMode.BILINGUAL, "未在播放", "未知歌手"),
        )
    }

    private fun state(
        artist: String,
        line: SystemTitleLyric?,
    ) = WidgetPlayback(
        title = "歌名",
        artist = artist,
        lyric = line,
        cover = null,
        playing = true,
        canSkip = true,
        liked = false,
        mode = WidgetPlayback.Mode.SEQUENTIAL,
    )
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
@GraphicsMode(GraphicsMode.Mode.NATIVE)
class WidgetProgressRingTest {
    @Test fun fractionClampsAndRejectsUnknownDuration() {
        assertNull(WidgetProgressRing.fraction(1.0, 0.0))
        assertNull(WidgetProgressRing.fraction(1.0, 0.5))
        assertNull(WidgetProgressRing.fraction(Double.NaN, 3.0))
        assertEquals(0f, WidgetProgressRing.fraction(-1.0, 3.0)!!, 0f)
        assertEquals(0f, WidgetProgressRing.fraction(0.0, 3.0)!!, 0f)
        assertEquals(0.5f, WidgetProgressRing.fraction(1.5, 3.0)!!, 0f)
        assertEquals(1f, WidgetProgressRing.fraction(4.0, 3.0)!!, 0f)
    }

    @Test fun drawRejectsTooSmallOrInvalidRing() {
        val context = RuntimeEnvironment.getApplication()
        assertNull(WidgetProgressRing.draw(context, 0, 1.0, 3.0))
        assertNull(WidgetProgressRing.draw(context, 40, 1.0, 0.0))
    }

    @Test fun drawPaintsGreenRoundedFrameInsideTheCoverEdge() {
        val context = RuntimeEnvironment.getApplication()
        val density = context.resources.displayMetrics.density
        val size = (96f * density).toInt()
        val bitmap = WidgetProgressRing.draw(context, size, 50.0, 100.0)!!
        assertEquals(size, bitmap.width)
        assertEquals(size, bitmap.height)
        assertEquals(0, Color.alpha(bitmap.getPixel(0, 0)))
        val frameCenter = (WIDGET_PROGRESS_RING_STROKE_DP / 2f * density).toInt()
        val top = bitmap.getPixel(size / 2, frameCenter)
        assertEquals(0x22C55E, top and 0x00FFFFFF)
        assertEquals(0xFF, Color.alpha(top))
        assertTrue(bitmap.getPixel(size / 2, size / 2) == Color.TRANSPARENT)
    }
}

private const val WIDGET_PROGRESS_RING_STROKE_DP = 3.5f
