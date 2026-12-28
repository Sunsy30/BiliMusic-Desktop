package app.bilimusic.player

import android.graphics.Color
import android.view.LayoutInflater
import android.view.View
import org.junit.Assert.assertEquals
import org.junit.Assert.assertNotNull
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

    @Test fun longLyricsShowsOneLineForOriginalAndTranslation() {
        val translated = state(artist = "歌手", line = SystemTitleLyric("原文", "译文"))
        assertEquals(WidgetLyricLines("原文", null), widgetLyricLines(translated, WidgetLyricMode.ORIGINAL))
        assertEquals(WidgetLyricLines("译文", null), widgetLyricLines(translated, WidgetLyricMode.TRANSLATION))
        val plain = state(artist = "歌手", line = SystemTitleLyric("原文", ""))
        assertEquals(WidgetLyricLines("原文", null), widgetLyricLines(plain, WidgetLyricMode.TRANSLATION))
        assertEquals(WidgetLyricLines(null, null), widgetLyricLines(state("歌手", null), WidgetLyricMode.TRANSLATION))
        assertEquals(WidgetLyricLines(null, null), widgetLyricLines(null, WidgetLyricMode.ORIGINAL))
    }

    @Test fun longLyricsBilingualShowsTwoRowsAndFallsBackToOriginalOnly() {
        val translated = state(artist = "歌手", line = SystemTitleLyric("原文", "译文"))
        assertEquals(WidgetLyricLines("原文", "译文"), widgetLyricLines(translated, WidgetLyricMode.BILINGUAL))
        val plain = state(artist = "歌手", line = SystemTitleLyric("原文", ""))
        assertEquals(WidgetLyricLines("原文", null), widgetLyricLines(plain, WidgetLyricMode.BILINGUAL))
        assertEquals(WidgetLyricLines(null, null), widgetLyricLines(state("歌手", null), WidgetLyricMode.BILINGUAL))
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

    @Test fun drawStandardUsesTheStandardProgressColorAndTouchesTheCoverEdge() {
        val context = RuntimeEnvironment.getApplication()
        val density = context.resources.displayMetrics.density
        val size = (63f * density).toInt()
        val radius = 14f * density
        val stroke = 2.5f * density
        val bitmap = WidgetProgressRing.drawStandard(context, size, radius, stroke, 50.0, 100.0)!!
        val expected = context.getColor(R.color.widget_progress) and 0x00FFFFFF
        val frameCenter = (stroke / 2f).toInt()
        val top = bitmap.getPixel(size / 2, frameCenter)
        assertEquals(expected, top and 0x00FFFFFF)
        assertEquals(0xFF, Color.alpha(top))
        assertEquals(0, Color.alpha(bitmap.getPixel(0, 0)))
        assertEquals(Color.TRANSPARENT, bitmap.getPixel(size / 2, size / 2))
    }
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class WidgetCompactRingLayoutTest {
    @Test fun compactLayoutsIncludeTheCoverRingOverlay() {
        val context = RuntimeEnvironment.getApplication()
        val inflater = LayoutInflater.from(context)
        val layouts =
            listOf(
                R.layout.widget_music_2x2,
                R.layout.widget_music_2x2_standard,
                R.layout.widget_music_2x2_roomy,
                R.layout.widget_music_2x2_vivo,
            )
        for (layout in layouts) {
            val root = inflater.inflate(layout, null)
            assertNotNull(root.findViewById<View>(R.id.widget_cover_ring))
        }
    }
}

@RunWith(RobolectricTestRunner::class)
@Config(sdk = [35])
class WidgetLayoutTest {
    @Test fun layoutDefaultsNormalizesAndPersists() {
        val context = RuntimeEnvironment.getApplication()
        assertEquals(WidgetLayout.STANDARD, WidgetLayout.layout(context))
        WidgetLayout.set(context, WidgetLayout.LONG_LYRICS)
        assertEquals(WidgetLayout.LONG_LYRICS, WidgetLayout.layout(context))
        WidgetLayout.set(context, "bogus")
        assertEquals(WidgetLayout.STANDARD, WidgetLayout.layout(context))
    }
}

private const val WIDGET_PROGRESS_RING_STROKE_DP = 3.5f
