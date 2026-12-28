package app.bilimusic.player

import android.content.Context
import android.content.SharedPreferences

/**
 * Chooses how the wide home-screen widget places its content.
 *
 * Standard keeps the original layout: title, artist, one lyric line and the timed progress bar.
 * Long lyrics moves the lyrics into the progress-bar area and draws the progress ring on the cover.
 * vivo hosts keep their own layout and ignore this option.
 */
internal object WidgetLayout {
    const val ACTION = "app.bilimusic.player.WIDGET_LAYOUT"
    const val EXTRA_LAYOUT = "layout"
    const val STANDARD = "standard"
    const val LONG_LYRICS = "longLyrics"

    private const val PREFS = "bilimusic-widget"
    private const val KEY = "layout"

    fun layout(context: Context): String {
        val value = prefs(context).getString(KEY, STANDARD)
        return if (value == LONG_LYRICS) value else STANDARD
    }

    fun set(
        context: Context,
        value: String,
    ) {
        val next = if (value == LONG_LYRICS) LONG_LYRICS else STANDARD
        prefs(context).edit().putString(KEY, next).apply()
    }

    private fun prefs(context: Context): SharedPreferences = context.getSharedPreferences(PREFS, Context.MODE_PRIVATE)
}
