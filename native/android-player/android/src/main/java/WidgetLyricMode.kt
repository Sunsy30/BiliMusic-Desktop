package app.bilimusic.player

import android.content.Context
import android.content.SharedPreferences

/**
 * Which lyric text the wide home-screen widget shows under the title.
 *
 * Original keeps the artist row and shows the current original line below it. Translation shows
 * the current translated line instead, falling back to the original when the line has no
 * translation. Bilingual reuses the artist row for the original line and puts the translation on
 * the lyric row, so no extra row is needed on compact host cells; when the line has no translation
 * the lyric row falls back to the artist. The 2x2 widget has no lyric row and ignores this setting.
 */
internal object WidgetLyricMode {
    const val ACTION = "app.bilimusic.player.WIDGET_LYRIC_MODE"
    const val EXTRA_MODE = "mode"
    const val ORIGINAL = "original"
    const val TRANSLATION = "translation"
    const val BILINGUAL = "bilingual"

    private const val PREFS = "bilimusic-widget"
    private const val KEY = "lyricMode"

    fun mode(context: Context): String {
        val value = prefs(context).getString(KEY, ORIGINAL)
        return if (value == TRANSLATION || value == BILINGUAL) value else ORIGINAL
    }

    fun set(
        context: Context,
        value: String,
    ) {
        val next =
            when (value) {
                TRANSLATION -> TRANSLATION
                BILINGUAL -> BILINGUAL
                else -> ORIGINAL
            }
        prefs(context).edit().putString(KEY, next).apply()
    }

    private fun prefs(context: Context): SharedPreferences = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
}
